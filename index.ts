/**
 * commander — оркестрация зарегистрированных pi-агентов (tmux-панели и/или RPC-процессы)
 * в цепочку worker → planner → judge с loop'ом по вердикту судьи.
 * Conductor детерминирован (без LLM); LLM — только внутри агентов.
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { loadRegistry, saveRegistry } from "./registry.ts";
import { RpcAgent } from "./rpc.ts";
import { head, isClean, isRepo } from "./git.ts";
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
import { isAlive as tmuxAlive, capturePane, debouncedAlive, deadStreakHit, createWindow, createPane, piPanelCmd, sendLine, paneState, paneLooksAlive, formatPaneTail, listPanes, killPane } from "./tmux.ts";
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

export default function commander(pi: ExtensionAPI) {
	const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

	/** RPC-агенты живут в памяти сессии conductor'а (имена → процесс). */
	const rpcAgents = new Map<string, RpcAgent>();

	/** Убить процесс и забыть агента (перезапись регистрации, удаление из реестра,
	 *  конец slice-воркера). Без этого процесс-сирота держит занятость невидимо. */
	const dropRpc = (name: string): void => {
		rpcAgents.get(name)?.kill();
		rpcAgents.delete(name);
	};

	/** Единый sessionDir rpc-агента: и при регистрации, и при респауне, и у
	 *  watchdog-детекта. Иначе --continue после респауна не находит сессий
	 *  (молча теряется память), а read-loop детект смотрит в пустой каталог. */
	const rpcSessionDir = (cwd: string, name: string): string => path.join(PIPELINE_DIR(cwd), "rpc", name, "sessions");
	const dirHasSessions = (d: string): boolean => {
		try {
			return fs.readdirSync(d).length > 0;
		} catch {
			return false;
		}
	};

	/** Lazy auto-respawn: мёртвый rpc-агент из реестра поднимается заново с --continue
	 * (память в его собственном session-dir), если процесс уже был в этой сессии. */
	const ensureRpc = (a: Agent, cwd: string): void => {
		if (a.surface.kind !== "rpc") return;
		if (a.name.includes("/")) return; // временные slice-агенты не респаунятся
		if (rpcAgents.get(a.name)?.alive) return;
		const sessionDir = rpcSessionDir(cwd, a.name);
		fs.mkdirSync(sessionDir, { recursive: true });
		const hadBefore = rpcAgents.has(a.name);
		rpcAgents.set(a.name, new RpcAgent({ cwd: a.surface.cwd ?? cwd, model: a.surface.model, sessionDir, resume: hadBefore || dirHasSessions(sessionDir) }));
	};

	// Пробка для наблюдения: на старте панели первые ~секунду в ней оболочка-враппер —
	// единственный «мёртв» не смерть (runTask проверяет живость на первом же витке).
	// Одиночный снимок tmuxAlive в pipeline_register сознательно без пробки: там отказ немедленный верен.
	// Карта счётчиков одна на все пробы (здесь и probedSnap в pipeline_agents): обе измеряют
	// один факт, а pipeline_remove вычищает из неё ключ удалённой панели — иначе после рестарта
	// tmux-сервера id обнуляются и старый streak≥2 выдал бы «МЁРТВ» живой панели сразу.
	const deadStreaks = new Map<string, number>();
	const tmuxAliveProbed = debouncedAlive(tmuxAlive, deadStreaks);
	const alive = (a: Agent) => (a.surface.kind === "tmux" ? tmuxAliveProbed(a.surface.target) : rpcAgents.get(a.name)?.alive ?? false);
	const sendTo = (a: Agent, line: string, cwd: string) => {
		if (a.surface.kind === "tmux") {
			sendLine(a.surface.target, line);
			return;
		}
		ensureRpc(a, cwd);
		const rpc = rpcAgents.get(a.name);
		if (!rpc?.alive) throw new Error(`rpc-агент ${a.name} не поднялся (lastError: ${rpc?.lastError ?? "?"})`);
		rpc.prompt(line);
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
	const aliveRaw = (a: Agent): boolean => (a.surface.kind === "tmux" ? tmuxAlive(a.surface.target) : rpcAgents.get(a.name)?.alive ?? false);

	/** rpc-агент из реестра, не поднятый этим процессом conductor'а: он не мёртв, а спит —
	 *  поднимется по требованию (pool.ensure). `dead=true` не вправе стирать его запись:
	 *  реестр — единственный источник его жизни после рестарта conductor'а. */
	const dormantRpc = (a: Agent): boolean => a.surface.kind === "rpc" && !rpcAgents.has(a.name);

	/**
	 * Единый корень проекта. Задачи создают инструменты (от ctx.cwd), а таймеры
	 * очереди/watchdog его не получают: раздвоение = тихий стоп (задачи в одном
	 * .pi/pipeline, наблюдение в другом). Первый вызов инструмента фиксирует корень.
	 */
	let projectRoot = process.cwd();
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
		spawnSliceWorker: async (task, sl, wt, model) => {
			const name = `${task.id}/${sl.name}`;
			const sessionDir = path.join(task.dir, "sessions", sl.name);
			fs.mkdirSync(sessionDir, { recursive: true });
			rpcAgents.set(name, new RpcAgent({ cwd: wt, model, sessionDir }));
			return { name, role: "worker" as const, surface: { kind: "rpc" as const, model }, registeredAt: null };
		},
		// только slice-агенты (имя «T-.../slice»); зарегистрированные не убиваем
		killAgent: (a) => {
			if (a.name.includes("/")) dropRpc(a.name);
		},
		// отказ транспорта rpc-агента (response.success=false / spawn) — валит этап; stderr —
		// диагностика (lastStderr), не триггер; tmux-агент ошибки не даёт, его смерть
		// ловит живость (debouncedAlive)
		agentError: (a) => (a.surface.kind === "rpc" ? (rpcAgents.get(a.name)?.lastError ?? null) : null),
		// хвост экрана — эскалациям runTask (формат как у watchdog); у rpc-агента экрана нет
		paneTail: (a) => (a.surface.kind === "tmux" ? capturePane(a.surface.target) : null),
		// нотка в уведомления о завершении (PASS/ESCALATION/aborted): подагенты по снапшотам
		// и rpc-актёры по логам; tmux-актёр в noteRows не читается вовсе — ноль tmux-вызовов,
		// включая paneState/list-panes. Про основной tmux-worker нотка молчит: хвост экрана
		// без отметки времени, возраст неоткуда
		activityNote: (t) => staleDoneNote(t.stage, noteRows(t.cwd, t, Date.now())),
	};

	const launched = new Set<string>();

	const queueTimer = setInterval(() => {
		// один инстанс на проект: тело тика — только под держанием лока (попытка — внутри tickAsConductor)
		const g = gateFor(projectRoot);
		if (g) tickAsConductor(g, () => tickQueue({ cwd: projectRoot, pool, launched, notify, escalate: escalateTask }), escalateStale);
	}, 3000);
	queueTimer.unref();

	/** Watchdog: зацикливание/простой агентов в активных этапах → nudge → авто-эскалация. */
	const regAgent = (cwd: string, name?: string): Agent | undefined =>
		name ? loadRegistry(cwd).agents.find((x) => x.name === name) : undefined;
	const wdActors = (cwd: string, t: TaskState): Agent[] => {
		if (t.stage === "worker" && t.mode === "sliced" && t.round === 1) {
			const prefix = `${t.id}/`;
			return [...rpcAgents.entries()]
				.filter(([n, r]) => n.startsWith(prefix) && r.alive)
				.map(([n]) => ({ name: n, role: "worker" as const, surface: { kind: "rpc" as const }, registeredAt: null }));
		}
		if (t.stage === "judge") return [regAgent(cwd, t.agents?.planner), regAgent(cwd, t.agents?.judge)].filter((a): a is Agent => !!a); // planner ∥ judge
		if (t.stage === "worker") return [regAgent(cwd, t.agents?.worker)].filter((a): a is Agent => !!a);
		return [regAgent(cwd, t.agents?.planner)].filter((a): a is Agent => !!a); // decompose
	};
	/** Каталог сессий актёра: панель conductor'а (--session-dir) — свой, чужая панель — null
	 *  (её логи не наши); slice-агент — каталог задачи; остальные — rpc. Общий для read-loop
	 *  детекта и «чем закончился ход» — путь один, иначе watchdog судил бы по разным местам. */
	const wdSessionDir = (cwd: string, t: TaskState, a: Agent): string | null => {
		if (a.surface.kind === "tmux") {
			// панель, поднятая conductor'ом (--session-dir), — каталог есть; чужая панель (kind=tmux) — null
			const d = panelSessionDir(cwd, a.name);
			return fs.existsSync(d) ? d : null;
		}
		if (a.name.includes("/")) return path.join(t.dir, "sessions", a.name.split("/").pop()!); // slice-агент
		return rpcSessionDir(cwd, a.name);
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
			settledAgo: (a) => {
				if (a.surface.kind !== "rpc") return null;
				const s = rpcAgents.get(a.name)?.lastSettledAt;
				return s ? Date.now() - Date.parse(s) : null;
			},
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
		const sessionDir = a.surface.kind === "tmux" ? panelSessionDir(cwd, a.name) : rpcSessionDir(cwd, a.name);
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
				out.push(...subagentRows(panelSessionDir(cwd, a.name), now).map((r) => ({ ...r, who: `${a.name}/${r.who}` })));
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
	pi.on("session_shutdown", () => {
		clearInterval(queueTimer);
		clearInterval(wdTimer);
		for (const r of rpcAgents.values()) r.kill();
		rpcAgents.clear();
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
			const { agents, problems } = resolveAgents(pool, cwd, p.agents);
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
				if (!w || w.surface.kind !== "rpc")
					return text(`slices: worker должен быть rpc (у «${w?.name ?? "?"}» — ${w?.surface.kind ?? "?"}); slice-воркеры conductor поднимает сам в git worktrees.`);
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
			kind: Type.Optional(Type.Union([Type.Literal("tmux"), Type.Literal("tmux-auto"), Type.Literal("tmux-split"), Type.Literal("rpc")], { description: "default: tmux, если дан pane, иначе tmux-split (плитка в окне conductor'а — агенты и их подагенты видны); tmux-auto = отдельное окно" })),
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
			let surface: Agent["surface"];
			// bootstrap-строка одна на все kind (раньше была продублирована в двух местах)
			const proto = ensureProtocol(cwd);
			const boot = `[pipeline] Ты агент ${p.name} в pipeline, роль: ${role}. Прочитай ${proto} (раздел «${role}» + общие правила + §Q&A) и ответь одним словом «готов». Задачи будут приходить как [pipeline T-... R-n → ${role}].`;
			if (kind === "tmux") {
				if (!p.pane) return text("Для kind=tmux нужен pane (например %12).");
				if (!tmuxAlive(p.pane)) return text(`Панель ${p.pane} не найдена или pi в ней не запущен (tmux list-panes: проверь номер).`); // после пробки живости: оболочка в панели — тоже сюда
				// перезапись rpc-регистрации tmux-панелью: процесс-сирота держит занятость невидимо
				dropRpc(p.name);
				surface = { kind: "tmux", target: p.pane };
			} else if (kind === "tmux-auto" || kind === "tmux-split") {
				const source = process.env.TMUX_PANE;
				if (!source) return text("tmux-auto/split: pi не запущен внутри tmux (нет $TMUX_PANE). Возьми kind=tmux (свою панель) или kind=rpc.");
				dropRpc(p.name);
				try {
					// каталог сессий панели — до старта pi: watchdog читает его логи tool-вызовов
					const sessionDir = panelSessionDir(cwd, p.name);
					fs.mkdirSync(sessionDir, { recursive: true });
					const cmd = piPanelCmd({ cwd: p.cwd ?? cwd, sessionDir, yolo: p.yolo, boot });
					const pane = kind === "tmux-auto" ? createWindow(source, p.name, cmd) : createPane(source, cmd);
					surface = { kind: "tmux", target: pane };
				} catch (e) {
					return text(`Не удалось открыть окно/панель: ${(e as Error).message}`);
				}
			} else {
				// один путь подъёма rpc-процесса — ensureRpc (session-dir, resume, lazy-рестарт)
				surface = { kind: "rpc", model: p.model, cwd: p.cwd ?? cwd };
				try {
					dropRpc(p.name);
					ensureRpc({ name: p.name, role, surface, registeredAt: null }, cwd);
				} catch (e) {
					return text(`Не удалось поднять rpc-процесс: ${(e as Error).message}. Проверь, что \`pi\` в PATH.`);
				}
			}
			const reg = loadRegistry(cwd);
			reg.agents = reg.agents.filter((a) => a.name !== p.name);
			const agent: Agent = { name: p.name, role, surface, registeredAt: new Date().toISOString() };
			reg.agents.push(agent);
			saveRegistry(cwd, reg);
			// tmux-auto/split: bootstrap уже ушёл стартовым промптом панели, повторно не шлём
			if (kind === "tmux") sendLine(p.pane!, boot);
			else if (kind === "rpc") rpcAgents.get(p.name)?.prompt(boot);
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
			// человек видит, кто держит проект, не гадая, из какого окна смотреть; pid — из файла, виден и мёртвый владелец до захвата
			const lines: string[] = [];
			const own = conductorOwner(cwd);
			lines.push(!own
				? "conductor: нет (очередь стоит — откройте сессию conductor'а)"
				: own.pid === process.pid
					? `conductor: ${own.pid} (эта сессия)`
					: `conductor: ${own.pid} (не эта сессия — очередь отсюда не тикает)`);
			if (!reg.agents.length) return text([...lines, "Никто не зарегистрирован. pipeline_register name=... role=... [pane=... | kind=rpc]"].join("\n"));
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
				if (a.surface.kind === "rpc") dropRpc(a.name);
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
			if (a.surface.kind === "rpc") ensureRpc(a, cwd);
			if (!alive(a)) return text(`Агент ${p.name}: не жив.`);
			await sendTo(a, p.message, cwd);
			return text(`Отправлено в ${p.name} (${surfaceStr(a)}).`);
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pipeline_send ")) + theme.fg("muted", `${args.name}: ${String(args.message).slice(0, 60)}`));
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
