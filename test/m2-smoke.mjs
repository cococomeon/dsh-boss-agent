/**
 * M2 capability smoke, run inside a SEPARATE dsh process with a PRIVATE DSH home
 * (test/run-m2-smoke.sh):
 *   DSH_HOME=<checkout>/.smoke/m2/home dsh --profile web --patch test/boss-m2-smoke.yml --port 0 --no-open
 *
 * What it has to prove, in the order it proves it:
 *   Phase 1  a worker session's boss_* surface is EXACTLY boss_report + boss_ask_parent
 *   Phase 2  ask -> waiting_answer -> boss_inbox -> boss_answer -> running -> worker continues
 *   Phase 3  two products dispatched concurrently keep independent state
 *   Phase 4  one failed + one succeeded: counts and the failure reason, no 连坐
 *   Phase 5  a third-party execution on a subtask card makes the plugin yield
 *   Phase 6  an unanswered question past waitingMinutes turns stalled, question kept
 * Exits non-zero unless every assertion holds. The live server is never touched.
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const name = 'boss-agent-m2-smoke'
export const inject = ['typertGateway', 'connection', 'tools']

const run = promisify(execFile)

// Every sandbox lives under the checkout's scratch directory: this run must never
// write into /tmp (outside the workspace) or a product workspace.
const SCRATCH = process.env.BOSS_SMOKE_ROOT ?? join(process.cwd(), '.smoke', 'm2')
const A = join(SCRATCH, 'a')
const C = join(SCRATCH, 'c')
const D = join(SCRATCH, 'd')
const FREE = join(SCRATCH, 'free')
const AUDIT = process.env.BOSS_SMOKE_AUDIT ?? process.env.DSH_BOSS_AGENT_HOME ?? join(homedir(), '.dsh', 'boss-agent')
const WAIT_MS = Number(process.env.BOSS_SMOKE_WAIT_MS ?? 240000)
// Mirrors waitingMinutes: 0.2 in test/boss-m2-smoke.yml.
const WAITING_MS = 12_000
// The ledger persists across runs, so every task key is unique per run: a fixed
// key would accumulate subtasks from earlier runs and make the counts meaningless.
const RUN = Date.now().toString(36)
const KEY = suffix => 'bt-m2-' + suffix + '-' + RUN

/** The run context a tool call would carry; the probe has no agent behind it. */
const EXEC = {}

function errorText(error) {
  return error instanceof Error ? error.name + ': ' + error.message : String(error)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function git(args, cwd) {
  const result = await run('git', ['-C', cwd, ...args])
  return String(result.stdout)
}

/** A fresh git checkout the plugin can snapshot without polluting anything. */
async function prepareRepo(dir) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'inside'), { recursive: true })
  await writeFile(join(dir, 'README.md'), 'm2 smoke\n', 'utf8')
  await git(['init', '-b', 'main'], dir)
  await git(['add', '-A'], dir)
  await git(['-c', 'user.email=smoke@example.invalid', '-c', 'user.name=smoke', 'commit', '-m', 'baseline'], dir)
  return { dir, branch: (await git(['branch', '--show-current'], dir)).trim() }
}

/** Read one board card through the board's own read tool. */
async function boardCard(getTool, cardId) {
  const value = await getTool.execute({ taskId: cardId }, EXEC)
  return value?.task
}

/** Poll the tool registry until the named tools are mounted (rows load at their own pace). */
async function waitForTools(tools, names, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let present = []
  while (Date.now() < deadline) {
    present = names.filter(name => tools?.get(name) !== undefined)
    if (present.length === names.length) return { ok: true, present }
    await sleep(500)
  }
  return { ok: false, present }
}

/** Poll the guard until a workspace is free again (a child may still be typing). */
async function waitFree(tools, dir, timeoutMs) {
  const guard = tools.get('workspace_guard_check')
  const started = Date.now()
  const target = await realpath(dir)
  let last
  while (Date.now() - started < timeoutMs) {
    last = await guard.execute({ path: target }, EXEC)
    if (last?.workspace?.occupied === false) return { ok: true, waitedMs: Date.now() - started }
    await sleep(1500)
  }
  return {
    ok: false,
    waitedMs: Date.now() - started,
    occupied: last?.workspace?.occupied ?? null,
    occupants: (last?.workspace?.occupants ?? []).map(item => ({ sessionId: item.sessionId, kinds: item.activity })),
  }
}

