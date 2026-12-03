# dsh-boss-agent — M4（巡检：boss 侧主动发现，不再等 worker 回调）

让一个「boss」会话把任务派到**另一个工作区**：先判占用、拍基线快照、在任务板上建父卡/子卡，再在那儿新建
一个真实 DSH 会话（用 `boss-worker` preset 组合）塞进自包含任务书；之后回读输出、做越界/分支差分、把卡
经任务板**外部结果通道**落终态，最后能 `boss_close` 结束并回收。

M1 交付六件事：①任务板父子卡 + 终态落库 ②boss / boss-worker 两个 agent preset ③工区占用判定与选择
④越界差分 ⑤分支核对 ⑥boss_close。

M2 在此之上再交付四件事：①**反问通道**（worker 只有 `boss_report` / `boss_ask_parent` 两个工具，boss 用
`boss_inbox` 批量收问题、`boss_answer` 把答复送回原子会话）②**跨产品并行**（同一 taskKey 一次派多个产品，
各自独立状态，`boss_summary` 给整任务收尾视图与判定）③**失败不连坐 + 让位**（失败项单独列出；第三方接管
某张子卡时代码让位，不再驱动也不落它的终态）④**兼容与降级**（旧账本必读、新增字段一律可选、网关/账本失败
都给明确 reason，不崩不静默）。

M4 修一个真实用户报的设计缺陷：**只靠 worker 回调是不行的**——worker 掉线、回合被打断、会话消失时它不会回调，
而旧实现只在有人读 boss_status 时才派生状态，于是看板与账本对不上、失败原因也丢了。M4 四件事：
①**后台巡检 watchdog**（`pollSeconds`，默认 30s，0 关闭）②**活性判定矩阵**（会话没了 / 回合结束却没交回报，**立即**判 failed，不等 15 分钟）
③**boss_watch 长轮询**（有变化立刻返回，没变化等到超时，boss 不用狂刷）④**看板投影**（子卡 `boss:<状态>` 标签、父卡 `boss:progress=已结束/总数`，
终态落卡必带失败原因，不再留空）。

M3 收尾三件事：①**降级通道**（`fallback: "board"`：网关不可用时改由任务板级联执行子卡，插件不再自己建会话，
返回 `mode: "board-fallback"`；网关在派发时死掉也会自动降级并 warning）②**审计日志**（`audit-YYYYMMDD.jsonl`，一行一事件，
只追加、写不进去不影响主流程）③**整笔任务收尾**（`boss_finish` 按 `readyToClose` 判定给父卡落终态；
`boss_inbox` 新增 `settledOpen` 把"回报完但问题还开着"的那些捞出来）。

## 包与构建

| 项 | 值 |
| --- | --- |
| 包名 | `@linxin666/dsh-boss-agent` |
| 入口 | `lib/index.js`（宿主侧 ESM，裸导入保持 external） |
| 附带产物 | `lib/gateway.js`（网关客户端，零依赖，可脱离 dsh 单独驱动）、`lib/preset-worker.js`（`boss-worker` preset 的工具掩码行，子路径导出 `./preset-worker`） |
| 构建 | `node build.mjs`（esbuild，`packages: 'external'`，与 dsh-task-board 同一套做法） |
| 插件清单 | `package.json` 的 `dsh.engines` + `dsh.bundle.patch`（`cordis.patch.yml`） |
| 依赖 | 只依赖 `@deepseek-ai/dsh-tools`（peer）；esbuild 仅构建期 |

构建脚本先找本包 `node_modules` 里的 esbuild，找不到再找同级 `dsh-task-board/node_modules`，因此不联网也能编。
二次构建产物字节一致（README 末尾给了校验命令）。

