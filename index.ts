/**
 * commander — оркестрация зарегистрированных pi-агентов (tmux-панели и/или RPC-процессы)
 * в цепочку worker → planner → judge с loop'ом по вердикту судьи.
 * Conductor детерминирован (без LLM); LLM — только внутри агентов.
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { loadRegistry, saveRegistry } from "./registry.ts";
import { createCommanderSupervisor, type CommanderSupervisor } from "./supervisor.ts";
import { setSubagentContext, type AgentStatus } from "pi-extensions/extensions/subagents/supervisor.ts";
import { git, head, isClean, isRepo } from "./git.ts";
import {
	ABORT_FILE,
	ESCALATE_FILE,
	PIPELINE_DIR,
	ROLES,
	agentNameOk,
	atomicWrite,
	findActiveTasks,
	isClaiming,
	isActive,
	panelSessionDir,
	readState,
	requestEscalation,
	saveState,
	surfaceStr,
	taskHistory,
	type Agent,
	type Role,
	type TaskState,
} from "./state.ts";
import { busyAgents, busyFrom, launchTask, resolveAgents, tickQueue, type AgentPool } from "./scheduler.ts";
import { isAlive as tmuxAlive, capturePane, debouncedAlive, deadStreakHit, createWindow, createPane, piPanelCmd, sendLine, sendBoot, paneState, paneLooksAlive, formatPaneTail, listPanes, killPane } from "./tmux.ts";
import { orphanRows, type OrphanRow } from "./orphans.ts";
import { lastToolFromSession, noteEligible, staleDoneNote, subagentRows, turnState, type ActorRow } from "./activity.ts";
import { Watchdog, wdConfig } from "./watchdog.ts";
import { conductorOwner, gateTracker, tickAsConductor } from "./conductor.ts";
import { PROTOCOL } from "./protocol.ts";
import { applyTemplate, listTemplates } from "./templates.ts";

/**
 * Один свип панелей-сирот: хвост экрана → уведомление → killPane. Вынесено из тела wdTimer,
 * чтобы порядок «сначала экран, потом убить», текст уведомления и терпимость к «панели уже
 * нет» были под тестом: в самом тике это не проверить без живого tmux и держания лока.
 * Ошибку killPane глотаем — строку реестра добирает pipeline_remove.
 */
export function sweepOrphanRows(rows: OrphanRow[], d: { tail: (pane: string) => string; notify: (t: string) => void; kill: (pane: string) => void }): void {
	for (const r of rows) {
		const tail = d.tail(r.pane);
		d.notify(`[commander] закрыл панель ${r.pane} (${r.name}): pi вышел ${Math.max(1, Math.round(r.ageMs / 60_000))} мин назад · ${tail}`);
		try { d.kill(r.pane); } catch { /* панели уже нет — пусть чистит pipeline_remove */ }
	}
}

/** Реестровое имя и каталог сессий подагента: «~» — агентский слэш: id задачи леголен
 *  в пути каталога, но реестровое имя отвергает «/» (agentNameOk); со slice-именами
 *  «T-.../slice» не сталкивается. Экспортировано для теста и tickSpawns. */
export const spawnName = (taskId: string, role: string): string => `${role}~${taskId}`;
/** Ветка подагента по конвенции (спека §2): в resp и в текст эскалации; создаёт её сам
 *  подагент по boot-промпту, conductor только удаляет после задачи (`git branch -d`). */
export const spawnBranch = (taskId: string, role: string): string => `agent/${taskId}/${role}`;

/** Заявка spawn <task>/spawn/<role>.req.json: пишет worker (pipeline_spawn), читает conductor. */
export interface SpawnReq { role: string; prompt: string; pane?: string; parent?: string; transport?: "tmux" | "headless" }

/** Разбор заявки: v===1, role — здоровое имя агента (йдёт в реестр, имена файлов и ветку),
 *  prompt — непустая строка; pane (родительская панель для split) и parent (имя worker'а-
 *  заявителя из PI_CMDER_AGENT) — опциональные строки. Битая заявка — null: conductor
 *  отвечает resp-{error}, а не молчит (иначе worker ждёт таймаута из-за опечатки в role). */
export function parseSpawnReq(raw: unknown): SpawnReq | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (r.v !== 1) return null;
	if (typeof r.role !== "string" || !r.role || !agentNameOk(r.role)) return null;
	if (typeof r.prompt !== "string" || !r.prompt) return null;
	const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
	const pane = str(r.pane);
	const parent = str(r.parent);
	const transport = r.transport === undefined ? undefined : r.transport;
	if (transport !== undefined && transport !== "tmux" && transport !== "headless") return null;
	// ключа нет, а не undefined: «поля нет» должно оставаться отсутствующим и в deepEqual-тесте,
	// и в JSON заявки, который пишет conductor
	return { role: r.role, prompt: r.prompt, ...(pane ? { pane } : {}), ...(parent ? { parent } : {}), ...(transport ? { transport } : {}) };
}

/** Записи реестра подагентов задачи (watchdog докидывает их в актёры этапа worker).
 *  Чистая, экспорт для теста. */
export const subagentsOf = (agents: Agent[], taskId: string): Agent[] => agents.filter((a) => a.task === taskId);

export interface SpawnPrunePlan { remove: Agent[]; branches: string[] }

/** Кого и что снять после задач (чистая логика исполнения в тике): записи подагентов,
 *  чья задача в терминальном этапе (done/escalated/aborted не различаются — панель
 *  мёртвого этапа nobody needs, прецедент worktree-уборки v0.7), и ветки снятых задач
 *  (из req-файлов). Queued НЕ снимаем: задача может вернуться в цикл по pipeline_retry.
 *  tasks — уже прочитанные тиком (один обход каталога на тик), reqBranches — карта
 *  taskId→ветки от вызывающего кода (он же читает spawn/-каталоги). */
export function pruneSpawn(agents: Agent[], tasks: TaskState[], reqBranches: Map<string, string[]>): SpawnPrunePlan {
	const terminal = new Set(tasks.filter((t) => t.stage === "done" || t.stage === "escalated" || t.stage === "aborted").map((t) => t.id));
	const remove = agents.filter((a) => a.task && terminal.has(a.task));
	const gone = new Set(remove.map((a) => a.task));
	const branches = [...reqBranches].filter(([id]) => gone.has(id)).flatMap(([, bs]) => bs);
	return { remove, branches };
}

/** Ритм и лимит ожидания resp в pipeline_spawn; PI_CMDER_SPAWN_POLL_MS /
 *  PI_CMDER_SPAWN_TIMEOUT_MS перебивают (пороги через env, как wdConfig) —
 *  test/tools.ts укорачивает лимит, не дожидаясь 30 с на таймаут-ветке. */
export const SPAWN_RESP_POLL_MS = 500;
export const SPAWN_RESP_TIMEOUT_MS = 30_000;
export function spawnRespLimits(): { pollMs: number; timeoutMs: number } {
	const pos = (raw: string | undefined, dflt: number): number => {
		const v = Number((raw ?? "").trim());
		return Number.isInteger(v) && v > 0 ? v : dflt;
	};
	return { pollMs: pos(process.env.PI_CMDER_SPAWN_POLL_MS, SPAWN_RESP_POLL_MS), timeoutMs: pos(process.env.PI_CMDER_SPAWN_TIMEOUT_MS, SPAWN_RESP_TIMEOUT_MS) };
}

/** Дождаться resp conductor'а: {pane} | {error} → объект; null — таймаут (текст решает
 *  вызывающий). Ритм — параметр: гоняется под тестом на укороченных лимитах (шов как у
 *  sweepOrphanRows), в проде — spawnRespLimits(). */
export async function waitSpawnResp(file: string, pollMs: number, timeoutMs: number): Promise<{ pane?: string; error?: string; transport?: "tmux" | "headless"; instanceId?: string; sessionFile?: string } | null> {
	const t0 = Date.now();
	for (;;) {
		try {
			const r = JSON.parse(fs.readFileSync(file, "utf8")) as { pane?: unknown; error?: unknown; transport?: unknown; instanceId?: unknown; sessionFile?: unknown };
			if (typeof r.pane === "string") return {
				pane: r.pane,
				...(r.transport === "tmux" || r.transport === "headless" ? { transport: r.transport } : {}),
				...(typeof r.instanceId === "string" ? { instanceId: r.instanceId } : {}),
				...(typeof r.sessionFile === "string" ? { sessionFile: r.sessionFile } : {}),
			};
			if (typeof r.error === "string") return { error: r.error };
		} catch { /* resp ещё нет (или писец не дописал) — ждём */ }
		if (Date.now() - t0 >= timeoutMs) return null;
		await new Promise((r) => setTimeout(r, pollMs));
	}
}

