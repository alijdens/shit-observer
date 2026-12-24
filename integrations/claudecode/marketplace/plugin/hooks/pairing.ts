import type { PairingRow } from '../types'

// watchArgv is the watcher the mod runs with the shit at `shit`, which prints a line as each pending
// request comes or ends.
export function watchArgv(shit: string): string[] {
  return [shit, 'pair', '--requests', '--json']
}

// A line of `shit pair --requests --json`.
export type RequestEvent = {
  event: 'pending' | 'ended'
  id: string
  code: string
  description: string
  address: string
}

export type Answer = 'approve' | 'deny'

// parseEvent reads a line of the watcher, or returns null for one that isn't a request event.
export function parseEvent(line: string): RequestEvent | null {
  let v: unknown
  try {
    v = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  const { event, id, code, description, address } = o
  if (event !== 'pending' && event !== 'ended') return null
  if (typeof id !== 'string' || typeof code !== 'string' || typeof description !== 'string' || typeof address !== 'string') {
    return null
  }
  return { event, id, code, description, address }
}

// Lines takes a child's output in the pieces it comes in, cut anywhere, and gives back whole lines.
export class Lines {
  private rest = ''

  push(text: string): string[] {
    const parts = (this.rest + text).split('\n')
    this.rest = parts.pop() ?? ''
    return parts.filter(l => l.trim() !== '')
  }
}

// The description is the browser's own words; the daemon cleaned it, and the row shows it as text.
export function rowText(r: Pick<PairingRow, 'description' | 'address' | 'code'>): string {
  return `${r.description} (${r.address}) wants to pair, code ${r.code}`
}

export function pending(rows: readonly PairingRow[], e: RequestEvent): PairingRow[] {
  if (rows.some(r => r.id === e.id)) return [...rows]
  return [...rows, { id: e.id, code: e.code, description: e.description, address: e.address }]
}

// ended drops the request's row, unless it is answering or shows its answer: that row goes once its answer
// has been seen.
export function ended(rows: readonly PairingRow[], id: string): PairingRow[] {
  return rows.flatMap(r => {
    if (r.id !== id) return [r]
    return r.isBusy || r.isDone ? [{ ...r, isEnded: true }] : []
  })
}

// answerArgv is the command a click on Approve or Deny runs, with the shit at `shit`.
export function answerArgv(shit: string, answer: Answer, id: string): string[] {
  return [shit, answer, '--id', id]
}

export function answering(rows: readonly PairingRow[], id: string, answer: Answer): PairingRow[] {
  const note = answer === 'approve' ? 'Approving…' : 'Denying…'
  return rows.map(r => (r.id === id ? { ...r, isBusy: true, note } : r))
}

// answered shows how the command ended in the row; drop says whether the row should go once that has been
// seen: it succeeded, or the request ended anyway. A failure on a pending request gives the buttons back.
export function answered(
  rows: readonly PairingRow[],
  id: string,
  ran: { exitCode: number; stdout: string; stderr: string },
): { rows: PairingRow[]; drop: boolean } {
  const isDone = ran.exitCode === 0
  const note = isDone ? ran.stdout.trim() : failure(ran.stderr, ran.exitCode)
  let drop = false
  const next = rows.map(r => {
    if (r.id !== id) return r
    drop = isDone || r.isEnded === true
    return { ...r, isBusy: false, isDone, note }
  })
  return { rows: next, drop }
}

function failure(stderr: string, exitCode: number): string {
  const msg = stderr.trim().replace(/^shit: /, '')
  return msg === '' ? `shit exited with ${exitCode}` : msg
}

export function drop(rows: readonly PairingRow[], id: string): PairingRow[] {
  return rows.filter(r => r.id !== id)
}