## 十个宿主工具（+ worker 的两个）

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `boss_dispatch` | `{ product, goal, boundary?, acceptance?, workspacePath?, branch?, model?, taskKey?, taskTitle? }` | **选工区**（显式路径单独判；否则 `products[product].workspaces` 从前往后取第一个「存在 + 未被占用」，占用判定走 `workspace_guard_check`；全不可用 → `ok:false, code:'workspace-blocked'`，逐个候选给理由，绝不硬塞）→ **拍基线**（`git branch` + `status --porcelain` 摘要进账本、全量路径进审计文件）→ **镜像任务板**（见下节：父卡 = 这次 boss 任务，子卡用任务板自己的 `parentId` 挂在它下面）→ `session/create { workspaceId, agentPreset:'boss-worker' }`（未登记工区降级 `cwd` + warning；preset 不可用降级默认 + warning）→ `session/rename` → 写账本 → `session/prompt` |
| `boss_status` | `{ subtaskId? } ` | 读账本 + 子会话历史，返回状态、最近输出尾部（约 2000 字符）、**边界违例与分支不符**的实时告警；顺带刷新状态（`turn/end` → `done`，超 `stallMinutes` → `stalled`） |
| `boss_collect` | `{ subtaskId }` | 取子会话最后一条回复解析 fenced JSON 块；同时取一次 git 做**增量差分**（只判新增/变更，不把「本来就脏」当失败）与分支核对；最后把子卡经 `record-external-outcome` 落终态（只落一次）。解析不到 → `{ state:'failed', reason:'no structured report' }` 并把卡落 failed |
| `boss_close` | `{ subtaskId, archive? }` | `session/cancel` 中断当前回合（`accepted:true` 才算中断成功）；`archive:true` 再走 `workspace/archiveSession { stopActivity:true }`；把卡落终态；账本标 `closed` 不再轮询。返回值 `did.turnCancelled / did.sessionArchived / did.cardSettled` 只报实际做到的事 |
| `boss_answer` | `{ subtaskId, answer, questionId? }` | 回答问题：答复以**一条 user message** 投进该子会话（`session/prompt`），问题标 `answered`、子任务回 `running`，worker 从停下的地方继续。无问题可答 → `no-open-question`；已让位的子任务拒绝作答 |
| `boss_inbox` | `{ taskKey? }` | 汇总所有在等答复的问题（按任务分组，带 questionId / 子任务 / 产品 / 工区 / 等待时长 / 上下文 / options），boss 拿它一次问用户 |
| `boss_summary` | `{ taskKey }` | 整任务收尾视图：父卡、每子任务的状态/回报摘要/越界/分支核对/待答问题/最后活动时间、`counts`，以及 `readyToClose` 判定 |
| `boss_health` | `{}` | **只读**：巡检活没活。给出 pollSeconds / watchdogStarted / cycles / lastPollAt / lastPollAgoMs / lastError / appliedAt / applyCount / stoppedReason / disposeCount / nonTerminalSubtasks / pid，以及 restartSuspected 与 restartReasons（watchdog-not-started / poll-overdue / watchdog-stopped）。本进程没有定时器时它顺手启动一个 |
| `boss_watch` | `{ taskKey?, subtaskId?, timeoutMs? }` | **长轮询**：第一次调用建立基线并立即返回（`baseline:true`），之后有变化立刻返回变化列表（`added/removed/state/question/report/card`），没变化就等到 `timeoutMs`（默认 60s，上限 300s）返回 `timedOut:true`。每次等待里跑的是与巡检**同一套**判定，所以 worker 不回调也能被发现 |
| `boss_finish` | `{ taskKey, summary? }` | 按 `readyToClose` 收尾整笔任务：false 时**拒绝** \(`not-ready` + 阻塞项列表\)；true 时把父卡经 `record-external-outcome` 落终态——**没有 failed/blocked 才 succeeded**，否则 failed 并把失败摘要写进 summary。子卡终态由 `boss_collect`/`boss_report` 落，不在这里 |

### 任务板上的父子结构

一次 boss 任务 = **一张父卡 + N 张子卡**，而且是真的父子关系，不是两张平级根卡加个标签：

| 卡 | 怎么建 | 关键字段 |
| --- | --- | --- |
| 父卡 | 该 `taskKey` 第一次派发时建；之后同 `taskKey` 的派发**复用**（先用 `task_board_get` 确认它还在，被归档/删掉则重建并告警） | `title` = `taskTitle`（缺省 `[boss] <product>: <goal 前 40 字>（整体任务）`，**故意与子卡标题不同**）；`prompt` = 这次任务的整体说明（任务标识、上下文、结构、"别手动 run 子卡"）；tag `boss` |
| 子卡 | 每次派发一张 | `parentId` = 父卡 id（**这是看板父子结构的来源**，父卡 `subtasks` 里能直接看到它）；`prompt` = 7 段任务书全文；钉 `workspaceId`；tag `boss` + `boss-parent:<父卡前 8 位>`；落 `todo` 列 |

- 部署的 `maxSubtaskDepth` 默认 1，父卡（depth 0）→ 子卡（depth 1）正好一层，任务板允许；冒烟里断言了 `子卡 depth=1 且 parentId=父卡`、`父卡 subtasks 长度=2`。
- 建卡只用 `task_board_create`，**绝不** `task_board_run`：那会给同一工作区再开一个会话，与 boss 驱动的那个形成双写。同理，**不要在 GUI 上手动 run 父卡**（父子关系建立后，任务板会把父卡当成一次级联执行的根）。
- 父卡不自动收尾：它停在 `todo` 作为锚点，`boss_close` 与 `boss_collect` 只落子卡终态。
- 账本 `tasks` 记录 `{ taskKey, title, goal, parentCardId, subtaskIds[] }`，所以"哪几张卡属于同一次任务"在账本里可查。

## 收尾判定规则（原文，照它验）

