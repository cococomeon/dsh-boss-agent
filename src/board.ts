/**
 * The task-board bridge: mirror a boss dispatch onto the board WITHOUT ever
 * driving a card to run.
 *
 * How the board is reached, and why this way:
 *   The board publishes a cordis service named `taskBoard`, but its face is the
 *   PROVIDER contract (`registerExtension` / `isExtensionEnabled`) — there is no
 *   create-or-settle call on it (dsh-task-board/src/core/extension.ts:42-58,
 *   src/index.ts:670-675). Its card ledger is only reachable through the eight
 *   `task_board_*` agent tools, which are plain ToolDefinitions registered on
 *   the shared tool registry and whose `execute` is what the board itself uses.
 *   So this module resolves those definitions from `ctx.get('tools').get(name)`
 *   and calls them — the official surface, with the official gates (subtask
 *   depth, permission confirmation, run locks) still in force, instead of
 *   reaching past them into the host service.
 *
 * The consequence that matters: a child card is created in `todo` and is NEVER
 * passed to `task_board_run`. Running it would make the board open a SECOND
 * session over the same workspace while the boss-driven session is already
 * working there. Terminal state comes from `record-external-outcome`, the
 * board's own channel for "an agent outside this Host finished it", so the card
 * ends in done/failed with exactly one execution record and no invented
 * `running` state anywhere.
 *
 * @module dsh-boss-agent/board
 */

/** The tool-registry face this module reads from. */
export interface ToolRegistryFace {
  get(name: string, scope?: unknown): ToolDefinitionFace | undefined
}

/** The slice of a ToolDefinition this module calls. */
export interface ToolDefinitionFace {
  name?: string
  execute(args: unknown, exec: unknown): Promise<unknown>
}

/** Result of one board write, with the reason it did nothing when it did nothing. */
export interface BoardWrite {
  ok: boolean
  cardId?: string
  warning?: string
  detail?: unknown
}

/** Title/tag sizes the board enforces; a tag is capped at 32 characters. */
const TAG_LIMIT = 32

/** Tag marking the boss task's parent card. */
export const BOSS_TAG = 'boss'

/**
 * Tag linking a child card to its parent.
 *
 * The board caps a tag at 32 characters and a card id is a 36-character UUID, so
 * the link carries the first 8 characters of the parent id. The authoritative
 * parent id lives in the ledger (`parentCardId`), which is where a reader that
 * needs to resolve the whole tree should look.
 * @param parentCardId - the parent card id.
 * @returns the tag name.
 */
export function parentTag(parentCardId: string): string {
  return 'boss-parent:' + parentCardId.slice(0, 8)
}

/** Truncate one card title to the board's own comfort, keeping the product visible. */
function cardTitle(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length <= 120 ? flat : flat.slice(0, 117) + '...'
}

/** Read `ok`/`code`/`message` out of a board tool's canonical value. */
function boardValue(value: unknown): { ok: boolean; cardId?: string; code?: string; message?: string; task?: unknown } {
  const record = (value ?? {}) as Record<string, unknown>
  const task = record.task as Record<string, unknown> | undefined
  const id = typeof task?.id === 'string' ? task.id : undefined
  return {
    ok: record.ok === true,
    ...(id === undefined ? {} : { cardId: id }),
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(task === undefined ? {} : { task }),
  }
}

/**
 * One bridge bound to a lazily-resolved tool registry.
 *
 * Resolution is lazy because the board's row may mount after this one in a
 * composed profile, and a one-shot read at mount time would silently disable
 * the mirror for the whole process lifetime.
 */
export class BoardBridge {
  constructor(private readonly resolveRegistry: () => ToolRegistryFace | undefined) {}

  /** One board tool, or undefined when the board is not loaded here. */
  private tool(name: string): ToolDefinitionFace | undefined {
    try {
      const registry = this.resolveRegistry()
      if (registry === undefined || typeof registry.get !== 'function') return undefined
      const definition = registry.get(name)
      return definition !== undefined && typeof definition.execute === 'function' ? definition : undefined
    } catch {
      return undefined
    }
  }

  /** Whether the board is reachable in this deployment. */
  available(): boolean {
    return this.tool('task_board_create') !== undefined
  }

  /**
   * Create one card.
   * @param exec - the tool-run context of the calling boss tool, forwarded so the
   *   board records the same initiator it would record for a direct call.
   * @param input - the card fields.
   * @returns the card id, or a warning explaining why no card exists.
   */
  async createCard(exec: unknown, input: {
    title: string
    description?: string
    prompt?: string
    workspaceId?: string
    model?: string
    mode?: string
    parentId?: string
    tags?: Array<{ name: string; promptPrefix?: string }>
  }): Promise<BoardWrite> {
    const tool = this.tool('task_board_create')
    if (tool === undefined) {
      return { ok: false, warning: 'board-unavailable: the task_board_* tools are not registered in this deployment, so no card was created for this subtask.' }
    }
    const args: Record<string, unknown> = { title: cardTitle(input.title) }
    if (input.description !== undefined && input.description !== '') args.description = input.description
    if (input.prompt !== undefined && input.prompt !== '') args.prompt = input.prompt
    if (input.workspaceId !== undefined && input.workspaceId !== '') args.workspaceId = input.workspaceId
    if (input.model !== undefined && input.model !== '') args.model = input.model
    if (input.mode !== undefined && input.mode !== '') args.mode = input.mode
    if (input.parentId !== undefined && input.parentId !== '') args.parentId = input.parentId
    if (input.tags !== undefined && input.tags.length > 0) {
      args.tags = input.tags.map(tag => ({ name: tag.name.slice(0, TAG_LIMIT), ...(tag.promptPrefix === undefined ? {} : { promptPrefix: tag.promptPrefix }) }))
    }
    try {
      const value = boardValue(await tool.execute(args, exec))
      if (value.ok && value.cardId !== undefined) return { ok: true, cardId: value.cardId, detail: value.task }
      return {
        ok: false,
        warning: 'board-create-refused: ' + (value.code ?? 'unknown') + ': ' + (value.message ?? 'the board refused the card'),
        detail: value,
      }
    } catch (error) {
      return { ok: false, warning: 'board-create-failed: ' + messageOf(error) }
    }
  }

