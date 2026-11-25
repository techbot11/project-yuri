import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AutomationTargets, MacPermissionKind, MacPermissionStatuses } from '../main/mac-permissions-logic'

contextBridge.exposeInMainWorld('yuri', {
  /** From ~/.yuri/config.json via main (Settings → Advanced), not an env var. */
  getDaemonPort: (): number => ipcRenderer.sendSync('daemon-port'),
  /** This launch's daemon socket token; ask on every (re)connect — a restarted daemon has a new one. */
  getDaemonToken: (): string => ipcRenderer.sendSync('daemon-token'),
  /** OS thermal pressure: 'unknown' | 'nominal' | 'fair' | 'serious' | 'critical'. */
  getThermalState: (): Promise<string> => ipcRenderer.invoke('thermal-state'),
  /** Yuri IDE: native pickers (null when cancelled) and Reveal in Finder. */
  ide: {
    pickFolder: (): Promise<string | null> => ipcRenderer.invoke('ide-pick-folder'),
    pickFile: (): Promise<string | null> => ipcRenderer.invoke('ide-pick-file'),
    reveal: (p: string): Promise<void> => ipcRenderer.invoke('ide-reveal', p),
    pickFiles: (): Promise<string[]> => ipcRenderer.invoke('ide-pick-files'),
    trash: (p: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('ide-trash', p),
    /** The disk path of a file dropped from Finder (File.path is gone in recent Electron). */
    pathForFile: (f: File): string => { try { return webUtils.getPathForFile(f) } catch { return '' } },
    /** App chrome: keep the Mac awake while agents work, the Dock badge, the window zoom, a desktop notification. */
    keepAwake: (on: boolean): void => ipcRenderer.send('ide-keep-awake', on),
    badge: (n: number): void => ipcRenderer.send('ide-badge', n),
    zoom: (factor: number): void => ipcRenderer.send('ide-zoom', factor),
    notify: (title: string, body: string): void => ipcRenderer.send('ide-notify', { title, body }),
  },
  openFullDashboard: () => {
    ipcRenderer.send('open-full-dashboard')
  },
  showMiniWindow: () => {
    ipcRenderer.send('show-mini-window')
  },
  getPlatform: (): string => {
    return process.platform
  },
  /** Whether a Gemini key is configured, read from ~/.yuri/config.json. Asked
   *  here rather than over the daemon socket: connecting would make the daemon
   *  open a Live session, so a readiness check would cost voice quota. */
  getSetupState: (): Promise<{ hasKey: boolean; keyCount: number }> =>
    ipcRenderer.invoke('setup-state'),
  /** Current OS permission state, for the setup flow. Non-macOS reports granted:
   *  nothing gates these there, and a permanent "not granted" would be a lie. */
  getMediaPermission: (kind: 'microphone' | 'screen'): Promise<string> =>
    ipcRenderer.invoke('media-permission', kind),
  /** Trigger the OS microphone prompt. Resolves to whether access was granted. */
  requestMicrophone: (): Promise<boolean> => ipcRenderer.invoke('request-microphone'),
  /** Open System Settings at the relevant privacy pane — the only route left
   *  once macOS has already asked and been told no. */
  openPrivacySettings: (kind: MacPermissionKind): Promise<boolean> =>
    ipcRenderer.invoke('open-privacy-settings', kind),
  /** Read status of all five macOS permissions */
  getMacPermissions: (): Promise<{ statuses: MacPermissionStatuses; automation: AutomationTargets }> =>
    ipcRenderer.invoke('mac-permissions'),
  /** Run harmless AppleScripts to test System Events and iTerm automation */
  testAutomation: (): Promise<AutomationTargets> =>
    ipcRenderer.invoke('mac-permissions-test-automation'),
  /** Whether THIS window is on screen, pushed by main. `document.hidden` cannot
   *  answer it: a BrowserWindow created with `show: false` and never shown
   *  reports visibilityState 'visible', so every animation in it runs at full
   *  rate against a window nobody can see. Main owns the truth; it sends the
   *  current value once the page loads and again on every show/hide.
   *  Returns an unsubscribe. */
  /** Reveal a log under ~/.yuri in Finder (the Activity view's "Show log").
   *  Resolves false for anything outside ~/.yuri or a file that is gone. */
  /** Native folder picker (Settings → Memory vault). Resolves null when cancelled. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('pick-folder'),
  /** Open an obsidian:// URI. Anything else is refused by main. */
  openExternalUri: (uri: string): Promise<boolean> => ipcRenderer.invoke('open-external-uri', uri),
  revealLog: (path: string): Promise<boolean> => ipcRenderer.invoke('reveal-log', path),
  /** Open a memory note in the default editor. Main refuses anything outside the vault folders. */
  openMemoryPath: (path: string): Promise<boolean> => ipcRenderer.invoke('open-memory-path', path),
  /** Open opencode's web UI in its own window (see main's openOpencodeWindow). */
  openOpencode: (args: { url: string; username: string; password: string; path?: string }): Promise<boolean> =>
    ipcRenderer.invoke('open-opencode', args),
  /** The notch's own settings (~/.yuri/notch.json), owned by main. */
  getNotchSettings: (): Promise<unknown> => ipcRenderer.invoke('notch-settings-get'),
  setNotchSettings: (patch: Record<string, unknown>): Promise<{ settings: unknown; shortcutError?: string }> =>
    ipcRenderer.invoke('notch-settings-set', patch),
  onNotchSettings: (cb: (s: unknown) => void): (() => void) => {
    const handler = (_e: unknown, s: unknown) => cb(s)
    ipcRenderer.on('notch-settings-changed', handler)
    return () => { ipcRenderer.off('notch-settings-changed', handler) }
  },
  /** Notch window only: where it sits (notch size, or the pill on a screen without one). */
  getNotchLayout: (): Promise<unknown> => ipcRenderer.invoke('notch-layout-get'),
  onNotchLayout: (cb: (l: unknown) => void): (() => void) => {
    const handler = (_e: unknown, l: unknown) => cb(l)
    ipcRenderer.on('notch-layout', handler)
    return () => { ipcRenderer.off('notch-layout', handler) }
  },
  /** toggle/open/fold from main: the global shortcut, or the wake word. */
  onNotchCommand: (cb: (c: 'toggle' | 'open' | 'fold') => void): (() => void) => {
    const handler = (_e: unknown, c: 'toggle' | 'open' | 'fold') => cb(c)
    ipcRenderer.on('notch-command', handler)
    return () => { ipcRenderer.off('notch-command', handler) }
  },
  /** Take the mouse (pointer over what the notch draws) or let it through. */
  setNotchInteractive: (interactive: boolean) => { ipcRenderer.send('notch-interactive', interactive) },
  /** A dragged notch was dropped: the final fraction of the display width (sent once; the window never moves). */
  setNotchPosition: (fraction: number) => { ipcRenderer.send('notch-position-set', { fraction }) },
  resetNotchPosition: () => { ipcRenderer.send('notch-position-reset') },
  focusNotch: () => { ipcRenderer.send('notch-focus') },
  blurNotch: () => { ipcRenderer.send('notch-blur') },
  /** Notch window only: whether the dashboard window is focused and visible (pull once, then pushed on every change). */
  getMainWindowFocused: (): Promise<boolean> => ipcRenderer.invoke('main-window-focus-get'),
  onMainWindowFocus: (cb: (focused: boolean) => void): (() => void) => {
    const handler = (_e: unknown, p: { focused: boolean }) => cb(!!p?.focused)
    ipcRenderer.on('main-window-focus', handler)
    return () => { ipcRenderer.off('main-window-focus', handler) }
  },
  /** Why no notch shortcut is registered (taken at launch), or null. */
  getNotchShortcutError: (): Promise<string | null> => ipcRenderer.invoke('notch-shortcut-error-get'),
  onWindowVisibility: (cb: (visible: boolean) => void): (() => void) => {
    const handler = (_e: unknown, visible: boolean) => cb(visible)
    ipcRenderer.on('window-visibility', handler)
    return () => { ipcRenderer.off('window-visibility', handler) }
  },
  /** Read a local file (e.g. CSV, JSON, markdown, code) for the showcase viewer */
  readLocalFile: (path: string): Promise<{ ok: boolean; content?: string; path?: string; error?: string }> =>
    ipcRenderer.invoke('read-local-file', path),
  /** Open a file or document in macOS default application (e.g. Preview) */
  openPath: (path: string): Promise<boolean> =>
    ipcRenderer.invoke('open-file-path', path),
  /** Convert a local path to a yuri-file:// URL for embedding */
  toYuriFileUrl: (path: string): string => {
    let clean = (path || '').trim()
    if (clean.startsWith('~/')) return `yuri-file://~/${clean.slice(2)}`
    if (!clean.startsWith('/')) clean = '/' + clean
    return `yuri-file://${encodeURI(clean)}`
  },
  /** Copy text to clipboard using Electron's clipboard API */
  copyText: (text: string): Promise<void> =>
    ipcRenderer.invoke('copy-text', text),
})