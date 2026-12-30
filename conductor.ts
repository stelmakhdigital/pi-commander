/**
 * Выбор conductor'а: файл-лок `PIPELINE_DIR(root)/conductor.lock` с сердцем.
 * В проекте тикает ровно один инстанс расширения (очередь, watchdog,
 * эскалации); остальные — наблюдатели. Освобождения нет: смерть владельца
 * видна по мёртвому pid, зависшего выбивает порог сердца.
 * Порядок проверок в tryHold задан спеком и менять его нельзя.
 */
import fs from "node:fs";
import path from "node:path";
import { PIPELINE_DIR } from "./state.ts";

/** Порог сердца: живее — но не пишущий — conductor выбивается через столько. */
export const HEARTBEAT_MS = 30_000;

export type Hold = { held: boolean; took: boolean; from?: "fresh" | "dead" | "stale" };

export interface ConductorGate {
	tryHold(): Hold;
	heldNow(): boolean;
	owner(): { pid: number; at: string } | null;
}

/** Лок живёт рядом с остальным состоянием: PI_PIPELINE_DIR уносит и его. Иначе при
 *  вынесенном состоянии лок остался бы в проекте (и его стирало бы обновлением пакета —
 *  а это краткое окно, когда второй conductor может взять очередь себе). */
export const conductorLockFile = (root: string): string => path.join(PIPELINE_DIR(root), "conductor.lock");

/** Только прочитать лок, без побочных эффектов; битый/отсутствующий → null. */
export function conductorOwner(root: string): { pid: number; at: string } | null {
	const raw = readLock(conductorLockFile(root));
	// Расхождение с tryHold осознанно: лок с нечитаемым `at` здесь — владелец (строка полезна человеку), а tryHold считает такое сердце протухшим.
	return raw && typeof raw.pid === "number" && typeof raw.at === "string" ? { pid: raw.pid, at: raw.at } : null;
}

/** Поднятый conductor'ом процесс (панель, rpc-ребёнок) — на лок не претендует. */
export const agentSession = (): boolean => process.env.PI_CMDER_ROLE === "agent";

const readLock = (file: string): { pid?: unknown; at?: unknown } | null => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
};

// Атомарная запись локи: writeFileSync = truncate + запись, конкурентный читатель
// в этом окне видит пустой файл и выбивает живого владельца как мёртвого. tmp в том
// же каталоге: rename переставляет целиком, link создаёт сразу с полным содержимым.
// Имя — домовая конвенция `${file}.${pid}.tmp` (state.ts atomicWrite, watchdog фильтрует
// транзиенты по суффиксу); сироту снимаем безусловно: он — hardlink живого лока,
// запись в общий inode = та самая гонка, которую атомарный путь и закрывал.
const writeLockAtomic = (file: string, payload: { pid: number; at: string }, mode: "create" | "replace"): boolean => {
	const tmp = `${file}.${payload.pid}.tmp`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		try {
			fs.unlinkSync(tmp);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; // прочий провал снятия — не пишем вслепую
		}
		fs.writeFileSync(tmp, JSON.stringify(payload));
		if (mode === "create") fs.linkSync(tmp, file); // EEXIST = «кто-то успел раньше»
		else fs.renameSync(tmp, file);
		return true;
	} catch {
		return false;
	} finally {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// tmp уже съеден rename или не создан — не наш провал
		}
	}
};

// ESRCH — процесс мёртв; EPERM — чужой процесс, т.е. жив
const pidAliveDefault = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

