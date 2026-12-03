# dsh-boss-agent 使用手册

一个「老板会话」把任务派到**别的工区**里执行：他在 AAA 工区开会话、在 CMC 工区开会话、在 SDK 工区开会话，
你只跟老板对话；子会话干完把结构化回报交回来。

> 版本对应：M0–M3（仓库 `cococomeon/dsh-boss-agent`，`72bb614b`）。
> 本手册是唯一权威说明；`skill/SKILL.md` 是喂给模型的简版，README 是给开发看的实现说明。

---

## 1. 三十秒上手

```js
// ① 派出去（同一笔任务用同一个 taskKey）
boss_dispatch({
  product: "AFA",
  taskKey: "kd-20261203-1",
  taskTitle: "柜面转账加幂等开关",
  goal: "在 afa-svc-tx 里给转账场景加幂等开关（默认关闭，开关名 idempotent.enabled）；先切到分支 KH000xxx-柜面幂等。",
  boundary: ["afa-parent/afa-svc-tx/**"],
  acceptance: ["mvn -q -pl afa-svc-tx -am install -DskipTests 退出码 0"]
})

// ② 看它干到哪了（state + 最近 2000 字输出）
boss_status({ subtaskId: "sub-…" })

// ③ 收证据（结构化回报 + 越界差分 + 分支核对）
boss_collect({ subtaskId: "sub-…" })

// ④ 整笔收尾（判定通过才落终态）
boss_summary({ taskKey: "kd-20261203-1" })
boss_finish({ taskKey: "kd-20261203-1" })
```

四步之外只有两件事：子会话**问你**（`boss_inbox` → `boss_answer`），以及你不想等了（`boss_close`）。

---

## 2. 心智模型（看懂这五条就够用）

1. **一笔任务 = 一张父卡 + N 张子卡**。任务板上是真父子关系，子卡钉着目标工区。同 `taskKey` 的多次派发共用一张父卡。
2. **子任务由老板驱动**：`boss_dispatch` 在目标工区建**真实会话**（该工区会话列表里能看到 `[boss] …`），塞一份 7 段自包含任务书。
3. **子会话只有两个老板工具**：`boss_report`（交结构化结果）、`boss_ask_parent`（问问题）。它碰不到 `boss_dispatch`，所以不会自己再往下派。
4. **工区先判占用再选**：`products.<产品>.workspaces` 从前往后取第一个「存在 + 未被占用」；全被占就返回 `workspace-blocked`，不硬塞。
5. **结论只认证据**：`boss_collect` 同时给越界差分与分支核对；拿不到结构化回报就是 `failed`，子会话自己说「完成了」不算。

---

## 3. 装与生效（已经装好了，这里只是备查）

| 项 | 位置 |
| --- | --- |
| 插件仓库 | `default-workspace/dsh-boss-agent`（远端 `github.com/cococomeon/dsh-boss-agent`） |
| profile 接线 | `~/.dsh/profiles/web/package.json`（link 依赖 + bundles）、`cordis.patch.yml` 的 `id: boss-agent` 段 |
| 账本 | `~/.dsh/boss-agent/ledger.json`（子任务↔会话↔卡 映射） |
| 审计 | `~/.dsh/boss-agent/audit-YYYYMMDD.jsonl`（一行一事件） |
| 基线快照 | `~/.dsh/boss-agent/baseline/`（派发时的脏文件清单，用于越界差分） |
| skill | `~/.dsh/skills/boss-agent/SKILL.md`（`/boss-agent` 或话里带「派到别的工区」自动命中） |

**改完插件 `lib/` 不用重启**：`touch ~/.dsh/profiles/web/cordis.patch.yml` 一次，`dsh-hmr` 会重载这一行（约 3–5 秒）。
热载失败才需要重启 `dsh web`，而**重启会中断正在跑的会话**——排到空闲时间再做。

验证是否加载：新会话的预设选择器里能看到 `boss` / `boss-worker`，或问一句「列出你的 boss_ 工具」。

