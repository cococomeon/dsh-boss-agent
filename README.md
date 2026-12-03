# dsh-boss-agent — M2（跨产品并行 + 反问通道）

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

## 七个工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `boss_dispatch` | `{ product, goal, boundary?, acceptance?, workspacePath?, branch?, model?, taskKey?, taskTitle? }` | **选工区**（显式路径单独判；否则 `products[product].workspaces` 从前往后取第一个「存在 + 未被占用」，占用判定走 `workspace_guard_check`；全不可用 → `ok:false, code:'workspace-blocked'`，逐个候选给理由，绝不硬塞）→ **拍基线**（`git branch` + `status --porcelain` 摘要进账本、全量路径进审计文件）→ **镜像任务板**（见下节：父卡 = 这次 boss 任务，子卡用任务板自己的 `parentId` 挂在它下面）→ `session/create { workspaceId, agentPreset:'boss-worker' }`（未登记工区降级 `cwd` + warning；preset 不可用降级默认 + warning）→ `session/rename` → 写账本 → `session/prompt` |
| `boss_status` | `{ subtaskId? } ` | 读账本 + 子会话历史，返回状态、最近输出尾部（约 2000 字符）、**边界违例与分支不符**的实时告警；顺带刷新状态（`turn/end` → `done`，超 `stallMinutes` → `stalled`） |
| `boss_collect` | `{ subtaskId }` | 取子会话最后一条回复解析 fenced JSON 块；同时取一次 git 做**增量差分**（只判新增/变更，不把「本来就脏」当失败）与分支核对；最后把子卡经 `record-external-outcome` 落终态（只落一次）。解析不到 → `{ state:'failed', reason:'no structured report' }` 并把卡落 failed |
| `boss_close` | `{ subtaskId, archive? }` | `session/cancel` 中断当前回合（`accepted:true` 才算中断成功）；`archive:true` 再走 `workspace/archiveSession { stopActivity:true }`；把卡落终态；账本标 `closed` 不再轮询。返回值 `did.turnCancelled / did.sessionArchived / did.cardSettled` 只报实际做到的事 |
| `boss_answer` | `{ subtaskId, answer, questionId? }` | 回答问题：答复以**一条 user message** 投进该子会话（`session/prompt`），问题标 `answered`、子任务回 `running`，worker 从停下的地方继续。无问题可答 → `no-open-question`；已让位的子任务拒绝作答 |
| `boss_inbox` | `{ taskKey? }` | 汇总所有在等答复的问题（按任务分组，带 questionId / 子任务 / 产品 / 工区 / 等待时长 / 上下文 / options），boss 拿它一次问用户 |
| `boss_summary` | `{ taskKey }` | 整任务收尾视图：父卡、每子任务的状态/回报摘要/越界/分支核对/待答问题/最后活动时间、`counts`，以及 `readyToClose` 判定 |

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

## 两个 agent preset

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
    boardMirror: true      # 任务板父子卡 + record-external-outcome（默认开）
    boundaryCheck: true    # 越界差分（默认开）
    guardEnabled: true     # 工区占用判定（默认开）
    presets: true          # 注册 boss / boss-worker（默认开）
