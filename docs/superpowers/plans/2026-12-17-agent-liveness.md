# Живость агентов и pipeline_retry (шаг A) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax in tracking.

**Goal:** Conductor перестаёт ждать мёртвого агента: смерть `pi` в панели и ошибка rpc-агента видны за период опроса живости (~15 с вместо 45 мин), а эскалированную задачу можно продолжить с её раунда.

**Architecture:** Живость tmux-агента определяется по процессу в панели (`pane_dead` + `pane_current_command`), а не по факту существования панели. Панели, поднятые conductor'ом, получают известный каталог сессий (`--session-dir`), так что watchdog читает логи tool-вызовов и у tmux-агентов. Ошибка rpc-агента (`response.success === false`) валит этап с текстом ошибки. Новый инструмент `pipeline_retry` возвращает эскалированную/остановленную задачу в очередь.

**Tech Stack:** TypeScript strict, ESM с `.ts`-импортами, Node ≥ 22, tmux 3.x; тесты — собственный selfcheck/e2e/tools, без сети, tmux и LLM.

**Spec:** `docs/superpowers/specs/2026-12-17-agent-liveness-design.md`

## Global Constraints

- tmux 3.x: `pane_busy` и `pane_last_activity` отдают пустую строку — не использовать; опора на `pane_dead` и `pane_current_command`.
- Новые зависимости запрещены.
- `npm test` (typecheck + selfcheck + e2e + e2e-slices + tools) обязан проходить без tmux, сети и LLM.
- Один обход каталога задач на тик очереди (v0.7) не превращать в два.
- Сообщения пользователю и брифы — по-русски, в стиле соседних строк.
- Каталоги сессий: `.pi/pipeline/rpc/<name>/sessions` (rpc, уже есть), `.pi/pipeline/agents/<name>/sessions` (панели, новое).
- После каждого зелёного `npm test` — коммит.

## Review Focus

- Панель цела, а `pi` в ней завершился (в панели оболочка) → агент мёртв, этап валится сразу, а не по `hardIdleMs`.
- Панель занята долгим молчаливым прогоном (`pane_busy` пустой) → агент жив, нюджа нет.
- `pi` в панели запущен вложенной оболочкой (пользовательский `kind=tmux`) → `pane_current_command` равен процессу pi, агент жив.
- Агент сообщил rpc-ошибку и в том же этапе создал done-файл → done важнее ошибки, этап проходит.
- Повтор эскалированной задачи: id не должен оставаться в процессном `launched`, иначе очередь его не поднимет.
- Задача `done`/`queued`/активна → `pipeline_retry` отказывает и ничего не меняет.
- TMUX-агент без известного каталога сессий (`kind=tmux`) → watchdog не падает, детект зацикливания к нему просто не применяется.
- Эскалация по tmux-актёру, чью панель не удалось снять (`capture-pane` упал) → уведомление уходит без хвоста экрана.

---

## Task 1: Живость панели по процессу, а не по факту панели

**Files:**
- Modify: `tmux.ts`
- Test: `test/selfcheck.ts`

**Interfaces:**
- Produces: `paneState(pane: string): { dead: boolean; cmd: string }` (бросает, если панели нет), `paneLooksAlive(dead: boolean, cmd: string): boolean`, `SHELL_CMDS: Set<string>`; сигнатура `isAlive(pane: string): boolean` не меняется, меняется поведение.

- [ ] **Step 1: Написать падающий тест на предикат живости**

В `test/selfcheck.ts` (импорты `paneLooksAlive`, `SHELL_CMDS` из `../tmux.ts`):

