import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { CommanderSupervisor } = jiti("../supervisor.ts");
const root = mkdtempSync(join(tmpdir(), "commander-supervisor-"));
const sent = [];
const records = new Map();
let lastSpawnOptions;

const fake = {
	async spawn(options) {
		lastSpawnOptions = options;
		const sessionDir = options.sessionDir ?? join(root, "default-sessions", options.id);
		const handle = {
			id: options.id,
			name: options.name,
			transport: options.transport,
			taskId: options.taskId,
			parentId: options.parentId,
			role: options.role,
			sessionFile: join(sessionDir, "session.jsonl"),
			sessionDir,
			pid: 4242,
			surface: options.transport === "tmux" ? "%77" : "rpc pid=4242",
			transport: options.transport,
			createdAt: new Date().toISOString(),
		};
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(handle.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [] } }) + "\n");
		records.set(handle.id, { ...handle, state: "ready", queueLength: 0 });
		return handle;
	},
	async status(id) {
		return records.get(id);
	},
	async list(taskId) {
		return [...records.values()].filter((item) => !taskId || item.taskId === taskId);
	},
	async send(id, text, behavior) {
		sent.push({ id, text, behavior });
		const current = records.get(id);
		if (current) current.state = "running";
		return "started";
	},
	async abort() {},
	async kill(id) {
		const current = records.get(id);
		if (current) current.state = "dead";
	},
	async close() {},
};

try {
	const supervisor = new CommanderSupervisor({ cwd: root, supervisor: fake });
	const agent = { name: "worker-a", role: "worker", surface: { kind: "rpc", model: "1cat/mistral-5-nano" }, registeredAt: null };
	await supervisor.ensure(agent, root);
	assert.equal(lastSpawnOptions.model, "1cat/mistral-5-nano", "ensure forwards the agent model to RPC spawn");
	assert.ok(agent.surface.instanceId, "ensure assigns a stable instance ID");
	assert.equal(supervisor.alive(agent), true, "ready RPC agent is alive");
	await supervisor.sendTo(agent, "brief");
	assert.equal(sent.at(-1).behavior, "followUp", "Commander uses followUp by default");
	assert.equal(supervisor.agentError(agent), null);

	const task = { id: "T-1", dir: join(root, "T-1") };
	const sliceAgent = await supervisor.spawnSliceWorker(task, { name: "a", scope: "a/", brief: "do a" }, join(root, "wt-a"), "model-x");
	assert.equal(sliceAgent.name, "T-1/a");
	assert.equal(sliceAgent.surface.taskId, undefined, "task metadata stays in the instance record");
	assert.equal(sliceAgent.surface.instanceId.startsWith("slice-"), true);
	assert.equal(sliceAgent.surface.sessionDir, join(task.dir, "sessions", "a"));
	await supervisor.sendTo(sliceAgent, "slice brief");
	assert.equal(sent.at(-1).id, sliceAgent.surface.instanceId);
	const tmuxSlice = await supervisor.spawnSliceWorker(task, { name: "b", scope: "b/", brief: "do b" }, join(root, "wt-b"), undefined, "tmux");
	assert.equal(tmuxSlice.surface.kind, "tmux", "sliced adapter supports persistent tmux workers");
	assert.equal(tmuxSlice.surface.target, "%77", "tmux slice uses the supervisor pane surface");
	assert.equal(supervisor.alive(tmuxSlice), true, "active tmux slice uses supervisor liveness");
	await supervisor.sendTo(tmuxSlice, "tmux brief");
	assert.equal(sent.at(-1).id, tmuxSlice.surface.instanceId, "tmux follow-up goes through the shared supervisor");
	const headless = await supervisor.spawnAgent({ name: "oneshot", task: "one shot", transport: "headless", cwd: root, taskId: "T-1" });
	assert.equal(headless.surface.kind, "headless", "one-shot headless agent has its own surface");
	const inventory = await supervisor.listAgents("T-1");
	assert.ok(inventory.some((item) => item.id === headless.surface.instanceId && item.transport === "headless"), "persistent inventory includes headless instances");
	await supervisor.killAgent(headless);
	assert.equal(supervisor.alive(headless), false, "headless kill updates liveness cache");
	await supervisor.killAgent(tmuxSlice);
	assert.equal(supervisor.alive(tmuxSlice), false, "tmux kill updates liveness cache");

	await supervisor.killAgent(agent);
	assert.equal(supervisor.alive(agent), false, "kill updates synchronous liveness cache");

	records.get(agent.surface.instanceId).state = "ready";
	const recovered = new CommanderSupervisor({ cwd: root, supervisor: fake });
	await assert.rejects(recovered.ensure(agent, root), /explicit resume/, "recovery never silently duplicates a live RPC process");
	console.log("commander supervisor: OK");
} finally {
	rmSync(root, { recursive: true, force: true });
}