```
readyToClose 为 true 当且仅当该任务下没有任何子任务处于 running / queued / waiting_answer / stalled 之一。
· done、failed、blocked、yielded 都算「已结束」，不阻止收尾：failed/blocked 是要汇报的结论（必须连同原因列出），
  yielded 表示已被第三方接管、不再由 boss 驱动。
· waiting_answer 阻止收尾：还有问题没答完，先 boss_answer。
· stalled 阻止收尾：通常是等待超时或长时间无活动，先 boss_answer 或 boss_close 处理。
· running / queued 阻止收尾：还在动。
一句话判词：可以收尾 = 全部子任务都已结束（含失败与让位）；还不能收尾 = 还有 N 项在进行 / 待答 / 停滞。
```

同一句话以 `verdictRule` 字段出现在每次 `boss_summary` 的返回里，不是只写在文档里。

## 反问通道

```
worker                                   插件账本                     boss
boss_ask_parent(question, options?, context?)
  → 子任务 waiting_answer、问题入库（不阻塞本回合）
                                        → boss_inbox：按任务分组列出
                                          → （boss 一次问用户）
                                          ← boss_answer(subtaskId, answer)
  ← 一条 user message 投进该会话
  → 子任务回 running，worker 从停机点继续
waitingMinutes（默认 30）内没人答
  → 子任务 stalled，问题保留（迟到的答复仍然有用）
```

- **worker 的工具面恰好两个**：`boss_report` / `boss_ask_parent`。靠两半做到：七个宿主工具（dispatch/status/
  collect/close/answer/inbox/summary）由 `lib/preset-worker.js` 在 `agent/created` 时对该 agent 作用域
  `tools.restrict({ deny })` 掩掉；worker 自己的两个工具由 preset 的 `lib/worker-tools.js` 行**在该 preset 作用域里注册**
  （所以 boss 会话看不到 `boss_report`，别的会话也报不进别人的子任务）。
- **归属由会话推导**，不由入参指定：worker 工具用调用方 sessionId 反查账本里的子任务。
- **`boss_report` 是首选回报通道**（写账本 + 置 done + 落卡终态，且只落一次）；最后一条回复里的 fenced JSON 块仍是
  兼容回退，`boss_collect` 会标明 `reportSource: boss_report | reply-json-block`。
- **答不掉就退化**：`boss_ask_parent` 写账本失败时，会把问题原文作为一条 user message 投回自己的会话并返回
  `ledger-write-failed`，绝不静默丢弃。

## 让位（第三方接管）

任务板是「谁在驱动这张卡」的权威。插件在每次状态刷新 / collect / close / summary 前读一次子卡，只要出现**不是本插件
自己记的执行**（自己的判据很窄：`external === true` 且 `initiatedBy === 'boss-agent'`），就判定第三方接管：

- 子任务置 `yielded` 并记 `yielded { at, by, executionId, reason }`；
- 状态刷新不再驱动它、`boss_collect` 返回 `{ state: 'yielded' }` 且**不落它的终态**、`boss_close` 只停本插件自己的
  会话（`cardSettled: false` 并说明原因）、`boss_answer` 拒绝为它作答；
- `boss_summary` 在 `yielded[]` 里标注 `by`，并按判定规则把它当作「已结束」。

## 两条执行通道（fallback）

| 通道 | 何时用 | 谁执行 | 返回 | status/collect 读什么 |
| --- | --- | --- | --- | --- |
| `session`（默认） | `fallback: "none"` 且网关可用 | 插件自己建子会话并驱动 | `mode: "session"` + 真 `sessionId` | 子会话历史 |
| `board-fallback` | 配置 `fallback: "board"`，**或**网关服务缺失 / `invoke` 抛 `service-unavailable` 一类不可用错误 | 任务板的级联（`task_board_run`） | `mode: "board-fallback"` + `sessionId: ""` | 子卡与卡的执行记录，**不假装有会话** |

- 自动降级只认「网关不可用」：`service-unavailable` / `method-unavailable` / `not available` / 连接中断这类。
  `session/conflict`、工区无法附加这类**业务拒绝**不降级——它们各有自己的返回，混进来会把真 bug 藏掉。
- 降级一定带 `warning`（gateway-unavailable ... falling back to the task board），并写一条 `fallback` 审计。
- 降级通道要求任务板在场：`boardMirror: false` 直接拒绝（`fallback-needs-board`），不假装成功。
- 板载模式下 `boss_close` 只表示「本插件不再追踪」：`did` 三项全 false，并说明会话与卡都归任务板。

## 审计日志

`~/.dsh/boss-agent/audit-YYYYMMDD.jsonl`，一行一个事件（只追加，每行一个 JSON）。样例：

    {"ts":"2026-12-03T09:58:18.286Z","event":"collect","subtaskId":"sub-abc","taskKey":"bt-x",
     "product":"m3-degraded","workspacePath":"/abs/ws","cardId":"card-1","actor":"boss-agent",
     "mode":"board-fallback","detail":{"cardStatus":"failed"}}

