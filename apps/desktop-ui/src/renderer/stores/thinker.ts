import { create } from 'zustand'

/**
 * Whether Yuri's "thinker" can run.
 *
 * The thinker is the user's installed opencode 2.x, else a pinned build Yuri fetches, so there is
 * no "not installed": the first start of the pinned build is `downloading`, and a shared database
 * past what that pinned build understands is `version_mismatch` (fixed by updating Yuri).
 */
export type ThinkerStatus =
  | { state: 'ready'; binary: string | null }
  | { state: 'idle'; binary: string | null }
  | { state: 'downloading' }
  | { state: 'version_mismatch'; found: string | null; schema: boolean }
  | { state: 'failed'; binary: string | null; detail?: string }

/** The one line the UI shows for the states that are not ready/idle/failed. */
export function thinkerStatusCopy(status: ThinkerStatus): string | null {
  if (status.state === 'downloading') return "Getting Yuri's opencode ready…"
  if (status.state === 'version_mismatch') {
    return status.schema
      ? "Your opencode is newer than Yuri's. Yuri needs an update."
      : `Yuri's opencode didn't start (version ${status.found ?? 'unknown'}).`
  }
  return null
}

/** One brain's status as the daemon lists it (`thinker_status.statuses`, configured brains only). */
export interface BrainStatusLite { agent: string; state: string; detail?: string }

interface ThinkerState {
  status: ThinkerStatus
  statuses: BrainStatusLite[]
  /** Answer to the last "Open in terminal" click; null while none is pending or shown. */
  terminal: { ok: boolean; error?: string } | null
  /** The session the last "Open in terminal" click was for, so another job's panel doesn't show its error. */
  terminalFor: string | null
  setStatus: (status: ThinkerStatus, statuses?: BrainStatusLite[]) => void
  setTerminal: (result: { ok: boolean; error?: string } | null) => void
  askTerminal: (sessionId: string) => void
}

export const useThinkerStore = create<ThinkerState>((set) => ({
  // Assume idle until the daemon says otherwise: claiming a fault before the snapshot
  // arrives would flash a scary, wrong prompt on every connect.
  status: { state: 'idle', binary: null },
  statuses: [],
  terminal: null,
  terminalFor: null,
  setStatus: (status, statuses) => set(statuses ? { status, statuses } : { status }),
  setTerminal: (terminal) => set({ terminal }),
  askTerminal: (sessionId) => set({ terminal: null, terminalFor: sessionId }),
}))