---

## 4. 工具参考

### 4.1 宿主侧（老板用，8 个）

| 工具 | 参数 | 返回要点 |
| --- | --- | --- |
| `boss_dispatch` | `product`、`goal`、`boundary[]`、`acceptance[]`、`workspacePath?`、`branch?`、`taskKey?`、`taskTitle?`、`model?{provider,model}` | `subtaskId`、`sessionId`、`workspaceId`、`workspacePath`、`branch`、`baseline{dirtyFiles,digest}`、`taskKey`、`parentCardId`、`parentCardReused`、`cardId`、`agentPreset`、`mode` |
| `boss_status` | `subtaskId?`（省略=全部） | 每个子任务 `state`、`lastOutput`（尾 2000 字）、`boundary`、`branchCheck`、`warnings[]`、`questions[]` |
| `boss_collect` | `subtaskId` | `state`、`report{summary,changedFiles,commands,evidence,artifacts,branch,open}`、`reportSource`、`boundary{checked,added,violations}`、`branchCheck{expected,actual,match}` |
| `boss_close` | `subtaskId`、`archive?` | `did{turnCancelled,sessionArchived,cardSettled,stoppedPolling}`（如实报告，不假装杀掉会话） |
| `boss_inbox` | `taskKey?` | `groups[]{taskKey,parentCardId,questions[]}` + `settledOpen[]`（已结算子任务上仍开着的问题，不阻塞调度） |
| `boss_answer` | `subtaskId`、`answer`、`questionId?` | `delivered`、`state`（答复作为 user message 投进**原会话**，worker 原地继续） |
| `boss_summary` | `taskKey` | `counts`、每子任务明细、`failures[]`、`pending[]`、`yielded[]`、`readyToClose`、`verdict`、`verdictRule` |
| `boss_finish` | `taskKey`、`summary?` | `outcome`、`did{parentCardSettled,cardId}`；未就绪时 `not-ready` + 阻塞项 |

### 4.2 子会话侧（worker 用，2 个）

| 工具 | 说明 |
| --- | --- |
| `boss_report` | 交回 `{summary, changedFiles[], commands[{cmd,exit,tail}], evidence[], artifacts[], branch, open[]}`。缺字段会被判 `failed`。 |
| `boss_ask_parent` | `{question, options?, context?}`，落账本、子任务转 `waiting_answer`，**不阻塞它的回合**；`waitingMinutes`（默认 30）无人作答则转 `stalled` 并保留问题。 |

### 4.3 状态机

```
queued → running → (waiting_answer) → done | failed | blocked | stalled | yielded
```

- `blocked`：没有可用工区 / 需要人拍板才能继续（与 `failed`＝干了但没过验收 区分）。
- `stalled`：超过 `stallMinutes`（默认 15）无输出，或反问超时。**不会杀会话**。
- `yielded`：检测到第三方执行（你在看板手动 run 了子卡），插件让位、不再驱动、也不落终态。

### 4.4 常见失败码

| code | 含义 / 处置 |
| --- | --- |
| `workspace-unresolved` | 既没传 `workspacePath`，产品也没配候选表 → 补 `products.<p>.workspaces` |
| `workspace-blocked` | 候选工区全被占用 → 关掉占用的会话，或换产品/换 `workspacePath` |
| `workspace-not-registered`（warning，不失败） | 目录没注册成 DSH 工作区 → 子会话能跑但**不会出现在任何工区的会话列表**里 |
| `not-ready`（boss_finish） | 还有 running/queued/waiting_answer/stalled → 先 answer 或 close |
| `task-not-found` | `taskKey` 不存在；M0/M1 时代的旧记录没有 taskKey，不能进 summary |
| `session-create-failed` / `prompt-failed` | 网关侧失败；若判定为网关不可用且 `fallback:"board"` 会改走任务板级联 |

---

## 5. 配置项

