/**
 * Watchdog pipeline-задач: ловит застрявших агентов (зацикливание/простой) внутри
 * работающего этапа и разбирается с ними автоматически:
 *   1) без НОВОГО прогресса nuIdleMs → nudge агенту (сообщение с явными выходами:
 *      done-файл / ask-файл / продолжить; максимум maxNudges, с интервалом);
 *   2) прогресс так и не появился hardIdleMs — или этап старше stageHardMs →
 *      АВТО-эскалация задачи: .escalate-файл (крутящийся runTask его видит и
 *      останавливается), stage=escalated, notify, агенты освобождаются.
 *
 * Прогресс = «сигнатура» стадии, пересчитывается каждый тик:
 *  - git: status --porcelain + diff --stat HEAD в репо задачи (+ каждый worktree в sliced);
 *  - директория задачи: число файлов + max mtime и построчно (путь	mtime	размер) каждый файл
 *    рекурсивно — правка содержимого существующего артефакта (например worker-progress.md)
 *    меняет сигнатуру даже без создания новых файлов.
 * Сигнатура, уже встречавшаяся в последних recentWindow тиков, прогрессом НЕ
 * считается — защита от «пинг-понга» (агент по кругу правит одно и то же).
 * rpc-актёр: «turn уже завершился» (agent_settled), а done-файла нет — самый частый
 * стоп («забыл финальный шаг»): нюдж уходит по settleStuckMs, не дожидаясь idle-порога.
 * Тот же быстрый путь работает и для tmux-панелей: конец хода читается из последней записи
 * журнала сессий (hook `turnAgo`), а `stopReason=length`/`error` попадает в текст нюджа —
 * иначе обрезанный лимитом вывод молчит до 15-минутного idle-порога.
 * Актёр этапа мёртв (панель закрыта / pi вышел) два тика подряд — эскалация сразу, ждать
 * hardIdleMs нечего: финального шага не будет ни при каком прогрессе файлов.
 * read-loop (rpc): хвост сессии (jsonl) без единого изменяющего tool-вызова и с одним
 * и тем же действием ≥ 6× в окне 30 — зацикливание ловится сразу (nudge/эскалация
 * не ждут idle-порогов), например «по кругу читает инструкции из файла».
 *
 * Детерминирован, без LLM. Состояние in-memory на задачу — conductor живёт дольше задач.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { findActiveTasks, isActive, MAX_QA_PER_STAGE, parseSlices, PIPELINE_DIR, readEscalation, readState, requestEscalation, saveState, type Agent, type TaskState } from "./state.ts";
import { statusSig } from "./git.ts";
import { formatPaneTail } from "./tmux.ts";

/** Пороги (мс): дефолты. Переопределяются env PI_CMDER_* и конструктором Watchdog'а. */
export const WD = {
	tickMs: 30_000,
	nuIdleMs: 15 * 60_000, // без нового прогресса → nudge
	nuIntervalMs: 10 * 60_000, // минимальный интервал между nudge'ами
	maxNudges: 2,
	hardIdleMs: 45 * 60_000, // прогресса нет и nudge'и исчерпаны → эскалация
	stageHardMs: 3 * 3_600_000, // этап длится дольше → эскалация даже при «прогрессе»
	recentWindow: 10, // окно дедупликации сигнатур
	settledMs: 90_000, // agent_settled старше этого = turn завершён
	settleStuckMs: 3 * 60_000, // turn завершён, а done-файла нет столько → нюдж без idle-порога
};

/** env-переменная для каждого порога. */
const WD_ENV: Record<keyof typeof WD, string> = {
	tickMs: "PI_CMDER_TICK_MS",
	nuIdleMs: "PI_CMDER_NU_IDLE_MS",
	nuIntervalMs: "PI_CMDER_NU_INTERVAL_MS",
	maxNudges: "PI_CMDER_MAX_NUDGES",
	hardIdleMs: "PI_CMDER_HARD_IDLE_MS",
	stageHardMs: "PI_CMDER_STAGE_HARD_MS",
	recentWindow: "PI_CMDER_RECENT_WINDOW",
	settledMs: "PI_CMDER_SETTLED_MS",
	settleStuckMs: "PI_CMDER_SETTLE_STUCK_MS",
};

let wdCache: typeof WD | null = null;

