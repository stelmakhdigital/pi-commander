/**
 * Снапшоты подагентов: расширение subagents пишет на диск
 * `<sessionDir>/artifacts/<parentId>/<slug>-<id>.activity.json`
 * (`{v:1, childId, seq, ts, agentActive, turnActive, providerActive, toolActive, toolName?}`) —
 * здесь единственное место, которое их читает. pane- и headless-дети пишут их
 * одинаково (subagents v4), поэтому headless-подагенты видны в обзоре так же.
 * Модуль намеренно не импортирует state.ts (cycles) и не печатает: наружу отдаёт
 * строки состояния и флаг `stale`, а что делать с устаревшими — решает вывод.
 * Заодно это единственный долгоживущий уборщик каталога артефактов: у headless-детей
 * рядом лежит растущий `*.launch.sh.log` (stdout/stderr ребёнка), который больше
 * не сносит никто.
 */
import fs from "node:fs";
import path from "node:path";

/** Строка актёра или его подагента для обзора (pipeline_status/pipeline_agents).
 *  `kind`/`transport` несёт сама строка: потребитель нотки фильтрует по ним, а не
 *  по имени — имя актёра может совпасть с именем подагента (`w1/repro`), а реестр
 *  между сборкой строк и фильтром может разгрузиться. */
export type ActorRow = { who: string; doing: string; ageSec: number; stale: boolean; kind: "subagent" | "actor"; transport?: "tmux" | "rpc" | "headless" };

/** Снапшот новее — живой; старше — подагент давно ничего не писал, строка устарела (`stale`). */
export const SNAPSHOT_STALE_MS = 30_000;

/** Снапшоты старше этого уже ничего не рассказывают — уборка снимает файлы. */
export const SNAPSHOT_TTL_MS = 24 * 3_600_000;

interface Snap {
	v?: number;
	ts?: number;
	agentActive?: boolean;
	turnActive?: boolean;
	providerActive?: boolean;
	toolActive?: boolean;
	toolName?: string;
}

/** Строки по всем подагентам каталога сессий, отсортированные по `who`.
 *  Возраст — от переданного `now` (не Date.now): тесты не плывут, часовой зоны нет.
 *  Битый/чужой JSON пропускается молча — обзор не должен ронять pipeline_status. */
export function subagentRows(sessionDir: string, now: number, staleMs = SNAPSHOT_STALE_MS): ActorRow[] {
	const art = path.join(sessionDir, "artifacts");
	let parents: fs.Dirent[];
	try {
		parents = fs.readdirSync(art, { withFileTypes: true });
	} catch {
		return []; // каталога артефактов нет — подагентов ещё не запускали
	}
	const rows: ActorRow[] = [];
	// границы уборки: путь после resolve обязан остаться внутри каталога артефактов —
	// unlink ниже первое деструктивное действие на этих путях
	const artRoot = path.resolve(art) + path.sep;
	for (const p of parents) {
		if (!p.isDirectory()) continue;
		const pdir = path.join(art, p.name);
		let names: string[];
		try {
			names = fs.readdirSync(pdir);
		} catch {
			continue;
		}
		for (const name of names) {
			// уборка трогает только наши файлы: соседние .jsonl (история сессий) живы всегда
			const isSnapshot = name.endsWith(".activity.json");
			// растущий лог headless-ребёнка: не строка обзора, но единственный убираемый
			const isLog = name.endsWith(".launch.sh.log");
			if (!isSnapshot && !isLog) continue;
			const fp = path.join(pdir, name);
			if (!path.resolve(fp).startsWith(artRoot)) continue; // имя вывело за каталог — не трогаем
			try {
				// mtime живого лога двигается каждой записью — под TTL попадает только мёртвый
				if (fs.statSync(fp).mtimeMs < now - SNAPSHOT_TTL_MS) {
					fs.unlinkSync(fp);
					continue;
				}
			} catch {
				continue;
			}
			if (isLog) continue; // свеж — строку обзора из лога не делаем
			let s: Snap;
			try {
				s = JSON.parse(fs.readFileSync(fp, "utf8")) as Snap;
			} catch {
				continue;
			}
			if (!s || typeof s !== "object" || s.v !== 1 || typeof s.ts !== "number" || !Number.isFinite(s.ts)) continue; // ts=1e999 парсится в Infinity — возраст стал бы NaN
			const doing = s.toolActive && s.toolName ? s.toolName : s.providerActive ? "ожидает модели" : s.agentActive || s.turnActive ? "думает" : "пауза";
			rows.push({
				who: name.slice(0, -".activity.json".length),
				doing,
				ageSec: Math.max(0, Math.round((now - s.ts) / 1000)),
				stale: now - s.ts > staleMs,
				kind: "subagent",
			});
		}
		// освободившийся от наших файлов каталог родителя добираем; непустой rmdir сам откажет
		try {
			if (fs.readdirSync(pdir).length === 0) fs.rmdirSync(pdir);
		} catch {}
	}
	rows.sort((a, b) => (a.who < b.who ? -1 : a.who > b.who ? 1 : 0));
	return rows;
}

