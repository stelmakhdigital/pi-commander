# Уборка панелей-сирот Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** панель, в которой pi уже нет, закрывается сама и сообщает о себе, а не висит половиной окна.

**Architecture:** ребёнок при создании панели оставляет на диске след (`<имя>-<id>.pane` с pane id), уборщик любого хозяина проверяет живость по следу, а не по памяти процесса. Правило одно на два репозитория: панель мертва ИЛИ в ней снова оболочка + след старше grace → `kill-pane`, хвост экрана в уведомление.

**Tech Stack:** TypeScript без сборки (jiti), node:fs, tmux CLI; тесты — `npm test` (pi-commander) и `node test/subagents.test.mjs` (pi-extensions).

**Spec:** `docs/superpowers/specs/2026-12-17-orphan-panes-design.md` (в pi-commander)

## Global Constraints

- Работаем в **двух репозиториях**, каждая задача знает только свой:
  - `PI_CMDER = /Users/budaev/Code/PI_AGENT/pi-commander`, ветка `feat/orphan-panes` (создаётся от `master` **после** мержа `feat/agent-transparency`);
  - `PI_EXT = /Users/budaev/.pi/agent/git/github.com/stelmakhdigital/pi-extensions`, ветка `feat/orphan-panes` от `master`.
- Ветки создаются **до** первого коммита (в этой истории доки дважды уходили в `master`). Якоря строк в плане писались до v0.9.0/v0.9.1 — перед правкой сверять `grep`, а не номер строки.
- Grace подагента — **120 с** (`ORPHAN_GRACE_MS = 120_000`), панели из реестра — **600 с** (`PANEL_GRACE_MS = 600_000`). В env не выносим.
- Молча закрывать нельзя: перед `kill-pane` — хвост экрана в уведомление (формат `formatPaneTail`), упал capture — уведомление уходит без хвоста, но не молчит.
- `capture-pane` в регулярных тиках запрещён: один `list-panes -a -F` на свип, `capture-pane` — только в момент закрытия.
- **Pane id переиспользуются, возраст панели — нет.** После перезапуска tmux-сервера адреса `%N`
  начинаются с `%0`, а след на диске и запись в реестре переживают рестарт: вчерашний след `%19`
  сегодня может указать на свежую чужую панель-оболочку (проверено на живом примере — панели этого
  проекта переехали с `%939` на `%19`). Кандидат на закрытие обязан быть **не моложе** своей метки:
  `pane_created <= mtime следа` (для реестра — `<= registeredAt`), с допуском в 2 с на округление до
  секунды. Панель новее метки — не наша: след молча удаляем, реестровую запись не трогаем вовсе
  (её владелец перерегистрирует сам). Механизм один, на оба репозитория: `#{pane_created}` добавляется
  в единственный `list-panes -a -F`; формат следа и схема реестра не меняются, pid сервера писать
  не нужно (тот же смысл, но правка формата и лишних вызов).
- Никогда не закрываем: свою панель (`$TMUX_PANE`), панель с живым pi, панель без нашего следа, панель моложе grace, чужой терминал.
- `npm test` (pi-commander) и `node test/subagents.test.mjs` (pi-extensions) проходят без живого tmux: критерий сироты — чистая функция над снимком панелей.
- Русские строки, стиль репо, таб-отступы. Новых зависимостей нет.

## Review Focus

- **Стартовый shell — не сирота:** панель законно сидит в оболочке первые `shellReadyMs` (700 мс) и дольше при медленном старте; grace обязан побеждать это, иначе уборщик режет стартующих.
- **Панели уже нет в tmux** (умерла вместе с pi): след удаляется молча, уведомления нет — человек не обязан читать про то, чего не видит.
- **Два уборщика на одном следе** (расширение и conductor): операция идемпотентна, второй видит «панели нет» и молча убирает след.
- **След побит/непарсится** — кандидата нет, файл не трогаем: лучше висящее окно, чем закрытый чужой терминал.
- **Своя панель и панель, где человек печатает** — не закрываются ни при каком возрасте.

