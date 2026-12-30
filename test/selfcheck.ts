/** Selfcheck: npm test */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBrief, buildDecomposeBrief, buildSliceBrief, isCycle, parseSlices, parseVerdict, PIPELINE_DIR, readState, findQueuedTasks, findClaimingTasks, normalizeAgent, agentNameOk, panelSessionDir, readEscalation, requestEscalation, runTask, waitForStage, type Agent, type Issue, type LoopDeps, type TaskState } from "../state.ts";
import { Watchdog, WD, wdConfig, taskSignature, sessionLoopDetect, markersFor } from "../watchdog.ts";
import { LineBuffer, RpcAgent, responseError, rpcEnv } from "../rpc.ts";
import { isClean, isRepo, statusSig } from "../git.ts";
import { PROTOCOL } from "../protocol.ts";
import { applyTemplate, listTemplates, TEMPLATES_DIR } from "../templates.ts";
import { paneLooksAlive, debouncedAlive, deadStreakHit, piPanelCmd, formatPaneTail, parsePanes, PANE_SNAPSHOT_FMT, SHELL_CMDS } from "../tmux.ts";
import { subagentRows, lastToolFromSession, staleDoneNote, noteEligible, turnState, type ActorRow } from "../activity.ts";
import { agentSession, conductorGate, conductorLockFile, conductorOwner, gateTracker, HEARTBEAT_MS, tickAsConductor } from "../conductor.ts";
import { orphanRows, PANEL_GRACE_MS, PANEL_SWEEP_MAX_CLOSES, type OrphanRow } from "../orphans.ts";
import { sweepOrphanRows, spawnName, spawnBranch, parseSpawnReq, subagentsOf, pruneSpawn } from "../index.ts";
import type { PaneInfo } from "../tmux.ts";

const i = (file: string, what: string): Issue => ({ id: "I1", sev: "major", what, file });

// cycle-detect
assert.equal(isCycle([i("a.ts", "баг в парсинге даты")], [i("a.ts", "баг в парсинге даты")]), true);
assert.equal(isCycle([i("a.ts", "баг в парсинге даты")], [i("b.ts", "что-то совсем другое")]), false);
assert.equal(isCycle([], [i("a.ts", "x")]), false);
assert.equal(isCycle([i("a.ts", "x"), i("b.ts", "y"), i("c.ts", "z")], [i("a.ts", "x")]), false); // 1/3 — не цикл

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "commander-"));
const vf = path.join(tmp, "judge-verdict.json");

// parseVerdict
fs.writeFileSync(vf, JSON.stringify({ verdict: "revise", issues: [{ id: "I1", sev: "blocker", what: "x" }] }));
assert.equal(parseVerdict(vf)?.verdict, "revise");
fs.writeFileSync(vf, "{ nope");
assert.equal(parseVerdict(vf), null);
fs.writeFileSync(vf, JSON.stringify({ verdict: "whatever", issues: [] }));
assert.equal(parseVerdict(vf), null);

// buildBrief
const task: TaskState = {
	id: "T-test",
	dir: tmp,
	base_head: null,
	cwd: tmp,
	round: 2,
	stage: "worker",
	max_rounds: 3,
	history: [{ round: 1, verdict: "revise", issues: [i("a.ts", "x")] }],
	started_at: "",
};
const wbrief = buildBrief(task, "worker");
assert.ok(wbrief.includes("round-2/done-worker"), "worker brief: done-маркер");
assert.ok(wbrief.includes("round-1/judge-verdict.json"), "worker brief: issues прошлого раунда");
assert.ok(wbrief.includes("round-1/planner-decision.md"), "worker brief: R-требования");
assert.ok(wbrief.includes("ask-worker.md"), "worker brief: mid-round Q&A");
const pbrief = buildBrief(task, "planner");
assert.ok(pbrief.includes("round-2/done-planner") && pbrief.includes("worker-report.md"), "planner brief");
task.base_head = "abc123";
const jbrief = buildBrief(task, "judge");
assert.ok(jbrief.includes("round-2/done-judge") && jbrief.includes("git diff abc123"), "judge brief: diff от base_head");
assert.ok(jbrief.includes("НЕ читаешь"), "judge brief: изоляция от процесса");

// watchdog markers: у decompose-планера должен быть артефакт (slices.json) —
// без него nudge пишет «запиши результат этапа в undefined»
const plrA: Agent = { name: "p", role: "planner", surface: { kind: "tmux", target: "%1" } , registeredAt: null };
const jdA: Agent = { name: "j", role: "judge", surface: { kind: "tmux", target: "%2" } , registeredAt: null };
assert.ok(markersFor({ ...task, mode: "sliced", round: 1 }, plrA)?.artifact?.endsWith("slices.json"), "markers: decompose → slices.json");
assert.ok(markersFor({ ...task, round: 1 }, plrA)?.artifact?.endsWith("planner-decision.md"), "markers: planner → planner-decision.md");
assert.ok(markersFor({ ...task, round: 1 }, jdA)?.artifact?.endsWith("judge-verdict.json"), "markers: judge → judge-verdict.json");
// подагент spawn'а (parent) — без маркеров этапа: его финальный шаг — отчёт worker'у,
// settled-детект и idle-нюдж («сделай done-файл») ему не адресованы; смерть панели — мимо маркеров
assert.equal(markersFor({ ...task, round: 1 }, { name: "backend~T-1", role: "worker", surface: { kind: "tmux", target: "%3" }, registeredAt: null, parent: "w1" }), null, "markers: подагент (parent) — null");

// normalizeAgent: миграция старого формата { pane } → surface
const migrated = normalizeAgent({ name: "atlas", role: "worker", pane: "%12" });
assert.ok(migrated && migrated.surface.kind === "tmux" && migrated.surface.target === "%12");
const fresh = normalizeAgent({ name: "arch", role: "planner", surface: { kind: "rpc", model: "m" } });
assert.ok(fresh && fresh.surface.kind === "rpc");
assert.equal(normalizeAgent({ name: "bad", role: "hacker" }), null);
// имя агента — сегмент пути каталога сессий: слэши и «.»/«..» выводят за agents/<name>
for (const bad of ["a/b", "..", ".", "a\\b"]) assert.equal(normalizeAgent({ name: bad, role: "worker", pane: "%1" }), null, `normalizeAgent: имя «${bad}» отвергнуто`);
assert.ok(normalizeAgent({ name: "w.1-2", role: "worker", pane: "%1" }), "normalizeAgent: обычное имя с точкой/дефисом принято");
// поля надзора подагентов (шаг B): parent/task — строки проходят, всё остальное (мусорные
// значения) — поля нет: надзор и уборка ищут записи по точному имени
const subA = normalizeAgent({ name: "backend~T-1", role: "worker", pane: "%1", parent: "w1", task: "T-1" });
assert.ok(subA && subA.parent === "w1" && subA.task === "T-1", "normalizeAgent: parent/task сохранены");
assert.equal(normalizeAgent({ name: "w", role: "worker", pane: "%1", parent: 5 })?.parent, undefined, "normalizeAgent: {parent: 5} — parent undefined");
assert.equal(normalizeAgent({ name: "w", role: "worker", pane: "%1", task: ["T-1"] })?.task, undefined, "normalizeAgent: {task: [...]} — task undefined");
const subRpc = normalizeAgent({ name: "w", role: "worker", surface: { kind: "rpc" }, parent: "w1", task: "T-1" });
assert.ok(subRpc?.parent === "w1" && subRpc.task === "T-1", "normalizeAgent: rpc-surface тоже носит поля");

// parseSlices: 2..max объектов {name, brief}
const sfile = path.join(tmp, "slices.json");
fs.writeFileSync(sfile, JSON.stringify([{ name: "s1", scope: "a/", brief: "A" }, { name: "s2", scope: "b/", brief: "B" }]));
assert.equal(parseSlices(sfile, 6)?.length, 2, "slices: 2 валидных");
fs.writeFileSync(sfile, JSON.stringify([{ name: "s1", brief: "A" }]));
assert.equal(parseSlices(sfile, 6), null, "slices: 1 < 2 — нет");
fs.writeFileSync(sfile, JSON.stringify([{ name: "a", brief: "x" }, { name: "b", brief: "y" }, { name: "c", brief: "z" }]));
assert.equal(parseSlices(sfile, 2), null, "slices: 3 > max — нет");
// имена уходят в путь worktree/ветку: путь наружу или ведущий '-' — отказ всей пачки
fs.writeFileSync(sfile, JSON.stringify([{ name: "../evil", brief: "x" }, { name: "b", brief: "y" }]));
assert.equal(parseSlices(sfile, 6), null, "slices: traversal-имя — отказ");
fs.writeFileSync(sfile, JSON.stringify([{ name: "-o", brief: "x" }, { name: "b", brief: "y" }]));
assert.equal(parseSlices(sfile, 6), null, "slices: имя-опция git — отказ");
fs.writeFileSync(sfile, "nope");
assert.equal(parseSlices(sfile, 6), null, "slices: не-JSON — нет");

// buildDecomposeBrief / buildSliceBrief
const st: TaskState = { ...task, mode: "sliced", slice_count: 3, round: 1 };
const dbrief = buildDecomposeBrief(st);
assert.ok(dbrief.includes("slices.json") && dbrief.includes("done-decompose"), "decompose brief: slices.json + done-decompose");
const sbrief = buildSliceBrief(st, { name: "s1", scope: "a/", brief: "B" }, path.join(tmp, "round-1", "slice-1"), "/wt/a");
assert.ok(sbrief.includes("/wt/a") && sbrief.includes("done-worker") && sbrief.includes("git commit"), "slice brief: worktree + commit + done-worker");
assert.ok(PROTOCOL.includes("## slices"), "protocol: секция slices");

// очередь: queued-задачи видны планировщику и занимают агентов
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cwd-"));
const pdir = path.join(cwd, ".pi", "pipeline");
for (const [id, stage, w] of [["T-1", "worker", "w-1"], ["T-2", "worker", "w-2"], ["T-3", "queued", "w-3"]] as const) {
	const d = path.join(pdir, id);
	fs.mkdirSync(path.join(d, "round-1"), { recursive: true });
	fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ ...task, id, dir: d, stage, cwd, agents: { worker: w } }));
}
assert.equal(readState(cwd, "T-1")?.stage, "worker");
assert.equal(readState(cwd, "NOPE"), null);
assert.equal(findQueuedTasks(cwd).map((t) => t.id).join(), "T-3", "очередь: только queued");
assert.equal(findClaimingTasks(cwd).length, 3, "claiming: worker+worker+queued");
assert.ok(PROTOCOL.includes("## Q&A"), "protocol: секция Q&A");
assert.ok(PROTOCOL.includes("ask-worker.md"), "protocol: ask-файл");
assert.ok(PROTOCOL.includes("Критерии приёмки"), "protocol: spec-контракт");
// §подагенты (шаг B): pipeline_spawn вместо голого split и конвенция ветки (маркеры спеки B6)
assert.ok(
	PROTOCOL.includes("## подагенты") && PROTOCOL.includes("pipeline_spawn") && PROTOCOL.includes("agent/<T-id>/<role>"),
	"protocol: §подагенты (spawn через conductor)",
);

// шаблоны: список, копирование в чистый проект, guard от повторного применения
assert.ok(listTemplates().includes("basic"), "templates: basic в списке");
const proj = fs.mkdtempSync(path.join(os.tmpdir(), "commander-proj-"));
const tRes = applyTemplate("basic", proj);
assert.ok(
	tRes.copied.includes("task.md") && tRes.copied.includes("worker_roles.md") && tRes.copied.includes("worker_prompt_addition.md"),
	"templates: все файлы скопированы",
);
assert.throws(() => applyTemplate("basic", proj), /task\.md/, "templates: повторное применение отклонено (task.md уже есть)");
assert.throws(() => applyTemplate("../templates", proj), /недопустимое имя/, "templates: выход за пределы templates/ запрещён");
assert.throws(() => applyTemplate("no-such-template", proj), /не найден/, "templates: неизвестный шаблон");
// каждый шаблон обязан нести три файла, которые ждут worker/judge (иначе цикл без spec-контракта)
for (const t of listTemplates()) {
	const files = applyTemplate(t, fs.mkdtempSync(path.join(os.tmpdir(), "commander-proj-t-"))).copied;
	assert.ok(
		["task.md", "worker_roles.md", "worker_prompt_addition.md"].every((f) => files.includes(f)),
		`templates: ${t} должен содержать task.md, worker_roles.md, worker_prompt_addition.md`,
	);
}
// spec каждого шаблона судье чем сверять: раздел «Критерии приёмки» обязателен
for (const t of listTemplates()) {
	assert.ok(
		fs.readFileSync(path.join(TEMPLATES_DIR, t, "task.md"), "utf8").includes("## Критерии приёмки"),
		`templates: ${t}/task.md без раздела «Критерии приёмки»`,
	);
}


// rpc: JSONL-фрейминг — запись может прийти разрезанной по chunk'ам и посреди
// UTF-8-символа; терялись события (watchdog не видел agent_settled)
{
	const lb = new LineBuffer();
	const b = (s: string) => Buffer.from(s, "utf8");
	assert.deepEqual(lb.push(b('{"a":')), [], "framing: неполная строка не отдаётся");
	assert.deepEqual(lb.push(b('1}\n{"type":"agent_settled"}')), ['{"a":1}'], "framing: склейка по границе chunk'а, хвост остаётся");
	assert.deepEqual(lb.push(b("\n")), ['{"type":"agent_settled"}'], "framing: хвост доезжает следующим chunk'ом");
	const rec = JSON.stringify({ type: "x", text: "долгий русский текст ".repeat(20) });
	const raw = b(rec + "\n");
	// разрез ровно внутри многобайтного символа (байт продолжения UTF-8)
	const cut = Math.max(1, raw.findIndex((x) => x >= 0x80 && x < 0xc0));
	const lb2 = new LineBuffer();
	assert.deepEqual(lb2.push(raw.subarray(0, cut)), [], "framing: разрез внутри UTF-8 — записи нет");
	assert.deepEqual(lb2.push(raw.subarray(cut)), [rec], "framing: разрез внутри UTF-8 восстанавливается");
}

