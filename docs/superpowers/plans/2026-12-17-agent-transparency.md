# Прозрачность агентов Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax of tracking.

**Goal:** conductor показывает, кто из агентов и подагентов что исполняет прямо сейчас, панели по умолчанию открываются плитками в окне conductor'а, а завершённая задача не врёт о тишине.

**Architecture:** новый чистый модуль `activity.ts` читает снапшоты подагентов (`.activity.json`, их пишет расширение subagents) и хвост session-лога rpc-актёра; `index.ts` подмешивает полученные строки в `pipeline_status`/`pipeline_agents` и в уведомления о завершении через хук `LoopDeps.activityNote`. Таймеров не появляется, `PROTOCOL.md` и шаблоны не меняются.

**Tech Stack:** TypeScript (без сборки, jiti), node:fs, тесты — assert-скрипты в `test/`, гейт `npm test`.

**Spec:** `docs/superpowers/specs/2026-12-17-agent-transparency-design.md`

## Global Constraints

- `npm test` (typecheck + selfcheck + e2e + e2e-slices + tools) проходит **без tmux, сети и LLM**.
- Новых зависимостей нет.
- Все строки для пользователя — русские, в стиле репо (`[commander] …`, `·` как разделитель, без восклицаний).
- `capture-pane` вызывается только по запросу пользователя (тик watchdog'а его не делает).
- Формат `doing`-стрки: `bash` / `edit` (имя инструмента) · `ожидает модели` · `думает` · `пауза`; к устаревшей добавляется `снапшот молчит`.
- Порог «молчит» — 30 с хардом (`SNAPSHOT_STALE_MS`), в `PI_CMDER_*` не выносим.
- Файл снапшота: `<sessionDir>/artifacts/<parentId>/<slug>-<id>.activity.json`, содержимое `{v:1, childId, seq, ts, agentActive, turnActive, providerActive, toolActive, toolName?}`.

## Review Focus

- **Возраст из переданного `now`, не из `Date.now()`** — иначе тесты плывут, а «молчит» зависит от часовой зоны машины.
- **Битый или чужой JSON в `artifacts/`** (не `v:1`, нет `ts`, не JSON) — строка пропускается, инструмент не падает: обзор не должен ронять `pipeline_status`.
- **Уборка трогает только `*.activity.json`** — соседние `.jsonl` (история сессий пользователя) обязаны выживать внутри того же дерева.
- **Этап `aborted` + свежий снапшот** — человек явно ждёт «остановлено», а агент доламывает: нотка обязательна, как и для `done`/`escalated`.
- **Регистрация без `pane` вне tmux** — подсказка про `$TMUX_PANE`, а не «для kind=tmux нужен pane»: модель-оператор иначе уйдёт в тупик «добавь pane».

---

### Task 1: `activity.ts` — снапшоты подагентов и уборка

**Files:**
- Create: `activity.ts`
- Test: `test/selfcheck.ts`

**Interfaces:**
- Consumes: ничего (модуль не импортирует `state.ts`, чтобы не создавать циклов).
- Produces:
  ```ts
  export type ActorRow = { who: string; doing: string; ageSec: number; stale: boolean; kind: "subagent" };
  export const SNAPSHOT_STALE_MS = 30_000;
  export const SNAPSHOT_TTL_MS = 24 * 3_600_000;
  export function subagentRows(sessionDir: string, now: number, staleMs?: number): ActorRow[];
  ```

- [ ] **Step 1: Написать падающий тест** в `test/selfcheck.ts` (рядом с блоком `paneLooksAlive`, свой `mkdtemp`-каталог `commander-act-`):

```ts
const ad = fs.mkdtempSync(path.join(os.tmpdir(), "commander-act-"));
const snap = (name: string, body: object, ageMs: number) => {
  const p = path.join(ad, "artifacts", "parent1", `${name}.activity.json`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ v: 1, childId: name, ts: NOW - ageMs, ...body }));
  fs.utimesSync(p, new Date(NOW - ageMs), new Date(NOW - ageMs));
  return p;
};
const NOW = 1_800_000_000_000;
snap("repro-a1", { toolActive: true, toolName: "bash", agentActive: true }, 1_000);
snap("tester-a2", { providerActive: true, agentActive: true }, 41_000);
snap("scout-a3", { agentActive: false, turnActive: false }, 2_000);
const dead = snap("old-a4", { toolActive: true, toolName: "read", agentActive: true }, 30 * 3_600_000);
fs.writeFileSync(path.join(ad, "artifacts", "parent1", "broken.activity.json"), "{не json");
fs.writeFileSync(path.join(ad, "artifacts", "parent1", "2026-12-17_session.jsonl"), "{}\n");
const rows = subagentRows(ad, NOW);
assert.deepEqual(rows.map((r) => [r.who, r.doing, r.stale]),
  [["repro-a1", "bash", false], ["scout-a3", "пауза", false], ["tester-a2", "ожидает модели", true]]);
assert.ok(rows[0].ageSec === 1 && rows[2].ageSec === 41, "ageSec — целые секунды от переданного now");
assert.ok(!fs.existsSync(dead), "снапшот старше SNAPSHOT_TTL_MS удалён");
assert.ok(fs.existsSync(path.join(ad, "artifacts", "parent1", "2026-12-17_session.jsonl")), "уборка не трогает .jsonl");
assert.deepEqual(subagentRows(path.join(ad, "нет-такого"), NOW), [], "нет каталога — пустой список, не исключение");
```

- [ ] **Step 2: Убедиться, что тест падает** — `npm test` → `Cannot find module '../activity.ts'` (или ошибка typecheck). Это RED-доказательство, его вывод сохранить в отчёт коммита.

- [ ] **Step 3: Реализовать `activity.ts`.** Обход `<sessionDir>/artifacts/*/*.activity.json` одним `readdir` уровня артефактов; `who` — имя файла без `.activity.json`; `ageSec = Math.max(0, Math.round((now - ts)/1000))`; `stale = now - ts > staleMs`; `doing` по приоритету `toolActive → toolName`, `providerActive → "ожидает модели"`, `agentActive || turnActive → "думает"`, иначе `"пауза"`; к `stale` строка не меняется («снапшот молчит» добавляет вывод, не модуль). Пропуск: `v !== 1`, нет числа `ts`, JSON не парсится. Уборка перед чтением: `mtime < now - SNAPSHOT_TTL_MS` → `unlink`, затем `rmdir` освободившегося `<artifacts>/<parentId>`; удаляем строго файлы с окончанием `.activity.json`. Сортировка по `who`.

- [ ] **Step 4: `npm test` → PASS** (selfcheck + остальные без изменений).

- [ ] **Step 5: Коммит**

```bash
git add activity.ts test/selfcheck.ts
git commit -m "feat: чтение снапшотов подагентов и уборка просроченных"
```

---

### Task 2: `activity.ts` — чем занят rpc-актёр и сверка терминального этапа

**Files:**
- Modify: `activity.ts`
- Modify: `docs/superpowers/specs/2026-12-17-agent-transparency-design.md` (список терминальных этапов)
- Test: `test/selfcheck.ts`

**Interfaces:**
- Consumes: `ActorRow` из Task 1.
- Produces:
  ```ts
  export function lastToolFromSession(sessionDir: string, now: number, maxBytes?: number): { doing: string; ageSec: number } | null;
  export function staleDoneNote(stage: string, rows: ActorRow[], staleMs?: number): string | null;
  ```

- [ ] **Step 1: Написать падающий тест** в `test/selfcheck.ts`, **дописав** его в блок Task 1 (константу `NOW` и `ad` не переопределять — второй `const` уронит весь selfcheck синтаксической ошибкой; новый каталог — `sd`):

```ts
const sd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-sess-"));
fs.writeFileSync(path.join(sd, "2026-12-17_s.jsonl"), [
  JSON.stringify({ message: { content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } }),
  JSON.stringify({ message: { content: [{ type: "toolCall", name: "bash", arguments: { command: "npm test" } }] } }),
  "хвост без переноса",
].join("\n"));
const last = lastToolFromSession(sd, NOW)!;
assert.equal(last.doing, "bash", "rpc-актёр: последняя tool-строка jsonl");
assert.equal(lastToolFromSession(path.join(sd, "нету"), NOW), null, "нет логов — null");

const fresh: ActorRow = { who: "w1/repro", doing: "bash", ageSec: 7, stale: false, kind: "subagent" };
const quiet: ActorRow = { who: "w1/tester", doing: "пауза", ageSec: 300, stale: true, kind: "subagent" };
assert.match(staleDoneNote("done", [quiet, fresh]) ?? "", /^⚠ после завершения активен: w1\/repro · bash \(7 с назад\)$/);
assert.equal(staleDoneNote("done", [quiet]), null, "все молчат — нотки нет");
for (const st of ["worker", "queued"]) assert.equal(staleDoneNote(st, [fresh]), null, `${st}: этап живой, нотки нет`);
for (const st of ["done", "escalated", "aborted"]) assert.ok(staleDoneNote(st, [fresh]), `${st}: терминальный этап`);
```

- [ ] **Step 2: Убедиться, что тест падает** — `npm test`, вывод про `lastToolFromSession is not a function`.

- [ ] **Step 3: Реализовать.** `lastToolFromSession`: самый свежий по `mtime` `.jsonl` в `sessionDir` (тот же приём, что `sessionLoopDetect` в `watchdog.ts:163`, но хвост `maxBytes = 262_144` и нужен **последний** `toolCall`, а не окно); `ageSec` от ISO-`timestamp` **записи** последнего toolCall (в session jsonl v3 метка есть у каждой записи, проверено); `mtimeMs` файла — fallback только если у записи метки нет; `doing` — голое `name` вызова (спека: «Формат doing-строки: `bash` / `edit`»); аргументы в строку не тащим. `staleDoneNote`: терминальные этапы — ровно `done | escalated | aborted` (см. `state.ts:60`, «stopped/blocked» в природе нет); первая непросроченная строка → `⚠ после завершения активен: <who> · <doing> (<ageSec> с назад)`; строк несколько — первая по сортировке, остальные сворачиваем в ` и ещё N` только если N ≥ 2.

- [ ] **Step 4: Поправить док** — в спеке перечислить реальные терминальные этапы (`done`/`escalated`/`aborted`).

- [ ] **Step 5: `npm test` → PASS**, затем коммит `feat: чем занят rpc-актёр и нотка о работе после завершения`.

---

### Task 3: Строки активности в `pipeline_status` и `pipeline_agents`

**Files:**
- Modify: `index.ts` (функция `render` у `pipeline_status`, `pipeline_agents`)
- Test: `test/tools.ts`

**Interfaces:**
- Consumes: `subagentRows`, `lastToolFromSession`, `staleDoneNote`, `ActorRow` (Task 1–2); `panelSessionDir` (`state.ts:79`), `rpcSessionDir` (уже в `index.ts`), `capturePane`/`formatPaneTail` (`tmux.ts`).
- Produces: внутренняя `agentRows(cwd: string, a: Agent, now: number, withTail?: boolean): ActorRow[]` в `index.ts` — одна строка про самого актёра + строки его подагентов (`who` вида `w1`, `w1/repro`; `withTail` по умолчанию `true` — снимать ли экран tmux-актёра).

- [ ] **Step 1: Написать падающий тест** в конец `test/tools.ts` **своим блоком** `tools4`/`cwd4`/`out4` по образцу `tools3` (строки 102–105): общий реестр трогать нельзя, иначе поползут ассерты `dormantRpc`. В `cwd4` — задача `T-done` на этапе `done` с `agents: { worker: "w1" }` (по образцу `mk` в начале файла), в реестре `w1` (tmux, `%nope`), и helper `snap4(имя, содержимое, возраст_мс)`, пишущий (и возвращающий путь) `panelSessionDir(cwd4,"w1")/artifacts/p1/<имя>.activity.json` с `{v:1, childId:<имя>, ts: Date.now()-возраст, ...содержимое}`. Стартовый снапшот: `snap4("repro-x", {toolActive:true, toolName:"bash", agentActive:true}, 3000)`. Затем

```ts
const s = await out4("pipeline_status", { id: "T-done" });
assert.match(s, /w1\/repro-x · bash/, "статус: подагент актёра виден");
assert.match(s, /⚠ после завершения активен: w1\/repro-x · bash/, "статус: done + свежий подагент заметен");
const ag = await out4("pipeline_agents", {});
assert.match(ag, /w1\/repro-x · bash/, "agents: подагент виден вне привязки к задаче");
assert.ok(!ag.includes("Экран"), "agents: экран tmux-актёра не снимается (инструмент дёргают часто)");
assert.match(ag, /w1 · мёртв/, "agents: у tmux-актёра doing из paneState, без capture-pane");
snap4("quiet-y", { agentActive: true, turnActive: true }, 70_000); // второй снапшот — просроченный
const ag2 = await out4("pipeline_agents", {});
assert.match(ag2, /w1\/quiet-y · думает · 70 с назад · снапшот молчит/, "просроченный снапшот помечен словами спека");
```

- [ ] **Step 2: Убедиться, что тест падает** (`npm test`, нет строк `w1/repro-x` в выводе).

- [ ] **Step 3: Реализовать `agentRows` в `index.ts`:** сессионный каталог актёра — `panelSessionDir(cwd, a.name)` для tmux и `rpcSessionDir(cwd, a.name)` для rpc (спящий rpc → каталога нет, `subagentRows` вернёт `[]`); строка самого актёра (`who = a.name`, `ageSec = 0`): tmux при `withTail` — `doing` из первой непустой строки `formatPaneTail(capturePane(target))`, capturePane упал → `doing: "экран не снялся"`; tmux без `withTail` — по `paneState`: `жив` / `оболочка` / `мёртв`, без tmux-вызовов; rpc — `lastToolFromSession`, нет логов → `doing: "нет данных"`, `ageSec` оттуда же. Дальше `subagentRows(sessionDir, now)`. Вне `withTail` вызовов tmux ровно ноль.

- [ ] **Step 4: Вывод.** Формат строки один для всех: `<who> · <doing>`, далее при `ageSec > 0` — ` · <ageSec> с назад`, далее при `row.stale` — ` · снапшот молчит` (модуль этого не делает, см. Task 1). В `pipeline_status` под строкой этапа — актёры задачи (`regAgent` в `index.ts` уже есть) с двумя пробелами, подагенты — шестью пробелами и `⌄ `; терминальный этап — отдельной строкой `staleDoneNote(t.stage, rows)`. В `pipeline_agents` — `agentRows(cwd, a, Date.now(), false)`: подагенты видны, экран не снимается.

- [ ] **Step 5: `npm test` → PASS**, коммит `feat: живой обзор агентов и подагентов в pipeline_status и pipeline_agents`.

---

### Task 4: `tmux-split` по умолчанию

**Files:**
- Modify: `index.ts` (`pipeline_register`: `kind`, описание, схема)
- Modify: `README.md` (таблица инструментов)
- Test: `test/tools.ts`

**Interfaces:**
- Consumes: существующие `createPane`, `TMUX_PANE`-проверка.
- Produces: поведение — `pipeline_register` без `kind` и без `pane` = плитка в окне conductor'а.

- [ ] **Step 1: Написать падающий тест** в `test/tools.ts` (в тот же блок `tools4`/`out4` из Task 3):

```ts
const r = await out4("pipeline_register", { name: "w-split", role: "worker" });
assert.match(r, /TMUX_PANE/, "без pane идём в split (подсказка про $TMUX_PANE), а не «нужен pane»");
assert.ok(!r.includes("Для kind=tmux нужен pane"), "старая ошибка доступна только явному kind=tmux");
const r2 = await out4("pipeline_register", { name: "w-manual", role: "worker", kind: "tmux" });
assert.match(r2, /Для kind=tmux нужен pane/, "kind=tmux без pane — как раньше");
```

Тест запускается вне tmux (`process.env.TMUX_PANE` нет) — обе ветки различимы по тексту, открывать панели не нужно.

- [ ] **Step 2: Убедиться, что тест падает** (сейчас без `pane` всегда «Для kind=tmux нужен pane»).

- [ ] **Step 3: Реализовать:** `const kind = p.kind ?? (p.pane ? "tmux" : "tmux-split");` + в `description` и в `Type.Optional(... description)` заменить «default: tmux» на «default: tmux, если дан pane, иначе tmux-split (плитка в окне conductor'а — агенты и их подагенты видны)». В README в строке `pipeline_register` — то же одной фразой.

- [ ] **Step 4: `npm test` → PASS**, коммит `feat: регистрация без pane открывает видимую плитку (tmux-split по умолчанию)`.

---

### Task 5: Нотка об активности в уведомлении о завершении

**Files:**
- Modify: `state.ts` (`LoopDeps`, места `notify` у PASS/ESCALATION/aborted)
- Modify: `index.ts` (`noteRows`: общий обход актёров, `loopDeps`: проводка `activityNote`)
- Modify: `README.md`, `roadmap.md`
- Test: `test/e2e.ts`

**Interfaces:**
- Consumes: `staleDoneNote`, `agentRows`, `regAgent` (Task 1–3; в `state.ts` — только через хук, `state.ts` не импортирует `activity.ts`).
- Produces: `LoopDeps.activityNote?: (task: TaskState) => string | null`; внутренняя `noteRows(cwd: string, t: TaskState, now: number): ActorRow[]` в `index.ts` (зовут и `pipeline_status`, и хук).

**Решение пользователя (2026-12-17, строго по спеку):** возраст основного tmux-worker'а из session-лога **не** берём. Занятость tmux-актёра — хвост экрана, он без отметки времени, поэтому в нотку «после завершения активен» он не попадает; нотка покрывает подагентов (снапшоты) и rpc-актёров (их логи). `agentRows` в этой задаче не меняется.

- [ ] **Step 1: Один обход вместо двух.** В `index.ts` — `noteRows(cwd, t, now, rows?)`: строки для нотки «после завершения активен» = подагенты (у них возраст есть всегда) плюс строка rpc-актёра, если у него есть лог. Для tmux-актёра **его собственную строку не вычислять вообще**: `agentRows` позвала бы `paneState` → `tmux list-panes`, а в нотке tmux-актёр всё равно не участвует. Если `rows` переданы (это строки, которые `pipeline_status` уже напечатал), фильтровать их, а не читать лог и каталог подагентов второй раз: показаний «что происходит» на один вызов инструмента ровно одни.

- [ ] **Step 2: Тест на unchanged-поведение статуса.** В `test/tools.ts` (блок `tools4`) — после правки шага 1 вывод `pipeline_status` обязан остаться прежним: уже существующие ассерты Task 3 на `⚠ после завершения активен: w1/repro-x · bash` должны пройти без изменений. Это страховка рефакторинга, новый ассерт не нужен.

- [ ] **Step 3: Написать падающий тест на хук** в `test/e2e.ts` (по образцу сценария `T-pane`, строки 136–152): задача доходит до `PASS`, `activityNote: () => "⚠ после завершения активен: w/repro · bash (7 с назад)"`; после `runTask`:

```ts
assert.ok(n8.some((t) => t.includes("PASS") && t.includes("⚠ после завершения активен: w/repro · bash")),
  "PASS-уведомление несёт нотку о том, что агент ещё работает");
```

Второй сценарий: `activityNote` возвращает `null` → в `PASS`-строке нет `⚠`.

- [ ] **Step 4: Убедиться, что тест падает** (`npm test`, в уведомлении нет `⚠`).

- [ ] **Step 5: Реализовать хук.** В `LoopDeps` — `activityNote?: (task: TaskState) => string | null` с doc-строкой в стиле `paneTail` (и словами о том, что tmux-актёр в неё не попадает — возраст неоткуда). Хук обязан сделать **ноль tmux-вызовов**, включая `paneState`/`list-panes`: это проверяется и комментарием, и кодом (комментарий «ни одного tmux-вызова» обязан быть правдой). Локальная `const note = (t: TaskState) => { try { return deps.activityNote?.(t) ?? "" } catch { return "" } }` — исключение из хука не имеет права валить этап; подмешать к трём уведомлениям: PASS (`state.ts:630`), ESCALATION (`state.ts:453`), aborted (`state.ts:489`). Мягкие предупреждения (`333`, `412`) не трогаем — они и так про «агент работает». В `loopDeps` (`index.ts`): `activityNote: (t) => staleDoneNote(t.stage, noteRows(cwd, t, Date.now()))` — без tmux-вызовов.

- [ ] **Step 6: Документация.** README: в разделе про `pipeline_status` — что показывает (`кто что исполняет`, подагенты, `⚠ после завершения активен`), что источник — снапшоты расширения subagents и логи rpc-агентов, поэтому видны только подагенты, поднятые расширением (голый `tmux split-window` worker'а — нет), и что про основной tmux-worker нотка молчит: его занятость видна в `pipeline_status` по строке панели. roadmap: пункт прозрачности закрыть, оставив «кто conductor» и `pipeline_spawn`.

- [ ] **Step 7: `npm test` → PASS**, коммит `feat: уведомление о завершении несёт нотку о живой активности`.
