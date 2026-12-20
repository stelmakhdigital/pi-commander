/**
 * Живой e2e свипа панелей-сирот на приватном tmux-сервере (tmux 3.7). Вне `npm test`:
 * гейт остаётся без tmux. Одна команда: `node test/sweep-live.mjs`.
 *
 * Прогоняет НАСТОЯЩИЙ код репозитория (listPanes/parsePanes/killPane/orphanRows/
 * sweepOrphanRows из tmux.ts/orphans.ts/index.ts), а не пересказ: ставим приватный
 * сервер (`-S <tmp>/sock`), ставим process.env.TMUX на него — и весь прод-код, дёргающий
 * `tmux` без -L, идёт в наш сокет. Реальный сервер пользователя ($TMUX) не трогаем.
 *
 * Нет tmux / нет возможности поднять приватный сервер или attach-клиента → `skip …` + exit 0.
 * Проверки — по одному `check()` с внятным сообщением; все перечислены в выводе.
 * Таймаут всего прогона — 110 с (лимит задачи 120 с).
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";

const skip = (why) => { console.log(`skip: ${why}`); process.exit(0); };
const checks = [];
const check = (name, fn) => { fn(); checks.push(name); console.log(`  ✓ ${name}`); };

// --- skip-гейты: tmux, приватный сокет ---
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); } catch { skip("tmux отсутствует в PATH"); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-live-"));
const sock = path.join(tmp, "sock");
const T = (...a) => execFileSync("tmux", ["-S", sock, "-f", "/dev/null", ...a], { encoding: "utf8" }).trim();
let client = null;
let serverUp = false;
const cleanup = () => {
  if (client) { try { client.kill("SIGKILL"); } catch { /* уже мёртв */ } }
  if (serverUp) { try { T("kill-server"); } catch { /* уже снят */ } }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } }
// страховка от зависания: иначе скрипт висит за лимитом 120 с без результата
const failsafe = setTimeout(() => { console.error("FAIL: прогон дольше 110 с — зависание"); cleanup(); process.exit(1); }, 110_000);
failsafe.unref();
const t0 = Date.now();

try {
  T("new-session", "-d", "-s", "sw", "-x", "400", "-y", "200", "-P", "-F", "#{pane_id}");
  // attach-клиент без pty-размера приехал бы 80x24 и сжал бы окно — фиксируем ручной размер
  T("set", "-t", "sw", "window-size", "manual");
  serverUp = true;
} catch (e) {
  cleanup();
  skip(`не поднимается приватный tmux-сервер: ${e.message}`);
}
// весь прод-код (execFileSync("tmux", …) без -L) пойдёт в наш сокет
process.env.TMUX = sock;

const m = await import("jiti");
const jiti = m.default(import.meta.url, { interopDefault: false });
const { listPanes, killPane, capturePane, formatPaneTail } = await jiti.import("../tmux.ts");
const { orphanRows, PANEL_GRACE_MS, PANEL_SWEEP_MAX_CLOSES } = await jiti.import("../orphans.ts");
const { sweepOrphanRows } = await jiti.import("../index.ts");
const { saveRegistry, loadRegistry } = await jiti.import("../registry.ts");
const { panelSessionDir } = await jiti.import("../state.ts");

const cwd = path.join(tmp, "proj");
fs.mkdirSync(cwd, { recursive: true });
const nowMs = Date.now() + PANEL_GRACE_MS + 100_000; // «будущее»: записи с boot-моментом стали старше grace

const newPane = (cmd) => { const id = cmd ? T("split-window", "-d", "-t", "sw", "-P", "-F", "#{pane_id}", ...cmd) : T("split-window", "-d", "-t", "sw", "-P", "-F", "#{pane_id}"); T("select-layout", "-t", "sw", "tiled"); return id; };
const reg = (name, target, { ours = true, registeredAt = null, kind = "tmux" } = {}) => {
  if (ours && kind === "tmux") fs.mkdirSync(panelSessionDir(cwd, name), { recursive: true });
  return { name, role: "worker", surface: kind === "tmux" ? { kind, target } : { kind }, registeredAt };
};
const alivePanes = () => new Set((T("list-panes", "-a", "-F", "#{pane_id}")).split("\n"));
// tmux обновляет pane_current_command ~раз в секунду — ждём, не спим рывками по 100 мс
const poll = (pred, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (pred()) return true; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } return false; };