// rpc: bootstrap и следующий pipeline-brief не должны гоняться без очереди.
// Fake pi записывает реальные JSONL-команды RpcAgent, без сети и LLM.
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commander-rpc-prompt-"));
	const capture = path.join(dir, "commands.jsonl");
	const fakePi = path.join(dir, "pi");
	const fakeSource = `#!/usr/bin/env node
const fs = require("node:fs");
let rest = "";
process.stdin.on("data", (chunk) => {
	rest += chunk.toString();
	let at;
	while ((at = rest.indexOf("\\n")) >= 0) {
		const line = rest.slice(0, at);
		rest = rest.slice(at + 1);
		fs.appendFileSync(${JSON.stringify(capture)}, line + "\\n");
	}
});
`;
	fs.writeFileSync(fakePi, fakeSource, { mode: 0o755 });
	const oldPath = process.env.PATH;
	let agent: RpcAgent | undefined;
	try {
		process.env.PATH = `${dir}:${oldPath ?? ""}`;
		agent = new RpcAgent({ cwd: dir });
		agent.prompt("bootstrap");
		agent.prompt("decompose");
		for (let n = 0; n < 40; n++) {
			const lines = fs.existsSync(capture) ? fs.readFileSync(capture, "utf8").trim().split("\n").filter(Boolean) : [];
			if (lines.length >= 2) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		const commands = fs.existsSync(capture)
			? fs.readFileSync(capture, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { streamingBehavior?: string })
			: [];
		assert.equal(commands.length, 2, "rpc prompt: fake pi получил оба сообщения");
		assert.equal(commands[0]!.streamingBehavior, "followUp", "rpc prompt: bootstrap очередь followUp");
		assert.equal(commands[1]!.streamingBehavior, "followUp", "rpc prompt: следующий brief очередь followUp");
	} finally {
		agent?.kill();
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// git: .pi/ (состояние conductor'а) не считается работой агента — иначе после
// первого же запуска дерево «не чистое» (slices недоступен), а watchdog видит прогресс
{
	const { execFileSync } = await import("node:child_process");
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "commander-git-"));
	const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@t");
	g("config", "user.name", "t");
	fs.writeFileSync(path.join(repo, "a.txt"), "a");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	assert.ok(isRepo(repo), "git: isRepo");
	assert.equal(isClean(repo), true, "git: чистое дерево");
	// состояние conductor'а в .pi/pipeline (задачи, worktrees) — не грязь проекта
	fs.mkdirSync(path.join(repo, ".pi", "pipeline", "T-1", "round-1"), { recursive: true });
	fs.writeFileSync(path.join(repo, ".pi", "pipeline", "T-1", "state.json"), "{}");
	assert.equal(isClean(repo), true, "git: .pi/pipeline не ломает «чистое дерево»");
	assert.ok(!(await statusSig(repo)).includes(".pi/pipeline"), "git: .pi вне сигнатуры прогресса");
	fs.writeFileSync(path.join(repo, "b.txt"), "b");
	assert.equal(isClean(repo), false, "git: реальная правка — дерево грязное");
	assert.ok((await statusSig(repo)).includes("b.txt"), "git: реальная правка видна в сигнатуре");
}

// watchdog: env PI_CMDER_* → пороги (lazy singleton; невалидные значения молча игнорируются),
// конструктор-override сильнее env. Блок стоит до первого new Watchdog() в этом файле.
process.env.PI_CMDER_TICK_MS = "1234";
process.env.PI_CMDER_MAX_NUDGES = "7";
process.env.PI_CMDER_SETTLED_MS = "555";
process.env.PI_CMDER_NU_IDLE_MS = "не-число";
process.env.PI_CMDER_NU_INTERVAL_MS = "12.5";
process.env.PI_CMDER_RECENT_WINDOW = "";
process.env.PI_CMDER_HARD_IDLE_MS = "0"; // 0 = каждый тик эскалировать; должно игнорироваться
const wdEnv = new Watchdog();
assert.equal(wdEnv.C.tickMs, 1234, "env: TICK_MS применён");
assert.equal(wdEnv.C.maxNudges, 7, "env: MAX_NUDGES применён");
assert.equal(wdEnv.C.settledMs, 555, "env: SETTLED_MS применён");
assert.equal(wdEnv.C.nuIdleMs, WD.nuIdleMs, "env: невалидное значение → дефолт");
assert.equal(wdEnv.C.nuIntervalMs, WD.nuIntervalMs, "env: дробное значение → дефолт");
assert.equal(wdEnv.C.hardIdleMs, WD.hardIdleMs, "env: 0 → дефолт (нулевой порог запрещён)");
assert.equal(wdEnv.C.recentWindow, WD.recentWindow, "env: пустое значение → дефолт");
assert.equal(wdConfig(), wdConfig(), "env: пороги читаются один раз (lazy singleton)");
const wdPrio = new Watchdog({ tickMs: 42, maxNudges: 1 });
assert.equal(wdPrio.C.tickMs, 42, "конструктор-override сильнее env: tickMs");
assert.equal(wdPrio.C.maxNudges, 1, "конструктор-override сильнее env: maxNudges");
assert.equal(wdPrio.C.settledMs, 555, "конструктор-override: без override берётся env");
for (const k of ["PI_CMDER_TICK_MS", "PI_CMDER_MAX_NUDGES", "PI_CMDER_SETTLED_MS", "PI_CMDER_NU_IDLE_MS", "PI_CMDER_NU_INTERVAL_MS", "PI_CMDER_RECENT_WINDOW", "PI_CMDER_HARD_IDLE_MS"])
	delete process.env[k];

assert.equal(formatPaneTail("a\n\n  \nb"), "a | b", "tmux: хвост экрана схлопнут в одну строку");
assert.equal(formatPaneTail(""), "", "tmux: пустой экран — пустая строка");

// watchdog: без прогресса → nudge → авто-эскалация; есть прогресс → тишина
const wdcwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wd-"));
const wdir = path.join(wdcwd, ".pi", "pipeline", "T-wd");
fs.mkdirSync(path.join(wdir, "round-1"), { recursive: true });
const wtask: TaskState = {
	id: "T-wd", dir: wdir, base_head: null, cwd: wdcwd, round: 1, stage: "worker", max_rounds: 3,
	history: [], agents: { worker: "w1" }, started_at: "", stage_started_at: new Date().toISOString(),
};
fs.writeFileSync(path.join(wdir, "state.json"), JSON.stringify(wtask));
const wd = new Watchdog({ nuIdleMs: 0, nuIntervalMs: 0, hardIdleMs: 400, stageHardMs: 1e9, recentWindow: 5 });
const wactor: Agent = { name: "w1", role: "worker", surface: { kind: "rpc" } , registeredAt: null };
const sent: string[] = [];
const noted: string[] = [];
// хвост даёт rpc-актёр: watchdog не должен фильтровать по типу транспорта (решает хук)
const whooks = { alive: () => true, sendTo: (_a: Agent, l: string) => sent.push(l), notify: (t: string) => noted.push(t), settledAgo: () => null as number | null, sessionDir: () => null, actors: () => [wactor], plannerOf: () => null, paneTail: (a: Agent) => (a.surface.kind === "rpc" ? "pi закончился\nbudaev@host ~ %" : null) };
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
await wd.tick(wdcwd, whooks); // инициализация наблюдения
await sleepMs(5);
await wd.tick(wdcwd, whooks); // прогресса нет → nudge №1
assert.equal(sent.length, 1, "watchdog: nudge №1 отправлен");
assert.ok(sent[0].includes("watchdog") && sent[0].includes("done-worker") && sent[0].includes("ask-worker.md"), "watchdog: в nudge'е выходы (done/ask)");
await sleepMs(5);
await wd.tick(wdcwd, whooks); // → nudge №2 (максимум)
assert.equal(sent.length, 2, "watchdog: nudge №2 отправлен");
await sleepMs(500); // > hardIdleMs
await wd.tick(wdcwd, whooks); // → авто-эскалация, без новых сообщений
assert.equal(sent.length, 2, "watchdog: после эскалации nudge'ов нет");
assert.equal(noted.length, 1, "watchdog: эскалация уведомлена");
assert.ok(noted[0].includes("WATCHDOG") && noted[0].includes("T-wd"), "watchdog: текст эскалации");
assert.ok(
	noted[0].includes("Экран w1: pi закончился | budaev@host ~ %"),
	"watchdog: эскалация использует хвост экрана актёра (транспорт не фильтрует)",
);
assert.equal(readState(wdcwd, "T-wd")?.stage, "escalated", "watchdog: stage=escalated на диске");
assert.ok(readEscalation(wtask), "watchdog: .escalate-файл с причиной");
await wd.tick(wdcwd, whooks); // после эскалации — тишина
assert.equal(noted.length, 1, "watchdog: дублей эскалации нет");

// watchdog: файл изменился = прогресс, nudge не шлётся
const wdcwd2 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wd2-"));
const wdir2 = path.join(wdcwd2, ".pi", "pipeline", "T-wd2");
fs.mkdirSync(path.join(wdir2, "round-1"), { recursive: true });
const wtask2: TaskState = { ...wtask, id: "T-wd2", dir: wdir2, cwd: wdcwd2 };
fs.writeFileSync(path.join(wdir2, "state.json"), JSON.stringify(wtask2));
const sent2: string[] = [];
const whooks2 = { ...whooks, sendTo: (_a: Agent, l: string) => sent2.push(l) };
await wd.tick(wdcwd2, whooks2); // инициализация (другая задача — отдельное состояние)
fs.writeFileSync(path.join(wdir2, "round-1", "worker-report.md"), "прогресс");
await sleepMs(5);
await wd.tick(wdcwd2, whooks2); // новая сигнатура = прогресс → не нуджим
assert.equal(sent2.length, 0, "watchdog: прогресс (новый файл) — nudge не шлётся");
assert.notEqual(await taskSignature({ ...wtask2 }), "", "taskSignature: строка");

// watchdog: правка содержимого существующего файла в каталоге задачи = новая сигнатура
const wfile = path.join(wdir2, "round-1", "worker-report.md");
const sigSame = await taskSignature({ ...wtask2 });
await sleepMs(5);
fs.writeFileSync(wfile, "прогресс: дописал ещё работу"); // содержимое изменилось, новых файлов нет
assert.notEqual(await taskSignature({ ...wtask2 }), sigSame, "taskSignature: правка содержимого меняет сигнатуру");

// watchdog: «пинг-понг» тем же содержимым (та же сигнатура) — прогрессом не считается
const wdcwd4 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wd4-"));
const wdir4 = path.join(wdcwd4, ".pi", "pipeline", "T-pp");
fs.mkdirSync(path.join(wdir4, "round-1"), { recursive: true });
const wtask4: TaskState = { ...wtask, id: "T-pp", dir: wdir4, cwd: wdcwd4 };
fs.writeFileSync(path.join(wdir4, "state.json"), JSON.stringify(wtask4));
const sent4: string[] = [];
const whooks4 = { ...whooks, sendTo: (_a: Agent, l: string) => sent4.push(l) };
const wdp = new Watchdog({ nuIdleMs: 0, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, recentWindow: 10 });
const ppFile = path.join(wdir4, "round-1", "worker-report.md");
const stamp = new Date("2024-01-01T00:00:00Z");
const writeSame = () => {
	fs.writeFileSync(ppFile, "одно и то же содержимое");
	fs.utimesSync(ppFile, stamp, stamp); // фиксированные mtime/size → сигнатура не меняется
};
await wdp.tick(wdcwd4, whooks4); // инициализация наблюдения
writeSame();
await sleepMs(5);
await wdp.tick(wdcwd4, whooks4); // файл создан → новая сигнатура = прогресс
assert.equal(sent4.length, 0, "ping-pong: новая сигнатура — прогресс, nudge нет");
writeSame();
await sleepMs(5);
await wdp.tick(wdcwd4, whooks4); // сигнатура уже была в окне → не прогресс → nudge
assert.equal(sent4.length, 1, "ping-pong: то же содержимое — прогрессом не считается");

// watchdog: tmp-файл atomicWrite (`state.json.<pid>.tmp`) — не прогресс агента:
// иначе осиротевший tmp сбрасывал idle-отсчёт, и нюдж/эскалация не срабатывали никогда
{
	const sigBefore = await taskSignature({ ...wtask4 });
	await sleepMs(5);
	fs.writeFileSync(path.join(wdir4, "state.json.4242.tmp"), "{"); // осиротевшая запись между write и rename
	assert.equal(await taskSignature({ ...wtask4 }), sigBefore, "watchdog: осиротевший .tmp не меняет сигнатуру");
	fs.rmSync(path.join(wdir4, "state.json.4242.tmp"));
}

// watchdog: эскалация по устаревшему снимку не должна затирать уже готовую задачу
// (между чтением задачи и записью — awaited git, в это окно задача может дойти до pass)
{
	const wdcwd6 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wd6-"));
	const wdir6 = path.join(wdcwd6, ".pi", "pipeline", "T-stale");
	fs.mkdirSync(path.join(wdir6, "round-1"), { recursive: true });
	const stale: TaskState = { ...wtask, id: "T-stale", dir: wdir6, cwd: wdcwd6 };
	fs.writeFileSync(path.join(wdir6, "state.json"), JSON.stringify({ ...stale, stage: "done" }));
	const noted6: string[] = [];
	(wd as any).escalate(stale, { ...whooks, notify: (t: string) => noted6.push(t) }, "тест");
	assert.equal(readState(wdcwd6, "T-stale")?.stage, "done", "watchdog: завершённую задачу эскалация не затирает");
	assert.equal(noted6.length, 0, "watchdog: ложного WATCHDOG-уведомления по done-задаче нет");
	fs.writeFileSync(path.join(wdir6, "state.json"), JSON.stringify(stale)); // снова активная
	// хук снят: эскалация без paneTail (панели нет / не снялась) обязана уведомлять и без хвоста
	(wd as any).escalate(stale, { ...whooks, paneTail: undefined, notify: (t: string) => noted6.push(t) }, "тест");
	assert.equal(readState(wdcwd6, "T-stale")?.stage, "escalated", "watchdog: активную задачу эскалация останавливает");
	assert.equal(noted6.length, 1, "watchdog: эскалация без paneTail-хука уведомляет");
	assert.ok(!noted6[0].includes("Экран"), "watchdog: без хука в уведомлении нет хвоста экрана");
}