事件类型：`dispatch` / `ask` / `report` / `answer` / `collect` / `close` / `takeover` / `fallback` / `finish`，
M4 增加三个：`poll`（每轮一条汇总：扫描数/变化数）、`state-change`（每个变化一条：from→to + basis + reason）、
`watch`（谁等到了什么）。`actor` 会写 `watchdog`（定时器）或 `boss_watch`（长轮询里跑的判定），所以
「这条状态是谁改的」永远可查。
`actor` 区分 `boss-agent` 与 `boss-worker`，`mode` 区分会话通道与板载通道。写不进去只在 `console.warn` 留一行、
并把 `audit-write-failed` 当 warning 交回调用方：丢一行审计可以，丢一次派发不行。

## 巡检与活性判定（M4）

旧实现是「读时派生」：只有有人调 boss_status/boss_summary 才更新状态。worker 掉线、回合被打断、会话消失时它不会
回调，于是账本与看板一起停在旧状态。现在有两件事同时成立：

1. **后台定时巡检**（`pollSeconds`，默认 30；`0` 关闭定时器）。每轮对所有非终态子任务跑一遍判定，
   判定结果写账本 + 投影到卡 + 写审计，**不需要任何人调用工具**。
2. **每个工具调用也跑同一遍**（boss_status / boss_collect / boss_summary / boss_inbox / boss_finish / boss_watch），
   所以定时器关掉时不会出现「必须等定时器」的真空期——两边共用 `runPoll()`，不存在两套逻辑。

### 判定矩阵（顺序固定，`src/liveness.ts` `judgeLiveness`）

| # | 条件 | 结论 | basis |
| --- | --- | --- | --- |
| 1 | `mode=board-fallback` / 已 `yielded` / 已 `closed` / `done`·`failed`·`blocked` | 一律不改写 | `board-fallback` / `yielded` / `closed` / `terminal` |
| 2 | `waiting_answer` 但没有 open 问题 | 回 `running`（修脏状态） | `waiting-stale-state` |
| 3 | `waiting_answer` 且最老问题超 `waitingMinutes` | `stalled`（问题保留） | `waiting-expired` |
| 4 | 探针失败（网关不可用等） | **不判定**，保持原状态 | `probe-unknown` |
| 5 | 会话已不存在（`session/not-found`） | `failed`，**立即** | `session-lost` |
| 6 | 最后一个回合已结束：有 open 问题 | `waiting_answer` | `questions-open` |
| 7 | 最后一个回合已结束：没有结构化回报 | `failed`，**立即** | `ended-without-report` |
| 8 | 无新事件超过 `stallMinutes` | `stalled` | `silent` |
| 9 | 其余 | 不变 | `unchanged` |

第 7 条正是用户报的核心场景：**回合结束却没交回报就是确定失败**，不该再等 15 分钟。判「有没有交回报」看两处：
账本里的 `result`，或最后一轮回复里能 `JSON.parse` 的代码块——有任一处就不算丢。

### 看板投影（解决「状态对不上」）

- 子卡标签：`boss:running` / `boss:waiting_answer` / `boss:stalled` / `boss:failed` / `boss:done` / `boss:yielded`
  （只改 `boss:` 开头的托管标签，人与其它插件加的标签、卡片所在的**列**都不动）。
- 父卡标签：`boss:progress=<已结束>/<总数>`，收尾后追加 `boss:finished`。
- 终态落卡时 `record-external-outcome` 必带失败原因（`ended-without-report` / `session-lost` / …），
  任务板把它存在执行记录的 `error` 字段里——**不再留空**，这就是「看不到为什么失败」的修法。
- 投影失败（看板不可用）只记 warning，不影响判定与调度；每次巡检都会重新对齐，标签被人工改掉也会自愈。

两个 preset

插件激活时用 `ctx.get('agentPresets').register(...)` 自己声明（不需要 profile 加 preset 行）：

| preset | 工具面 | 说明 |
| --- | --- | --- |
| `boss` | 常规 agent 行（照抄本机 `standard` preset）+ `boss_*`，**tool-fs 关掉 write/edit** | 「只调度不下场」靠不挂载写文件工具实现，不靠提示词 |
| `boss-worker` | 常规 agent 行（含读写/命令）+ **恰好 `boss_report` / `boss_ask_parent`** | 两半配合：掩码行 `lib/preset-worker.js` 在 `agent/created` 时对该 agent 作用域 `tools.restrict({ deny: 七个宿主工具 })`；工具行 `lib/worker-tools.js` 在这个 preset 作用域里注册那两个。直接提问工具禁用——worker 只能走 `boss_ask_parent` |