```ts
assert.equal(paneLooksAlive(false, "node"), true, "tmux: панель с процессом pi жива");
assert.equal(paneLooksAlive(false, "pi"), true, "tmux: pi вложенной оболочкой — жив");
assert.equal(paneLooksAlive(false, "zsh"), false, "tmux: оболочка вместо pi = агент мёртв");
assert.equal(paneLooksAlive(true, "node"), false, "tmux: pane_dead=1 = мёртв");
assert.ok(SHELL_CMDS.has("bash") && SHELL_CMDS.has("-"), "tmux: список оболочек полон");
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `node -e "import('jiti').then(async m => { const j = m.default(import.meta.url, { interopDefault: false }); await j.import('./test/selfcheck.ts'); })"`
Expected: FAIL — `paneLooksAlive` не экспортируется.

- [ ] **Step 3: Реализовать в `tmux.ts`**

`SHELL_CMDS` = `new Set(["zsh","bash","sh","fish","login","dash","-"])`, дополненный именами из `process.env.PI_CMDER_SHELLS` (через запятую, непустые) — тот же приём, что env-пороги в `wdConfig`. `paneLooksAlive(dead, cmd) = !dead && !SHELL_CMDS.has(cmd)`. `paneState(pane)` — один вызов `tmux("list-panes", "-t", pane, "-F", "#{pane_dead} #{pane_current_command}")`, первая строка делится на два поля, `dead = (первое === "1")`. `isAlive` — `try { const s = paneState(pane); return paneLooksAlive(s.dead, s.cmd); } catch { return false; }`.

- [ ] **Step 4: Прогнать тесты**

Run: `npm test`
Expected: PASS, `selfcheck: OK`

- [ ] **Step 5: Коммит**

```bash
git add tmux.ts test/selfcheck.ts
git commit -m "tmux: живость панели по pane_current_command, оболочка = агент мёртв"
```

---

## Task 2: Каталог сессий у панелей и команда запуска панели

**Files:**
- Modify: `state.ts` (`panelSessionDir`), `tmux.ts` (`piPanelCmd`), `index.ts` (`pipeline_register` kind=tmux-auto/split, хук `sessionDir`), `test/selfcheck.ts`

**Interfaces:**
- Consumes: `PIPELINE_DIR(cwd)` (state.ts), параметр `yolo` `pipeline_register` (уже есть).
- Produces: `panelSessionDir(cwd: string, name: string): string` (state.ts), `piPanelCmd(o: { sessionDir?: string; yolo?: boolean; boot: string }): string` (tmux.ts).

- [ ] **Step 1: Написать падающие тесты**

`test/selfcheck.ts` (импорты `piPanelCmd` из `../tmux.ts`, `panelSessionDir` из `../state.ts`):

```ts
assert.equal(
	piPanelCmd({ sessionDir: "/tmp/sess", yolo: true, boot: "Бутстрап 'важно'" }),
	"pi --session-dir /tmp/sess --yolo 'Бутстрап важно'",
	"панель: флаги до промпта, вложенные кавычки вырезаны",
);
assert.equal(piPanelCmd({ boot: "b" }), "pi 'b'", "панель: без sessionDir и yolo — как раньше");
assert.equal(panelSessionDir("/proj", "w1"), path.join("/proj", ".pi", "pipeline", "agents", "w1", "sessions"), "панель: каталог сессий агента");
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `npm test`
Expected: FAIL на `piPanelCmd`/`panelSessionDir`.

- [ ] **Step 3: Реализовать**

`state.ts`: `export const panelSessionDir = (cwd: string, name: string) => path.join(PIPELINE_DIR(cwd), "agents", name, "sessions");`

`tmux.ts`: `piPanelCmd` = `["pi", ...(sessionDir ? ["--session-dir", sessionDir] : []), ...(yolo ? ["--yolo"] : [])].join(" ") + " '" + boot.replace(/'/g, "") + "'"`.

`index.ts`, ветка `tmux-auto`/`tmux-split` в `pipeline_register`: после проверки `$TMUX_PANE` (не раньше!) создать `panelSessionDir(cwd, p.name)` через `fs.mkdirSync(..., { recursive: true })`, собрать `piPanelCmd({ sessionDir, yolo: p.yolo, boot })` и передать в `createWindow`/`createPane` вместо ручной строки. В хуках `wd.tick` поле `sessionDir`: tmux-агенту вернуть `panelSessionDir(cwd, a.name)`, если каталог существует, иначе `null` (ветка rpc не меняется).

