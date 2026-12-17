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
import { readState, type TaskState } from "../state.ts";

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
		return { name, role: role as "worker" | "planner" | "judge", surface: { kind: "tmux" as const, target: "%nope" } };
	}),
});
mk("T-a", "worker");
mk("T-q", "queued");
mk("T-d", "done");

const status = await out("pipeline_status", {});
assert.ok(status.includes("T-a: stage=worker") && status.includes("мин в этапе"), "status: активная задача с возрастом этапа");
assert.ok(status.includes("round 1: revise (1 issues)"), "status: история вердиктов");
assert.ok(status.includes("T-q") && status.includes("ждёт: w1: T-a"), "status: очередь видит, какого агента ждёт");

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
	saveRegistry(cwd2, { agents: [{ name: "d1", role: "worker", surface: { kind: "tmux", target: "%nope" } }] });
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
			{ name: "d3", role: "worker", surface: { kind: "tmux", target: "%nope" } },
			{ name: "r3", role: "planner", surface: { kind: "rpc", cwd: cwd3 } },
		],
	});
	const r3 = await out3("pipeline_remove", { dead: true });
	assert.ok(r3.includes("удалён: d3"), "remove dead=true: мёртвая панель удалена");
	assert.ok(r3.includes("не тронуты") && r3.includes("r3"), "remove dead=true: спящий rpc назван нетронутым");
	assert.ok(loadRegistry(cwd3).agents.some((a) => a.name === "r3"), "remove dead=true: запись спящего rpc цела");
}

console.log("tools: OK");