两个 composition 都不挂 `planning`（plan-mode 行要求一整段 policy 正文，两个角色都不需要先规划后动手）与
`delegation`（boss 用 `boss_dispatch` 派活，worker 不许再派 subagent）。

硬约束（已在实现里处理，改的时候别踩）：`register()` 同 id 重复会抛 `Duplicate agent preset`，因此把返回的
disposer 交给 `ctx.effect`，HMR 重挂时先释放；preset 内若有 provider 服务行必须包在带 `isolate` 的 group 里
（本插件没有这种行）。

## 巡检到底在不在跑：boss_health 与状态文件（M4.1）

问题是「查不出来」：定时器在没有活可干时本来就安静，而循环抛异常只走到 console.warn——两边都看不见。现在有三处可查：

1. **每轮一条 poll 审计**（actor: watchdog，带 scanned / skipped / changed / cycles / pollSeconds），不再只在「有事发生」时才写。
2. **状态文件** `~/.dsh/boss-agent/watchdog-state.json`：pid、appliedAt、applyCount（本进程内被 apply 几次）、cycles、
   lastPollAt、lastError、pollSeconds、stoppedReason、disposeCount。换了进程也能回答「上一次巡检是什么时候」。
3. **boss_health({})**（只读工具）把上面这些连同判定一起给出来。

```json
{ "ok": true, "pid": 44070, "pollSeconds": 30, "watchdogStarted": true, "cycles": 12,
  "lastPollAt": 1796301234000, "lastPollAgoMs": 4210, "appliedAt": 1796301000000, "applyCount": 1,
  "nonTerminalSubtasks": 3, "restartSuspected": false, "restartReasons": [],
  "stateSource": "memory", "stateFile": "/Users/…/.dsh/boss-agent/watchdog-state.json" }
```

### restartSuspected 的判据（三条，任一成立即 true，restartReasons 写明是哪条）

| 规则 | 含义 |
| --- | --- |
| watchdog-not-started | pollSeconds > 0 但本进程没有定时器——工具面是新的、定时器没起来 |
| poll-overdue | 还有非终态子任务，且上次巡检早于 3 × pollSeconds |
| watchdog-stopped | 定时器被显式停掉（热重载 dispose 就会这样）而配置仍要求巡检 |

pollSeconds: 0 时三条都不会成立：关掉的巡检是健康的，不是故障。

### 循环抛异常时

- 写 watchdog-error 审计事件（error 原文 + stack 前 8 行），同时把摘要放进状态文件的 lastError；
- console.warn 留着，但它不再是唯一出口；
- 下一轮成功后 lastError 自动清空，boss_health 能看出「出过错、已恢复」。

### 自愈与生效方式（重要）

- startWatchdog 是**幂等**的：同一个 store 上重复启动会先停旧的再起新的（applyCount +1），不会出现两个定时器双写。
- **touch 热加载只重新注册工具，不会把后台定时器跑起来。** 任何需要巡检的工具调用（boss_status / boss_collect /
  boss_summary / boss_inbox / boss_finish / boss_watch / boss_health）都会顺手 ensureWatchdog，所以「第一次调用就把
  定时器拉起来」；但**升级到带定时器的版本后，正确做法仍然是重启 dsh web**，热加载只是不让你卡死。

## 配置

```yaml
- id: boss-agent
  name: '@linxin666/dsh-boss-agent'
  config:
    products:
      myproduct:
        workspaces: ['/abs/workspace/a', '/abs/workspace/b']   # 从前往后取第一个可用
        model: { provider: deepseek, model: deepseek-chat }
    bossModel: { provider: deepseek, model: deepseek-chat }
    stallMinutes: 15
    waitingMinutes: 30     # worker 的问题多久没人答就转 stalled（默认 30，可给小数）
    fallback: "none"       # "none" = 自己建会话；"board" = 交给任务板级联执行（默认 none）
    pollSeconds: 30        # 后台巡检间隔（秒），0 = 不起定时器（默认 30）
    boardMirror: true      # 任务板父子卡 + record-external-outcome（默认开）
    boundaryCheck: true    # 越界差分（默认开）
    guardEnabled: true     # 工区占用判定（默认开）
    presets: true          # 注册 boss / boss-worker（默认开）
```

四个开关都默认开，只有显式 `false`（或 YAML 的 `'false'` / `0`）才关；关掉后的行为分别是：不建卡、
不算差分、只按存在性判工区、不注册 preset。

路由优先级：工具入参 `model` -> `products[product].model` -> `bossModel` -> 会话默认。

### 配置项与代码位置对照表