/** Пороги с учётом env (PI_CMDER_*): целые числа, читаются один раз (lazy singleton);
 * невалидные/отсутствующие значения молча дают дефолт. Конструктор Watchdog'а сильнее env. */
export function wdConfig(): typeof WD {
	if (!wdCache) {
		wdCache = { ...WD };
		for (const k of Object.keys(WD_ENV) as Array<keyof typeof WD>) {
			const raw = process.env[WD_ENV[k]];
			if (!raw) continue;
			const v = Number(raw.trim());
			// только положительные: 0/отрицательное значение превратило бы каждый
			// тик в авто-эскалацию (hardIdle=0) или выключило бы наблюдение
			if (Number.isInteger(v) && v > 0) (wdCache as Record<string, number>)[k] = v;
		}
	}
	return wdCache;
}

export interface WatchdogHooks {
	alive: (a: Agent) => boolean;
	sendTo: (a: Agent, line: string) => unknown;
	notify: (t: string) => void;
	/** rpc-актёр: сколько мг назад завершился его turn (null — turn идёт или неизвестно, tmux). */
	settledAgo: (a: Agent) => number | null;
	/** Завершённый последний ход актёра по любому транспорту: возраст и `stopReason`
	 *  ("length" — обрезало лимитом вывода, "error" — упал). null — ход идёт / данных нет.
	 *  Для tmux это единственный источник: события agent_settled у панели нет. */
	turnAgo?: (t: TaskState, a: Agent) => { agoMs: number; stopReason?: string } | null;
	/** Каталог сессий rpc-агента (для детекта зацикливания по tool-вызовам). tmux — null. */
	sessionDir: (t: TaskState, a: Agent) => string | null;
	/** Актуальные актёры задачи (по текущему stage; sliced round 1 — slice-агенты). */
	actors: (t: TaskState) => Agent[];
	/** Planner задачи (для nudge во время mid-round Q&A). */
	plannerOf: (t: TaskState) => Agent | null;
	/** Хвост экрана актёра (capture-pane); "" / null — экрана нет или он не снялся.
	 *  Watchdog не знает о транспортах: решать, у кого есть экран, — вызывающему коду. */
	paneTail?: (a: Agent) => string | null;
}

interface Markers {
	done: string;
	ask?: string;
	/** Дополнительный артефакт (planner-decision.md / judge-verdict.json). */
	artifact?: string;
}

/** done/ask-маркеры актёра в текущем раунде. null — маркеры не определяются (пропустить). */
export function markersFor(t: TaskState, a: Agent): Markers | null {
	const rd = path.join(t.dir, `round-${t.round}`);
	// подагент spawn'а (parent — заявитель): его финальный шаг — отчёт worker'у, а не
	// done-файл этапа; без null здесь живой ожидающий подагент попадал в settled-детект
	// («завершил turn и не сделал финальный шаг») и эскалировал задачу при живом worker'
	if (a.parent) return null;
	if (a.role === "worker") {
		if (t.mode === "sliced" && t.round === 1) {
			const slices = parseSlices(path.join(rd, "slices.json"), 6);
			const k = slices ? slices.findIndex((s) => a.name.endsWith(`/${s.name}`)) : -1;
			if (k < 0) return null;
			const srd = path.join(rd, `slice-${k + 1}`);
			return { done: path.join(srd, "done-worker"), ask: path.join(srd, "ask-worker.md") };
		}
		return { done: path.join(rd, "done-worker"), ask: path.join(rd, "ask-worker.md") };
	}
	if (a.role === "planner")
		return t.mode === "sliced" && t.round === 1
			? { done: path.join(rd, "done-decompose"), artifact: path.join(rd, "slices.json") }
			: { done: path.join(rd, "done-planner"), artifact: path.join(rd, "planner-decision.md") };
	return { done: path.join(rd, "done-judge"), artifact: path.join(rd, "judge-verdict.json") };
}

