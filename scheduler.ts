/**
 * Планировщик: разбор набора агентов, конфликт-чек, запуск runTask и FIFO-очередь.
 * Вынесено из index.ts и построено на инъекции: transport (pool) и уведомления —
 * фейки в тестах, без tmux и живых rpc-процессов.
 */
import { loadRegistry } from "./registry.ts";
import {
	ROLES,
	isActive,
	isClaiming,
	taskHistory,
	runTask,
	type Agent,
	type LoopDeps,
	type Slice,
	type TaskState,
surfaceStr,
} from "./state.ts";

/** Транспортный пул проводника (tmux + общий supervisor для RPC). */
export interface AgentPool {
	/** подготовить агента к проверке живости/отправке */
	ensure(a: Agent, cwd: string): unknown;
	alive(a: Agent): boolean;
	sendTo(a: Agent, line: string, cwd: string): unknown;
	/** slice-воркер в worktree (слайсы conductor поднимает сам) */
	spawnSliceWorker(task: TaskState, s: Slice, wt: string, model?: string, transport?: "rpc" | "tmux"): Promise<Agent>;
	waitForBootstrap?(a: Agent): Promise<void>;
	killAgent(a: Agent): unknown;
	/** последняя ошибка транспорта агента (rpc: `response.success === false`); tmux — null */
	agentError?(a: Agent): string | null;
	/** хвост экрана агента (tmux: capture-pane); rpc / панель не снялась — null */
	paneTail?(a: Agent): string | null;
	/** нотка «задача завершена, а кто-то активен» для уведомлений о завершении
	 *  (LoopDeps.activityNote); проводится из index.ts, здесь — только шов */
	activityNote?(t: TaskState): string | null;
}

export async function resolveAgents(pool: AgentPool, cwd: string, sel?: { worker?: string; planner?: string; judge?: string }): Promise<{ agents: Agent[]; problems: string[] }> {
	const reg = loadRegistry(cwd);
	const problems: string[] = [];
	const agents: Agent[] = [];
	for (const r of ROLES) {
		const name = sel?.[r];
		const a = name ? reg.agents.find((x) => x.name === name) : reg.agents.find((x) => x.role === r);
		if (a && a.surface.kind === "rpc") await pool.ensure(a, cwd);
		if (!a) {
			problems.push(name ? `агент «${name}» не найден в реестре (роль ${r})` : `нет агента с ролью ${r} (pipeline_register)`);
			continue;
		}
		if (!pool.alive(a)) {
			problems.push(`агент ${a.name} (${r}, ${surfaceStr(a)}): не жив`);
			continue;
		}
		if ((a.surface.kind === "rpc" || a.surface.kind === "tmux") && a.surface.instanceId) await pool.waitForBootstrap?.(a);
		agents.push(a);
	}
	// один агент на несколько ролей: planner и judge работают параллельно и смешали
	// бы промпты в одной панели/процессе — только с разными агентами на роли
	if (!problems.length && new Set(agents.map((a) => a.name)).size < agents.length)
		problems.push("один агент выбран на несколько ролей — нужен отдельный агент на каждую роль");
	return { agents, problems };
}

/** Метки занятости по уже прочитанным состояниям (обход каталога — один на вызов).
 *  Queued идут первыми, чтобы активная задача перетирала queued-метку
 *  (иначе «занят: T-queued» скрывал бы реального держателя). */
export function busyFrom(tasks: TaskState[], exceptId?: string): Map<string, string> {
	const busy = new Map<string, string>();
	const claim = tasks.filter((t) => t.id !== exceptId && isClaiming(t));
	for (const t of [...claim.filter((x) => x.stage === "queued"), ...claim.filter((x) => x.stage !== "queued")]) {
		for (const [r, name] of Object.entries(t.agents ?? {})) if (name) busy.set(name, `${t.id} (${r})`);
	}
	return busy;
}

/** Кто реально держит агентов: активные задачи + запущенные этим процессом.
 *  Queued-задача в держатели не идёт: иначе две queued на одних агентах считают
 *  друг друга занятыми и не стартуют никогда (тихий стоп всей очереди).
 *  launched — каталоги (не id!) задач с живым раннером: id = метка времени до секунды
 *  и между проектами не уникальны, а dir уникален всегда; их stage ещё может быть queued. */
export function holderFrom(tasks: TaskState[], launched: Set<string>, exceptId?: string): Map<string, string> {
	const busy = new Map<string, string>();
	for (const t of tasks) {
		if (t.id === exceptId || !isClaiming(t) || (!isActive(t) && !launched.has(t.dir))) continue;
		for (const [r, name] of Object.entries(t.agents ?? {})) if (name) busy.set(name, `${t.id} (${r})`);
	}
	return busy;
}