```

四个开关都默认开，只有显式 `false`（或 YAML 的 `'false'` / `0`）才关；关掉后的行为分别是：不建卡、
不算差分、只按存在性判工区、不注册 preset。

路由优先级：工具入参 `model` → `products[product].model` → `bossModel` → 会话默认。

## 账本与审计文件

`~/.dsh/boss-agent/` 下四个东西：

| 文件 | 内容 |
| --- | --- |
| `ledger.json` | `version: 1` 不变，只**新增可选字段**：M1 的 `parentCardId` / `cardId` / `boundary` / `agentPreset` / `settled` / `closed` / `warnings`（`baseline` 增加 `digest` / `sample` / `capturedAt`），M2 的 `taskKey` / `questions[]` / `yielded` |
| `baseline/<subtaskId>.json` | 派发前的**全量** `git status --porcelain` 路径清单（账本里只放数量+哈希+前十条，避免几百上千行灌进账本） |
| `presets.json` | 两个 preset 的注册结果与 roster 诊断 |
| `worker-tool-mask.json` | 每个 worker 会话被掩掉的工具名（最近 50 条） |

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

## 与 M0 的兼容性

- **工具名/参数没变**：M0 的三个工具参数一字未改，只**新增** `boss_close` 与返回里的可选字段
  （`parentCardId` / `cardId` / `baseline` / `agentPreset`）。
- **账本 `version: 1` 不变**：M1 只加可选字段，M0 写的旧记录照常读（冒烟里有专门一步读旧记录）；
  旧记录的 `baseline` 没有 `digest`/`sample`，因此对它做越界差分时只会得到
  `boundary-unchecked: the dispatch recorded no baseline path list` 这种显式告警，不会当成「无改动」。
- **默认行为变了两处**（都可配关掉）：派发会建任务板父子卡（`boardMirror`），子会话会用 `boss-worker`
  preset（`presets`）。关掉即回到 M0 形态。
- **M2 只加不改**：三个新工具（`boss_answer` / `boss_inbox` / `boss_summary`），两个 worker 工具，账本三个可选字段，
  一个 `waitingMinutes` 配置项。旧账本里没有 `taskKey`/`questions`/`yielded` 的记录照常读写，`boss_status` /
  `boss_collect` / `boss_close` 对它们完全可用（冒烟里有专门一步读 M0 记录）。**已知差异**：M0/M1 时期的子任务记录
  里没有 `taskKey`，因此不会被 `boss_summary` 归入任何任务——它只汇总 M2 起派发的子任务，且在这种情况下返回
  `task-not-found` 而不是猜一个分组。

## 已知缺口（M3 及以后）

1. **宿主工具仍是全局注册**：任意会话都看得到 `boss_dispatch`；worker 靠掩码行把它们挡住（M2 冒烟断言了 worker 面
   恰好两个）。要彻底按角色隔离，应改成「只在不带掩码的角色里注册」，那会改变 M0 行为，M3 再定。
2. **父卡不会自动收尾**：父卡是锚点，不判「全部子任务已完成」，也不自动沉淀结论，它留在 `todo`。
   父卡是真父卡（子卡用 `parentId` 挂着），所以在 GUI 上手动 run 父卡会触发任务板级联执行整棵子树——插件会在下一次
   读取时把被接管的子任务标 `yielded`，但不会阻止那次级联。
3. **并发上限 / 依赖编排**：`dependsOn`、同产品并发上限、一处汇总提问（把 inbox 直接接成一次 ask_user_question）都没做；
   现在是「boss 自己并发派 + 用 inbox 批量问」。
4. **让位只到「检测 + 停手」**：不抢占、不回滚，也不把被接管卡上的结果合并回来。
5. **验厂只到「新增路径」粒度**：已脏文件被再次改动不会被差分发现（porcelain 的状态码不变就看不出来），
   需要内容级对比得上真正的 `git diff` 快照。
6. **不自动回滚**：失败项只报告，不替用户回退（跨库回滚风险高于收益）。
7. **账单锁是进程内串行队列**，不是跨进程文件锁；多 Host 进程同时派发只会互相覆盖最新一次写（每次写仍原子）。
8. **`boss_status` 是同步读**，一次调用按子任务数串行读会话历史（最多 8 页/会话），且每次都会跑两三个 git 命令。
9. **归档语义**：`boss_close archive:true` 走 `workspace/archiveSession { stopActivity:true }` 把会话从工区面板
   隐藏并请求停掉其工作；它不是"杀死会话"，返回体也照实这么说。
10. **M3 待做**：降级开关（网关不可用时的 A 方案）、审计日志（哪个会话在哪个工区跑了什么，现在只有账本+掩码审计）、
   文档与 skill 同步、看板卡片 UI。

## 构建与产物校验

```bash
node build.mjs && shasum -a 256 lib/*.js > /tmp/a
node build.mjs && shasum -a 256 lib/*.js > /tmp/b
diff /tmp/a /tmp/b && echo BYTE_IDENTICAL
git status --porcelain      # 空：src 与 lib 同批提交
```
