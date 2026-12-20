/** E2E sliced-режима: decompose → 2 slice-воркера параллельно в worktrees → merge → planner∥judge → pass. Запуск: npm run test:e2e:slices */
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTask, type Agent, type TaskState } from "../state.ts";
import { sliceBranch } from "../git.ts";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "commander-slices-"));
const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
g("init", "-q", "-b", "main");
g("config", "user.email", "t@t");
g("config", "user.name", "t");
fs.writeFileSync(path.join(repo, "base.txt"), "base");
g("add", "-A");
g("commit", "-q", "-m", "base");
const head = g("rev-parse", "HEAD").trim();

const dir = path.join(repo, ".pi", "pipeline", "T-slices");
fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });

const task: TaskState = {
	id: "T-slices", dir, base_head: head, cwd: repo, round: 1, stage: "worker", max_rounds: 3,
	history: [], agents: { worker: "w", planner: "p", judge: "j" }, mode: "sliced", slice_count: 2, started_at: "",
};

const agents: Agent[] = [
	{ name: "w", role: "worker", surface: { kind: "rpc" } , registeredAt: null },
	{ name: "p", role: "planner", surface: { kind: "tmux", target: "%2" } , registeredAt: null },
	{ name: "j", role: "judge", surface: { kind: "tmux", target: "%3" } , registeredAt: null },
];

const killed: string[] = [];
const briefPath = (line: string) => line.match(/Прочитай (\S+)/)![1];

// Фейковые агенты: decompose → slices.json; slice-воркер пишет код в свой worktree (путь из brief) + done; judge → pass.
const sendTo = (a: Agent, line: string) => {
	const bf = briefPath(line);
	const rd = path.dirname(bf);
	const content = fs.readFileSync(bf, "utf8");
	if (line.includes("brief-decompose")) {
		fs.writeFileSync(path.join(rd, "slices.json"), JSON.stringify([
			{ name: "sa", scope: "sa.txt", brief: "Создай sa.txt" },
			{ name: "sb", scope: "sb.txt", brief: "Создай sb.txt" },
		]));
		fs.writeFileSync(path.join(rd, "done-decompose"), "");
	} else if (line.includes("brief-slice")) {
		const wt = content.match(/Каталог работы \(git worktree\): (.+)\n/)![1];
		const name = content.match(/Твой слайс: (\S+) —/)![1];
		fs.writeFileSync(path.join(wt, `${name}.txt`), name);
		fs.writeFileSync(path.join(rd, "worker-report.md"), "# slice report\n");
		fs.writeFileSync(path.join(rd, "done-worker"), "");
	} else if (line.includes("brief-planner")) {
		fs.writeFileSync(path.join(rd, "planner-decision.md"), "# planner\n");
		fs.writeFileSync(path.join(rd, "done-planner"), "");
	} else if (line.includes("brief-judge")) {
		fs.writeFileSync(path.join(rd, "judge-verdict.json"), JSON.stringify({ verdict: "pass", issues: [] }));
		fs.writeFileSync(path.join(rd, "done-judge"), "");
	}
};

await runTask(task, {
	agents,
	sendTo,
	alive: () => true,
	notify: () => {},
	spawnSliceWorker: async (_t, s) => ({ name: `${task.id}/${s.name}`, role: "worker", surface: { kind: "rpc" } , registeredAt: null }),
	killAgent: (a) => killed.push(a.name),
});

assert.equal(task.stage, "done", `stage=${task.stage}: ${task.notes}`);
assert.equal(task.history[0].verdict, "pass", "judge pass за 1 раунд");
assert.ok(fs.existsSync(path.join(repo, "sa.txt")) && fs.existsSync(path.join(repo, "sb.txt")), "код слайсов merge-нут в основное дерево");
assert.ok(!fs.existsSync(path.join(dir, "worktrees", "sa")), "worktrees почищены");
assert.ok(!g("branch", "--format=%(refname:short)").includes("pipeline/"), "slice-ветки удалены");
assert.equal(killed.length, 2, "slice-агенты убиты");

// Повтор fan-out после эскалации: worktrees и ветки слайсов намеренно остаются на
// диске (незамержённую работу мог хотеть посмотреть человек) — второй заезд обязан
// переиспользовать существующий worktree того же слайса того же раунда, а не упасть
// на «worktree add: already exists» (git здесь настоящий — повторный add бросил бы).
{
	const dir2 = path.join(repo, ".pi", "pipeline", "T-retry");
	fs.mkdirSync(path.join(dir2, "round-1"), { recursive: true });
	const t2: TaskState = { ...task, id: "T-retry", dir: dir2, base_head: g("rev-parse", "HEAD").trim(), stage: "worker", round: 1, history: [] };
	// «остатки» первого заезда: настоящие worktree + ветка тех же имён того же раунда
	for (const s of ["sa", "sb"]) g("worktree", "add", "-q", path.join(dir2, "worktrees", s), "-b", sliceBranch("T-retry", 1, s), t2.base_head!);
	await runTask(t2, {
		agents,
		sendTo,
		alive: () => true,
		notify: () => {},
		spawnSliceWorker: async (_t, s) => ({ name: `${t2.id}/${s.name}`, role: "worker", surface: { kind: "rpc" } , registeredAt: null }),
		killAgent: (a) => killed.push(a.name),
	});
	assert.equal(t2.stage, "done", `повтор fan-out: stage=${t2.stage}: ${t2.notes}`);
	assert.ok(fs.existsSync(path.join(repo, "sa.txt")) && fs.existsSync(path.join(repo, "sb.txt")), "повтор fan-out: слайсы смёржены в основное дерево");
	assert.ok(!fs.existsSync(path.join(dir2, "worktrees", "sa")), "повтор fan-out: переиспользованные worktrees убраны по pass");
}

// Провал слайса человеком: раньше в эскалацию уходил сырой reason («слайс sa: dead»).
// Тексты причин общие с обычным worker-путём (stageFailText).
{
	const dir3 = path.join(repo, ".pi", "pipeline", "T-sfail");
	fs.mkdirSync(path.join(dir3, "round-1"), { recursive: true });
	const t3: TaskState = { ...task, id: "T-sfail", dir: dir3, base_head: g("rev-parse", "HEAD").trim(), stage: "worker", round: 1, history: [] };
	const sendTo3 = (a: Agent, line: string) => {
		const bf = briefPath(line);
		const rd = path.dirname(bf);
		if (line.includes("brief-decompose")) {
			fs.writeFileSync(path.join(rd, "slices.json"), JSON.stringify([{ name: "sa", scope: "sa.txt", brief: "x" }, { name: "sb", scope: "sb.txt", brief: "x" }]));
			fs.writeFileSync(path.join(rd, "done-decompose"), "");
		}
		// slice-воркеры финальный шаг не делают: они «мёртвые» по alive ниже
	};
	await runTask(t3, {
		agents,
		sendTo: sendTo3,
		alive: (a) => a.role !== "worker", // и основной worker, и slice-агенты — мертвы
		notify: () => {},
		spawnSliceWorker: async (_t, s) => ({ name: `${t3.id}/${s.name}`, role: "worker", surface: { kind: "rpc" } , registeredAt: null }),
		killAgent: () => {},
	});
	assert.equal(t3.stage, "escalated", `провал слайса: stage=${t3.stage}`);
	assert.ok(t3.notes!.includes("мёртв (панель/процесс пропал)"), `причина человеческим текстом: ${t3.notes}`);
	assert.ok(!/: dead\b/.test(t3.notes!), `сырого reason-токена нет: ${t3.notes}`);
}
console.log("e2e-slices: OK");
