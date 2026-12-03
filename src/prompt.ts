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
    '最后一条回复必须包含一个 ```json 代码块，字段固定如下（没有内容就给空数组/空字符串，不要省略字段）：',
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
    '代码块之外可以写说明，但不要再用别的结构替代它。',
    '',
    '# 7. 红线',
    '- 不直接问用户。任何阻塞都写进 open，并把已尝试的动作写进 commands。',
    '- 不执行 git reset / git clean / git stash，也不用它们“清理”工作区。',
    '- 不跨工作区改动：只碰 `' + input.workspacePath + '` 下的文件。',
    '- 不再派 subagent，也不再派别的执行者。',
    '',
  ].join('\n')
}

/** The session title a dispatch renames the child to. */
export function sessionTitle(product: string, goal: string): string {
  const head = goal.replace(/\s+/g, ' ').trim().slice(0, 40)
  return '[boss] ' + product + ':' + head
}