export default function commander(pi: ExtensionAPI) {
	const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });
	let projectRoot = process.cwd();
	let extensionContext: ExtensionContext | undefined;
	let supervisorContext: unknown;
	const supervisors = new Map<string, CommanderSupervisor>();
	const supervisorFor = (cwd: string): CommanderSupervisor => {
		if (extensionContext && supervisorContext !== extensionContext) {
			setSubagentContext(pi, extensionContext);
			supervisorContext = extensionContext;
		}
		let supervisor = supervisors.get(cwd);
		if (!supervisor) {
			supervisor = createCommanderSupervisor({ cwd, pi, ctx: extensionContext });
			supervisors.set(cwd, supervisor);
		}
		return supervisor;
	};

	/** Убить RPC-экземпляр через общий супервизор. Имя резолвится через реестр,
	 *  чтобы сохранить instanceId после перезаписи регистрации. */
	const dropRpc = async (nameOrAgent: string | Agent, cwd: string): Promise<void> => {
		const agent = typeof nameOrAgent === "string"
			? loadRegistry(cwd).agents.find((item) => item.name === nameOrAgent) ?? {
				name: nameOrAgent,
				role: "worker" as const,
				surface: { kind: "rpc" as const },
				registeredAt: null,
			}
			: nameOrAgent;
		await supervisorFor(cwd).killAgent(agent);
	};

	const ensureRpc = async (a: Agent, cwd: string): Promise<void> => {
		if (a.surface.kind !== "rpc" || a.name.includes("/")) return;
		await supervisorFor(cwd).ensure(a, cwd);
	};

	// Пробка для наблюдения: на старте панели первые ~секунду в ней оболочка-враппер —
	// единственный «мёртв» не смерть (runTask проверяет живость на первом же витке).
	// Одиночный снимок tmuxAlive в pipeline_register сознательно без пробки: там отказ немедленный верен.
	// Карта счётчиков одна на все пробы (здесь и probedSnap в pipeline_agents): обе измеряют
	// один факт, а pipeline_remove вычищает из неё ключ удалённой панели — иначе после рестарта
	// tmux-сервера id обнуляются и старый streak≥2 выдал бы «МЁРТВ» живой панели сразу.
	const deadStreaks = new Map<string, number>();
	const tmuxAliveProbed = debouncedAlive(tmuxAlive, deadStreaks);
	const alive = (a: Agent) => {
		if (a.surface.kind === "tmux" && supervisorFor(projectRoot).isActive(a)) return supervisorFor(projectRoot).alive(a);
		return a.surface.kind === "tmux" ? tmuxAliveProbed(a.surface.target) : supervisorFor(projectRoot).alive(a);
	};
	const sendTo = async (a: Agent, line: string, cwd: string): Promise<void> => {
		if (a.surface.kind === "tmux") {
			if (supervisorFor(cwd).isActive(a)) {
				await supervisorFor(cwd).sendTo(a, line);
				return;
			}
			sendLine(a.surface.target, line);
			return;
		}
		await ensureRpc(a, cwd);
		if (!alive(a)) throw new Error(`rpc-агент ${a.name} не поднялся (lastError: ${supervisorFor(cwd).agentError(a) ?? "?"})`);
		await supervisorFor(cwd).sendTo(a, line);
	};

	const ensureProtocol = (cwd: string): string => {
		const root = PIPELINE_DIR(cwd);
		fs.mkdirSync(root, { recursive: true });
		const f = path.join(root, "PROTOCOL.md");
		if (!fs.existsSync(f)) fs.writeFileSync(f, PROTOCOL);
		return f;
	};

	const notify = (t: string) => {
		try {
			pi.sendUserMessage(t);
		} catch {}
	};

	/** Стоп задачи: out-of-band маркер + состояние. Общий путь pipeline_abort и force-remove. */
	const stopTask = (t: TaskState, notes?: string): void => {
		fs.writeFileSync(path.join(t.dir, ABORT_FILE), "");
		t.stage = "aborted";
		if (notes) t.notes = notes;
		saveState(t);
	};

	/** Эскалация вне runTask (очередь, рестарт): .escalate-файл + состояние + сигнал. */
	const escalateTask = (t: TaskState, reason: string): void => {
		requestEscalation(t, reason);
		t.stage = "escalated";
		t.notes = reason;
		saveState(t);
		notify(`[commander] ${t.id}: ESCALATION — ${reason}`);
	};

	/** Сырой снимок живости (без пробки debouncedAlive): одиночное «мёртв» — уже ответ.
	 *  Для одномоментных пользовательских выборок (dead=true в pipeline_remove);
	 *  наблюдению (runTask/очередь/watchdog) пробка нужна — оболочка-враппер на старте панели. */
	const aliveRaw = (a: Agent): boolean => (a.surface.kind === "tmux" ? tmuxAlive(a.surface.target) : supervisorFor(projectRoot).alive(a));

	/** rpc-агент из реестра, не поднятый этим процессом conductor'а: он не мёртв, а спит —
	 *  поднимется по требованию (pool.ensure). `dead=true` не вправе стирать его запись:
	 *  реестр — единственный источник его жизни после рестарта conductor'а. */
	const dormantRpc = (a: Agent): boolean => a.surface.kind === "rpc" && !supervisorFor(projectRoot).isActive(a);

	/**
	 * Единый корень проекта. Задачи создают инструменты (от ctx.cwd), а таймеры
	 * очереди/watchdog его не получают: раздвоение = тихий стоп (задачи в одном
	 * .pi/pipeline, наблюдение в другом). Первый вызов инструмента фиксирует корень.
	 */
	const rootOf = (cwd?: string): string => (projectRoot = cwd || projectRoot);

	/** Право тикать: лок проекта (conductor.ts, gateTracker — там же и тестируется
	 *  переезд между корнями). projectRoot фиксируется вызовами инструментов (rootOf),
	 *  conductor из $HOME обязан охранять лок того каталога, чью очередь крутит. */
	const gateFor = gateTracker();

	/** Эскалация зависших задач — не при загрузке, а в момент взятия проекта:
	 *  расширение грузится и в панелях, и в rpc-детях, и их стартовый обход хоронил
	 *  живую задачу текстом «перезапустился»; при этом наследник мёртвого conductor'а
	 *  обязан рассказать о задачах, оставшихся активными после его смерти.
	 *  Обязательно через requestEscalation (.escalate-файл): крутящийся zombie-runTask
	 *  старого инстанса смотрит именно на файл, stage он затёр бы следующим setStage. */
	const escalateStale = (from: "fresh" | "dead" | "stale"): void => {
		const reason = from === "fresh"
			? "conductor перезапустился во время задачи — перезапусти (состояние: state.json)"
			: "conductor умер посреди задачи — перезапусти (состояние: state.json)";
		try {
			for (const t of findActiveTasks(projectRoot)) {
				// свои запущенные задачи ведёт runTask, эскалируем только чужие зависшие
				// (ключ — dir: id не уникальны между проектами, переезд инстанса не должен
				// ослепить на чужой зависшей задаче с тем же id)
				if (launched.has(t.dir)) continue;
				escalateTask(t, reason);
			}
		} catch {}
	};

	/** Транспортный пул для планировщика/runTask: tmux + rpc-карта этой сессии. */
	const pool: AgentPool = {
		ensure: ensureRpc,
		alive,
		sendTo,
		spawnSliceWorker: (task, sl, wt, model, transport) => supervisorFor(projectRoot).spawnSliceWorker(task, sl, wt, model, transport),
		waitForBootstrap: (a) => supervisorFor(projectRoot).waitForBootstrap(a),
		// только slice-агенты (имя «T-.../slice»); зарегистрированные не убиваем
		killAgent: async (a) => {
			if (a.name.includes("/")) await dropRpc(a, projectRoot);
		},
		// отказ транспорта rpc-агента (response.success=false / spawn) — валит этап; stderr —
		// диагностика (lastStderr), не триггер; tmux-агент ошибки не даёт, его смерть
		// ловит живость (debouncedAlive)
		agentError: (a) => (a.surface.kind === "rpc" ? supervisorFor(projectRoot).agentError(a) : null),
		// хвост экрана — эскалациям runTask (формат как у watchdog); у rpc-агента экрана нет
		paneTail: (a) => (a.surface.kind === "tmux" ? capturePane(a.surface.target) : null),
		// нотка в уведомления о завершении (PASS/ESCALATION/aborted): подагенты по снапшотам
		// и rpc-актёры по логам; tmux-актёр в noteRows не читается вовсе — ноль tmux-вызовов,
		// включая paneState/list-panes. Про основной tmux-worker нотка молчит: хвост экрана
		// без отметки времени, возраст неоткуда
		activityNote: (t) => staleDoneNote(t.stage, noteRows(t.cwd, t, Date.now())),
	};

	const launched = new Set<string>();

	/**
	 * Spawn-заявки подагентов и уборка после задач (шаг B) — в тике очереди под локом:
	 * resp — файловый транспорт, и два писателя (conductor и worker) в реестре — гонка.
	 * all — уже прочитанный тиком снимок (новых обходов каталога задач нет).
	 */
	const tickSpawns = async (cwd: string, all: TaskState[]): Promise<void> => {
		try {
			const reg = loadRegistry(cwd);
			const proto = ensureProtocol(cwd);
			// заявки активных задач: <task>/spawn/<role>.req.json без resp
			for (const t of all.filter(isActive)) {
				const spawnDir = path.join(t.dir, "spawn");
				let files: string[];
				try { files = fs.readdirSync(spawnDir); } catch { continue; } // заявок нет — каталога нет
				for (const f of files.filter((x) => x.endsWith(".req.json"))) {
					const respFile = path.join(spawnDir, f.replace(/\.req\.json$/, ".resp.json"));
					if (fs.existsSync(respFile)) continue; // уже отвечено — идемпотентность
					const resp = (body: Record<string, string>): void => atomicWrite(respFile, JSON.stringify(body));
					let req: SpawnReq | null = null;
					try { req = parseSpawnReq(JSON.parse(fs.readFileSync(path.join(spawnDir, f), "utf8"))); } catch {}
					if (!req) { resp({ error: "битая заявка: ожидался {v:1, role, prompt, pane?}" }); continue; }
					const name = spawnName(t.id, req.role);
					// повторный spawn того же role при живой записи — отказ (пере-спавн только после уборки)
					if (reg.agents.some((a) => a.name === name)) { resp({ error: `агент ${name} уже в реестре — пере-спавн только после уборки задачи` }); continue; }
					if (req.transport === "headless") {
						const parent = req.parent ?? t.agents?.worker;
						try {
							const agent = await supervisorFor(cwd).spawnAgent({
								name,
								task: req.prompt,
								transport: "headless",
								cwd: t.cwd,
								taskId: t.id,
								parentId: parent,
								role: "worker",
							});
							reg.agents.push(agent);
							saveRegistry(cwd, reg);
							resp({
								pane: agent.surface.instanceId ?? name,
								transport: "headless",
								instanceId: agent.surface.instanceId ?? name,
								sessionFile: agent.surface.sessionFile ?? "",
							});
						} catch (e) {
							resp({ error: `не удалось запустить headless-подагента: ${(e as Error).message}` });
						}
						continue;
					}
					const source = req.pane || process.env.TMUX_PANE;
					if (!source) { resp({ error: "нет родительской панели для split (в conductor'а нет $TMUX_PANE, в заявке нет pane)" }); continue; }
					// parent — заявитель: worker пишет своё имя (PI_CMDER_AGENT панели), fallback — worker задачи
					const parent = req.parent ?? t.agents?.worker;
					const branch = spawnBranch(t.id, req.role);
					// boot-промпт одной строкой (tmux/оболочка), по образцу bootstrap pipeline_register
					const who = parent ?? "?";
					const boot = `[pipeline] Ты подагент ${name} задачи ${t.id}, роль ${req.role}, поднял worker ${who}. Прочитай ${proto} (§подагенты) и выполни задание: ${req.prompt.replace(/\s+/g, " ")} Рабочая ветка ${branch} — создай от текущей рабочей ветки задачи. Работай автономно, без вопросов человеку, вопросы и допущения — в отчёт; ФИНАЛЬНЫЙ ШАГ — отчёт worker'у ${who}, merge и push решает он.`;
					try {
						const agent = await supervisorFor(cwd).spawnAgent({
							name,
							task: boot,
							transport: "tmux",
							cwd: t.cwd,
							taskId: t.id,
							parentId: parent,
							role: "worker",
							pane: source,
						});
						reg.agents.push(agent);
						saveRegistry(cwd, reg);
						resp({ pane: agent.surface.kind === "tmux" ? agent.surface.target : name });
					} catch (e) {
						resp({ error: `не удалось открыть панель: ${(e as Error).message}` });
					}
					continue;
				}
			}
			// ветки снятых задач читаются из req-файлов только тех задач, про которых реестр
			// знает, что у неё были подагенты: после уборки записей нет — обход больше не повторяется
			const spawnTasks = new Set(reg.agents.flatMap((a) => (a.task ? [a.task] : [])));
			const reqBranches = new Map<string, string[]>();
			for (const t of all.filter((x) => spawnTasks.has(x.id))) {
				const bs = new Set<string>();
				try {
					for (const f of fs.readdirSync(path.join(t.dir, "spawn"))) {
						if (!f.endsWith(".req.json")) continue;
						try {
							const r = parseSpawnReq(JSON.parse(fs.readFileSync(path.join(t.dir, "spawn", f), "utf8")));
							if (r) bs.add(spawnBranch(t.id, r.role));
						} catch {}
					}
				} catch { continue; }
				if (bs.size) reqBranches.set(t.id, [...bs]);
			}
			const plan = pruneSpawn(reg.agents, all, reqBranches);
			if (!plan.remove.length && !plan.branches.length) return;
			for (const a of plan.remove) {
				// только «наша» панель — каталог сессий признак (тот же критерий, что у свипа сирот);
				// панели уже нет — killPane бросает, запись это не отменяет
				if (a.surface.kind === "tmux") {
					if (supervisorFor(cwd).isActive(a)) {
						await supervisorFor(cwd).killAgent(a);
					} else if (fs.existsSync(panelSessionDir(cwd, a.name))) {
						try { killPane(a.surface.target); } catch {}
						deadStreaks.delete(a.surface.target); // переиспользованный id панели не должен помнить старый счётчик мёртвых проб
					}
				}
				if (a.surface.kind === "headless") await supervisorFor(cwd).killAgent(a);
			}
			const names = new Set(plan.remove.map((a) => a.name));
			reg.agents = reg.agents.filter((a) => !names.has(a.name));
			saveRegistry(cwd, reg);
			for (const b of plan.branches) {
				// «-d», не branchDelete (он «-D» force): неслитая ветка переживает уборку — решение человека
				try { git(cwd, "branch", "-d", b); } catch {}
			}
		} catch (e) {
			notify(`[commander] spawn: тик заявок сломался — ${(e as Error)?.message ?? e}`);
		}
	};

	const queueTimer = setInterval(() => {
		// один инстанс на проект: тело тика — только под держанием лока (попытка — внутри tickAsConductor)
		const g = gateFor(projectRoot);
		if (g) void tickAsConductor(g, async () => {
			// один обход каталога задач на тик: очередь и spawn-заявки читают один снимок
			const all = taskHistory(projectRoot);
			await tickQueue({ cwd: projectRoot, pool, launched, notify, escalate: escalateTask, tasks: all });
			await tickSpawns(projectRoot, all);
		}, escalateStale).catch((e) => notify(`[commander] очередь: тик сломался: ${(e as Error)?.message ?? e}`));
	}, 3000);
	queueTimer.unref();

	/** Watchdog: зацикливание/простой агентов в активных этапах → nudge → авто-эскалация. */
	const regAgent = (cwd: string, name?: string): Agent | undefined =>
		name ? loadRegistry(cwd).agents.find((x) => x.name === name) : undefined;
	const wdActors = (cwd: string, t: TaskState): Agent[] => {
		if (t.stage === "worker" && t.mode === "sliced" && t.round === 1) {
			return supervisorFor(cwd).agentsForTask(t.id).filter((agent) => supervisorFor(cwd).alive(agent));
		}
		if (t.stage === "judge") return [regAgent(cwd, t.agents?.planner), regAgent(cwd, t.agents?.judge)].filter((a): a is Agent => !!a); // planner ∥ judge
		if (t.stage === "worker") {
			// подагенты задачи — актёры того же этапа (шаг B): смерть панели даёт «актёр <подагент>
			// мёртв» с хвостом ЕГО экрана, а не тонет в idle-пороге worker'а; чужие parent — мимо
			const agents = loadRegistry(cwd).agents;
			const worker = agents.find((a) => a.name === t.agents?.worker);
			if (!worker) return [];
			return [worker, ...subagentsOf(agents, t.id).filter((a) => a.parent === worker.name)];
		}
		return [regAgent(cwd, t.agents?.planner)].filter((a): a is Agent => !!a); // decompose
	};
	/** Каталог сессий актёра: панель conductor'а (--session-dir) — свой, чужая панель — null
	 *  (её логи не наши); slice-агент — каталог задачи; остальные — rpc. Общий для read-loop
	 *  детекта и «чем закончился ход» — путь один, иначе watchdog судил бы по разным местам. */
	const wdSessionDir = (cwd: string, t: TaskState, a: Agent): string | null => {
		if (a.surface.kind === "tmux") {
			// панель, поднятая conductor'ом (--session-dir), — каталог есть; чужая панель (kind=tmux) — null
			const d = a.surface.sessionDir ?? panelSessionDir(cwd, a.name);
			return fs.existsSync(d) ? d : null;
		}
		return supervisorFor(cwd).sessionDir(a);
	};
	/** Завершённый ход актёра по журналу его сессий: tmux-панели больше негде узнать,
	 *  что агент замолчал (обрезанный лимитом вывод, ошибка провайдера). null — хода нет,
	 *  ход идёт или каталога сессий нет (чужая панель, поднятая не conductor'ом). */
	const turnAgoOf = (cwd: string, t: TaskState, a: Agent): { agoMs: number; stopReason?: string } | null => {
		const d = wdSessionDir(cwd, t, a);
		return d ? turnState(d, Date.now()) : null;
	};

	const WD = wdConfig(); // пороги c учётом env PI_CMDER_*
	const wd = new Watchdog();
	const wdTimer = setInterval(() => {
		// watchdog не наблюдает, пока этот инстанс не держит проект: heldNow — итог последнего
		// tryHold, право появляется с первым тиком очереди (ритмы разные — второго tryHold не нужно)
		if (!gateFor(projectRoot)?.heldNow()) return;
		const cwd = projectRoot;
		// tick — async: ошибка вне пер-задачной обёртки (напр. readdir .pi/pipeline) ушла бы
		// как unhandled rejection из setInterval и уложила бы conductor вместе с rpc-детьми
		wd.tick(cwd, {
			alive,
			notify,
			sendTo: (a, l) => sendTo(a, l, cwd),
			settledAgo: (a) => (a.surface.kind === "rpc" ? supervisorFor(cwd).settledAgo(a) : null),
			turnAgo: (t, a) => turnAgoOf(cwd, t, a),
			sessionDir: (t, a) => wdSessionDir(cwd, t, a),
			actors: (t) => wdActors(cwd, t),
			plannerOf: (t) => regAgent(cwd, t.agents?.planner) ?? null,
			// чей экран есть — решает вызывающий код (watchdog про транспорты не знает);
			// capturePane не бросает: панель не снялась — эскалация уходит без хвоста
			paneTail: (a) => (a.surface.kind === "tmux" ? capturePane(a.surface.target) : null),
		}).catch((e) => notify(`[commander] watchdog: тик сломался — ${(e as Error)?.message ?? e}`));
		// сироты среди панелей реестра: только под держанием лока, capture — только в момент закрытия
		try {
			sweepOrphanRows(orphanRows(Date.now(), listPanes(), loadRegistry(cwd).agents, process.env.TMUX_PANE ?? "", (name) => fs.existsSync(panelSessionDir(cwd, name))), { tail: (pane) => formatPaneTail(capturePane(pane)), notify, kill: killPane });
		} catch (e) {
			notify(`[commander] свип панелей-сирот: тик сломался — ${(e as Error)?.message ?? e}`);
		}
	}, WD.tickMs);
	wdTimer.unref();

	/** Снимок состояния панели; панели нет / tmux упал — для обзора это мёртвая панель. */
	const tmuxSnap = (target: string): { dead: boolean; cmd: string } => {
		try {
			return paneState(target);
		} catch {
			return { dead: true, cmd: "" };
		}
	};

	/** Пробка шапки pipeline_agents: та же карта deadStreaks и та же deadStreakHit, что у
	 *  наблюдения, но на уже снятом снимке — второго list-panes нет. Одиночное «мёртв»
	 *  (оболочка-враппер на старте панели, tmux на секунду не ответил) — ещё не смерть:
	 *  «✗ МЁРТВ» только со второй подряд пробы, как обещано в README. Без пробки остаются
	 *  сырые выборки: pipeline_register и pipeline_remove dead=true (см. README, «Мёртвый агент»). */
	const probedSnap = (target: string, snap: { dead: boolean; cmd: string }): boolean =>
		deadStreakHit(deadStreaks, target, paneLooksAlive(snap.dead, snap.cmd));

	/** Строки активности актёра: сам актёр + его подагенты (снапшоты, которые пишет
	 *  расширение subagents в каталог сессий актёра). withTail=true (умолчание — обзор
	 *  по запросу человека) снимает экран tmux-панели (capture-pane); withTail=false —
	 *  capture-pane нет: состояние панели берётся из переданного `pane` (уже снятый
	 *  вызывающим код снимок — иначе на актёра приходилось два `list-panes`), без `pane`
	 *  снимает сама одним `list-panes`. Мёртвый/спящий актёр не бросает: нет экрана/логов —
	 *  «экран не снялся»/«нет данных», подагентов просто не будет.
	 *  Пригодился Task 5: LoopDeps.activityNote собирает нотку уведомлений через noteRows. */
	const agentRows = (cwd: string, a: Agent, now: number, withTail = true, pane?: { dead: boolean; cmd: string } | null): ActorRow[] => {
		const sessionDir = a.surface.kind === "tmux" ? a.surface.sessionDir ?? panelSessionDir(cwd, a.name) : supervisorFor(cwd).sessionDir(a);
		let doing: string;
		let ageSec = 0;
		if (a.surface.kind === "tmux") {
			if (withTail) {
				// первая непустая строка хвоста экрана; упавший capturePane даёт "" — та же строка, что и пустая панель
				doing = formatPaneTail(capturePane(a.surface.target)).split(" | ")[0] || "экран не снялся";
			} else {
				// панель вторым разом не читаем: состояние — уже снятый вызывающим код снимок
				// (pipeline_agents зовёт paneState строкой выше), без него — один list-panes здесь
				const s = pane ?? tmuxSnap(a.surface.target);
				doing = !s.dead ? (paneLooksAlive(false, s.cmd) ? "жив" : "оболочка") : "мёртв";
			}
		} else {
			const tool = lastToolFromSession(sessionDir, now); // спящий rpc / нет логов — null
			doing = tool?.doing ?? "нет данных";
			ageSec = tool?.ageSec ?? 0;
		}
		// кто подагента — «w1/repro»: в снапшоте только slug-id, префикс актёра навешиваем здесь
		return [
			{ who: a.name, doing, ageSec, stale: false, kind: "actor", transport: a.surface.kind },
			...subagentRows(sessionDir, now).map((r) => ({ ...r, who: `${a.name}/${r.who}` })),
		];
	};

	/** Единый формат строки активности: модуль отдаёт голое `doing` без декора,
	 *  возраст и «снапшот молчит» — ответственность вывода. */
	const activityLine = (r: ActorRow): string =>
		`${r.who} · ${r.doing}${r.ageSec > 0 ? ` · ${r.ageSec} с назад` : ""}${r.stale ? " · снапшот молчит" : ""}`;

	/** Блок под строкой агента/этапа: сам актёр — двумя пробелами, подагенты — шестью и «⌄ ». */
	const activityBlock = (rows: ActorRow[]): string[] => [
		`  ${activityLine(rows[0])}`,
		...rows.slice(1).map((r) => `      ⌄ ${activityLine(r)}`),
	];

	const supervisorRows = (statuses: AgentStatus[]): ActorRow[] => statuses.map((status) => ({
		who: status.name,
		doing: status.currentTool ?? status.state,
		ageSec: status.lastEventAt ? Math.max(0, Math.round((Date.now() - Date.parse(status.lastEventAt)) / 1000)) : 0,
		stale: false,
		kind: "actor" as const,
		transport: status.transport,
	}));

	/** Строки slice-воркеров: реестр их не знает (spawnSliceWorker поднимает in-memory
	 *  rpc на время задачи), каталог сессий живёт у задачи: <task>/sessions/<slice>.
	 *  Читаем каталог, а не rpcAgents: слайс, убитый при abort, оставляет тот же каталог —
	 *  нотка «кто дышит после завершения» замечает подагента, доламывающего после смерти воркера.
	 *  Пустой слайс (ни лога, ни снапшотов) строки не даёт. */
	const sliceRows = (t: TaskState, now: number): ActorRow[] => {
		const out: ActorRow[] = [];
		let names: string[];
		try {
			names = fs.readdirSync(path.join(t.dir, "sessions"));
		} catch {
			return out; // не sliced-задача — каталога сессий нет
		}
		for (const s of names) {
			const d = path.join(t.dir, "sessions", s);
			const tool = lastToolFromSession(d, now); // не-каталог/пусто — null (ENOTDIR ловится внутри)
			if (tool) out.push({ who: `${t.id}/${s}`, doing: tool.doing, ageSec: tool.ageSec, stale: false, kind: "actor", transport: "rpc" });
			out.push(...subagentRows(d, now).map((r) => ({ ...r, who: `${t.id}/${s}/${r.who}` })));
		}
		return out;
	};

	/** Строки для нотки «после завершения активен»: подагенты (возраст есть всегда) и
	 *  rpc-актёр, если у него есть лог. Собственную строку tmux-актёра не вычисляем
	 *  вообще: в нотке tmux-актёр не участвует (хвост экрана без отметки времени) —
	 *  отсюда ноль tmux-вызовов и у хука.
	 *  Если rows переданы (показания, которые pipeline_status уже напечатал) — только
	 *  фильтруем их по `kind`/`transport` самой строки: второй читки лога/снапшотов нет,
	 *  показаний на вызов ровно одни, и имя актёра не спутается с именем подагента. */
	const noteRows = (cwd: string, t: TaskState, now: number, rows?: ActorRow[]): ActorRow[] => {
		if (rows) return rows.filter(noteEligible);
		const out: ActorRow[] = [];
		for (const name of [...new Set(Object.values(t.agents ?? {}))]) {
			const a = regAgent(cwd, name);
			if (!a) continue;
			if (a.surface.kind === "tmux") {
				// только его подагенты — их каталог читается с диска, без tmux
				out.push(...subagentRows(a.surface.sessionDir ?? panelSessionDir(cwd, a.name), now).map((r) => ({ ...r, who: `${a.name}/${r.who}` })));
				continue;
			}
			const rs = agentRows(cwd, a, now, false); // rpc: лог сессий + снапшоты, без tmux
			if (rs[0].doing !== "нет данных") out.push(rs[0]);
			out.push(...rs.slice(1));
		}
		out.push(...sliceRows(t, now)); // slice-воркеров в реестре нет — их строки с диска задачи
		return out;
	};

	/** По докам pi (extensions.md) ресурсы сессии обязаны закрываться в
	 *  session_shutdown: после /new, /resume, /reload создаётся новый инстанс,
	 *  а старые таймеры и rpc-дети дали бы два conductor'а на одну задачу. */
	pi.on("session_start", (_event, ctx) => {
		extensionContext = ctx;
	});
	pi.on("session_shutdown", () => {
		clearInterval(queueTimer);
		clearInterval(wdTimer);
		void Promise.all([...supervisors.values()].map((supervisor) => supervisor.close())).catch(() => {});
		supervisors.clear();
	});

	pi.registerTool({
		name: "pipeline_run",
		label: "pipeline_run",
		description:
			"Запустить pipeline-цепочку worker→planner→judge. spec — путь к spec.md или текст задачи (обязателен раздел «Критерии приёмки»). agents — явный набор имён (для параллельных задач); по умолчанию первые зарегистрированные по ролям. Если агенты заняты — задача в очередь, стартует автоматически. slices — fan-out: planner дробит spec на 2..6 слайсов, воркеры параллельно в git worktrees (нужен git + чистое дерево + rpc-воркер). Loop идёт фоном, результат придёт сообщением.",
		parameters: Type.Object({
			spec: Type.String({ description: "Путь к spec.md или текст задачи" }),
			max_rounds: Type.Optional(Type.Number({ description: "Максимум раундов (default 3)" })),
			slices: Type.Optional(Type.Number({ description: "fan-out: 2..6 слайсов, параллельные воркеры в git worktrees" })),
			agents: Type.Optional(
				Type.Object({
					worker: Type.Optional(Type.String({ description: "имя worker-агента" })),
					planner: Type.Optional(Type.String({ description: "имя planner-агента" })),
					judge: Type.Optional(Type.String({ description: "имя judge-агента" })),
				}),
			),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const { agents, problems } = await resolveAgents(pool, cwd, p.agents);
			if (problems.length) return text("Pipeline не запущен:\n- " + problems.join("\n- "));

			let specText: string;
			if (fs.existsSync(p.spec) && fs.statSync(p.spec).isFile()) specText = fs.readFileSync(p.spec, "utf8");
			else specText = p.spec;
			if (!/критерии приёмки/i.test(specText))
				return text("В spec нет раздела «Критерии приёмки» — судье нечем сверять. Шаблон: PROTOCOL.md §spec. Добавь и запусти заново.");

			// Sliced-режим (fan-out): planner дробит spec, воркеры параллельно в worktrees.
			let mode: "serial" | "sliced" = "serial";
			let sliceCount: number | undefined;
			if (p.slices !== undefined) {
				if (!Number.isInteger(p.slices) || p.slices < 2 || p.slices > 6) return text("slices: нужно целое 2..6.");
				if (!isRepo(cwd) || !isClean(cwd)) return text("slices: нужен git-репо с чистым деревом (закоммить/убери незакоммиченное).");
				const w = agents.find((a) => a.role === "worker");
				if (!w || (w.surface.kind !== "rpc" && w.surface.kind !== "tmux"))
					return text(`slices: worker должен быть rpc или tmux (у «${w?.name ?? "?"}» — ${w?.surface.kind ?? "?"}); slice-воркеры conductor поднимает сам в git worktrees.`);
				mode = "sliced";
				sliceCount = p.slices;
			}

			let base_head: string | null = null;
			try {
				base_head = head(cwd);
			} catch {}
			if (p.slices !== undefined && !base_head)
				return text("slices: в репо нет ни одного коммита — worktree не от чего создать. Сделай базовый коммит.");

			const root = PIPELINE_DIR(cwd);
			ensureProtocol(cwd);
			let id = `T-${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`;
			while (fs.existsSync(path.join(root, id))) id += "x"; // параллельный запуск в ту же секунду
			const dir = path.join(root, id);
			fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
			atomicWrite(path.join(dir, "spec.md"), specText.trimEnd() + "\n");

			const task: TaskState = {
				id,
				dir,
				base_head,
				cwd,
				round: 1,
				stage: "worker",
				max_rounds: p.max_rounds ?? 3,
				history: [],
				agents: Object.fromEntries(ROLES.map((r) => [r, agents.find((a) => a.role === r)!.name])),
				mode,
				slice_count: sliceCount,
				started_at: new Date().toISOString(),
				stage_started_at: new Date().toISOString(),
			};
			saveState(task);

			const who = agents.map((a) => `${a.role}=${a.name}(${surfaceStr(a)})`).join(", ");
			const busy = busyAgents(cwd, id);
			const conflicts = agents.filter((a) => busy.has(a.name)).map((a) => `${a.name} занят: ${busy.get(a.name)}`);
			if (conflicts.length) {
				task.stage = "queued";
				saveState(task);
				return text(`${id} поставлен в очередь (агенты заняты: ${conflicts.join(", ")}). Стартует автоматически, когда освободятся. Прогресс: pipeline_status.`);
			}
			launchTask(task, agents, pool, notify, launched);
			return text(`${id} запущен: round 1 → ${mode === "sliced" ? `decompose → ${sliceCount} slice-воркера (worktrees)` : "worker"}. Агенты: ${who}. Прогресс: pipeline_status. Результат придёт сообщением.`);
		},
		renderCall(args, theme) {
			const sel = args.agents as Record<string, string> | undefined;
			const sub = sel ? ` [${ROLES.filter((r) => sel[r]).map((r) => sel[r]).join(", ")}]` : "";
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_run ")) + theme.fg("muted", `${args.spec}${sub}`));
		},
	});

	pi.registerTool({
		name: "pipeline_template",
		label: "pipeline_template",
		description:
			"Шаблоны инициализации нового проекта. Без name — список доступных шаблонов. name (например basic) — скопировать все файлы шаблона (каталог templates/<name>/ пакета) в корень текущего проекта; возможно только если в проекте ещё нет task.md (проект ещё не инициализирован). Новые шаблоны — новые директории в templates/, код не меняется.",
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Имя шаблона — директория в templates/ пакета (например basic). Без name — список шаблонов." })),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			if (!p.name) {
				const list = listTemplates();
				return list.length
					? text(`Доступные шаблоны: ${list.join(", ")}. Применить в этом проекте: pipeline_template name=<имя>.`)
					: text("Шаблоны не найдены (каталог templates/ пакета пуст).");
			}
			try {
				const { copied } = applyTemplate(p.name, cwd);
				return text(`Шаблон «${p.name}» применён в ${cwd}: ${copied.join(", ")}. Дальше: при необходимости подправь task.md под проект, зарегистрируй агентов (pipeline_register) и запусти pipeline по task.md.`);
			} catch (e) {
				return text(`Шаблон «${p.name}» не применён: ${(e as Error).message}`);
			}
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_template ")) + theme.fg("muted", args.name ?? "список"));
		},
	});

	pi.registerTool({
		name: "pipeline_status",
		label: "pipeline_status",
		description: "Статус pipeline-задач. Без id — все активные + последние завершённые; id — конкретная.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "id задачи (T-...)" })),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const supervised = await supervisorFor(cwd).listAgents();
			const render = (t: TaskState) => {
				const active = t.stage === "worker" || t.stage === "planner" || t.stage === "judge";
				// сколько этап идёт — главный вопрос при «что там моя задача», и он же
				// сигнал «пора смотреть» (watchdog эскалирует на hardIdle/stageHard)
				const startedAt = active && t.stage_started_at ? Date.parse(t.stage_started_at) : NaN;
				const age = Number.isFinite(startedAt) ? ` (${Math.max(0, Math.round((Date.now() - startedAt) / 60000))} мин в этапе)` : "";
				const lines = [`${t.id}: stage=${t.stage} round=${t.round}/${t.max_rounds}${age}${t.agents ? ` [${Object.values(t.agents).join(", ")}]` : ""}`];
				// «кто чем занят прямо сейчас»: актёры задачи и их подагенты; экран tmux
				// снимается только здесь — этот инструмент дёргает человек, а не тики.
				// Нотка фильтрует эти же напечатанные строки: показаний на вызов ровно одни
				const printed: ActorRow[] = [];
				for (const name of [...new Set(Object.values(t.agents ?? {}))]) {
					const a = regAgent(cwd, name);
					if (!a) continue;
					const rows = agentRows(cwd, a, Date.now());
					lines.push(...activityBlock(rows));
					printed.push(...rows);
				}
				// slice-воркеры — ветки воркера: печатаем только пока слайсы работают
				// (sliced round 1), в нотку фильтруются из printed на общих основаниях —
				// убитый при abort слайс с доламывающим подагентом виден и на терминальном этапе
				const sl = sliceRows(t, Date.now());
				if (t.stage === "worker" && t.mode === "sliced" && t.round === 1) for (const r of sl) lines.push(`      ⌄ ${activityLine(r)}`);
				printed.push(...sl);
				const extra = supervisorRows(supervised.filter((status) => status.taskId === t.id))
					.filter((row) => !printed.some((printedRow) => printedRow.who === row.who));
				if (extra.length) lines.push(...extra.map((row) => `      ⌄ ${activityLine(row)}`));
				printed.push(...extra);
				const actNote = staleDoneNote(t.stage, noteRows(cwd, t, Date.now(), printed));
				if (actNote) lines.push(actNote);
				if (t.notes) lines.push(`notes: ${t.notes}`);
				for (const h of t.history) lines.push(`round ${h.round}: ${h.verdict}${h.issues.length ? ` (${h.issues.length} issues)` : ""}${h.notes ? ` — ${h.notes}` : ""}`);
				for (const e of fs.existsSync(t.dir) ? fs.readdirSync(t.dir, { withFileTypes: true }) : []) {
					if (e.isDirectory() && e.name.startsWith("round-")) {
						const files = fs.readdirSync(path.join(t.dir, e.name));
						lines.push(`${e.name}: ${files.join(", ") || "—"}`);
					}
				}
				return lines.join("\n");
			};
			if (p.id) {
				const t = readState(cwd, p.id);
				return text(t ? render(t) : `Задача ${p.id} не найдена.`);
			}
			const all = taskHistory(cwd); // один обход каталога на вызов инструмента
			const active = all.filter(isActive);
			const queued = all.filter((t) => t.stage === "queued");
			const done = all.filter((t) => !isActive(t) && t.stage !== "queued").slice(-3);
			if (!active.length && !queued.length && !done.length) return text("Задач нет.");
			let out = active.length ? `Активные:\n\n${active.map(render).join("\n\n")}` : "Активных нет.";
			// почему стоит в очереди — из-за какого агента и какой задачи (иначе «ждёт» ни о чём)
			const whyQueued = (t: TaskState) => {
				const busy = busyFrom(all, t.id);
				const wait = [...new Set(Object.values(t.agents ?? {}).filter((n): n is string => !!n && busy.has(n)))].map((n) => `${n}: ${busy.get(n)}`);
				return wait.length ? ` (ждёт: ${wait.join(", ")})` : "";
			};
			if (queued.length) out += `\n\nВ очереди: ${queued.map((t) => `${t.id} [${Object.values(t.agents ?? {}).join(", ")}]${t.mode === "sliced" ? ` slices=${t.slice_count}` : ""}${whyQueued(t)}`).join(", ")}`;
			return text(out + (done.length ? `\n\nПоследние: ${done.map((t) => `${t.id} [${t.stage}] ${t.notes ?? ""}`).join("; ")}` : ""));
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_status ")) + theme.fg("muted", args.id ?? "все"));
		},
	});

	pi.registerTool({
		name: "pipeline_register",
		label: "pipeline_register",
		description:
			"Зарегистрировать pipeline-агента и отправить bootstrap. kind=tmux: существующая pi-сессия в tmux-пане (pane). kind=tmux-auto: conductor сам откроет отдельное окно с pi. kind=tmux-split: откроет split-панель в окне conductor'а (все агенты видны сразу). kind=rpc: conductor поднимет `pi --mode rpc` (model, cwd опциональны) — невидимый транспорт, для отладки. По умолчанию ВСЕГДА без pane — tmux-split (видимая плитка: агент, его tool-вызовы и подагенты на экране), с pane — tmux. cwd у tmux-панели задаёт рабочий каталог задачи (панель иначе наследует каталог conductor'а). yolo=true: панель/окно запускается с `pi --yolo` (автономно, без вопросов и guard'ов; kind=tmux-auto/split). Разрешено несколько агентов на роль (для параллельных задач).",
		parameters: Type.Object({
			name: Type.String({ description: "Имя агента" }),
			role: Type.String({ description: "Роль: worker | planner | judge" }),
			kind: Type.Optional(Type.Union([Type.Literal("tmux"), Type.Literal("tmux-auto"), Type.Literal("tmux-split"), Type.Literal("rpc"), Type.Literal("headless")], { description: "default: tmux, если дан pane, иначе tmux-split (плитка в окне conductor'а — агенты и их подагенты видны); tmux-auto = отдельное окно" })),
			pane: Type.Optional(Type.String({ description: "tmux-панель, например %12" })),
			model: Type.Optional(Type.String({ description: "модель (kind=rpc)" })),
			cwd: Type.Optional(Type.String({ description: "рабочий каталог агента (kind=rpc и tmux-auto/split; default: каталог проекта conductor'а). Без него панель наследует каталог панели conductor'а." })),
			yolo: Type.Optional(Type.Boolean({ description: "запустить pi с --yolo (kind=tmux-auto/split)" })),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const role = p.role as Role;
			if (!ROLES.includes(role)) return text(`Неизвестная роль «${p.role}». Допустимо: ${ROLES.join(", ")}.`);
			if (!agentNameOk(p.name)) return text(`Имя «${p.name}» не годится: слэши и «.»/«..» запрещены — из имени собирается каталог сессий агента.`);
			const kind = p.kind ?? (p.pane ? "tmux" : "tmux-split");
			if (kind === "headless") return text("headless is one-shot; use rpc or tmux for persistent pipeline agents");
			let surface: Agent["surface"];
			// bootstrap-строка одна на все kind (раньше была продублирована в двух местах)
			const proto = ensureProtocol(cwd);
			const boot = `[pipeline] Ты агент ${p.name} в pipeline, роль: ${role}. Прочитай ${proto} (раздел «${role}» + общие правила + §Q&A) и ответь одним словом «готов». Задачи будут приходить как [pipeline T-... R-n → ${role}].`;
			if (kind === "tmux") {
				if (!p.pane) return text("Для kind=tmux нужен pane (например %12).");
				if (!tmuxAlive(p.pane)) return text(`Панель ${p.pane} не найдена или pi в ней не запущен (tmux list-panes: проверь номер).`); // после пробки живости: оболочка в панели — тоже сюда
				// перезапись rpc-регистрации tmux-панелью: процесс-сирота держит занятость невидимо
				await dropRpc(p.name, cwd);
				surface = { kind: "tmux", target: p.pane, model: p.model };
			} else if (kind === "tmux-auto" || kind === "tmux-split") {
				const source = process.env.TMUX_PANE;
				if (!source) return text("tmux-auto/split: pi не запущен внутри tmux (нет $TMUX_PANE). Возьми kind=tmux (свою панель) или kind=rpc.");
				await dropRpc(p.name, cwd);
				try {
					// каталог сессий панели — до старта pi: watchdog читает его логи tool-вызовов
					const sessionDir = panelSessionDir(cwd, p.name);
					fs.mkdirSync(sessionDir, { recursive: true });
					const cmd = piPanelCmd({ cwd: p.cwd ?? cwd, sessionDir, yolo: p.yolo, agent: p.name });
					const pane = kind === "tmux-auto" ? createWindow(source, p.name, cmd) : createPane(source, cmd);
					surface = { kind: "tmux", target: pane, model: p.model };
					// boot — send-keys'ом после готовности TUI (argv pi роняет, см. sendBoot),
					// до записи в реестр: иначе «Bootstrap отправлен» при ещё не доставленном boot
					await sendBoot(pane, boot);
				} catch (e) {
					return text(`Не удалось открыть окно/панель: ${(e as Error).message}`);
				}
			} else {
				surface = { kind: "rpc", model: p.model, cwd: p.cwd ?? cwd };
				const rpcAgent: Agent = { name: p.name, role, surface, registeredAt: null };
				try {
					await dropRpc(p.name, cwd);
					await ensureRpc(rpcAgent, cwd);
					surface = rpcAgent.surface;
				} catch (e) {
					return text(`rpc-процесс не поднялся: ${(e as Error).message}. Проверь, что \`pi\` в PATH.`);
				}
				for (let k = 0; k < 6; k++) {
					const error = supervisorFor(cwd).agentError(rpcAgent);
					if (!alive(rpcAgent) || error) {
						await dropRpc(rpcAgent, cwd);
						return text(`rpc-процесс не поднялся${error ? `: ${error}` : ""}. Проверь, что \`pi\` в PATH.`);
					}
					await new Promise((r) => setTimeout(r, 50));
				}
			}
			const reg = loadRegistry(cwd);
			reg.agents = reg.agents.filter((a) => a.name !== p.name);
			const agent: Agent = { name: p.name, role, surface, registeredAt: new Date().toISOString() };
			reg.agents.push(agent);
			saveRegistry(cwd, reg);
			// tmux-auto/split: boot доставлен sendBoot до записи в реестр (см. выше)
			if (kind === "tmux") sendLine(p.pane!, boot);
			else if (kind === "rpc") await sendTo(agent, boot, cwd);
			return text(`Зарегистрирован: ${p.name} (${role}, ${surfaceStr(agent)}). Bootstrap отправлен — проверь ответ «готов».`);
		},
		renderCall(args, theme) {
			// без kind и pane дефолт — split (см. description): пустая скобка в_surface врала бы «register w1 → worker ()»
			const surf = args.kind === "rpc" ? `rpc${args.model ? ` ${args.model}` : ""}` : args.pane ?? (args.kind ?? "split");
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_register ")) + theme.fg("muted", `${args.name} → ${args.role} (${surf})`));
		},
	});

	pi.registerTool({
		name: "pipeline_agents",
		label: "pipeline_agents",
		description: "Список зарегистрированных pipeline-агентов: роль, транспорт, живость; активные задачи и занятость. Мёртвые агенты остаются в реестре — удалять: pipeline_remove name=... или dead=true.",
		parameters: Type.Object({}),
		async execute(_id, _p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const reg = loadRegistry(cwd);
			const supervised = await supervisorFor(cwd).listAgents();
			// человек видит, кто держит проект, не гадая, из какого окна смотреть; pid — из файла, виден и мёртвый владелец до захвата
			const lines: string[] = [];
			const own = conductorOwner(cwd);
			lines.push(!own
				? "conductor: нет (очередь стоит — откройте сессию conductor'а)"
				: own.pid === process.pid
					? `conductor: ${own.pid} (эта сессия)`
					: `conductor: ${own.pid} (не эта сессия — очередь отсюда не тикает)`);
			if (!reg.agents.length && supervised.length === 0) return text([...lines, "Никто не зарегистрирован. pipeline_register name=... role=... [pane=... | kind=rpc]"].join("\n"));
			const all = taskHistory(cwd); // один обход каталога на вызов
			const busy = busyFrom(all);
			lines.push(...reg.agents.flatMap((a) => {
				// одно снятие list-panes на актёра: снимок питает и шапку, и строку активности
				// (раньше agentRows(..., false) звала paneState вторым разом). Шапка — через
				// пробку probedSnap на этом же снимке (без второго вызова tmux): «✗ МЁРТВ»
				// только после двух подряд мёртвых проб, как обещано в README
				const target = a.surface.kind === "tmux" ? a.surface.target : "";
				const snap = target ? tmuxSnap(target) : null;
				const ok = snap ? probedSnap(target, snap) : alive(a);
				const b = busy.get(a.name);
				return [
					`${a.name} — ${a.role}, ${surfaceStr(a)} ${ok ? "✓" : "✗ МЁРТВ"}${b ? ` (занят: ${b})` : ""}`,
					// подагенты видны вне привязки к задаче; экран не снимаем — инструмент дёргают часто
					...activityBlock(agentRows(cwd, a, Date.now(), false, snap)),
				];
			}));
			const known = new Set(reg.agents.map((a) => a.name));
			const extra = supervisorRows(supervised).filter((row) => !known.has(row.who));
			if (extra.length) lines.push(...extra.map((row) => `  ${activityLine(row)}`));
			const count = (transport: string) => supervised.filter((item) => item.transport === transport).length;
			lines.push(`supervisor: ${supervised.length} instances (rpc=${count("rpc")}, tmux=${count("tmux")}, headless=${count("headless")})`);
			const active = all.filter(isActive);
			lines.push(active.length ? `активные: ${active.map((t) => `${t.id} [${t.stage}] R${t.round}`).join(", ")}` : "активных задач нет");
			return text(lines.join("\n"));
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_agents ")));
		},
	});

	pi.registerTool({
		name: "pipeline_remove",
		label: "pipeline_remove",
		description:
			"Удалить pipeline-агента из реестра (мёртвые tmux-панели/rpc-процессы остаются в реестре навсегда, если не удалять). name — конкретный агент; dead=true — всех мёртвых сразу; force — удалить даже занятого (его задачи будут остановлены). Для rpc-агента процесс убивается.",
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Имя агента из реестра" })),
			dead: Type.Optional(Type.Boolean({ description: "Удалить всех мёртвых (name игнорируется)" })),
			force: Type.Optional(Type.Boolean({ description: "Удалить даже если агент занят в активной/очередной задаче (задача остановится)" })),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const reg = loadRegistry(cwd);
			if (!reg.agents.length) return text("Реестр пуст — удалять некого.");
			// мёртвых — сырым снимком (как pipeline_register): сразу после смерти панели
			// пробка ещё отвечает «жив» и dead=true давало «Мёртвых агентов нет».
			// Спящие rpc не трогаем: для них «нет процесса» — норма, а не смерть.
			const sleeping = p.dead ? reg.agents.filter(dormantRpc) : [];
			const sleepNote = sleeping.length ? `не тронуты (rpc ещё не подняты этим процессом conductor'а, поднимутся по требованию): ${sleeping.map((a) => a.name).join(", ")}` : "";
			const targets = p.name ? reg.agents.filter((a) => a.name === p.name) : p.dead ? reg.agents.filter((a) => !aliveRaw(a) && !dormantRpc(a)) : [];
			if (p.name && !targets.length) return text(`Агент «${p.name}» не найден в реестре (pipeline_agents).`);
			if (!p.name && !targets.length) return text([p.dead ? "Мёртвых агентов нет — реестр чистый." : "Укажи name или dead=true.", sleepNote].filter(Boolean).join("\n"));
			const all = taskHistory(cwd); // один обход каталога на вызов
			const busy = busyFrom(all);
			const out: string[] = [];
			for (const a of targets) {
				const b = busy.get(a.name);
				if (b && !p.force) {
					out.push(`пропущен ${a.name} (занят: ${b}); чтобы удалить — force=true (задача остановится)`);
					continue;
				}
				if (b) {
					for (const t of all.filter(isClaiming)) {
						if (Object.values(t.agents ?? {}).includes(a.name)) {
							stopTask(t, `агент ${a.name} удалён из реестра (force)`);
							out.push(`задача ${t.id} остановлена (агент ${a.name} занят в ней)`);
						}
					}
				}
				await dropRpc(a, cwd);
				// счётчик мёртвых проб этой панели больше не нужен: id панели после рестарта
				// tmux-сервера может достаться другой, а старый streak≥2 выдал бы её мёртвой
				if (a.surface.kind === "tmux") deadStreaks.delete(a.surface.target);
				reg.agents = reg.agents.filter((x) => x.name !== a.name);
				out.push(`удалён: ${a.name} (${a.role}, ${surfaceStr(a)})`);
			}
			saveRegistry(cwd, reg);
			return text([out.join("\n"), sleepNote].filter(Boolean).join("\n"));
		},
		renderCall(args, theme) {
			const what = args.name ?? (args.dead ? "все мёртвые" : "?");
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_remove ")) + theme.fg("muted", what + (args.force ? " force" : "")));
		},
	});

	pi.registerTool({
		name: "pipeline_send",
		label: "pipeline_send",
		description: "Отправить сообщение зарегистрированному pipeline-агенту (отладка, ручная помощь, ad-hoc). Не часть chain-протокола.",
		parameters: Type.Object({
			name: Type.String({ description: "Имя агента из реестра" }),
			message: Type.String({ description: "Сообщение (для tmux — одна строка, для rpc — можно многострочное)" }),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const a = loadRegistry(cwd).agents.find((x) => x.name === p.name);
			if (!a) return text(`Агент «${p.name}» не найден в реестре.`);
			if (a.surface.kind === "rpc") await ensureRpc(a, cwd);
			if (!alive(a)) return text(`Агент ${p.name}: не жив.`);
			await sendTo(a, p.message, cwd);
			return text(`Отправлено в ${p.name} (${surfaceStr(a)}).`);
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_send ")) + theme.fg("muted", `${args.name}: ${String(args.message).slice(0, 60)}`));
		},
	});

	pi.registerTool({
		name: "pipeline_spawn",
		label: "pipeline_spawn",
		description:
			"Поднять подагента проекта в видимой tmux-панели под панелью вызывающего — вместо голого tmux split-window (см. PROTOCOL.md §подагенты). Проводник обрабатывает заявку в своём тике: открывает панель, регистрирует агента <role>~<T-id>, отвечает id панели; подагент работает на ветке agent/<T-id>/<role> и не спрашивает человека. Ждать ответа до 30 с: «заявку не взял» — значит сессия conductor'а не открыта (очередь без держателя лока стоит осознанно). После завершения задачи панель, запись реестра и слитая ветка убираются.",
		parameters: Type.Object({
			task: Type.String({ description: "id активной задачи (T-...)" }),
			role: Type.String({ description: "имя роли подагента из worker_roles.md (йдёт в имя агента, файлы заявки и ветку)" }),
			prompt: Type.String({ description: "Задание подагенту: контекст, файлы, ожидаемый результат" }),
			transport: Type.Optional(Type.Union([Type.Literal("tmux"), Type.Literal("headless")], { description: "tmux — видимая панель; headless — одноразовый процесс без tmux" })),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const t = readState(cwd, p.task);
			if (!t) return text(`Задача ${p.task} не найдена (pipeline_status).`);
			// неактивной задаче некого спавнить: заявки тик берёт только у активных, а ждать
			// таймаута из-за опечатки в id — 30 секунд впустую
			if (!isActive(t)) return text(`Задача ${t.id} не активна (stage=${t.stage}) — подагенты спавнятся только на время работы задачи.`);
			if (!p.role || !agentNameOk(p.role)) return text(`Роль «${p.role}» не годится: слэши и «.»/«..» запрещены — роль входит в имя агента, имена файлов заявки и имя ветки.`);
			const spawnDir = path.join(t.dir, "spawn");
			fs.mkdirSync(spawnDir, { recursive: true });
			// старый resp дописан до заявки быть не должен: conductor обязан увидеть свежую
			// заявку без ответа, а не отдать ответ прошлой (уже убранной) панели
			fs.rmSync(path.join(spawnDir, `${p.role}.resp.json`), { force: true });
			atomicWrite(path.join(spawnDir, `${p.role}.req.json`), JSON.stringify({
				v: 1,
				role: p.role,
				prompt: p.prompt,
				...(p.transport ? { transport: p.transport } : {}),
				at: new Date().toISOString(),
				// pane — под неё conductor режет split; parent — имя вызывающего из PI_CMDER_AGENT панели
				...(process.env.TMUX_PANE ? { pane: process.env.TMUX_PANE } : {}),
				...(process.env.PI_CMDER_AGENT ? { parent: process.env.PI_CMDER_AGENT } : {}),
			}));
			const lim = spawnRespLimits();
			const resp = await waitSpawnResp(path.join(spawnDir, `${p.role}.resp.json`), lim.pollMs, lim.timeoutMs);
			if (!resp) return text(`Conductor не взял заявку за ${Math.max(1, Math.round(lim.timeoutMs / 1000))} с — открой сессию conductor'а (pipeline_agents: «conductor: …»); очередь без держателя лока стоит осознанно.`);
			if (resp.error) return text(`pipeline_spawn: ${resp.error}`);
			if (resp.transport === "headless") return text(`Подагент ${spawnName(t.id, p.role)} запущен headless (id ${resp.instanceId ?? resp.pane ?? "?"}), сессия ${resp.sessionFile ?? "неизвестна"}. Это одноразовая задача; результат и диагностика остаются в session/artifacts.`);
			return text(`Панель ${resp.pane}, ветка ${spawnBranch(t.id, p.role)}: подагент ${spawnName(t.id, p.role)} зарегистрирован. Смерть панели — conductor эскалирует задачу с его именем; после задачи панель, запись и слитая ветка уберутся.`);
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_spawn ")) + theme.fg("muted", `${args.task} ${args.role} (${String(args.prompt).slice(0, 60)})`));
		},
	});

	pi.registerTool({
		name: "pipeline_abort",
		label: "pipeline_abort",
		description: "Остановить pipeline-задачу (id; без id — все активные). Текущий этап агента не прерывается, цикл не продолжится.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "id задачи; по умолчанию все активные" })),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			if (p.id) {
				const t = readState(cwd, p.id);
				if (!t) return text(`Задача ${p.id} не найдена.`);
				// завершённую (done/escalated/aborted) не трогаем: stopTask затёр бы итоговый stage
				if (!isClaiming(t)) return text(`Задача ${p.id} не активна (stage=${t.stage}) — останавливать нечего.`);
				stopTask(t);
				return text(`Aborted: ${t.id}. Агенты доделают текущий этап, цикл не продолжится.`);
			}
			const targets = taskHistory(cwd).filter(isClaiming);
			if (!targets.length) return text("Активных задач нет.");
			for (const t of targets) stopTask(t);
			return text(`Aborted: ${targets.map((t) => t.id).join(", ")}. Агенты доделают текущий этап, цикл не продолжится.`);
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_abort ")) + theme.fg("muted", args.id ?? "все активные"));
		},
	});

	pi.registerTool({
		name: "pipeline_retry",
		label: "pipeline_retry",
		description: "Вернуть остановленную или эскалированную задачу в очередь с её же раунда (раунд и артефакты сохранены, бриф раунда будет отправлен заново).",
		parameters: Type.Object({
			id: Type.String({ description: "id задачи (pipeline_status)" }),
		}),
		async execute(_id, p, _signal, _u, ctx) {
			const cwd = rootOf(ctx.cwd);
			const t = readState(cwd, p.id);
			if (!t) return text(`Задача ${p.id} не найдена (pipeline_status).`);
			if (t.stage !== "escalated" && t.stage !== "aborted")
				return text(`Задача ${p.id} не эскалирована (stage=${t.stage}) — продолжить можно только остановленную или эскалированную.`);
			fs.rmSync(path.join(t.dir, ESCALATE_FILE), { force: true });
			fs.rmSync(path.join(t.dir, ABORT_FILE), { force: true });
			// из launched dir НЕ убираем: если старый раннер ещё сворачивается (между
			// abort/эскалацией и retry прошёл меньше POLL_MS, и он ещё не отполнил
			// маркер), очередь подождёт его сама — launchTask снимет dir по завершении,
			// второго раннера на той же задаче не будет
			t.stage = "queued";
			t.stage_started_at = new Date().toISOString();
			saveState(t);
			return text(`${t.id} снова в очереди (round ${t.round}; раунд и артефакты сохранены): стартует, когда набор агентов освободится. Бриф раунда будет отправлен заново.`);
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_retry ")) + theme.fg("muted", args.id ?? "?"));
		},
	});
}
