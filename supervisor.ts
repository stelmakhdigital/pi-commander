import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSubagentSupervisor } from "pi-extensions/extensions/subagents/supervisor.ts";
import type { AgentHandle, AgentStatus, SubagentSupervisor } from "pi-extensions/extensions/subagents/supervisor.ts";
import { PIPELINE_DIR, type Agent, type Slice, type TaskState } from "./state.ts";

export interface SpawnAgentRequest {
	id?: string;
	name: string;
	task: string;
	transport: "tmux" | "headless";
	cwd: string;
	taskId?: string;
	parentId?: string;
	role?: Agent["role"];
	sessionDir?: string;
	pane?: string;
}

export interface CommanderSupervisorOptions {
	cwd: string;
	pi?: ExtensionAPI;
	ctx?: ExtensionContext;
	/** Test seam; production uses the public pi-extensions supervisor. */
	supervisor?: SubagentSupervisor;
}

const hash = (value: string): string => createHash("sha1").update(value).digest("hex").slice(0, 16);

/** Connects Commander's AgentPool to the shared supervisor without changing
 * synchronous liveness/error checks: status is cached after every async transition. */
export class CommanderSupervisor {
	private readonly supervisor: SubagentSupervisor;
	private readonly statuses = new Map<string, AgentStatus>();
	private readonly active = new Set<string>();

	constructor(private readonly options: CommanderSupervisorOptions) {
		this.supervisor = options.supervisor ?? createSubagentSupervisor({ cwd: options.cwd, pi: options.pi, ctx: options.ctx });
	}

	private instanceId(agent: Agent): string {
		if (agent.surface.instanceId) return agent.surface.instanceId;
		for (const status of this.statuses.values()) if (status.name === agent.name) return status.id;
		const cwd = agent.surface.kind === "rpc" ? agent.surface.cwd ?? this.options.cwd : this.options.cwd;
		return `rpc-${hash(`${this.options.cwd}\0${agent.name}\0${cwd}`)}`;
	}

	private assign(agent: Agent, handle: AgentHandle): void {
		if (agent.surface.kind !== "rpc") return;
		agent.surface.instanceId = handle.id;
		agent.surface.sessionDir = handle.sessionDir;
		agent.surface.sessionFile = handle.sessionFile;
		agent.surface.pid = handle.pid;
	}

	private remember(status: AgentStatus | undefined): void {
		if (status) this.statuses.set(status.id, status);
	}

	async ensure(agent: Agent, cwd: string): Promise<void> {
		if (agent.surface.kind !== "rpc") return;
		const id = this.instanceId(agent);
		const existing = await this.supervisor.status(id) ?? this.statuses.get(id);
		if (existing && existing.state !== "dead") {
			if (!this.active.has(id))
				throw new Error(`RPC agent ${agent.name} requires explicit resume/re-registration; refusing to duplicate its process`);
			this.remember(existing);
			this.assign(agent, existing);
			return;
		}
		const sessionDir = agent.surface.sessionDir ?? join(PIPELINE_DIR(cwd), "rpc", agent.name, "sessions");
		const handle = await this.supervisor.spawn({
			id,
			name: agent.name,
			task: "",
			transport: "rpc",
			cwd: agent.surface.cwd ?? cwd,
			model: agent.surface.model,
			persistent: true,
			sessionDir,
			taskId: agent.task,
			role: agent.role,
		});
		this.active.add(id);
		this.assign(agent, handle);
		this.remember(await this.supervisor.status(id));
	}

	async spawnAgent(request: SpawnAgentRequest): Promise<Agent> {
		const id = request.id ?? `spawn-${hash(`${request.taskId ?? ""}\0${request.name}\0${request.cwd}`)}`;
		const handle = await this.supervisor.spawn({
			id,
			name: request.name,
			task: request.task,
			transport: request.transport,
			cwd: request.cwd,
			persistent: request.transport === "tmux",
			sessionDir: request.sessionDir,
			pane: request.pane,
			taskId: request.taskId,
			parentId: request.parentId,
			role: request.role,
		});
		this.active.add(handle.id);
		this.remember(await this.supervisor.status(handle.id));
		const metadata = {
			instanceId: handle.id,
			sessionDir: handle.sessionDir,
			sessionFile: handle.sessionFile,
			pid: handle.pid,
		};
		return {
			name: handle.name,
			role: request.role ?? "worker",
			surface: request.transport === "tmux"
				? { kind: "tmux", target: handle.surface ?? "", ...metadata }
				: { kind: "headless", cwd: request.cwd, ...metadata },
			registeredAt: handle.createdAt,
			task: request.taskId,
			parent: request.parentId,
		};
	}

	alive(agent: Agent): boolean {
		const id = this.instanceId(agent);
		if (this.active.has(id)) void this.supervisor.status(id).then((status) => this.remember(status)).catch(() => {});
		if (agent.surface.kind === "tmux" && agent.surface.instanceId) {
			const status = this.statuses.get(id);
			return !!status && status.state !== "dead";
		}
		if (agent.surface.kind === "headless") {
			const status = this.statuses.get(id);
			return !!status && !["dead", "done", "error"].includes(status.state);
		}
		if (agent.surface.kind !== "rpc") return true;
		const status = this.statuses.get(id);
		return !!status && status.state !== "dead";
	}

	isActive(agent: Agent): boolean {
		return (agent.surface.kind === "rpc" || agent.surface.kind === "tmux") && this.active.has(this.instanceId(agent));
	}

