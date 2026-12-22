/**
 * Живой e2e шага B (spawn подагентов) на приватном tmux-сервере. Вне `npm test`:
 * гейт остаётся без tmux; настоящий прогон `node test/spawn-live.mjs`.
 *
 * Гоняет НАСТОЯЩИЙ проводник: commander() из index.ts под фейковым pi-хостом
 * (как test/tools.ts), но tmux — реальный приватный сервер (`-S <tmp>/sock`),
 * а роль `pi` в панелях играет шилл-заглушка (sleep) — панель с ней живая
 * (pane_current_command не оболочка), смерть = kill pane_pid. Цепочка:
 * pipeline_register(tmux) → задача stage=worker → pipeline_spawn → заявка
 * взята тиком, панель+реестр → pane убит → watchdog эскалирует с ИМЕНЕМ
 * подагента → терминальный этап: тик снимает панель/реестр и merged-ветку.
 *
 * Пороги watchdog укорочены env (TICK_MS/SETTLE_STUCK_MS) — иначе прогон
 * считался бы минутами. Нет tmux → skip exit 0. Таймаут прогона — 110 с.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const skip = (why) => { console.log(`skip: ${why}`); process.exit(0); };
const checks = [];
const check = async (name, fn) => { await fn(); checks.push(name); console.log(`  ✓ ${name}`); };

try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); } catch { skip("tmux отсутствует в PATH"); }

// заглушка pi и env проводника — ДО подъёма сервера: сервер наследит окружение стартера,
// и respawn-pane внутри обязан видеть нашу заглушку, а не настоящий pi
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-live-"));
const sock = path.join(tmp, "sock");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
// exec sleep — pane_current_command = sleep (не оболочка) → панель жива;
// kill pane_pid = смерть агента
fs.writeFileSync(path.join(bin, "pi"), "#!/bin/sh\nexec sleep 300\n");
fs.chmodSync(path.join(bin, "pi"), 0o755);
process.env.TMUX = sock;
process.env.PATH = `${bin}:${process.env.PATH}`;
delete process.env.PI_CMDER_ROLE; // иначе gateFor вернёт null — проводник не тикает
delete process.env.PI_CMDER_AGENT;
process.env.PI_CMDER_TICK_MS = "1000"; // watchdog раз в секунду
process.env.PI_CMDER_SETTLE_STUCK_MS = "1500";
process.env.PI_CMDER_SPAWN_POLL_MS = "100";
process.env.PI_CMDER_SPAWN_TIMEOUT_MS = "9000";

const T = (...a) => execFileSync("tmux", ["-S", sock, "-f", "/dev/null", ...a], { encoding: "utf8" }).trim();
let serverUp = false;
const cleanup = () => {
  if (serverUp) { try { T("kill-server"); } catch { /* уже снят */ } }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
};
const failsafe = setTimeout(() => { console.error("FAIL: прогон дольше 110 с — зависание"); cleanup(); process.exit(1); }, 110_000);
failsafe.unref();
const fail = (msg) => { console.error(`FAIL: ${msg}`); cleanup(); process.exit(1); };

try { T("new-session", "-d", "-s", "sp", "-x", "300", "-y", "150", "-P", "-F", "#{pane_id}"); serverUp = true; }
catch (e) { cleanup(); skip(`не поднимается приватный tmux-сервер: ${e.message}`); }
// рабочий каталог проекта будет создан ниже; панель «с pi внутри» — заглушкой
T("respawn-pane", "-k", "-t", "sp", "sleep 300");

// проект: git-репо с коммитом (ветка подагента) + состояние проводника
const proj = path.join(tmp, "proj");
fs.mkdirSync(path.join(proj, ".pi", "pipeline"), { recursive: true });
const G = (...a) => execFileSync("git", ["-C", proj, ...a], { encoding: "utf8" });
G("init", "-q", "-b", "main");
G("config", "user.email", "t@t"); G("config", "user.name", "t");
fs.writeFileSync(path.join(proj, "a.txt"), "1");
G("add", "-A"); G("commit", "-q", "-m", "base");

const m = await import("jiti");
const jiti = m.default(import.meta.url, { interopDefault: false });
const { default: commander } = await jiti.import("../index.ts");
const { loadRegistry } = await jiti.import("../registry.ts");
const { readState } = await jiti.import("../state.ts");