| 配置项 | 默认 | 读取位置 | 用在哪 |
| --- | --- | --- | --- |
| `products.<name>.workspaces` | 无 | `src/config.ts` `readProduct` | `boss_dispatch` 候选工区（`src/tools.ts` 选工区段） |
| `products.<name>.model` | 无 | `src/config.ts` `readProduct` | 子会话路由 `resolveRoute` |
| `bossModel` | 无 | `src/config.ts` `readBossModel` | 路由兜底 `resolveRoute` |
| `stallMinutes` | 15 | `src/config.ts` `readStallMinutes` | `boss_status` 判 stalled（`deriveState`） |
| `waitingMinutes` | 30 | `src/config.ts` `readWaitingMinutes` | `questions.ts` `expireWaiting`（status/inbox/summary/finish 都触发） |
| `boardMirror` | true | `src/config.ts` `readSwitch(boardMirror)` | 建卡与落终态；false 时 `fallback: board` 直接拒绝 |
| `boundaryCheck` | true | `src/config.ts` `readSwitch(boundaryCheck)` | `verifySubtask` 的越界差分 |
| `guardEnabled` | true | `src/config.ts` `readSwitch(guardEnabled)` | `judgeWorkspace` 占用判定（关掉只判存在性并 warning） |
| `presets` | true | `src/config.ts` `readSwitch(presets)` | `src/index.ts` 注册两个 preset；`boss_dispatch` 是否钉 `agentPreset` |
| `fallback` | `"none"` | `src/config.ts` `readFallback` | `src/tools.ts` 通道选择（`finishOnBoard`） |
| `pollSeconds` | 30 | `src/config.ts` `readPollSeconds` | `src/watchdog.ts` `startWatchdog`（0 = 不起定时器） |

四个开关（`boardMirror` / `boundaryCheck` / `guardEnabled` / `presets`）默认开、只有显式 `false` 才关；
`fallback` / `waitingMinutes` / `stallMinutes` 是取值项。

## 账本与审计文件

`~/.dsh/boss-agent/` 下四个东西：

| 文件 | 内容 |
| --- | --- |
| `ledger.json` | `version: 1` 不变，只**新增可选字段**：M1 的 `parentCardId` / `cardId` / `boundary` / `agentPreset` / `settled` / `closed` / `warnings`（`baseline` 增加 `digest` / `sample` / `capturedAt`），M2 的 `taskKey` / `questions[]` / `yielded` |
| `baseline/<subtaskId>.json` | 派发前的**全量** `git status --porcelain` 路径清单（账本里只放数量+哈希+前十条，避免几百上千行灌进账本） |
| `presets.json` | 两个 preset 的注册结果与 roster 诊断 |
| `worker-tool-mask.json` | 每个 worker 会话被掩掉的工具名（最近 50 条） |
| `audit-YYYYMMDD.jsonl` | 审计日志，一行一事件（dispatch/ask/report/answer/collect/close/takeover/fallback/finish） |

写入一律「同目录临时文件 + rename」，读改写经一条进程内串行队列。

## 任务书（固定 7 段）

你是谁 / 任务原文 / 边界 / 已定结论（工作区+分支名，不要再问不要自己挑空间）/ 验收标准 /
回报格式（必须一个 fenced JSON 块：summary, changedFiles[], commands[{cmd,exit,tail}], evidence[],
artifacts[], branch, open[]）/ 红线（不直接问用户、不 git reset/clean/stash、不跨工作区、不再派 subagent）。

## 验证（M1 冒烟，已跑通）

```
./test/run-m1-smoke.sh          # 内部：DSH_HOME=/tmp/dsh-m1-home dsh --profile web --patch test/boss-m1-smoke.yml --port 0 --no-open
```

冒烟跑在**独立 dsh 进程 + 独立 DSH home** 里。这不是洁癖：任务板宿主端会对自己的 ledger 取**排他文件锁**，
第二个进程共用 `~/.dsh` 时任务板根本挂不起来（`task-board ledger is already owned by process ...`），
而把测试卡写进主看板正是任务要避免的。独立 home 里只读软链 `profiles/cache/skills`，凭据是**拷贝**（软链会
被写穿），跑完整目录删除；live 的 `dsh web`（3080）从不重启。

探针 `test/m1-smoke.mjs` 覆盖：注册三个 /tmp 沙箱为工作区（`/tmp` 在本机是 `/private/tmp` 的软链，必须用
realpath 注册与查询）→ sleeper 占住 A → 判占用 → 显式派 A 被 `workspace-blocked` → 候选表在 A 被占时**跳过**
它落到 C → 派到未登记目录拿降级 warning → 沙箱里改一个 boundary 内文件 + 一个 boundary 外文件并切分支 →
collect 只报外那个 + 分支不符 → 读卡（父卡 todo、子卡 done、一条 external execution）→ 读 worker 掩码并问子会话
自己的工具面 → `boss_close` 中断 sleeper → 归档全部测试卡 → 再读一条 M0 时代的账本记录证明向后兼容。