/** Mid-round Q&A в ожидании: worker записал ask-worker-<k>, planner ещё не ответил. */
export function pendingQa(t: TaskState): { ask: string; answers: string; done: string } | null {
	const dirs: string[] = [path.join(t.dir, `round-${t.round}`)];
	if (t.mode === "sliced" && t.round === 1) {
		const rd = path.join(t.dir, "round-1");
		for (const e of fs.existsSync(rd) ? fs.readdirSync(rd, { withFileTypes: true }) : [])
			if (e.isDirectory() && e.name.startsWith("slice-")) dirs.push(path.join(rd, e.name));
	}
	for (const d of dirs) {
		for (let k = 1; k <= MAX_QA_PER_STAGE; k++) {
			const ask = path.join(d, `ask-worker-${k}.md`);
			const done = path.join(d, `answered-${k}`);
			if (fs.existsSync(ask) && !fs.existsSync(done)) return { ask, answers: path.join(d, `answers-${k}.md`), done };
		}
	}
	return null;
}

/** Mid-round Q&A в этом этапе (worker задал вопрос, ждёт ответа planner'а)? */
function qaWaiting(t: TaskState): boolean {
	return t.stage === "worker" && pendingQa(t) !== null;
}

function gitSig(cwd: string): Promise<string> {
	// см. statusSig в git.ts: async (не морозить event loop), без обрезки
	return statusSig(cwd);
}

/* --- Детект зацикливания по логам сессий (rpc-агенты) ---
 * Сценарий «по кругу читает инструкции»: в окне последних tool-вызовов нет НИ ОДНОГО
 * изменяющего (write/edit/bash с мутациями), а одно и то же действие повторяется много раз.
 * Если изменения есть — это (возможно) реальная работа, ей занимается сигнатурная логика. */
const MUTATING_TOOL = /^(write|edit)$/;
const MUTATING_CMD =
	/(^|\s)(tee|mv|cp|rm|touch|ln|chmod|chown|sed\s+-i|git\s+(add|commit|push|checkout|switch|restore|apply|merge|rebase|stash)|npm|npx|yarn|pnpm|node|bun|deno|make|pytest|cargo|go\s+build|just|pip\s+install|docker)(\s|$)/;

function toolKey(c: { name?: string; arguments?: Record<string, unknown> }): string {
	const args = c.arguments ?? {};
	const key = args.path ?? args.file_path ?? args.command ?? args.query ?? args.pattern ?? args.url ?? args.target ?? "";
	return `${c.name ?? ""}(${String(key).trim().slice(0, 120)})`;
}