- [ ] **Step 4: Проверить, что старая ручная сборка команды удалена, и прогнать тесты**

Run: `grep -n '"--yolo " : ""' index.ts`
Expected: пусто. Если каталога сессий у tmux-агента нет (`kind=tmux`, чужая панель), хук `sessionDir` обязан вернуть `null` — это держат зелёными существующие watchdog-блоки selfcheck, где `sessionDir: () => null`.

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Коммит**

```bash
git add state.ts tmux.ts index.ts test/selfcheck.ts
git commit -m "register: панели с --session-dir — логи tmux-агентов доступны watchdog'у"
```

---

## Task 3: Ошибка агента валит этап

**Files:**
- Modify: `rpc.ts`, `state.ts`, `scheduler.ts`, `index.ts`, `test/selfcheck.ts`, `test/e2e.ts`

**Interfaces:**
- Consumes: `RpcAgent.lastError` (уже есть).
- Produces: `RpcAgent.prompt()` обнуляет `lastError`; `AgentPool.agentError?(a: Agent): string | null` (scheduler.ts); `LoopDeps.agentError?: (a: Agent) => string | null`; `StageResult["reason"]` и union возврата `waitWhileAlive` дополняются `"agent-error"`.

- [ ] **Step 1: Написать падающий тест на `waitForStage`**

`test/selfcheck.ts` — новый блок, с добавлением `waitForStage` и `LoopDeps` в импорт `../state.ts`. Без правки `waitForStage` не вернёт управление никогда (ожидание done-файла с `POLL_MS`), поэтому гонка с таймаутом:

