/**
 * M3 capability smoke. Two phases, one file, selected by BOSS_SMOKE_M3_PHASE and
 * booted accordingly by test/run-m3-smoke.sh:
 *
 *   PHASE A (fallback: "none")
 *     1  a normal dispatch reports mode:"session" and really owns a session
 *     2  a gateway that throws service-unavailable degrades to the board at
 *        dispatch time: mode:"board-fallback" plus a warning, no pretending
 *     3  boss_finish refuses while a subtask is still moving (not-ready + list)
 *     4  inbox puts a question left open on a REPORTED subtask into settledOpen
 *     5  boss_finish then settles the parent card (task_board_get before/after)
 *     6  the audit file exists, and every line parses
 *
 *   PHASE B (fallback: "board")
 *     1  the dispatch goes straight to the board channel: mode:"board-fallback",
 *        sessionId:"", and the card -- not this plugin -- owns the run
 *     2  status/collect read the CARD and say so
 *     3  boss_finish settles the parent once the card is terminal
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const name = 'boss-agent-m3-smoke'
export const inject = ['typertGateway', 'connection', 'tools']

const run = promisify(execFile)

const PHASE = process.env.BOSS_SMOKE_M3_PHASE ?? 'session'
const SCRATCH = process.env.BOSS_SMOKE_ROOT ?? join(process.cwd(), '.smoke', 'm3')
const A = join(SCRATCH, 'a')
const C = join(SCRATCH, 'c')
const HOME = process.env.DSH_HOME ?? join(SCRATCH, 'home-' + PHASE)
const WAIT_MS = Number(process.env.BOSS_SMOKE_WAIT_MS ?? 240000)
const RUN = Date.now().toString(36)
const KEY = suffix => 'bt-m3-' + suffix + '-' + RUN

const EXEC = {}

function errorText(error) {
  return error instanceof Error ? error.name + ': ' + error.message : String(error)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function git(args, cwd) {
  const result = await run('git', ['-C', cwd, ...args])
  return String(result.stdout)
}

async function prepareRepo(dir) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'inside'), { recursive: true })
  await writeFile(join(dir, 'README.md'), 'm3 smoke\n', 'utf8')
  await git(['init', '-b', 'main'], dir)
  await git(['add', '-A'], dir)
  await git(['-c', 'user.email=smoke@example.invalid', '-c', 'user.name=smoke', 'commit', '-m', 'baseline'], dir)
  return { dir, branch: (await git(['branch', '--show-current'], dir)).trim() }
}

async function boardCard(getTool, cardId) {
  const value = await getTool.execute({ taskId: cardId }, EXEC)
  return value?.task
}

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

/** Every audit line of this run, parsed. Non-parsing lines are reported, not thrown. */
async function readAudit(dir) {
  let files = []
  try {
    files = (await readdir(dir)).filter(file => file.startsWith('audit-') && file.endsWith('.jsonl'))
  } catch (error) {
    return { files: [], entries: [], parseErrors: [{ file: '-', error: errorText(error) }] }
  }
  const entries = []
  const parseErrors = []
  for (const file of files.sort()) {
    const text = await readFile(join(dir, file), 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        entries.push(JSON.parse(line))
      } catch (error) {
        parseErrors.push({ file, line: line.slice(0, 160), error: errorText(error) })
      }
    }
  }
  return { files: files.sort(), entries, parseErrors }
}

