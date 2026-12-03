/**
 * Plugin configuration surface (M0 + M1 switches).
 *
 * Shape fixed by the M0 spec, extended by M1 with one switch per new behaviour:
 *   { products: { <name>: { workspaces: string[], model?: {provider,model} } },
 *     bossModel?: {provider,model}, stallMinutes?: number,
 *     boardMirror?: boolean, boundaryCheck?: boolean, guardEnabled?: boolean,
 *     presets?: boolean }
 *
 * Deliberately schema-less: a cordis row hands the raw object through, so the
 * fixture stays dependency-free. Every reader tolerates both a plain value and
 * a volatile wrapper (`{ value }`), the two forms a profile row can deliver.
 *
 * @module dsh-boss-agent/config
 */

/** One explicit LLM route. */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/** One product's dispatch targets. */
export interface ProductConfig {
  /** Absolute workspace paths, tried in order (M1 picks the first live, unoccupied one). */
  readonly workspaces?: readonly string[]
  /** Route the product's subtasks run on, unless the call pins one. */
  readonly model?: ModelRoute
}

/** The composed plugin configuration. */
export interface BossAgentConfig {
  readonly products?: Readonly<Record<string, ProductConfig>>
  readonly bossModel?: ModelRoute
  readonly stallMinutes?: number
  /** Mirror every dispatch onto the task board as a parent card plus one child card. */
  readonly boardMirror?: boolean
  /** Diff the target workspace against its dispatch-time baseline at collect time. */
  readonly boundaryCheck?: boolean
  /** Judge workspace occupancy through the workspace guard before dispatching. */
  readonly guardEnabled?: boolean
  /** Register the `boss` and `boss-worker` agent presets on activation. */
  readonly presets?: boolean
  /**
   * How long a worker's question may stay unanswered before its subtask turns
   * `stalled`. Fractional values are allowed on purpose (the M2 smoke uses a
   * few seconds) — a real deployment leaves it at 30.
   */
  readonly waitingMinutes?: number
  /**
   * Execution channel for a dispatch.
   *   - `none` (default): the plugin creates the child session itself.
   *   - `board`: the plugin never creates a session; the child card is executed by
   *     the task board's own cascade (`task_board_run`), and status/collect read
   *     the CARD instead of a session. Used when the gateway is unusable.
   */
  readonly fallback?: 'none' | 'board'
  /**
   * Watchdog interval in seconds. The watchdog is what makes a dead worker visible
   * without anybody calling boss_status; `0` turns the timer off (the judgement is
   * still applied by every tool call).
   */
  readonly pollSeconds?: number
}

/** Stall window used when the row does not configure one. */
export const DEFAULT_STALL_MINUTES = 15

/** Unwrap one volatile-wrapped config value. */
function plain<T>(value: unknown): T | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'object' && 'value' in (value as Record<string, unknown>)) {
    const keys = Object.keys(value as Record<string, unknown>)
    if (keys.length === 1) return (value as { value: T }).value
  }
  return value as T
}

/** Read one route, dropping a half-filled one. */
export function readRoute(value: unknown): ModelRoute | undefined {
  const route = plain<{ provider?: unknown; model?: unknown }>(value)
  if (route === undefined || typeof route !== 'object') return undefined
  const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route.model === 'string' ? route.model.trim() : ''
  return provider !== '' && model !== '' ? { provider, model } : undefined
}

/** Read one product entry. */
export function readProduct(config: BossAgentConfig | undefined, product: string): ProductConfig | undefined {
  const products = plain<Record<string, unknown>>(config?.products)
  if (products === undefined || typeof products !== 'object') return undefined
  const entry = plain<{ workspaces?: unknown; model?: unknown }>(products[product])
  if (entry === undefined || typeof entry !== 'object') return undefined
  return {
    ...(Array.isArray(entry.workspaces)
      ? { workspaces: (entry.workspaces as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim() !== '') }
      : {}),
    ...(readRoute(entry.model) === undefined ? {} : { model: readRoute(entry.model) }),
  }
}

/** Read the stall window in minutes. */
export function readStallMinutes(config: BossAgentConfig | undefined): number {
  const raw = plain<unknown>(config?.stallMinutes)
  const value = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_STALL_MINUTES
}

/** Read the boss-level default route. */
export function readBossModel(config: BossAgentConfig | undefined): ModelRoute | undefined {
  return readRoute(config?.bossModel)
}

/** Watchdog interval used when the row does not configure one. */
export const DEFAULT_POLL_SECONDS = 30

/**
 * Read the watchdog interval.
 * @param config - the row configuration.
 * @returns seconds, or 0 when the timer is disabled.
 */
export function readPollSeconds(config: BossAgentConfig | undefined): number {
  const raw = plain<unknown>(config?.pollSeconds)
  if (raw === undefined || raw === null) return DEFAULT_POLL_SECONDS
  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_POLL_SECONDS
  return value
}

/** Read the execution channel; anything unrecognised means the normal session path. */
export function readFallback(config: BossAgentConfig | undefined): 'none' | 'board' {
  const raw = plain<unknown>(config?.fallback)
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return value === 'board' ? 'board' : 'none'
}

/** Waiting window used when the row does not configure one. */
export const DEFAULT_WAITING_MINUTES = 30

/**
 * Read the waiting window in minutes.
 * @param config - the row configuration.
 * @returns a positive number of minutes; anything unusable falls back to 30.
 */
export function readWaitingMinutes(config: BossAgentConfig | undefined): number {
  const raw = plain<unknown>(config?.waitingMinutes)
  const value = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WAITING_MINUTES
}

/**
 * Read one ON-by-default feature switch.
 *
 * An M1 behaviour that a deployment cannot turn off is a behaviour it cannot
 * fall back from, so every switch defaults to true and only an explicit
 * `false` (or the string 'false' / 0, which a YAML row may deliver) disables it.
 * @param config - the row configuration.
 * @param key - the switch name.
 * @returns whether the switch is on.
 */
export function readSwitch(
  config: BossAgentConfig | undefined,
  key: 'boardMirror' | 'boundaryCheck' | 'guardEnabled' | 'presets',
): boolean {
  const raw = plain<unknown>(config?.[key])
  if (raw === undefined || raw === null) return true
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  if (typeof raw === 'string') return raw.trim().toLowerCase() !== 'false' && raw.trim() !== '0'
  return true
}
