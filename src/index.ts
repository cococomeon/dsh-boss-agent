/**
 * dsh-boss-agent (M1): let one "boss" session dispatch work into ANOTHER
 * workspace, mirror it onto the task board, judge it against a baseline, and
 * reclaim the session when it is done.
 *
 * The plugin registers four tools (boss_dispatch / boss_status / boss_collect /
 * boss_close), keeps its ledger at ~/.dsh/boss-agent/ledger.json plus audit
 * files beside it, drives other workspaces through the in-process
 * TypertGateway exactly as dsh-task-board's HostExecutionRunner does (see
 * src/gateway.ts), and owns two agent presets (`boss`, `boss-worker`).
 *
 * @module dsh-boss-agent
 */
import { join } from 'node:path'
import type { BossAgentConfig } from './config.ts'
import { readSwitch } from './config.ts'
import { defaultAuditDir, defaultLedgerPath, writeAuditFile } from './ledger.ts'
import { BossGateway, type GatewayFace, type GatewayPeer } from './gateway.ts'
import { BoardBridge, type ToolRegistryFace } from './board.ts'
import { buildBossTools, type BossToolDeps } from './tools.ts'
import { WORKER_PRESET_ID, registerBossPresets, type PresetRegistryFace, type PresetReport } from './presets.ts'
import { ensureWatchdog, startWatchdog } from './watchdog.ts'

/** Cordis plugin name. */
export const name = '@linxin666/dsh-boss-agent'

/**
 * The tool registry is injected: a row that mounts before the registry must
 * wait for it rather than register into nothing. Every other service is
 * resolved lazily, so a deployment without them still mounts this row.
 */
export const inject = ['tools']

/** The agent-tool registry face this plugin registers into. */
interface ToolRegistry extends ToolRegistryFace {
  register(definition: unknown): () => void
}

/** The narrow plugin context this module touches. */
interface PluginContext {
  get(name: string): unknown
  provide?(name: string, value: unknown): () => void
  effect?(callback: () => () => void): unknown
  inject?(names: readonly string[], callback: (scoped: unknown) => unknown): unknown
}

/** Read one service without asserting its presence. */
function service<T>(ctx: PluginContext, serviceName: string): T | undefined {
  try {
    const value = ctx.get(serviceName)
    return value === undefined ? undefined : value as T
  } catch {
    return undefined
  }
}

/** The connection service face that mints a Peer. */
interface ConnectionFace {
  createPeer(options: { principal: { kind: 'owner' } }): GatewayPeer
}

/**
 * Mount the boss agent row.
 * @param ctx - the plugin context.
 * @param config - the row's configuration (see src/config.ts).
 */
