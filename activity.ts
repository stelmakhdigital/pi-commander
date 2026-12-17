/**
 * Снапшоты подагентов: расширение subagents пишет на диск
 * `<sessionDir>/artifacts/<parentId>/<slug>-<id>.activity.json`
 * (`{v:1, childId, seq, ts, agentActive, turnActive, providerActive, toolActive, toolName?}`) —
 * здесь единственное место, которое их читает. Модуль намеренно не импортирует
 * state.ts (cycles) и не печатает: наружу отдаёт строки состояния и флаг `stale`,
 * а что делать с устаревшими — решает вывод.
 */
import fs from "node:fs";
import path from "node:path";

/** Строка одного подагента для обзора (pipeline_status/pipeline_agents). */
export type ActorRow = { who: string; doing: string; ageSec: number; stale: boolean; kind: "subagent" };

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
			if (!name.endsWith(".activity.json")) continue;
			const fp = path.join(pdir, name);
			try {
				if (fs.statSync(fp).mtimeMs < now - SNAPSHOT_TTL_MS) {
					fs.unlinkSync(fp);
					continue;
				}
			} catch {
				continue;
			}
			let s: Snap;
			try {
				s = JSON.parse(fs.readFileSync(fp, "utf8")) as Snap;
			} catch {
				continue;
			}
			if (!s || typeof s !== "object" || s.v !== 1 || typeof s.ts !== "number") continue;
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