```ts
{
	const withTimeout = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
	const ecwd = fs.mkdtempSync(path.join(os.tmpdir(), "commander-agenterr-"));
	const edir = path.join(ecwd, ".pi", "pipeline", "T-aerr");
	fs.mkdirSync(path.join(edir, "round-1"), { recursive: true });
	const etask: TaskState = { id: "T-aerr", dir: edir, base_head: null, cwd: ecwd, round: 1, stage: "worker", max_rounds: 3, history: [], agents: { worker: "w" }, started_at: "", stage_started_at: "" };
	const eactor: Agent = { name: "w", role: "worker", surface: { kind: "rpc" } };
	const edeps: LoopDeps = { agents: [eactor], sendTo: () => {}, alive: () => true, notify: () => {}, agentError: () => "provider: 429 rate limit" };
	assert.equal((await withTimeout(waitForStage(etask, path.join(edir, "round-1"), edeps, eactor), 5000))?.reason, "agent-error", "waitForStage: ошибка агента = провал этапа");
	// done-файл важнее ошибки: агент ошибся, но финальный шаг сделал
	fs.writeFileSync(path.join(edir, "round-1", "done-worker"), "");
	assert.equal((await waitForStage(etask, path.join(edir, "round-1"), edeps, eactor)).reason, "ok", "waitForStage: done-файл важнее ошибки агента");
}
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `node -e "... ./test/selfcheck.ts"` (одной строкой, как в package.json)
Expected: FAIL — первый ассерт даёт `"timeout"` вместо `"agent-error"`.

- [ ] **Step 3: Реализовать проброс ошибки**

`rpc.ts`: в `prompt(line)` перед записью в stdin — `this.lastError = null` (значение имеет только ошибка
текущего промпта). `lastError` обязан писать только отказ транспорта: `response` с `success: false`
(`rec.error || "rpc error"`, чтобы пустая строка тоже считалась ошибкой) и отказ запустить процесс.
Вывод pi в stderr — в отдельное диагностическое поле `lastStderr`, этап оно не валит: предупреждения в
stderr штатные, а ложная эскалация стоит дороже пропущенной (решение оркестратора по ревью Task 3,
спека обновлена).

`state.ts`:
- `LoopDeps.agentError?: (a: Agent) => string | null`; `WaitDeps` тоже получает `agentError?: () => string | null` и все места сборки `WaitDeps` (`waitDeps()`, Q&A-ожидание) его прокидывают;
- `waitWhileAlive` и `waitForStage` проверяют ошибку после проверки done-маркера и до проверки живости; возврат `"agent-error"` (в `waitForStage` — `{ ok: false, reason: "agent-error" }`), union-типы расширить;
- в `runTask` словарь причин worker-этапа и ветки `plannerStage`/`judgeStage` получают `agent-error` с текстом `агент <name> (<роль>): ошибка агента — <текст>` (текст из `agentError(actor) ?? "неизвестная ошибка"`) → обычный `escalate`.

`scheduler.ts`: в `makeDeps` — `agentError: (a) => pool.agentError?.(a) ?? null`.

`index.ts`: в объекте `pool` — `agentError: (a) => (a.surface.kind === "rpc" ? (rpcAgents.get(a.name)?.lastError ?? null) : null)`.

- [ ] **Step 4: Добавить сквозную проверку и прогнать тесты**

`test/e2e.ts` — в конце файла прогон `T-err`: та же фейковая обвязка, что в существующем e2e, но `deps.agentError` возвращает `"provider: 429 rate limit"` для worker'а, а `sendTo` пишет артефакты как обычно; запуск `runTask` обернуть в ту же гонку с таймаутом (6 с). Ассерт: `stage === "escalated"` и `notes` содержит `429`.

Run: `npm test`
Expected: PASS, включая новый e2e-прогон

- [ ] **Step 5: Коммит**

```bash
git add rpc.ts state.ts scheduler.ts index.ts test/selfcheck.ts test/e2e.ts
git commit -m "ошибка агента валит этап вместо ожидания done-файла"
```

---

## Task 4: Очистка `launched` и pipeline_retry

**Files:**
- Modify: `scheduler.ts` (prune `launched`), `state.ts` (экспорт `ESCALATE_FILE`), `index.ts` (инструмент `pipeline_retry`), `test/selfcheck.ts`, `test/tools.ts`

**Interfaces:**
- Consumes: `taskHistory`, `isActive`, `isClaiming` (state.ts), `ABORT_FILE` (state.ts, уже экспортирован), `ESCALATE_FILE` (state.ts — экспорт из этого задача), замыкание `launched` в `index.ts`.
- Produces: `tickQueue` вычищает из `d.launched` id задач в терминальном состоянии; инструмент `pipeline_retry` с параметром `{ id: string }`, возвращающий задачу в `stage = "queued"` с удалёнными `.escalate`/`.abort`.

- [ ] **Step 1: Написать падающий тест на prune `launched`**

`test/selfcheck.ts`, в существующий блок scheduler (после ассерта «очередь запустила живую задачу… дошёл до pass»):

```ts
fs.rmSync(path.join(cwd, ".pi", "pipeline", "T-s1"), { recursive: true, force: true });
tickQueue(schedDeps(mkPool(), new Set(["T-s1"])));
assert.ok(!doneLaunched.has("T-s1"), "scheduler: id снятой с диска задачи убран из launched");
```

(точное имя переменной окружения каталога — как в существующем блоке; смысл: `launched` чистится по исчезновению задачи, а не по терминальной стадии —terminal-стадийный id снимает `launchTask.finally`.)

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npm test`
Expected: FAIL — id остаётся в `launched`.

- [ ] **Step 3: Реализовать prune**

