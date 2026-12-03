---
name: boss-agent
description: "当一项任务要落到别的工区（AFA / CMC / SDK / ACF / eureka / IDE 工作空间）去执行、一次要同时派多个产品、或子任务跑着跑着需要人来拍板时使用。触发词：派到别的工区、跨工作区、并发派发、boss_dispatch、boss_summary、子会话反问、收尾整笔任务。"
---

# 跨工作区 Boss Agent 怎么用

> 安装位置：`~/.dsh/skills/boss-agent/SKILL.md`（本文件是随插件仓库交付的源文件）。

## 何时该用它

用它的判据只有一条：**活要在别的工区里干，而且不只一处**。

- 任务要写进 AFA 的某个空间、CMC 的某个空间、SDK 或 ACF 的仓库——而你现在这个会话不在那儿。
- 一次要同时动两个以上产品，各自独立跑、各自出证据。
- 子任务跑到一半需要用户拍板（换工区、改口径、要不要连带改别的库）。

**不该用它：**

- 就在当前工区改几个文件 → 直接改。
- 只是查资料、读代码 → 用 read/grep，不要开子会话。
- 想要一个「子代理帮我并行想方案」→ 那是 subagent，不是 boss agent（boss agent 会在目标工区开**真实会话**并写文件）。

## 核心心智模型

1. **一个 boss 任务 = 一张父卡 + N 张子卡**（任务板上是真父子关系），用同一个 `taskKey` 把多次派发归到同一笔任务。
2. **子任务由 boss 驱动**：`boss_dispatch` 在目标工区建会话、塞任务书；子会话只有 `boss_report` / `boss_ask_parent` 两个 boss 工具，它碰不到 `boss_dispatch`。
3. **工区先判占用再选**：`products.<产品>.workspaces` 从前往后取第一个「存在 + 未被占用」；全被占就返回 `workspace-blocked`，不硬塞。
4. **结论只能来自证据**：`boss_collect` 会同时给越界差分与分支核对；没有结构化回报就是 failed，不看子会话自己说「完成了」。
5. **收尾要显式**：`boss_summary` 给判定，`boss_finish` 才真的把父卡落终态。

## 怎么拆任务

拆到「一个子任务 = 一个工区 + 一条可判定的完成标准」为止：

- **按工区拆**，不要按「步骤」拆——同一工区的多个步骤放一个子任务里，让那个会话自己安排。
- 每个子任务都要给 `boundary`（它能改哪些目录/文件，支持 `afa-parent/afa-svc-*` 这种 glob）。
- 每个子任务都要给 `acceptance`（可执行检查：命令 + 期望输出）。
- **子任务之间不要有隐式依赖**：真串行就等前一个 `boss_collect` 之后再派后一个。

## 并发派多个产品

同一笔任务的所有派发都带同一个 `taskKey`，然后在**一次消息里并发发出**（多个工具调用同一批），不要一个个等：

```text
# 三个产品的派发同时发出：同 taskKey → 同一张父卡，三个子任务互不阻塞
boss_dispatch(product: "AFA", taskKey: "bt-20261203-cm-1", taskTitle: "柜面转账加幂等开关",
              workspacePath: "/Users/lee/workspace/agree/afa4j/space2/afa4j",
              boundary: ["afa-parent/afa-svc-*"], acceptance: ["mvn -q install -DskipTests 通过"])
boss_dispatch(product: "CMC", taskKey: "bt-20261203-cm-1", workspacePath: "/Users/lee/workspace/agree/cmc/space3/cmc", ...)
boss_dispatch(product: "SDK", taskKey: "bt-20261203-cm-1", workspacePath: "/Users/lee/workspace/agree/sdk/aesb_sdk", ...)
```

- 一个产品被占不会拖累别的产品：被拒的那条返回 `workspace-blocked`，其余照跑。
- 派完**不要空转轮询**：隔一段时间 `boss_status` 看一次，或者直接 `boss_summary` 看整笔任务。

## 遇到 waiting_answer 怎么汇总问人

子会话不会直接烦用户，它调 `boss_ask_parent` 把问题存进账本、自己进 `waiting_answer`：

```text
boss_inbox({})                              # 按任务分组列出所有在等答复的问题
# → 把这一批问题用一次 ask_user_question 问用户（一次打断，而不是 N 次）
boss_answer(subtaskId, questionId, answer)  # 答复以一条 user message 投回原子会话，子任务回 running
```