> 路径挂载（`name: <绝对路径>/lib/index.js`）时，Node 找不到 `@deepseek-ai/dsh-tools`——
> dsh 的裸导入路由只覆盖「已安装进 profile 的包」。为了能在不装进 profile 的前提下冒烟，
> 本仓库 `node_modules/@deepseek-ai/*` 放了指向 dsh 自带 SDK 的本地软链（已被 .gitignore 排除）。
> 正式接入走 `link:` 安装进 profile，届时与 dsh-task-board 一样由 profile 解析 SDK。

### M2 冒烟

```
./test/run-m2-smoke.sh          # 独立进程 + .smoke/m2/ 私有 home 与沙箱，waitingMinutes=0.2（12 秒）
```

覆盖并按顺序断言：**①worker 工具面恰好两个**（掩码文件里七个宿主工具全被拒 + preset 只注册两个，并附 worker 自述的工具名作旁证）
**②提问→waiting_answer→boss_inbox→boss_answer→running→worker 真的收到答复**（贴子会话后续输出）
**③两个产品并发派发**（393ms 内都建成，各自独立 done，同一个父卡、父卡 subtasks=2）
**④一失败一成功**（counts done:1/failed:1、失败项带原因、判定可以收尾）
**⑤第三方接管**（用任务板 `record-external-outcome initiatedBy=human-operator` 制造外来执行 → 子任务 yielded、
collect 返回 yielded 不再落终态、summary 标注 by）
**⑥等待超时**（第二个问题不答 → 超过等待窗口转 stalled、问题保留、inbox 仍列出它）
结束前把本插件自己的会话 `boss_close`、所有测试卡 archive。

### M3 冒烟

    ./test/run-m3-smoke.sh     # 两个独立进程：phase session（fallback none）+ phase board（fallback board）

- **phase session**：一次会话通道派发（`mode: "session"` + 真 sessionId）→ 把 `ctx.typertGateway.invoke/stream`
  改成抛 `gateway/service-unavailable` 再派一次 → 自动降级（`mode: "board-fallback"`、`sessionId: ""`、warning 含
  `gateway-unavailable`）→ 板载卡用 `boss_collect` 读（mode 仍是 board-fallback、没有 report）→ 一个还在跑的子任务
  让 `boss_finish` 拒绝（`not-ready` + 阻塞列表）→ 等它回报完 → `boss_finish` 落父卡（todo -> done）→ 审计文件逐行
  `JSON.parse` 通过且事件覆盖 dispatch/ask/report/close/collect/fallback/finish。
- **phase board**：`fallback: "board"` 下派发 → `mode: "board-fallback"`、`sessionId: ""`；卡上有**任务板自己开的会话**的
  执行记录（`execution.sessionId` 非空）；`boss_status`/`boss_collect` 读卡并说明「没有会话、没有结构化回报」；
  卡到终态后 `boss_finish` 落父卡。

### M4 冒烟（两个进程）与只读复核

    ./test/run-m4-smoke.sh     # phase watchdog（pollSeconds 3）+ phase off（pollSeconds 0）
    ./test/run-m4-audit.sh     # 对真实任务做只读判定：拷账本+会话到私有 home，不写任何东西

- **phase watchdog**：三个断言都**从账本文件与审计文件读**，不调 boss_status（否则工具调用会掩盖「没有定时器」）：
  ①静默的子任务靠「3 秒没事件」转 `stalled`（basis `silent`，actor `watchdog`）②回合结束却没交回报的子任务
  立刻转 `failed`（basis `ended-without-report`）③把某子任务的 sessionId 改成不存在的 → 立刻 `failed`（basis `session-lost`）。
  另外断言 `boss_watch` 的三种形态（基线 / 超时 / 被别的工具改动唤醒）、子卡 `boss:running` → `boss:failed`、
  父卡 `boss:progress=<已结束>/<总数>`、执行记录里的失败原因非空。
- **phase off**：`pollSeconds: 0` 时审计里**没有任何 actor=watchdog 的 poll/state-change 行**（`boss_watch` 仍跑判定，
  这是设计：关掉定时器不等于关掉判定）。
- 两个 phase 都用 `DSH_BOSS_AGENT_HOME` 把插件自己的账本/审计钉在本次私有 home 里（测试用的窄口子，生产不设），
  所以冒烟永远不写生产账本。

## Skill（给人用的用法说明）

仓库里的 `skill/SKILL.md` 就是那份 skill 的源文件（front-matter：`name` + `description`，与本机其它 skill 同格式）。
安装：把它放到 `~/.dsh/skills/boss-agent/SKILL.md`（本机 `~/.dsh/skills` 下每个技能一个同名目录）。

> 说明：本次交付时 `~/.dsh/skills/**` 在会话层面被规则 deny（写不进去），所以文件随仓库交付，由使用方复制安装。

## 与 M0 的兼容性

