/**
 * M4 smoke: the boss side must LOOK, not wait to be told.
 *
 * Two phases, selected by BOSS_SMOKE_M4_PHASE and booted by test/run-m4-smoke.sh:
 *
 *   PHASE watchdog (pollSeconds: 3)
 *     1  a silent worker turns stalled by SILENCE, with no tool call involved
 *     2  a worker whose turn ENDED without a report turns failed immediately
 *        (basis ended-without-report, actor watchdog) -- not after stallMinutes
 *     3  a subtask whose session is gone turns failed (basis session-lost)
 *     4  boss_watch: baseline, an explicit timeout, and a change returned promptly
 *     5  the board mirrors it: boss:running -> boss:failed, execution summary filled,
 *        parent boss:progress=<settled>/<total>
 *     6  every assertion is read from the LEDGER FILE and the AUDIT FILE, never from
 *        boss_status, because a tool call could hide a missing watchdog
 *
 *   PHASE off (pollSeconds: 0)
 *     7  no timer: no poll and no state-change audit lines at all
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const name = 'boss-agent-m4-smoke'
export const inject = ['typertGateway', 'connection', 'tools']

const run = promisify(execFile)

const PHASE = process.env.BOSS_SMOKE_M4_PHASE ?? 'watchdog'
const SCRATCH = process.env.BOSS_SMOKE_ROOT ?? join(process.cwd(), '.smoke', 'm4')
const A = join(SCRATCH, 'a')
const C = join(SCRATCH, 'c')
const HOME = process.env.DSH_HOME ?? join(SCRATCH, 'home-' + PHASE)
const STORE = process.env.DSH_BOSS_AGENT_HOME ?? join(HOME, 'boss-agent')
const LEDGER = join(STORE, 'ledger.json')
const AUDIT = STORE
const WAIT_MS = Number(process.env.BOSS_SMOKE_WAIT_MS ?? 180000)
const RUN = Date.now().toString(36)
const KEY = suffix => 'bt-m4-' + suffix + '-' + RUN
const STARTED = Date.now()

const EXEC = {}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const errorText = error => (error instanceof Error ? error.name + ': ' + error.message : String(error))

async function git(args, cwd) {
  const result = await run('git', ['-C', cwd, ...args])
  return String(result.stdout)
}

async function prepareRepo(dir) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'inside'), { recursive: true })
  await writeFile(join(dir, 'README.md'), 'm4 smoke\n', 'utf8')
  await git(['init', '-b', 'main'], dir)
  await git(['add', '-A'], dir)
  await git(['-c', 'user.email=smoke@example.invalid', '-c', 'user.name=smoke', 'commit', '-m', 'baseline'], dir)
  return { dir, branch: (await git(['branch', '--show-current'], dir)).trim() }
}

/** The ledger as it is ON DISK: proof the watchdog wrote it, not a tool call. */
async function ledgerOf() {
  const text = await readFile(LEDGER, 'utf8')
  return JSON.parse(text)
}

async function subtaskOf(subtaskId) {
  const ledger = await ledgerOf()
  return ledger.subtasks?.[subtaskId]
}

/** Rewrite one field of the ledger straight away (test fixture: no plugin API for this). */
async function patchLedger(mutate) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const ledger = await ledgerOf()
    const before = JSON.stringify(ledger)
    mutate(ledger)
    const after = JSON.stringify(ledger)
    if (before === after) return false
    const temp = LEDGER + '.smoke-' + process.pid + '-' + attempt
    await writeFile(temp, after, 'utf8')
    await rename(temp, LEDGER)
    // Confirm the write survived a possible concurrent poll write.
    const check = await ledgerOf()
    if (JSON.stringify(check) === after) return true
    await sleep(300)
  }
  throw new Error('could not patch the ledger: a concurrent poll kept winning')
}

