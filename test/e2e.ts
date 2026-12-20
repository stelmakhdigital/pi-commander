/** E2E: runTask с фейковыми агентами — полный цикл: Q&A в раунде 1, revise → pass в раунде 2. Запуск: npm run test:e2e */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTask, requestEscalation, type Agent, type TaskState } from "../state.ts";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-e2e-"));
const dir = path.join(cwd, ".pi", "pipeline", "T-e2e");
fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });

const task: TaskState = {
	id: "T-e2e",
	dir,
	base_head: null,
	cwd,
	round: 1,
	stage: "worker",
	max_rounds: 3,
	history: [],
	agents: { worker: "w", planner: "p", judge: "j" },
	started_at: "",
};

const agents: Agent[] = [
	{ name: "w", role: "worker", surface: { kind: "tmux", target: "%1" } , registeredAt: null },
	{ name: "p", role: "planner", surface: { kind: "tmux", target: "%2" } , registeredAt: null },
	{ name: "j", role: "judge", surface: { kind: "tmux", target: "%3" } , registeredAt: null },
];

const sent: string[] = [];
const notified: string[] = [];
const rdOf = (line: string) => path.join(dir, line.match(/round-\d+/)![0]);

// Фейковые агенты: на brief делают артефакт + done; worker в R1 сначала задаёт вопрос
const sendTo = (a: Agent, line: string) => {
	sent.push(line);
	const rd = rdOf(line);
	fs.mkdirSync(rd, { recursive: true });
	if (a.role === "worker") {
		if (line.includes("brief-worker")) {
			fs.writeFileSync(path.join(rd, "ask-worker.md"), "[Q1] Какое Хранилище выбрать?");
			return; // worker ждёт ответа
		}
		fs.writeFileSync(path.join(rd, "worker-report.md"), "# Round — Worker\n## Статус: done\n");
		fs.writeFileSync(path.join(rd, "done-worker"), "");
	} else if (a.role === "planner") {
		if (line.includes("Q&A")) {
			fs.writeFileSync(path.join(rd, "answers-1.md"), "[Q1] → Redis, по референсу spec\n");
			fs.writeFileSync(path.join(rd, "answered-1"), "");
			return;
		}
		fs.writeFileSync(path.join(rd, "planner-decision.md"), "# Round — Planner\n## Требования: [R1] ничего\n");
		fs.writeFileSync(path.join(rd, "done-planner"), "");
	} else {
		const verdict = line.includes("round-1")
			? { verdict: "revise", issues: [{ id: "I1", sev: "major", what: "нет кэша", file: "a.ts" }] }
			: { verdict: "pass", issues: [] };
		fs.writeFileSync(path.join(rd, "judge-verdict.json"), JSON.stringify(verdict));
		fs.writeFileSync(path.join(rd, "done-judge"), "");
	}
};

await runTask(task, { agents, sendTo, alive: () => true, notify: (t) => notified.push(t) });

assert.equal(task.stage, "done", `stage=${task.stage}: ${task.notes}`);
assert.equal(task.round, 2, "должен пройти 2 раунда (revise → pass)");
assert.equal(task.history.length, 2);
assert.equal(task.history[0].verdict, "revise");
assert.equal(task.history[1].verdict, "pass");
assert.ok(sent.some((l) => l.includes("→ planner Q&A")), "Q&A ушёл planner'у");
assert.ok(sent.some((l) => l.includes("Ответы архитектора")), "ответы пересланы worker'у");
assert.ok(fs.existsSync(path.join(dir, "round-1", "ask-worker-1.md")), "ask-файл архивирован");
assert.ok(fs.existsSync(path.join(dir, "round-1", "answers-1.md")), "ответы на диске");
assert.ok(fs.existsSync(path.join(dir, "round-2", "judge-verdict.json")), "вердикт R2");
assert.ok(notified.some((t) => t.includes("PASS за 2 раунд")), "notify: PASS");