改 `~/.dsh/profiles/web/cordis.patch.yml` 里 `id: boss-agent` 的 `config` 段，改完 `touch` 该文件热载。

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `products.<名字>.workspaces[]` | — | 该产品的工区候选（绝对路径），从前往后选第一个可用 |
| `products.<名字>.model` | — | 该产品子会话的路由 |
| `bossModel` | — | 子会话路由兜底 |
| `stallMinutes` | 15 | 多久无输出判 `stalled` |
| `waitingMinutes` | 30 | 反问多久没人答判 `stalled`（可小数） |
| `boardMirror` | true | 是否建父卡/子卡并落终态 |
| `boundaryCheck` | true | 是否做越界差分 |
| `guardEnabled` | true | 是否判工区占用（关掉只判存在性并 warning） |
| `presets` | true | 是否注册 `boss`/`boss-worker` 两个预设并给子会话钉 preset |
| `fallback` | `"none"` | `"board"`＝网关不可用时改走任务板级联（`mode:"board-fallback"`） |

当前已配的产品键：`AFA`（master/space1/space2/space4/space5）、`CMC`（cmcspace1–5）、`SDK`、`ACF`、`EUREKA`、
`IDE`、`ATS`、`AAC`、`APM`、`SKYWALKING`、`LOGKEEPER-APISERVER`、`LOGKEEPER-ENGINE`。

---

## 6. 任务书怎么写（决定成败的地方）

拆任务只有一条规矩：**一个子任务 = 一个工区 + 一条可判定的完成标准**。按工区拆，不按步骤拆。

| 字段 | 写法 | 反例 |
| --- | --- | --- |
| `goal` | 一句说清「在哪个模块做什么 + 默认行为 + 分支要求」 | 「优化一下转账逻辑」 |
| `boundary` | 具体目录/模块，支持 `afa-parent/afa-svc-*` 这种前缀 | 「别乱改」（等于没给） |
| `acceptance` | 可执行检查：命令 + 退出码/期望输出 | 「测试通过」 |

四条硬经验：

1. **分支写在 goal 里**。`branch` 参数只用于「记录 + 收尾核对」，真正切分支的是子会话——所以 `goal` 里要写
   「先切到分支 X 再动手」。同时满足 AFA/CMC 的「不跨空间动手」约定：切动作发生在它自己的工区里。
2. **子任务之间不要有隐式依赖**。真串行就等前一个 `boss_collect` 之后再派后一个。
3. **工区占用是硬约束**。同一个工区同一时刻只能有一个子会话；AFA 并发派 3 个任务会自动落到 3 个不同空间。
4. **写清「不要做什么」**。任务书里已内置红线（不直接问用户、不 `git reset/clean/stash`、不跨库改、不再派 subagent），
   你的特殊禁令再加一句即可。

---

## 7. 六个常用配方

**① 单产品改动**：`boss_dispatch` 一个子任务 → `boss_collect` 看证据 → `boss_finish`。

**② 跨产品并行**：同一 `taskKey`，**一次消息里连发**多个 `boss_dispatch`（不同 `product`），别串行等。

**③ 需要你拍板**：
```js
boss_inbox({})                                            // 汇总所有待答 + settledOpen
boss_answer({ subtaskId, answer: "用 A 方案，别动公共库" })  // 投回原会话
```
多个子任务同时提问时，老板会把它们整理成一批问题一次问你，不会三个会话同时弹你。

**④ 串行依赖**：先派 A，`boss_collect` 拿到结论后，再把结论写进 B 的 `goal` 派 B。

**⑤ 卡住/不想等**：
```js
boss_close({ subtaskId, archive: false })  // 中断当前回合；archive:true 顺带把会话归档
```
注意：被 `boss_close` 打断的子任务会判 `failed`（不是「取消」），因为任务板没有 cancelled 列。

**⑥ 清理残留**：账本/审计里堆了测试记录就 `rm -rf ~/.dsh/boss-agent`（会连证据一起丢）。