// escalate: суффикс «Экран <name>: <хвост>.» склеивается по всем актёрам с непустым хвостом,
// null/пустой хвост (панели нет / не снялась) пропускается
{
	const wdj = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wdtail-"));
	const wdirj = path.join(wdj, ".pi", "pipeline", "T-tails");
	fs.mkdirSync(path.join(wdirj, "round-1"), { recursive: true });
	const tailsTask: TaskState = { ...wtask, id: "T-tails", dir: wdirj, cwd: wdj };
	fs.writeFileSync(path.join(wdirj, "state.json"), JSON.stringify(tailsTask));
	const notedTails: string[] = [];
	const aRpc: Agent = { name: "w1", role: "worker", surface: { kind: "rpc" } , registeredAt: null };
	const aPanel: Agent = { name: "p1", role: "planner", surface: { kind: "tmux", target: "%9" } , registeredAt: null };
	const aGone: Agent = { name: "j1", role: "judge", surface: { kind: "tmux", target: "%10" } , registeredAt: null };
	(wd as any).escalate(
		tailsTask,
		{
			...whooks,
			actors: () => [aRpc, aPanel, aGone],
			// w1/p1 — хвосты есть (в т.ч. многострочный), j1 — null (панели уже нет)
			paneTail: (a: Agent) => (a.name === "w1" ? "x\n\n  \ny" : a.name === "p1" ? "pi упал\nuser@host %" : null),
			notify: (t: string) => notedTails.push(t),
		},
		"тест",
	);
	assert.equal(notedTails.length, 1, "tails: эскалация уведомлена");
	assert.ok(
		notedTails[0].includes("Экран w1: x | y. Экран p1: pi упал | user@host %."),
		"tails: два хвоста склеены через пробел, каждый «Экран <name>: <хвост>.»",
	);
	assert.ok(!notedTails[0].includes("Экран j1"), "tails: null-хвост (панель не снялась) не попадает в уведомление");
}

// watchdog: rpc-актёр завершил turn, а done-файла нет → нюдж без idle-порога,
// а после исчерпания нюджей — эскалация (иначе «забыл финальный шаг» висит до 3 ч)
const wdcwd5 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wd5-"));
const wdir5 = path.join(wdcwd5, ".pi", "pipeline", "T-settled");
fs.mkdirSync(path.join(wdir5, "round-1"), { recursive: true });
const wtask5: TaskState = { ...wtask, id: "T-settled", dir: wdir5, cwd: wdcwd5 };
fs.writeFileSync(path.join(wdir5, "state.json"), JSON.stringify(wtask5));
const sent5: string[] = [];
const noted5: string[] = [];
const whooks5 = { ...whooks, sendTo: (_a: Agent, l: string) => sent5.push(l), notify: (t: string) => noted5.push(t), settledAgo: () => 10 * 60_000 };
const wds = new Watchdog({ nuIdleMs: 1e9, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, maxNudges: 1, settleStuckMs: 60_000 });
await wds.tick(wdcwd5, whooks5); // инициализация
await wds.tick(wdcwd5, whooks5); // settled 10 мин, done-файла нет → нюдж, idle-порог (1e9) не ждём
assert.equal(sent5.length, 1, "settled: нюдж без idle-порога");
assert.ok(sent5[0].includes("done-worker") && sent5[0].includes("turn уже завершён"), "settled: в нюдже финальный шаг и признак завершённого turn");
await wds.tick(wdcwd5, whooks5); // нюджи исчерпаны → эскалация
assert.equal(noted5.length, 1, "settled: после исчерпания нюджей — эскалация");
assert.ok(noted5[0].includes("WATCHDOG") && readState(wdcwd5, "T-settled")?.stage === "escalated", "settled: stage=escalated");
// тот жеsettled, но done-файл есть — тишина (работа сделана)
const wdcwd6 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wd6-"));
const wdir6 = path.join(wdcwd6, ".pi", "pipeline", "T-settled-ok");
fs.mkdirSync(path.join(wdir6, "round-1"), { recursive: true });
fs.writeFileSync(path.join(wdir6, "state.json"), JSON.stringify({ ...wtask5, id: "T-settled-ok", dir: wdir6, cwd: wdcwd6 }));
fs.writeFileSync(path.join(wdir6, "round-1", "done-worker"), "");
const sent6: string[] = [];
const wds2 = new Watchdog({ nuIdleMs: 1e9, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, maxNudges: 1, settleStuckMs: 60_000 });
await wds2.tick(wdcwd6, { ...whooks5, sendTo: (_a: Agent, l: string) => sent6.push(l), notify: () => {} });
await wds2.tick(wdcwd6, { ...whooks5, sendTo: (_a: Agent, l: string) => sent6.push(l), notify: () => {} });
assert.equal(sent6.length, 0, "settled: done-файл есть — нюджа нет");

// requestEscalation/readEscalation: round-trip
assert.equal(readEscalation(wtask2), null, "readEscalation: без файла — null");
requestEscalation(wtask2, "тест-причина");
assert.equal(readEscalation(wtask2), "тест-причина", "readEscalation: причина из .escalate");

// watchdog: read-loop по логам сессий — «по кругу читает инструкции»
const sessDir = fs.mkdtempSync(path.join(os.tmpdir(), "commander-sess-"));
const sessFile = path.join(sessDir, "s.jsonl");
const toolLine = (name: string, args: Record<string, unknown>) =>
	JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name, arguments: args }] } });
fs.writeFileSync(
	sessFile,
	Array.from({ length: 18 }, () => toolLine("read", { path: "/proj/INSTRUCTIONS.md" })).concat(toolLine("read", { path: "/proj/other.md" })).join("\n") + "\n",
);
const lp = sessionLoopDetect(sessDir);
assert.ok(lp.loop && (lp.detail ?? "").includes("INSTRUCTIONS.md"), "loop-detect: read по кругу пойман");
assert.ok((lp.detail ?? "").includes("без изменений"), "loop-detect: в detail — что изменений не было");
// с изменяющим вызовом в окне — не loop (агент реально работает)
fs.appendFileSync(sessFile, toolLine("write", { path: "/proj/a.ts" }) + "\n" + toolLine("read", { path: "/proj/INSTRUCTIONS.md" }) + "\n");
assert.equal(sessionLoopDetect(sessDir).loop, false, "loop-detect: есть write в окне — не loop");
// мало вызовов (актёр только начал) — не судим
const sessDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-sess2-"));
fs.writeFileSync(path.join(sessDir2, "s.jsonl"), Array.from({ length: 5 }, () => toolLine("read", { path: "x" })).join("\n") + "\n");
assert.equal(sessionLoopDetect(sessDir2).loop, false, "loop-detect: < 15 вызовов — не судим");
// полный цикл: read-loop → nudge сразу (не ждём idle-пороги) → эскалация после maxNudges
const wdcwd3 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-wd3-"));
const wdir3 = path.join(wdcwd3, ".pi", "pipeline", "T-loop");
fs.mkdirSync(path.join(wdir3, "round-1"), { recursive: true });
const wtask3: TaskState = { ...wtask, id: "T-loop", dir: wdir3, cwd: wdcwd3 };
fs.writeFileSync(path.join(wdir3, "state.json"), JSON.stringify(wtask3));
const sent3: string[] = [];
const noted3: string[] = [];
const whooks3 = { alive: () => true, sendTo: (_a: Agent, l: string) => sent3.push(l), notify: (t: string) => noted3.push(t), settledAgo: () => null as number | null, sessionDir: () => sessDir, actors: () => [wactor], plannerOf: () => null };
// в сессии снова только read-loop (обновим хвост без мутаций)
fs.writeFileSync(sessFile, Array.from({ length: 20 }, () => toolLine("read", { path: "/proj/INSTRUCTIONS.md" })).join("\n") + "\n");
await wd.tick(wdcwd3, whooks3); // инициализация
await wd.tick(wdcwd3, whooks3); // loop сразу → nudge №1 (idle-пороги 15/45 мин не ждут)
assert.equal(sent3.length, 1, "loop: nudge сразу");
assert.ok(sent3[0].includes("зациклился") && sent3[0].includes("INSTRUCTIONS.md"), "loop: текст nudge с деталями");
assert.equal(noted3.length, 0, "loop: до эскалации notify нет");

// шаблоны: новая директория в templates/ = новый шаблон, код не трогаем
const tmpT = path.join(TEMPLATES_DIR, "zz-selfcheck-tmp");
fs.mkdirSync(tmpT, { recursive: true });
fs.writeFileSync(path.join(tmpT, "x.md"), "x");
try {
	assert.ok(listTemplates().includes("zz-selfcheck-tmp"), "templates: новая директория видна в списке");
	const proj2 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-proj2-"));
	assert.deepEqual(applyTemplate("zz-selfcheck-tmp", proj2).copied, ["x.md"], "templates: новый шаблон копируется");
} finally {
	fs.rmSync(tmpT, { recursive: true });
}

// живость tmux-панели: оболочка вместо pi = агент мёртв, процесс pi (в т.ч. вложенной
// оболочкой) = жив; pane_dead=1 — мёртв независимо от команды
assert.equal(paneLooksAlive(false, "node"), true, "tmux: панель с процессом pi жива");
assert.equal(paneLooksAlive(false, "pi"), true, "tmux: pi вложенной оболочкой — жив");
assert.equal(paneLooksAlive(false, "zsh"), false, "tmux: оболочка вместо pi = агент мёртв");
// login-оболочку tmux показывает как argv[0] с дефисом: «-zsh» — тоже оболочка, не агент
assert.equal(paneLooksAlive(false, "-zsh"), false, "tmux: login-оболочка (-zsh) = агент мёртв");
assert.equal(paneLooksAlive(false, "-bash"), false, "tmux: login-оболочка (-bash) = агент мёртв");
assert.equal(paneLooksAlive(true, "node"), false, "tmux: pane_dead=1 = мёртв");
assert.ok(SHELL_CMDS.has("bash") && SHELL_CMDS.has("-"), "tmux: список оболочек полон");

// пробка живости: сразу после создания панели в ней оболочка-враппер (pane_current_command
// обновляется ~раз в секунду) — первое «мёртв» ещё не смерть. Снимок — аргумент, tmux не нужен.
{
const live = new Map<string, boolean>([["%a", true], ["%b", true]]);
const probe = debouncedAlive((t) => live.get(t) ?? false);
assert.equal(probe("%a"), true, "tmux: живое показание — жив");
live.set("%a", false);
assert.equal(probe("%a"), true, "tmux: первое «мёртв» — ещё жив (переходная оболочка на старте)");
live.set("%a", false);
assert.equal(probe("%a"), false, "tmux: два «мёртв» подряд — мёртв");
live.set("%a", true);
assert.equal(probe("%a"), true, "tmux: «жив» даёт жив");
live.set("%a", false);
assert.equal(probe("%a"), true, "tmux: «жив» сбросил счётчик — первое «мёртв» снова прощается");
// независимость target'ов: счётчик %b не наследует историю %a
live.set("%b", false);
assert.equal(probe("%b"), true, "tmux: первый «мёртв» по %b — жив, несмотря на историю %a");
live.set("%b", false);
assert.equal(probe("%b"), false, "tmux: два «мёртв» по %b — мёртв, %a не помеха");
assert.equal(probe("%a"), false, "tmux: %a тоже во втором «мёртв» — мёртв независимо от %b");
}

// deadStreakHit — та же семантика на явной карте (общая карта у наблюдения и probedSnap);
// живая проба вычищает ключ, pipeline_remove вычищает его при удалении панели —
// после рестарта tmux-сервера id обнуляются, старый streak не должен карать живую панель
{
const streaks = new Map<string, number>();
assert.equal(deadStreakHit(streaks, "%1", false), true, "первое «мёртв» — ещё жив");
assert.equal(deadStreakHit(streaks, "%1", false), false, "второе подряд — мёртв");
assert.equal(deadStreakHit(streaks, "%1", true), true, "живая проба — жив");
assert.equal(streaks.size, 0, "живая проба вычищает ключ");
}

// команда запуска панели: флаги детей conductor'а — PI_CMDER_ROLE=agent (на лок не
// претендуют) + --session-dir/--yolo. boot в argv НЕТ: pi 1.11.0 роняет позиционные
// сообщения в TUI (dogfood: панель вставала idle) — доставка sendBoot'ом после
// готовности TUI, см. tmux.ts
assert.match(piPanelCmd({}), /^PI_CMDER_ROLE=agent pi$/, "панель не претендует на лок; без флагов — одна команда");
assert.equal(rpcEnv({ PATH: "/x" }).PI_CMDER_ROLE, "agent", "rpc-ребёнок — тоже");
assert.equal(rpcEnv({ PI_CMDER_ROLE: "conductor" }).PI_CMDER_ROLE, "agent", "ребёнок перебивает унаследованное");
assert.equal(
	piPanelCmd({ sessionDir: "/tmp/sess", yolo: true }),
	"PI_CMDER_ROLE=agent pi --session-dir '/tmp/sess' --yolo",
	"панель: флаги без позиционного промпта",
);
// tmux исполняет команду через оболочку: путь каталога с пробелом без кавычек = бита панель
assert.equal(
	piPanelCmd({ sessionDir: "/Users/a b/.pi/pipeline/agents/w1/sessions" }),
	"PI_CMDER_ROLE=agent pi --session-dir '/Users/a b/.pi/pipeline/agents/w1/sessions'",
	"панель: путь с пробелом в одинарных кавычках (кавычки из самого пути вырезаны)",
);
assert.equal(
	piPanelCmd({ sessionDir: "/tmp/it's" }),
	"PI_CMDER_ROLE=agent pi --session-dir '/tmp/its'",
	"панель: одинарная кавычка внутри пути вырезана, кавычение не ломается",
);
assert.equal(piPanelCmd({}), "PI_CMDER_ROLE=agent pi", "панель: без sessionDir и yolo — только PI_CMDER_ROLE + pi");
// cwd панели: задача может жить не в каталоге conductor'а — split-window иначе наследует его каталог
assert.equal(piPanelCmd({ cwd: "/home/me/proj" }), "cd '/home/me/proj' && PI_CMDER_ROLE=agent pi", "панель: cwd — переход перед запуском pi");
assert.equal(piPanelCmd({ cwd: "/home/a b/proj", sessionDir: "/tmp/s" }), "cd '/home/a b/proj' && PI_CMDER_ROLE=agent pi --session-dir '/tmp/s'", "панель: cwd с пробелом в кавычках");
assert.equal(piPanelCmd({ cwd: "/home/x'y" }), "cd '/home/xy' && PI_CMDER_ROLE=agent pi", "панель: кавычка в cwd вырезана");
assert.ok(!piPanelCmd({}).startsWith("cd "), "панель: без cwd — без перехода (каталог conductor'а как был)");
// PI_CMDER_AGENT: панель знает имя своего агента (pipeline_spawn вешает его в parent заявки);
// флаг только когда вызывающему имя известно — обычные вызовы как раньше, без него
assert.equal(piPanelCmd({ agent: "w1" }), "PI_CMDER_ROLE=agent PI_CMDER_AGENT='w1' pi", "панель: PI_CMDER_AGENT рядом с PI_CMDER_ROLE");
assert.equal(piPanelCmd({ agent: "backend~T-1" }), "PI_CMDER_ROLE=agent PI_CMDER_AGENT='backend~T-1' pi", "панель: имя подагента (с «~») легально");
assert.equal(piPanelCmd({ cwd: "/p", sessionDir: "/s", agent: "a b" }), "cd '/p' && PI_CMDER_ROLE=agent PI_CMDER_AGENT='a b' pi --session-dir '/s'", "панель: имя квотировано как sessionDir");
assert.ok(!piPanelCmd({}).includes("PI_CMDER_AGENT"), "панель: без имени вызывающего — флага нет");
assert.equal(panelSessionDir("/proj", "w1"), path.join("/proj", ".pi", "pipeline", "agents", "w1", "sessions"), "панель: каталог сессий агента");

