/** Критерий сироты панели из реестра — чистая функция над снимком панелей (tmux не дёргается). */
import { paneLooksAlive, type PaneInfo } from "./tmux.ts";

/** Панель из реестра закрываем, только если запись старше этого срока: меньше — агент ещё стартует. */
export const PANEL_GRACE_MS = 600_000;

/** Не больше N закрытий за один тик: capture-pane и kill-pane — синхронные execFileSync,
 *  двадцать сирот подряд это ~60 процессов и замороженный UI на секунды. Остаток — в
 *  следующий тик (wdTimer), он ближний. */
export const PANEL_SWEEP_MAX_CLOSES = 5;

export interface OrphanRow { name: string; pane: string; ageMs: number }

/**
 * Кандидаты на закрытие среди tmux-панелей реестра. Не трогает: rpc-агентов (панели нет),
 * свою панель, записи без метки регистрации, записи моложе grace, панели, которой нет в снимке
 * (её уже нет — чистит pipeline_remove), и панели МОЛОЖЕ записи: после рестарта tmux-сервера
 * адреса %N начинаются с %0, и под старой записью может сидеть свежая чужая панель.
 * Всё, что paneLooksAlive считает живым (pi, vim, node), — не наша сирота.
 * И чужие панели (не conductor их поднимал) — не закрываем никогда.
 * Панель, в которую смотрят (прикреплённый клиент + активное окно + активная панель),
 * не закрываем — уважение к живому человеку перед монитором; уйдёт — закроем в следующий свип.
 * Больше PANEL_SWEEP_MAX_CLOSES за вызов не отдаём: закрытие — два синхронных tmux-вызова.
 */
export function orphanRows(
	nowMs: number,
	panes: Map<string, PaneInfo>,
	agents: { name: string; surface: { kind: string; target?: string }; registeredAt: string | null }[],
	selfPane: string,
	isOurs: (name: string) => boolean,
	graceMs: number = PANEL_GRACE_MS,
): OrphanRow[] {
	const out: OrphanRow[] = [];
	for (const a of agents) {
		if (!a.surface.kind.startsWith("tmux")) continue;
		const pane = a.surface.target;
		if (!pane || pane === selfPane || !a.registeredAt) continue;
		// Происхождение: pane conductor'а от чужой отличается наличием каталога сессий
		// (panelSessionDir, см. index.ts:255) — kind="tmux" одинаков у обоих, на него не смотреть.
		if (!isOurs(a.name)) continue;
		const regMs = Date.parse(a.registeredAt);
		if (!Number.isFinite(regMs) || nowMs - regMs < graceMs) continue;
		const p = panes.get(pane);
		if (!p) continue;
		if (p.watched) continue; // человек смотрит в панель — не закрываем; уйдёт — закроем в следующий свип
		if (p.createdSec > Math.floor(regMs / 1000) + 2) continue; // допуск округления tmux до секунды
		if (paneLooksAlive(p.dead, p.cmd)) continue;
		if (out.length >= PANEL_SWEEP_MAX_CLOSES) break; // остаток доберёт следующий тик
		out.push({ name: a.name, pane, ageMs: nowMs - regMs });
	}
	return out;
}