/** Parsed audit lines written since this run started. */
async function auditSince() {
  let files = []
  try {
    files = (await readdir(AUDIT)).filter(file => file.startsWith('audit-') && file.endsWith('.jsonl'))
  } catch {
    return { entries: [], parseErrors: [] }
  }
  const entries = []
  const parseErrors = []
  for (const file of files.sort()) {
    const text = await readFile(join(AUDIT, file), 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const entry = JSON.parse(line)
        if (typeof entry.ts !== 'string' || Date.parse(entry.ts) >= STARTED - 1000) entries.push(entry)
      } catch (error) {
        parseErrors.push({ file, line: line.slice(0, 140), error: errorText(error) })
      }
    }
  }
  return { entries, parseErrors }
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

export async function apply(ctx) {
  const report = { process: process.pid, phase: PHASE, home: HOME, scratch: SCRATCH, steps: {} }
  const finish = code => {
    process.stdout.write('[smoke] REPORT ' + JSON.stringify(report) + '\n')
    setTimeout(() => process.exit(code), 200)
  }
  const steps = report.steps
  const tools = ctx.get('tools')
  // The board row registers its tools slightly after ours, so wait for the whole
  // surface instead of sampling it once at activation.
  {
    const needed = ['boss_dispatch', 'boss_watch', 'boss_finish', 'boss_health', 'task_board_get', 'task_board_manage', 'workspace_guard_register']
    const deadline = Date.now() + 60000
    let present = []
    while (Date.now() < deadline) {
      present = needed.filter(name => tools?.get(name) !== undefined)
      if (present.length === needed.length) break
      await sleep(500)
    }
    steps.toolWait = { ok: present.length === needed.length, present, missing: needed.filter(name => !present.includes(name)) }
  }
  const dispatch = tools?.get('boss_dispatch')
  const watch = tools?.get('boss_watch')
  const cardGet = tools?.get('task_board_get')
  const cardManage = tools?.get('task_board_manage')
  if (!steps.toolWait.ok) {
    finish(10)
    return
  }
  const cardIds = []
  const track = result => {
    if (result?.cardId !== undefined) cardIds.push({ id: result.cardId, kind: 'child' })
    if (result?.parentCardId !== undefined) cardIds.push({ id: result.parentCardId, kind: 'parent' })
    return result
  }
  const cardOf = async cardId => (await cardGet.execute({ taskId: cardId }, EXEC))?.task
  const tagsOf = async cardId => ((await cardOf(cardId))?.tags ?? []).map(tag => tag.name)

  steps.sandboxes = { ok: true, a: await prepareRepo(A), c: await prepareRepo(C) }
  const register = tools.get('workspace_guard_register')
  const regA = await register.execute({ path: await realpath(A), title: 'boss m4 a' }, EXEC)
  const regC = await register.execute({ path: await realpath(C), title: 'boss m4 c' }, EXEC)
  steps.regions = { ok: regA?.ok === true && regC?.ok === true }

  try {

    if (PHASE === 'health') {
      // One live subtask first: it creates the ledger this phase corrupts, and it
      // gives the cycles something to scan (a scan of zero is not what we assert).
      track(await dispatch.execute({
        product: 'm4-health',
        taskKey: KEY('health'),
        taskTitle: '[boss-test] M4 巡检健康',
        goal: '先用 bash 执行 sleep 40，然后只回一句话：health-ok。不要调用 boss_report。',
        workspacePath: A,
      }, EXEC))
      await sleep(1500)
      // ---- a) cycles advance and EVERY cycle leaves a poll line ------------
      const first = await until(async () => {
        const h = await tools.get('boss_health').execute({}, EXEC)
        return (h?.cycles ?? 0) >= 2 ? { done: true, health: h } : { done: false, cycles: h?.cycles ?? null }
      }, 60000, 1000)
      const auditA = await auditSince()
      const pollsA = auditA.entries.filter(entry => entry.event === 'poll' && entry.actor === 'watchdog')
      steps.healthCycles = {
        ok: first.done === true
          && first.health?.watchdogStarted === true
          && first.health?.pollSeconds === 3
          && first.health?.restartSuspected === false
          && pollsA.length >= (first.health?.cycles ?? 0),
        cycles: first.health?.cycles ?? null,
        pollLines: pollsA.length,
        watchdogStarted: first.health?.watchdogStarted ?? null,
        restartSuspected: first.health?.restartSuspected ?? null,
        reasons: first.health?.restartReasons ?? null,
        stateFile: first.health?.stateFile ?? null,
        pollDetail: pollsA.slice(-1).map(entry => entry.detail),
      }

      // ---- b) a cycle that throws becomes a watchdog-error + lastError ----
      // Corruption cannot produce this: every layer the cycle touches swallows its
      // own errors (ledger read returns an empty document). So the smoke arms the
      // documented fault seam, which is what a real bug looks like from inside.
      const stateFile = first.health?.stateFile
      const hostModule = await import('../lib/index.js')
      hostModule.setWatchdogFault('m4 smoke: injected watchdog cycle failure')
      const raised = await until(async () => {
        const audit = await auditSince()
        const error = audit.entries.filter(entry => entry.event === 'watchdog-error').slice(-1)[0]
        return error === undefined ? { done: false } : { done: true, error }
      }, 40000, 1000)
      const brokenHealth = await tools.get('boss_health').execute({}, EXEC).catch(error => ({ ok: false, error: errorText(error) }))
      hostModule.setWatchdogFault(undefined)
      steps.healthError = {
        ok: raised.done === true
          && typeof raised.error?.detail?.error === 'string'
          && raised.error.detail.error.includes('injected watchdog cycle failure')
          && String(brokenHealth?.lastError ?? '').includes('injected watchdog cycle failure')
          && Array.isArray(raised.error?.detail?.stack),
        errorEvent: raised.error ?? null,
        healthWhileBroken: {
          watchdogStarted: brokenHealth?.watchdogStarted ?? null,
          lastError: brokenHealth?.lastError ?? null,
          ledgerError: brokenHealth?.ledgerError ?? null,
        },
      }
      // It must come back on its own once the ledger is readable again.
      const recovered = await until(async () => {
        const h = await tools.get('boss_health').execute({}, EXEC)
        return h?.lastError === undefined && (h?.cycles ?? 0) > (brokenHealth?.cycles ?? 0)
          ? { done: true, health: h }
          : { done: false, lastError: h?.lastError ?? null, cycles: h?.cycles ?? null }
      }, 60000, 1000)
      steps.healthRecovered = {
        ok: recovered.done === true && typeof stateFile === 'string',
        cycles: recovered.health?.cycles ?? null,
        lastError: recovered.health?.lastError ?? null,
      }
    } else if (PHASE === 'stale') {
      // ---- d) a live subtask + a stale last poll => restartSuspected -------
      const dispatched = track(await dispatch.execute({
        product: 'm4-stale',
        taskKey: KEY('stale'),
        taskTitle: '[boss-test] M4 陈旧状态',
        goal: '只回一句话：stale-ok。不要读文件、不要执行命令，也不要调用 boss_report。',
        workspacePath: A,
      }, EXEC))
      const store = process.env.DSH_BOSS_AGENT_HOME ?? join(HOME, 'boss-agent')
      const statePath = join(store, 'watchdog-state.json')
      // Pretend the last poll happened five and a half hours ago: with pollSeconds 3600
      // that is > 3x the interval, while the timer itself is alive (so the
      // watchdog-not-started rule cannot be what fires).
      const forged = {
        pid: process.pid,
        appliedAt: Date.now(),
        applyCount: 1,
        cycles: 7,
        lastPollAt: Date.now() - 20_000 * 1000,
        pollSeconds: 3600,
      }
      await writeFile(statePath, JSON.stringify(forged, null, 2), 'utf8')
      const health = await tools.get('boss_health').execute({}, EXEC)
      steps.restartSuspected = {
        ok: health?.watchdogStarted === true
          && health?.pollSeconds === 3600
          && health?.nonTerminalSubtasks >= 1
          && health?.restartSuspected === true
          && (health?.restartReasons ?? []).some(reason => reason.startsWith('poll-overdue')),
        watchdogStarted: health?.watchdogStarted ?? null,
        pollSeconds: health?.pollSeconds ?? null,
        nonTerminalSubtasks: health?.nonTerminalSubtasks ?? null,
        lastPollAgoMs: health?.lastPollAgoMs ?? null,
        restartSuspected: health?.restartSuspected ?? null,
        restartReasons: health?.restartReasons ?? null,
        dispatched: dispatched?.subtaskId ?? null,
      }
    } else if (PHASE === 'off') {
      // ---- 7) pollSeconds: 0 must mean NO timer at all ----------------------
      track(await dispatch.execute({
        product: 'm4-off',
        taskKey: KEY('off'),
        taskTitle: '[boss-test] M4 关闭巡检',
        goal: '只回一句话：off-ok。不要读文件、不要执行命令。',
        workspacePath: A,
      }, EXEC))
      // Long enough for several cycles at the configured 30s-free interval, and long
      // enough that a running timer would certainly have written something.
      // First call establishes the baseline (by design), the second one waits.
      await watch.execute({ taskKey: KEY('off'), timeoutMs: 5000 }, EXEC).catch(() => undefined)
      const watched = await watch.execute({ taskKey: KEY('off'), timeoutMs: 12000 }, EXEC).catch(() => undefined)
      const audit = await auditSince()
      // boss_watch runs the SAME judgement pass by design, so poll lines exist as
      // soon as it is called. What must be absent with pollSeconds: 0 is the TIMER:
      // its actor is 'watchdog' and nothing else uses it.
      const watchdogPolls = audit.entries.filter(entry => entry.event === 'poll' && entry.actor === 'watchdog')
      const watchdogChanges = audit.entries.filter(entry => entry.event === 'state-change' && entry.actor === 'watchdog')
      steps.timerOff = {
        ok: watchdogPolls.length === 0 && watchdogChanges.length === 0,
        watchdogPollLines: watchdogPolls.length,
        watchdogStateChangeLines: watchdogChanges.length,
        allPollLines: audit.entries.filter(entry => entry.event === 'poll').length,
        watchTimedOut: watched?.timedOut ?? null,
        watchChanges: (watched?.changes ?? []).length,
        auditLines: audit.entries.length,
        parseErrors: audit.parseErrors,
        note: 'with the timer off the judgement still runs inside tool calls (actor boss_watch), but no watchdog cycle ever fires',
      }
    } else {
      // ---- 1) silence -> stalled, with nobody calling a tool ---------------
      const silent = track(await dispatch.execute({
        product: 'm4-silent',
        taskKey: KEY('watch'),
        taskTitle: '[boss-test] M4 静默停滞',
        goal: '先用 bash 执行一条命令 sleep 45（等它真的跑完），然后只回一句话：slept。不要调用 boss_report。',
        workspacePath: A,
      }, EXEC))
      steps.silentDispatch = { ok: silent?.ok === true, subtaskId: silent?.subtaskId ?? null, cardId: silent?.cardId ?? null }
      const silentStalled = await until(async () => {
        const record = await subtaskOf(silent.subtaskId)
        return record?.state === 'stalled' ? { done: true, record } : { done: false, state: record?.state ?? null }
      }, 60000, 1000)
      const silentAudit = await auditSince()
      const silentChange = silentAudit.entries.find(entry => entry.event === 'state-change' && entry.subtaskId === silent.subtaskId)
      steps.silentStalled = {
        ok: silentStalled.done === true
          && silentChange?.detail?.basis === 'silent'
          && silentChange?.actor === 'watchdog',
        state: silentStalled.record?.state ?? silentStalled.state ?? null,
        basis: silentChange?.detail?.basis ?? null,
        actor: silentChange?.actor ?? null,
        reason: silentChange?.detail?.reason ?? null,
      }

      // ---- 2) ended-without-report -> failed immediately --------------------
      const noreport = track(await dispatch.execute({
        product: 'm4-noreport',
        taskKey: KEY('watch'),
        taskTitle: '[boss-test] M4 回合结束未回报',
        goal: '只回一句话：done-now。不要输出 JSON 代码块，不要调用 boss_report，不要执行命令。',
        workspacePath: C,
      }, EXEC))
      steps.noreportDispatch = { ok: noreport?.ok === true, subtaskId: noreport?.subtaskId ?? null, cardId: noreport?.cardId ?? null }
      // The projection must say running before it says failed.
      const running = await until(async () => {
        const tags = await tagsOf(noreport.cardId)
        return tags.includes('boss:running') ? { done: true, tags } : { done: false, tags }
      }, 30000, 500)
      steps.cardRunning = { ok: running.done === true, tags: running.tags ?? null }

      const failed = await until(async () => {
        const record = await subtaskOf(noreport.subtaskId)
        return record?.state === 'failed' ? { done: true, record } : { done: false, state: record?.state ?? null }
      }, 90000, 1000)
      const failAudit = await auditSince()
      const failChange = failAudit.entries.find(entry => entry.event === 'state-change'
        && entry.subtaskId === noreport.subtaskId
        && entry.detail?.basis === 'ended-without-report')
      steps.endedWithoutReport = {
        ok: failed.done === true
          && typeof failed.record?.result?.reason === 'string'
          && failed.record.result.reason.includes('ended-without-report')
          && failChange?.actor === 'watchdog',
        state: failed.record?.state ?? failed.state ?? null,
        reason: failed.record?.result?.reason ?? null,
        actor: failChange?.actor ?? null,
        basis: failChange?.detail?.basis ?? null,
        // The point: this happened well before stallMinutes would have mattered.
        waitedMs: failChange === undefined ? null : Date.parse(failChange.ts) - STARTED,
      }

      // ---- 5) the board mirrors the ledger --------------------------------
      const failedTags = await until(async () => {
        const tags = await tagsOf(noreport.cardId)
        return tags.includes('boss:failed') ? { done: true, tags } : { done: false, tags }
      }, 30000, 500)
      const noreportCard = await cardOf(noreport.cardId)
      const executions = noreportCard?.executions ?? []
      // The board keeps the text of a settled failure in execution.error (its own
      // name for it); the point of the assertion is that it is NOT empty.
      const summaryText = executions.map(item => String(item.error ?? item.summary ?? '')).join(' | ')
      const parentTags = await tagsOf(noreport.parentCardId)
      const ledgerNow = await ledgerOf()
      const taskIds = Object.entries(ledgerNow.subtasks ?? {}).filter(([, record]) => record?.taskKey === KEY('watch')).map(([id]) => id)
      const settledCount = taskIds.filter(id => ['done', 'failed', 'blocked', 'yielded'].includes(ledgerNow.subtasks[id]?.state)).length
      steps.cardFailed = {
        ok: failedTags.done === true
          && summaryText.includes('ended-without-report')
          && parentTags.some(name => name === 'boss:progress=' + settledCount + '/' + taskIds.length),
        childTags: failedTags.tags ?? null,
        parentTags,
        expectedProgress: 'boss:progress=' + settledCount + '/' + taskIds.length,
        executionFailureTexts: executions.map(item => item.error ?? item.summary ?? null),
        executionResults: executions.map(item => item.result ?? null),
      }

      // ---- 3) session-lost -------------------------------------------------
      // Point an ALREADY judged-but-not-terminal record at a session that does not
      // exist: the next cycle must fail it, immediately and by name.
      const patched = await patchLedger(ledger => {
        const record = ledger.subtasks[silent.subtaskId]
        if (record === undefined) throw new Error('silent subtask vanished from the ledger')
        record.sessionId = 'session-00000000-0000-4000-8000-000000000000'
        record.state = 'running'
      })
      const lost = await until(async () => {
        const record = await subtaskOf(silent.subtaskId)
        return record?.state === 'failed' ? { done: true, record } : { done: false, state: record?.state ?? null }
      }, 60000, 1000)
      const lostAudit = await auditSince()
      const lostChange = lostAudit.entries.find(entry => entry.event === 'state-change'
        && entry.subtaskId === silent.subtaskId
        && entry.detail?.basis === 'session-lost')
      steps.sessionLost = {
        ok: patched === true
          && lost.done === true
          && String(lost.record?.result?.reason ?? '').includes('session-lost')
          && lostChange?.actor === 'watchdog',
        state: lost.record?.state ?? lost.state ?? null,
        reason: lost.record?.result?.reason ?? null,
        basis: lostChange?.detail?.basis ?? null,
      }

      // ---- 4) boss_watch: baseline, timeout, then a change -----------------
      const baselineWatch = await watch.execute({ taskKey: KEY('watch'), timeoutMs: 5000 }, EXEC)
      const quiet = await watch.execute({ taskKey: KEY('watch'), timeoutMs: 4000 }, EXEC)
      steps.watchBaseline = { ok: baselineWatch?.baseline === true, result: baselineWatch }
      steps.watchTimeout = {
        ok: quiet?.timedOut === true && (quiet?.changes ?? []).length === 0 && quiet?.baseline !== true,
        result: { timedOut: quiet?.timedOut ?? null, changes: (quiet?.changes ?? []).length, waitedMs: quiet?.waitedMs ?? null },
      }
      // Wait for a change that is caused by ANOTHER tool: a new subtask appearing.
      const pending = watch.execute({ taskKey: KEY('watch'), timeoutMs: 25000 }, EXEC)
      await sleep(3000)
      const extra = track(await dispatch.execute({
        product: 'm4-extra',
        taskKey: KEY('watch'),
        goal: '只回一句话：extra-ok。不要读文件、不要执行命令。',
        workspacePath: C,
      }, EXEC))
      const woke = await pending
      const added = (woke?.changes ?? []).find(change => change.kind === 'added' && change.subtaskId === extra?.subtaskId)
      steps.watchChange = {
        ok: woke?.timedOut === false && added !== undefined && (woke?.waitedMs ?? 99999) < 20000,
        changes: woke?.changes ?? null,
        waitedMs: woke?.waitedMs ?? null,
        extraSubtask: extra?.subtaskId ?? null,
      }

      // ---- 6) audit hygiene ------------------------------------------------
      const audit = await auditSince()
      const events = [...new Set(audit.entries.map(entry => entry.event))].sort()
      const polls = audit.entries.filter(entry => entry.event === 'poll')
      const changes = audit.entries.filter(entry => entry.event === 'state-change')
      const watches = audit.entries.filter(entry => entry.event === 'watch')
      steps.audit = {
        ok: audit.parseErrors.length === 0
          && ['poll', 'state-change', 'watch', 'dispatch'].every(name => events.includes(name))
          && polls.every(entry => typeof entry.detail?.scanned === 'number' && typeof entry.detail?.changed === 'number')
          && changes.every(entry => typeof entry.detail?.basis === 'string' && typeof entry.detail?.from === 'string'),
        events,
        pollLines: polls.length,
        stateChangeLines: changes.length,
        watchLines: watches.length,
        parseErrors: audit.parseErrors,
        samplePoll: polls.slice(-1),
        sampleChange: changes.slice(-2),
      }

      // Tidy: cancel the long sleep so the process can exit cleanly.
      const close = tools?.get('boss_close')
      for (const id of [silent.subtaskId, noreport.subtaskId, extra?.subtaskId].filter(value => typeof value === 'string')) {
        await close?.execute({ subtaskId: id, archive: false }, EXEC).catch(() => undefined)
      }
    }
  } catch (error) {
    steps.failure = { ok: false, error: errorText(error) }
  }

  try {
    const archived = []
    for (const entry of cardIds) {
      const value = await cardManage.execute({ taskId: entry.id, action: 'archive' }, EXEC)
      archived.push({ id: entry.id, kind: entry.kind, ok: value?.ok === true })
    }
    steps.archived = archived
  } catch (error) {
    steps.cleanupFailure = { ok: false, error: errorText(error) }
  }

  const phaseOk = PHASE === 'health'
    ? steps.healthCycles?.ok === true && steps.healthError?.ok === true && steps.healthRecovered?.ok === true
    : PHASE === 'stale'
      ? steps.restartSuspected?.ok === true
      : PHASE === 'off'
        ? steps.timerOff?.ok === true
        : steps.silentDispatch?.ok === true && steps.silentStalled?.ok === true
          && steps.noreportDispatch?.ok === true && steps.cardRunning?.ok === true && steps.endedWithoutReport?.ok === true
          && steps.cardFailed?.ok === true && steps.sessionLost?.ok === true
          && steps.watchBaseline?.ok === true && steps.watchTimeout?.ok === true && steps.watchChange?.ok === true
          && steps.audit?.ok === true
  const pass = steps.toolWait?.ok === true && phaseOk
  finish(pass ? 0 : 11)
}
