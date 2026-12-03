/**
 * The task book a boss dispatch hands to the child session.
 *
 * The child session cannot see the boss conversation, so the book is
 * self-contained and has a fixed 7-section shape (M0 spec):
 *   1 你是谁 / 2 任务原文 / 3 边界 / 4 已定结论 / 5 验收标准 / 6 回报格式 / 7 红线
 *
 * @module dsh-boss-agent/prompt
 */

/** One dispatch's inputs, as the tool received them. */
export interface TaskBookInput {
  product: string
  goal: string
  workspacePath: string
  branch?: string
  boundary?: readonly string[]
  acceptance?: readonly string[]
}

/** Bulleted list, or a stated default when the caller listed nothing. */
function bullets(items: readonly string[] | undefined, fallback: string): string {
  const kept = (items ?? []).map(item => item.trim()).filter(item => item !== '')
  if (kept.length === 0) return fallback
  return kept.map(item => '- ' + item).join('\n')
}

/** The branch sentence of section 4. */
function branchLine(branch: string | undefined): string {
  const trimmed = branch?.trim() ?? ''
  return trimmed === ''
    ? '分支：沿用该工作区当前分支。不要新建分支、不要切换分支。'
    : '分支：`' + trimmed + '`。已定，不要切换、不要新建别的分支。'
}

/**
 * Render the 7-section task book.
 * @param input - the dispatch inputs.
 * @returns the prompt text queued into the child session.
 */
export function buildTaskBook(input: TaskBookInput): string {
  return [
    '# 1. 你是谁',
    '你是被派发的执行者，只在目标工作区 `' + input.workspacePath + '` 内干活。你看不到派发者的对话，这份任务书就是你手上的全部信息。',
    '',
    '# 2. 任务原文',
    input.goal.trim(),
    '',
    '# 3. 边界',
    bullets(
      input.boundary,
      '- 未额外限定。只改完成任务所必需的文件，不要顺带重构、不要动无关文件。',
    ),
    '',
    '# 4. 已定结论（不要再问，不要自己挑工作区）',
    '- 工作区：`' + input.workspacePath + '`。这就是你的落点，不要换到别的工作区。',
    '- ' + branchLine(input.branch),
    '- 产品/主题：' + input.product,
    '- 这些决定已由派发者拍板。缺信息时按现有代码和约定自己判断，把判断写进回报的 open 字段。',
    '',
    '# 5. 验收标准',
    bullets(
      input.acceptance,
      '- 改动后的构建/测试通过，并且你能给出可复核的证据（命令、退出码、输出尾部）。',
    ),
    '',
    '# 6. 回报格式',
    '收尾时**调用 boss_report 工具**把结果交回，字段与下面一致（没有内容就给空数组/空字符串，不要省略字段）。',
    'boss_report 用不了时（工具不在你的列表里），退而求其次：最后一条回复里给一个 ```json 代码块，内容相同。',
    '要拍板但任务书没定的，调用 boss_ask_parent 提一个问题（不要问用户），然后继续做能做的部分。',
    '',
    '',
    '```json',
    '{',
    '  "summary": "一句话说清做了什么、结果如何",',
    '  "changedFiles": ["相对工作区根的路径"],',
    '  "commands": [{ "cmd": "实际执行的命令", "exit": 0, "tail": "输出尾部若干行" }],',
    '  "evidence": ["可复核的证据，例如测试名、日志行、产物路径"],',
    '  "artifacts": ["产物或报告的绝对路径"],',
    '  "branch": "实际所在分支",',
    '  "open": ["未完成 / 有风险 / 需要决策的点，没有就空数组"]',
    '}',
    '```',
    '',
    'boss_report 已经交回的，不必再贴一遍；两者都没有，这次派发按 failed 收尾。',
    '',
    '# 7. 红线',
    '- 不直接问用户（你没有这个通道）。要用户拍板就 boss_ask_parent；其余阻塞写进 open，并把已尝试的动作写进 commands。',
    '- 不执行 git reset / git clean / git stash，也不用它们“清理”工作区。',
    '- 不跨工作区改动：只碰 `' + input.workspacePath + '` 下的文件。',
    '- 不再派 subagent，也不再派别的执行者。',
    '',
  ].join('\n')
}

/** One boss task's inputs, as the parent card records them. */
export interface TaskCoreInput {
  taskKey: string
  title: string
  product: string
  goal: string
}

/**
 * Render the PARENT card's prompt: the task as a whole.
 *
 * The parent is not a second copy of a subtask card — it states what the job is,
 * names the task key every subtask shares, and says who drives the subtasks. The
 * first subtask's goal rides along as context because that is the only concrete
 * statement the plugin has when the caller did not supply one.
 * @param input - the task identity.
 * @returns the parent card's prompt.
 */
export function buildTaskCore(input: TaskCoreInput): string {
  return [
    '# 1. 这次 boss 任务',
    input.title,
    '',
    '# 2. 任务上下文',
    input.goal.trim(),
    '',
    '# 3. 结构',
    '- 任务标识：' + input.taskKey + '（同一 taskKey 的子任务都挂在这张卡下面）',
    '- 产品/主题：' + input.product,
    '- 下面每张子卡是一个执行单元：工作区、分支、边界与回报要求都写在各自子卡的任务书里。',
    '',
    '# 4. 谁在驱动',
    '子任务由 dsh-boss-agent 在目标工作区里各开一个真实会话执行，**不要在看板上手动 run 这些子卡**：',
    '那会为同一工作区再开一个会话，与 boss 驱动的那个形成双写。',
    '',
  ].join('\n')
}

/** The session title a dispatch renames the child to. */
export function sessionTitle(product: string, goal: string): string {
  const head = goal.replace(/\s+/g, ' ').trim().slice(0, 40)
  return '[boss] ' + product + ':' + head
}