注意 `boss_inbox` 里还有一栏 `settledOpen`：那是**已经回报完的子任务**上遗留的 open 问题。它们不阻塞调度，但说明有人问过没人答——要么补答，要么明确决定不答并记进汇总。

## worker 不回话怎么办（M4）

**不要靠 worker 主动回调**。worker 掉线、会话消失、回合被打断时它不会回调，插件那边已经替你在看着了：

- 后台每 30 秒巡检一次（`pollSeconds`），对所有**非终态**子任务跑同一套判定：
  - 会话没了 → 立刻 `failed`（`session-lost`）
  - 回合结束了却没交结构化回报 → 立刻 `failed`（`ended-without-report`）
  - 问题超时没人答 → `stalled`；长时间没有任何事件 → `stalled`
- 所以**不必**为了「看看它死没死」去轮询 `boss_status`。要看变化就用长轮询：

```text
boss_watch({ taskKey })            # 第一次返回 baseline；之后有变化立刻返回，没变化等到超时（默认 60s，上限 300s）
boss_watch({ subtaskId })          # 只盯一个子任务
```

变化类型：`added` / `removed` / `state` / `question` / `report` / `card`。

- 看板上的子卡带 `boss:<状态>` 标签（`boss:running` / `boss:waiting_answer` / `boss:stalled` / `boss:failed` / `boss:done`），
  父卡带 `boss:progress=已结束/总数`，收尾后多一个 `boss:finished`——**看板与账本不会再对不上**。
- 被判 `failed` 的子任务，`boss_collect` 直接把判定原因（`session-lost` / `ended-without-report`）作为 `reason` 返回；
  卡上的执行记录也带着同一句话，不用再猜为什么失败。
- 被判 `stalled` 是真停滞、不是失败：可以 `boss_answer` 追问、`boss_status` 看最后输出，或者直接 `boss_close` 收掉。
- **怀疑巡检本身没在跑**（看板长时间不动、卡上标签不更新）：调 `boss_health({})`。`watchdogStarted`、`cycles`、
  `lastPollAgoMs`、`lastError`、`restartSuspected` 直接回答「活没活、上次什么时候、上次为什么挂」。它还会顺手把
  定时器拉起来；但**升级到带定时器的版本后要重启 `dsh web`**，touch 热加载只重新注册工具、不启动后台定时器。

## 怎么收尾

```text
boss_watch({ taskKey, timeoutMs })       # 等变化（别狂刷 boss_status）
boss_collect(subtaskId)              # 逐个收：结构化回报 + 越界 + 分支核对 + 落卡终态
boss_summary({ taskKey })            # 整笔任务：counts / failures / pending / yielded / readyToClose / verdict
boss_finish({ taskKey, summary })    # readyToClose=true 才允许；父卡落 succeeded（无 failed/blocked）或 failed
```

收尾必须给用户的话：**完成了哪几项、失败项及其原因、让位项（被别人接管）、待答问题、以及下一步建议**。失败不连坐——一个产品挂了不影响其它产品，但汇总里必须点名。

## 三个真实命令示例

```text
1) 派一个产品并等它出结论
   boss_dispatch(product:"EUREKA", taskKey:"bt-eureka-1", taskTitle:"Eureka 冒烟",
                 workspacePath:"/Users/lee/workspace/agree/eureka/eureka",
                 boundary:["eureka"], acceptance:["只读验证，不改文件"])
   → 稍后 boss_status({subtaskId}) → boss_collect({subtaskId}) → boss_summary({taskKey:"bt-eureka-1"})

2) 用户中途拍板：把某个子任务的问题一次问清
   boss_inbox({ taskKey:"bt-eureka-1" }) → 汇总成一条 ask_user_question → boss_answer({subtaskId, answer})

3) 收尾整笔任务
   boss_summary({ taskKey:"bt-eureka-1" })   # 看 readyToClose 与 failures
   boss_finish({ taskKey:"bt-eureka-1", summary:"Eureka 冒烟通过，无失败项" })
```

## 红线

- 派发前不要自己 `cd` 到目标工区改文件——那是子会话的活。
- 子任务卡**不要**在 GUI 上手动 run（父卡更不要）：那会给同一工区再开一个会话，与 boss 驱动的那个形成双写。
- 子任务被第三方接管（看板手动 run、别的 agent 落了结果）时插件会置 `yielded` 并停手：此时**不要**再 `boss_collect` 要结论，也不要替它落终态。
- 各产品工区长期带数百个未提交改动：**不要**为了让差分干净去 `git reset/clean/stash`。
