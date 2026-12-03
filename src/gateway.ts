/**
 * The in-process Remote client the boss agent uses to drive OTHER workspaces.
 *
 * This is the same channel dsh-task-board's HostExecutionRunner uses
 * (src/host-runner.ts:440-458 invoke/stream, :570-583 session/create+rename,
 * :647-652 session/prompt, :851/:873 session/follow+page): a TypertGateway
 * invocation, one named wire argument, and a live Peer on EVERY call —
 * `InvokeRemoteRequest.peer` is mandatory, and the gateway rejects a request
 * that carries none (dsh-api-gateway/lib/index.js prepareInvocation →
 * assertPeerLive).
 *
 * The wire-argument layout is the descriptor table's, not ours: a session
 * method declares its single parameter under the wire key 'request'
 * (dsh-api-session-controller/lib/typert.host.js 'session/create' parameters),
 * while a zero-parameter stream such as 'workspace/follow' takes `{}`.
 *
 * Workspace membership: `session/create` accepts `workspaceId` OR `cwd`, never
 * both (dsh-api-session-controller/lib/index.js:756), and the workspaceId form
 * is the one that registers the new Session in the Workspace
 * (`workspace.attachSession(sessionId)` at lib/index.js:779) — that is what
 * makes the Session visible in the GUI's workspace list. The reverse lookup
 * this module offers ({@link BossGateway.resolveWorkspaceId}) is a read of the
 * live registry through the same gateway, so no storage file is parsed and no
 * Workspace is created as a side effect.
 *
 * @module dsh-boss-agent/gateway
 */
import { realpath } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'

/** The Peer scope the gateway accepts on a request (structural: no SDK import). */
export interface GatewayPeer {
  readonly principal: { readonly kind: 'owner' }
  readonly signal: AbortSignal
}

/** One named gateway invocation. */
export interface GatewayRequest {
  namespace: string
  method: string
  args: Record<string, unknown>
  signal?: AbortSignal
  peer?: GatewayPeer
}

/** The gateway face this module needs. `TypertGateway` satisfies it structurally. */
export interface GatewayFace {
  invoke(request: GatewayRequest): Promise<unknown>
  stream?(request: GatewayRequest): Promise<AsyncIterable<unknown>>
}

/** The connection service face that mints a Peer. */
export interface PeerSource {
  createPeer(options: { principal: { kind: 'owner' } }): GatewayPeer
}

/** One raw session event as the journal hands it back. */
export interface SessionEvent {
  type: string
  seq: number
  time: number
  data: unknown
}

/** One durable address of an ordinary session. */
export interface SessionAddress {
  kind: 'session'
  sessionId: string
}

/** One registered Workspace, as `workspace/follow` reports it. */
export interface WorkspaceRow {
  workspaceId: string
  path: string
  title: string
  sessionIds: readonly string[]
}

/** Largest number of history pages one read walks back. */
const HISTORY_PAGE_LIMIT = 8

/** The durable address of one ordinary session. */
export function sessionAddress(sessionId: string): SessionAddress {
  return { kind: 'session', sessionId }
}

/**
 * Wire arguments of one Remote method.
 * @param namespace - descriptor namespace.
 * @param method - descriptor method.
 * @param request - the business request object.
 * @returns the exact named arguments the descriptor declares.
 */
function wireArgs(namespace: string, method: string, request: Record<string, unknown>): Record<string, unknown> {
  // workspace/follow declares zero parameters; its only extra argument is the
  // cancellation signal the gateway appends itself.
  if (namespace === 'workspace' && method === 'follow') return {}
  return { request }
}

/**
 * Text of one assembled assistant message.
 * @param data - the `assistant/message` event payload.
 * @returns the concatenated text blocks, or an empty string.
 */
function assistantText(data: unknown): string {
  const message = (data as { message?: { content?: unknown } } | null)?.message
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const entry = block as { type?: unknown; text?: unknown }
    if (entry?.type === 'text' && typeof entry.text === 'string') parts.push(entry.text)
  }
  return parts.join('\n')
}