// снапшоты подагентов (activity.ts): строки для обзора + уборка просроченных.
// Без «молчит» в модуле — там только флаг stale.
{
const ad = fs.mkdtempSync(path.join(os.tmpdir(), "commander-act-"));
const snap = (name: string, body: object, ageMs: number) => {
	const p = path.join(ad, "artifacts", "parent1", `${name}.activity.json`);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	fs.writeFileSync(p, JSON.stringify({ v: 1, childId: name, ts: NOW - ageMs, ...body }));
	fs.utimesSync(p, new Date(NOW - ageMs), new Date(NOW - ageMs));
	return p;
};
const NOW = 1_800_000_000_000;
snap("repro-a1", { toolActive: true, toolName: "bash", agentActive: true }, 1_000);
snap("tester-a2", { providerActive: true, agentActive: true }, 41_000);
snap("scout-a3", { agentActive: false, turnActive: false }, 2_000);
const dead = snap("old-a4", { toolActive: true, toolName: "read", agentActive: true }, 30 * 3_600_000);
fs.writeFileSync(path.join(ad, "artifacts", "parent1", "broken.activity.json"), "{не json");
// mtime ~2 с от NOW: со «свежим» реальным mtime уборка сносит файл до JSON.parse, и ветка «битый JSON → continue» не исполняется
fs.utimesSync(path.join(ad, "artifacts", "parent1", "broken.activity.json"), new Date(NOW - 2_000), new Date(NOW - 2_000));
// ts=1e999 после JSON.parse — валидное number (Infinity): без проверки на конечность ageSec становится NaN
fs.writeFileSync(path.join(ad, "artifacts", "parent1", "infinite.activity.json"), '{"v":1,"ts":1e999,"agentActive":true}');
fs.utimesSync(path.join(ad, "artifacts", "parent1", "infinite.activity.json"), new Date(NOW - 2_000), new Date(NOW - 2_000));
fs.writeFileSync(path.join(ad, "artifacts", "parent1", "2026-12-17_session.jsonl"), "{}\n");
// headless-ребёнок (subagents v4): растущий лог рядом со снапшотом — убирает его только этот уборщик
const oldLog = path.join(ad, "artifacts", "parent1", "dead-w1.launch.sh.log");
const freshLog = path.join(ad, "artifacts", "parent1", "live-w2.launch.sh.log");
for (const f of [oldLog, freshLog]) fs.writeFileSync(f, "x");
fs.utimesSync(oldLog, new Date(NOW - 30 * 3_600_000), new Date(NOW - 30 * 3_600_000));
fs.utimesSync(freshLog, new Date(NOW - 2_000), new Date(NOW - 2_000));
const rows = subagentRows(ad, NOW);
assert.deepEqual(
	rows.map((r) => [r.who, r.doing, r.stale]),
	[["repro-a1", "bash", false], ["scout-a3", "пауза", false], ["tester-a2", "ожидает модели", true]],
);
assert.ok(rows[0].ageSec === 1 && rows[2].ageSec === 41, "ageSec — целые секунды от переданного now");
assert.ok(!fs.existsSync(dead), "снапшот старше SNAPSHOT_TTL_MS удалён");
assert.ok(!fs.existsSync(oldLog), "мёртвый headless-лог старше TTL удалён");
assert.ok(fs.existsSync(freshLog), "свежий лог (живой ребёнок) жив");
assert.ok(!rows.some((r) => r.who === "dead-w1.launch.sh"), "лог не стал строкой обзора");
assert.ok(fs.existsSync(path.join(ad, "artifacts", "parent1", "2026-12-17_session.jsonl")), "уборка не трогает .jsonl");
assert.deepEqual(subagentRows(path.join(ad, "нет-такого"), NOW), [], "нет каталога — пустой список, не исключение");

// чем занят rpc-актёр (хвост session jsonl) и нотка о работе после терминального этапа
const sd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-sess-"));
fs.writeFileSync(path.join(sd, "2026-12-17_s.jsonl"), [
	JSON.stringify({ message: { content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } }),
	JSON.stringify({ message: { content: [{ type: "toolCall", name: "bash", arguments: { command: "npm test" } }] } }),
	"хвост без переноса",
].join("\n"));
const last = lastToolFromSession(sd, NOW)!;
assert.equal(last.doing, "bash", "rpc-актёр: последняя tool-строка jsonl");
assert.equal(lastToolFromSession(path.join(sd, "нету"), NOW), null, "нет логов — null");

// возраст — из timestamp ЗАПИСИ последнего toolCall, mtime файла только fallback.
// Живой прогон давал ложь: toolCall 10 мин назад, финальный ответ тронул файл
// секунду назад → «активен (0 с назад)» при полном бездельи.
const sd2 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-sess-ts-"));
const f2 = path.join(sd2, "2026-12-17_s.jsonl");
fs.writeFileSync(f2, [
	JSON.stringify({ type: "assistant", id: "1", parentId: null, timestamp: new Date(NOW - 600_000).toISOString(), message: { content: [{ type: "toolCall", name: "write", arguments: { path: "x" } }] } }),
	JSON.stringify({ type: "assistant", id: "2", parentId: "1", timestamp: new Date(NOW - 1_000).toISOString(), message: { content: [{ type: "text", text: "готово" }] } }),
].join("\n"));
fs.utimesSync(f2, new Date(), new Date()); // файл тронут «сейчас» — mtime не в счёт
const last2 = lastToolFromSession(sd2, NOW);
assert.deepEqual(last2, { doing: "write", ageSec: 600 }, "возраст из метки записи, а не из свежего mtime файла");
assert.equal(staleDoneNote("done", [{ who: "w1", doing: last2!.doing, ageSec: last2!.ageSec, stale: false, kind: "subagent" }]), null, "rpc-актёр молчит 10 мин — ложной нотки нет");

const fresh: ActorRow = { who: "w1/repro", doing: "bash", ageSec: 7, stale: false, kind: "subagent" };
const quiet: ActorRow = { who: "w1/tester", doing: "пауза", ageSec: 300, stale: true, kind: "subagent" };
assert.match(staleDoneNote("done", [quiet, fresh]) ?? "", /^⚠ после завершения активен: w1\/repro · bash \(7 с назад\)$/);
assert.equal(staleDoneNote("done", [quiet]), null, "все молчат — нотки нет");
for (const st of ["worker", "queued"]) assert.equal(staleDoneNote(st, [fresh]), null, `${st}: этап живой, нотки нет`);
for (const st of ["done", "escalated", "aborted"]) assert.ok(staleDoneNote(st, [fresh]), `${st}: терминальный этап`);
// « и ещё N» — только при N ≥ 2 лишних активных строк (первая — сама нотка)
const fresh2: ActorRow = { who: "w1/tester", doing: "думает", ageSec: 2, stale: false, kind: "subagent" };
assert.match(staleDoneNote("done", [fresh, fresh2]) ?? "", /^⚠ после завершения активен: w1\/repro · bash \(7 с назад\)$/, "одна лишняя активная — без «и ещё»");
assert.match(staleDoneNote("done", [fresh, fresh2, { ...fresh, who: "w1/zz" }]) ?? "", /\) и ещё 2$/, "три активных — свёртка в « и ещё 2»");

// noteEligible: актёр распознаётся по kind/transport строки, а не по имени из реестра —
// имя актёра «w1/repro» не спутается с подагентом «w1/repro», выгрузка актёра не пустит
// его tmux-строку в нотку
const actorTmux: ActorRow = { who: "w1", doing: "жив", ageSec: 0, stale: false, kind: "actor", transport: "tmux" };
const actorRpc: ActorRow = { who: "w1", doing: "bash", ageSec: 3, stale: false, kind: "actor", transport: "rpc" };
const actorRpcQuiet: ActorRow = { ...actorRpc, doing: "нет данных" };
assert.ok(noteEligible(fresh), "подагент — в нотке");
assert.ok(noteEligible(actorRpc), "rpc-актёр с логом — в нотке");
assert.ok(!noteEligible(actorTmux), "tmux-актёр — вне нотки (хвост экрана без возраста)");
assert.ok(!noteEligible(actorRpcQuiet), "rpc-актёр без лога — вне нотки");
}

// scheduler: tickQueue на фейковом транспорте (без tmux/rpc) — запуск из очереди
// до pass и эскалация при мёртвом агенте. Шов AgentPool — цель выноса scheduler.ts.
{
	const { tickQueue, resolveAgents } = await import("../scheduler.ts");
	const { saveRegistry } = await import("../registry.ts");
	const scwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-sched-"));
	const mkTask = (id: string, agents: Record<string, string>) => {
		const dir = path.join(scwd, ".pi", "pipeline", id);
		fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
		const t: TaskState = { id, dir, base_head: null, cwd: scwd, round: 1, stage: "queued", max_rounds: 3, history: [], agents: agents as TaskState["agents"], started_at: "", stage_started_at: new Date().toISOString() };
		fs.writeFileSync(path.join(dir, "spec.md"), "# S\n## Критерии приёмки\n- x\n");
		fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(t));
		return t;
	};
	// фейк-агент: на бриф пишет артефакт + done, вердикт всегда pass
	const mkPool = (dead: string[] = [], idRe = /T-s\d/): import("../scheduler.ts").AgentPool => ({
		ensure: () => {},
		alive: (a) => !dead.includes(a.name),
		sendTo: (a, line) => {
			const rd = path.join(scwd, ".pi", "pipeline", line.match(idRe)![0], line.match(/round-\d+/)![0]);
			fs.mkdirSync(rd, { recursive: true });
			if (a.role === "worker") {
				fs.writeFileSync(path.join(rd, "worker-report.md"), "# r\n## Статус: done\n");
				fs.writeFileSync(path.join(rd, "done-worker"), "");
			} else if (a.role === "planner") {
				fs.writeFileSync(path.join(rd, "planner-decision.md"), "# r\n## Требования: нет\n");
				fs.writeFileSync(path.join(rd, "done-planner"), "");
			} else {
				fs.writeFileSync(path.join(rd, "judge-verdict.json"), JSON.stringify({ verdict: "pass", issues: [] }));
				fs.writeFileSync(path.join(rd, "done-judge"), "");
			}
		},
		spawnSliceWorker: async () => { throw new Error("не для этого теста"); },
		killAgent: () => {},
	});
	const reg3 = (w: string) => ({ agents: [
		{ name: w, role: "worker" as const, surface: { kind: "tmux" as const, target: "%1" } , registeredAt: null },
		{ name: "sp", role: "planner" as const, surface: { kind: "tmux" as const, target: "%2" } , registeredAt: null },
		{ name: "sj", role: "judge" as const, surface: { kind: "tmux" as const, target: "%3" } , registeredAt: null },
	] });
	saveRegistry(scwd, reg3("sw"));
	// один агент на несколько ролей — отказ (planner ∥ judge смешали бы промпты в одной панели)
	{
		const fakePool: import("../scheduler.ts").AgentPool = { ensure: () => {}, alive: () => true, sendTo: () => {}, spawnSliceWorker: async () => { throw new Error("—"); }, killAgent: () => {} };
		const dup = await resolveAgents(fakePool, scwd, { worker: "sw", planner: "sw", judge: "sj" });
		assert.ok(dup.problems.some((p) => /несколько ролей/.test(p)), "resolveAgents: один агент на две роли — отказ");
		assert.equal((await resolveAgents(fakePool, scwd, { worker: "sw", planner: "sp", judge: "sj" })).problems.length, 0, "resolveAgents: разные агенты — ок");
	}
	mkTask("T-s1", { worker: "sw", planner: "sp", judge: "sj" });
	const escalated: string[] = [];
	const schedDeps = (pool: import("../scheduler.ts").AgentPool, launched: Set<string>) =>
		({ cwd: scwd, pool, launched, notify: () => {}, escalate: (t: TaskState, r: string) => { escalated.push(`${t.id}:${r}`); (t as any).stage = "escalated"; (t as any).notes = r; fs.writeFileSync(path.join(t.dir, "state.json"), JSON.stringify(t)); } });
	const liveLaunched = new Set<string>();
	await tickQueue(schedDeps(mkPool(), liveLaunched));
	// ждём завершения фонового runTask (фейки пишут артефакты синхронно — секунды)
	let stage = "";
	for (let k = 0; k < 100; k++) {
		stage = readState(scwd, "T-s1")?.stage ?? "";
		if (stage === "done" || stage === "escalated") break;
		await new Promise((r) => setTimeout(r, 100));
	}
	assert.equal(stage, "done", "scheduler: очередь запустила живую задачу, цикл дошёл до pass");
	assert.ok(!liveLaunched.has(path.join(scwd, ".pi", "pipeline", "T-s1")), "scheduler: dir свёрнувшегося раннера убран из launched");
	// launched чистится по исчезновению задачи с диска (каталог снят); терминальный
	// stage здесь не проверяется — его dir снимает сам свернувшийся раннер (finally)
	fs.rmSync(path.join(scwd, ".pi", "pipeline", "T-s1"), { recursive: true, force: true });
	const doneLaunched = new Set([path.join(scwd, ".pi", "pipeline", "T-s1")]);
	await tickQueue(schedDeps(mkPool(), doneLaunched));
	assert.ok(!doneLaunched.has(path.join(scwd, ".pi", "pipeline", "T-s1")), "scheduler: dir снятой с диска задачи убран из launched");
	// judge мёртв → эскалация без запуска
	mkTask("T-s2", { worker: "sw", planner: "sp", judge: "sj" });
	await tickQueue(schedDeps(mkPool(["sj"]), new Set()));
	assert.ok(escalated.some((e) => e.startsWith("T-s2:очередь:")), "scheduler: мёртвый агент → эскалация");
	assert.equal(readState(scwd, "T-s2")?.stage, "escalated", "scheduler: снята с очереди эскалацией");
	// уже запущенная (launched) не переэскалируется и не стартует второй раз
	// ключ — dir, не id: id = метка времени до секунды, между проектами не уникальны,
	// переезд инстанса не должен держать чужую зависшую задачу с тем же id «запущенной»
	mkTask("T-s3", { worker: "sw", planner: "sp", judge: "sj" });
	await tickQueue(schedDeps(mkPool(["sj"]), new Set([path.join(scwd, ".pi", "pipeline", "T-s3")])));
	assert.equal(readState(scwd, "T-s3")?.stage, "queued", "scheduler: launched-задача не тронута");
	{
		const otherDir = path.join(os.tmpdir(), "другой-проект", ".pi", "pipeline", "T-s3");
		await tickQueue(schedDeps(mkPool(["sj"]), new Set([otherDir])));
		assert.equal(readState(scwd, "T-s3")?.stage, "escalated", "scheduler: launched-ключ чужого проекта с тем же id не прикрывает зависшую задачу");
	}
	// конфликт-чек: агенты заняты другой активной задачей → остаётся в очереди
	const busyDir = path.join(scwd, ".pi", "pipeline", "T-busy");
	fs.mkdirSync(path.join(busyDir, "round-1"), { recursive: true });
	const busyTask: TaskState = { ...JSON.parse(fs.readFileSync(path.join(scwd, ".pi", "pipeline", "T-s2", "state.json"), "utf8")), id: "T-busy", dir: busyDir, stage: "worker", notes: "" };
	fs.writeFileSync(path.join(busyDir, "state.json"), JSON.stringify(busyTask));
	mkTask("T-s4", { worker: "sw", planner: "sp", judge: "sj" });
	await tickQueue(schedDeps(mkPool(), new Set()));
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(readState(scwd, "T-s4")?.stage, "queued", "scheduler: занятые агенты — ждём освобождения");

	// P0 v0.6: две queued-задачи на одних агентах раньше блокировали друг друга
	// навсегда (queued считалась держателем) — очередь вставала молча
	{
		saveRegistry(scwd, { agents: [
			{ name: "xw", role: "worker" as const, surface: { kind: "tmux" as const, target: "%1" } , registeredAt: null },
			{ name: "xp", role: "planner" as const, surface: { kind: "tmux" as const, target: "%2" } , registeredAt: null },
			{ name: "xj", role: "judge" as const, surface: { kind: "tmux" as const, target: "%3" } , registeredAt: null },
		] });
		const mkQ = (id: string, at: string) => {
			const dir = path.join(scwd, ".pi", "pipeline", id);
			fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
			const t: TaskState = { id, dir, base_head: null, cwd: scwd, round: 1, stage: "queued", max_rounds: 3, history: [], agents: { worker: "xw", planner: "xp", judge: "xj" }, started_at: at, stage_started_at: at };
			fs.writeFileSync(path.join(dir, "spec.md"), "# S\n## Критерии приёмки\n- x\n");
			fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(t));
		};
		mkQ("T-q1", "2026-01-01T00:00:00.000Z");
		mkQ("T-q2", "2026-01-01T00:00:01.000Z");
		const lq = new Set<string>();
		const waitStage = async (id: string, not: string) => {
			for (let k = 0; k < 100; k++) {
				await tickQueue(schedDeps(mkPool([], /T-q\d/), lq));
				const s = readState(scwd, id)?.stage ?? "";
				if (s !== not) return s;
				await new Promise((r) => setTimeout(r, 50));
			}
			return readState(scwd, id)?.stage ?? "";
		};
		assert.notEqual(await waitStage("T-q1", "queued"), "queued", "scheduler: из двух queued на одних агентах стартует первая (FIFO)");
		for (let k = 0; k < 100 && readState(scwd, "T-q1")?.stage === "worker"; k++) {
			await tickQueue(schedDeps(mkPool([], /T-q\d/), lq));
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.notEqual(await waitStage("T-q2", "queued"), "queued", "scheduler: вторая queued стартует, когда агенты освободились");
		// обе должны дойти до терминального состояния — иначе фоновые runTask
		// останутся с таймерами и процесс тестов не завершится
		for (let k = 0; k < 200; k++) {
			const a = readState(scwd, "T-q1")?.stage ?? "";
			const b = readState(scwd, "T-q2")?.stage ?? "";
			if (a !== "worker" && a !== "planner" && a !== "judge" && b !== "worker" && b !== "planner" && b !== "judge") break;
			await new Promise((r) => setTimeout(r, 100));
		}
	}

	// шов AgentPool.activityNote: scheduler → runTask обязан донести хук до уведомления
	// (rpc-ветка noteRows в index.ts через этот путь неисполнима в тестах без tmux —
	// здесь его закрепляет фейковый пул). Агенты x*-волны уже свободны (T-q* терминальны).
	{
		mkTask("T-s5", { worker: "xw", planner: "xp", judge: "xj" });
		const s5notes: string[] = [];
		const s5pool: import("../scheduler.ts").AgentPool = { ...mkPool([], /T-s5/), activityNote: () => "⚠ после завершения активен: xw/r1 · bash (1 с назад)" };
		await tickQueue({ cwd: scwd, pool: s5pool, launched: new Set<string>(), notify: (m: string) => { s5notes.push(m); }, escalate: () => {} });
		for (let k = 0; k < 100 && readState(scwd, "T-s5")?.stage !== "done"; k++) await new Promise((r) => setTimeout(r, 100));
		assert.ok(s5notes.some((m) => m.includes("PASS") && m.includes("⚠ после завершения активен: xw/r1 · bash")),
			"scheduler: activityNote из pool доходит до PASS-уведомления runTask");
	}
	fs.rmSync(scwd, { recursive: true });
}

