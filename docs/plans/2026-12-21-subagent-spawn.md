# План: надзор conductor'а над подагентами (шаг B)

Спека: `docs/specs/2026-12-21-subagent-spawn-design.md`. Исполнение: два
параллельных воркера (пересечения по файлам нет), ревью — после обоих.

Задачи W1 (проводник: `index.ts`, `state.ts` (только `Agent.parent` +
`normalizeAgent`), `test/*`):

- [ ] **B1. Модель.** `Agent.parent?: string`, `Agent.task?: string` —
  `normalizeAgent` пропускает поля (строки, иначе undefined). Тест-паттерн —
  соседние ассерты normalizeAgent в selfcheck. Ожидаемый результат:
  `normalizeAgent({name:"backend~T-1", role:"worker", pane:"%1", parent:"w1",
  task:"T-1"})` сохраняет parent/task; `{parent: 5}` — parent undefined.
  Expected: selfcheck зелёный.

- [ ] **B2. Разбор заявок (чистые функции, index.ts, экспорт для теста).**
  `spawnName(taskId, role)` → `${role}~${taskId}`; `spawnBranch(taskId, role)`
  → `agent/${taskId}/${role}`; `parseSpawnReq(raw: unknown)` → `{role, prompt,
  pane?} | null` (валидность: v===1, role — agentNameOk-строка, prompt —
  строка, pane — опциональная строка). Тесты в selfcheck на здоровые/битые
  входy. Expected: ассерты проходят.

- [ ] **B3. tickSpawns + prune (проводник).**
  `subagentsOf(agents, taskId)` — чистая: записи реестра с `task === taskId`.
  В `tickAsConductor`-теле рядом с `tickQueue`: для активных задач — обход
  `<task>/spawn/*.req.json` без resp: register-конфликт (имя уже в реестре) →
  resp `{error}`; иначе createPane(req.pane, piPanelCmd({cwd, sessionDir:
  panelSessionDir, yolo:true, boot})) + запись в реестр
  `{name, role:"worker", surface, registeredAt, parent, task}` + resp
  `{pane}`; бросок createPane → resp `{error}`.
  `pruneSpawn(agents, doneTasks, reqBranches)` — чистая: кого снять (запись,
  задача которой не активна) и чьи ветки (из req-файлов снятых задач).
  Исполнение в тике: killPane «нашей» панели (каталог сессий есть), реестр
  минус запись, `git branch -d`. Ожидание/тесты: чистые функции — selfcheck
  (subagentsOf, pruneSpawn); tmux-часть — за швами, e2e не нужен (шов
  createPane/killPane — реальный tmux, вне npm test, как свип-сирот).
  Expected: зелёный selfcheck; tick wired в `setInterval`-теле ровно один вызов.

- [ ] **B4. Инструмент `pipeline_spawn`.** Параметры `{task, role, prompt}`.
  execute: cwd=rootOf; задача существует (readState) — иначе текст; пишет
  `<task>/spawn/<role>.req.json` атомарно `{v:1, role, prompt, pane:
  process.env.TMUX_PANE, parent: ??}` — parent: имя вызывающего worker'а.
  parent берётся из env `PI_CMDER_AGENT`, которое piPanelCmd вешает на панели
  conductor'а (панель знает, кто в ней агент) — см. B5. Полл resp: 500 мс ×
  60; `{pane}` → «Панель <pane>, ветка agent/<task>/<role>»; `{error}` →
  текст; таймаут → «conductor заявку не взял (нет сессии conductor'а?)».
  renderCall — по образцу pipeline_register. Тест в test/tools.ts: req
  пишется, resp-успех/ошибка/таймаут (resp подкладывается из теста; таймаут
  — с укороченным лимитом через параметр-шов или env). Expected: tools зелёный.

- [ ] **B5. `PI_CMDER_AGENT=<имя>` в piPanelCmd** (tmux.ts + вызовы): панель
  знает своё агентское имя → B4 знает parent; spawn подагента подагентом
  получил бы имя вида `backend~T-1` — легально. Тест piPanelCmd: префикс
  рядом с PI_CMDER_ROLE, кавычи как у sessionDir. Expected: selfcheck зелёный.

Задачи W2 (протокол/шаблоны/доки: `protocol.ts`, `templates/*`, `README.md`):

- [ ] **B6. PROTOCOL.** Новый §«подагенты (spawn через conductor)» после
  §worker: pipeline_spawn task/role/prompt вместо голого split; ветка
  `agent/<T-id>/<role>` от корневой ветки задачи; подагент не спрашивает
  человека, финальный шаг — отчёт worker'у (merge/push решает worker — как
  сейчас в шаблонах); conductor видит живость панели и убирает её после
  задачи. selfcheck ассерт на PROTOCOL (ключевые слова раздела) — файл W1
  не трогает, ассерт в протоколе… НЕТ: тест PROTOCOL живёт в selfcheck.ts
  (W1-файл) — добавить строчку в коммит B6 не может; положить ассерт рядом,
  где текущие ассерты PROTOCOL (selfcheck) — исполняет W1 по тексту B6,
  маркеры: «## подагенты», «pipeline_spawn», `agent/<T-id>/<role>`.
- [ ] **B7. Пять шаблонов.** `worker_prompt_addition.md` и `worker_roles.md`
  всех пяти: фразы «в tmux через pi» / «запустить подагента» → «через
  инструмент pipeline_spawn (task, role, prompt)»; конвенция ветки
  `agent/<T-id>/<role>` вместо `agent/<role>/<iteration>`; остальной текст
  (git-протокол подагента, права worker'а) — не трогать. Файлы различаются —
  правка по месту в каждом.
- [ ] **B8. README.** Строка `pipeline_spawn` в таблицу инструментов; в
  разделе про подагентов/прозрачность — абзац: голые split по-прежнему
  невидимы, spawn через conductor даёт живость, хвост экрана в эскалации и
  уборку панели/реестра/слитых веток после задачи.

Ревью: npm test (юнит-слой), затем живой прогон вне npm test (как свип):
tmux-окно, conductor + worker-панель, worker жмёт pipeline_spawn, убить
панель подагента — watchdog должен эскалировать с ИМЕНЕМ подагента; задача
done — панель/реестр/ветка убраны.