- **工具名/参数没变**：M0 的三个工具参数一字未改，只**新增** `boss_close` 与返回里的可选字段
  （`parentCardId` / `cardId` / `baseline` / `agentPreset`）。
- **账本 `version: 1` 不变**：M1 只加可选字段，M0 写的旧记录照常读（冒烟里有专门一步读旧记录）；
  旧记录的 `baseline` 没有 `digest`/`sample`，因此对它做越界差分时只会得到
  `boundary-unchecked: the dispatch recorded no baseline path list` 这种显式告警，不会当成「无改动」。
- **M3 只加不改**：一个新工具（`boss_finish`）、一个配置项（`fallback`）、账本两个可选字段（`mode` / `tasks[].finished`）、
  一个审计文件都（`audit-YYYYMMDD.jsonl`）与 `boss_inbox` 的 `settledOpen` 字段。会话通道派发现在显式返回 `mode: "session"`，
  旧调用方不看这个字段也不受影响；M0/M1/M2 的记录没有 `mode`，一律按会话通道对待。
- **M4 加巡检**：新工具 `boss_watch`、新配置 `pollSeconds`、失败时在账本里多写 `result.reason`、卡上加 `boss:` 托管标签
  （只动这一族标签，人与其它插件的标签、卡片所在列都不动）。M0~M3 的记录没有这些字段，一律按旧方式判；
  关掉定时器（`pollSeconds: 0`）就只剩「工具调用时判定」，即 M3 形态。
- **默认行为变了两处**（都可配关掉）：派发会建任务板父子卡（`boardMirror`），子会话会用 `boss-worker`
  preset（`presets`）。关掉即回到 M0 形态。
- **M2 只加不改**：三个新工具（`boss_answer` / `boss_inbox` / `boss_summary`），两个 worker 工具，账本三个可选字段，
  一个 `waitingMinutes` 配置项。旧账本里没有 `taskKey`/`questions`/`yielded` 的记录照常读写，`boss_status` /
  `boss_collect` / `boss_close` 对它们完全可用（冒烟里有专门一步读 M0 记录）。**已知差异**：M0/M1 时期的子任务记录
  里没有 `taskKey`，因此不会被 `boss_summary` 归入任何任务——它只汇总 M2 起派发的子任务，且在这种情况下返回
  `task-not-found` 而不是猜一个分组。

## 已知缺口（M4 之后）

1. **巡检是进程内的**：定时器活在持有账本的那个进程里。多个进程同时巡检会各自判定（写入按 CAS 兜底，不会互相覆盖状态，但会各写一条审计）；进程重启后第一轮巡检会把期间的变化一次性补齐。
2. **「已归档但还能读到」不单独判**：归档会话若仍可读，靠「回合结束 / 静默」两条兜底；只有读不到才判 `session-lost`。
3. **投影每轮读一次卡**：子任务多时是每轮 N 次 `task_board_get`；暂时不做批量接口。
4. **看板卡片 UI 不做**（明确不做，理由见下）。
5. **宿主工具仍是全局注册**：任意会话都看得到 `boss_dispatch`；worker 靠掩码行挡住（冒烟断言 worker 面恰好两个）。
6. **父卡不会自动收尾**：要显式 `boss_finish`；GUI 手动 run 父卡仍会触发级联，插件只会把被接管的子任务标 `yielded`。
7. **并发上限 / 依赖编排**：`dependsOn`、同产品并发上限、把 inbox 接成一次 ask_user_question 都没做。
8. **让位只到「检测 + 停手」**：不抢占、不回滚、不合并被接管卡上的结果。
9. **越界差分只到「新增路径」粒度**：已脏文件被再次改动看不出来。
10. **不自动回滚**：失败项只报告。
11. **账本锁是进程内串行队列**，不是跨进程文件锁。
12. **板载通道拿不到结构化回报**：`boss_collect` 在 board-fallback 下只给卡状态与执行记录。

### 为什么这轮不做看板卡片 UI

本插件是**宿主侧**插件：只注册工具、写账本与审计，不渲染任何前端。要在看板上画 boss 任务的卡片（父子树高亮、问题徽标、让位标记），需要改 `dsh-task-board` 的 **client 包**（React 半 + 它自己的 extension seat），那是另一条产品线，也会把这轮改动扩散到另一个仓库。当前信息已在工具返回里齐了（`boss_summary` / `boss_inbox`），加上 M4 的卡标签与 `boss:progress`，看板上已经能读出「谁在跑、谁卡住、谁失败、为什么失败」。
## 构建与产物校验

```bash
node build.mjs && shasum -a 256 lib/*.js > /tmp/a
node build.mjs && shasum -a 256 lib/*.js > /tmp/b
diff /tmp/a /tmp/b && echo BYTE_IDENTICAL
git status --porcelain      # 空：src 与 lib 同批提交
```
