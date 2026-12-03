/**
 * Plugin configuration surface (M0).
 *
 * Shape fixed by the M0 spec:
 *   { products: { <name>: { workspaces: string[], model?: {provider,model} } },
 *     bossModel?: {provider,model}, stallMinutes?: number }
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
  /** Absolute workspace paths, tried in order (M0 uses the first). */
  readonly workspaces?: readonly string[]
  /** Route the product's subtasks run on, unless the call pins one. */
  readonly model?: ModelRoute
}

/** The composed plugin configuration. */
export interface BossAgentConfig {
  readonly products?: Readonly<Record<string, ProductConfig>>
  readonly bossModel?: ModelRoute
  readonly stallMinutes?: number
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