/** Конфликт-чек: агент уже занят в другой задаче (активной или в очереди). */
export const busyAgents = (cwd: string, exceptId?: string): Map<string, string> => busyFrom(taskHistory(cwd), exceptId);

/** Единая сборка LoopDeps (прямой запуск и очередь). */
export function makeDeps(task: TaskState, agents: Agent[], pool: AgentPool, notify: (t: string) => void): LoopDeps {
	return {
		agents,
		sendTo: (a, l) => pool.sendTo(a, l, task.cwd),
		alive: (a) => pool.alive(a),
		notify,
		spawnSliceWorker: async (_t, s: Slice, wt: string) => {
			const worker = agents.find((a) => a.role === "worker");
			const model = worker?.surface.model;
			const transport = worker?.surface.kind === "tmux" ? "tmux" : "rpc";
			return pool.spawnSliceWorker(task, s, wt, model, transport);
		},
		killAgent: (a) => pool.killAgent(a),
		agentError: (a) => pool.agentError?.(a) ?? null,
		paneTail: (a) => pool.paneTail?.(a) ?? null,
		activityNote: (t) => pool.activityNote?.(t) ?? null,
	};
}

export interface SchedulerDeps {
	cwd: string;
	pool: AgentPool;
	/** каталоги задач с живым раннером в этом процессе (не запускать дважды; раннер
	 *  снимает свой dir по завершении, снятый с диска каталог убирает tickQueue);
	 *  ключ — dir, не id: id не уникальны между проектами, а процесс один на все */
	launched: Set<string>;
	notify: (t: string) => void;
	/** эскалация вне runTask (файл + состояние + уведомление) */
	escalate: (t: TaskState, reason: string) => void;
	/** Уже прочитанные тиком состояния задач: шаг B (spawn-заявки) получает в тике тот же
	 *  снимок — переобход каталога задач на тик запрещён спекой. Без поля tickQueue читает сам. */
	tasks?: TaskState[];
}

/** Один проход очереди: queued-задача стартует, когда её набор агентов свободен (FIFO). */
export async function tickQueue(d: SchedulerDeps): Promise<void> {
	try {
		// один обход каталога на тик (раньше — по одному на каждую queued-задачу);
		// tasks извне — снимок тика, общий с обработкой spawn-заявок
		const all = d.tasks ?? taskHistory(d.cwd);
		// уборка каталогов снятых с диска задач: launched = «есть живой раннер», живые dir
		// снимаются сами finally ниже, терминальный stage тут не проверяем —
		// dir может принадлежать ещё сворачивающемуся раннеру (гонка abort→retry).
		// Обход по уже прочитанному all, нового скана каталога нет.
		if (d.launched.size) {
			const dirs = new Set(all.map((t) => t.dir));
			for (const dir of d.launched) if (!dirs.has(dir)) d.launched.delete(dir);
		}
		for (const t of all.filter((x) => x.stage === "queued")) {
			if (d.launched.has(t.dir)) continue;
			const { agents, problems } = await resolveAgents(d.pool, d.cwd, t.agents);
			if (problems.length) {
				d.escalate(t, `очередь: ${problems.join("; ")}`);
				continue;
			}
			if (t.mode === "sliced") {
				const w = agents.find((a) => a.role === "worker");
				if (!w || (w.surface.kind !== "rpc" && w.surface.kind !== "tmux")) {
					d.escalate(t, "очередь: sliced-задача требует rpc- или tmux-воркера");
					continue;
				}
			}
			const busy = holderFrom(all, d.launched, t.id);
			if (agents.some((a) => busy.has(a.name))) continue; // ещё заняты — ждём
			// без этого старт из очереди невидим: пользователь видел «поставлен в очередь»,
			// а следующее сообщение — только финальный вердикт
			d.notify(`[commander] ${t.id}: старт из очереди — round ${t.round} → ${t.mode === "sliced" ? "decompose" : "worker"}.`);
			launchTask(t, agents, d.pool, d.notify, d.launched);
		}
	} catch (e) {
		d.notify(`[commander] очередь: ошибка: ${(e as Error).message ?? e}`);
	}
}

/** Запуск задачи: mark-launched + runTask с общими deps (прямой старт из pipeline_run).
 *  По завершении раннера dir снимается — launched означает «живой раннер». */
export function launchTask(task: TaskState, agents: Agent[], pool: AgentPool, notify: (t: string) => void, launched: Set<string>): void {
	launched.add(task.dir);
	runTask(task, makeDeps(task, agents, pool, notify))
		.catch((err) => notify(`[commander] ${task.id}: ОШИБКА: ${(err as Error)?.message ?? err}`))
		.finally(() => launched.delete(task.dir));
}