// ошибка rpc-агента валит этап сразу (waitForStage ждал бы done-файла вечно — гонка с таймаутом)
{
	// clearTimeout: выигравшая гонка не должна держать event loop своим таймером
	const withTimeout = <T,>(p: Promise<T>, ms: number) => {
		let t: ReturnType<typeof setTimeout> | undefined;
		return Promise.race([p, new Promise<{ reason: "timeout" }>((r) => (t = setTimeout(() => r({ reason: "timeout" }), ms)))]).finally(() => clearTimeout(t));
	};
	const ecwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-agenterr-"));
	const edir = path.join(ecwd, ".pi", "pipeline", "T-aerr");
	fs.mkdirSync(path.join(edir, "round-1"), { recursive: true });
	const etask: TaskState = { id: "T-aerr", dir: edir, base_head: null, cwd: ecwd, round: 1, stage: "worker", max_rounds: 3, history: [], agents: { worker: "w" }, started_at: "", stage_started_at: "" };
	const eactor: Agent = { name: "w", role: "worker", surface: { kind: "rpc" } , registeredAt: null };
	const edeps: LoopDeps = { agents: [eactor], sendTo: () => {}, alive: () => true, notify: () => {}, agentError: () => "provider: 429 rate limit" };
	assert.equal((await withTimeout(waitForStage(etask, path.join(edir, "round-1"), edeps, eactor), 5000))?.reason, "agent-error", "waitForStage: ошибка агента = провал этапа");
	// триггер — только отказ транспорта: response с success:false; пустой текст ошибки
	// тоже отказ (`||`, а не `??`), иначе `"error": ""` не уронил бы этап вообще
	assert.equal(responseError({ type: "response", success: false, error: "" }), "rpc error", "responseError: пустой текст ошибки видим");
	assert.equal(responseError({ type: "response", success: false, error: "provider: 429" }), "provider: 429", "responseError: текст ошибки");
	assert.equal(responseError({ type: "response", success: true }), null, "responseError: success — не ошибка");
	// stderr — диагностика (RpcAgent.lastStderr), этап не валит: обвязка пула (index.ts)
	// читает только lastError — штатный warning есть, агент жив: ждём done-файл дальше
	const transport = { lastError: null as string | null, lastStderr: null as string | null };
	const sdeps: LoopDeps = { ...edeps, agentError: () => transport.lastError };
	transport.lastStderr = "warning: штатный warning pi";
	assert.equal((await withTimeout(waitForStage(etask, path.join(edir, "round-1"), sdeps, eactor), 2500))?.reason, "timeout", "waitForStage: warning в stderr этап не валит");
	// done-файл важнее ошибки: агент ошибся, но финальный шаг сделал
	// (заодно добивает брошенную на stderr-гонке waitForStage — иначе она держала бы event loop)
	fs.writeFileSync(path.join(edir, "round-1", "done-worker"), "");
	assert.equal((await waitForStage(etask, path.join(edir, "round-1"), edeps, eactor)).reason, "ok", "waitForStage: done-файл важнее ошибки агента");
}

// runTask: вылет sendTo (мёртвый rpc / баг хука) — эскалация с хвостом экрана
// последнего актёра на брифе, а не безымянная «внутренняя ошибка цикла»
{
	const cw = fs.mkdtempSync(path.join(os.tmpdir(), "commander-catch-"));
	const dir = path.join(cw, ".pi", "pipeline", "T-catch");
	fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
	fs.writeFileSync(path.join(dir, "spec.md"), "# S\n## Критерии приёмки\n- x\n");
	const ct: TaskState = { id: "T-catch", dir, base_head: null, cwd: cw, round: 1, stage: "worker", max_rounds: 3, history: [], agents: { worker: "w" }, started_at: "", stage_started_at: new Date().toISOString() };
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(ct));
	const cactor: Agent = { name: "w", role: "worker", surface: { kind: "tmux", target: "%1" }, registeredAt: null };
	const cnotes: string[] = [];
	const cdeps: LoopDeps = {
		agents: [cactor],
		// бриф на диске уже написан, но отправка упала — ровно сценарий catch
		sendTo: () => { throw new Error("rpc agent dead"); },
		alive: () => true,
		notify: (t) => cnotes.push(t),
		paneTail: () => "pi: connection reset\nuser@host ~ %",
	};
	await runTask(ct, cdeps);
	assert.equal(readState(cw, "T-catch")?.stage, "escalated", "runTask catch: задача не повисла в активном stage");
	assert.ok(cnotes.some((n) => n.includes("внутренняя ошибка цикла: rpc agent dead")), "runTask catch: причина сохранена");
	assert.ok(cnotes.some((n) => n.includes("Экран w") && n.includes("connection reset")), "runTask catch: эскалация несёт хвост экрана текущего актёра");
	fs.rmSync(cw, { recursive: true, force: true });
}

