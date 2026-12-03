# dsh-boss-agent — M0（可运行冒烟版）

让一个「boss」会话把任务派到**另一个工作区**：在那里的 **cwd 下新建一个真实 DSH 会话**、把会话名改成
`[boss] <product>:<goal>`、塞进一份自包含任务书，之后读它的最近输出、收它结构化回报。

M0 只验证「通不通」，不碰任务板、不做反问通道、不做越界差分（那是 M1/M2）。

## 包与构建

| 项 | 值 |
| --- | --- |
| 包名 | `@linxin666/dsh-boss-agent` |
| 入口 | `lib/index.js`（宿主侧 ESM，裸导入保持 external） |
| 附带产物 | `lib/gateway.js`（网关客户端，零依赖，可脱离 dsh 单独驱动） |
| 构建 | `node build.mjs`（esbuild，`packages: 'external'`，与 dsh-task-board 同一套做法） |
| 插件清单 | `package.json` 的 `dsh.engines` + `dsh.bundle.patch`（`cordis.patch.yml`） |
| 依赖 | 只依赖 `@deepseek-ai/dsh-tools`（peer）；esbuild 仅构建期 |

构建脚本先找本包 `node_modules` 里的 esbuild，找不到再找同级 `dsh-task-board/node_modules`，
因此不联网也能编。

## 三个工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `boss_dispatch` | `{ product, goal, boundary?, acceptance?, workspacePath?, branch?, model? }` | 解析工作区（显式 `workspacePath` 优先，否则 `products[product].workspaces[0]`）→ 反查已登记 workspaceId（`workspace/follow` 只读）→ `session/create { workspaceId }`（未登记则 `{ cwd }` + warning）→ `session/rename` → 写账本（running）→ `session/prompt` 任务书；返回 `{ subtaskId, sessionId, workspaceId, workspacePath, branch, warning? }` |
| `boss_status` | `{ subtaskId? }` | 读账本 + 读子会话历史，返回状态与最近一段输出（尾部约 2000 字符）；顺带把状态从会话事件刷新（`turn/end` → `done`，超 `stallMinutes` 无新事件 → `stalled`） |
| `boss_collect` | `{ subtaskId }` | 取子会话最后一条回复，解析其中的 fenced JSON 块为结构化回报；解析不到返回 `{ state: "failed", reason: "no structured report" }` |

## 账本

`~/.dsh/boss-agent/ledger.json`，schema 严格照 M0 规定：
`{ version: 1, tasks: {}, subtasks: { <subtaskId>: { product, goal, workspacePath, workspaceId, branch, sessionId, state, createdAt, lastActivityAt, baseline: { branch, dirtyFiles }, result, prompt } } }`。
写入一律「同目录临时文件 + rename」，读改写经一条进程内串行队列。

## 配置

```yaml
- id: boss-agent
  name: '@linxin666/dsh-boss-agent'
  config:
    products:
      myproduct:
        workspaces: ['/abs/workspace/a', '/abs/workspace/b']
        model: { provider: deepseek, model: deepseek-chat }
    bossModel: { provider: deepseek, model: deepseek-chat }
    stallMinutes: 15
```

路由优先级：工具入参 `model` → `products[product].model` → `bossModel` → 会话默认。

## 任务书（固定 7 段）

你是谁 / 任务原文 / 边界 / 已定结论（工作区+分支名，不要再问不要自己挑空间）/ 验收标准 /
回报格式（必须一个 ```json 块：summary, changedFiles[], commands[{cmd,exit,tail}], evidence[],
artifacts[], branch, open[]）/ 红线（不直接问用户、不 git reset/clean/stash、不跨工作区、不再派 subagent）。

## 验证（M0 冒烟，已跑通）

`test/smoke-plugin.mjs` 是一个探针插件，由一个**独立新进程**加载：

```
dsh --profile web --patch test/boss-m0-smoke.yml --port 0 --no-open
```

- Phase A：用 `lib/gateway.js` 在 `/tmp/boss-m0-sandbox` 建会话 → rename → prompt「回答 OK」→ 读回 `OK`。
- Phase B：加载 `lib/index.js`，确认三个工具注册成功；再对一个**已登记工作区** dispatch，
  并直接读 `~/.dsh/storages/workspace.json` 断言该工作区的 `sessionIds` 里出现了派发返回的 sessionId。
- Phase C：对**未登记目录** dispatch，断言返回 `workspaceId: ""` + `warning`，且注册表里没有凭空多出工作区。
- Phase D：status 到 `done`、collect 解析出结构化回报。
- 该进程只处理自己的会话，live 的 `dsh web`（3080）从未被重启；overlay 里把 `dsh-pocket` /
  `dsh-wechat` 置为 disabled，避免碰到线上隧道与微信绑定。

> 路径挂载（`name: <绝对路径>/lib/index.js`）时，Node 找不到 `@deepseek-ai/dsh-tools`——
> dsh 的裸导入路由只覆盖「已安装进 profile 的包」。为了能在不装进 profile 的前提下冒烟，
> 本仓库 `node_modules/@deepseek-ai/*` 放了指向 dsh 自带 SDK 的本地软链（已被 .gitignore 排除）。
> 正式接入走 `link:` 安装进 profile，届时与 dsh-task-board 一样由 profile 解析 SDK。

## M0 未做 / 已知缺口

1. **不测 git 基线**：`baseline.dirtyFiles` 恒为 0，`baseline.branch` 用入参 `branch` 或空串；
   M0 刻意不执行任何 git 命令（越界差分属 M2）。
2. **工作区登记只认已登记目录**：`boss_dispatch` 用 `workspace/follow` 的 baseline 反查 workspaceId（只读，
   不建工作区），命中就 `session/create { workspaceId }`（DSH 内部 `workspace.attachSession`，所以会话会出现在
   GUI 的该工作区下）；未登记目录仍可派发（走 `cwd`），但返回体带 `warning` + 空 `workspaceId`，
   不会静默当成功。**不自动注册新工作区**（那会擅自改用户的 workspace 列表）。
3. **一个会话一个子任务**：不复用、不续跑、`resume`/`follow` 续读写在 M1。
4. **没有反问通道**：子会话若要拍板只能写进 `open`；`waiting_answer` 状态已进 schema 但没人写。
5. **状态刷新只到 done/stalled**：不做失败判定（不看 `turn/end` 的 reason），也不看子会话里有没有
   subagent 在跑。
6. **没有任务板集成**：不建卡、不写 task ledger（M1）。
7. **没有 systemPrompt 段**：插件不注入提示词，模型不知道有这个工具，需靠工具描述本身。
8. **没有配置 schema**：`config` 是裸对象，不导出 schemastery `Config`，设置页不会渲染表单，
   也不做字段校验（读的时候各自兜底）。
9. **`boss_status` 是同步读**：一次调用按子任务数串行读每个会话历史（最多 8 页/会话），没有缓存与并发上限。
10. **`boss_collect` 解析宽松**：只认最后若干 fenced JSON 块里能 `JSON.parse` 成对象的那个，不校验字段是否齐全。
11. **没有结束子会话的能力**：M0 的 `boss_*` 不提供 stop/kill（任务书里也没有「结束它」的动作），
    子会话靠自己的回合结束收尾。
12. **单进程假设**：账本并发保护是进程内串行队列，不是跨进程文件锁（多 Host 进程同时派发会互相覆盖，
    只是每次写都原子，不会写出半个 JSON）。