/** Чем занят rpc-актёр: имя последнего tool-вызова в хвосте самого свежего `.jsonl` каталога
 *  сессий (приём — как `sessionLoopDetect`, но нужен один вызов, а не окно). Возраст — от
 *  ISO-`timestamp` ЗАПИСИ последнего toolCall (в session jsonl v3 метка есть у каждой записи);
 *  любая допись (например, финальный ответ) двигает mtime файла, а не метку toolCall —
 *  по нему возраст был бы враньём. `mtimeMs` файла — fallback, только если у записи метки нет. */
/** Самый свежий `.jsonl` каталога сессий и его хвост (maxBytes с конца). null — каталога или
 *  файлов нет, либо по пути гонка (файл удалили между readdir и open). mtimeMs — fallback для
 *  записей без ISO-`timestamp`. Общая основа «чем занят» и «чем закончился ход»: читают одно и то же. */
function newestSessionTail(sessionDir: string, maxBytes: number): { tail: string; mtimeMs: number } | null {
	let latest: string | null = null;
	let mtimeMs = -1;
	let logNames: string[];
	try {
		logNames = fs.readdirSync(sessionDir);
	} catch {
		return null; // каталога сессий нет — агент ещё не писал лог
	}
	for (const e of logNames) {
		if (!e.endsWith(".jsonl")) continue;
		let m: number;
		try {
			m = fs.statSync(path.join(sessionDir, e)).mtimeMs; // гонка удаления файла стоит одной записи, не всего обзора
		} catch {
			continue;
		}
		if (m > mtimeMs) {
			mtimeMs = m;
			latest = path.join(sessionDir, e);
		}
	}
	if (!latest) return null;
	try {
		const size = fs.statSync(latest).size;
		const start = Math.max(0, size - maxBytes);
		const fd = fs.openSync(latest, "r");
		try {
			const buf = Buffer.alloc(size - start);
			fs.readSync(fd, buf, 0, buf.length, start);
			return { tail: buf.toString("utf8"), mtimeMs };
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return null;
	}
}

export function lastToolFromSession(sessionDir: string, now: number, maxBytes = 262_144): { doing: string; ageSec: number } | null {
	const log = newestSessionTail(sessionDir, maxBytes);
	if (!log) return null;
	const tail = log.tail;
	const mtime = log.mtimeMs;
	let doing: string | null = null;
	let recTs: number | null = null; // метка последней toolCall-записи; null — метки нет, fallback на mtime
	for (const line of tail.split("\n")) {
		if (!line.includes('"toolCall"')) continue;
		try {
			const rec = JSON.parse(line) as { timestamp?: unknown; message?: { content?: unknown } };
			const content = rec.message?.content;
			if (!Array.isArray(content)) continue;
			for (const c of content as Array<{ type?: string; name?: string }>) {
				if (c?.type !== "toolCall" || !c.name) continue;
				doing = c.name; // короткое имя инструмента (спек: «bash», не команда целиком)
				const t = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
				recTs = Number.isFinite(t) ? t : null;
			}
		} catch {
			// хвост мог начаться с середины записи или оборваться посреди неё — предыдущий вызов уже учтён
		}
	}
	if (!doing) return null;
	return { doing, ageSec: Math.max(0, Math.round((now - (recTs ?? mtime)) / 1000)) };
}

/** Участвует ли строка в нотке «после завершения активен»: подагенты — все,
 *  актёры — только rpc с данными в логе (у tmux-хвоста экрана возраста нет). */
export function noteEligible(r: ActorRow): boolean {
	return r.kind === "subagent" || ((r.transport === "rpc" || r.transport === "headless") && r.doing !== "нет данных");
}

/** Терминальные этапы (`state.ts:60`): человек ждёт тишины, а агент может доламывать. */
const TERMINAL_STAGES = new Set(["done", "escalated", "aborted"]);

/** «Задача завершена, а кто-то активен»: одна предупреждающая строка (или null).
 *  Берётся первая по сортировке непросроченная строка; остальные — « и ещё N» при N ≥ 2. */
export function staleDoneNote(stage: string, rows: ActorRow[], staleMs = SNAPSHOT_STALE_MS): string | null {
	if (!TERMINAL_STAGES.has(stage)) return null;
	const active = rows.filter((r) => r.ageSec * 1000 < staleMs);
	if (active.length === 0) return null;
	active.sort((a, b) => (a.who < b.who ? -1 : a.who > b.who ? 1 : 0));
	const r = active[0];
	const rest = active.length - 1;
	return `⚠ после завершения активен: ${r.who} · ${r.doing} (${r.ageSec} с назад)` + (rest >= 2 ? ` и ещё ${rest}` : "");
}

/** Чем закончился последний ход агента. У tmux-агента нет события `agent_settled`, и молчание
 *  «агент жив, панель жива, а финального done-файла не будет никогда» видно только отсюда:
 *  смотрим ПОСЛЕДНЮЮ запись журнала сессий. Ассистент с `stopReason` ≠ `toolUse` — ход завершён
 *  (возраст от ISO-`timestamp` записи, `mtimeMs` файла — fallback); `toolResult`, пользовательское
 *  сообщение или `toolUse` — ход идёт; последняя строка не разбирается (пишется прямо сейчас) —
 *  тоже «идёт». null — журнала нет / читать нечего / ход идёт (не судим).
 *  `stopReason: "length"` — ход обрезало лимитом вывода (агент замолкает посреди плана),
 *  `"error"` — упал (сеть, лимит провайдера). Отрицательный возраст (метка из будущего) = 0:
 *  считаем свежим, ложного простоя не заводим. */
export function turnState(sessionDir: string, now: number, maxBytes = 65_536): { agoMs: number; stopReason: string } | null {
	const log = newestSessionTail(sessionDir, maxBytes);
	if (!log) return null;
	const body = log.tail.split("\n").filter((l) => l.trim() !== "");
	let rec: { timestamp?: unknown; message?: { role?: unknown; stopReason?: unknown } } | null = null;
	for (let i = body.length - 1; i >= 0; i--) {
		let r: { type?: unknown; timestamp?: unknown; message?: { role?: unknown; stopReason?: unknown } };
		try {
			r = JSON.parse(body[i]);
		} catch {
			// САМАЯ последняя строка не дописана — ход пишут сейчас. Битая строка глубже в хвосте —
			// обрезанный край чтения (хвост начинается с середины записи), идём дальше.
			if (i === body.length - 1) return null;
			continue;
		}
		// Служебные записи (context_edit, model_change, …) дописываются ПОСЛЕ ассистента и ход не
		// продолжают. Требовать «последняя строка = message» означало ослепнуть на живом прогоне:
		// model_change после упавшего хода выключил детект, и эскалация не пришла вовсе.
		if (r?.type !== "message") continue;
		rec = r;
		break;
	}
	if (!rec) return null;
	const m = rec.message;
	if (!m || m.role !== "assistant") return null; // toolResult / реплику пользователя не считаем концом хода
	const reason = typeof m.stopReason === "string" ? m.stopReason : "";
	if (reason === "" || reason === "toolUse") return null; // ещё работает
	const t = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
	return { agoMs: Math.max(0, now - (Number.isFinite(t) ? t : log.mtimeMs)), stopReason: reason };
}