---

### Task 0 (PI_EXT): панель подагента не имеет права быть conductor'ом

**Files:**
- Modify: `extensions/subagents/index.ts` (массив `envPrefix` в `buildLaunchScript`, ~строка 640)
- Test: `test/subagents.test.mjs` (блок `buildLaunchScript`, ~строки 383-406)

**Interfaces:**
- Consumes: ничего.
- Produces: launch-скрипт подагента поднимает `pi` с `PI_CMDER_ROLE=agent` — conductor в этой сессии не претендует на лок проекта (механизм — pi-commander v0.9.1, `agentSession()` в `conductor.ts`).

Зачем: панель подагента поднимается этим расширением, а не conductor'ом, `cd` идёт в каталог проекта, и без флага такая сессия по правилам v0.9.1 считается обычным пользователем конвейера — вправе взять `.pi/pipeline/conductor.lock` и при взятии эскалировать активную задачу, которую ведёт настоящий conductor. Это ровно тот класс, который закрыт для панелей самого conductor'а (`piPanelCmd`), но жив для панелей subagents.

- [x] **Step 1: Падающий тест** — рядом с существующей проверкой env (`assert(envLine.includes("PI_SUBAGENTS_CHILD_ID=id123456"))`):

```js
	assert(envLine.includes("PI_CMDER_ROLE=agent"), "панель подагента не претендует на роль conductor'а");
```

- [x] **Step 2: Убедиться, что тест падает** (`node test/subagents.test.mjs`).
- [x] **Step 3: Реализовать** — в массив `envPrefix` добавить строку `PI_CMDER_ROLE=agent` (рядом с `PI_SUBAGENTS_AUTO_EXIT`, без кавычек — значения константные). Комментарий в одну строку: зачем флаг дочернему pi.
- [x] **Step 4: Прогнать тесты** — `node test/subagents.test.mjs`, зелёные, вывод чистый.
- [x] **Step 5: Коммит**

```bash
git add extensions/subagents/index.ts test/subagents.test.mjs
git commit -m "оркестратор: панель подагента поднимается с PI_CMDER_ROLE=agent"
```

---

### Task 1 (PI_EXT): след панели при создании и при закрытии

**Files:**
- Modify: `extensions/subagents/index.ts` (запись/удаление следа рядом с `createSurface` и `close`)
- Modify: `extensions/subagents/tmux-backend.ts` (если удаление удобнее внутри `close`)
- Test: `test/subagents.test.mjs`

**Interfaces:**
- Consumes: `r.activityFile` (уже есть: `<artifacts>/<parentId>/<slug>-<id>.activity.json`), `surface.target` (pane id, известен после `createSurface`).
- Produces: `paneRecordFile(activityFile: string): string` — `<тот же путь>.pane` (то есть `…<slug>-<id>.pane`); в файле одна строка — pane id; `writePaneRecord(r)`, `dropPaneRecord(r)`.

- [x] **Step 1: Падающий тест** в `test/subagents.test.mjs` (рядом с `buildLaunchScript`-checks, свой `mkdtempSync`): `paneRecordFile("/tmp/x/repro-a1.activity.json")` === `"/tmp/x/repro-a1.pane"`; запись/чтение через `writePaneRecord`/`existsSync`; повторная запись перезаписывает; `dropPaneRecord` удаляет и не бросает, если файла нет.

```js
await check("pane record путь и цикл", () => {
  assert(paneRecordFile("/tmp/x/repro-a1.activity.json") === "/tmp/x/repro-a1.pane", "имя следа");
  const dir = mkdtempSync(join(tmpdir(), "sub-pane-"));
  const r = { id: "a1", activityFile: join(dir, "repro-a1.activity.json") };
  writePaneRecord(r, "%42");
  assert(readFileSync(join(dir, "repro-a1.pane"), "utf8").trim() === "%42", "содержимое — pane id");
  dropPaneRecord(r); dropPaneRecord(r);
  assert(!existsSync(join(dir, "repro-a1.pane")), "удалено");
});
```