  /**
   * Settle one card through the board's external-outcome channel.
   * @param exec - the calling tool's run context.
   * @param cardId - the card to settle.
   * @param outcome - the verdict the boss agent actually reached.
   * @param summary - one-line note stored with the recorded outcome.
   * @returns whether the board now holds the terminal state.
   */
  async recordOutcome(exec: unknown, cardId: string, outcome: 'succeeded' | 'failed', summary: string): Promise<BoardWrite> {
    const tool = this.tool('task_board_manage')
    if (tool === undefined) {
      return { ok: false, warning: 'board-unavailable: task_board_manage is not registered, so card ' + cardId + ' keeps its todo column instead of a terminal state.' }
    }
    try {
      const value = boardValue(await tool.execute({
        taskId: cardId,
        action: 'record-external-outcome',
        result: outcome,
        initiatedBy: 'boss-agent',
        ...(summary.trim() === '' ? {} : { summary: summary.trim() }),
      }, exec))
      if (value.ok) return { ok: true, cardId, detail: value.task }
      return {
        ok: false,
        warning: 'board-settle-refused: ' + (value.code ?? 'unknown') + ': ' + (value.message ?? 'the board refused the external outcome'),
        detail: value,
      }
    } catch (error) {
      return { ok: false, warning: 'board-settle-failed: ' + messageOf(error) }
    }
  }

  /**
   * Execute one card through the board's OWN cascade (`task_board_run`).
   *
   * This is the fallback channel: with no usable gateway the plugin cannot create
   * a child session, so it hands the card to the board and stops being the
   * executor. The board then opens the session, and every later read comes from
   * the CARD, never from a session this plugin pretends to own.
   * @param exec - the calling tool's run context.
   * @param cardId - the card to execute.
   * @returns whether the board accepted the run, with its reason when it did not.
   */
  async runCard(exec: unknown, cardId: string): Promise<BoardWrite> {
    const tool = this.tool('task_board_run')
    if (tool === undefined) {
      return { ok: false, warning: 'board-unavailable: task_board_run is not registered, so the fallback channel cannot execute card ' + cardId }
    }
    try {
      const value = boardValue(await tool.execute({ taskId: cardId }, exec))
      if (value.ok) return { ok: true, cardId, detail: value.task }
      return {
        ok: false,
        warning: 'board-run-refused: ' + (value.code ?? 'unknown') + ': ' + (value.message ?? 'the board refused to run the card'),
        detail: value,
      }
    } catch (error) {
      return { ok: false, warning: 'board-run-failed: ' + messageOf(error) }
    }
  }

  /**
   * Replace the MANAGED tags of one card and leave everything else alone.
   *
   * Managed means every tag starting with `boss:` — the plugin's own projection.
   * The role tags (`boss`, `boss-parent:<id8>`, and whatever a human added) are
   * preserved verbatim, and the card's COLUMN is never touched: a projection that
   * moved cards would be inventing execution, which is exactly what the board
   * integration must not do.
   * @param exec - the calling tool's run context.
   * @param cardId - the card to re-tag.
   * @param managed - the boss: tags this card should carry now.
   * @returns whether the card now carries them, with a warning when it does not.
   */
  async updateTags(exec: unknown, cardId: string, managed: readonly string[]): Promise<BoardWrite> {
    const get = this.tool('task_board_get')
    const update = this.tool('task_board_update')
    if (get === undefined || update === undefined) {
      return { ok: false, warning: 'board-unavailable: task_board_get/update are not registered, so card ' + cardId + ' keeps its previous projection' }
    }
    try {
      const read = await get.execute({ taskId: cardId }, exec) as { ok?: unknown; task?: { tags?: Array<{ name: string; promptPrefix?: string }> } }
      if (read?.ok === false || read?.task === undefined) return { ok: false, warning: 'board-read-refused: card ' + cardId + ' could not be read for re-tagging' }
      const current = read.task.tags ?? []
      const keep = current.filter(tag => typeof tag.name === 'string' && !tag.name.startsWith('boss:'))
      const next = [...keep.map(tag => ({ name: tag.name, ...(tag.promptPrefix === undefined ? {} : { promptPrefix: tag.promptPrefix }) })), ...managed.map(name => ({ name }))]
      const before = current.map(tag => tag.name).sort().join('|')
      const after = next.map(tag => tag.name).sort().join('|')
      // A card whose projection already matches must not be written again: every
      // write would bump the board ledger and wake the GUI for nothing.
      if (before === after) return { ok: true, cardId }
      const value = boardValue(await update.execute({ taskId: cardId, tags: next }, exec))
      if (value.ok) return { ok: true, cardId, detail: value.task }
      return { ok: false, warning: 'board-tag-refused: ' + (value.code ?? 'unknown') + ': ' + (value.message ?? 'the board refused the tag update'), detail: value }
    } catch (error) {
      return { ok: false, warning: 'board-tag-failed: ' + messageOf(error) }
    }
  }

  /** Read one card back, so a caller can prove what the board holds. */
  async readCard(exec: unknown, cardId: string): Promise<unknown> {
    const tool = this.tool('task_board_get')
    if (tool === undefined) return undefined
    try {
      return await tool.execute({ taskId: cardId }, exec)
    } catch {
      return undefined
    }
  }
}

/** The thrown value's message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