export function apply(ctx: PluginContext, config?: BossAgentConfig): void {
  // One Peer for the row's lifetime: a Peer is a live scope, so minting one per
  // call would leak one per Remote call (dsh-task-board mints it once for the
  // same reason). Resolved on first use because the connection row may mount
  // after this one in a composed profile.
  let peer: GatewayPeer | undefined
  let peerAttempted = false
  const currentPeer = (): GatewayPeer | undefined => {
    if (peerAttempted) return peer
    peerAttempted = true
    const connection = service<ConnectionFace>(ctx, 'connection')
    if (connection !== undefined && typeof connection.createPeer === 'function') {
      peer = connection.createPeer({ principal: { kind: 'owner' } })
    }
    return peer
  }

  const gateway = (): BossGateway => {
    const face = service<GatewayFace>(ctx, 'typertGateway')
    if (face === undefined || typeof face.invoke !== 'function') {
      throw new Error('the typertGateway service is not available in this deployment; boss tools need it to drive another workspace')
    }
    return new BossGateway(face, currentPeer())
  }

  const registry = service<ToolRegistry>(ctx, 'tools')
  if (registry === undefined || typeof registry.register !== 'function') {
    throw new Error('the tools registry is not available; boss tools cannot be registered')
  }

  const board = new BoardBridge(() => service<ToolRegistryFace>(ctx, 'tools'))
  const auditDir = defaultAuditDir()
  const presetState: { ids?: { worker: string }; report?: PresetReport } = {}

  const deps: BossToolDeps = {
    config: () => config,
    gateway,
    ledgerPath: () => defaultLedgerPath(),
    auditDir: () => auditDir,
    board: () => board,
    tools: () => service<ToolRegistryFace>(ctx, 'tools'),
    presetIds: () => presetState.ids,
  }

  for (const definition of buildBossTools(deps)) registry.register(definition)

  // The watchdog is the whole point of M4: a worker that dies never calls back, so
  // the boss side has to look. The timer is unref'ed and stops with this row, and
  // `pollSeconds: 0` disables it while every tool call still applies the same
  // judgement pass (so nothing can be silently "waiting for the timer").
  const watchdog = startWatchdog(deps, {}, (error: unknown) => {
    console.warn('[dsh-boss-agent] watchdog cycle failed: ' + (error instanceof Error ? error.message : String(error)))
  })
  if (watchdog !== undefined) {
    try {
      const disposable = ctx as unknown as { effect?: (fn: () => () => void) => void }
      // Disposal is recorded, not silent: a hot reload that stops the timer without
      // re-applying the row is exactly the failure this round exists to make visible,
      // and boss_health reads that reason back out of the state file.
      if (typeof disposable.effect === 'function') disposable.effect(() => () => watchdog.stop('disposed'))
    } catch {
      // Losing the cleanup hook leaks one unref'ed timer until the process exits.
    }
  }

  // The preset-mounted adapter rows (and anything else that needs the boss
  // host face without the row's config) resolve it here. Published both on this
  // context and on the root for the same reason dsh-workspace-guard does: a
  // preset's standing scope reads upwards, and which form resolves is not worth
  // it to guess at.
  const face = {
    config: () => config,
    gateway,
    ledgerPath: defaultLedgerPath(),
    auditDir,
    board,
    tools: () => service<ToolRegistryFace>(ctx, 'tools'),
    presetIds: () => presetState.ids,
    presetsReport: () => presetState.report,
  }
  const publish = (target: unknown): void => {
    try {
      const provider = target as { provide?: (name: string, value: unknown) => () => void }
      if (typeof provider.provide === 'function') provider.provide('bossAgent', face)
    } catch {
      // Already published by an earlier generation of this row, or this
      // context refuses the name: the tools still work, so this is not fatal.
    }
  }
  publish(ctx)
  publish((ctx as { root?: unknown }).root)

  // Preset registration is deferred: register() mounts a whole composition and
  // awaits its settlement, and doing that inside this row's own activation would
  // make the settlement wait on us.
  const workerMaskUrl = new URL('./preset-worker.js', import.meta.url).href
  const workerToolsUrl = new URL('./worker-tools.js', import.meta.url).href
  const finish = (report: PresetReport): PresetReport => {
    presetState.report = report
    // Only a preset that really registered may be pinned on a child session:
    // naming an absent preset makes session/create refuse the dispatch.
    if (report.registered.some(entry => entry.id === WORKER_PRESET_ID && entry.ok)) {
      presetState.ids = { worker: WORKER_PRESET_ID }
    }
    void writeAuditFile(join(auditDir, 'presets.json'), report).catch(() => undefined)
    const failed = report.registered.filter(entry => !entry.ok)
    for (const entry of failed) console.warn('[dsh-boss-agent] preset ' + entry.id + ' was NOT registered: ' + (entry.reason ?? 'unknown reason'))
    return report
  }
  if (!readSwitch(config, 'presets')) {
    finish({ at: Date.now(), registered: [] })
  } else {
    const start = (hostCtx: PluginContext): void => {
      const presets = service<PresetRegistryFace>(hostCtx, 'agentPresets')
      const onDispose = (dispose: () => void): void => {
        if (typeof hostCtx.effect === 'function') hostCtx.effect(() => () => { void dispose() })
      }
      const timer = setTimeout(() => {
        void registerBossPresets({ registry: presets, workerMaskUrl, workerToolsUrl, onDispose })
          .then(finish)
          .catch((error: unknown) => {
            finish({ at: Date.now(), registered: [{ id: 'boss', ok: false, reason: String(error) }] })
          })
      }, 0)
      void timer
    }
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['agentPresets'], scoped => {
          start((scoped ?? ctx) as PluginContext)
          return () => undefined
        })
      } catch {
        start(ctx)
      }
    } else {
      start(ctx)
    }
  }
}

export { BossGateway } from './gateway.ts'
export { buildTaskBook, buildTaskCore, sessionTitle } from './prompt.ts'
export { buildBossTools, BOSS_TOOL_NAMES } from './tools.ts'
export { judgeLiveness, isSettled, TERMINAL_STATES, type Basis, type LivenessVerdict, type Probe } from './liveness.ts'
export { setWatchdogFault, watchdogFaultArmed } from './watchdog.ts'
export { runPoll, startWatchdog, ensureWatchdog, watchdogHealth, watchdogStatePath, waitForChanges, probeSession, cardFacts, projectParent, projectSubtask, stateTag, replyHasReport, type PollChange, type PollReport, type WatchdogDeps, type WatchdogHealth, type WatchdogState } from './watchdog.ts'
export { BoardBridge, BOSS_TAG, parentTag } from './board.ts'
export { BOSS_PRESET_ID, WORKER_PRESET_ID, bossComposition, workerComposition, registerBossPresets } from './presets.ts'
export { buildWorkerTools, WORKER_TOOL_NAMES, callingSessionId } from './worker-tools.ts'
export { expireWaiting, openQuestions, subtaskBySession } from './questions.ts'
export { detectTakeover, BOSS_AGENT_INITIATOR } from './takeover.ts'
export { readGitState, diffAgainstBaseline, insideBoundary } from './git.ts'
export { selectWorkspace, judgeWorkspace } from './selection.ts'
export { defaultAuditDir, defaultLedgerPath, readLedger, writeLedger, updateLedger } from './ledger.ts'
export type { BossAgentConfig, ModelRoute, ProductConfig } from './config.ts'
export type { SubtaskRecord, BossLedger, SubtaskState, SubtaskBaseline, CloseRecord } from './ledger.ts'
export type { PresetReport } from './presets.ts'
export type { Question, YieldRecord } from './ledger.ts'
