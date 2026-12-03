/**
 * The audit trail: ~/.dsh/boss-agent/audit-YYYYMMDD.jsonl.
 *
 * One JSON event per line, append-only, so the ledger's "what is the current
 * state" is complemented by "who did what, when". Every entry is self-contained
 * (task, subtask, product, workspace, session, card, actor) because the file is
 * read by a human or by grep, not by a join.
 *
 * Writing must never take the main flow down: a full disk, a permission problem
 * or a concurrent writer degrades to a console warning and the returned string,
 * and the caller reports it as a warning. Losing an audit line is bad; losing the
 * dispatch because the audit line failed is worse.
 *
 * @module dsh-boss-agent/audit
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** The events this plugin records. Free-form strings are allowed; these are the ones it emits. */
export type AuditEventName =
  | 'dispatch'
  | 'answer'
  | 'report'
  | 'ask'
  | 'close'
  | 'collect'
  | 'takeover'
  | 'fallback'
  | 'finish'
  | 'error'

/** One audit entry. Every field except ts/event is optional and omitted when unknown. */
export interface AuditEntry {
  ts: string
  event: AuditEventName | string
  subtaskId?: string
  taskKey?: string
  product?: string
  workspacePath?: string
  sessionId?: string
  cardId?: string
  actor?: string
  mode?: string
  detail?: unknown
}

/** Absolute path of one day's audit file. */
export function auditPath(dir: string, now: Date = new Date()): string {
  const year = String(now.getFullYear())
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return join(dir, 'audit-' + year + month + day + '.jsonl')
}

/** Drop the undefined/functions so the line is always valid JSON. */
function compact(value: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    kept[key] = item
  }
  return kept
}

/**
 * Append one event.
 * @param dir - the plugin's audit directory.
 * @param event - the event name.
 * @param fields - the rest of the entry.
 * @returns a warning string when the line could not be written, else undefined.
 */
export async function appendAudit(
  dir: string,
  event: AuditEventName | string,
  fields: Partial<Omit<AuditEntry, 'ts' | 'event'>> = {},
  now: Date = new Date(),
): Promise<string | undefined> {
  const path = auditPath(dir, now)
  const entry: AuditEntry = {
    ...compact(fields as Record<string, unknown>),
    ts: now.toISOString(),
    event,
  } as AuditEntry
  try {
    await mkdir(dirname(path), { recursive: true })
    // One write() per line: a partial line would break the "every line parses"
    // contract the smoke (and any reader) relies on.
    await appendFile(path, JSON.stringify(entry) + '\n', 'utf8')
    return undefined
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn('[dsh-boss-agent] audit write failed (' + reason + '); continuing without the audit line for ' + event)
    return 'audit-write-failed: ' + reason
  }
}
