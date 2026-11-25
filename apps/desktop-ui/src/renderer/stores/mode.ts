import { create } from 'zustand'

/** The main window is either Yuri's voice-first shell or Yuri IDE. Remembered per window (a convenience: it may be lost). */
export type WindowMode = 'yuri' | 'ide'
const KEY = 'yuri_window_mode'

function load(): WindowMode {
  try { return localStorage.getItem(KEY) === 'ide' ? 'ide' : 'yuri' } catch { return 'yuri' }
}
function save(m: WindowMode): void {
  try { localStorage.setItem(KEY, m) } catch { /* private window or blocked storage: just not remembered */ }
}

export const useModeStore = create<{ mode: WindowMode; setMode(m: WindowMode): void; toggle(): void }>((set, get) => ({
  mode: load(),
  setMode: (mode) => { save(mode); set({ mode }) },
  toggle: () => get().setMode(get().mode === 'ide' ? 'yuri' : 'ide'),
}))