`scheduler.ts`, два шага:
- `launchTask`: убрать id из `launched` по завершении `runTask` — `.finally(() => launched.delete(task.id))`. Значение `launched` теперь точное: «у этого процесса есть живой раннер задачи».
- в начале `tickQueue` (после `const all = taskHistory(d.cwd)`): удалить из `d.launched` id задач, которых больше нет в `all` (каталог снят с диска). Обход — по уже прочитанному `all`, нового скана каталога нет. Ветка «stage терминальный» НЕ нужна: раннер сам снимет id, когда свернётся.

- [ ] **Step 4: Написать падающие тесты на `pipeline_retry`**

`test/tools.ts` (после проверок abort/remove; `mk` и `out` — из шапки файла):

```ts
mk("T-esc", "escalated");
fs.writeFileSync(path.join(cwd, ".pi", "pipeline", "T-esc", ".escalate"), "причина");
assert.ok((await out("pipeline_retry", { id: "T-esc" })).includes("в очереди"), "retry: эскалированная задача вернулась в очередь");
assert.equal(readState(cwd, "T-esc")?.stage, "queued", "retry: stage=queued");
assert.ok(!fs.existsSync(path.join(cwd, ".pi", "pipeline", "T-esc", ".escalate")), "retry: .escalate снят");
assert.ok((await out("pipeline_retry", { id: "T-d" })).includes("не эскалирована"), "retry: завершённую задачу не перезапускает");
assert.ok((await out("pipeline_retry", { id: "T-nope" })).includes("не найдена"), "retry: неизвестный id");
```

- [ ] **Step 5: Убедиться, что тесты падают**

Run: `npm test`
Expected: FAIL — `pipeline_retry` не зарегистрирован.

- [ ] **Step 6: Реализовать инструмент**

`state.ts`: `export const ESCALATE_FILE = ".escalate";` (константа уже есть внутри модуля — добавить `export`).

`index.ts`, рядом с `pipeline_abort`: `pi.registerTool({ name: "pipeline_retry", ... parameters: Type.Object({ id: Type.String({ description: "id задачи (pipeline_status)" }) }) })`. Логика: `readState(cwd, p.id)`; нет → `Задача <id> не найдена (pipeline_status).`; `stage` не в `["escalated","aborted"]` → `Задача <id> не эскалирована (stage=<stage>) — продолжить можно только остановленную или эскалированную.`; иначе `fs.rmSync` с `force: true` для `.escalate` и `ABORT_FILE`, `stage = "queued"` (из `launched` id НЕ удалять: если старый раннер ещё сворачивается, очередь подождёт его сама и не поднимет второй раннер той же задачи), `stage_started_at = new Date().toISOString()`, `saveState`, ответ: `<id> снова в очереди (round <N>; раунд и артефакты сохранены): стартует, когда набор агентов освободится. Бриф раунда будет отправлен заново.`

- [ ] **Step 7: Прогнать тесты и закоммитить**

```bash
npm test && git add scheduler.ts state.ts index.ts test/selfcheck.ts test/tools.ts && git commit -m "launched: уборка id завершённых задач + pipeline_retry"
```

---

## Task 5: Хвост экрана tmux-актёра в уведомлении об эскалации

**Files:**
- Modify: `tmux.ts` (`capturePane`), `watchdog.ts` (`paneTail`-хук, `formatPaneTail`, текст эскалации), `index.ts` (реализация хука), `test/selfcheck.ts`

**Interfaces:**
- Consumes: `tmux(...)` (tmux.ts), `h.actors(t)` и `h.notify` (watchdog.ts).
- Produces: `capturePane(pane: string, lines?: number): string` (tmux.ts, `""` при любой ошибке tmux), `formatPaneTail(t: string): string` (watchdog.ts), `WatchdogHooks.paneTail?: (a: Agent) => string | null`.

- [ ] **Step 1: Написать падающие тесты**

`test/selfcheck.ts` (импорт `formatPaneTail` из `../watchdog.ts`):

```ts
assert.equal(formatPaneTail("a\n\n  \nb"), "a | b", "watchdog: хвост экрана схлопнут в одну строку");
assert.equal(formatPaneTail(""), "", "watchdog: пустой экран — пустая строка");
```