/** Poll one predicate until it is truthy or the deadline passes. */
async function until(operation, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = await operation()
    } catch (error) {
      last = { error: errorText(error) }
    }
    if (last?.done === true) return last
    await sleep(intervalMs)
  }
  return { ...(last ?? {}), timedOut: true }
}

export async function apply(ctx) {
  const report = {
    process: process.pid,
    home: process.env.DSH_HOME ?? null,
    scratch: SCRATCH,
    waitingMs: WAITING_MS,
    steps: {},
  }
  const finish = code => {
    process.stdout.write('[smoke] REPORT ' + JSON.stringify(report) + '\n')
    setTimeout(() => process.exit(code), 200)
  }
  const steps = report.steps
  const tools = ctx.get('tools')

  // ---- Phase 0: every tool the run needs is mounted ------------------------
  steps.toolWait = await waitForTools(tools, [
    'boss_dispatch', 'boss_status', 'boss_collect', 'boss_close',
    'boss_answer', 'boss_inbox', 'boss_summary',
    'task_board_get', 'task_board_manage', 'workspace_guard_check', 'workspace_guard_register',
  ], 60000)
  steps.m2Tools = {
    ok: ['boss_answer', 'boss_inbox', 'boss_summary'].every(name => tools?.get(name) !== undefined),
    present: ['boss_dispatch', 'boss_status', 'boss_collect', 'boss_close', 'boss_answer', 'boss_inbox', 'boss_summary']
      .filter(name => tools?.get(name) !== undefined),
  }
  const dispatch = tools?.get('boss_dispatch')
  const status = tools?.get('boss_status')
  const collect = tools?.get('boss_collect')
  const close = tools?.get('boss_close')
  const answerTool = tools?.get('boss_answer')
  const inboxTool = tools?.get('boss_inbox')
  const summaryTool = tools?.get('boss_summary')
  const cardGet = tools?.get('task_board_get')
  const cardManage = tools?.get('task_board_manage')
  const gateway = new (await import('../lib/gateway.js')).BossGateway(ctx.typertGateway, ctx.connection.createPeer({ principal: { kind: 'owner' } }))
  if (!steps.toolWait.ok || !steps.m2Tools.ok) {
    finish(10)
    return
  }

  steps.sandboxes = { ok: true, a: await prepareRepo(A), c: await prepareRepo(C), d: await prepareRepo(D), free: await prepareRepo(FREE) }
  const register = tools.get('workspace_guard_register')
  const reg = {}
  for (const dir of [A, C, D]) reg[dir] = await register.execute({ path: await realpath(dir), title: 'boss m2 ' + dir.split('/').pop() }, EXEC)
  steps.regions = {
    ok: Object.values(reg).every(value => value?.ok === true),
    workspaces: Object.fromEntries(Object.entries(reg).map(([dir, value]) => [dir, { ok: value?.ok === true, workspaceId: value?.workspaceId ?? null }])),
  }

  const cardIds = []
  const track = result => {
    if (result?.cardId !== undefined) cardIds.push({ id: result.cardId, kind: 'child' })
    if (result?.parentCardId !== undefined) cardIds.push({ id: result.parentCardId, kind: 'parent' })
    return result
  }

  // ===== Phase 1 + 2: the ask/answer channel (task bt-m2-ask) ==============
  let askRun
  try {
    askRun = track(await dispatch.execute({
      product: 'm2-ask',
      taskKey: KEY('ask'),
      taskTitle: '[boss-test] M2 反问通道',
      goal: '第一步：调用 boss_ask_parent 工具提一个问题。question 写「T3-Q1: 用 A 方案还是 B 方案？」，options 写 ["A 方案","B 方案"]，context 写「M2 冒烟：验证反问通道」。第二步：只回一句话：asked。不要做别的事。',
      workspacePath: A,
    }, EXEC))
    steps.askDispatch = { ok: askRun?.ok === true, result: askRun }

    const asked = await until(async () => {
      const view = await status.execute({ subtaskId: askRun.subtaskId }, EXEC)
      const row = view?.subtasks?.[0]
      const question = row?.questions?.[0]
      return question === undefined ? { done: false, state: row?.state ?? null } : { done: true, state: row?.state ?? null, question }
    }, WAIT_MS, 700)
    steps.askWaiting = { ok: asked.done === true && asked.state === 'waiting_answer', state: asked.state ?? null, question: asked.question ?? null }

    const inbox = await inboxTool.execute({ taskKey: KEY('ask') }, EXEC)
    const inboxRow = inbox?.groups?.[0]?.questions?.[0]
    steps.inbox = {
      ok: inbox?.count >= 1 && inboxRow?.questionId === asked.question?.questionId,
      count: inbox?.count ?? null,
      group: inbox?.groups?.[0] ?? null,
    }

    const answered = await answerTool.execute({
      subtaskId: askRun.subtaskId,
      questionId: asked.question?.questionId,
      answer: '用 A 方案（M2 冒烟的决定）',
    }, EXEC)
    steps.answer = { ok: answered?.ok === true && answered?.delivered === true, result: answered }
    const afterAnswer = await status.execute({ subtaskId: askRun.subtaskId }, EXEC)
    steps.afterAnswer = {
      ok: afterAnswer?.subtasks?.[0]?.state === 'running',
      state: afterAnswer?.subtasks?.[0]?.state ?? null,
      openQuestions: (afterAnswer?.subtasks?.[0]?.questions ?? []).length,
    }

    // The worker must actually RECEIVE the answer, not just have it recorded.
    const continued = await until(async () => {
      const text = await gateway.lastAssistantText(askRun.sessionId).catch(() => '')
      return /A 方案/u.test(text) ? { done: true, text } : { done: false, text }
    }, WAIT_MS, 2000)
    steps.workerContinued = { ok: continued.done === true, tail: String(continued.text ?? '').slice(-400) }

    // boss_report end-to-end, taken HERE on purpose: collecting also settles the
    // subtask, and doing it after Q2 would overwrite the waiting state Phase 6
    // needs to observe.
    const askCollected = await collect.execute({ subtaskId: askRun.subtaskId }, EXEC)
    steps.askReport = {
      ok: askCollected?.state === 'done' && askCollected?.reportSource === 'boss_report',
      state: askCollected?.state ?? null,
      source: askCollected?.reportSource ?? null,
      summary: askCollected?.report?.summary ?? null,
    }

    // Second round: another question (left unanswered -> Phase 6) plus the
    // worker's own tool inventory (Phase 1).
    await gateway.prompt(askRun.sessionId, [
      '再调用一次 boss_ask_parent：question 写「T3-Q2: 还要不要继续？」，context 写「M2 冒烟：验证等待超时」。',
      '然后回答我一个问题：你当前工具列表里、名字以 boss_ 开头的工具，全部列出来，逗号分隔，只回名字，不要解释。',
    ].join('\n'))
    const askedAgain = await until(async () => {
      const view = await status.execute({ subtaskId: askRun.subtaskId }, EXEC)
      const rows = view?.subtasks?.[0]?.questions ?? []
      const second = rows.find(item => item.questionId !== asked.question?.questionId)
      return second === undefined ? { done: false, state: view?.subtasks?.[0]?.state ?? null } : { done: true, state: view?.subtasks?.[0]?.state ?? null, question: second }
    }, WAIT_MS, 700)
    steps.askSecond = { ok: askedAgain.done === true, state: askedAgain.state ?? null, question: askedAgain.question ?? null }

    const surface = await until(async () => {
      const text = await gateway.lastAssistantText(askRun.sessionId).catch(() => '')
      return /boss_/u.test(text) ? { done: true, text } : { done: false, text }
    }, WAIT_MS, 2000)
    const surfaceText = String(surface.text ?? '')
    const listed = [...new Set((surfaceText.match(/boss_[a-z_]+/gu) ?? []))].sort()
    // The surface is (every globally registered boss tool) minus the mask, plus
    // the rows the preset registers. Asserting those two halves is deterministic;
    // asking the model to recite its own catalog is not, so its answer is kept as
    // corroboration only.
    const workerModule = await import('../lib/worker-tools.js')
    const hostModule = await import('../lib/index.js')
    const hostTools = [...hostModule.BOSS_TOOL_NAMES].sort()
    const mask = JSON.parse(await readFile(join(AUDIT, 'worker-tool-mask.json'), 'utf8'))
    const maskRow = Array.isArray(mask) ? mask.find(entry => entry.sessionId === askRun.sessionId) : undefined
    const registered = [...workerModule.WORKER_TOOL_NAMES]
    steps.workerSurface = {
      ok: Array.isArray(maskRow?.denied)
        && JSON.stringify([...maskRow.denied].sort()) === JSON.stringify(hostTools)
        && registered.length === 2
        && registered.includes('boss_report')
        && registered.includes('boss_ask_parent'),
      deniedByMask: maskRow?.denied ?? null,
      hostTools,
      registeredByPreset: registered,
      modelReported: listed,
      modelTail: surfaceText.slice(-300),
    }

  } catch (error) {
    steps.askFailure = { ok: false, error: errorText(error) }
  }

  // ===== Phase 3: two products, dispatched concurrently ====================
  try {
    const started = Date.now()
    const [left, right] = await Promise.all([
      dispatch.execute({
        product: 'm2-left',
        taskKey: KEY('parallel'),
        taskTitle: '[boss-test] M2 并发两产品',
        goal: '调用一次 boss_report 工具交回结果：summary 写「T1-LEFT 完成」，其余字段给空数组或空字符串。然后只回一行：report=<boss_report 返回原文，ok:true 或错误码>。不要读文件、不要执行命令。',
        workspacePath: C,
      }, EXEC),
      dispatch.execute({
        product: 'm2-right',
        taskKey: KEY('parallel'),
        goal: '调用一次 boss_report 工具交回结果：summary 写「T1-RIGHT 完成」，其余字段给空数组或空字符串。然后只回一行：report=<boss_report 返回原文，ok:true 或错误码>。不要读文件、不要执行命令。',
        workspacePath: D,
      }, EXEC),
    ])
    track(left)
    track(right)
    steps.parallel = {
      ok: left?.ok === true && right?.ok === true,
      elapsedMs: Date.now() - started,
      left: { ok: left?.ok === true, workspacePath: left?.workspacePath ?? null, subtaskId: left?.subtaskId ?? null, warning: left?.warning ?? null },
      right: { ok: right?.ok === true, workspacePath: right?.workspacePath ?? null, subtaskId: right?.subtaskId ?? null, warning: right?.warning ?? null },
    }
    const settled = await until(async () => {
      const view = await summaryTool.execute({ taskKey: KEY('parallel') }, EXEC)
      return view?.counts?.done === 2 ? { done: true, view } : { done: false, view }
    }, WAIT_MS, 3000)
    steps.parallelSummary = {
      ok: settled.done === true,
      counts: settled.view?.counts ?? null,
      readyToClose: settled.view?.readyToClose ?? null,
      verdict: settled.view?.verdict ?? null,
      states: (settled.view?.subtasks ?? []).map(row => ({ product: row.product, state: row.state, workspace: row.workspacePath })),
    }
    const collectedA = await collect.execute({ subtaskId: left.subtaskId }, EXEC)
    const collectedB = await collect.execute({ subtaskId: right.subtaskId }, EXEC)
    steps.parallelCollect = {
      ok: collectedA?.state === 'done' && collectedB?.state === 'done',
      left: { state: collectedA?.state ?? null, source: collectedA?.reportSource ?? null, reason: collectedA?.reason ?? null, summary: collectedA?.report?.summary ?? null },
      right: { state: collectedB?.state ?? null, source: collectedB?.reportSource ?? null, reason: collectedB?.reason ?? null, summary: collectedB?.report?.summary ?? null },
    }
    // One task must still mean ONE parent card: two concurrent dispatches share
    // the lock, not just the tag.
    const parentIds = [left?.parentCardId, right?.parentCardId]
    const parentCard = parentIds[0] === undefined ? undefined : await boardCard(cardGet, parentIds[0])
    steps.parallelTree = {
      ok: parentIds[0] !== undefined && parentIds[0] === parentIds[1]
        && (parentCard?.subtasks ?? []).length === 2
        && (parentCard?.subtasks ?? []).every(row => row.parentId === parentIds[0]),
      parentIds,
      subtaskCount: (parentCard?.subtasks ?? []).length,
    }
  } catch (error) {
    steps.parallelFailure = { ok: false, error: errorText(error) }
  }

  // ===== Phase 4: one failure, one success, no 连坐 ========================
  try {
    // A worker that already called boss_report is done as a SUBTASK while its
    // turn may still be running, and a running turn keeps the workspace occupied.
    // Wait for the guard to call them free instead of assuming it.
    steps.waitFree = {
      c: await waitFree(tools, C, 150000),
      d: await waitFree(tools, D, 150000),
    }
    const okRun = track(await dispatch.execute({
      product: 'm2-ok',
      taskKey: KEY('failure'),
      taskTitle: '[boss-test] M2 失败不连坐',
      goal: '调用 boss_report 工具交回结果：summary 写「T2-OK」，其余字段给空数组或空字符串。不要读文件、不要执行命令。',
      workspacePath: C,
    }, EXEC))
    const badRun = track(await dispatch.execute({
      product: 'm2-bad',
      taskKey: KEY('failure'),
      goal: '只回一句话：DONE。不要调用任何工具，尤其不要调用 boss_report；不要在回复里放 json 代码块。',
      workspacePath: D,
    }, EXEC))
    steps.failureDispatches = {
      ok: okRun?.ok === true && badRun?.ok === true,
      okSubtask: okRun?.subtaskId ?? null,
      badSubtask: badRun?.subtaskId ?? null,
      okRefusal: okRun?.ok === true ? null : okRun,
      badRefusal: badRun?.ok === true ? null : badRun,
    }
    if (steps.failureDispatches.ok !== true) {
      // Stop this phase here: continuing would collect a subtask that does not
      // exist and overwrite the real reason with a downstream argument error.
      throw new Error('dispatch refused: ' + JSON.stringify(steps.failureDispatches.okRefusal ?? steps.failureDispatches.badRefusal).slice(0, 500))
    }
    // Let both workers finish their turns.
    await until(async () => {
      const left = await status.execute({ subtaskId: okRun.subtaskId }, EXEC)
      const right = await status.execute({ subtaskId: badRun.subtaskId }, EXEC)
      const leftState = left?.subtasks?.[0]?.state
      const rightState = right?.subtasks?.[0]?.state
      return leftState !== 'running' && rightState !== 'running' ? { done: true } : { done: false }
    }, WAIT_MS, 2000)

    const okCollected = await collect.execute({ subtaskId: okRun.subtaskId }, EXEC)
    const badCollected = await collect.execute({ subtaskId: badRun.subtaskId }, EXEC)
    steps.failureCollect = {
      ok: okCollected?.state === 'done' && badCollected?.state === 'failed',
      okState: okCollected?.state ?? null,
      okSource: okCollected?.reportSource ?? null,
      badState: badCollected?.state ?? null,
      badReason: badCollected?.reason ?? null,
    }
    const view = await summaryTool.execute({ taskKey: KEY('failure') }, EXEC)
    steps.failureSummary = {
      ok: view?.counts?.done === 1 && view?.counts?.failed === 1
        && Array.isArray(view?.failures) && view.failures.length === 1
        && typeof view.failures[0]?.reason === 'string' && view.failures[0].reason !== ''
        && view?.readyToClose === true,
      counts: view?.counts ?? null,
      failures: view?.failures ?? null,
      readyToClose: view?.readyToClose ?? null,
      verdict: view?.verdict ?? null,
      verdictRule: view?.verdictRule ?? null,
    }
  } catch (error) {
    steps.failureFailure = { ok: false, error: errorText(error) }
  }

  // ===== Phase 5: a third party takes the card over =======================
  try {
    const yieldRun = track(await dispatch.execute({
      product: 'm2-yield',
      taskKey: KEY('yield'),
      taskTitle: '[boss-test] M2 第三方接管让位',
      goal: '只回一句话：ok。不要调用任何工具，不要读文件。',
      workspacePath: FREE,
    }, EXEC))
    steps.yieldDispatch = { ok: yieldRun?.ok === true, cardId: yieldRun?.cardId ?? null, subtaskId: yieldRun?.subtaskId ?? null }
    // The board's own external-outcome channel, used by "somebody else".
    const foreign = await cardManage.execute({
      taskId: yieldRun.cardId,
      action: 'record-external-outcome',
      result: 'succeeded',
      initiatedBy: 'human-operator',
      summary: 'someone else ran this card in the GUI',
    }, EXEC)
    steps.yieldForeign = { ok: foreign?.ok === true, code: foreign?.code ?? null }
    const cardAfter = await boardCard(cardGet, yieldRun.cardId)
    const collected = await collect.execute({ subtaskId: yieldRun.subtaskId }, EXEC)
    const view = await summaryTool.execute({ taskKey: KEY('yield') }, EXEC)
    steps.yield = {
      ok: collected?.state === 'yielded'
        && (view?.subtasks ?? []).some(row => row.subtaskId === yieldRun.subtaskId && row.state === 'yielded')
        && Array.isArray(view?.yielded) && view.yielded.length === 1
        && view.yielded[0]?.by === 'human-operator'
        && view?.readyToClose === true,
      collectState: collected?.state ?? null,
      collectNote: collected?.note ?? null,
      cardExecutions: (cardAfter?.executions ?? []).map(item => ({ result: item.result, initiatedBy: item.initiatedBy, external: item.external === true })),
      summaryStates: (view?.subtasks ?? []).map(row => ({ subtaskId: row.subtaskId, state: row.state, yielded: row.yielded ?? null })),
      yielded: view?.yielded ?? null,
      readyToClose: view?.readyToClose ?? null,
    }
  } catch (error) {
    steps.yieldFailure = { ok: false, error: errorText(error) }
  }

  // ===== Phase 6: an unanswered question past waitingMinutes ==============
  try {
    const before = await status.execute({ subtaskId: askRun?.subtaskId }, EXEC)
    const waitedMs = Date.now() - (before?.subtasks?.[0]?.questions?.[0]?.askedAt ?? Date.now())
    const remaining = Math.max(0, WAITING_MS + 3000 - waitedMs)
    await sleep(remaining)
    const after = await status.execute({ subtaskId: askRun?.subtaskId }, EXEC)
    const row = after?.subtasks?.[0]
    const inbox = await inboxTool.execute({ taskKey: KEY('ask') }, EXEC)
    const keptQuestion = (row?.questions ?? [])[0] ?? null
    const inboxRow = inbox?.groups?.[0]?.questions?.[0] ?? null
    steps.waitingExpiry = {
      ok: row?.state === 'stalled' && keptQuestion !== null && inboxRow?.questionId === keptQuestion.questionId,
      stateBefore: before?.subtasks?.[0]?.state ?? null,
      stateAfter: row?.state ?? null,
      waitedMs,
      keptQuestion: keptQuestion === null ? null : { questionId: keptQuestion.questionId, question: keptQuestion.question, waitedMinutes: keptQuestion.waitedMinutes },
      inboxCount: inbox?.count ?? null,
      inboxRow: inboxRow === null ? null : { questionId: inboxRow.questionId, stateOfSubtask: inboxRow.stateOfSubtask, waitedMinutes: inboxRow.waitedMinutes },
      flipped: after?.waitingExpired ?? null,
    }
  } catch (error) {
    steps.waitingFailure = { ok: false, error: errorText(error) }
  }

  // ===== cleanup: stop our sessions, archive every test card ==============
  try {
    const closed = []
    for (const subtaskId of [askRun?.subtaskId]) {
      if (subtaskId === undefined) continue
      const value = await close.execute({ subtaskId, archive: false }, EXEC)
      closed.push({ subtaskId, ok: value?.ok === true, did: value?.did ?? null })
    }
    steps.closed = closed
    const archived = []
    for (const entry of cardIds) {
      const value = await cardManage.execute({ taskId: entry.id, action: 'archive' }, EXEC)
      archived.push({ id: entry.id, kind: entry.kind, ok: value?.ok === true, code: value?.code ?? null })
    }
    steps.archived = archived
  } catch (error) {
    steps.cleanupFailure = { ok: false, error: errorText(error) }
  }

  const pass = steps.toolWait?.ok
    && steps.regions?.ok
    && steps.askDispatch?.ok
    && steps.askWaiting?.ok
    && steps.inbox?.ok
    && steps.answer?.ok
    && steps.afterAnswer?.ok
    && steps.workerContinued?.ok
    && steps.askSecond?.ok
    && steps.workerSurface?.ok
    && steps.parallel?.ok
    && steps.parallelSummary?.ok
    && steps.parallelCollect?.ok
    && steps.parallelTree?.ok
    && steps.askReport?.ok
    && steps.failureDispatches?.ok
    && steps.failureCollect?.ok
    && steps.failureSummary?.ok
    && steps.yieldDispatch?.ok
    && steps.yieldForeign?.ok
    && steps.yield?.ok
    && steps.waitingExpiry?.ok
  finish(pass ? 0 : 11)
}