	async listAgents(taskId?: string): Promise<AgentStatus[]> {
		const remote = await this.supervisor.list(taskId);
		for (const status of remote) this.statuses.set(status.id, status);
		return [...this.statuses.values()].filter((status) => !taskId || status.taskId === taskId);
	}

	agentsForTask(taskId: string): Agent[] {
		return [...this.statuses.values()]
			.filter((status) => status.taskId === taskId && status.transport !== "headless")
			.map((status) => ({
				name: status.name,
				role: (status.role ?? "worker") as Agent["role"],
				surface: status.transport === "rpc"
					? {
						kind: "rpc" as const,
						cwd: this.options.cwd,
						instanceId: status.id,
						sessionDir: status.sessionDir,
						sessionFile: status.sessionFile,
						pid: status.pid,
					}
					: {
						kind: "tmux" as const,
						target: status.surface ?? "",
						instanceId: status.id,
						sessionDir: status.sessionDir,
						sessionFile: status.sessionFile,
						pid: status.pid,
					},
				registeredAt: status.createdAt,
				task: taskId,
			}));
	}

	async sendTo(agent: Agent, line: string): Promise<void> {
		if (agent.surface.kind === "headless") throw new Error("headless agents are one-shot; use rpc or tmux for follow-up messages");
		if (agent.surface.kind !== "rpc" && agent.surface.kind !== "tmux") throw new Error("supervisor adapter only sends to RPC/tmux agents");
		const id = this.instanceId(agent);
		if (!this.active.has(id)) throw new Error(`agent ${agent.name} is not active; explicit resume required`);
		try {
			await this.supervisor.send(id, line, "followUp");
		} catch (error) {
			this.remember(await this.supervisor.status(id).catch(() => undefined));
			throw error;
		}
		this.remember(await this.supervisor.status(id));
	}

	async killAgent(agent: Agent): Promise<void> {
		if (agent.surface.kind !== "rpc" && agent.surface.kind !== "tmux" && agent.surface.kind !== "headless") return;
		const id = this.instanceId(agent);
		try {
			if (this.active.has(id)) await this.supervisor.kill(id);
		} catch {
			// Cleanup is best-effort; the persisted record is still marked dead below.
		}
		this.active.delete(id);
		const status = await this.supervisor.status(id).catch(() => undefined);
		const previous = this.statuses.get(id);
		this.remember(status ?? (previous ? { ...previous, state: "dead" as const } : undefined));
	}

	agentError(agent: Agent): string | null {
		if (agent.surface.kind === "tmux") return null;
		return this.statuses.get(this.instanceId(agent))?.error ?? null;
	}

	settledAgo(agent: Agent): number | null {
		if (agent.surface.kind !== "rpc") return null;
		const settled = this.statuses.get(this.instanceId(agent))?.lastSettledAt;
		return settled ? Math.max(0, Date.now() - Date.parse(settled)) : null;
	}

	sessionDir(agent: Agent): string {
		if (agent.surface.sessionDir) return agent.surface.sessionDir;
		if (agent.surface.kind === "rpc") return join(PIPELINE_DIR(this.options.cwd), "rpc", agent.name, "sessions");
		return join(PIPELINE_DIR(this.options.cwd), "agents", agent.name, "sessions");
	}

	async spawnSliceWorker(task: TaskState, slice: Slice, worktree: string, model?: string, transport: "rpc" | "tmux" = "rpc"): Promise<Agent> {
		const name = `${task.id}/${slice.name}`;
		const id = `slice-${hash(`${task.id}\0${slice.name}\0${worktree}`)}`;
		const sessionDir = join(task.dir, "sessions", slice.name);
		const handle = await this.supervisor.spawn({
			id,
			name,
			task: "Ожидай следующий pipeline-бриф.",
			transport,
			cwd: worktree,
			model,
			persistent: true,
			sessionDir,
			taskId: task.id,
			role: "worker",
		});
		this.active.add(id);
		this.remember(await this.supervisor.status(id));
		const agent: Agent = {
			name,
			role: "worker",
			surface: transport === "rpc"
				? {
					kind: "rpc" as const,
					model,
					cwd: worktree,
					instanceId: id,
					sessionDir,
					sessionFile: handle.sessionFile,
					pid: handle.pid,
				}
				: {
					kind: "tmux" as const,
					target: handle.surface ?? "",
					instanceId: id,
					sessionDir: handle.sessionDir,
					sessionFile: handle.sessionFile,
					pid: handle.pid,
				},
			registeredAt: null,
			task: task.id,
		};
		await this.waitForBootstrap(agent);
		return agent;
	}

	private hasAssistantStop(file: string): boolean {
		if (!existsSync(file)) return false;
		try {
			return readFileSync(file, "utf8").split("\n").some((line) => {
				if (!line.trim()) return false;
				const event = JSON.parse(line);
				return event.type === "message" && event.message?.role === "assistant" && event.message.stopReason === "stop";
			});
		} catch {
			return false;
		}
	}

	async waitForBootstrap(agent: Agent): Promise<void> {
		const id = this.instanceId(agent);
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const status = await this.supervisor.status(id);
			this.remember(status);
			if (agent.surface.sessionFile && this.hasAssistantStop(agent.surface.sessionFile)) return;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error(`agent ${agent.name} bootstrap did not settle`);
	}

	async close(): Promise<void> {
		await this.supervisor.close();
		this.active.clear();
	}
}

export function createCommanderSupervisor(options: CommanderSupervisorOptions): CommanderSupervisor {
	return new CommanderSupervisor(options);
}