Хук опционален: блоки selfcheck, где `paneTail` в хуках отсутствует, и блок с `whooks5` обязаны остаться зелёными (escalate без хука работает как раньше) — это и есть проверка «панель не снялась → уведомление уходит без хвоста».

и в существующем блоке эскалации `T-wd` (там, где `whooks`) в хуки добавить `paneTail: (a) => (a.surface.kind === "tmux" ? "pi закончился\nbudaev@host ~ %" : null)`, а после ассерта про `noted[0]` — новый:

```ts
assert.ok(noted[0].includes("budaev@host"), "watchdog: в эскалации есть хвост экрана tmux-актёра");
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `npm test`
Expected: FAIL — `formatPaneTail` не определена / в тексте нет хвоста.

- [ ] **Step 3: Реализовать**

`tmux.ts`: `capturePane(pane, lines = 30)` — `tmux("capture-pane", "-p", "-S", "-" + lines, "-t", pane)`, обёрнуто в `try/catch → ""`.

`watchdog.ts`: `export const formatPaneTail = (t: string): string => t.split("\n").map((l) => l.trim()).filter(Boolean).slice(-8).join(" | ");` В `escalate()` попросить `h.paneTail?.(a)` у каждого актёра из `h.actors(t)`, склеить непустые `formatPaneTail` в суффикс ` Экран <name>: <хвост>.` (через ` `) и добавить его в текст `h.notify`. Фильтра по типу транспорта в watchdog нет — решать, у кого есть экран, должно в вызывающем коде. `WatchdogHooks` получает `paneTail?: (a: Agent) => string | null`.

`index.ts`: в хуках `wd.tick` — `paneTail: (a) => (a.surface.kind === "tmux" ? capturePane(a.surface.target) : null)`.

- [ ] **Step 4: Прогнать тесты**

Run: `npm test`
Expected: PASS (существующие ассерты «`⚠ WATCHDOG`» и «дублей эскалации нет» остаются зелёными)

- [ ] **Step 5: Коммит**

```bash
git add tmux.ts watchdog.ts index.ts test/selfcheck.ts
git commit -m "watchdog: хвост экрана tmux-актёра в уведомлении об эскалации"
```

---

## Task 6: Документация поведения

**Files:**
- Modify: `README.md`, `roadmap.md`

**Interfaces:**
- Consumes: всё выше.
- Produces: задокументированные `pipeline_retry`, `PI_CMDER_SHELLS`, `.pi/pipeline/agents/<name>/sessions`, новый текст эскалации.

- [ ] **Step 1: Обновить README**

Добавить: `pipeline_retry` в таблицу инструментов и в таблицу «Пока задача летит» («Продолжи эскалированную задачу»); в «Loop и guardrails» — что ошибка агента валит этап сразу, а оболочка в панели считается мёртвым агентом; в «Рестарты conductor'а» — что панель поднимается с `--session-dir` и watchdog читает её логи; в «Layout» — `agents/<name>/sessions`; в перечне env — `PI_CMDER_SHELLS`.

- [ ] **Step 2: Обновить roadmap**

Новая секция `## Живость агентов (шаг A, 2026-12-17)` с отмеченными пунктами этой правки и незакрытым `[ ]` про шаг B: надзор conductor'а над подагентами worker'а через `pipeline_spawn` с правкой PROTOCOL §worker и всех пяти шаблонов.

- [ ] **Step 3: Проверить, что README не разошёлся с кодом**

Run: `grep -c "pipeline_retry" README.md && grep -c "PI_CMDER_SHELLS" README.md`
Expected: оба числа ≥ 1

- [ ] **Step 4: Прогнать тесты и закоммитить**

```bash
npm test && git add README.md roadmap.md && git commit -m "docs: живость агентов, pipeline_retry и каталог сессий панелей"
```