export function conductorGate(o: { root: string; pid?: number; now?: () => number; pidAlive?: (pid: number) => boolean; read?: (file: string) => { pid?: unknown; at?: unknown } | null }): ConductorGate {
	const pid = o.pid ?? process.pid;
	const now = o.now ?? Date.now;
	const pidAlive = o.pidAlive ?? pidAliveDefault;
	// шов чтения: все перечитывания локи идут через него (сверка после записи иначе непроверяема)
	const read = o.read ?? readLock;
	const file = conductorLockFile(o.root);
	let held = false;

	// эксклюзивное создание: EEXIST из link означает «кто-то успел раньше»; прочие ошибки — тоже провал
	const createOwn = (): boolean => writeLockAtomic(file, { pid, at: new Date(now()).toISOString() }, "create");

	// Осиротевший tmp (краш писателя посреди атомарной записи) — hardlink прежнего
	// содержимого лока: безвреден, но мусор, который watchdog только пропускает по
	// суффиксу. Снимаем при взятии проекта: живой писатель держит tmp миллисекунды,
	// так что чужой tmp мёртвого pid — всегда сирота; свой tmp убирает writeLockAtomic.
	const sweepOrphanTemps = (): void => {
		let names: string[];
		try {
			names = fs.readdirSync(path.dirname(file));
		} catch {
			return;
		}
		for (const n of names) {
			const m = /^conductor\.lock\.(\d+)\.tmp$/.exec(n);
			if (!m || Number(m[1]) === pid || pidAlive(Number(m[1]))) continue;
			try {
				fs.unlinkSync(path.join(path.dirname(file), n));
			} catch {}
		}
	};

	const exists = (): boolean => {
		try {
			return fs.existsSync(file);
		} catch {
			return true; // не смогли спросить — считаем, что файл есть: пусть решает unlink в takeover
		}
	};

	const observe = (): Hold => {
		held = false;
		return { held: false, took: false };
	};

	const tryHold = (): Hold => {
		const raw = read(file);
		// 1. свой pid — обновить сердце, пока оно живое (или не читается); протухшее — шаг 3
		if (raw?.pid === pid && typeof raw.at === "string") {
			// Собственное сердце протухло => нас мог выбить законный наследник («зависшего выбивает
			// порог сердца»). Не обновляем его вслепую: проваливаемся в шаг 3 (takeover по stale) —
			// unlink + эксклюзивное создание + сверка после записи. Если наследник уже успел — его
			// pid всплывёт при сверке и мы станем наблюдателем (окно ≤1 тика, как в спеке).
			const own = Date.parse(raw.at);
			const ownStale = Number.isFinite(own) && now() - own > HEARTBEAT_MS;
			if (!ownStale) {
				if (!writeLockAtomic(file, { pid, at: new Date(now()).toISOString() }, "replace")) return observe(); // сердце не записано — через тик нас могут выбить; не дёргаем очередь вслепую
				held = true;
				return { held: true, took: false };
			}
		}
		const foreign = typeof raw?.pid === "number" && typeof raw.at === "string" ? raw : null;
		// 2. файла нет / не читается / нет числа pid. Битый файл на диске —
		// владелец не доказан: захватываем как мёртвого, иначе проект навсегда в наблюдателях.
		// Сюда же попадает свой pid с побитым `at` (файл испортили снаружи): шаг 1 пропущен,
		// takeover вернёт took:true/from:"dead" и ложную стартовую эскалацию — осознанно, порча локи реже, чем потерянный лок.
		if (!foreign) {
			if (raw !== null || exists()) return takeover("dead");
			if (createOwn()) {
				held = true;
				sweepOrphanTemps();
				return { held: true, took: true, from: "fresh" };
			}
			const reread = read(file); // EEXIST: кто-то успел — смотрим на него, как на чужого
			if (typeof reread?.pid !== "number" || typeof reread.at !== "string") return reread ? takeover("dead") : observe();
			if (reread.pid === pid) {
				held = true;
				return { held: true, took: false }; // гонка: файл фактически уже наш
			}
			return checkForeign(reread.pid, reread.at);
		}
		// 3. чужой pid
		return checkForeign(foreign.pid as number, foreign.at as string);
	};

	// unlink + эксклюзивное создание + сверка после записи — два одновременных
	// воришки не должны тикать оба: проигравший увидит в файле чужой pid
	// (или споткнётся на EEXIST) и станет наблюдателем до следующего тика
	const takeover = (from: "dead" | "stale"): Hold => {
		try {
			fs.unlinkSync(file);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") return observe();
		}
		if (!createOwn()) return observe();
		if (read(file)?.pid !== pid) return observe(); // сверка после записи
		held = true;
		sweepOrphanTemps();
		return { held: true, took: true, from };
	};

	const checkForeign = (ownerPid: number, at: string): Hold => {
		// invert-сравнение: нечисловой `at` (NaN) — тоже протухшее сердце, а не «жив»
		const fresh = now() - Date.parse(at) <= HEARTBEAT_MS;
		if (fresh && pidAlive(ownerPid)) {
			held = false;
			return { held: false, took: false };
		}
		return takeover(pidAlive(ownerPid) ? "stale" : "dead");
	};

	return { tryHold, heldNow: () => held, owner: () => conductorOwner(o.root) };
}

/** Тик «только если держим»: took вызывает onTook (стартовая эскалация) до fn.
 *  Исключение из onTook глотается здесь, а не на сайте вызова: провал уведомления
 *  не вправе калечить тик уже взятого проекта — вставшая очередь хуже молча
 *  потерянной эскалации. */
export async function tickAsConductor(g: ConductorGate, fn: () => void | Promise<void>, onTook?: (from: NonNullable<Hold["from"]>) => void): Promise<boolean> {
	const h = g.tryHold();
	if (!h.held) return false;
	if (h.took && h.from) {
		try {
			onTook?.(h.from);
		} catch {
			// эскалация не прошла — очередь всё равно тикает
		}
	}
	await fn();
	return true;
}

/** Право тикать по текущему корню (извлекается index'ом на каждый тик таймера).
 *  Гейт строится лениво при смене root — переезд инстанса между проектами: heartbeat
 *  прежнего бросается (по спеку освобождения нет, сердце само протухнет), лок нового
 *  берётся заново. Нет .pi/pipeline — нечего охранять (лок в $HOME был бы вечным
 *  мусором), gateRoot сбрасывается, чтобы гейт построился, когда каталог появится.
 *  Поднятые процессы (панель, rpc-ребёнок, PI_CMDER_ROLE=agent) не претендуют вовсе. */
export function gateTracker(): (root: string) => ConductorGate | null {
	let gate: ConductorGate | null = null;
	let gateRoot = "";
	return (root) => {
		if (agentSession()) return null;
		if (!fs.existsSync(PIPELINE_DIR(root))) {
			gateRoot = "";
			return null;
		}
		if (gateRoot !== root) {
			gateRoot = root;
			gate = conductorGate({ root });
		}
		return gate;
	};
}
