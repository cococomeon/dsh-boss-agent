/**
 * dsh-boss-agent (M0): let one "boss" session dispatch work into ANOTHER
 * workspace, as a real new DSH session there, and read its words back.
 *
 * The plugin registers three tools (boss_dispatch / boss_status / boss_collect),
 * keeps its ledger at ~/.dsh/boss-agent/ledger.json, and drives other workspaces
 * through the in-process TypertGateway exactly as dsh-task-board's
 * HostExecutionRunner does — see src/gateway.ts for the call sites it copies.
 *
 * M0 scope: no task-board integration, no answer channel, no cross-boundary
 * diff. See README.md for the gap list.
 *
 * @module dsh-boss-agent
 */
import type { BossAgentConfig } from './config.ts'
import { defaultLedgerPath } from './ledger.ts'
import { BossGateway, type GatewayFace, type GatewayPeer } from './gateway.ts'
import { buildBossTools } from './tools.ts'

/** Cordis plugin name. */
export const name = '@linxin666/dsh-boss-agent'

/**
 * The tool registry is injected: a row that mounts before the registry must
 * wait for it rather than register into nothing. Every other service is
 * resolved lazily, so a deployment without them still mounts this row.
 */
export const inject = ['tools']

/** The agent-tool registry face this plugin registers into. */
interface ToolRegistry {
  register(definition: unknown): () => void
}

/** The narrow plugin context this module touches. */
interface PluginContext {
  get(name: string): unknown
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

  const deps = {
    config: () => config,
    gateway,
    ledgerPath: () => defaultLedgerPath(),
  }

  const registry = service<ToolRegistry>(ctx, 'tools')
  if (registry === undefined || typeof registry.register !== 'function') {
    throw new Error('the tools registry is not available; boss tools cannot be registered')
  }
  for (const definition of buildBossTools(deps)) registry.register(definition)
}

export { BossGateway } from './gateway.ts'
export { buildTaskBook, sessionTitle } from './prompt.ts'
export { buildBossTools, BOSS_TOOL_NAMES } from './tools.ts'
export { defaultLedgerPath, readLedger, writeLedger, updateLedger } from './ledger.ts'
export type { BossAgentConfig, ModelRoute, ProductConfig } from './config.ts'
export type { SubtaskRecord, BossLedger, SubtaskState } from './ledger.ts'
