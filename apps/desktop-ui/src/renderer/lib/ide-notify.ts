// Yuri IDE notifications and the Dock badge, decided from session status changes in the renderer.
// A session that finishes a turn ("done") or starts waiting on the user ("needs you") notifies — unless the
// user is looking at it right now (window focused and that session in view). The badge counts what waits on
// the user: open approvals, open team gates and sessions blocked on input, each session once.

import type { IdeSessionStatus, IdeState } from './ide-types'

export type NotifyKind = 'done' | 'needs-you'

export function notifyFor(
  prev: IdeSessionStatus | undefined, next: IdeSessionStatus | undefined,
  o: { focused: boolean; viewing: boolean },
): NotifyKind | null {
  if (o.focused && o.viewing) return null
  if (next?.awaitingInput && !prev?.awaitingInput) return 'needs-you'
  if (prev?.working && !next?.working && !next?.awaitingInput) return 'done'
  return null
}

export function badgeCount(state: IdeState | null, status: Record<string, IdeSessionStatus>, approvalSessionIds: string[]): number {
  if (!state) return 0
  const waiting = new Set<string>(approvalSessionIds)
  for (const [id, st] of Object.entries(status)) if (st.awaitingInput) waiting.add(id)
  for (const g of state.taskGates ?? []) if (!g.decision) waiting.add(`gate:${g.id}`)
  return waiting.size
}

/** Any session working right now (keep the Mac awake). */
export const anyWorking = (status: Record<string, IdeSessionStatus>): boolean => Object.values(status).some((s) => s.working)