/** Read the newest value out of one AsyncIterable and close it. */
async function firstFrame(source: AsyncIterable<unknown>): Promise<unknown> {
  const iterator = source[Symbol.asyncIterator]()
  try {
    const next = await iterator.next()
    return next.done === true ? undefined : next.value
  } finally {
    if (typeof iterator.return === 'function') await iterator.return(undefined)
  }
}

/** Resolve one path to its canonical form, degrading to an absolute path. */
export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolvePath(path)
  }
}

/**
 * One session-domain client bound to a gateway and a Peer.
 */
export class BossGateway {
  constructor(
    private readonly gateway: GatewayFace,
    private readonly peer?: GatewayPeer,
  ) {}

  /** Invoke one unary Remote method. */
  private invoke(
    namespace: string,
    method: string,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.gateway.invoke({
      namespace,
      method,
      args: wireArgs(namespace, method, request),
      ...(signal === undefined ? {} : { signal }),
      ...(this.peer === undefined ? {} : { peer: this.peer }),
    })
  }

  /** Open one streamed Remote method. */
  private async stream(namespace: string, method: string, request: Record<string, unknown>): Promise<AsyncIterable<unknown>> {
    if (this.gateway.stream === undefined) throw new Error('gateway stream is unavailable')
    return this.gateway.stream({
      namespace,
      method,
      args: wireArgs(namespace, method, request),
      ...(this.peer === undefined ? {} : { peer: this.peer }),
    })
  }

  /**
   * Read every Workspace the registry currently holds.
   *
   * `workspace/follow` is the read the GUI itself uses; its opening frame is the
   * complete baseline, so the read is a snapshot — nothing is created, renamed
   * or attached.
   * @returns the registered Workspaces in registry order.
   */
  async listWorkspaces(): Promise<WorkspaceRow[]> {
    const frame = await firstFrame(await this.stream('workspace', 'follow', {})) as
      | { type?: string; value?: { items?: readonly WorkspaceRow[] } }
      | undefined
    if (frame === undefined || frame.type !== 'baseline' || !Array.isArray(frame.value?.items)) {
      throw new Error('workspace/follow returned no baseline frame')
    }
    return [...frame.value!.items!]
  }

  /**
   * Reverse-resolve one directory path to its registered Workspace id.
   * @param path - absolute workspace directory.
   * @returns the Workspace id, or undefined when this directory is not registered.
   */
  async resolveWorkspaceId(path: string): Promise<string | undefined> {
    const target = await canonicalPath(path)
    for (const workspace of await this.listWorkspaces()) {
      if (typeof workspace?.workspaceId !== 'string' || typeof workspace.path !== 'string') continue
      if (await canonicalPath(workspace.path) === target) return workspace.workspaceId
    }
    return undefined
  }