/** Последний jsonl в sessionDir: «read-loop»? true — если окно без мутаций и одно действие ≥ minFreq раз. */
export function sessionLoopDetect(
	sessionDir: string,
	window = 30,
	minFreq = 6,
): { loop: boolean; detail?: string } {
	let latest: string | null = null;
	let mtime = -1;
	try {
		for (const e of fs.readdirSync(sessionDir)) {
			if (!e.endsWith(".jsonl")) continue;
			const m = fs.statSync(path.join(sessionDir, e)).mtimeMs;
			if (m > mtime) {
				mtime = m;
				latest = path.join(sessionDir, e);
			}
		}
	} catch {
		return { loop: false };
	}
	if (!latest) return { loop: false };
	let tail = "";
	try {
		const size = fs.statSync(latest).size;
		const start = Math.max(0, size - 1_000_000); // хвост 1 МБ достаточно для окна 30 вызовов
		const fd = fs.openSync(latest, "r");
		try {
			const buf = Buffer.alloc(size - start);
			fs.readSync(fd, buf, 0, buf.length, start);
			tail = buf.toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return { loop: false };
	}
	const sigs: { key: string; mutating: boolean }[] = [];
	for (const line of tail.split("\n")) {
		if (!line.includes('"toolCall"')) continue;
		try {
			const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
			if (!Array.isArray(content)) continue;
			for (const c of content as Array<{ type?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (c?.type !== "toolCall" || !c.name) continue;
				const mutating = MUTATING_TOOL.test(c.name) || (c.name === "bash" && MUTATING_CMD.test(String(c.arguments?.command ?? "")));
				sigs.push({ key: toolKey(c), mutating });
			}
		} catch {}
	}
	const w = sigs.slice(-window);
	if (w.length < window / 2) return { loop: false }; // актёр только начал — не судим
	if (w.some((s) => s.mutating)) return { loop: false }; // есть изменения — не read-loop
	const freq = new Map<string, number>();
	for (const s of w) freq.set(s.key, (freq.get(s.key) ?? 0) + 1);
	let top: [string, number] | null = null;
	for (const [k, n] of freq) if (!top || n > top[1]) top = [k, n];
	if (top && top[1] >= minFreq)
		return { loop: true, detail: `${top[0]} — ${top[1]}× за последние ${w.length} tool-вызовов, без изменений файлов` };
	return { loop: false };
}

/** Активность каталога: строка 1 — число файлов + max mtime, далее по строке на файл
 * (путь\tmtime\tразмер, отсортировано по пути; рекурсивно; skipDirs — по имени).
 * mtime+размер каждого файла в сигнатуре: правка содержимого существующего артефакта = прогресс. */
function dirSig(dir: string, skipDirs: Set<string>): string {
	// bookkeeping conductor'а/watchdog'а — не прогресс агента (иначе saveState/
	// нюдж-маркеры сбрасывали idle-отсчёт ложным «прогрессом»)
	const skipFiles = new Set(["state.json", ".escalate", ".abort", "spec.md"]);
	// atomicWrite пишет `${file}.${pid}.tmp` рядом с целью: транзиентный (или осиротевший)
	// tmp давал ложную «новую сигнатуру» и сбрасывал idle-отсчёт навечно
	let max = 0;
	let n = 0;
	const files: string[] = [];
	const walk = (d: string, rel: string) => {
		let es: fs.Dirent[];
		try {
			es = fs.readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of es) {
			if (e.isDirectory()) {
				if (skipDirs.has(e.name)) continue;
				walk(path.join(d, e.name), rel ? `${rel}/${e.name}` : e.name);
			} else if (!skipFiles.has(e.name) && !e.name.endsWith(".tmp")) {
				n++;
				try {
					const st = fs.statSync(path.join(d, e.name));
					if (st.mtimeMs > max) max = st.mtimeMs;
					files.push(`${rel ? `${rel}/` : ""}${e.name}\t${st.mtimeMs}\t${st.size}`);
				} catch {}
			}
		}
	};
	walk(dir, "");
	return [`${n}:${max}`, ...files.sort()].join("\n");
}

/** Сигнатура стадии задачи: всё, что говорит «агент что-то меняет». */
export async function taskSignature(t: TaskState): Promise<string> {
	const parts: string[] = [`${t.stage}:${t.round}`, dirSig(t.dir, new Set(["worktrees", "sessions"]))];
	// git — всегда async и без isRepo-проверки: statusSig отдаёт "" на не-репо,
	// а синхронный execFileSync в тике морозил event loop conductor'а
	const sigs: Promise<string>[] = [gitSig(t.cwd)];
	if (t.mode === "sliced" && t.round === 1) {
		const wtRoot = path.join(t.dir, "worktrees");
		for (const e of fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot, { withFileTypes: true }) : [])
			if (e.isDirectory()) sigs.push(gitSig(path.join(wtRoot, e.name)));
	}
	return Promise.all(sigs).then((extra) => createHash("sha1").update([...parts, ...extra].join("\0")).digest("hex"));
}

interface WdTask {
	key: string; // stage:round — смена этапа = заново наблюдать
	recent: string[]; // недавние сигнатуры (окно дедупликации)
	lastChangeAt: number;
	nudges: number;
	lastNudgeAt: number;
	/** Актёры, виденные мёртвыми ПРОШЛЫМ тиком: эскалация только со второго подряд тика. */
	deadSeen: string[];
	/** Каталог задачи на момент начала наблюдения: потеря состояния ищем по нему, а не по
	 *  `<cwd>/.pi/pipeline/<id>` — один Watchdog может наблюдать задачи разных проектов. */
	dir: string;
}

export class Watchdog {
	private st = new Map<string, WdTask>();
	/** Действующие пороги: env (wdConfig) + override конструктора (сильнее env). Public — для тестов. */
	readonly C: typeof WD;

	constructor(cfg: Partial<typeof WD> = {}) {
		this.C = { ...wdConfig(), ...cfg };
	}

	/** Один тик по всем активным задачам cwd. Async: git-вызовы не должны морозить
	 *  event loop conductor'а; накладывающиеся тики отсекает флаг `ticking`. */
	private ticking = false;
	async tick(cwd: string, h: WatchdogHooks): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			const now = Date.now();
			const active = findActiveTasks(cwd);
			const ids = new Set(active.map((t) => t.id));
			// Состояние задачи исчезло из-под наблюдателя: тик её видел, а каталога задачи больше нет
			// (завершённая/снятняя задача остаётся на диске — сюда она попасть не может). Типичная
			// причина — проект является установочным каталогом пакета: pi обновляет пакеты через
			// reset --hard и чистит untracked, с .pi/ унося реестр, задачи и логи сессий агентов.
			// Молчать хуже шума: агенты продолжают работу, а проводник уже ничего о них не знает.
			const lost = [...this.st.entries()].filter(([id, w]) => !ids.has(id) && !fs.existsSync(w.dir)).map(([id]) => id);
			if (lost.length && !this.lostNotified) {
				this.lostNotified = true;
				h.notify(
					`[commander] watchdog: состояние pipeline потеряно — каталог задач ${PIPELINE_DIR(cwd)} больше не содержит ${lost.join(", ")}. Если этот проект — установочный каталог пакета pi, его перезаписало обновление пакета. Задачу придётся перезапустить; чтобы состояние не зависело от git-операций проекта, задайте абсолютный PI_PIPELINE_DIR.`,
				);
			} else if (active.length) this.lostNotified = false;
			for (const k of [...this.st.keys()]) if (!ids.has(k)) this.st.delete(k);
			for (const t of active) {
				if (readEscalation(t)) continue;
				try {
					await this.tickTask(t, h, now);
				} catch (e) {
					// тишина = слепой watchdog: сигналим один раз на новую ошибку
					const msg = `${t.id}: ${(e as Error)?.message ?? e}`;
					if (!this.errSeen.has(msg)) {
						this.errSeen.add(msg);
						h.notify(`[commander] watchdog: наблюдение ${t.id} сломалось — ${msg}`);
					}
				}
			}
		} finally {
			this.ticking = false;
		}
	}
	private errSeen = new Set<string>();
	/** Потеря состояния сообщается один раз, пока не появятся наблюдаемые задачи. */
	private lostNotified = false;

	private async tickTask(t: TaskState, h: WatchdogHooks, now: number): Promise<void> {
		const key = `${t.stage}:${t.round}`;
		let w = this.st.get(t.id);
		const sig = await taskSignature(t);
		if (!w || w.key !== key) {
			this.st.set(t.id, { key, recent: [sig], lastChangeAt: now, nudges: 0, lastNudgeAt: 0, deadSeen: [], dir: t.dir });
			return; // новый этап — наблюдать с чистого листа
		}
		const fresh = !w.recent.includes(sig);
		w.recent.push(sig);
		if (w.recent.length > this.C.recentWindow) w.recent.shift();
		if (fresh) {
			w.lastChangeAt = now;
			w.nudges = 0;
			w.lastNudgeAt = 0;
			return;
		}
		const idle = now - w.lastChangeAt;
		const age = t.stage_started_at ? now - Date.parse(t.stage_started_at) : 0;
		const mins = Math.round(idle / 60000);

		// 0) актёр этапа мёртв (панель закрыта или pi в ней вышел): финального шага не будет,
		// и ждать hardIdleMs нечего. Решение со второго подряд тика — одиночный сбой tmux-замера
		// не должен эскалировать. Молодой этап не судим: панель только поднята, pi в ней стартует
		// с оболочкой-враппером, и `alive` ещё говорит «нет».
		const dead = h.actors(t).filter((a) => !h.alive(a));
		const deadAgain = dead.find((a) => w.deadSeen.includes(a.name));
		w.deadSeen = dead.map((a) => a.name);
		if (deadAgain && idle >= this.C.settleStuckMs) {
			this.escalate(t, h, `актёр ${deadAgain.name} (${deadAgain.role}) этапа ${t.stage} мёртв два тика подряд — панель закрыта или pi в ней вышел`);
			return;
		}

		// 1) авто-эскалация
		if (idle >= this.C.hardIdleMs || age >= this.C.stageHardMs) {
			this.escalate(
				t,
				h,
				idle >= this.C.hardIdleMs
					? `нет нового прогресса ${mins} мин в этапе ${t.stage} (nudge'ов: ${w.nudges})`
					: `этап ${t.stage} длится ${Math.round(age / 3_600_000)} ч (жёсткий лимит)`,
			);
			return;
		}

		// 2) read-loop по логам сессий (rpc): зацикливание видно сразу, не ждём idle-пороги
		if (now - w.lastNudgeAt >= this.C.nuIntervalMs) {
			const loop = this.detectLoop(t, h);
			if (loop) {
				if (w.nudges >= this.C.maxNudges) {
					this.escalate(t, h, `зацикливание в действиях агента: ${loop.detail}`);
					return;
				}
				try {
					await h.sendTo(
						loop.actor,
						`[pipeline ${t.id} R${t.round} → ${loop.actor.role} ⚠ watchdog] Вижу повторяющиеся действия в логе: ${loop.detail}. Ты, похоже, зациклился: НЕ перечитывай инструкции/файлы повторно — примени уже прочитанное. 1) работа выполнена — создай done-файл; 2) нужно решение — ask-файл; 3) продолжай работу другими действиями. Без реакции задача будет автоматически эскалирована.`,
					);
					w.nudges++;
					w.lastNudgeAt = now;
				} catch {}
				return; // в этом тике idle-nudge не дублируем
			}
		}

		// 2b) turn завершён, а done-файла нет: «забыл финальный шаг» — ждать 15 мин
		// idle-порога смысла нет (после settle агент уже ничего не пишет).
		// Q&A пропускаем: worker честно ждёт ответа planner'а, ему нюдж не адрес.
		// Нюджев больше нет смысла ждать: когда лимит нюджей выбран, эскалация идёт в этом же
		// тике, а не через ещё один nuIntervalMs (на живом прогоне это были лишние 10 минут
		// молчания агенту, который физически не может ответить).
		if (!qaWaiting(t) && (now - w.lastNudgeAt >= this.C.nuIntervalMs || w.nudges >= this.C.maxNudges)) {
			const stuck = this.settledActor(t, h);
			if (stuck) {
				if (w.nudges >= this.C.maxNudges) {
					this.escalate(t, h, `агент ${stuck.actor.name} завершил turn ${stuck.settledMin} мин назад и не сделал финальный шаг`);
					return;
				}
				try {
					await h.sendTo(stuck.actor, this.nudgeLine(t, stuck.actor, stuck.m, mins, stuck.stopReason ?? true));
					w.nudges++;
					w.lastNudgeAt = now;
				} catch {}
				return;
			}
		}

		// 3) nudge за отсутствие прогресса
		if (idle < this.C.nuIdleMs || w.nudges >= this.C.maxNudges || now - w.lastNudgeAt < this.C.nuIntervalMs) return;
		const sent = await this.nudge(t, h, mins);
		if (sent) {
			w.nudges++;
			w.lastNudgeAt = now;
		}
	}

	/** Найти актёра с read-loop по его сессии (rpc и панели conductor'а; чужая панель — sessionDir null). */
	private detectLoop(t: TaskState, h: WatchdogHooks): { actor: Agent; detail: string } | null {
		for (const a of h.actors(t)) {
			const dir = h.sessionDir(t, a);
			if (!dir) continue;
			const d = sessionLoopDetect(dir);
			if (d.loop && d.detail) return { actor: a, detail: d.detail };
		}
		return null;
	}

	/** Актёр, у которого ход давно завершён, а done-файла нет. rpc — по `agent_settled`,
	 *  tmux — по последней записи журнала сессий (`turnAgo`); данных нет или ход идёт — не судим. */
	private settledActor(t: TaskState, h: WatchdogHooks): { actor: Agent; m: Markers; settledMin: number; stopReason?: string } | null {
		for (const a of h.actors(t)) {
			const settled = h.settledAgo(a);
			const turn = h.turnAgo?.(t, a) ?? (settled === null ? null : { agoMs: settled });
			if (!turn || turn.agoMs < this.C.settleStuckMs || !h.alive(a)) continue;
			const m = markersFor(t, a);
			if (!m || fs.existsSync(m.done)) continue;
			return { actor: a, m, settledMin: Math.round(turn.agoMs / 60000), stopReason: turn.stopReason };
		}
		return null;
	}

	private escalate(t: TaskState, h: WatchdogHooks, reason: string): void {
		// между чтением задачи и этой записью был awaited git: задача могла дойти до pass.
		// Запись устаревшего снимка стёрла бы итоговый stage и дала бы ложное уведомление.
		const fresh = readState(t.cwd, t.id);
		if (!fresh || !isActive(fresh)) return;
		requestEscalation(fresh, reason);
		fresh.stage = "escalated";
		fresh.notes = `watchdog: ${reason}`;
		saveState(fresh);
		// хвост экрана актёров — чтобы видеть, чем именно закончился агент, не заглядывая в панель;
		// пустые (панель не снялась / экрана нет) пропускаем, фильтра по транспорту нет — он в хуке
		let tail = "";
		for (const a of h.actors(t)) {
			const f = formatPaneTail(h.paneTail?.(a) ?? "");
			if (f) tail += ` Экран ${a.name}: ${f}.`;
		}
		h.notify(
			`[commander] ${fresh.id}: ⚠ WATCHDOG — ${reason}. Задача остановлена (stage=escalated), агенты освобождены. pipeline_status → детали; дальше: запуск заново или помощь агенту через pipeline_send.` + tail,
		);
	}

	/** Написать кому-то, кто сейчас «должен» продвинуть задачу. true = отправлено ≥1. */
	private async nudge(t: TaskState, h: WatchdogHooks, mins: number): Promise<boolean> {
		// Mid-round Q&A: ждём именно planner'а (worker в это время честно ждёт ответа).
		const qa = qaWaiting(t) ? pendingQa(t) : null;
		if (qa) {
			const planner = h.plannerOf(t);
			if (planner && h.alive(planner)) {
				try {
					await h.sendTo(
						planner,
						`[pipeline ${t.id} R${t.round} → ${planner.name} ⚠ watchdog] Worker ${mins} мин ждёт твоих ответов: ${qa.ask}. Ответь на каждый вопрос (read-only), запиши в ${qa.answers} и сделай финальный шаг: создать ${qa.done}.`,
					);
					return true;
				} catch {}
			}
			return false;
		}
		let sent = false;
		for (const a of h.actors(t)) {
			const m = markersFor(t, a);
			if (!m || fs.existsSync(m.done) || !h.alive(a)) continue;
			const turn = h.turnAgo?.(t, a);
			const ended = turn ? (turn.stopReason ?? turn.agoMs > this.C.settledMs) : (h.settledAgo(a) ?? 0) > this.C.settledMs;
			try {
				await h.sendTo(a, this.nudgeLine(t, a, m, mins, ended));
				sent = true;
			} catch {}
		}
		return sent;
	}

	private nudgeLine(t: TaskState, a: Agent, m: Markers, mins: number, ended: string | boolean): string {
		// «чем именно кончился ход» меняет рекомендацию: обрезанный лимитом вывод и упавший
		// запрос требуют разных действий, а общий текст «создай done-файл» на них не работает.
		const endedNote =
			ended === "length"
				? " Твой последний ход оборвался на ЛИМИТЕ ВЫВОДА (stopReason=length): дальше — маленькими шагами, одна правка файла за tool-вызов, reasoning минимум."
				: ended === "error"
					? " Твой последний ход завершился ошибкой (stopReason=error, чаще всего сеть до провайдера): повтори последнее действие и сразу зафиксируй результат."
					: ended
						? " Твой turn уже завершён, но done-файла нет — pipeline ждёт его."
						: "";
		const exits =
			a.role === "worker" && m.ask
				? `1) работа выполнена — создай ${m.done}; 2) нужно решение архитектора — напиши вопросы в ${m.ask}; 3) продолжаешь работу — продолжай, но БЕЗ повторения одних и тех же действий.`
				: a.role === "planner"
				  ? `1) запиши результат этапа в ${m.artifact} и создай ${m.done}; 2) не можешь продолжить — зафиксируй причину там же И всё равно создай ${m.done} (цикл остановится, человек посмотрит).`
				  : `1) напиши валидный JSON в ${m.artifact} и создай ${m.done}; 2) не можешь оценить — verdict "blocked" с причиной в notes + ${m.done}.`;
		return `[pipeline ${t.id} R${t.round} → ${a.role} ⚠ watchdog] ${mins} мин без нового прогресса (изменений в репо/артефактах не видно).${endedNote} Выбери: ${exits} Без реакции задача будет автоматически эскалирована.`;
	}
}