// conductor: лок проекта с сердцем — право тикать ровно у одного инстанса
{
	const readLock = (root: string) => JSON.parse(fs.readFileSync(conductorLockFile(root), "utf8")) as { pid: number; at: string };
	const writeLock = (root: string, s: string) => {
		fs.mkdirSync(path.join(root, ".pi", "pipeline"), { recursive: true });
		fs.writeFileSync(conductorLockFile(root), s);
	};
	const T = 1_700_000_000_000;
	const TH = T + HEARTBEAT_MS + 1; // «сердце протухло»

	assert.equal(conductorLockFile("/p"), path.join("/p", ".pi", "pipeline", "conductor.lock"), "conductor: путь лока");

	// первый тик берёт проект, дальше — только обновление сердца без took
	const proj = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
	assert.equal(conductorOwner(proj), null, "conductor: нет лока — owner null");
	const g1 = conductorGate({ root: proj, pid: 111, now: () => T, pidAlive: () => true });
	assert.equal(g1.heldNow(), false, "conductor: до первого tryHold не держим");
	assert.deepEqual(g1.tryHold(), { held: true, took: true, from: "fresh" }, "conductor: первый тик берёт проект");
	assert.equal(readLock(proj).pid, 111);
	const atFirst = readLock(proj).at;
	const g1b = conductorGate({ root: proj, pid: 111, now: () => T + 5_000, pidAlive: () => true });
	assert.deepEqual(g1b.tryHold(), { held: true, took: false }, "conductor: держим — повторный тик без took");
	assert.equal(readLock(proj).pid, 111);
	assert.notEqual(readLock(proj).at, atFirst, "conductor: тик обновляет сердце");
	assert.equal(g1b.heldNow(), true, "conductor: heldNow после взятия — true");

	// чужой живой pid + свежее сердце — наблюдатель
	const g2 = conductorGate({ root: proj, pid: 222, now: () => T + 5_000, pidAlive: () => true });
	assert.deepEqual(g2.tryHold(), { held: false, took: false }, "conductor: чужой живой + свежее сердце — наблюдатель");
	assert.equal(g2.heldNow(), false, "conductor: heldNow отражает последний tryHold");

	// мёртвый pid владельца — захват в ближайшем тике
	const g3 = conductorGate({ root: proj, pid: 333, now: () => T + 5_000, pidAlive: (p) => p !== 111 });
	assert.deepEqual(g3.tryHold(), { held: true, took: true, from: "dead" }, "conductor: мёртвый pid — захват");
	assert.equal(readLock(proj).pid, 333);

	// владелец жив, но сердце протухло — захват по порогу; ровно на пороге — ещё жив
	const g4 = conductorGate({ root: proj, pid: 444, now: () => TH + 5_000, pidAlive: () => true });
	assert.deepEqual(g4.tryHold(), { held: true, took: true, from: "stale" }, "conductor: сердце протухло — захват");
	const projB = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
	const gA = conductorGate({ root: projB, pid: 111, now: () => T, pidAlive: () => true });
	gA.tryHold();
	const gEdge = conductorGate({ root: projB, pid: 222, now: () => T + HEARTBEAT_MS, pidAlive: () => true });
	assert.deepEqual(gEdge.tryHold(), { held: false, took: false }, "conductor: ровно на пороге сердца — ещё жив");

	// Одинокий conductor с протухшим своим локом: наследника нет, файл по-прежнему наш —
	// отказ писать превращается в вечное наблюдение (очередь стоит). Протухшее своё сердце
	// уходит в шаг 3: захват по stale (unlink + создание + сверка), файл — наш со свежим at.
	{
		const pFrozen = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		writeLock(pFrozen, JSON.stringify({ pid: 111, at: new Date(T).toISOString() }));
		const gFrozen = conductorGate({ root: pFrozen, pid: 111, now: () => TH, pidAlive: () => true });
		assert.deepEqual(gFrozen.tryHold(), { held: true, took: true, from: "stale" }, "conductor: протухшее собственное сердце — захват по stale, не вечное наблюдение");
		assert.equal(readLock(pFrozen).pid, 111, "conductor: после stale-захвата своего лока pid — наш");
		assert.equal(readLock(pFrozen).at, new Date(TH).toISOString(), "conductor: после stale-захвата сердце свежее и читается");
		assert.deepEqual(gFrozen.tryHold(), { held: true, took: false }, "conductor: второй тик после stale-захвата — обычное сердце");
		fs.rmSync(pFrozen, { recursive: true });
	}

	// скачок часов назад: своё `at` в будущем (now - own < 0) — сердце живое, обновляем как обычно
	{
		const pBack = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		writeLock(pBack, JSON.stringify({ pid: 111, at: new Date(T + 60_000).toISOString() }));
		const gBack = conductorGate({ root: pBack, pid: 111, now: () => T, pidAlive: () => true });
		assert.deepEqual(gBack.tryHold(), { held: true, took: false }, "conductor: часы назад — сердце в будущем живое");
		assert.equal(readLock(pBack).at, new Date(T).toISOString(), "conductor: часы назад — сердце обновлено");
		fs.rmSync(pBack, { recursive: true });
	}

	// побитый лок и лок без pid: владелец не доказан — наблюдатель НЕ вечный, tryHold берёт проект
	for (const broken of ["{ nope", JSON.stringify({ at: new Date(T).toISOString() }), ""]) {
		const pBrk = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		writeLock(pBrk, broken);
		assert.equal(conductorOwner(pBrk), null, "conductor: побитый лок — owner null");
		const gBrk = conductorGate({ root: pBrk, pid: 666, now: () => T, pidAlive: () => true });
		assert.deepEqual(gBrk.tryHold(), { held: true, took: true, from: "dead" }, "conductor: побитый лок — берём проект");
		assert.equal(readLock(pBrk).pid, 666);
		fs.rmSync(pBrk, { recursive: true });
	}
	// нечисловой `at` при живом pid — сердце не читается = протухло, а не «жив»
	{
		const pBadAt = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		writeLock(pBadAt, JSON.stringify({ pid: 111, at: "не дата" }));
		const gBadAt = conductorGate({ root: pBadAt, pid: 666, now: () => T, pidAlive: () => true });
		assert.deepEqual(gBadAt.tryHold(), { held: true, took: true, from: "stale" }, "conductor: нечитаемое сердце — захват, не вечное наблюдение");
		fs.rmSync(pBadAt, { recursive: true });
	}

	// каталога .pi/pipeline ещё нет (первый запуск) — tryHold не бросает и берёт проект
	const projC = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
	const gC = conductorGate({ root: projC, pid: 888, now: () => T, pidAlive: () => true });
	assert.deepEqual(gC.tryHold(), { held: true, took: true, from: "fresh" }, "conductor: нет каталога — берём без броска");
	assert.ok(fs.existsSync(conductorLockFile(projC)), "conductor: лок создан в несуществующем каталоге");

	// атомарная запись: после tryHold в каталоге локи не остаётся tmp-файлов,
	// а читатель сразу видит полный объект (никогда не пустой файл посреди truncate)
	{
		const pAt = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		const gAt = conductorGate({ root: pAt, pid: 555, now: () => T, pidAlive: () => true });
		gAt.tryHold();
		assert.deepEqual(conductorOwner(pAt), { pid: 555, at: new Date(T).toISOString() }, "conductor: сразу после создания лок — полный объект");
		gAt.tryHold(); // обновление сердца — тот же атомарный путь
		const after = conductorOwner(pAt);
		assert.equal(typeof after?.pid, "number", "conductor: после обновления сердца pid — число");
		assert.equal(Number.isNaN(Date.parse(after?.at ?? "x")), false, "conductor: сердце после обновления парсится");
		for (const f of fs.readdirSync(path.join(pAt, ".pi", "pipeline"))) {
			assert.ok(!f.includes(".tmp"), `conductor: после tryHold в каталоге локи не остаётся tmp (${f})`);
		}
		fs.rmSync(pAt, { recursive: true });
	}

	// tmp по домовой конвенции `${file}.${pid}.tmp` и снимается перед записью: tmp, оставленный
	// умершим между link и finally процессом, — hardlink живого лока, и запись по такому
	// имени затрёт общий inode с действующим локом — ровно та гонка, что чинил атомарный путь.
	{
		const pOrph = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		const gOrph = conductorGate({ root: pOrph, pid: 555, now: () => T, pidAlive: () => true });
		gOrph.tryHold();
		const lock = conductorLockFile(pOrph);
		fs.linkSync(lock, `${lock}.555.tmp`); // сирота от прошлой попытки этим же pid
		assert.deepEqual(gOrph.tryHold(), { held: true, took: false }, "conductor: сердце обновляется и под осиротевшим tmp-линком");
		assert.deepEqual(conductorOwner(pOrph), { pid: 555, at: new Date(T).toISOString() }, "conductor: лок после тика — полный объект с целым at");
		for (const f of fs.readdirSync(path.join(pOrph, ".pi", "pipeline"))) {
			assert.ok(!f.endsWith(".tmp"), `conductor: tmp-сирота снят — в каталоге локи не осталось ${f}`);
		}
		fs.rmSync(pOrph, { recursive: true });
	}

	// сирота ДРУГОГО pid (краш писателя, процесс мёртв) снимается при взятии проекта;
	// tmp живого писателя (ещё пишет) — не трогать: снятие разорвёт его link-создание
	{
		const pTmp = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		fs.mkdirSync(path.join(pTmp, ".pi", "pipeline"), { recursive: true });
		const lockT = conductorLockFile(pTmp);
		fs.writeFileSync(`${lockT}.4242.tmp`, "{}"); // мёртвый pid
		fs.writeFileSync(`${lockT}.4343.tmp`, "{}"); // живой pid
		const gTmp = conductorGate({ root: pTmp, pid: 555, now: () => T, pidAlive: (p) => p === 4343 });
		assert.deepEqual(gTmp.tryHold(), { held: true, took: true, from: "fresh" }, "conductor: tmp-сироты не мешают взять проект");
		assert.ok(!fs.existsSync(`${lockT}.4242.tmp`), "conductor: tmp мёртвого pid вычищен при взятии");
		assert.ok(fs.existsSync(`${lockT}.4343.tmp`), "conductor: tmp живого писателя не тронут");
		fs.rmSync(pTmp, { recursive: true });
	}

	// переезд инстанса между проектами (gateTracker): при смене корня гейт строится
	// заново — лок нового берётся, heartbeat прежнего бросается (освобождения нет по
	// спеку, сердце протухнет само). Мутация «гейт не перестраивается» ловится тем,
	// что tryHold писал бы в лок прежнего проекта, а нового файла не было бы
	{
		const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "commander-gateA-"));
		const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "commander-gateB-"));
		fs.mkdirSync(path.join(rootA, ".pi", "pipeline"), { recursive: true });
		const tracker = gateTracker();
		assert.equal(tracker(rootB), null, "gateTracker: нет .pi/pipeline — гейта нет (мусорный лок не создаётся)");
		assert.equal(fs.existsSync(conductorLockFile(rootB)), false, "gateTracker: отказ — и лока нет");
		const gA = tracker(rootA);
		assert.ok(gA?.tryHold().held, "gateTracker: корень A взят");
		const atA = conductorOwner(rootA)!.at;
		assert.equal(tracker(rootA), gA, "gateTracker: тот же корень — тот же гейт (не пересоздаём на каждый тик)");
		fs.mkdirSync(path.join(rootB, ".pi", "pipeline"), { recursive: true });
		const gB = tracker(rootB);
		assert.ok(gB && gB !== gA, "gateTracker: смена корня — новый гейт");
		assert.ok(gB.tryHold().took, "gateTracker: переезд — лок B взят заново");
		assert.equal(conductorOwner(rootA)?.at, atA, "gateTracker: сердце A после переезда не обновляется (прежнее брошено)");
		for (const r of [rootA, rootB]) fs.rmSync(r, { recursive: true });
	}

	// гонка двух воришек: проигравший сверяется после записи и становится наблюдателем.
	// now() впрыскивает чужой лок в окно между нашим unlink и эксклюзивным созданием.
	const projD = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
	const gD = conductorGate({ root: projD, pid: 999, now: () => T, pidAlive: () => true });
	gD.tryHold();
	let nowCalls = 0;
	const gThief = conductorGate({
		root: projD, pid: 800, pidAlive: () => true,
		// 2-й вызов now() — внутри takeover, между нашим unlink и созданием: в окно успевает вписаться чужой лок
		now: () => { if (++nowCalls === 2) fs.writeFileSync(conductorLockFile(projD), JSON.stringify({ pid: 777, at: new Date(TH).toISOString() })); return TH; },
	});
	assert.deepEqual(gThief.tryHold(), { held: false, took: false }, "conductor: проиграли гонку — наблюдатель");
	assert.equal(readLock(projD).pid, 777, "conductor: проигравший не затёр победителя");
	assert.equal(gThief.heldNow(), false);
	assert.deepEqual(gThief.tryHold(), { held: false, took: false }, "conductor: следующий тик видит живого владельца");

	// Сверка после записи через шов read: создание удалось, но перечитывание показало
	// чужого живого победителя — становимся наблюдателем и не трогает его файл.
	// Подстановка на read — легальный момент гонки между нашей записью и сверкой
	// (now/pidAlive вызываются до записи, через них это окно не поймать).
	{
		const pRead = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		let readCalls = 0;
		const gRead = conductorGate({
			root: pRead, pid: 800, now: () => T, pidAlive: (p) => p === 777,
			read: () => {
				++readCalls;
				if (readCalls === 1) return { pid: 121, at: new Date(T).toISOString() }; // мёртвый владелец
				// перечитывание после создания: в этот момент в лок вписался внешний победитель
				if (readCalls === 2) fs.writeFileSync(conductorLockFile(pRead), JSON.stringify({ pid: 777, at: new Date(T).toISOString() }));
				return { pid: 777, at: new Date(T).toISOString() }; // чужой живой pid
			},
		});
		assert.deepEqual(gRead.tryHold(), { held: false, took: false }, "conductor: сверка после записи увидела чужой живой pid — наблюдатель");
		assert.equal(gRead.heldNow(), false, "conductor: сверка после записи — не удержались");
		assert.equal(readLock(pRead).pid, 777, "conductor: проигравший по сверке не затёр победителя");
		assert.deepEqual(gRead.tryHold(), { held: false, took: false }, "conductor: следующий тик после сверки видит живого владельца");
		assert.equal(readLock(pRead).pid, 777, "conductor: наблюдатель больше не пишет в лок");
		fs.rmSync(pRead, { recursive: true });
	}

	// tickAsConductor: наблюдатель не дёргает fn; took вызывает onTook до fn
	const projE = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
	const gObs = conductorGate({ root: projE, pid: 111, now: () => T, pidAlive: () => true });
	gObs.tryHold();
	// watchdog тикает только у держателя: свежий гейт (ни одного tryHold) не даёт права
	assert.equal(conductorGate({ root: projE, pid: 999, now: () => T, pidAlive: () => true }).heldNow(), false, "heldNow до первого tryHold");
	const gWatch = conductorGate({ root: projE, pid: 222, now: () => T, pidAlive: () => true });
	let fnCalls = 0;
	assert.equal(await tickAsConductor(gWatch, () => { fnCalls++; }), false, "conductor: наблюдатель — fn не вызвана");
	assert.equal(fnCalls, 0);
	const tookSeen: string[] = [];
	const gNew = conductorGate({ root: projE, pid: 333, now: () => T + HEARTBEAT_MS + 1, pidAlive: () => true });
	assert.equal(await tickAsConductor(gNew, () => { fnCalls++; }, (f) => { tookSeen.push(f); }), true, "conductor: захват — fn вызвана");
	assert.deepEqual(tookSeen, ["stale"], "conductor: onTook получает источник захвата");
	assert.equal(await tickAsConductor(gNew, () => { fnCalls++; }, (f) => { tookSeen.push(f); }), true);
	assert.deepEqual(tookSeen, ["stale"], "conductor: на удержании onTook не повторяется");
	assert.equal(fnCalls, 2);
	const gDead = conductorGate({ root: projE, pid: 444, now: () => T + HEARTBEAT_MS + 1, pidAlive: () => false });
	assert.equal(await tickAsConductor(gDead, () => {}, (f) => { tookSeen.push(f); }), true);
	assert.deepEqual(tookSeen, ["stale", "dead"], "conductor: onTook(\"dead\") при захвате мёртвого");

	// исключение из onTook глотаем здесь, а не на сайте вызова: тик очереди обязан
	// состояться и после провала стартовой эскалации (иначе уведомление калечит очередь)
	{
		const projT = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
		const gBoom = conductorGate({ root: projT, pid: 321, now: () => T, pidAlive: () => true });
		let fnBoom = 0;
		assert.equal(await tickAsConductor(gBoom, () => { fnBoom++; }, () => { throw new Error("эскалация упала"); }), true, "conductor: onTook бросил — тик всё равно состоялся");
		assert.equal(fnBoom, 1, "conductor: fn вызвана, когда onTook бросает");
		assert.equal(await tickAsConductor(gBoom, () => { fnBoom++; }), true, "conductor: следующий тик жив");
		assert.equal(fnBoom, 2);
		fs.rmSync(projT, { recursive: true });
	}

	// owner() — только чтение, без побочных эффектов; agentSession — флаг поднятого процесса
	// (в projE к этому моменту держатель — gDead после захвата мёртвого)
	assert.deepEqual(gObs.owner(), { pid: 444, at: readLock(projE).at }, "conductor: owner() читает лок");
	assert.deepEqual(conductorOwner(projE), gObs.owner());
	const projF = fs.mkdtempSync(path.join(os.tmpdir(), "commander-cond-"));
	writeLock(projF, "{ nope");
	assert.equal(conductorOwner(projF), null, "conductor: conductorOwner на битый лок — null");
	assert.deepEqual(gObs.owner(), conductorOwner(projE), "conductor: gate.owner — она же conductorOwner");
	const savedRole = process.env.PI_CMDER_ROLE;
	try {
		process.env.PI_CMDER_ROLE = "agent";
		assert.equal(agentSession(), true, "conductor: PI_CMDER_ROLE=agent — поднятый процесс");
		delete process.env.PI_CMDER_ROLE;
		assert.equal(agentSession(), false, "conductor: без флага — обычная сессия");
	} finally {
		// вернуть env процесса: упавший assert не должен ронять flag на весь selfcheck
		if (savedRole === undefined) delete process.env.PI_CMDER_ROLE;
		else process.env.PI_CMDER_ROLE = savedRole;
	}

	fs.rmSync(proj, { recursive: true });
	fs.rmSync(projB, { recursive: true });
	fs.rmSync(projC, { recursive: true });
	fs.rmSync(projD, { recursive: true });
	fs.rmSync(projE, { recursive: true });
	fs.rmSync(projF, { recursive: true });
	console.log("conductor: OK");
}

