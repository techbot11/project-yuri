import { create } from 'zustand'
import type { OpenRequest, PanelRef } from '../lib/ide-panels'

/**
 * Yuri IDE's tabbed panes as the rest of the UI sees them: which file tabs have unsaved edits, and a way
 * to open (or focus) a session, file or diff tab from anywhere. The mounted Workspace registers itself as
 * the opener; a request made before it mounts is kept and replayed.
 */
export interface IdeWorkspaceState {
  dirty: Record<string, boolean>
  setDirty(panelId: string, dirty: boolean): void
  open(req: OpenRequest): void
  /** The focused tab (the status bar and the Changes panel follow it). */
  active: PanelRef | null
  setActive(ref: PanelRef | null): void
  /** The left column's view, and a counter that asks the files view to focus its search box (⌘⇧F). */
  sidebarTab: 'sessions' | 'files'
  setSidebarTab(tab: 'sessions' | 'files'): void
  searchFocus: number
  focusSearch(): void
}

let opener: ((req: OpenRequest) => void) | null = null
let pending: OpenRequest | null = null

export function setWorkspaceOpener(fn: ((req: OpenRequest) => void) | null): void {
  opener = fn
  if (fn && pending) { const p = pending; pending = null; fn(p) }
}

export const useIdeWorkspace = create<IdeWorkspaceState>((set) => ({
  dirty: {},
  setDirty: (panelId, dirty) => set((s) => {
    if (!!s.dirty[panelId] === dirty) return s
    const next = { ...s.dirty }
    if (dirty) next[panelId] = true
    else delete next[panelId]
    return { dirty: next }
  }),
  open: (req) => { if (opener) opener(req); else pending = req },
  active: null,
  setActive: (active) => set({ active }),
  sidebarTab: 'sessions',
  setSidebarTab: (sidebarTab) => set({ sidebarTab }),
  searchFocus: 0,
  focusSearch: () => set((s) => ({ sidebarTab: 'files', searchFocus: s.searchFocus + 1 })),
}))
