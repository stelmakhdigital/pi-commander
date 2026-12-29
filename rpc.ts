/**
 * RPC-агент: `pi --mode rpc` как дочерний процесс conductor'а.
 * Протокол: JSONL на stdin (команды) / stdout (response + события).
 * Done-контракт тот же (done-файлы), agent_settled — только для health.
 * Сессия — в собственном --session-dir (иначе --continue взял бы чужую
 * последнюю сессию проекта). При раннем сходе с --continue — один рестарт без него.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

/**
 * JSONL-фрейминг stdout (rpc.md: читать stdout потоком байт и резать только по LF).
 * Запись может прийти разрезанной по chunk'ам и посреди UTF-8-символа (русский текст
 * в событиях) — chunk.toString().split('\n') терял такие записи, в т.ч. agent_settled,
 * на который смотрит watchdog. readline режет ещё и по U+2028/U+2029 (валидны внутри
 * JSON-строк), поэтому буфер свой.
 */
export class LineBuffer {
	private rest = "";
	private dec = new StringDecoder("utf8");
	push(chunk: Buffer): string[] {
		const lines = (this.rest + this.dec.write(chunk)).split("\n");
		this.rest = lines.pop() ?? "";
		return lines.filter((l) => l.trim());
	}
}

export interface RpcAgentOptions {
	cwd: string;
	model?: string;
	/** Каталог сессий агента (изолирует --continue от других сессий проекта). */
	sessionDir?: string;
	/** Продолжить последнюю сессию агента (память о прошлых задачах). */
	resume?: boolean;
}

/** Отказ транспорта по кадру stdout: response с success:false; пустой текст ошибки
 *  тоже отказ (`||`, а не `??`). Не-отказ — null. */
export const responseError = (rec: { type?: unknown; success?: unknown; error?: unknown }): string | null =>
	rec.type === "response" && rec.success === false ? (rec.error as string) || "rpc error" : null;

/** Окружение rpc-ребёнка: PI_CMDER_ROLE=agent — процесс поднят conductor'ом и на лок
 *  проекта не претендует (спека «Право претендовать»). База по умолчанию — процессное
 *  окружение целиком: spawn с env заменяет его полностью, PATH без базы не переживёт.
 *  Экспортировано: тест дотягивается без запуска процесса. */
export const rpcEnv = (base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({ ...base, PI_CMDER_ROLE: "agent" });

export class RpcAgent {
	alive = true;
	/** Отказ транспорта (response success:false / процесс не запустился) — валит этап;
	 *  обнуляется при каждом prompt(). Штатный вывод pi в stderr сюда НЕ попадает. */
	lastError: string | null = null;
	/** Диагностический хвост stderr pi (последние 200 символов): предупреждения там
	 *  штатные, этап не валит — вставшего после warning'а агента ловят settled-детект
	 *  watchdog'а и пробка живости. */
	lastStderr: string | null = null;
	lastSettledAt: string | null = null;
	private proc!: ChildProcess;
	private seq = 0;
	private startedAt = 0;
	private retried = false;
	/** kill() был — не оживать (иначе session_shutdown родит сироту вместо уборки). */
	private killed = false;
	private opts: RpcAgentOptions;

	constructor(opts: RpcAgentOptions) {
		this.opts = opts;
		this.spawnProc();
	}

	private spawnProc(): void {
		const args = ["--mode", "rpc"];
		if (this.opts.sessionDir) args.push("--session-dir", this.opts.sessionDir);
		if (this.opts.resume) args.push("--continue");
		if (this.opts.model) args.push("--model", this.opts.model);
		this.startedAt = Date.now();
		this.proc = spawn("pi", args, { cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: rpcEnv() });
		// после смерти ребёнка stream'ы дают асинхронный 'error' (EPIPE); без слушателя
		// это uncaught exception, который роняет процесс conductor'а
		for (const s of [this.proc.stdin, this.proc.stdout, this.proc.stderr]) s?.on("error", () => {});
		const frames = new LineBuffer();
		this.proc.stdout?.on("data", (chunk: Buffer) => {
			for (const l of frames.push(chunk)) {
				try {
					const rec = JSON.parse(l);
					if (rec.type === "agent_settled") this.lastSettledAt = new Date().toISOString();
					const te = responseError(rec);
					if (te) this.lastError = te;
				} catch {
					// не наш формат — пропускаем (stdout должен только сливаться)
				}
			}
		});
		this.proc.stderr?.on("data", (chunk: Buffer) => {
			const s = chunk.toString().trim();
			if (s) this.lastStderr = s.slice(-200); // диагностика, не триггер этапа
		});
		this.proc.on("exit", (code) => {
			this.alive = false;
			// Ранний сход с --continue (вероятно, сессий ещё не было) — один рестарт без resume.
			if (code !== 0 && !this.killed && this.opts.resume && !this.retried && Date.now() - this.startedAt < 5000) {
				this.retried = true;
				this.opts = { ...this.opts, resume: false };
				this.alive = true;
				this.spawnProc();
			}
		});
		this.proc.on("error", (e) => {
			this.alive = false;
			this.lastError = e.message;
		});
	}

	/** Отправить сообщение (аналог send-keys для tmux). Можно и многострочное.
	 * followUp по умолчанию: следующий pipeline-brief не падает, если предыдущий
	 * bootstrap ещё streaming — RPC ставит его в очередь вместо ошибки. */
	prompt(text: string, streamingBehavior: "steer" | "followUp" = "followUp"): void {
		if (!this.alive) throw new Error("rpc agent dead");
		// Новый промпт — ошибка прошлого запуска не должна валить текущий этап
		// (спека: порог — ошибка после начала этапа).
		this.lastError = null;
		// Новый prompt — предыдущий «turn завершён» больше ничего не значит: без сброса
		// watchdog считал бы settled со времени прошлого ответа и нюдж ушёл бы сразу.
		this.lastSettledAt = null;
		const id = `cmd-${++this.seq}`;
		this.proc.stdin?.write(JSON.stringify({ id, type: "prompt", message: text, streamingBehavior }) + "\n");
	}

	kill(): void {
		this.killed = true;
		try {
			this.proc.kill("SIGTERM"); // pi: orderly shutdown
			// завис при уборке — второй сигнал, pi выходит сразу (rpc.md). Мёртвый pid — no-op.
			const t = setTimeout(() => {
				if (this.alive) {
					try {
						this.proc.kill("SIGKILL");
					} catch {}
				}
			}, 5000);
			t.unref();
		} catch {}
	}
}