// orphans: критерий сироты — чистая функция, снимок панелей передаётся, tmux не дёргается
{
	const now = Date.now();
	const old = new Date(now - PANEL_GRACE_MS - 1000).toISOString();
	const oldSec = Math.floor(Date.parse(old) / 1000);
	// возраст записи в момент свипа — тот же расчёт, что в orphanRows: now − registeredAt
	const oldAgeMs = now - Date.parse(old);
	const shell: PaneInfo = { dead: false, cmd: "zsh", createdSec: oldSec - 10, watched: false };
	const orphan = { name: "w", pane: "%1", ageMs: oldAgeMs };
	const agentRow = (name: string, pane: string, registeredAt: string | null, kind = "tmux") => ({ name, surface: { kind, target: pane }, registeredAt });
	const panes = (id: string, p: PaneInfo) => new Map<string, PaneInfo>([[id, p]]);
	assert.deepEqual(orphanRows(now, panes("%1", shell), [agentRow("w", "%1", old)], "%self", () => true), [orphan] as OrphanRow[], "orphans: оболочка + запись старше grace");
	assert.deepEqual(orphanRows(now, panes("%1", { dead: false, cmd: "pi", createdSec: oldSec - 10, watched: false }), [agentRow("w", "%1", old)], "%self", () => true), [], "orphans: живой pi");
	assert.deepEqual(orphanRows(now, panes("%1", { dead: true, cmd: "zsh", createdSec: oldSec - 10, watched: false }), [agentRow("w", "%1", old)], "%self", () => true), [orphan] as OrphanRow[], "orphans: pane_dead=1 — тоже сирота");
	assert.deepEqual(orphanRows(now, panes("%1", shell), [agentRow("w", "%1", new Date(now - PANEL_GRACE_MS + 60_000).toISOString())], "%self", () => true), [], "orphans: моложе grace");
	assert.deepEqual(orphanRows(now, panes("%1", shell), [agentRow("w", "%1", old)], "%1", () => true), [], "orphans: своя панель");
	assert.deepEqual(orphanRows(now, panes("%1", shell), [agentRow("w", "%1", null)], "%self", () => true), [], "orphans: registeredAt=null");
	assert.deepEqual(orphanRows(now, new Map<string, PaneInfo>(), [agentRow("w", "%1", old)], "%self", () => true), [], "orphans: панели нет в снимке");
	// панель МОЛОЖЕ записи: после рестарта tmux-сервера %N переиспользован чужой панелью
	assert.deepEqual(orphanRows(now, panes("%1", { dead: false, cmd: "zsh", createdSec: oldSec + 60, watched: false }), [agentRow("w", "%1", old)], "%self", () => true), [], "orphans: панель свежее метки");
	// допуск округления tmux до секунды: createdSec == regSec + 2 — всё ещё наша
	assert.deepEqual(orphanRows(now, panes("%1", { dead: false, cmd: "zsh", createdSec: oldSec + 2, watched: false }), [agentRow("w", "%1", old)], "%self", () => true), [orphan] as OrphanRow[], "orphans: допуск 2 с");
	assert.deepEqual(orphanRows(now, panes("%1", shell), [agentRow("r", "%1", old, "rpc")], "%self", () => true), [], "orphans: rpc не трогаем");
	// чужая панель (kind=tmux, зарегистрирована человеком): каталога сессий нет — не закрываем никогда
	assert.deepEqual(orphanRows(now, panes("%1", shell), [agentRow("w", "%1", old)], "%self", () => false), [], "orphans: чужую панель не закрываем");
	assert.deepEqual(orphanRows(now, panes("%1", shell), [agentRow("w", "%1", old)], "%self", () => true), [orphan] as OrphanRow[], "orphans: панель conductor’а — кандидат");
	// возраст доехал до уведомления: свип печатает «pi вышел N мин назад» именно по этому полю
	{
		const [row] = orphanRows(now, panes("%1", shell), [agentRow("w", "%1", old)], "%self", () => true);
		assert(typeof row!.ageMs === "number" && row!.ageMs > PANEL_GRACE_MS, "возраст доехал до уведомления");
	}
	// панель под взглядом (прикреплённый клиент + активное окно + активная панель) — живое человеком место, не закрываем
	assert.deepEqual(orphanRows(now, panes("%1", { ...shell, watched: true }), [agentRow("w", "%1", old)], "%self", () => true), [], "orphans: панель под взглядом не закрываем");
}

// parsePanes: разбор снимка панелей (формат живёт в tmux — тестируем строку, не сервер)
{
	// tmux ≤ 3.6: pane_created есть, он и есть возраст
	const old = parsePanes("%1|0|zsh|100|0|1|1|50\n");
	assert(old.get("%1")?.createdSec === 100, "parsePanes: pane_created старшего tmux — возраст");
	assert(old.get("%1")?.watched === false, "parsePanes: клиент не прикреплён — не watched");
	// tmux 3.7: pane_created убрали (пусто у всех), возраст берём из session_created
	const three7 = parsePanes("%1|0|zsh||1|1|1|1790000000\n%2|1|node||1|0|0|1790000001\n");
	assert(three7.size === 2, "parsePanes: tmux 3.7 — панели в снимке, а не пустая карта");
	assert(three7.get("%1")?.createdSec === 1790000000, "parsePanes: якорь session_created, когда pane_created пуст");
	assert(three7.get("%1")?.watched === true, "parsePanes: прикреплён + активное окно + активная панель");
	assert(three7.get("%2")?.dead === true && three7.get("%2")?.watched === false, "parsePanes: pane_dead и неактивная панель");
	// возраста нет вообще ни в одном поле — панель не верифицируема, в снимок не попадает
	assert(parsePanes("%1|0|zsh||1|1|1\n%2|0|zsh|abc|1|1|1|0\n%3|0|zsh||1|1|1|0\n").size === 0, "parsePanes: без верифицируемого возраста панель отсеивается");
	assert(parsePanes("can't find session\n").size === 0 && parsePanes("").size === 0, "parsePanes: мусор и пусто — пустая карта");
	assert(PANE_SNAPSHOT_FMT.includes("#{session_created}") && PANE_SNAPSHOT_FMT.includes("#{pane_created}"), "формат снимка запрашивает оба возрасных поля");
}

// orphans: квота закрытий за тик (capture-pane + kill-pane — синхронные, пачка вешает UI)
{
	const now = Date.now();
	const old = new Date(now - PANEL_GRACE_MS - 1000).toISOString();
	const oldSec = Math.floor(Date.parse(old) / 1000);
	const agentRow = (name: string, pane: string) => ({ name, surface: { kind: "tmux", target: pane }, registeredAt: old });
	const panes = new Map<string, PaneInfo>();
	const agents = [];
	for (let i = 1; i <= 7; i++) {
		panes.set(`%${i}`, { dead: false, cmd: "zsh", createdSec: oldSec - 10, watched: false });
		agents.push(agentRow(`w${i}`, `%${i}`));
	}
	const rows = orphanRows(now, panes, agents, "%self", () => true);
	assert(rows.length === PANEL_SWEEP_MAX_CLOSES, `orphans: квота — из 7 сирот отдано ${rows.length}, ожидалось ${PANEL_SWEEP_MAX_CLOSES}`);
	assert(rows.length < agents.length, "orphans: остаток не поехал в этот тик");
}

// sweepOrphanRows: проводка свипа (в тике без живого tmux не проверить — проверяем тело отдельно)
{
	const notes: string[] = [], kills: string[] = [], order: string[] = [];
	sweepOrphanRows([{ name: "w", pane: "%1", ageMs: 700_000 }], {
		tail: (p) => { order.push(`tail:${p}`); return "первая | вторая"; },
		notify: (t) => notes.push(t),
		kill: (p) => { order.push(`kill:${p}`); kills.push(p); },
	});
	assert.deepEqual(kills, ["%1"], "sweep: панель убита");
	assert.deepEqual(order, ["tail:%1", "kill:%1"], "sweep: экран снят ДО killPane — после убийства экрана не будет");
	assert(notes[0] === "[commander] закрыл панель %1 (w): pi вышел 12 мин назад · первая | вторая", `sweep: текст уведомления — ${notes[0]}`);
	// меньше минуты — всё равно «1 мин назад», а не «0 мин назад»
	const notes2: string[] = [];
	sweepOrphanRows([{ name: "w", pane: "%2", ageMs: 1000 }], { tail: () => "", notify: (t) => notes2.push(t), kill: () => {} });
	assert(notes2[0]!.includes("pi вышел 1 мин назад"), "sweep: округление возраста вверх до минуты");
	// панели уже нет (kill бросает) — свип не тонет и добирает остальные строки
	const kills3: string[] = [];
	sweepOrphanRows([{ name: "a", pane: "%3", ageMs: 700_000 }, { name: "b", pane: "%4", ageMs: 700_000 }], {
		tail: () => "", notify: () => {},
		kill: (p) => { if (p === "%3") throw new Error("no such pane"); kills3.push(p); },
	});
	assert.deepEqual(kills3, ["%4"], "sweep: ошибка killPane на одной панели не останавливает свип");
}

// имена и разбор spawn-заявок (шаг B, спека §1–2): чистые функции; файловый транспорт — в tools.ts
{
assert.equal(spawnName("T-1", "backend"), "backend~T-1", "spawn: реестровое имя подагента");
assert.ok(agentNameOk(spawnName("T-1", "backend")), "spawn: имя легально для реестра («~» вместо слэша)");
assert.equal(spawnBranch("T-1", "backend"), "agent/T-1/backend", "spawn: конвенция ветки");
assert.deepEqual(parseSpawnReq({ v: 1, role: "backend", prompt: "допиши тесты", pane: "%3" }), { role: "backend", prompt: "допиши тесты", pane: "%3" }, "spawn: здоровая заявка");
assert.deepEqual(parseSpawnReq({ v: 1, role: "b", prompt: "x" }), { role: "b", prompt: "x" }, "spawn: без pane и parent — опциональны");
assert.deepEqual(parseSpawnReq({ v: 1, role: "b", prompt: "x", parent: "w1" }), { role: "b", prompt: "x", parent: "w1" }, "spawn: parent (заявитель)");
assert.deepEqual(parseSpawnReq({ v: 1, role: "b", prompt: "x", transport: "headless" }), { role: "b", prompt: "x", transport: "headless" }, "spawn: headless transport is preserved");
assert.equal(parseSpawnReq({ v: 1, role: "b", prompt: "x", transport: "rpc" }), null, "spawn: invalid transport is rejected");
assert.deepEqual(parseSpawnReq({ v: 1, role: "b", prompt: "x", pane: 7 }), { role: "b", prompt: "x" }, "spawn: нестроковый pane — поля нет");
for (const bad of [{ v: 2, role: "b", prompt: "x" }, { role: "b", prompt: "x" }, { v: 1, role: "a/b", prompt: "x" }, { v: 1, role: "..", prompt: "x" }, { v: 1, role: "", prompt: "x" }, { v: 1, role: "b" }, { v: 1, role: "b", prompt: 5 }, { v: 1, role: "b", prompt: "" }, "nope", null])
	assert.equal(parseSpawnReq(bad), null, `spawn: битая заявка отвергнута (${JSON.stringify(bad)})`);
}

// subagentsOf/pruneSpawn — чистая логика надзора и уборки (tmux/git-исполнение в тике,
// вне npm test — как свип сирот)
{
const ag = (name: string, task?: string, parent?: string): Agent => ({ name, role: "worker", surface: { kind: "tmux", target: "%1" }, registeredAt: null, task, parent });
const ts = (id: string, stage: TaskState["stage"]): TaskState => ({ id, dir: `/x/${id}`, base_head: null, cwd: "/x", round: 1, stage, max_rounds: 3, history: [], started_at: "" });
const subs = [ag("backend~T-1", "T-1", "w1"), ag("tester~T-2", "T-2", "w2"), ag("w1"), ag("stray~T-9", "T-9", "w1")];
assert.deepEqual(subagentsOf(subs, "T-1").map((x) => x.name), ["backend~T-1"], "subagentsOf: только записи этой задачи");
assert.deepEqual(subagentsOf(subs, "T-404"), [], "subagentsOf: чужая задача — пусто");
const branches = new Map<string, string[]>([["T-1", ["agent/T-1/backend"]], ["T-2", ["agent/T-2/tester"]], ["T-9", ["agent/T-9/stray"]]]);
// done — терминальный: запись снимается, её ветка — тоже; активная задача и запись без task не тронуты
const p1 = pruneSpawn(subs, [ts("T-1", "done"), ts("T-2", "worker")], branches);
assert.deepEqual(p1.remove.map((x) => x.name), ["backend~T-1"], "pruneSpawn: снята только запись завершённой задачи");
assert.deepEqual(p1.branches, ["agent/T-1/backend"], "pruneSpawn: ветки только снятых задач");
// queued не снимаем: задача может вернуться в цикл по pipeline_retry
assert.deepEqual(pruneSpawn(subs, [ts("T-1", "queued")], branches).remove, [], "pruneSpawn: queued не трогаем");
// unknown-задача (T-9 нет в снимке) — запись не трогаем: решений о нечитаемом состоянии не принимаем
assert.ok(p1.remove.every((x) => x.name !== "stray~T-9") && !p1.branches.includes("agent/T-9/stray"), "pruneSpawn: запись задачи вне снимка не трогаем");
// escalated/aborted — терминальны так же, как done (спека §4: не различаются)
const p3 = pruneSpawn(subs, [ts("T-1", "escalated"), ts("T-2", "aborted")], branches);
assert.deepEqual(p3.remove.map((x) => x.name), ["backend~T-1", "tester~T-2"], "pruneSpawn: escalated/aborted тоже снимаются");
assert.deepEqual(p3.branches, ["agent/T-1/backend", "agent/T-2/tester"], "pruneSpawn: ветки обеих снятых задач");
}