- [x] **Step 2: Убедиться, что тест падает** (`Cannot read/write undefined` или `paneRecordFile is not exported`).

- [x] **Step 3: Реализовать** три экспорта в `index.ts`; запись — сразу после успешного `createSurface` (панель есть, pi ещё не стартовал: след должен существовать и для «pi не поднялся»), удаление — там, где уже зовётся `ensureBackend().close(...)` (`index.ts:325,791,992,1228`). Ошибки записи/удаления глотать: след — удобство, а не условие жизни ребёнка.

- [x] **Step 4: `node test/subagents.test.mjs` → PASS** (остальные проверки файла не сломаны), затем `npm test` в PI_EXT целиком.

- [x] **Step 5: Коммит** `subagents: след панели (pane id) рядом со снапшотом активности`

---

### Task 2 (PI_EXT): реклеймер — закрытие мёртвых панелей по следу

**Files:**
- Modify: `extensions/subagents/index.ts` (чистый критерий + проход по следу на старте инстанса и в `watchTick`)
- Test: `test/subagents.test.mjs`

**Interfaces:**
- Consumes: `paneRecordFile`, `readSnapshot` (уже), `ensureBackend().close`, `createTmuxBackend().captureTail`.
- Consumes additionally: `#{pane_created}` из того же `list-panes` (защита от переиспользования id, Global Constraints).
- Produces: `type PaneInfo = { dead: boolean; cmd: string; createdSec: number }`; `orphanCandidate(o: { paneId: string; ageMs: number; panes: Map<string, PaneInfo>; selfPane: string; graceMs: number }): boolean` — где `ageMs` это возраст **метки** (mtime следа), а не панели; `SHELL_COMMANDS: Set<string>`; `ORPHAN_GRACE_MS = 120_000`; `sweepPaneRecords(dir, panes, nowMs, graceMs, selfPane, close: (paneId) => void): string[]` (возвращает закрытые pane id). Хвост передаётся АРГУМЕНТОМ не обязан быть: `capture-pane` делает проводка внутри `close` — так «только в момент закрытия» гарантируется структурой, а не внимательностью.
- Правило возраста внутри `orphanCandidate`: `pane.createdSec * 1000 > ageMs-момент записи метки` ⇒ панель новее следа ⇒ это не наша панель, `false`. Формально: кандидат только если `createdSec <= (nowMs - ageMs)/1000 + 2` (допуск 2 с на округление tmux до секунды).

- [ ] **Step 0: Мелочь из ревью Task 1 + эпоха сервера.** (а) `dropPaneRecord` сейчас вызывается
  безусловно после `close` (`index.ts:327,823,1025,1264`) — если `kill-pane` упал не по «панели нет»,
  живая панель остаётся без следа и уборщик её не увидит; правка: убирать след только когда close
  подтвердил смерть панели (или панели действительно нет в списке), иначе след оставляем — он и есть
  материал для уборщика. (б) Формат следа НЕ меняем (одна строка — pane id); защитой от переиспользования
  id служит возраст панели (Global Constraints, «pane id переиспользуются») — его проверяет Task 2
  при свипе и Task 3 в критерии сироты. Сюда пункт нужен только как напоминание: не пытайтесь
  «починить» след записью pid сервера.

- [ ] **Step 1: Падающий тест** — чистый критерий на снимке, tmux не нужен:

```js
const P = (cmd, dead = false) => new Map([["%1", { dead, cmd }]]);
assert(orphanCandidate({ paneId: "%1", ageMs: 300_000, now: 0, panes: P("zsh"), selfPane: "%0", graceMs: 120_000 }), "оболочка вместо pi");
assert(!orphanCandidate({ paneId: "%1", ageMs: 300_000, now: 0, panes: P("pi"), selfPane: "%0", graceMs: 120_000 }), "живой pi не трогаем");
assert(!orphanCandidate({ paneId: "%1", ageMs: 5_000, now: 0, panes: P("zsh"), selfPane: "%0", graceMs: 120_000 }), "моложе grace — старт");
assert(!orphanCandidate({ paneId: "%0", ageMs: 300_000, now: 0, panes: P("zsh"), selfPane: "%0", graceMs: 120_000 }), "свою панель не трогаем");
assert(orphanCandidate({ paneId: "%1", ageMs: 300_000, panes: P("zsh", true), selfPane: "%0", graceMs: 120_000 }), "pane_dead");
// защита от переиспользованного id: панель создана свежее, чем нашей метке 300 с — не наша
assert(!orphanCandidate({ paneId: "%1", ageMs: 300_000, panes: new Map([["%1", { dead: false, cmd: "zsh", createdSec: 1_000 }]]), selfPane: "%0", graceMs: 120_000 }), "панель новее следа");
// наша: панель создана раньше метки (now=1_300_000 ⇒ метка написана при t≈1000)
assert(orphanCandidate({ paneId: "%1", ageMs: 300_000, now: 1_300_000, panes: new Map([["%1", { dead: false, cmd: "zsh", createdSec: 900 }]]), selfPane: "%0", graceMs: 120_000 }), "панель старше следа");
```
В сигнатуре `now` обязана быть (это `nowMs` свипа) — строки выше без `now` означают `now = ageMs`, то есть метка написана при `t≈0`; вставляйте `now` явно, как в двух последних строках, а первый блок приведите к единой форме. Смысл проверяемого — два случая «панель младше метки» / «панель старше метки», а не буккаль этих литералов.

Второй тест: `sweepPaneRecords` на `mkdtemp`-дереве со следами (`%1.pane` — оболочка, старше grace; `%2.pane` — живой pi; битый файл) закрывает ровно `%1`, битый след оставляет, список возвращает.

- [ ] **Step 2: Убедиться, что тест падает.**

- [ ] **Step 3: Реализовать.** `SHELL_COMMANDS` — то, что tmux показывает вместо pi: `zsh -zsh bash -bash sh fish dash` (login-форма с дефисом обязательна). Список панелей одним `list-panes -a -F "#{pane_id} #{pane_dead} #{pane_current_command}"`. Один проход на старте инстанса (`activate`) + один раз в `N` тиков при живых детях; `captureTail(target, 8)` → `ui.notify` в момент закрытия → `close` → `dropPaneRecord`. `ui.notify`: `subagents: закрыл панель %1 (repro): pi вышел 5 мин назад · <хвост>`.

- [ ] **Step 4: `node test/subagents.test.mjs` → PASS**, `npm test` целиком.

- [ ] **Step 5: Коммит** `subagents: реклеймер мёртвых панелей по следу`

---

### Task 3 (PI_CMDER): критерий сироты и свип панелей из реестра

**Files:**
- Create: `orphans.ts`
- Modify: `index.ts` (вызов в существующем `wdTimer`-тике), `tmux.ts` (`listPanes()` — один `list-panes -a`)
- Test: `test/selfcheck.ts`

**Interfaces:**
- Consumes: `SHELL_CMDS`/`paneState` (`tmux.ts`), `loadRegistry`, `notify`, `capturePane`/`formatPaneTail`.
- Consumes additionally: `#{pane_created}` (тот же снимок, что и в Task 2 — формат общий).
- Produces: `type PaneInfo = { dead: boolean; cmd: string; createdSec: number }` — ОДНА форма на два репозитория, не две; `listPanes(): Map<string, PaneInfo>`; `orphanRows(now, panes, agents, graceMs): { name: string; pane: string; tail: string }[]` — кандидат только если панель не старше `registeredAt` записи (допуск 2 с), иначе запись проходим молча (её владелец перерегистрирует сам); `PANEL_GRACE_MS = 600_000`.