---

## 8. 你在哪看进度

- **任务板**：父卡（`[boss] <任务名>` 或你给的 `taskTitle`）+ 子卡（钉着工区）。**子卡不要手动 run**——
  任务板会另开一个会话，与老板驱动的那个双写；插件检测到第三方执行会 `yielded` 让位，但那次级联它拦不住。
- **目标工区的会话列表**：子任务在那里就是一个普通会话，标题 `[boss] <产品>: <任务摘要>`，点进去可以直接聊。
- **审计**：`jq -r '[.ts,.event,.subtaskId,.product,.detail]|@tsv' ~/.dsh/boss-agent/audit-*.jsonl | tail -20`

---

## 9. 故障排查

| 症状 | 先看什么 | 常见原因 |
| --- | --- | --- |
| `workspace-blocked` | `boss_status` 里该产品其它子任务是否仍 running | 同工区已被占；关掉占用的会话再派 |
| 子会话起来了但工区会话列表里没有 | 派发返回里有没有 `warning: workspace-not-registered` | 目录没注册成 DSH 工作区 |
| `boss_collect` 一直 `failed / no structured report` | `boss_status` 的 `lastOutput` | 子会话没按格式交 JSON 代码块；用 `boss_answer` 追一句要求它 `boss_report` |
| 状态卡在 `running` 不动 | `lastOutput` 有没有新内容 | 超过 `stallMinutes` 会转 `stalled`；仍要等就 `boss_answer` 催、不要就 `boss_close` |
| 子卡出现两条 execution 记录 | 卡的 `executions` | M2 前的旧缺陷（已修）；现由 `settled` 标记保证只落一次 |
| `boss_finish` 一直 `not-ready` | 返回的 `blocking[]` | 还有 running/stalled/waiting_answer，逐个 answer 或 close |
| 工区里出现陌生改动 | `boss_collect` 的 `boundary.violations` | 子会话越界；`boundary` 写太宽或没写 |
| 插件工具不见了 | 新会话再问一次「列出 boss_ 工具」 | 热载失败：`touch` 一次 profile patch，或重启 `dsh web` |

---

## 10. FAQ

**Q：用它还是用 subagent？**
A：活要在**别的工区**落盘、或要**多个产品并行**才用它。只是并行想几个方案 → subagent；就在当前工区改 → 直接改。

**Q：老板会自己改代码吗？**
A：不会。`boss` 预设不挂载写入/编辑工具，「不写代码」是结构性的，不靠提示词约束。

**Q：子会话能再往下派吗？**
A：不能。它只有 `boss_report` / `boss_ask_parent`，宿主 8 个工具被 preset 掩码挡住。

**Q：父卡什么时候结束？**
A：只有 `boss_finish` 能结束它，且必须 `readyToClose=true`。父卡停在 todo 是正常的。

**Q：旧账本能读吗？**
A：能，version 1 向后兼容；但 M0/M1 时代的记录没有 `taskKey`，进不了 `boss_summary` 分组。

**Q：能配多少个产品？**
A：任意多个，改 `products` 表即可；工区必须是**已注册的 DSH 工作区**才能在 GUI 里看到其会话。

---

## 11. 已知限制（明确不做，别再问）

- 无看板卡片 UI（插件是宿主侧，不渲染前端；信息在 `boss_summary`/`boss_inbox`）。
- 无并发上限、无 `dependsOn` 依赖编排（串行靠人工 collect 后派）。
- 让位只到「检测 + 停手」：不抢占、不回滚、不合并被接管卡的结果。
- 越界差分只到「新增路径」粒度（已脏文件再次改动看不出）。
- 账本锁是进程内串行队列，非跨进程文件锁（同一台机器同时开两个 Host 会互相覆盖）。
- 板载通道（`fallback:"board"`）拿不到结构化回报——任务板不存回报，`boss_collect` 只给卡状态与执行记录。
