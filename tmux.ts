/** Минимальный tmux-слой: строка в панель, живость, создание панелей. */
import { execFileSync } from "node:child_process";

export function tmux(...args: string[]): string {
	return execFileSync("tmux", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * Только ОДНА строка: многострочный ввод ломает TUI (каждый \n = отправка).
 * Многострочный контент кладётся в brief-файл, в панель — строка-указатель.
 */
export function sendLine(pane: string, line: string): void {
	tmux("send-keys", "-t", pane, "-l", line.replace(/\n/g, " "));
	tmux("send-keys", "-t", pane, "Enter");
}

/** Имена оболочек в pane_current_command: панель с оболочкой вместо pi = агент мёртв.
 *  "-" — login-оболочка (tmux показывает её так). Дополняется env PI_CMDER_SHELLS
 *  (через запятую) — тот же приём, что env-пороги в wdConfig. */
export const SHELL_CMDS: Set<string> = new Set([
	"zsh", "bash", "sh", "fish", "login", "dash", "-",
	...(process.env.PI_CMDER_SHELLS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);

/** Панель жива, если не мертва и в ней крутится НЕ оболочка (pane_busy не используем:
 *  tmux 3.x отдаёт пустую строку). Префикс «-» — login-оболочка: tmux показывает её как
 *  argv[0] с дефисом («-zsh», «-bash»), каким бы именем она ни продолжалась. */
export function paneLooksAlive(dead: boolean, cmd: string): boolean {
	return !dead && !cmd.startsWith("-") && !SHELL_CMDS.has(cmd);
}

export interface PaneInfo {
	dead: boolean;
	cmd: string;
	createdSec: number;
	/** Клиент смотрит в эту панель прямо сейчас (прикреплён + активное окно + активная панель). */
	watched: boolean;
}

/** Формат снимка панелей. Экспортирован: тест проверяет, что возрасное поле в нём есть
 *  (на tmux 3.7 без session_created снимок был бы пустым — и молча, без красных тестов). */
export const PANE_SNAPSHOT_FMT = "#{pane_id}|#{pane_dead}|#{pane_current_command}|#{pane_created}|#{session_attached}|#{window_active}|#{pane_active}|#{session_created}";

/**
 * Разбор вывода list-panes — отдельная чистая функция: формат живёт в tmux и тестится без него.
 *
 * Якорь возраста: `pane_created`, если сервер его отдаёт (tmux ≤ 3.6), иначе `session_created`.
 * В tmux 3.7 `pane_created` убрали — строка пустая у ВСЕХ панелей (в man 3.7c из *_created
 * остался только session_created), и снимок без фолбэка получался пустым: свип молчал вовсе.
 * session_created не позже самой панели и так же ловит переиспользование pane id после
 * рестарта сервера (сервер умер → сессии пересозданы → их время свежее любой нашей записи).
 *
 * Панель без верифицируемого возраста (оба поля пусты/не число/≤ 0) в снимок НЕ попадает:
 * возраст — условие безопасности, без него решений не принимаем.
 */
export function parsePanes(raw: string): Map<string, PaneInfo> {
	const out = new Map<string, PaneInfo>();
	for (const line of raw.split("\n")) {
		const [id, dead, cmd = "", created = "", attached = "", winActive = "", paneActive = "", sessCreated = ""] = line.split("|");
		const createdSec = Number(created !== "" ? created : sessCreated);
		if (!id?.startsWith("%") || !Number.isFinite(createdSec) || createdSec <= 0) continue;
		out.set(id, {
			dead: dead === "1",
			cmd,
			createdSec,
			// «в панель смотрят»: клиент прикреплён к сессии + активное окно + активная панель
			watched: attached === "1" && winActive === "1" && paneActive === "1",
		});
	}
	return out;
}

/** Снимок всех панелей ОДНИМ вызовом; tmux недоступен или панелей нет — пустая карта. */
export function listPanes(): Map<string, PaneInfo> {
	let raw = "";
	try {
		raw = tmux("list-panes", "-a", "-F", PANE_SNAPSHOT_FMT);
	} catch {
		return new Map<string, PaneInfo>();
	}
	return parsePanes(raw);
}

/** Закрыть панель. Бросает, если панели уже нет — вызывающий трактует это как «уже убрали». */
export function killPane(pane: string): void {
	tmux("kill-pane", "-t", pane);
}

/** Состояние панели одним вызовом; бросает, если панели нет. */
export function paneState(pane: string): { dead: boolean; cmd: string } {
	// display-message -p, НЕ list-panes -t: последний трактует %N как target-window и при
	// плитке в одном окне отдаёт ПЕРВУЮ панель окна — живость актёра мерилась бы по
	// соседу. Формат раскрывается ровно для целевой панели; «can't find pane» — бросок
	// (вызывающие ловят: isAlive/false, tmuxSnap/мёртвая). У несуществующей панели
	// display-message печатает пусто с exit 0 — пустой вывод тоже «панели нет»:
	// иначе {dead:false,cmd:""} притворялся бы живой панелью без оболочки.
	const line = tmux("display-message", "-p", "-t", pane, "#{pane_dead} #{pane_current_command}");
	if (!line.trim()) throw new Error(`панель не найдена: ${pane}`);
	const [deadField, cmdField = ""] = line.split("\n")[0].split(" ");
	return { dead: deadField === "1", cmd: cmdField };
}

export function isAlive(pane: string): boolean {
	try {
		const s = paneState(pane);
		return paneLooksAlive(s.dead, s.cmd);
	} catch {
		return false;
	}
}

/** Один шаг счётчика мёртвых проб: живая проба сбрасывает счётчик и даёт «жив»;
 *  мёртвая — «ещё жив» только до второй подряд. Чистая функция на переданной карте:
 *  владелец карты может вычистить ключ цели (напр. pipeline_remove — после рестарта
 *  tmux-сервера id обнуляются, и старый streak выдал бы «МЁРТВ» живой панели). */
export function deadStreakHit(streaks: Map<string, number>, target: string, aliveNow: boolean): boolean {
	if (aliveNow) {
		streaks.delete(target);
		return true;
	}
	const streak = (streaks.get(target) ?? 0) + 1;
	streaks.set(target, streak);
	return streak < 2;
}

/** Пробка живости: сразу после split-window в панели сидит оболочка-враппер
 *  (pane_current_command обновляется ~раз в секунду), так что одиночное «мёртв»
 *  на старте панели — ещё не смерть. Отвечает «мёртв» только после двух подряд
 *  мёртвых показаний по target; первое «жив» сбрасывает счётчик. Счётчики по
 *  target'ам независимы. Снимок передаётся аргументом — тестируется без tmux. */
export function debouncedAlive(snapshot: (target: string) => boolean, streaks = new Map<string, number>()): (target: string) => boolean {
	return (target) => deadStreakHit(streaks, target, snapshot(target));
}

/** Стартовая команда pi в панели conductor'а: вложенные кавычки вырезаны
 *  (одинарные ломают кавычение строки в tmux). Каталог сессий — в одинарных
 *  кавычках: tmux исполняет команду через оболочку, путь с пробелом без кавычек бита.
 *  cwd — рабочий каталог панели: split-window наследует каталог панели conductor'а, а задача
 *  может жить в другом проекте, так что переходим явно (того же квотирования, что и путь сессий).
 *  Префикс PI_CMDER_ROLE=agent — панель поднята conductor'ом и на лок проекта не
 *  претендует (спека «Право претендовать»); оболочка исполняет префикс как обычно.
 *  PI_CMDER_AGENT=<имя> — только когда вызывающему имя известно (pipeline_register/
 *  pipeline_spawn): панель знает, кто в ней агент, и pipeline_spawn вешает это имя
 *  в parent заявки. Кавычи те же, что у sessionDir. */
export function piPanelCmd(o: { cwd?: string; sessionDir?: string; yolo?: boolean; agent?: string }): string {
	const sq = (s: string) => "'" + s.replace(/'/g, "") + "'";
	const flags = ["pi", ...(o.sessionDir ? ["--session-dir", sq(o.sessionDir)] : []), ...(o.yolo ? ["--yolo"] : [])];
	const env = ["PI_CMDER_ROLE=agent", ...(o.agent ? [`PI_CMDER_AGENT=${sq(o.agent)}`] : [])];
	return (o.cwd ? "cd " + sq(o.cwd) + " && " : "") + env.join(" ") + " " + flags.join(" ");
}

/** Доставка boot-промпта в свежую панель: позиционное сообщение в argv pi 1.11.0
 *  в TUI роняется (проверено: с/без `--`, с/без --session-dir — панель встаёт
 *  idle, сессии нет), поэтому boot уходит send-keys'ом после готовности TUI.
 *  Готовность — статус-бар со счётчиком контекста `(auto)` в последних строках;
 *  опрос до 20 с, при таймауте шлём всё равно один раз (лучше, чем молча не
 *  доставить). Возвращает true, если панель была готова к моменту отправки. */
export async function sendBoot(pane: string, boot: string, timeoutMs = 20_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (capturePane(pane, 5).includes("(auto)")) { sendLine(pane, boot); return true; }
		await new Promise((r) => setTimeout(r, 250));
	}
	try { sendLine(pane, boot); } catch { return false; }
	return false;
}

/** Хвост экрана панели (последние `lines` строк) — для уведомлений об эскалации.
 *  Любая ошибка tmux (панели уже нет, capture-pane упал) — "": эскалация должна уйти и без экрана. */
export function capturePane(pane: string, lines = 30): string {
	try {
		return tmux("capture-pane", "-p", "-S", "-" + lines, "-t", pane);
	} catch {
		return "";
	}
}

/** Хвост экрана агента в одну строку: пустые строки выкинуты, последние 8, через " | ".
 *  Общая для watchdog и runTask (чистая текстовая функция — в tmux-слое, чтобы state.ts
 *  не тянул watchdog и наоборот). */
export const formatPaneTail = (t: string): string =>
	t.split("\n").map((l) => l.trim()).filter(Boolean).slice(-8).join(" | ");

/** Новая detached-панель в окне conductor'а, запускающая command (например `pi '<bootstrap>'`).
 *  Возвращает pane id. Равномерная пересборка: иначе каждый split берёт половину предыдущей панели. */
export function createPane(sourcePane: string, command?: string): string {
	const out = tmux("split-window", "-d", "-t", sourcePane, "-P", "-F", "#{pane_id}", ...(command ? [command] : []));
	if (!out.startsWith("%")) throw new Error(`unexpected tmux output: ${out}`);
	tmux("select-layout", "-t", sourcePane, "tiled");
	return out;
}

/** Новое detached-окно в той же сессии, запускающее command (например `pi '<bootstrap>'`).
 *  Имя окна = name. Возвращает id единственной панели окна. */
export function createWindow(sourcePane: string, name: string, command?: string): string {
	// new-window требует окно/сессию, не панель — берём session id панели.
	const session = tmux("display-message", "-p", "-t", sourcePane, "#{session_id}");
	const wid = tmux("new-window", "-d", "-t", session, "-n", name, "-P", "-F", "#{window_id}", ...(command ? [command] : []));
	if (!wid.startsWith("@")) throw new Error(`unexpected tmux output: ${wid}`);
	const pane = tmux("list-panes", "-t", wid, "-F", "#{pane_id}").split("\n")[0].trim();
	if (!pane.startsWith("%")) throw new Error(`unexpected pane id: ${pane}`);
	return pane;
}