- [ ] **Step 1: Падающий тест** в `test/selfcheck.ts` (снимок панелей передаётся, tmux не дёргается): агент с панелью в оболочке и `registeredAt` старше `PANEL_GRACE_MS` → строка в ответе; агент с живым pi → пусто; своя панель (`selfPane`) → пусто; панель, которой нет в снимке → пусто (её уже нет); **панель создана свежее `registeredAt`** (переиспользованный после рестарта id) → пусто.

- [ ] **Step 2: Убедиться, что тест падает** (`Cannot find module '../orphans.ts'`).

- [ ] **Step 3: Реализовать** `orphans.ts` (чистые функции, импорты только `node:fs`/`node:path`) и `listPanes()` в `tmux.ts` (одна команда, ошибки → пустая карта). Проводка в `index.ts`: в `wdTimer`-тике раз в ~30 с (счётчик тиков), `notify` с хвостом, `tmux kill-pane`, `dropRpc` не нужен (панель не rpc).

- [ ] **Step 4: `npm test` → PASS**, коммит `feat: закрытие панелей-сирот из реестра (оболочка вместо pi)`

---

### Task 4 (PI_CMDER): свип по следу подагентов

**Files:**
- Modify: `orphans.ts`, `index.ts`
- Test: `test/selfcheck.ts`

**Interfaces:**
- Consumes: `listPanes`, `orphanRows`, след `*.pane` (Task 1 PI_EXT) в `panelSessionDir(cwd,name)/artifacts/*/*.pane`, `SNAPSHOT_TTL_MS` (уборка старых следов).
- Produces: `subagentOrphans(cwd, panes, now): { pane: string; record: string; name: string }[]`.

- [ ] **Step 1: Падающий тест** на `mkdtemp`-дереве: след `%9` рядом со снапшотом, в снимке `%9` — оболочка, след старше `ORPHAN_GRACE_MS` → кандидат; след с живым pi → нет; битый след → нет и не удалён; след панели, которой нет в снимке → не кандидат (её уже нет, удаление следа — Task 5-ом, не здесь).

- [ ] **Step 2: Убедиться, что тест падает.**

- [ ] **Step 3: Реализовать** обход `agents/*/sessions/artifacts/*/*.pane` (один `readdir` на уровень, как `subagentRows`), возраст — `mtimeMs` следа; в `index.ts` тем же тиком: закрыть, `notify` `[commander] закрыл панель %9 (подагент w1/repro): pi вышел 3 мин назад · <хвост>`, удалить след.

- [ ] **Step 4: `npm test` → PASS**, коммит `feat: conductor закрывает панели подагентов по следу`

---

### Task 5 (PI_CMDER): `pipeline_clean` и документация

**Files:**
- Modify: `index.ts` (новый инструмент), `README.md`, `roadmap.md`
- Test: `test/tools.ts`

**Interfaces:**
- Consumes: `orphanRows`, `subagentOrphans`, `listPanes`.
- Produces: `pipeline_clean {name?}` — закрывает кандидатов **без ожидания grace** (по явному запросу человека), отвечает списком и отказами.

- [ ] **Step 1: Падающий тест** в `test/tools.ts`: вне tmux `pipeline_clean` отвечает внятным текстом («tmux недоступен» / «сирот нет»), реестр не меняет; вызов с `name` по несуществующему агенту — отказ, а не падение.

- [ ] **Step 2: Убедиться, что тест падает.**

- [ ] **Step 3: Реализовать** инструмент (описание: что закрывает, почему безопасно, что хвост экрана уйдёт в ответ), `renderCall` в стиле соседей.

- [ ] **Step 4: Документация.** README: таблица инструментов + абзац в «Layout» про след `*.pane` и правило grace; roadmap: пункт закрыт, «кто conductor» и `pipeline_spawn` остаются.

- [ ] **Step 5: `npm test` → PASS**, коммит `feat: pipeline_clean — закрыть панели-сироты по запросу`