// abort: файл .abort останавливает крутящийся цикл (in-memory stage не меняется tool'ом)
const dir2 = path.join(cwd, "T-abort");
fs.mkdirSync(path.join(dir2, "round-1"), { recursive: true });
const t2: TaskState = { id: "T-abort", dir: dir2, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w" }, started_at: "" };
const n2: string[] = [];
const p2 = runTask(t2, {
	agents: [{ name: "w", role: "worker", surface: { kind: "tmux", target: "%9" } , registeredAt: null }],
	sendTo: () => {}, alive: () => true, notify: (t) => n2.push(t),
});
await new Promise((r) => setTimeout(r, 2000)); // worker «работает» (done-файла нет)
fs.writeFileSync(path.join(dir2, ".abort"), "");
// clearTimeout: выигравшая гонка не держит event loop своим таймером
let guard2: ReturnType<typeof setTimeout> | undefined;
await Promise.race([p2, new Promise((_, rej) => (guard2 = setTimeout(() => rej(new Error("abort не сработал")), 10_000)))]).finally(() => clearTimeout(guard2));
assert.ok(n2.some((t) => t.includes("T-abort") && t.includes("aborted")), "abort: цикл уведомил об остановке (и убрал worktrees)");
console.log("e2e abort: OK");

// watchdog-эскалация: .escalate-файл (пишет watchdog) останавливает крутящийся цикл,
// stage=escalated с причиной, пользовательский notify не дублируется
const dir3 = path.join(cwd, "T-esc");
fs.mkdirSync(path.join(dir3, "round-1"), { recursive: true });
const t3: TaskState = { id: "T-esc", dir: dir3, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w" }, started_at: "" };
const n3: string[] = [];
const p3 = runTask(t3, {
	agents: [{ name: "w", role: "worker", surface: { kind: "tmux", target: "%9" } , registeredAt: null }],
	sendTo: () => {}, alive: () => true, notify: (t) => n3.push(t),
});
await new Promise((r) => setTimeout(r, 2000)); // worker «зациклился» (done-файла нет)
requestEscalation(t3, "нет нового прогресса 45 мин в этапе worker (nudge'ов: 2)");
let guard3: ReturnType<typeof setTimeout> | undefined;
await Promise.race([p3, new Promise((_, rej) => (guard3 = setTimeout(() => rej(new Error("эскалация не сработала")), 10_000)))]).finally(() => clearTimeout(guard3));
assert.equal(t3.stage, "escalated", `T-esc stage=${t3.stage}`);
assert.ok((t3.notes ?? "").includes("watchdog") && (t3.notes ?? "").includes("нет нового прогресса"), "T-esc notes: причина watchdog");
assert.equal(n3.length, 0, "T-esc: двойного notify нет (уведомил watchdog)");
console.log("e2e watchdog-escalation: OK");

// ошибка rpc-агента: транспорт вернул success:false — этап валится на первом же полле,
// не дожидаясь жёсткого таймаута; эскалация с текстом ошибки в notes
const dir4 = path.join(cwd, "T-err");
fs.mkdirSync(path.join(dir4, "round-1"), { recursive: true });
const t4: TaskState = { id: "T-err", dir: dir4, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w" }, started_at: "" };
const n4: string[] = [];
const p4 = runTask(t4, {
	agents: [{ name: "w", role: "worker", surface: { kind: "rpc" } , registeredAt: null }],
	// worker «упал» до финального шага: отчёт есть, done-worker — нет
	sendTo: (a) => { if (a.role === "worker") fs.writeFileSync(path.join(dir4, "round-1", "worker-report.md"), "# r\n## Статус: упал\n"); },
	alive: () => true,
	notify: (t) => n4.push(t),
	agentError: (a) => (a.role === "worker" ? "provider: 429 rate limit" : null),
});
let guard4: ReturnType<typeof setTimeout> | undefined;
await Promise.race([p4, new Promise((_, rej) => (guard4 = setTimeout(() => rej(new Error("ошибка агента не уронила этап")), 6_000)))]).finally(() => clearTimeout(guard4));
assert.equal(t4.stage, "escalated", `T-err stage=${t4.stage}`);
assert.ok((t4.notes ?? "").includes("429"), "T-err notes: текст ошибки агента");
assert.ok(n4.some((t) => t.includes("T-err") && t.includes("ESCALATION")), "T-err: пользователь уведомлён");
assert.ok(!n4.some((t) => t.includes("Экран")), "T-err: у rpc-актёра экрана нет — хвоста в уведомлении нет");
console.log("e2e agent-error: OK");

// смерть tmux-актёра: эскалация runTask (не только watchdog) несёт хвост его экрана —
// иначе путь «панель умерла» даёт «мёртв» без экрана, и пользователь идёт смотреть панель вручную
const dir5 = path.join(cwd, "T-pane");
fs.mkdirSync(path.join(dir5, "round-1"), { recursive: true });
const t5: TaskState = { id: "T-pane", dir: dir5, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w" }, started_at: "" };
const n5: string[] = [];
await runTask(t5, {
	agents: [{ name: "w", role: "worker", surface: { kind: "tmux", target: "%5" } , registeredAt: null }],
	sendTo: () => {},
	alive: () => false, // панель умерла до начала этапа
	notify: (t) => n5.push(t),
	paneTail: (a) => (a.name === "w" ? "pi упал\nuser@host ~ %" : null),
});
assert.equal(t5.stage, "escalated", `T-pane stage=${t5.stage}`);
assert.ok(n5.some((t) => t.includes("Экран w: pi упал | user@host ~ %.")), "T-pane: эскалация по мёртвому tmux-актёру несёт хвост его экрана (формат как у watchdog)");
assert.ok(!(t5.notes ?? "").includes("Экран"), "T-pane: notes — только причина, без хвоста экрана");
console.log("e2e pane-tail escalation: OK");

// отказ транспорта planner'а в Q&A — не «planner умер»: живой агент с ошибкой
// рестартить не нужно, в причине должен быть текст ошибки
const dir6 = path.join(cwd, "T-qaerr");
fs.mkdirSync(path.join(dir6, "round-1"), { recursive: true });
const t6: TaskState = { id: "T-qaerr", dir: dir6, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w", planner: "p" }, started_at: "" };
const n6: string[] = [];
await runTask(t6, {
	agents: [
		{ name: "w", role: "worker", surface: { kind: "tmux", target: "%6" } , registeredAt: null },
		{ name: "p", role: "planner", surface: { kind: "rpc" } , registeredAt: null },
	],
	sendTo: (a, line) => {
		if (a.role === "worker" && line.includes("brief-worker")) fs.writeFileSync(path.join(dir6, "round-1", "ask-worker.md"), "[Q1] Что выбрать?");
	},
	alive: () => true,
	notify: (t) => n6.push(t),
	agentError: (a) => (a.role === "planner" ? "provider: 500 bad gateway" : null),
});
assert.equal(t6.stage, "escalated", `T-qaerr stage=${t6.stage}`);
assert.ok((t6.notes ?? "").includes("500") && !(t6.notes ?? "").includes("умер"), "T-qaerr: причина — ошибка транспорта planner'а с текстом ошибки, а не «умер»");
console.log("e2e qa agent-error: OK");

// судья с отказом транспорта после невалидного JSON — не «агент умер»: живой судья
// с ошибкой описывается ошибкой агента (иначе человек пойдёт рестартить живое)
const dir7 = path.join(cwd, "T-jerr");
fs.mkdirSync(path.join(dir7, "round-1"), { recursive: true });
const t7: TaskState = { id: "T-jerr", dir: dir7, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w", planner: "p", judge: "j" }, started_at: "" };
const n7: string[] = [];
await runTask(t7, {
	agents: [
		{ name: "w", role: "worker", surface: { kind: "tmux", target: "%7" } , registeredAt: null },
		{ name: "p", role: "planner", surface: { kind: "tmux", target: "%8" } , registeredAt: null },
		{ name: "j", role: "judge", surface: { kind: "rpc" } , registeredAt: null },
	],
	sendTo: (a, line) => {
		const rd = path.join(dir7, line.match(/round-\d+/)![0]);
		fs.mkdirSync(rd, { recursive: true });
		if (a.role === "worker") {
			fs.writeFileSync(path.join(rd, "worker-report.md"), "# r\n## Статус: done\n");
			fs.writeFileSync(path.join(rd, "done-worker"), "");
		} else if (a.role === "planner") {
			fs.writeFileSync(path.join(rd, "planner-decision.md"), "# r\n");
			fs.writeFileSync(path.join(rd, "done-planner"), "");
		} else if (line.includes("brief-judge")) {
			// финальный шаг сделан, но вердикт невалиден; дальше — отказ транспорта
			fs.writeFileSync(path.join(rd, "judge-verdict.json"), "{ не JSON");
			fs.writeFileSync(path.join(rd, "done-judge"), "");
		}
	},
	alive: () => true,
	notify: (t) => n7.push(t),
	agentError: (a) => (a.role === "judge" ? "provider: 429 rate limit" : null),
});
assert.equal(t7.stage, "escalated", `T-jerr stage=${t7.stage}`);
assert.ok((t7.notes ?? "").includes("429") && !(t7.notes ?? "").includes("агент умер"), "T-jerr: судья с отказом транспорта — ошибка агента, не «не выдал вердикт (агент умер)»");
console.log("e2e judge agent-error: OK");
// Нотка об активности в уведомлении о завершении: хук activityNote отвечает на
// «задача в done, а под капотом кто-то доламывает» (подагенты/.rpc-логи — за скоупом хука).
// PASS-уведомление несёт нотку; null — нет ⚠; исключение из хука не валит этап.
const passSendTo = (dir: string) => (a: Agent, line: string) => {
	const rd = path.join(dir, line.match(/round-\d+/)![0]);
	fs.mkdirSync(rd, { recursive: true });
	if (a.role === "worker") {
		fs.writeFileSync(path.join(rd, "worker-report.md"), "# r\n## Статус: done\n");
		fs.writeFileSync(path.join(rd, "done-worker"), "");
	} else if (a.role === "planner") {
		fs.writeFileSync(path.join(rd, "planner-decision.md"), "# r\n");
		fs.writeFileSync(path.join(rd, "done-planner"), "");
	} else {
		fs.writeFileSync(path.join(rd, "judge-verdict.json"), JSON.stringify({ verdict: "pass", issues: [] }));
		fs.writeFileSync(path.join(rd, "done-judge"), "");
	}
};
const noteAgents: Agent[] = [
	{ name: "w", role: "worker", surface: { kind: "rpc" } , registeredAt: null },
	{ name: "p", role: "planner", surface: { kind: "rpc" } , registeredAt: null },
	{ name: "j", role: "judge", surface: { kind: "rpc" } , registeredAt: null },
];

const dir8 = path.join(cwd, "T-note");
fs.mkdirSync(path.join(dir8, "round-1"), { recursive: true });
const t8: TaskState = { id: "T-note", dir: dir8, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w", planner: "p", judge: "j" }, started_at: "" };
const n8: string[] = [];
await runTask(t8, {
	agents: noteAgents,
	sendTo: passSendTo(dir8),
	alive: () => true,
	notify: (t) => n8.push(t),
	activityNote: () => "⚠ после завершения активен: w/repro · bash (7 с назад)",
});
assert.equal(t8.stage, "done", `T-note stage=${t8.stage}`);
assert.ok(n8.some((t) => t.includes("PASS") && t.includes("⚠ после завершения активен: w/repro · bash")),
	"PASS-уведомление несёт нотку о том, что агент ещё работает");
console.log("e2e activity note in PASS: OK");

// второй сценарий: хук молчит (null) — в PASS-строке нет ⚠
const dir9 = path.join(cwd, "T-quiet");
fs.mkdirSync(path.join(dir9, "round-1"), { recursive: true });
const t9: TaskState = { id: "T-quiet", dir: dir9, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w", planner: "p", judge: "j" }, started_at: "" };
const n9: string[] = [];
await runTask(t9, {
	agents: noteAgents,
	sendTo: passSendTo(dir9),
	alive: () => true,
	notify: (t) => n9.push(t),
	activityNote: () => null,
});
assert.ok(n9.some((t) => t.includes("PASS")), "T-quiet: PASS пришёл");
assert.ok(!n9.some((t) => t.includes("⚠")), "T-quiet: все молчат — в уведомлении нет ⚠");
console.log("e2e quiet note: OK");

// исключение из хука не имеет права валить этап: эскалация уходит без нотки, stage честный
const dir10 = path.join(cwd, "T-note-throw");
fs.mkdirSync(path.join(dir10, "round-1"), { recursive: true });
const t10: TaskState = { id: "T-note-throw", dir: dir10, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w" }, started_at: "" };
const n10: string[] = [];
await runTask(t10, {
	agents: [{ name: "w", role: "worker", surface: { kind: "rpc" } , registeredAt: null }],
	sendTo: () => {},
	alive: () => false, // панель/процесс умерли до начала этапа — немедленная эскалация
	notify: (t) => n10.push(t),
	activityNote: () => { throw new Error("хук упал"); },
});
assert.equal(t10.stage, "escalated", `T-note-throw stage=${t10.stage}`);
assert.ok(n10.some((t) => t.includes("ESCALATION")), "T-note-throw: исключение хука не сорвало уведомление об эскалации");
assert.ok(!n10.some((t) => t.includes("⚠") || t.includes("хук упал")), "T-note-throw: упавшая нотка не протекла в уведомление");
console.log("e2e throwing note: OK");

// позитивная эскалационная нотка: актёр умер, но под ним кто-то доламывает — ESCALATION
// обязан нести «⚠ после завершения активен» (ветка escalate() с непустой ноткой более нигде не утверждена)
const dir10p = path.join(cwd, "T-esc-note");
fs.mkdirSync(path.join(dir10p, "round-1"), { recursive: true });
const t10p: TaskState = { id: "T-esc-note", dir: dir10p, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w" }, started_at: "" };
const n10p: string[] = [];
await runTask(t10p, {
	agents: [{ name: "w", role: "worker", surface: { kind: "rpc" } , registeredAt: null }],
	sendTo: () => {},
	alive: () => false, // актёр мёртв — немедленная эскалация; подагент при этом жив
	notify: (t) => n10p.push(t),
	activityNote: () => "⚠ после завершения активен: w/repro · bash (5 с назад)",
});
assert.equal(t10p.stage, "escalated", `T-esc-note stage=${t10p.stage}`);
assert.ok(n10p.some((t) => t.includes("ESCALATION") && t.includes("⚠ после завершения активен: w/repro · bash")),
	"ESCALATION-уведомление несёт нотку: актёр сдох, а подагент доламывает");
// разделитель: нотка — отдельное предложение после «Состояние: <путь>» (как в PASS), а не прилеплена к пути
assert.ok(n10p.some((t) => /state\.json\. ⚠ после завершения активен/.test(t)),
	"ESCALATION: нотка отделена от «Состояние: <путь>» точкой с пробелом");
console.log("e2e escalation note: OK");

// abort: in-memory stage у runTask устарел (aborted пишет tool в свою копию) —
// нотка должна смотреть на «aborted», иначе «остановлено, а агент доламывает» останется без предупреждения
const dir11 = path.join(cwd, "T-abort-note");
fs.mkdirSync(path.join(dir11, "round-1"), { recursive: true });
fs.writeFileSync(path.join(dir11, ".abort"), ""); // abort до первого полла — раннер выходит сразу
const t11: TaskState = { id: "T-abort-note", dir: dir11, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 1, history: [], agents: { worker: "w" }, started_at: "" };
const n11: string[] = [];
let seenStage11 = "";
await runTask(t11, {
	agents: [{ name: "w", role: "worker", surface: { kind: "rpc" } , registeredAt: null }],
	sendTo: () => {},
	alive: () => true,
	notify: (t) => n11.push(t),
	activityNote: (t) => {
		seenStage11 = t.stage;
		return "⚠ после завершения активен: w/repro · bash (3 с назад)";
	},
});
assert.ok(n11.some((t) => t.includes("aborted") && t.includes("⚠ после завершения активен: w/repro · bash")),
	"aborted-уведомление несёт нотку — человек явно ждёт «остановлено», а агент доламывает");
assert.equal(seenStage11, "aborted", "хук получил терминальный этап, а не устаревший in-memory stage");
console.log("e2e abort note: OK");

console.log("e2e: OK (" + sent.length + " сообщений, " + task.history.map((h) => h.verdict).join("→") + ")");