  /**
   * Create one ordinary session, either inside a registered Workspace or at a
   * bare directory. The Workspace form is what registers the Session into that
   * Workspace (and therefore into the GUI's workspace list).
   * @param input - exactly one of `workspaceId` (preferred) or `cwd`.
   * @returns the created session id.
   */
  async createSession(input: { workspaceId?: string; cwd?: string; agentPreset?: string }): Promise<string> {
    if ((input.workspaceId === undefined) === (input.cwd === undefined)) {
      throw new Error('session/create takes exactly one of workspaceId or cwd')
    }
    const created = await this.invoke('session', 'create', {
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      // The preset is what decides the child's TOOL SURFACE, so pinning it here
      // is the only place a dispatch can keep the child from seeing boss_*.
      ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
    }) as { sessionId?: unknown }
    if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
      throw new Error('session/create returned no sessionId')
    }
    return created.sessionId
  }

  /** Rename one session (the GUI-visible title). */
  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.invoke('session', 'rename', { sessionId, title })
  }

  /** Pin the session's model route; a refusal is reported to the caller, never swallowed silently. */
  async selectModel(sessionId: string, route: { provider: string; model: string }): Promise<void> {
    await this.invoke('session', 'selectModel', { sessionId, provider: route.provider, model: route.model })
  }

  /** Queue one self-contained prompt into an existing session. */
  async prompt(sessionId: string, text: string): Promise<void> {
    await this.invoke('session', 'prompt', {
      sessionId,
      requestId: 'boss-agent-' + crypto.randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text }],
    })
  }

  /**
   * Read the newest events of one session, oldest first.
   * @param sessionId - the session to read.
   * @returns the events collected from the follow opening frame plus up to
   *   {@link HISTORY_PAGE_LIMIT} backwards pages.
   */
  async recentEvents(sessionId: string): Promise<SessionEvent[]> {
    const address = sessionAddress(sessionId)
    const opening = await firstFrame(await this.stream('session', 'follow', { address, maxMessages: 1 })) as
      | { type?: string; cursor?: number; records?: readonly { event?: SessionEvent }[]; hasMore?: boolean }
      | undefined
    if (opening === undefined || opening.type !== 'snapshot' || typeof opening.cursor !== 'number') {
      throw new Error('session/follow returned no opening snapshot')
    }
    const events: SessionEvent[] = []
    for (const record of opening.records ?? []) if (record.event !== undefined) events.push(record.event)
    let beforeSeq: number | undefined
    let hasMore = opening.hasMore === true
    for (let page = 0; page < HISTORY_PAGE_LIMIT && hasMore; page += 1) {
      const history = await this.invoke('session', 'page', {
        address,
        throughSeq: opening.cursor,
        maxMessages: 100,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
      }) as { records?: readonly { event?: SessionEvent }[]; hasMore?: boolean } | undefined
      const pageEvents = (history?.records ?? []).flatMap(record => record.event === undefined ? [] : [record.event])
      events.unshift(...pageEvents)
      const oldest = pageEvents.reduce<number | undefined>(
        (value, event) => value === undefined ? event.seq : Math.min(value, event.seq),
        undefined,
      )
      if (history?.hasMore !== true || oldest === undefined || oldest === beforeSeq) break
      beforeSeq = oldest
    }
    return events.sort((a, b) => a.seq - b.seq)
  }

  /**
   * Cancel one session's ACTIVE turn.
   *
   * `session/cancel` is the controller's own "stop the running turn, keep the
   * inbox" call (dsh-api-session-controller descriptor, sourceLocation
   * packages/api/session-controller/src/index.ts:514). It stops work; it does not
   * delete or archive the session, and it is what boss_close means by "interrupt".
   * @param sessionId - the session whose active turn should stop.
   * @returns whether the controller accepted the cancellation.
   */
  async cancelTurn(sessionId: string): Promise<boolean> {
    const value = await this.invoke('session', 'cancel', { sessionId }) as { accepted?: unknown }
    return value?.accepted === true
  }

  /**
   * Archive one session, optionally stopping its running work first.
   *
   * `workspace/archiveSession` with `stopActivity` is the only call in this
   * deployment that hides a session from the workspace surfaces AND requests a
   * stop of its turn, descendants, jobs and schedules. Without an explicit
   * `stopActivity` it refuses while the session is active.
   * @param sessionId - the session to archive.
   * @param stopActivity - request the stop instead of being refused as active.
   * @returns the complete archive set the registry now holds.
   */
  async archiveSession(sessionId: string, stopActivity: boolean): Promise<string[]> {
    const value = await this.invoke('workspace', 'archiveSession', { sessionId, stopActivity }) as { archivedSessionIds?: unknown }
    return Array.isArray(value?.archivedSessionIds)
      ? (value.archivedSessionIds as unknown[]).filter((item): item is string => typeof item === 'string')
      : []
  }

  /** The newest assistant message text of one session, or an empty string. */
  async lastAssistantText(sessionId: string): Promise<string> {
    const events = await this.recentEvents(sessionId)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event.type !== 'assistant/message') continue
      const text = assistantText(event.data)
      if (text.trim() !== '') return text
    }
    return ''
  }
}

/**
 * When the last turn ended, or undefined while a turn is still open.
 * @param events - the session's newest events, oldest first.
 * @returns the `turn/end` timestamp of the newest turn, if it is closed.
 */
export function lastTurnEnd(events: readonly SessionEvent[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/end') return event.time
    if (event.type === 'turn/start') return undefined
  }
  return undefined
}

/** Whether the collected events end on a closed turn. */
export function turnClosed(events: readonly SessionEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index].type
    if (type === 'turn/end') return true
    if (type === 'turn/start') return false
  }
  return false
}