const tools = new Map();
const notes = [];
commander({
  registerTool: (t) => tools.set(t.name, t),
  on: () => {},
  sendUserMessage: (t) => notes.push(t),
});
const out = async (name, p) => (await tools.get(name).execute("x", p, undefined, undefined, { cwd: proj })).content[0].text;
const waitFor = async (fn, ms, why) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 200)); }
  fail(`таймаут ожидания: ${why}`);
};

try {
  const workerPane = T("list-panes", "-t", "sp", "-F", "#{pane_id}");
  // 1) живой worker-агент (панель с заглушкой pi внутри)
  await check("register: панель с «pi» живая", async () => {
    const r = await out("pipeline_register", { name: "w1", role: "worker", kind: "tmux", pane: workerPane });
    if (!r.includes("Зарегистрирован")) fail(`register: ${r}`);
  });

  // ждём, пока тик очереди возьмёт лок: до держания очередь не тикает (осознанно),
  // а взятие локa эскалирует все уже висящие активные задачи
  await check("проводник держит лок", async () => {
    await waitFor(async () => (await out("pipeline_agents", {})).includes("conductor") && (await out("pipeline_agents", {})).includes("эта сессия"), 15_000, "кондуктор взял лок");
  });

  // 2) активная задача stage=worker — ПОСЛЕ взятия лока: новый владелец при takeover
  // эскалирует чужие активные задачи (верное поведение прод-кода), созданная раньше — ушла бы
  const id = `T-${Date.now()}`;
  const dir = path.join(proj, ".pi", "pipeline", id);
  fs.mkdirSync(path.join(dir, "round-1"), { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(dir, "spec.md"), "# s\n## Критерии приёмки\n- x\n");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    id, dir, base_head: null, cwd: proj, round: 1, stage: "worker", max_rounds: 3, history: [],
    agents: { worker: "w1", planner: "w1", judge: "w1" }, started_at: at, stage_started_at: at,
  }));

  // 3) spawn: заявка → тик под локом режет split и отвечает pane
  let subPane = "";
  await check("spawn: заявка взята, панель открыта, реестр дополнен", async () => {
    process.env.TMUX_PANE = workerPane; // панель заявителя (проводник режет split под неё)
    const r = await out("pipeline_spawn", { task: id, role: "backend", prompt: "почини a.txt" });
    delete process.env.TMUX_PANE;
    const mm = /Панель (%\d+)/.exec(r);
    if (!mm) fail(`spawn ответил не панелью: ${r}\nagents: ${await out("pipeline_agents", {})}\nnotes: ${JSON.stringify(notes.slice(0, 5))}`);
    subPane = mm[1];
    const reg = loadRegistry(proj).agents.find((a) => a.name === `backend~${id}`);
    if (!reg || reg.surface.target !== subPane || reg.parent !== "w1" || reg.task !== id)
      fail(`реестр после spawn: ${JSON.stringify(reg)}`);
    if (subPane === workerPane) fail("split не под панелью заявителя (то же pane id)");
  });

  // ветка подагента по конвенции — существует и смержена (её создал бы подагент)
  G("branch", `agent/${id}/backend`);

  // 4) смерть панели подагента → эскалация с ЕГО именем за ~2 тика watchdog'а
  await check("надзор: смерть панели → ESCALATION называет подагента", async () => {
    const pid = T("display-message", "-p", "-t", subPane, "#{pane_pid}");
    process.kill(Number(pid), "SIGKILL");
    const t0 = Date.now();
    while (!notes.some((n) => n.includes("WATCHDOG") && n.includes(`backend~${id}`))) {
      if (Date.now() - t0 > 30_000) fail(`нет эскалации; notes=${JSON.stringify(notes)}; state=${readState(proj, id)?.stage}; panes=${T("list-panes", "-a", "-F", "#{pane_id}#{pane_current_command}")}; reg=${JSON.stringify(loadRegistry(proj).agents.map((a) => [a.name, a.surface.target]))}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    if (readState(proj, id)?.stage !== "escalated") fail("stage не escalated на диске");
  });

  // 5) терминальный этап → тик убирает реестровую запись и merged-ветку
  await check("уборка: реестр чист, merged-ветка снята", async () => {
    await waitFor(() => !loadRegistry(proj).agents.some((a) => a.name === `backend~${id}`), 15_000, "запись убрана из реестра");
    await waitFor(() => G("branch", "--list", `agent/${id}/backend`).trim() === "", 15_000, "ветка удалена");
  });

  console.log(`spawn-live: OK (${checks.length} проверки)`);
  cleanup();
} catch (e) {
  fail(`${e?.stack ?? e}`);
}