export async function apply(ctx) {
  const report = { process: process.pid, phase: PHASE, home: HOME, scratch: SCRATCH, steps: {} }
  const finish = code => {
    process.stdout.write('[smoke] REPORT ' + JSON.stringify(report) + '\n')
    setTimeout(() => process.exit(code), 200)
  }
  const steps = report.steps
  const tools = ctx.get('tools')

  steps.toolWait = await waitForTools(tools, [
    'boss_dispatch', 'boss_status', 'boss_collect', 'boss_close',
    'boss_answer', 'boss_inbox', 'boss_summary', 'boss_finish',
    'task_board_get', 'task_board_manage', 'task_board_run', 'workspace_guard_register',
  ], 60000)
  const dispatch = tools?.get('boss_dispatch')
  const status = tools?.get('boss_status')
  const collect = tools?.get('boss_collect')
  const close = tools?.get('boss_close')
  const inboxTool = tools?.get('boss_inbox')
  const summaryTool = tools?.get('boss_summary')
  const finishTool = tools?.get('boss_finish')
  const cardGet = tools?.get('task_board_get')
  const cardManage = tools?.get('task_board_manage')
  steps.newTools = {
    ok: steps.toolWait.ok,
    present: ['boss_answer', 'boss_inbox', 'boss_summary', 'boss_finish'].filter(n => tools?.get(n) !== undefined),
  }
  if (!steps.toolWait.ok) {
    finish(10)
    return
  }

  const gateway = new (await import('../lib/gateway.js')).BossGateway(ctx.typertGateway, ctx.connection.createPeer({ principal: { kind: 'owner' } }))
  steps.sandboxes = { ok: true, a: await prepareRepo(A), c: await prepareRepo(C) }
  const register = tools.get('workspace_guard_register')
  const regA = await register.execute({ path: await realpath(A), title: 'boss m3 a' }, EXEC)
  const regC = await register.execute({ path: await realpath(C), title: 'boss m3 c' }, EXEC)
  steps.regions = { ok: regA?.ok === true && regC?.ok === true, a: regA?.workspaceId ?? null, c: regC?.workspaceId ?? null }

  const cardIds = []
  const track = result => {
    if (result?.cardId !== undefined) cardIds.push({ id: result.cardId, kind: 'child' })
    if (result?.parentCardId !== undefined) cardIds.push({ id: result.parentCardId, kind: 'parent' })
    return result
  }

  if (PHASE === 'board') {
    // ===== PHASE B: the board is the execution channel by configuration =====
    try {
      const run1 = track(await dispatch.execute({
        product: 'm3-board',
        taskKey: KEY('board'),
        taskTitle: '[boss-test] M3 板载通道',
        goal: '只回一句话：board-mode-ok。不要读文件、不要执行命令。',
        workspacePath: C,
      }, EXEC))
      steps.boardDispatch = {
        ok: run1?.ok === true && run1?.mode === 'board-fallback' && run1?.sessionId === '',
        mode: run1?.mode ?? null,
        sessionId: run1?.sessionId ?? null,
        cardId: run1?.cardId ?? null,
        warning: run1?.warning ?? null,
        subtaskId: run1?.subtaskId ?? null,
      }

      // The card must carry the BOARD's own execution (its own sessionId), and this
      // plugin must not have created one.
      // The board creates the run first and its session a moment later, so wait
      // for an execution that actually names the session the board opened.
      const cardAfterRun = await until(async () => {
        const card = await boardCard(cardGet, run1.cardId)
        const executions = card?.executions ?? []
        const owned = executions.some(item => typeof item?.sessionId === 'string' && item.sessionId !== '')
        const terminal = card?.status === 'done' || card?.status === 'failed'
        return owned || terminal ? { done: true, card } : { done: false, status: card?.status ?? null }
      }, WAIT_MS, 2000)
      const card = cardAfterRun.card
      steps.boardCard = {
        ok: (card?.executions ?? []).length >= 1
          && (card?.executions ?? []).some(item => typeof item.sessionId === 'string' && item.sessionId !== ''),
        status: card?.status ?? null,
        executions: (card?.executions ?? []).map(item => ({ sessionId: item.sessionId ?? null, initiatedBy: item.initiatedBy ?? null, result: item.result ?? null })),
      }

      const statusView = await status.execute({ subtaskId: run1.subtaskId }, EXEC)
      const row = statusView?.subtasks?.[0]
      steps.boardStatus = {
        ok: row?.mode === 'board-fallback' && row?.lastOutput === '' && typeof row?.cardStatus === 'string',
        mode: row?.mode ?? null,
        state: row?.state ?? null,
        cardStatus: row?.cardStatus ?? null,
        lastOutput: row?.lastOutput ?? null,
        note: row?.note ?? null,
      }
      const collected = await collect.execute({ subtaskId: run1.subtaskId }, EXEC)
      steps.boardCollect = {
        ok: collected?.mode === 'board-fallback' && collected?.report === undefined,
        mode: collected?.mode ?? null,
        state: collected?.state ?? null,
        cardStatus: collected?.cardStatus ?? null,
        hasReport: collected?.report !== undefined,
        note: collected?.note ?? null,
      }
      // Wait for the board to reach a terminal column, then close the task out.
      const settled = await until(async () => {
        const view = await summaryTool.execute({ taskKey: KEY('board') }, EXEC)
        return view?.readyToClose === true ? { done: true, view } : { done: false, counts: view?.counts ?? null }
      }, WAIT_MS, 3000)
      steps.boardSummaryReady = { ok: settled.done === true, counts: settled.view?.counts ?? null, readyToClose: settled.view?.readyToClose ?? null }
      const parentBefore = run1?.parentCardId === undefined ? undefined : await boardCard(cardGet, run1.parentCardId)
      const finished = await finishTool.execute({ taskKey: KEY('board'), summary: 'M3 板载通道冒烟' }, EXEC)
      const parentAfter = run1?.parentCardId === undefined ? undefined : await boardCard(cardGet, run1.parentCardId)
      steps.boardFinish = {
        ok: finished?.ok === true && finished?.did?.parentCardSettled === true
          && parentAfter?.status === 'done'
          && parentBefore?.status !== 'done',
        result: finished,
        parentBefore: parentBefore?.status ?? null,
        parentAfter: parentAfter?.status ?? null,
      }
    } catch (error) {
      steps.boardFailure = { ok: false, error: errorText(error) }
    }
  } else {
    // ===== PHASE A: session channel, then a dead gateway ====================
    try {
      const sessionRun = track(await dispatch.execute({
        product: 'm3-session',
        taskKey: KEY('session'),
        taskTitle: '[boss-test] M3 会话通道',
        goal: '只回一句话：session-mode-ok。不要读文件、不要执行命令。',
        workspacePath: A,
      }, EXEC))
      steps.sessionDispatch = {
        ok: sessionRun?.ok === true && sessionRun?.mode === 'session'
          && typeof sessionRun?.sessionId === 'string' && sessionRun.sessionId !== '',
        mode: sessionRun?.mode ?? null,
        sessionId: sessionRun?.sessionId ?? null,
        subtaskId: sessionRun?.subtaskId ?? null,
      }

      // Free workspace A again: a finished turn still counts as activity for a
      // moment, and the blocker below must not be refused as workspace-occupied.
      await close.execute({ subtaskId: sessionRun.subtaskId, archive: false }, EXEC).catch(() => undefined)

      // A gateway that dies at dispatch time must degrade, not explode: the plugin
      // switches to the board channel and says so.
      const originalInvoke = ctx.typertGateway.invoke.bind(ctx.typertGateway)
      const originalStream = ctx.typertGateway.stream.bind(ctx.typertGateway)
      const dead = error => Object.assign(error, { code: 'gateway/service-unavailable' })
      ctx.typertGateway.invoke = async () => { throw dead(new Error('gateway unavailable (M3 smoke injection)')) }
      ctx.typertGateway.stream = async () => { throw dead(new Error('gateway unavailable (M3 smoke injection)')) }
      let degraded
      try {
        degraded = track(await dispatch.execute({
          product: 'm3-degraded',
          taskKey: KEY('degraded'),
          taskTitle: '[boss-test] M3 网关不可用降级',
          goal: '只回一句话：degraded-ok。不要读文件、不要执行命令。',
          workspacePath: C,
        }, EXEC))
      } finally {
        ctx.typertGateway.invoke = originalInvoke
        ctx.typertGateway.stream = originalStream
      }
      steps.degradedDispatch = {
        ok: degraded?.ok === true && degraded?.mode === 'board-fallback' && degraded?.sessionId === ''
          && typeof degraded?.warning === 'string' && /gateway-unavailable/u.test(degraded.warning),
        mode: degraded?.mode ?? null,
        sessionId: degraded?.sessionId ?? null,
        warning: degraded?.warning ?? null,
        cardId: degraded?.cardId ?? null,
        subtaskId: degraded?.subtaskId ?? null,
      }
      // The session channel must NOT have been used for it: no session id anywhere.
      steps.degradedNoSession = { ok: (degraded?.sessionId ?? 'x') === '', sessionId: degraded?.sessionId ?? null }

      // ---- boss_finish refuses while something is still moving ------------
      const blocker = track(await dispatch.execute({
        product: 'm3-blocker',
        taskKey: KEY('finish'),
        taskTitle: '[boss-test] M3 收尾判定',
        goal: '先用 bash 执行一条命令 sleep 25（等它真的跑完），然后调用 boss_report 交回结果：summary 写「blocker 完成」，其余字段给空数组。不要做别的事。',
        workspacePath: A,
      }, EXEC))
      // ---- a worker that asks, then reports: the question outlives the subtask --
      // This step depends on a model actually choosing to call boss_ask_parent, and
      // models sometimes skip it. Two attempts keep the regression honest (it still
      // proves the real channel) without turning a sampling flake into a red build.
      const askers = []
      let askerQuestion = null
      for (let attempt = 1; attempt <= 2 && askerQuestion === null; attempt += 1) {
        const campaign = track(await dispatch.execute({
          product: 'm3-asker',
          taskKey: KEY('finish'),
          goal: '总共只做两步，第一步必须是工具调用 boss_ask_parent：question 写「M3-Q1-第' + attempt + '次: 收尾判定要用哪条规则？」，context 写「M3 冒烟：验证 settledOpen」。第二步调用 boss_report：summary 写「M3 已提问并回报」，其余字段给空数组。不要做别的事，不要写文件。',
          workspacePath: C,
        }, EXEC))
        if (campaign?.ok !== true) break
        askers.push(campaign)
        await until(async () => {
          const view = await status.execute({ subtaskId: campaign.subtaskId }, EXEC)
          const state = view?.subtasks?.[0]?.state
          return state === 'done' || state === 'failed' || state === 'waiting_answer' ? { done: true, state } : { done: false, state: state ?? null }
        }, WAIT_MS, 2000)
        const probe = await inboxTool.execute({}, EXEC)
        askerQuestion = (probe?.settledOpen ?? []).find(row => row.subtaskId === campaign.subtaskId) ?? null
      }
      const asker = askers[askers.length - 1]
      steps.finishDispatches = {
        ok: blocker?.ok === true && asker?.ok === true,
        blocker: blocker?.subtaskId ?? null,
        asker: asker?.subtaskId ?? null,
        attempts: askers.length,
        asked: askerQuestion !== null,
      }
      const refused = await finishTool.execute({ taskKey: KEY('finish') }, EXEC)
      steps.finishRefused = {
        ok: refused?.ok === false && refused?.code === 'not-ready'
          && Array.isArray(refused?.blocking) && refused.blocking.length >= 1,
        result: refused,
      }

      let inbox = await inboxTool.execute({}, EXEC)
      const mine = row => askers.some(entry => entry.subtaskId === row?.subtaskId)
      let settledRow = (inbox?.settledOpen ?? []).find(mine) ?? null
      let closedToSettle = null
      if (settledRow === null && askers.length > 0) {
        // The worker asked and is still WAITING (the normal shape). Close it, so the
        // question is left behind on a SETTLED subtask -- exactly the case that used
        // to be swallowed silently.
        const target = askers[askers.length - 1]
        const closed = await close.execute({ subtaskId: target.subtaskId, archive: false }, EXEC)
        closedToSettle = closed?.ok === true
        inbox = await inboxTool.execute({}, EXEC)
        settledRow = (inbox?.settledOpen ?? []).find(mine) ?? null
      }
      steps.inboxSettledOpen = {
        ok: settledRow !== null
          && (inbox?.settledOpenCount ?? 0) >= 1
          && settledRow.blocksScheduling === false
          && typeof settledRow.question === 'string' && settledRow.question !== '',
        settledOpenCount: inbox?.settledOpenCount ?? null,
        row: settledRow,
        closedToSettle,
        waitingCount: inbox?.count ?? null,
        note: inbox?.note ?? null,
      }

      // Read the degraded card the board owns: board-mode collect must say so
      // and must not invent a report (this also leaves a collect audit line).
      const degradedCollected = degraded?.subtaskId === undefined
        ? undefined
        : await collect.execute({ subtaskId: degraded.subtaskId }, EXEC)
      steps.degradedCollect = {
        ok: degradedCollected?.mode === 'board-fallback' && degradedCollected?.report === undefined,
        mode: degradedCollected?.mode ?? null,
        state: degradedCollected?.state ?? null,
        cardStatus: degradedCollected?.cardStatus ?? null,
      }

      // The blocker finishes on its own (it reports after the sleep): the task
      // must then be closable WITHOUT a failed subtask, so boss_finish records
      // succeeded and the parent really lands in done.
      const blockerSettled = await until(async () => {
        const view = await status.execute({ subtaskId: blocker.subtaskId }, EXEC)
        const state = view?.subtasks?.[0]?.state
        return state === 'done' || state === 'failed' ? { done: true, state } : { done: false, state: state ?? null }
      }, WAIT_MS, 3000)
      steps.blockerSettled = { ok: blockerSettled.state === 'done', state: blockerSettled.state ?? null }
      const parentBefore = asker?.parentCardId === undefined ? undefined : await boardCard(cardGet, asker.parentCardId)
      const ready = await until(async () => {
        const view = await summaryTool.execute({ taskKey: KEY('finish') }, EXEC)
        return view?.readyToClose === true ? { done: true, view } : { done: false, counts: view?.counts ?? null }
      }, WAIT_MS, 2000)
      steps.finishReady = { ok: ready.done === true, counts: ready.view?.counts ?? null }
      const finished = await finishTool.execute({ taskKey: KEY('finish'), summary: 'M3 收尾冒烟：两子任务，一个让位失败项为零' }, EXEC)
      const parentAfter = asker?.parentCardId === undefined ? undefined : await boardCard(cardGet, asker.parentCardId)
      steps.finishDone = {
        // The parent's column follows the recorded outcome: succeeded -> done,
        // failed -> failed. Asserting exactly that keeps the two honest.
        ok: finished?.ok === true && finished?.did?.parentCardSettled === true
          && parentBefore?.status !== 'done' && parentBefore?.status !== 'failed'
          && parentAfter?.status === (finished?.outcome === 'succeeded' ? 'done' : 'failed'),
        result: finished,
        parentBefore: parentBefore?.status ?? null,
        parentAfter: parentAfter?.status ?? null,
        executions: (parentAfter?.executions ?? []).map(item => ({ initiatedBy: item.initiatedBy, external: item.external === true, result: item.result ?? null })),
      }
      // Closing the session-only subtask keeps us tidy.
      await close.execute({ subtaskId: sessionRun.subtaskId, archive: false }, EXEC).catch(() => undefined)
    } catch (error) {
      steps.sessionFailure = { ok: false, error: errorText(error) }
    }
  }

  // ---- audit --------------------------------------------------------------
  try {
    const audit = await readAudit(process.env.DSH_BOSS_AGENT_HOME ?? join(homedir(), '.dsh', 'boss-agent'))
    const events = [...new Set(audit.entries.map(entry => entry.event))].sort()
    const withSubtask = audit.entries.filter(entry => typeof entry.subtaskId === 'string')
    const required = PHASE === 'board'
      ? ['dispatch', 'finish']
      : ['dispatch', 'report', 'ask', 'close', 'finish', 'fallback', 'collect']
    steps.audit = {
      ok: audit.parseErrors.length === 0
        && audit.entries.length > 0
        && required.every(name => events.includes(name))
        && withSubtask.length > 0
        && audit.entries.every(entry => typeof entry.ts === 'string' && typeof entry.event === 'string'),
      files: audit.files,
      lines: audit.entries.length,
      events,
      required,
      missing: required.filter(name => !events.includes(name)),
      parseErrors: audit.parseErrors,
      sample: audit.entries.slice(-3),
    }
  } catch (error) {
    steps.auditFailure = { ok: false, error: errorText(error) }
  }

  // ---- cleanup: archive every test card -----------------------------------
  try {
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
    && (PHASE === 'board'
      ? steps.boardDispatch?.ok && steps.boardCard?.ok && steps.boardStatus?.ok
        && steps.boardCollect?.ok && steps.boardSummaryReady?.ok && steps.boardFinish?.ok
      : steps.sessionDispatch?.ok && steps.degradedDispatch?.ok && steps.degradedNoSession?.ok
        && steps.finishDispatches?.ok && steps.finishRefused?.ok && steps.inboxSettledOpen?.ok
        && steps.degradedCollect?.ok
        && steps.blockerSettled?.ok && steps.finishReady?.ok && steps.finishDone?.ok)
    && steps.audit?.ok
  finish(pass ? 0 : 11)
}
