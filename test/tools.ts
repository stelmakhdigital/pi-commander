/**
 * Дым-тест инструментов index.ts на фейковом pi-хосте (формат пользовательских
 * строк, конфликт-чек, abort/remove). Транспорта нет: tmux-панели несуществующие,
 * живость = false — этого хватает, чтобы прогнать выборки и форматирование.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveRegistry, loadRegistry } from "../registry.ts";
import { panelSessionDir, readState, type TaskState } from "../state.ts";

const { default: commander } = await import("../index.ts");
const tools = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
commander({ registerTool: (t: { name: string }) => tools.set(t.name, t as never), on: () => {} } as never);
const out = async (name: string, p: object) => (await tools.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd })).content[0].text;

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-"));
const mk = (id: string, stage: TaskState["stage"]) => {
	const dir = path.join(cwd, ".pi", "pipeline", id);
	fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
	const at = new Date(Date.now() - 120_000).toISOString();
	const t: TaskState = {
		id, dir, base_head: null, cwd, round: 1, stage, max_rounds: 3,
		history: [{ round: 1, verdict: "revise", issues: [{ id: "I1", sev: "major", what: "x" }] }],
		agents: { worker: "w1", planner: "p1", judge: "j1" }, started_at: at, stage_started_at: at,
	};
	fs.writeFileSync(path.join(dir, "spec.md"), "# s\n## Критерии приёмки\n- x\n");
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(t));
};
saveRegistry(cwd, {
	agents: (["w1:worker", "p1:planner", "j1:judge", "x1:judge"] as const).map((s) => {
		const [name, role] = s.split(":");
		return { name, role: role as "worker" | "planner" | "judge", surface: { kind: "tmux" as const, target: "%nope" }, registeredAt: null };
	}),
});
mk("T-a", "worker");
mk("T-q", "queued");
mk("T-d", "done");

const status = await out("pipeline_status", {});
assert.ok(status.includes("T-a: stage=worker") && status.includes("мин в этапе"), "status: активная задача с возрастом этапа");
assert.ok(status.includes("round 1: revise (1 issues)"), "status: история вердиктов");
assert.ok(status.includes("T-q") && status.includes("ждёт: w1: T-a"), "status: очередь видит, какого агента ждёт");

await out("pipeline_agents", {}); // первая «мёртвая» проба — её держит пробка шапки (ниже отдельный тест на неё)
const reg = await out("pipeline_agents", {});
assert.ok(reg.includes("w1 — worker, tmux %nope") && reg.includes("МЁРТВ"), "agents: реестр с живостью");
assert.ok(reg.includes("занят: T-a"), "agents: занятость в задаче");

assert.ok((await out("pipeline_remove", { name: "x1" })).includes("удалён: x1"), "remove: свободный агент удалён");
assert.ok(!(await out("pipeline_agents", {})).includes("x1"), "remove: его нет в реестре");
assert.ok((await out("pipeline_remove", { name: "j1" })).includes("пропущен j1"), "remove: занятого без force не трогаем");

assert.ok((await out("pipeline_abort", { id: "T-a" })).includes("Aborted: T-a"), "abort: остановил задачу");
assert.equal(readState(cwd, "T-a")?.stage, "aborted", "abort: stage=aborted на диске");
// завершённую задачу abort по id не должен трогать: stopTask затёр бы итоговый stage
assert.ok((await out("pipeline_abort", { id: "T-d" })).includes("не активна"), "abort: завершённую не трогаем");
assert.equal(readState(cwd, "T-d")?.stage, "done", "abort: stage=done сохранён");
assert.ok((await out("pipeline_abort", { id: "T-nope" })).includes("не найдена"), "abort: несуществующая задача");
assert.ok((await out("pipeline_status", {})).includes("Активных нет"), "status: после abort активных нет");
assert.ok(!(await out("pipeline_status", {})).includes("ждёт: w1"), "status: остановленная задача больше не держит агентов");

// retry: эскалированную/остановленную задачу можно вернуть в очередь с её раунда
mk("T-esc", "escalated");
fs.writeFileSync(path.join(cwd, ".pi", "pipeline", "T-esc", ".escalate"), "причина");
assert.ok((await out("pipeline_retry", { id: "T-esc" })).includes("в очереди"), "retry: эскалированная задача вернулась в очередь");
assert.equal(readState(cwd, "T-esc")?.stage, "queued", "retry: stage=queued");
assert.ok(!fs.existsSync(path.join(cwd, ".pi", "pipeline", "T-esc", ".escalate")), "retry: .escalate снят");
assert.ok((await out("pipeline_retry", { id: "T-d" })).includes("не эскалирована"), "retry: завершённую задачу не перезапускает");
assert.ok((await out("pipeline_retry", { id: "T-nope" })).includes("не найдена"), "retry: неизвестный id");
// retry остановленной задачи: .abort снят, задача снова в очереди
mk("T-ab", "aborted");
fs.writeFileSync(path.join(cwd, ".pi", "pipeline", "T-ab", ".abort"), "");
assert.ok((await out("pipeline_retry", { id: "T-ab" })).includes("в очереди"), "retry: остановленная задача вернулась в очередь");
assert.ok(!fs.existsSync(path.join(cwd, ".pi", "pipeline", "T-ab", ".abort")), "retry: .abort снят");
{
	const r = readState(cwd, "T-esc")!;
	assert.equal(r.round, 1, "retry: раунд сохранён");
	assert.equal(r.history.length, 1, "retry: история раундов сохранена");
}
assert.ok((await out("pipeline_retry", { id: "T-esc" })).includes("не эскалирована (stage=queued)"), "retry: уже queued задачу вторично не перезапускаем");

// dead=true: мёртвость — сырым снимком (tmuxAlive), как в pipeline_register, а не
// защитной пробкой: сразу после первой смерти панели пробка ещё даёт «жив» и
// фильтр отвечал «Мёртвых агентов нет» — человек оставался с мёртвым реестром.
// Отдельный инстанс conductor'а: счётчики пробки обнулены, remove — первый вызов живости.
{
	const tools2 = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
	commander({ registerTool: (t: { name: string }) => tools2.set(t.name, t as never), on: () => {} } as never);
	const cwd2 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-dead-"));
	const out2 = async (name: string, p: object) => (await tools2.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwd2 })).content[0].text;
	saveRegistry(cwd2, { agents: [{ name: "d1", role: "worker", surface: { kind: "tmux", target: "%nope" } , registeredAt: null }] });
	assert.ok((await out2("pipeline_remove", { dead: true })).includes("удалён: d1"), "remove dead=true: умершая панель удалена с первого вызова (без переэскалации пробкой)");
	assert.ok(!(await out2("pipeline_agents", {})).includes("d1"), "remove dead=true: его нет в реестре");
}

// Спящий rpc-агент (записан в реестр, процесса нет) — не мёртвый: после рестарта
// conductor'а он поднимается по требованию, а dead=true стирал именно запись в
// реестре — единственный источник его жизни. Отдельный cwd: pipeline_agents
// поднимал бы rpc-процессы, в тесте они не нужны.
{
	const tools3 = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
	commander({ registerTool: (t: { name: string }) => tools3.set(t.name, t as never), on: () => {} } as never);
	const cwd3 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-dormant-"));
	const out3 = async (name: string, p: object) => (await tools3.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwd3 })).content[0].text;
	saveRegistry(cwd3, {
		agents: [
			{ name: "d3", role: "worker", surface: { kind: "tmux", target: "%nope" } , registeredAt: null },
			{ name: "r3", role: "planner", surface: { kind: "rpc", cwd: cwd3 } , registeredAt: null },
		],
	});
	const r3 = await out3("pipeline_remove", { dead: true });
	assert.ok(r3.includes("удалён: d3"), "remove dead=true: мёртвая панель удалена");
	assert.ok(r3.includes("не тронуты") && r3.includes("r3"), "remove dead=true: спящий rpc назван нетронутым");
	assert.ok(loadRegistry(cwd3).agents.some((a) => a.name === "r3"), "remove dead=true: запись спящего rpc цела");
}

// Живой обзор агентов и подагентов (строки активности в pipeline_status/pipeline_agents).
// Свой реестр и cwd: общий трогать нельзя — ассерты dormantRpc и «занят» считают его.
{
	const tools4 = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
	commander({ registerTool: (t: { name: string }) => tools4.set(t.name, t as never), on: () => {} } as never);
	const cwd4 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-activity-"));
	const out4 = async (name: string, p: object) => (await tools4.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwd4 })).content[0].text;
	saveRegistry(cwd4, { agents: [{ name: "w1", role: "worker", surface: { kind: "tmux", target: "%nope" } , registeredAt: null }] });
	// задача на терминальном этапе done с одним актёром w1 — на нём же проверяется нотка
	{
		const dir = path.join(cwd4, ".pi", "pipeline", "T-done");
		fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
		const at = new Date(Date.now() - 120_000).toISOString();
		const t: TaskState = {
			id: "T-done", dir, base_head: null, cwd: cwd4, round: 1, stage: "done", max_rounds: 3,
			history: [], agents: { worker: "w1" }, started_at: at, stage_started_at: at,
		};
		fs.writeFileSync(path.join(dir, "spec.md"), "# s\n## Критерии приёмки\n- x\n");
		fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(t));
	}
	// снапшот подагента w1 (их пишет расширение subagents) в каталог сессий панели
	const snap4 = (name: string, body: object, ageMs: number) => {
		const p = path.join(panelSessionDir(cwd4, "w1"), "artifacts", "p1", `${name}.activity.json`);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, JSON.stringify({ v: 1, childId: name, ts: Date.now() - ageMs, ...body }));
		return p;
	};
	snap4("repro-x", { toolActive: true, toolName: "bash", agentActive: true }, 3000);

	const s = await out4("pipeline_status", { id: "T-done" });
	assert.match(s, /w1\/repro-x · bash/, "статус: подагент актёра виден");
	assert.match(s, /⚠ после завершения активен: w1\/repro-x · bash/, "статус: done + свежий подагент заметен");
	const ag = await out4("pipeline_agents", {});
	assert.match(ag, /w1\/repro-x · bash/, "agents: подагент виден вне привязки к задаче");
	assert.ok(!ag.includes("Экран"), "agents: экран tmux-актёра не снимается (инструмент дёргают часто)");
	assert.match(ag, /w1 · мёртв/, "agents: у tmux-актёра doing из paneState, без capture-pane");
	snap4("quiet-y", { agentActive: true, turnActive: true }, 70_000); // второй снапшот — просроченный
	const ag2 = await out4("pipeline_agents", {});
	assert.match(ag2, /w1\/quiet-y · думает · 70 с назад · снапшот молчит/, "просроченный снапшот помечен словами спека");
	// slice-воркеров в реестре нет (in-memory rpc на время задачи) — их строки читаются
	// из каталога сессий задачи; убитый при abort слайс с доламывающим подагентом
	// обязан быть виден в нотке на терминальном этапе
	{
		const sdir = path.join(cwd4, ".pi", "pipeline", "T-slice");
		fs.mkdirSync(path.join(sdir, "round-1"), { recursive: true });
		const at = new Date(Date.now() - 120_000).toISOString();
		const ts: TaskState = { id: "T-slice", dir: sdir, base_head: null, cwd: cwd4, round: 1, stage: "done", max_rounds: 3, history: [], agents: { worker: "w1" }, mode: "sliced", started_at: at, stage_started_at: at };
		fs.writeFileSync(path.join(sdir, "spec.md"), "# s\n## Критерии приёмки\n- x\n");
		fs.writeFileSync(path.join(sdir, "state.json"), JSON.stringify(ts));
		const sd = path.join(sdir, "sessions", "sa");
		fs.mkdirSync(sd, { recursive: true });
		fs.writeFileSync(path.join(sd, "s.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), message: { content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } }) + "\n");
		const sp = path.join(sd, "artifacts", "p1", "probe-z.activity.json");
		fs.mkdirSync(path.dirname(sp), { recursive: true });
		fs.writeFileSync(sp, JSON.stringify({ v: 1, childId: "probe-z", ts: Date.now() - 3_000, toolActive: true, toolName: "bash", agentActive: true }));
		const s2 = await out4("pipeline_status", { id: "T-slice" });
		assert.match(s2, /⚠ после завершения активен: T-slice\/sa · read/, "нотка: активный slice-воркер виден на терминальном этапе (его нет в реестре)");
		// живой срез (worker, sliced, round 1) — строки печатаются под воркером явными линиями
		fs.writeFileSync(path.join(sdir, "state.json"), JSON.stringify({ ...ts, stage: "worker" }));
		const s3 = await out4("pipeline_status", { id: "T-slice" });
		assert.match(s3, /⌄ T-slice\/sa\/probe-z · bash/, "статус: slice-воркер и его подагент напечатаны в живом срезе");
	}
	// регистрация без kind: без pane идём в split (плитка в окне conductor'а), явный tmux — как раньше.
	// Вне tmux обе ветки различимы по тексту ошибки; в реестр ни одна не попадает (отказ до записи).
	// TMUX_PANE счищаем явно и возвращаем в finally: прогон из-под tmux иначе реально
	// разрезал бы панель сплита — даже если ассерт внутри бросил
	const savedTmuxPane = process.env.TMUX_PANE;
	delete process.env.TMUX_PANE;
	try {
		const r = await out4("pipeline_register", { name: "w-split", role: "worker" });
		assert.match(r, /TMUX_PANE/, "без pane идём в split (подсказка про $TMUX_PANE), а не «нужен pane»");
		assert.ok(!r.includes("Для kind=tmux нужен pane"), "старая ошибка доступна только явному kind=tmux");
		const r2 = await out4("pipeline_register", { name: "w-manual", role: "worker", kind: "tmux" });
		assert.match(r2, /Для kind=tmux нужен pane/, "kind=tmux без pane — как раньше");
	} finally {
		if (savedTmuxPane !== undefined) process.env.TMUX_PANE = savedTmuxPane;
	}
}

// pipeline_spawn: заявка-файл, resp-ok/error/таймаут. Реальный цикл полла на укороченных
// лимитах через env (PI_CMDER_SPAWN_* — пороги как wdConfig). Свой cwd и инстанс: инструмент
// пишет в каталог задачи и читает env.
{
	const toolsS = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
	commander({ registerTool: (t: { name: string }) => toolsS.set(t.name, t as never), on: () => {} } as never);
	const cwdS = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-spawn-"));
	const outS = async (name: string, p: object) => (await toolsS.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwdS })).content[0].text;
	const at = new Date(Date.now() - 60_000).toISOString();
	const dir = path.join(cwdS, ".pi", "pipeline", "T-sp");
	fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ id: "T-sp", dir, base_head: null, cwd: cwdS, round: 1, stage: "worker", max_rounds: 3, history: [], agents: { worker: "w1" }, started_at: at, stage_started_at: at }));
	const reqFile = path.join(dir, "spawn", "backend.req.json");
	const respFile = path.join(dir, "spawn", "backend.resp.json");
	const savedEnv = { poll: process.env.PI_CMDER_SPAWN_POLL_MS, timeout: process.env.PI_CMDER_SPAWN_TIMEOUT_MS, agent: process.env.PI_CMDER_AGENT, pane: process.env.TMUX_PANE };
	process.env.PI_CMDER_SPAWN_POLL_MS = "10";
	process.env.PI_CMDER_SPAWN_TIMEOUT_MS = "200";
	// TMUX_PANE счищаем: тик этого инстанса иначе порезал бы живую панель сплитом (заявка без pane + conductor-лок на cwdS)
	delete process.env.TMUX_PANE;
	try {
		process.env.PI_CMDER_AGENT = "w1";
		// resp не подкладывается заранее: инструмент сносит старый resp до заявки — кладём, когда заявка появилась
		const call1 = outS("pipeline_spawn", { task: "T-sp", role: "backend", prompt: "допиши тесты" });
		assert.ok(fs.existsSync(reqFile), "spawn: файл заявки записан до первого полла");
		const req = JSON.parse(fs.readFileSync(reqFile, "utf8"));
		assert.deepEqual([req.v, req.role, req.prompt, req.parent], [1, "backend", "допиши тесты", "w1"], "spawn: содержимое заявки (parent — из PI_CMDER_AGENT панели)");
		fs.writeFileSync(respFile, JSON.stringify({ pane: "%42" }));
		assert.match(await call1, /Панель %42, ветка agent\/T-sp\/backend/, "spawn: resp-ok — панель и ветка");
		// resp с ошибкой доходит вызывающему текстом
		const call2 = outS("pipeline_spawn", { task: "T-sp", role: "backend", prompt: "ещё раз" });
		fs.writeFileSync(respFile, JSON.stringify({ error: "агент backend~T-sp уже в реестре" }));
		assert.match(await call2, /уже в реестре/, "spawn: resp-error доходит вызывающему");
		// таймаут: заявку никто не берёт (conductor не запущен) — текст про сессию conductor'а
		assert.match(await outS("pipeline_spawn", { task: "T-sp", role: "backend", prompt: "x" }), /не взял заявку/, "spawn: таймаут — текст про conductor'а");
		// немедленные отказы — без ожидания лимита
		assert.match(await outS("pipeline_spawn", { task: "T-nope", role: "b", prompt: "x" }), /не найдена/, "spawn: неизвестная задача");
		const d2 = path.join(cwdS, ".pi", "pipeline", "T-done2");
		fs.mkdirSync(d2, { recursive: true });
		fs.writeFileSync(path.join(d2, "state.json"), JSON.stringify({ id: "T-done2", dir: d2, base_head: null, cwd: cwdS, round: 1, stage: "done", max_rounds: 3, history: [], agents: { worker: "w1" }, started_at: at }));
		assert.match(await outS("pipeline_spawn", { task: "T-done2", role: "b", prompt: "x" }), /не активна/, "spawn: неактивная задача — отказ без ожидания");
		assert.match(await outS("pipeline_spawn", { task: "T-sp", role: "a/b", prompt: "x" }), /не годится/, "spawn: роль со слэшем отвергнута");
		const headlessCall = outS("pipeline_spawn", { task: "T-sp", role: "backend", prompt: "одноразовая задача", transport: "headless" });
		const headlessReq = JSON.parse(fs.readFileSync(reqFile, "utf8"));
		assert.equal(headlessReq.transport, "headless", "spawn: transport=headless попадает в заявку");
		fs.writeFileSync(respFile, JSON.stringify({ pane: "headless-1", transport: "headless", instanceId: "headless-1", sessionFile: "/tmp/headless.jsonl" }));
		assert.match(await headlessCall, /headless/, "spawn: headless response not presented as a tmux pane");
		assert.match(await outS("pipeline_register", { name: "h-persistent", role: "worker", kind: "headless" }), /one-shot/, "register: persistent headless is rejected explicitly");
	} finally {
		for (const [k, v] of Object.entries({ PI_CMDER_SPAWN_POLL_MS: savedEnv.poll, PI_CMDER_SPAWN_TIMEOUT_MS: savedEnv.timeout, PI_CMDER_AGENT: savedEnv.agent, TMUX_PANE: savedEnv.pane })) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

// Пробка шапки pipeline_agents: панель открыта, но pi на ней ещё не поднялся
// (cmd=zsh) — первая проба не вправе давать «МЁРТВ», иначе модель, прочитавшая это
// в первую секунду после pipeline_register, дёрнет pipeline_remove dead=true и сотрёт
// запись живой панели. Фейковый tmux на PATH отвечает стабильно («панель жива, в ней
// оболочка») — разницу между вызовами делает счётчик подряд идущих мёртвых проб,
// второго снятие панели (list-panes) по-прежнему нет.
{
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "commander-faketmux-"));
	const fake = path.join(bin, "tmux");
	fs.writeFileSync(fake, '#!/bin/sh\necho "0 zsh"\n');
	fs.chmodSync(fake, 0o755);
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath}`;
	try {
		const tools5 = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
		commander({ registerTool: (t: { name: string }) => tools5.set(t.name, t as never), on: () => {} } as never);
		const cwd5 = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-plug-"));
		const out5 = async (name: string, p: object) => (await tools5.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwd5 })).content[0].text;
		saveRegistry(cwd5, { agents: [{ name: "s5", role: "worker", surface: { kind: "tmux", target: "%s5" } , registeredAt: null }] });
		const first = await out5("pipeline_agents", {});
		assert.ok(first.includes("s5 — worker, tmux %s5 ✓") && !first.includes("МЁРТВ"),
			"пробка шапки: первая проба с оболочкой — не «МЁРТВ» (одиночное показание ещё жив)");
		const second = await out5("pipeline_agents", {});
		assert.ok(second.includes("s5 — worker, tmux %s5 ✗ МЁРТВ"),
			"пробка шапки: вторая подряд проба с оболочкой — «МЁРТВ»");
	} finally {
		process.env.PATH = savedPath;
	}
}

// Проект без .pi/pipeline: возобновлять нечего — фоновых тиков нет, инстанс не создаёт
// ни каталога, ни лока (дефект: сессия, открытая из $HOME, на первом же тике писала
// вечно бьющееся сердце в ~/.pi/pipeline/conductor.lock). Свой инстанс commander —
// повторный import со query (обычный кэшируется); env не трогаем, роль — обычная.
{
	const rootlessSpec = "../index.ts?rootless=1";
	const { default: commanderRootless } = (await import(rootlessSpec)) as { default: typeof import("../index.ts").default };
	const toolsR = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
	commanderRootless({ registerTool: (t: { name: string }) => toolsR.set(t.name, t as never), on: () => {} } as never);
	const cwdR = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-rootless-"));
	const outR = async (name: string, p: object) => (await toolsR.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwdR })).content[0].text;
	// корень фиксируется вызовом инструмента — временным каталогом без .pi/pipeline
	assert.match(await outR("pipeline_status", {}), /Задач нет\./, "rootless: инструменты отвечают как раньше");
	assert.match(await outR("pipeline_agents", {}), /conductor: нет \(очередь стоит/, "rootless: владелец — никто");
	await new Promise((r) => setTimeout(r, 3200)); // тик очереди заведомо успевает произойти
	assert.ok(!fs.existsSync(path.join(cwdR, ".pi", "pipeline")), "rootless: тик не создал .pi/pipeline");
	assert.ok(!fs.existsSync(path.join(cwdR, ".pi", "pipeline", "conductor.lock")), "rootless: лок не пишется без .pi/pipeline");
}

// Обычная сессия в живом проекте: первый тик берёт проект (лок с нашим pid) и эскалирует
// чужую зависшую задачу — это единственное, что сообщает человеку о задачах, оставшихся
// активными после смерти предыдущего conductor'а.
{
	const conductorSpec = "../index.ts?conductor=1";
	const { default: commanderConductor } = (await import(conductorSpec)) as { default: typeof import("../index.ts").default };
	const toolsC = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
	commanderConductor({ registerTool: (t: { name: string }) => toolsC.set(t.name, t as never), on: () => {} } as never);
	const cwdC = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-conductor-"));
	const outC = async (name: string, p: object) => (await toolsC.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwdC })).content[0].text;
	const dir = path.join(cwdC, ".pi", "pipeline", "T-stale");
	fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
	const at = new Date(Date.now() - 120_000).toISOString();
	const stale: TaskState = { id: "T-stale", dir, base_head: null, cwd: cwdC, round: 1, stage: "worker", max_rounds: 3, history: [], agents: { worker: "w1" }, started_at: at, stage_started_at: at };
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(stale));
	assert.match(await outC("pipeline_status", { id: "T-stale" }), /stage=worker/, "conductor: корень зафиксирован вызовом инструмента");
	await new Promise((r) => setTimeout(r, 3200)); // тик очереди заведомо успевает произойти
	assert.equal(readState(cwdC, "T-stale")?.stage, "escalated", "conductor: взятие проекта эскалировало зависшую задачу");
	assert.ok(fs.existsSync(path.join(dir, ".escalate")), "conductor: .escalate-файл записан (zombie-runTask смотрит на него)");
	const lock = JSON.parse(fs.readFileSync(path.join(cwdC, ".pi", "pipeline", "conductor.lock"), "utf8"));
	assert.equal(lock.pid, process.pid, "conductor: лок принадлежит этой сессии");
	// человек видит держателя проекта в выводе, не гадая, из какого окна смотреть
	assert.match(await outC("pipeline_agents", {}), new RegExp(`conductor: ${process.pid} \\(эта сессия\\)`), "conductor: строка владельца в pipeline_agents");
}

// Ниже — последний блок файла: после снятия PI_CMDER_ROLE в finally его инстанс стал бы обычным претендентом на лок, но к этому моменту процесса уже нет.
// Поднятая панель (PI_CMDER_ROLE=agent): расширение грузится, инструменты отвечают
// как раньше, но инстанс никогда не становится conductor'ом — очередь не тикает и
// лок не пишется, даже когда лок пуст и в проекте есть активная задача (тот самый
// дефект: панель хоронит живую задачу стартовым обходом). Свой инстанс commander —
// повторный import со query (обычный кэшируется), env выставлен до создания.
{
	const savedRole = process.env.PI_CMDER_ROLE;
	process.env.PI_CMDER_ROLE = "agent";
	try {
		// specifier в переменной: TS не резолвит query-пути, а jiti/ESMS кэшируют по полному specifier —
		// обычный import("../index.ts") вернулся бы из кэша первым инстансом
		const agentSpec = "../index.ts?agent=1";
		const { default: commanderAgent } = (await import(agentSpec)) as { default: typeof import("../index.ts").default };
		const toolsA = new Map<string, { execute: (id: string, p: never, signal: never, u: never, ctx: { cwd: string }) => Promise<{ content: [{ text: string }] }> }>();
		commanderAgent({ registerTool: (t: { name: string }) => toolsA.set(t.name, t as never), on: () => {} } as never);
		assert.ok(toolsA.has("pipeline_agents") && toolsA.has("pipeline_run"), "agent: инструменты зарегистрированы");
		const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), "commander-tools-agent-"));
		const outA = async (name: string, p: object) => (await toolsA.get(name)!.execute("x", p as never, undefined as never, undefined as never, { cwd: cwdA })).content[0].text;
		// живой проект: активная задача + корень фиксирован вызовом инструмента —
		// тик этого инстанса обязан пройти мимо и очереди, и эскалации
		const dir = path.join(cwdA, ".pi", "pipeline", "T-live");
		fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
		const at = new Date(Date.now() - 120_000).toISOString();
		const live: TaskState = { id: "T-live", dir, base_head: null, cwd: cwdA, round: 1, stage: "worker", max_rounds: 3, history: [], agents: { worker: "w1" }, started_at: at, stage_started_at: at };
		fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(live));
		assert.match(await outA("pipeline_status", { id: "T-live" }), /stage=worker/, "agent: инструменты видят мир как раньше");
		await new Promise((r) => setTimeout(r, 3200)); // тик очереди заведомо успевает произойти
		assert.equal(readState(cwdA, "T-live")?.stage, "worker", "agent: активная задача не эскалирована чужим тиком");
		assert.ok(!fs.existsSync(path.join(cwdA, ".pi", "pipeline", "conductor.lock")), "agent: лок проекта не пишется");
		// чужой владелец в файле -> строка обязана сказать правду, а не «эта сессия»
		fs.writeFileSync(path.join(cwdA, ".pi", "pipeline", "conductor.lock"), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
		assert.match(await outA("pipeline_agents", {}), /conductor: 999999 \(не эта сессия/, "agent: чужой владелец назван чужим");
		// строка есть и не обещает тиканье очереди отсюда (лок не написан — «нет», чужой — «не эта сессия»)
		assert.match(await outA("pipeline_agents", {}), /conductor: .*(не эта сессия|нет)/, "agent: pipeline_agents не обещает тиканье отсюда");
	} finally {
		if (savedRole === undefined) delete process.env.PI_CMDER_ROLE;
		else process.env.PI_CMDER_ROLE = savedRole;
	}
}

// register kind=rpc: spawn-ошибка асинхронна — без проверки регистрация отвечала
// «Bootstrap отправлен» при мёртвом процессе. Несуществующий cwd → ENOENT на child.
{
	const reg = await out("pipeline_register", { name: "r-dead", role: "worker", kind: "rpc", cwd: path.join(cwd, "нет-такого-каталога") });
	assert.match(reg, /rpc-процесс не поднялся/, "register rpc: spawn-ошибка видна сразу, не оптимистичный успех");
	assert.ok(!reg.includes("Bootstrap отправлен"), "register rpc: мёртвый процесс не «зарегистрирован с bootstrap»");
	assert.ok(!loadRegistry(cwd).agents.some((a) => a.name === "r-dead"), "register rpc: несостоявшаяся регистрация не в реестре");
}

console.log("tools: OK");