try {

// --- панели: 2 сироты + живая (sleep) + под взглядом + чужая + своя + моложе grace + null-метка + rpc ---
const selfPane = T("list-panes", "-t", "sw", "-F", "#{pane_id}").split("\n")[0];
const orphanA = newPane(), orphanB = newPane();
const livePane = newPane(["sleep", "300"]);
const watchedPane = newPane(), foreignPane = newPane(), youngPane = newPane(), nullRegPane = newPane();
for (const [p, txt] of [[orphanA, "TAIL_A_MARKER"], [orphanB, "TAIL_B_MARKER"]]) {
  T("send-keys", "-t", p, "-l", "echo " + txt); T("send-keys", "-t", p, "Enter");
}
const markerShown = poll(() => /TAIL_A_MARKER/.test(capturePane(orphanA)) && /TAIL_B_MARKER/.test(capturePane(orphanB)), 5000);

// 1) регрессия tmux 3.7 — ДО attach-гейта: сломанный парсер снимка обязан краснеть,
// а не молча уводить весь прогон в skip (гейты «под взглядом» тоже дёргают listPanes)
const [maj, min] = (execFileSync("tmux", ["-V"], { encoding: "utf8" }).match(/(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
{
  const raw = T("list-panes", "-a", "-F", "#{pane_created}");
  const snap = listPanes();
  if (maj > 3 || (maj === 3 && min >= 7)) check(`tmux ${maj}.${min}: pane_created пуст, но listPanes() непустая и возраст восстановлен`, () => {
    assert.ok(raw.split("\n").every((l) => l === ""), "pane_created должен быть пустым на ≥3.7");
    assert.ok(snap.size > 0, "listPanes() пустая — свип молчал бы");
    assert.ok([...snap.values()].every((p) => p.createdSec > 0), "возраст не восстановлен из session_created");
  });
  else check(`tmux ${maj}.${min}: снимок непустой, возраст есть`, () => {
    assert.ok(snap.size > 0 && [...snap.values()].every((p) => p.createdSec > 0));
  });
}

// attach-клиент приватного сервера (pty через script) — для «панели под взглядом».
// BSD script принимает команду аргументами, util-linux — через -c; без pty attach не живёт.
const clientArgv = process.platform === "darwin"
  ? ["-q", "/dev/null", "tmux", "-S", sock, "attach", "-t", "sw"]
  : ["-q", "-c", `tmux -S ${sock} attach -t sw`, "/dev/null"];
client = spawn("script", clientArgv, { stdio: "ignore" });
if (!poll(() => [...listPanes().values()].some((p) => p.watched), 3000)) { cleanup(); skip("attach-клиент не цепляется к приватному серверу"); }
T("select-pane", "-t", watchedPane);
if (!poll(() => listPanes().get(watchedPane)?.watched === true, 3000)) { cleanup(); skip("не удаётся сделать панель «под взглядом»"); }
if (!poll(() => listPanes().get(livePane)?.cmd === "sleep", 6000)) { console.log("  (pane_current_command не стал 'sleep' за 6 с — проверка «живая жива» всё равно обязательна)"); }

const bootMs = Math.min(...[...listPanes().values()].map((p) => p.createdSec)) * 1000;
const oldIso = new Date(bootMs).toISOString(); // панель создана в тот же миг, что «зарегистрирована», а nowMs — за grace
const youngIso = new Date(nowMs - 1000).toISOString();
const agents = [
  reg("orph-a", orphanA, { registeredAt: oldIso }), reg("orph-b", orphanB, { registeredAt: oldIso }),
  reg("live", livePane, { registeredAt: oldIso }), reg("watched", watchedPane, { registeredAt: oldIso }),
  reg("foreign", foreignPane, { ours: false, registeredAt: oldIso }), reg("selfy", selfPane, { registeredAt: oldIso }),
  reg("young", youngPane, { registeredAt: youngIso }), reg("nullreg", nullRegPane, { registeredAt: null }),
  reg("rpc1", undefined, { kind: "rpc", registeredAt: oldIso }),
];
saveRegistry(cwd, { agents });
const isOurs = (n) => fs.existsSync(panelSessionDir(cwd, n));
const notified = [], killed = [];
const sweep = () => sweepOrphanRows(orphanRows(nowMs, listPanes(), loadRegistry(cwd).agents, selfPane, isOurs), { tail: (p) => formatPaneTail(capturePane(p)), notify: (t) => notified.push(t), kill: (p) => { killPane(p); killed.push(p); } });
const gone = (p) => !alivePanes().has(p);
const survivors = () => [livePane, watchedPane, foreignPane, youngPane, nullRegPane, selfPane].filter(gone);

  // 2) свип закрывает сирот и не трогает никого из «защищённых»
  sweep();
  check("осиротевшие панели закрыты", () => {
    assert.ok(gone(orphanA) && gone(orphanB), "сироты должны быть убиты");
  });
  check("живая/под взглядом/чужая/своя/моложе grace/null-метка/rpc — живы", () => {
    assert.deepEqual(survivors(), [], "выжили не все защищённые панели");
  });

  // 3) уведомление: формат «pi вышел N мин назад · <хвост>» с живым экраном панели
  check("уведомления: «pi вышел … мин назад · …» с непустым хвостом", () => {
    assert.equal(notified.length, 2);
    for (const t of notified) assert.match(t, /pi вышел \d+ мин назад · \S/);
    if (markerShown) {
      assert.ok(notified.some((t) => t.includes("TAIL_A_MARKER")), "хвост не с экрана панели");
      assert.ok(notified.some((t) => t.includes("TAIL_B_MARKER")), "хвост не с экрана панели");
    }
  });

  // 4) повторный свип: записей-призраков (панели нет в снимке) не боится, никого не убивает
  check("повторный свип не падает и ничего не убивает", () => {
    const before = killed.length;
    sweep();
    assert.equal(killed.length, before, "повторный свип кого-то убил");
  });

  // 5) квота: 7 сирот — за вызов ровно PANEL_SWEEP_MAX_CLOSES, остаток вторым вызовом
  {
    const q = [];
    for (let i = 1; i <= 7; i++) q.push(newPane());
    // регистрация «в будущем»: старше grace от nowMs и НЕ моложе панели ни на одной версии tmux
    const qIso = new Date(nowMs - PANEL_GRACE_MS - 5000).toISOString();
    saveRegistry(cwd, { agents: [...agents, ...q.map((p, i) => reg(`orph-q${i}`, p, { registeredAt: qIso }))] });
    const killedBefore = killed.length;
    check(`квота: из 7 сирот за вызов закрыто ровно ${PANEL_SWEEP_MAX_CLOSES}`, () => {
      sweep();
      assert.equal(killed.length - killedBefore, PANEL_SWEEP_MAX_CLOSES, "за один вызов убито не по квоте");
      const goneQ = q.filter(gone);
      assert.equal(goneQ.length, PANEL_SWEEP_MAX_CLOSES, `закрыто из 7 сирот: ${goneQ.length}, ждали ${PANEL_SWEEP_MAX_CLOSES}`);
    });
    check("остаток добирается вторым вызовом", () => {
      const notifiedBefore2 = notified.length;
      sweep();
      assert.ok(q.every(gone), "вторая волна не добрала сирот");
      assert.equal(notified.length - notifiedBefore2, q.length - PANEL_SWEEP_MAX_CLOSES, "вторая волна должна уведомить ровно об остатке");
    });
  }

  console.log(`\nOK: ${checks.length} проверок, ${((Date.now() - t0) / 1000).toFixed(1)} с`);
  cleanup();
  process.exit(0);
} catch (e) {
  console.error(`FAIL: ${e?.message ?? e}`);
  cleanup();
  process.exit(1);
}