// turnState: чем закончился последний ход агента (журнал сессий) — быстрый путь watchdog'а для tmux
{
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "commander-turn-"));
	const rec = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
	const asst = (stop: string, ts = "2026-01-01T00:00:00.000Z") => rec({ type: "message", timestamp: ts, message: { role: "assistant", stopReason: stop, content: [] } });
	const toolres = () => rec({ type: "message", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "toolResult", content: [] } });
	const now = Date.parse("2026-01-01T00:10:00.000Z");
	const put = (body: string, name = "s.jsonl") => {
		for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f));
		fs.writeFileSync(path.join(d, name), body);
	};
	assert.equal(turnState(path.join(d, "нет-каталога"), now), null, "turnState: каталога нет — не судим");
	assert.equal(turnState(d, now), null, "turnState: пустой каталог — null");
	put("не jsonl", "readme.txt");
	assert.equal(turnState(d, now), null, "turnState: в каталоге нет .jsonl — null");
	put("");
	assert.equal(turnState(d, now), null, "turnState: пустой журнал — null");
	put(asst("stop"));
	assert.deepEqual(turnState(d, now), { agoMs: 600_000, stopReason: "stop" }, "turnState: завершённый ход — возраст от timestamp записи");
	assert.equal(turnState(d, now + 1000)?.agoMs, 601_000, "turnState: возраст считается от now");
	put(asst("stop") + toolres());
	assert.equal(turnState(d, now), null, "turnState: после хода — toolResult, агент работает");
	// toolResult с чужим stopReason (защита: роль важнее причины — ход продолжается, а не кончился)
	put(rec({ type: "message", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "toolResult", stopReason: "stop", content: [] } }));
	assert.equal(turnState(d, now), null, "turnState: toolResult со stopReason — не конец хода, роль важнее");
	put(asst("toolUse"));
	assert.equal(turnState(d, now), null, "turnState: stopReason=toolUse — ход идёт");
	assert.equal(turnState(d, now)?.stopReason, undefined, "turnState: toolUse не отдаёт причину");
	put(rec({ type: "message", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: [] } }));
	assert.equal(turnState(d, now), null, "turnState: реплика пользователя — не конец хода");
	put(rec({ type: "summary", timestamp: "2026-01-01T00:00:00.000Z" }));
	assert.equal(turnState(d, now), null, "turnState: не message-запись последней — не судим");
	// Служебные записи дописываются ПОСЛЕ ассистента (context_edit, model_change) и ход не
	// продолжают. На живом прогоне model_change после упавшего хода ослепил детект: проводник
	// перестал видеть конец хода и не эскалировал 17+ минут.
	const book = (t: string) => rec({ type: t, timestamp: "2026-01-01T00:00:10.000Z" });
	put(asst("stop") + book("context_edit"));
	assert.deepEqual(turnState(d, now), { agoMs: 600_000, stopReason: "stop" }, "turnState: context_edit после хода не продолжает ход");
	put(asst("error") + book("model_change") + book("context_edit"));
	assert.equal(turnState(d, now)?.stopReason, "error", "turnState: несколько служебных записей подряд — причину видно");
	put(toolres() + book("context_edit"));
	assert.equal(turnState(d, now), null, "turnState: toolResult + служебная запись — агент работает");
	put(book("context_edit") + book("model_change"));
	assert.equal(turnState(d, now), null, "turnState: только служебные записи (ни одного хода) — null");
	put(asst("stop") + book("context_edit") + '{"type":"message","mess');
	assert.equal(turnState(d, now), null, "turnState: дописывается строка после служебной — ход идёт");
	put('{"type":"message","message":{"role":"assist');
	assert.equal(turnState(d, now), null, "turnState: незаписанная строка (ход пишут сейчас) — null");
	put(asst("length"));
	assert.equal(turnState(d, now)?.stopReason, "length", "turnState: ход обрезан лимитом вывода");
	put(asst("error"));
	assert.equal(turnState(d, now)?.stopReason, "error", "turnState: ход упал (сеть/провайдер)");
	put(asst("stop", "2026-06-01T00:00:00.000Z"));
	assert.equal(turnState(d, now)?.agoMs, 0, "turnState: метка из будущего — считаем свежим, не отрицательным");
	put(rec({ type: "message", message: { role: "assistant", stopReason: "stop", content: [] } }));
	{
		// записи без timestamp нет → берём mtime файла: меряем реальным now (фиксированный `now`
		// этого блока лежит в прошлом, и возраст был бы отрицательным — clamp дал бы 0)
		const realNow = Date.now();
		const st = turnState(d, realNow)!;
		assert(Math.abs(st.agoMs - (realNow - fs.statSync(path.join(d, "s.jsonl")).mtimeMs)) < 2000, "turnState: без timestamp — fallback на mtime файла");
		assert(st.stopReason === "stop", "turnState: fallback не теряет причину");
	}
	put(asst("stop"), "a-old.jsonl");
	fs.writeFileSync(path.join(d, "b-new.jsonl"), asst("length"));
	{
		const old = new Date("2020-01-01T00:00:00Z");
		fs.utimesSync(path.join(d, "a-old.jsonl"), old, old); // старый файл нарочно старше
		assert.equal(turnState(d, now)?.stopReason, "length", "turnState: берётся самый свежий .jsonl");
	}
	put("мусорная строка\n" + asst("stop"));
	assert.equal(turnState(d, now)?.stopReason, "stop", "turnState: хвост начинается с битрой строки — последняя читается");
}

// PIPELINE_DIR: состояние вне проекта (обновление пакета pi стирает .pi/ вместе с задачами)
{
	const saved = process.env.PI_PIPELINE_DIR;
	const cwdA = path.join(os.tmpdir(), "commander-home-A");
	const cwdB = path.join(os.tmpdir(), "commander-home-B");
	delete process.env.PI_PIPELINE_DIR;
	assert.equal(PIPELINE_DIR(cwdA), path.join(cwdA, ".pi", "pipeline"), "PIPELINE_DIR: без env — .pi/pipeline проекта");
	process.env.PI_PIPELINE_DIR = "относительный/путь";
	assert.equal(PIPELINE_DIR(cwdA), path.join(cwdA, ".pi", "pipeline"), "PIPELINE_DIR: относительный env игнорируется");
	process.env.PI_PIPELINE_DIR = "/tmp/commander-state";
	const a1 = PIPELINE_DIR(cwdA);
	assert(a1.startsWith("/tmp/commander-state" + path.sep) && a1.includes("commander-home-A"), `PIPELINE_DIR: env + подкаталог проекта — ${a1}`);
	assert.equal(a1, PIPELINE_DIR(cwdA), "PIPELINE_DIR: один проект — стабильный путь");
	assert.notEqual(a1, PIPELINE_DIR(cwdB), "PIPELINE_DIR: разные проекты на один env — разные корни");
	assert.notEqual(path.basename(a1), path.basename(PIPELINE_DIR(cwdB)), "PIPELINE_DIR: подкаталоги проектов не сталкиваются");
	assert.equal(conductorLockFile(cwdA), path.join(a1, "conductor.lock"), "PIPELINE_DIR: лок conductor'а едет вместе с состоянием");
	if (saved === undefined) delete process.env.PI_PIPELINE_DIR;
	else process.env.PI_PIPELINE_DIR = saved;
}

// watchdog tmux: ход завершился (length/error), done-файла нет → нюдж без 15-минутного idle-порога
{
	const mk = (id: string) => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-twd-"));
		const dir = path.join(cwd, ".pi", "pipeline", id);
		fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
		const task: TaskState = { id, dir, base_head: null, cwd, round: 1, stage: "worker", max_rounds: 3, history: [], agents: { worker: "w9" }, started_at: "", stage_started_at: new Date().toISOString() };
		fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(task));
		return { cwd, dir, task };
	};
	const tactor: Agent = { name: "w9", role: "worker", surface: { kind: "tmux", target: "%9" }, registeredAt: null };
	const H = (o: Partial<{ agoMs: number; stopReason: string } | null> & object = {}) => o as { agoMs: number; stopReason?: string } | null;
	// а) обрезанный лимитом вывод: нюдж с явной инструкцией «маленькими шагами», затем эскалация
	const A = mk("T-t1");
	let turnA: { agoMs: number; stopReason?: string } | null = null;
	let aliveA = true;
	const sentA: string[] = [];
	const notedA: string[] = [];
	const hooksA = { alive: () => aliveA, sendTo: (_a: Agent, l: string) => sentA.push(l), notify: (t: string) => notedA.push(t), settledAgo: () => null as number | null, turnAgo: () => turnA, sessionDir: () => null, actors: () => [tactor], plannerOf: () => null };
	const wdA = new Watchdog({ nuIdleMs: 1e9, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, recentWindow: 10, settleStuckMs: 100, settledMs: 1, maxNudges: 2 });
	await wdA.tick(A.cwd, hooksA); // инициализация наблюдения
	await sleepMs(5);
	turnA = H({ agoMs: 10, stopReason: "length" });
	await wdA.tick(A.cwd, hooksA);
	assert.equal(sentA.length, 0, "tmux-ход: только что завершился (< settleStuckMs) — не нюджим");
	turnA = H({ agoMs: 5000, stopReason: "length" });
	await wdA.tick(A.cwd, hooksA);
	assert.equal(sentA.length, 1, "tmux-ход: length без done-файла → нюдж, не дожидаясь idle-порога");
	assert.ok(sentA[0].includes("ЛИМИТЕ ВЫВОДА") && sentA[0].includes("маленькими шагами"), "tmux-ход: нюдж про лимит вывода объясняет, что делать");
	turnA = H({ agoMs: 5000, stopReason: "error" });
	await wdA.tick(A.cwd, hooksA);
	assert.equal(sentA.length, 2, "tmux-ход: нюдж №2");
	assert.ok(sentA[1].includes("ошибкой"), "tmux-ход: нюдж про ошибку хода отличается от «length»");
	await wdA.tick(A.cwd, hooksA);
	assert.equal(notedA.length, 1, "tmux-ход: нюджи исчерпаны → эскалация");
	assert.ok(notedA[0].includes("WATCHDOG") && /завершил turn/.test(notedA[0]), "tmux-ход: эскалация названа завершённым ходом");
	assert.equal(readState(A.cwd, "T-t1")?.stage, "escalated", "tmux-ход: эскалация записана на диск");
	// б) done-файл есть — ход завершился честно, трогать нечего
	const B = mk("T-t2");
	fs.writeFileSync(path.join(B.dir, "round-1", "done-worker"), "");
	const sentB: string[] = [];
	const notedB: string[] = [];
	const hooksB = { ...hooksA, sendTo: (_a: Agent, l: string) => sentB.push(l), notify: (t: string) => notedB.push(t), turnAgo: () => H({ agoMs: 600_000, stopReason: "stop" }) };
	const wdB = new Watchdog({ nuIdleMs: 0, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, recentWindow: 10, settleStuckMs: 100, settledMs: 1, maxNudges: 2 });
	await wdB.tick(B.cwd, hooksB);
	await sleepMs(5);
	await wdB.tick(B.cwd, hooksB);
	assert.equal(sentB.length, 0, "tmux-ход: done-файл есть — ни нюджа, ни эскалации");
	// в) актёр этапа мёртв: эскалация со второго подряд тика, одиночный сбой — нет
	const C = mk("T-t3");
	let aliveC = false;
	const sentC: string[] = [];
	const notedC: string[] = [];
	const hooksC = { ...hooksA, alive: () => aliveC, sendTo: (_a: Agent, l: string) => sentC.push(l), notify: (t: string) => notedC.push(t), turnAgo: () => null };
	const wdC = new Watchdog({ nuIdleMs: 1e9, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, recentWindow: 10, settleStuckMs: 100, settledMs: 1, maxNudges: 2 });
	await wdC.tick(C.cwd, hooksC);
	await sleepMs(150);
	await wdC.tick(C.cwd, hooksC); // первый тик, видящий смерть — только запоминаем
	assert.equal(notedC.length, 0, "мёртвый актёр: первый тик не эскалирует (одиночный сбой замера)");
	assert.equal(sentC.length, 0, "мёртвый актёр: мёртвому не нюджим");
	await wdC.tick(C.cwd, hooksC); // второй подряд
	assert.equal(notedC.length, 1, "мёртвый актёр: второй тик подряд → эскалация, а не ждём hardIdle");
	assert.ok(/мёртв два тика подряд/.test(notedC[0]) && notedC[0].includes("w9"), "мёртвый актёр: причина называет актёра");
	// д) нюджев больше дать некому — эскалация в этом же тике, а не через ещё один nuIntervalMs
	const F = mk("T-t6");
	const sentF: string[] = [];
	const notedF: string[] = [];
	const hooksF = { ...hooksA, sendTo: (_a: Agent, l: string) => sentF.push(l), notify: (t: string) => notedF.push(t), turnAgo: () => H({ agoMs: 600_000, stopReason: "error" }) };
	const wdF = new Watchdog({ nuIdleMs: 1e9, nuIntervalMs: 1e9, hardIdleMs: 1e9, stageHardMs: 1e9, recentWindow: 10, settleStuckMs: 100, settledMs: 1, maxNudges: 1 });
	await wdF.tick(F.cwd, hooksF);
	await sleepMs(5);
	await wdF.tick(F.cwd, hooksF); // нюдж №1 (он же последний)
	assert.equal(sentF.length, 1, "лимит нюджей: первый нюдж отправлен");
	assert.equal(notedF.length, 0, "лимит нюджей: в тик нюджа не эскалируем");
	await wdF.tick(F.cwd, hooksF); // следующий тик, interval ещё не истёк (1e9)
	assert.equal(notedF.length, 1, "лимит нюджей исчерпан: эскалация без ожидания nuIntervalMs");
	assert.ok(notedF[0].includes("WATCHDOG"), "лимит нюджей: эскалация уведомлена");

	// г) молодой этап: панель только поднята, pi в ней стартует — смерть не судим
	const D = mk("T-t4");
	const notedD: string[] = [];
	const hooksD = { ...hooksC, notify: (t: string) => notedD.push(t) };
	const wdD = new Watchdog({ nuIdleMs: 1e9, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, recentWindow: 10, settleStuckMs: 1e9, settledMs: 1, maxNudges: 2 });
	await wdD.tick(D.cwd, hooksD);
	await sleepMs(5);
	await wdD.tick(D.cwd, hooksD);
	await wdD.tick(D.cwd, hooksD);
	assert.equal(notedD.length, 0, "молодой этап: мёртвую панель в первые секунды не эскалируем");
	// д) состояние задачи потеряно (обновление пакета стёрло .pi/) — один громкий сигнал, не тишина
	const E = mk("T-t5");
	const notedE: string[] = [];
	const hooksE = { ...hooksA, notify: (t: string) => notedE.push(t), turnAgo: () => null };
	const wdE = new Watchdog({ nuIdleMs: 1e9, nuIntervalMs: 0, hardIdleMs: 1e9, stageHardMs: 1e9, recentWindow: 10, settleStuckMs: 1e9, settledMs: 1, maxNudges: 2 });
	await wdE.tick(E.cwd, hooksE); // наблюдаем задачу
	await sleepMs(5);
	fs.rmSync(path.join(E.cwd, ".pi", "pipeline", "T-t5"), { recursive: true, force: true }); // каталог задачи стёрли
	await wdE.tick(E.cwd, hooksE);
	assert.equal(notedE.length, 1, "потеря состояния: уведомление, а не молчание");
	assert.ok(notedE[0].includes("T-t5") && notedE[0].includes("PI_PIPELINE_DIR"), "потеря состояния: называет задачу и выход");
	await wdE.tick(E.cwd, hooksE);
	assert.equal(notedE.length, 1, "потеря состояния: без повтора каждый тик");
}

console.log("selfcheck: OK");
