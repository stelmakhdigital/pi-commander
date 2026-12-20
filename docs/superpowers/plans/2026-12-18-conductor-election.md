# Выбор conductor'а Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development или superpowers:executing-plans для реализации по задачам. Шаги отмечены `- [ ]`.

**Goal:** В проекте тикает ровно один инстанс расширения: очередь, watchdog и стартовая эскалация — только у держателя файла-лока, а поднятые conductor'ом процессы (панели, rpc-дети) на лок не претендуют.

**Architecture:** Новый чистый модуль `conductor.ts` (файл-лок с сердцем, впрыск `now` и пробника живости pid — тесты без subprocess'ов). `index.ts` остаётся тонким: тело тика очереди и тика watchdog'а обёрнуто в признак держания, стартовая эскалация переезжает из момента загрузки в момент взятия проекта. Флаг `PI_CMDER_ROLE=agent` ставится в двух местах подъёма детей и означает «на лок не претендовать».

**Tech Stack:** TypeScript, node:fs/path, тесты — `test/selfcheck.ts` (assert), `test/tools.ts` (фейковый pi-хост), `test/e2e.ts`.

**Spec:** `docs/superpowers/specs/2026-12-18-conductor-election-design.md` — читать целиком, план спорит со спеком, а не заменяет его.

## Global Constraints

- Новых таймеров нет: попытка держания живёт внутри существующих `setInterval` (очередь 3000 мс, watchdog `WD.tickMs`).
- Новых зависимостей нет. `conductor.ts` импортирует только `node:fs`/`node:path`.
- `state.ts` не импортирует `conductor.ts`; `conductor.ts` не импортирует `state.ts`/`index.ts`.
- `npm test` (typecheck + selfcheck + e2e + e2e-slices + tools) проходит без tmux, сети и LLM, вывод чистый.
- Порог сердца — константа в коде, не env. Таб-отступы, русские строки, `·` как разделитель в человекостроках.
- Формулировка нотки `⚠ после завершения активен: …` и набор терминальных этапов `done | escalated | aborted` не меняются.

## Review Focus

Входы и условия, которых нет в тестах задач, но которые ударят по человеку:

- **pid переиспользован чужим процессом.** Владелец умер, его pid жил заново у другой программы: живость pid врёт, спасает только протухшее сердце. Ожидание человека: очередь встанет максимум на 30 с, а не навсегда. → тест захвата по протухшему сердцу (Task 1).
- **Побитый лок** (не JSON, пустой файл, нет поля pid). Ожидание: проект не замирает навсегда в наблюдателях. → тест (Task 1).
- **Каталога `.pi/pipeline` ещё нет** (первый запуск в чистом проекте). Ожидание: попытка держания не бросает и берёт проект. → тест (Task 1).
- **Панель worker'а не должна становиться conductor'ом даже при пустом локе** (уведомление — `pi.sendUserMessage` в чат тикающей сессии, оно ушло бы worker'у). → тесты флага и запрета (Task 2, Task 3).
- **Смерть conductor'а посреди активной задачи:** следующий захват обязан эскалировать зависшие задачи, иначе человек о них не узнает. → тест колбэка взятия (Task 1), сайт вызова смотрит ревьюер (Task 2).

---

### Task 1: Модуль `conductor.ts` — лок с сердцем

**Files:**
- Create: `conductor.ts`
- Test: `test/selfcheck.ts`

**Interfaces:**
- Consumes: ничего (только `node:fs`/`node:path`).
- Produces:
  - `export const HEARTBEAT_MS = 30_000`
  - `export type Hold = { held: boolean; took: boolean; from?: "fresh" | "dead" | "stale" }`
  - `export interface ConductorGate { tryHold(): Hold; heldNow(): boolean; owner(): { pid: number; at: string } | null }`
  - `export function conductorGate(o: { root: string; pid?: number; now?: () => number; pidAlive?: (pid: number) => boolean }): ConductorGate`
  - `export function tickAsConductor(g: ConductorGate, fn: () => void, onTook?: (from: NonNullable<Hold["from"]>) => void): boolean` — `tryHold`, при `took` вызвать `onTook(from)`, при `held` вызвать `fn()` и вернуть `true`
  - `export const agentSession = (): boolean` — `process.env.PI_CMDER_ROLE === "agent"`
  - `export function conductorOwner(root: string): { pid: number; at: string } | null` — только прочитать лок (без side-effect); битый/отсутствующий → `null`. `gate.owner()` — она же
  - `export const conductorLockFile = (root: string): string` — `<root>/.pi/pipeline/conductor.lock`

- [ ] **Step 1: Написать падающие тесты в `test/selfcheck.ts`**

Тесты строят gate на временном каталоге (`fs.mkdtempSync`), впрыскивают `pid`, `now` и `pidAlive`. Обязательные утверждения (в стиле файла — `assert.*` и `console.log("… : OK")`):

```ts
const g1 = conductorGate({ root: proj, pid: 111, now: () => T, pidAlive: () => true });
assert.deepEqual(g1.tryHold(), { held: true, took: true, from: "fresh" });   // первый тик берёт проект
assert.deepEqual(g1.tryHold(), { held: true, took: false });                 // держим — сердце обновляется, took нет
assert.equal(readLock(proj).pid, 111);
assert.notEqual(readLock(proj).at, atFirst);                                 // сердце свежее
// запись атомарна: после записи в каталоге нет *.tmp-мусора, а в самом файле всегда полный JSON
// шов read?: позволяет показать «создали, но перечитали чужой pid» -> наблюдатель, свой лок не затёрт
const g2 = conductorGate({ root: proj, pid: 222, now: () => T, pidAlive: () => true });
assert.deepEqual(g2.tryHold(), { held: false, took: false });                // чужой живой + свежее сердце — наблюдатель
// мёртвый pid владельца -> захват: from "dead", held true
// живое сердце протухло (now - at > HEARTBEAT_MS) -> захват: from "stale"
// побитый лок ("{ nope") и лок без pid -> наблюдатель НЕ вечный: следующий tryHold берёт проект
// каталога .pi/pipeline нет -> tryHold не бросает, held true
// heldNow() отражает последний tryHold (наблюдатель -> false)
// tickAsConductor: наблюдатель -> fn не вызвана, false; первый захват -> onTook("fresh") и fn вызвана, true
// захват мёртвого: onTook("dead")
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node -e "import('jiti').then(async m => { const j = m.default(import.meta.url, { interopDefault: false }); await j.import('./test/selfcheck.ts'); })"`
Expected: FAIL — «Cannot find module …/conductor.ts» или «conductorGate is not a function».

- [ ] **Step 3: Реализовать `conductor.ts`**

Файл-лок — JSON `{ pid, at }` (`at` — ISO). Алгоритм `tryHold()` — ровно по спеку, порядок проверок не менять:

1. свой `pid` в файле, `at` читается **и не протухло** (`now - at <= HEARTBEAT_MS`) → перезаписать `at`, `{ held: true, took: false }`. Своё протухшее `at` — не «мы держим»: проваливаемся в п.3 (takeover по `stale`), где эксклюзивное создание и сверка после записи решат, не успел ли нас выбить наследник. Отказываться писать нельзя: без конкурентов лок с нашим же pid остался бы протухшим навсегда, и единственный проводник встал бы навечно (сон ноутбука > 30 с).
2. файла нет → эксклюзивное создание (`flag: "wx"`, каталог создать заранее `mkdirSync(recursive: true)`), успех → `{ held: true, took: true, from: "fresh" }`, `EEXIST` → перечитать и продолжить с п.3; файл есть, но `pid` не число или `at` не парсится → **не** зависать наблюдателем, а идти в п.3 как с протухшим (иначе побитый лок навсегда запирает проект — Review Focus это прямо запрещает);
3. чужой `pid`: `live = pidAlive(pid) && now - Date.parse(at) <= HEARTBEAT_MS` (нечитаемое `at` = протухшее); живый → `{ held: false, took: false }`; иначе (`dead` — pid мёртв, `stale` — сердце протухло) → `unlinkSync` + эксклюзивное создание + **сверка после записи** (перечитать: если чужой pid — `{ held: false, took: false }`, мы проиграли гонку и становимся наблюдателем до следующего тика).

Запись лока — **атомарно**: tmp-файл в том же каталоге + `renameSync` (свой `writeFileSync` — truncate+write, конкурентное чтение в окне truncation видит пустой файл и снимает лок с живого владельца; `atomicWrite` из `state.ts` сюда не тянуть — п. про импорты, две строки на месте). Тестовый шов для сверки после записи: опция `read?: (file: string) => string | null` (по умолчанию — `readFileSync` с глотанием ошибок), чтобы тест мог показать «мы создали, но перечитали чужой pid» без настоящего второго процесса.

`owner()` — только чтение файла, побочных эффектов нет; битый/отсутствующий → `null`. `pidAlive` по умолчанию — `process.kill(pid, 0)` без `ESRCH` (= `EPERM` считать живым). Все fs-ошибки, кроме `EEXIST`/`ENOENT`, глотать: наблюдатель лучше, чем упавший conductor.

- [ ] **Step 4: Прогнать тесты — зелёные**

Run: та же команда, что в Step 2. Expected: `conductor: OK` и полный selfcheck без падений.

- [ ] **Step 5: Коммит**

```bash
git add conductor.ts test/selfcheck.ts
git commit -m "feat: conductor.ts — лок проекта с сердцем и сверкой после записи"
```

---

### Task 2: Один тикающий инстанс в `index.ts` и флаг для поднятых детей

**Files:**
- Modify: `index.ts` (таймеры очереди и watchdog'а, стартовая эскалация `index.ts:146-149`, `piPanelCmd`-вызов `index.ts:568`)
- Modify: `tmux.ts` (`piPanelCmd`)
- Modify: `rpc.ts` (`spawnProc` — окружение ребёнка)
- Test: `test/selfcheck.ts`, `test/tools.ts`

**Interfaces:**
- Consumes: `conductorGate`, `tickAsConductor`, `agentSession`, `conductorLockFile` (Task 1).
- Produces: `piPanelCmd` добавляет в команду префикс `PI_CMDER_ROLE=agent`; `rpcEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv` в `rpc.ts` — `{ ...base, PI_CMDER_ROLE: "agent" }`, используется в `spawnProc`.

- [ ] **Step 0: Убрать две мелочи из ревью Task 1 (тот же файл)**

Re-view волны нашёл: имя tmp не совпадает с домовой конвенцией (`state.ts:115` — `${file}.${pid}.tmp`, watchdog фильтрует по суффиксу), а осиротевший tmp — hardlink на живой лок: если процесс умер между `linkSync` и `finally`, первый же heartbeat этого же pid сделает `writeFileSync(tmp)` и затрёт **общий inode** с действующим локом — ровно та гонка, которую фикс закрывал.

Правка в `conductor.ts`: tmp назвать `${file}.${pid}.tmp` и перед записью tmp безусловно выполнить `fs.unlinkSync(tmp)` (с `ENOENT` проглотить). Имя оставляем детерминированным — уникальные суффиксы копили бы мусор по одному файлу на попытку, а снятие link перед записью решает проблему общего inode без накопления.

Тест (в `test/selfcheck.ts`, рядом с блоком `conductor:`): собрать лок, сделать ему hardlink с именем `${lock}.${pid}.tmp`, вызвать `tryHold()` тем же pid (путь обновления сердца) → `conductorOwner` обязана вернуть полный объект с целым `at`, а в каталоге не остаться `.tmp`-файлов. До правки тест краснеет (truncate общего inode даёт пустой лок).

Коммит: `fix: tmp лока conductor'а — домовое имя и снятие link перед записью`


- [ ] **Step 1: Падающие тесты на флаг детей**

В `test/selfcheck.ts` (рядом с существующим блоком `piPanelCmd`):

```ts
assert.match(piPanelCmd({ boot: "привет" }), /^PI_CMDER_ROLE=agent pi /);   // панель не претендует на лок
assert.equal(rpcEnv({ PATH: "/x" }).PI_CMDER_ROLE, "agent");                 // rpc-ребёнок — тоже
assert.equal(rpcEnv({ PI_CMDER_ROLE: "conductor" }).PI_CMDER_ROLE, "agent"); // ребёнок перебивает унаследованное
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: команда прогона selfcheck из Task 1 Step 2. Expected: FAIL — префикса/флага нет.

- [ ] **Step 3: Реализовать propagation флага**

В `piPanelCmd` префикс `PI_CMDER_ROLE=agent ` идёт до `pi` (tmux исполняет команду через оболочку — обычный префикс переменной работает). В `rpc.ts` — `spawn("pi", args, { cwd, stdio, env: rpcEnv() })`; `rpcEnv` экспортировать, чтобы тест дотянулся без запуска процесса.

- [ ] **Step 4: Прогнать selfcheck — зелёные, и закоммитить флаг**

```bash
git add tmux.ts rpc.ts test/selfcheck.ts
git commit -m "feat: панели и rpc-дети получают PI_CMDER_ROLE=agent"
```

- [ ] **Step 5: Регрессионный assert на флаг агента**

В `test/selfcheck.ts`: `process.env.PI_CMDER_ROLE = "agent"` → `agentSession() === true`, снять → `false` (восстановление env в `finally`). Композиционный шов отдельно не тестируется: `tickAsConductor` с наблюдателем не вызывает `fn` уже закреплено в Task 1, а `setInterval` в тестах не прокручивается.

- [ ] **Step 6: Wiring в `index.ts`**

- `const gate = agentSession() ? null : conductorGate({ root: projectRoot })` — при флаге локи нет вообще; **но** корень проекта фиксируется только первым вызовом инструмента (`rootOf`, `index.ts:140`), поэтому гейт строится лениво по текущему `projectRoot` и перестраивается при его смене (`let gateRoot = ""` + `const gateFor = (root: string) => …`). Иначе conductor, запущенный из `$HOME`, охранял бы лок не того каталога, чью очередь крутит. Смена корня старый лок не освобождает — он протухнет сам (освобождения нет по спеку).
- тело `setInterval` очереди (`index.ts:182`) обернуть в `tickAsConductor(gate, () => tickQueue(…), onTook)`; `onTook` вызывает обход зависших задач: `fresh` → прежний текст «conductor перезапустился во время задачи — перезапусти (состояние: state.json)», `dead`/`stale` → «conductor умер посреди задачи — перезапусти (состояние: state.json)». Исключение из `onTook` не должно убивать тик очереди (ревью Task 1): глотать **внутри `tickAsConductor`** (один раз, выгода обоим сайтам) и закрепить тестом, что `fn()` вызвана, когда `onTook` бросает.
- **удалить** обход `findActiveTasks` из момента загрузки (`index.ts:146-149`) — он имеет смысл только тому, кто взял проект;
- тело `wdTimer` (`index.ts:201`) — под то же держание через `gate.heldNow()` (ритм watchdog'а ≠ ритм очереди, второго `tryHold` не нужен: `heldNow()` берёт результат последнего тика очереди). Если очередь ещё ни разу не тикнула (`heldNow() === false`), watchdog не тикает — это правильно, держать проект начнёт очередь.

`tickQueue`/watchdog остаются на `projectRoot` (корень фиксируется первым вызовом инструмента) — лок берётся по тому же корню, что и `.pi/pipeline` задач.

- [ ] **Step 7: Полный `npm test` — зелёные**

Run: `npm test`. Expected: typecheck + selfcheck + e2e + e2e-slices + tools, вывод без шума. Особое внимание: e2e-сценарии с `activityNote` и tools-тест `pipeline_agents` не должны дрогнуть (они не поднимают таймеры).

- [ ] **Step 8: Коммит**

```bash
git add index.ts test/selfcheck.ts
git commit -m "fix: очередь и watchdog тикают только у держателя проекта"
```

- [ ] **Step 9: Закрыть findings ревью Task 2**

Ревьюер проверил мутациями: удаление `escalateStale` из сайта вызова, поломка перестроения гейта при смене корня и снятие guard'а `heldNow()` в `wdTimer` — весь `npm test` зелёный. Плюс Minor: агентский блок tools-теста оставляет второй инстанс с живыми unref-таймерами, и его `PI_CMDER_ROLE=agent` висит в env 3.2 с на весь процесс.

Три правки:

1. **Positive-путь в `test/tools.ts`**, симметрично агентскому блоку: инстанс **без** флага, во временном проекте с готовым `.pi/pipeline` и активной задачей (не терминальный stage, актёр — существующая панель фейкового tmux или любой живой surface), дать тикнуть очереди, дождаться `.escalate`-файла у задачи и `conductor.lock` в проекте, и проверить, что в локе лежит `process.pid`. Этот тест обязан покраснеть при удалении `escalateStale` из сайта вызова (проверь мутацией). Мутация `gateRoot !== root` -> `!gate` ему **не** ловится: `projectRoot` фиксируется до первого тика, и при одном корне варианты эквивалентны — различие появилось бы только при живом переезде инстанса между двумя проектами (плана такого теста нет, это follow-up, см. roadmap).
2. **Guard `heldNow()` закрепить срезанным тестом**: в том же блоке убедиться, что watchdog не наблюдает, пока инстанс не держит проект (если это невозможно без расплюсовывания `wdTimer` — закрепи хотя бы прямого вызова: гейт без `tryHold` даёт `heldNow() === false`, и комментарий у guard'а обязан это отражать).
3. **Лока нет там, где нет `.pi/pipeline`** (правка спека, раздел «Где локу не бывать»): `gateFor(root)` возвращает `null`, если каталога `PIPELINE_DIR(root)` не существует (`PIPELINE_DIR` — `state.ts:75`, импорт в `index.ts` уже есть). Тест: инстанс, у которого корень без `.pi/pipeline`, не создаёт каталога и не пишет лога за время > тика. Это же закрывает мусор `~/.pi/pipeline/conductor.lock` от сессий, запущенных не из проекта.

   Туда же — guard, который план не предусматривал (нашёл координатор при разборе): при **смене корня** гейт строится заново, первое взятие даёт `fresh`, и `escalateStale` прошёлся бы по активным задачам нового корня — включая те, что этот же процесс сам запустил (они в `launched`). В `escalateStale` пропускать `t.id`, которые есть в `launched`: чужие зависшие задачи эскалируем, свои ведём дальше. Комментарий в одну строку у пропуска.
4. Мелочь-гигиена: в агентском блоке не оставлять инстанс с живыми таймерами (снять их, если `commander` отдаёт ручки, — или перенести блок так, чтобы он оставался последним, и написать об этом в комментарии строкой выше).

Коммит: `test+fix: positive-путь проводника, guard watchdog'а и запрет лока вне проекта`

---

### Task 3: Кто conductor — видно человеку

**Files:**
- Modify: `index.ts` (`pipeline_agents`)
- Modify: `README.md`, `roadmap.md`
- Test: `test/tools.ts`

**Interfaces:**
- Consumes: `conductorOwner(root)` и `conductorLockFile` (Task 1), `agentSession` (Task 2).
- Produces: строка `conductor: …` в шапке `pipeline_agents`.

- [ ] **Step 1: Падающий тест в `test/tools.ts`**

В существующем блоке `pipeline_agents` (он уже жонглирует `TMUX_PANE` — env трогать так же аккуратно):

```ts
// своей сессией держим проект -> в выводе есть "conductor: <process.pid> (эта сессия)"
assert.match(out, new RegExp(`conductor: ${process.pid} \\(эта сессия\\)`));
// PI_CMDER_ROLE=agent -> строка обязана быть и не обещать тиканье отсюда
assert.match(outAgent, /conductor: .*(не эта сессия|очередь стоит|нет)/);
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `node -e "import('jiti').then(async m => { const j = m.default(import.meta.url, { interopDefault: false }); await j.import('./test/tools.ts'); })"`
Expected: FAIL — строки `conductor:` в выводе нет.

- [ ] **Step 3: Реализовать строку в `pipeline_agents`**

Строка печатается до списка агентов, одна строка:

- держим (`owner()?.pid === process.pid`) → `conductor: <pid> (эта сессия)`;
- чужой владелец → `conductor: <pid> (не эта сессия — очередь отсюда не тикает)`;
- локу нет (`owner() === null`) → `conductor: нет (очередь стоит — откройте сессию conductor'а)`.

`pid` в строке — из файла (`conductorOwner(cwd)`), не из `process.pid`, чтобы человек видел мёртвого владельца до захвата; у поднятого агента (`agentSession()`) локом никто не держит, и строка берётся из файла честно.

- [ ] **Step 4: Прогнать tools-тест — зелёные** (та же команда, что в Step 2).

- [ ] **Step 5: Документация**

`README.md`: в раздел про живость/надзор — абзац «Кто conductor»: один тикающий инстанс на проект, `.pi/pipeline/conductor.lock` с сердцем 30 с, захват по мёртвому pid или протухшему сердцу, панели и rpc-дети с `PI_CMDER_ROLE=agent` не тикают и не получают уведомлений, очередь стоит без человеческой сессии и это видно в `pipeline_agents`. Отметить, что файл лока после смерти владельца остаётся (перезаписывается) и удалять его не надо. `roadmap.md`: пункт «Кто conductor» в § «Прозрачность агентов» → `[x]` с формулировкой, что именно решено (лок + флаг), и что уборка сирот получает владельца проекта.

- [ ] **Step 6: Полный `npm test` и коммит**

```bash
git add index.ts test/tools.ts README.md roadmap.md
git commit -m "feat: pipeline_agents показывает, кто conductor; README и roadmap"
```
