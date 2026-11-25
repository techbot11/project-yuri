import { app, BrowserWindow, shell, session, Tray, Menu, nativeImage, ipcMain, desktopCapturer, systemPreferences, dialog, protocol, net, powerMonitor, powerSaveBlocker, Notification } from 'electron'
import { KeepAwake, NotifyLimiter, badgeCount, notificationText, zoomFactor } from './ide-os'
import { pathToFileURL } from 'url'

app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer')
import { join, resolve, sep } from 'path'
import { homedir } from 'os'
import { fork, ChildProcess } from 'child_process'
import { Socket } from 'net'
import { randomBytes } from 'crypto'
import { readDaemonPort, readDaemonToken, readSetupState } from './setup-state'
import { shouldCycle } from './unfreeze'
import { createDockSync } from './dock-presence'
import { isTrashable, readTrashRoots } from './ide-trash'
import { existsSync, readFileSync } from 'fs'
import { allowedMemoryRoots, canOpenMemoryPath, isSafeExternalUrl } from './memory-paths'
import { resolveShowcasePath } from './showcase-paths'
import { readMacPermissions, testAutomation } from './mac-permissions'
import { PANES, type MacPermissionKind } from './mac-permissions-logic'
import { loadNotchSettings, saveNotchSettings } from '@yuri/agent-watch/node'
import { createNotchWindow, destroyNotchWindow, notchWindow, registerNotchIpc, sendNotchCommand, updateNotchWindow } from './notch-window'
import { mergeNotchSettings, type NotchSettings } from '@yuri/agent-watch'

protocol.registerSchemesAsPrivileged([
    {
        scheme: 'yuri-file',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            bypassCSP: true,
            stream: true,
        },
    },
])



let isQuitting = false

/**
 * opencode's own web UI, served by the opencode server Yuri runs for her thinker
 * and background agents — the live view of every job session. One window,
 * reused; closing it only hides it, so it is a click away while a job runs.
 */
let opencodeWindow: BrowserWindow | null = null
/** Credentials for exactly one origin: Yuri's own opencode server. Answered to
 *  HTTP Basic challenges from that origin and nothing else. */
let opencodeAuth: { origin: string; username: string; password: string } | null = null

function isLocalOpencodeUrl(raw: string): URL | null {
    try {
        const u = new URL(raw)
        return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') ? u : null
    } catch {
        return null
    }
}

/**
 * v2's web UI signs in by cookie: POST /api/pair (Basic) returns a single-use code, and
 * navigating the window to /auth/connect/<code> sets `opencode_session_<port>` and redirects
 * home. Then the deep link loads with the cookie. The password never goes in a URL; if
 * pairing fails the Basic login handler below still answers the server's challenge.
 */
async function loadOpencodeTarget(win: BrowserWindow, origin: string, target: string): Promise<void> {
    if (opencodeAuth && opencodeAuth.origin === origin) {
        try {
            const basic = Buffer.from(`${opencodeAuth.username}:${opencodeAuth.password}`).toString('base64')
            const res = await fetch(new URL('/api/pair', origin), { method: 'POST', headers: { Authorization: `Basic ${basic}` }, signal: AbortSignal.timeout(5000) })
            const body = res.ok ? ((await res.json()) as { code?: unknown }) : null
            if (body && typeof body.code === 'string' && /^[A-Za-z0-9_-]{10,64}$/.test(body.code) && !win.isDestroyed()) {
                await win.loadURL(new URL(`/auth/connect/${body.code}`, origin).toString())
            }
        } catch { /* fall back to the Basic login handler */ }
    }
    if (!win.isDestroyed()) void win.loadURL(target).catch(() => {})
}

const OPENCODE_PARTITION = 'persist:opencode'
let opencodeSessionReady = false

/** Electron grants every permission a session's pages ask for unless told otherwise; opencode's needs only copy. */
function prepareOpencodeSession(): void {
    if (opencodeSessionReady) return
    opencodeSessionReady = true
    const s = session.fromPartition(OPENCODE_PARTITION)
    const allowed = (p: string) => p === 'clipboard-sanitized-write'
    s.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed(permission)))
    s.setPermissionCheckHandler((_wc, permission) => allowed(permission))
}

function openOpencodeWindow(args: { url: string; username: string; password: string; path?: string }): boolean {
    const base = isLocalOpencodeUrl(args.url)
    if (!base || typeof args.password !== 'string' || !args.password) return false
    const path = typeof args.path === 'string' && args.path.startsWith('/') ? args.path : '/'
    opencodeAuth = { origin: base.origin, username: args.username || 'opencode', password: args.password }
    const target = new URL(path, base.origin).toString()

    if (opencodeWindow && !opencodeWindow.isDestroyed()) {
        if (opencodeWindow.webContents.getURL() !== target) void loadOpencodeTarget(opencodeWindow, base.origin, target)
        if (opencodeWindow.isMinimized()) opencodeWindow.restore()
        opencodeWindow.show()
        opencodeWindow.focus()
        return true
    }

    prepareOpencodeSession()
    opencodeWindow = new BrowserWindow({
        width: 1180,
        height: 780,
        minWidth: 520,
        minHeight: 420,
        title: 'opencode — Yuri',
        backgroundColor: '#1a1917',
        icon: join(__dirname, 'app-logo.png'),
        // A third-party page: no preload, so it never sees Yuri's bridge. Its own persistent
        // session keeps opencode's sign-in cookie (and storage) out of the default session that
        // Yuri's windows use, and out of reach of the mic/screen grants made there.
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: OPENCODE_PARTITION },
    })
    const origin = base.origin
    // Links out of opencode (docs, GitHub) go to the user's browser; the window
    // itself stays on Yuri's opencode server.
    opencodeWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (!url.startsWith(origin)) { if (isSafeExternalUrl(url)) void shell.openExternal(url) }
        else void opencodeWindow?.loadURL(url)
        return { action: 'deny' }
    })
    opencodeWindow.webContents.on('will-navigate', (e, url) => {
        if (!url.startsWith(origin)) { e.preventDefault(); if (isSafeExternalUrl(url)) void shell.openExternal(url) }
    })
    // Hide, don't destroy: it is meant to be dipped into while a job runs.
    opencodeWindow.on('close', (e) => {
        if (!isQuitting) { e.preventDefault(); opencodeWindow?.hide() }
    })
    opencodeWindow.on('closed', () => { opencodeWindow = null })
    void loadOpencodeTarget(opencodeWindow, base.origin, target)
    return true
}

// The opencode server asks for HTTP Basic. Answer only for its exact origin,
// only from the opencode window — every other challenge gets the default UI.
app.on('login', (event, webContents, details, _authInfo, callback) => {
    if (!opencodeAuth || !opencodeWindow || opencodeWindow.isDestroyed()) return
    if (webContents?.id !== opencodeWindow.webContents.id) return
    try {
        if (new URL(details.url).origin !== opencodeAuth.origin) return
    } catch {
        return
    }
    event.preventDefault()
    callback(opencodeAuth.username, opencodeAuth.password)
})
let tray: Tray | null = null

// Set by electron-vite dev only; absent in a packaged build, where we load from disk.
const rendererDevURL = process.env.ELECTRON_RENDERER_URL

let miniWindow: BrowserWindow | null = null
let mainWindow: BrowserWindow | null = null
/** Keeps the Mac awake while Yuri IDE agents work (powerSaveBlocker; never a root helper). */
const ideKeepAwake = new KeepAwake(powerSaveBlocker)
const ideNotifyLimit = new NotifyLimiter()
let daemonProcess: ChildProcess | null = null

/** Why the daemon failed to start, for the dialog shown after waitForDaemon gives up. */
let daemonFailure: string | null = null
/** ~/.yuri/notch.json, read once at launch: it decides tray or notch before any window exists. */
let notchSettings: NotchSettings = loadNotchSettings()

/**
 * Make a notch settings change take effect. The notch and the tray are alternatives:
 * turning the notch on retires the tray and its window (the notch takes over the
 * wake-word listener), and turning it off brings them back. A shortcut another app owns
 * is not saved — the one still in force is.
 */
function applyNotchSettings(prev: NotchSettings, next: NotchSettings): { shortcutError?: string } {
    let r: { activeShortcut: string | null; shortcutError?: string } | null = null
    if (next.enabled && !prev.enabled) {
        destroyTray()
        miniWindow?.destroy()
        miniWindow = null
        r = startNotch(next)
    } else if (!next.enabled && prev.enabled) {
        destroyNotchWindow()
        createMiniWindow()
        createTray()
    } else if (next.enabled) {
        r = updateNotchWindow(next)
    }
    // Creating or updating the notch re-transforms the process (setVisibleOnAllWorkspaces).
    syncDockPresence()
    if (r?.shortcutError) notchSettings = { ...next, shortcut: r.activeShortcut ?? prev.shortcut }
    return r?.shortcutError ? { shortcutError: r.shortcutError } : {}
}

function startNotch(settings: NotchSettings) {
    return createNotchWindow(settings, {
        preload: join(__dirname, '../preload/index.js'),
        rendererDevURL,
        rendererFile: join(__dirname, '../renderer/index.html'),
        savePosition: (position) => {
            notchSettings = mergeNotchSettings(notchSettings, { position })
            saveNotchSettings(notchSettings)
            for (const w of BrowserWindow.getAllWindows()) w.webContents.send('notch-settings-changed', notchSettings)
        },
        prepare: (win) => {
            trackVisibility(win)
            attachContextMenu(win)
            win.webContents.setWindowOpenHandler((details) => {
                if (isSafeExternalUrl(details.url)) void shell.openExternal(details.url)
                return { action: 'deny' }
            })
        },
    })
}

// Per launch. Only the daemon this main forks gets it; otherwise the windows use
// the token that daemon wrote to ~/.yuri/daemon-token (readDaemonToken).
const daemonToken = randomBytes(32).toString('hex')
let forkedDaemonToken: string | null = null

function spawnDaemon(): void {
    const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged

    // In dev mode, turbo dev already starts the daemon - don't spawn a second one
    if (isDev) {
        console.log('[YURI:main] Dev mode: skipping daemon spawn (turbo manages it)')
        return
    }

    // fork() takes a MODULE PATH, not a command. It used to be called as
    // fork('node', [daemonPath]), which asks Node to run a module literally named
    // `node` — so every packaged build died with
    //   Cannot find module '<cwd>/node'
    // and the app came up with no daemon at all: no ~/.yuri/config.json, no
    // SQLite, nothing persisted.
    //
    // Passing the bundle directly also drops the dependency on a system Node
    // being installed and on PATH. Electron's fork() runs the child with its own
    // binary under ELECTRON_RUN_AS_NODE, so the daemon uses the Node that ships
    // inside the app. That is why its native modules are staged against
    // Electron's ABI — see scripts/stage-daemon-deps.mjs.
    const daemonPath = join(process.resourcesPath, 'daemon', 'dist', 'index.cjs')

    if (!existsSync(daemonPath)) {
        daemonFailure = `The daemon bundle is missing from the app (${daemonPath}).`
        console.error(`[YURI:main] ${daemonFailure}`)
        return
    }

    try {
        daemonProcess = fork(daemonPath, [], {
            // cwd matters: the daemon resolves its external modules by walking up
            // from here, and Resources/daemon/node_modules is what the packaged
            // app ships.
            cwd: join(process.resourcesPath, 'daemon'),
            // The socket token and the only origin the packaged renderer has
            // (the daemon's socket-auth.ts). The daemon removes the token from
            // its env before spawning anything.
            env: { ...process.env, YURI_DAEMON_TOKEN: daemonToken, YURI_ALLOWED_ORIGINS: 'file://' },
            stdio: 'pipe',
        })
    } catch (err) {
        daemonFailure = `Could not start the daemon: ${(err as Error).message}`
        console.error(`[YURI:main] ${daemonFailure}`)
        return
    }
    forkedDaemonToken = daemonToken

    daemonProcess.stdout?.on('data', (data: Buffer) => {
        console.log(data.toString().trim())
    })

    // Keep the tail of stderr: when the daemon dies on startup this is the only
    // explanation anyone gets, and it is what the failure dialog shows.
    let stderrTail = ''
    daemonProcess.stderr?.on('data', (data: Buffer) => {
        const text = data.toString()
        stderrTail = (stderrTail + text).slice(-2000)
        console.error(text.trim())
    })

    // Without a listener, an 'error' here is an unhandled EventEmitter error and
    // takes the main process with it.
    daemonProcess.on('error', (err) => {
        daemonFailure = `Could not start the daemon: ${err.message}`
        console.error(`[YURI:main] ${daemonFailure}`)
        daemonProcess = null
    })

    daemonProcess.on('exit', (code) => {
        console.log(`[YURI:main] Daemon exited with code ${code}`)
        if (code !== 0 && code !== null) {
            const detail = stderrTail.trim().split('\n').slice(-4).join('\n')
            daemonFailure = `The daemon exited with code ${code}.` + (detail ? `\n\n${detail}` : '')
        }
        daemonProcess = null
    })
}

function checkPort(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = new Socket()
        socket.setTimeout(300)

        socket.on('connect', () => {
            socket.destroy()
            resolve(true)
        })

        socket.on('error', () => {
            socket.destroy()
            resolve(false)
        })

        socket.on('timeout', () => {
            socket.destroy()
            resolve(false)
        })

        socket.connect(port, 'localhost')
    })
}

function waitForDaemon(port: number, retries = 30, interval = 500): Promise<void> {
    return new Promise((resolve, reject) => {
        let attempts = 0

        const check = () => {
            attempts++
            const socket = new Socket()
            socket.setTimeout(300)

            socket.on('connect', () => {
                socket.destroy()
                resolve()
            })

            socket.on('error', () => {
                socket.destroy()
                if (attempts >= retries) {
                    reject(new Error(`Daemon did not start after ${retries} attempts`))
                } else {
                    setTimeout(check, interval)
                }
            })

            socket.on('timeout', () => {
                socket.destroy()
                if (attempts >= retries) {
                    reject(new Error(`Daemon did not start after ${retries} attempts`))
                } else {
                    setTimeout(check, interval)
                }
            })

            socket.connect(port, 'localhost')
        }

        check()
    })
}


/**
 * Tell a window whether it is actually on screen.
 *
 * Chromium's own answer is wrong for us: a BrowserWindow created with
 * `show: false` and never shown reports `document.visibilityState === 'visible'`
 * (verified on Electron 35 — `hide()`, `showInactive()+hide()` and `minimize()`
 * all leave it 'visible'; only a real `show()` followed by `hide()` flips it,
 * and that flashes the window at the user). The tray window is built at startup
 * and usually never opened, so its renderer was animating the orb at full rate
 * for the whole session — a measured ~18% CPU, plus its share of the GPU
 * process, for pixels nobody could see.
 *
 * `isVisible()` in main is authoritative, so main pushes it. The renderer
 * assumes visible until the first message, which keeps the main window drawing
 * immediately on launch; the correction arrives a frame or two later.
 */
/**
 * A right-click menu for Yuri's own windows. Electron ships none, so selected
 * conversation text had no Copy on right-click, and text fields had no
 * Cut/Paste. Built from roles, so the OS does the actual clipboard work.
 */
function attachContextMenu(win: BrowserWindow) {
    win.webContents.on('context-menu', (_e, params) => {
        const { editFlags, isEditable, selectionText } = params
        const hasSelection = selectionText.trim().length > 0
        if (!isEditable && !hasSelection) {
            // Nothing to act on — offer Select All only where there is text to grab.
            Menu.buildFromTemplate([{ role: 'selectAll' }]).popup({ window: win })
            return
        }
        const template: Electron.MenuItemConstructorOptions[] = isEditable
            ? [
                { role: 'cut', enabled: editFlags.canCut },
                { role: 'copy', enabled: editFlags.canCopy },
                { role: 'paste', enabled: editFlags.canPaste },
                { type: 'separator' },
                { role: 'selectAll' },
            ]
            : [{ role: 'copy', enabled: editFlags.canCopy }, { type: 'separator' }, { role: 'selectAll' }]
        Menu.buildFromTemplate(template).popup({ window: win })
    })
}

function trackVisibility(win: BrowserWindow) {
    const push = () => {
        if (win.isDestroyed()) return
        win.webContents.send('window-visibility', win.isVisible() && !win.isMinimized())
    }
    // did-finish-load, not ready-to-show: a window that is never shown never
    // fires ready-to-show, which is precisely the case this exists for.
    win.webContents.on('did-finish-load', push)
    // Listed one by one rather than looped: BrowserWindow.on is overloaded per
    // event name, so a union of names matches no overload.
    win.on('show', push)
    win.on('hide', push)
    win.on('minimize', push)
    win.on('restore', push)
}

/**
 * Wake a window that macOS hid and Chromium never woke up.
 *
 * cmd-H correctly marks the page hidden and stops its frame loop. Coming back
 * does not reliably undo it: on Electron 35 the page can sit at
 * visibilityState 'hidden' with requestAnimationFrame dead — measured at 0
 * ticks in 2s — while main's own `isVisible()` says true. The window is on
 * screen and frozen. This predates the visibility gate: a bare
 * `document.hidden` guard was stuck exactly the same way, because the page
 * never gets told it is visible again.
 *
 * Of the repairs tried (setBackgroundThrottling, focus, moveTop, invalidate,
 * a bounds nudge, an opacity nudge) only hide-then-show actually clears it.
 * That is a visible flash, so it is spent only on a window we have PROVEN is
 * in the bad state — main says visible, the page says hidden. In the normal
 * case this costs one `document.visibilityState` read and does nothing.
 */
/** Long enough for macOS to process the hide before the show. Measured: 50ms
 *  and 150ms both wake the renderer, 0ms is a no-op (the two calls coalesce
 *  and nothing happens) and 300ms lets the hidden state reassert. */
const WAKE_CYCLE_MS = 150

const pause = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms) })

/** Whether the RENDERER thinks it is hidden, as opposed to what main believes. */
async function pageIsHidden(win: BrowserWindow): Promise<boolean> {
    try {
        return (await win.webContents.executeJavaScript('document.visibilityState', true)) === 'hidden'
    } catch {
        return false  // window went away mid-check; nothing to repair
    }
}

let unfreezing = false
/** When each window was last cycled — see UNFREEZE_COOLDOWN_MS. */
const lastCycle = new Map<number, number>()
async function unfreezeIfStuck(win: BrowserWindow) {
    if (unfreezing || win.isDestroyed()) return
    const check = async () => !win.isDestroyed() && shouldCycle({
        // Only Yuri's own pages. The opencode window is a third-party page —
        // and, overlapping the main window, it was what kept reading "hidden".
        own: win === mainWindow || win === miniWindow,
        visible: win.isVisible(),
        minimized: win.isMinimized(),
        focused: win.isFocused(),
        pageHidden: await pageIsHidden(win),
        msSinceLastCycle: lastCycle.has(win.id) ? Date.now() - lastCycle.get(win.id)! : null,
    })
    if (!(await check())) return
    // Re-check after the await: the user may have hidden or left it since.
    if (!(await check())) return

    unfreezing = true
    lastCycle.set(win.id, Date.now())
    console.log('[YURI:main] Window on screen but frozen after unhide — cycling it to wake the renderer')
    try {
        // The cycle does not always take: it landed 3 times in 4 under test, so
        // the result is verified and retried rather than assumed.
        for (let attempt = 0; attempt < 3; attempt++) {
            if (win.isDestroyed() || !win.isVisible()) break
            win.hide()
            await pause(WAKE_CYCLE_MS)
            if (win.isDestroyed()) break
            win.show()
            await pause(500)
            if (win.isDestroyed() || !(await pageIsHidden(win))) break
        }
    } finally {
        unfreezing = false
        // Anything that changed during the cycle was skipped by the pause.
        syncDockPresence()
    }
}

/** macOS only: nothing else hides an app out from under its renderer. */
function watchForFrozenWindows() {
    if (process.platform !== 'darwin') return
    const wake = (win?: BrowserWindow) => {
        // A beat for the unhide to settle, or we read a transient 'hidden'
        // and cycle a window that was about to recover on its own.
        setTimeout(() => {
            // Only the window the user just brought forward. Every OTHER window
            // may be covered, and macOS reports a covered window as hidden too —
            // checking all of them is what turned this into a loop.
            const w = win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow()
            if (w) void unfreezeIfStuck(w)
        }, 400)
    }
    app.on('did-become-active', () => wake())
    app.on('activate', () => wake())
    app.on('browser-window-focus', (_e, w) => wake(w))
}

/** The dashboard is what the user is looking at: visible, not minimized, and the focused window. */
function dashboardFocused(): boolean {
    const w = mainWindow
    return !!w && !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused()
}

/** Tell the notch (it shows no cue or bubble over the dashboard). Sent on every state edge. */
function sendMainFocus(): void {
    const w = notchWindow()
    if (w) w.webContents.send('main-window-focus', { focused: dashboardFocused() })
}

/**
 * Minimizing the dashboard sends it to where Yuri lives — the notch, or the tray when the
 * notch is off — not into the Dock: the window hides and the Dock icon goes with it, until
 * the dashboard is opened again from the notch's "Open Yuri" or the tray menu.
 */
function sendDashboardAway(): void {
    mainWindow?.hide()
    syncDockPresence()
    sendMainFocus()
}

/**
 * Apply `dockShouldShow`: in the Dock and ⌘-Tab while the dashboard is on screen, out of
 * them while Yuri lives in the notch or the tray. Called after every
 * `setVisibleOnAllWorkspaces` (notch create/update, tray window) and on every dashboard
 * show/hide edge, because that call transforms the whole process on macOS and would
 * otherwise drop the open dashboard out of the app switcher.
 *
 * Trade-off: Electron's transform is kept (no `skipTransformProcessType`), since macOS
 * lets only an accessory app's windows float over OTHER apps' full-screen spaces. So
 * while the dashboard is visible the notch may not show over another app's full-screen
 * space; once the dashboard is hidden Yuri is an accessory app again and it does.
 */
const dockSync = process.platform === 'darwin' && app.dock
    ? createDockSync({
        dock: app.dock,
        state: () => {
            const w = mainWindow
            const exists = !!w && !w.isDestroyed()
            return { exists, visible: exists && w.isVisible(), minimized: exists && w.isMinimized() }
        },
        // The unfreeze cycle hides and re-shows the dashboard on purpose; following that
        // transient hide would flick the Dock icon and re-activate the app mid-repair.
        // It syncs once when it is done.
        paused: () => unfreezing,
    })
    : null

function syncDockPresence(): void {
    dockSync?.()
}

/** Bring the dashboard back (creating it if needed), and the Dock icon with it. */
async function showDashboard(): Promise<void> {
    // Back to a regular app first, or the window can come up without activating.
    if (process.platform === 'darwin' && app.dock && !app.dock.isVisible()) await app.dock.show()
    if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow()
        return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
}

/** The menu-bar icon and its menu. Not built while Yuri lives in the notch. */
function createTray(): void {
    if (tray) return
    // Setup Tray
    const iconPath = join(__dirname, '..', '..', 'tray-login.png')
    console.log('[YURI:main] Loading tray icon from:', iconPath)
    let trayImage = nativeImage.createFromPath(iconPath)
    if (trayImage.isEmpty()) {
        console.error('[YURI:main] Failed to load tray icon image')
    }
    // Resize for tray (26x26 for macOS menubar)
    trayImage = trayImage.resize({ width: 26, height: 26 })
    // Enable template image for automatic dark/light mode adaptation on macOS
    if (process.platform === 'darwin') {
        trayImage.setTemplateImage(true)
    }
    tray = new Tray(trayImage)
    tray.setToolTip('Yuri AI')
    console.log('[YURI:main] Tray created successfully')

    const contextMenu = Menu.buildFromTemplate([
        {
            label: 'Show Full Dashboard', click: () => { void showDashboard() }
        },
        { type: 'separator' },
        {
            label: 'Quit Yuri', click: () => {
                isQuitting = true
                app.quit()
            }
        }
    ])

    tray.on('click', (event, bounds) => {
        toggleMiniWindow(bounds)
    })
    tray.on('right-click', () => {
        tray?.popUpContextMenu(contextMenu)
    })
}

function destroyTray(): void {
    tray?.destroy()
    tray = null
}

function createMiniWindow() {
    miniWindow = new BrowserWindow({
        width: 350,
        height: 450,
        show: false,
        frame: false,
        resizable: false,
        alwaysOnTop: true,
        fullscreenable: false,
        icon: join(__dirname, 'app-logo.png'),
        webPreferences: {
            plugins: true,
            preload: join(__dirname, '../preload/index.js'),
            sandbox: false,
        },
    })

    trackVisibility(miniWindow)
    attachContextMenu(miniWindow)
    // Same rule as the main window: only web/mail links leave the app, and never as a new window.
    miniWindow.webContents.setWindowOpenHandler((details) => {
        if (isSafeExternalUrl(details.url)) void shell.openExternal(details.url)
        return { action: 'deny' }
    })

    miniWindow.on('blur', () => {
        miniWindow?.hide()
    })

    // electron-vite injects the dev server's actual URL; the port shifts when 5173 is taken
    if (rendererDevURL) {
        miniWindow.loadURL(`${rendererDevURL}/#/mini`)
    } else {
        miniWindow.loadFile(join(__dirname, '../renderer/index.html'), { hash: '/mini' })
    }
}

function toggleMiniWindow(bounds: any) {
    if (!miniWindow) createMiniWindow()

    if (miniWindow?.isVisible()) {
        miniWindow.hide()
        return
    }

    showMiniWindowAt(bounds)
}

function showMiniWindowAt(bounds: any) {
    if (!miniWindow) createMiniWindow()

    const { screen } = require('electron')
    const { x, y, width, height } = bounds

    // Calculate position centered on tray icon
    const winX = Math.round(x + (width / 2) - (350 / 2))
    const winY = Math.round(y + height)

    // Ensure window stays within screen bounds
    const primaryDisplay = screen.getPrimaryDisplay()
    const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize

    const finalX = Math.max(0, Math.min(winX, screenWidth - 350))
    const finalY = Math.max(0, Math.min(winY, screenHeight - 450))

    miniWindow?.setPosition(finalX, finalY, false)

    // On macOS, if main window is in fullscreen, ensure mini window appears in the correct space
    if (process.platform === 'darwin' && mainWindow?.isFullScreen()) {
        mainWindow.setFullScreen(false)
        // Small delay to allow fullscreen transition
        setTimeout(() => {
            miniWindow?.show()
            miniWindow?.focus()
            miniWindow?.setAlwaysOnTop(true, 'screen-saver')
            miniWindow?.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
            syncDockPresence()
        }, 150)
    } else {
        miniWindow?.show()
        miniWindow?.focus()
        if (process.platform === 'darwin') {
            miniWindow?.setAlwaysOnTop(true, 'screen-saver')
            miniWindow?.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
            syncDockPresence()
        }
    }
}

function createWindow(): void {
    const iconPath = join(__dirname, '..', '..', 'app-logo.png')
    mainWindow = new BrowserWindow({
        width: 1000,
        height: 700,
        minWidth: 400,
        minHeight: 500,
        title: 'Yuri',
        show: false,
        // The renderer's --bg. Shown at ready-to-show, whose first frame is the boot screen
        // inlined in index.html; this covers the instant before that paints.
        backgroundColor: '#1a1917',
        fullscreenable: true,
        icon: iconPath,
        webPreferences: {
            plugins: true,
            preload: join(__dirname, '../preload/index.js'),
            sandbox: false,
        },
    })

    trackVisibility(mainWindow)
    attachContextMenu(mainWindow)

    mainWindow.on('ready-to-show', () => {
        mainWindow?.show()
        // The notch is created before this window at launch and has already made Yuri an
        // accessory app; the dashboard must come up in the Dock and ⌘-Tab.
        syncDockPresence()
    })

    mainWindow.on('close', (event) => {
        if (!isQuitting) {
            event.preventDefault()
            // Closing, like minimizing, sends her back to the notch (or the tray).
            sendDashboardAway()
        }
    })

    // macOS gives no "will minimize": the window takes the Dock animation, then leaves the Dock.
    mainWindow.on('minimize', () => sendDashboardAway())

    // Every edge that can change "is the dashboard in front": the notch follows it.
    mainWindow.on('focus', sendMainFocus)
    mainWindow.on('blur', sendMainFocus)
    mainWindow.on('show', sendMainFocus)
    mainWindow.on('hide', sendMainFocus)
    mainWindow.on('restore', sendMainFocus)
    mainWindow.on('closed', sendMainFocus)
    // And the Dock follows whether it is on screen (see syncDockPresence).
    mainWindow.on('show', syncDockPresence)
    mainWindow.on('hide', syncDockPresence)
    mainWindow.on('minimize', syncDockPresence)
    mainWindow.on('restore', syncDockPresence)
    mainWindow.on('closed', syncDockPresence)

    if (process.platform === 'darwin') {
        mainWindow.on('enter-full-screen', () => {
            console.log('[YURI:main] Main window entered full-screen')
        })

        mainWindow.on('leave-full-screen', () => {
            console.log('[YURI:main] Main window left full-screen')
        })
    }



    // Only web/mail links leave the app: a file:// or custom-scheme link in a rendered
    // note would otherwise have the OS open (or run) whatever it points at.
    mainWindow.webContents.setWindowOpenHandler((details) => {
        if (isSafeExternalUrl(details.url)) void shell.openExternal(details.url)
        return { action: 'deny' }
    })

    if (rendererDevURL) {
        mainWindow.loadURL(rendererDevURL)
        mainWindow.webContents.openDevTools()
    } else {
        mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
    }
}

app.whenReady().then(async () => {
    protocol.handle('yuri-file', async (request) => {
        try {
            const u = new URL(request.url)
            let targetPath = decodeURIComponent(u.pathname)
            if (u.host && u.host !== 'localhost') {
                targetPath = join('/', u.host, targetPath)
            }
            const resolved = resolveShowcasePath(targetPath)
            if (!existsSync(resolved)) {
                return new Response('File not found', { status: 404 })
            }
            return net.fetch(pathToFileURL(resolved).toString())
        } catch (err: any) {
            return new Response(`Error: ${err?.message || err}`, { status: 500 })
        }
    })

    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
        const allowed = ['media', 'mediaKeySystem', 'display-capture', 'notifications']
        callback(allowed.includes(permission))
    })

    // Electron requires a display-media handler for navigator.mediaDevices.getDisplayMedia()
    // to resolve at all — without it the renderer call silently rejects (the "Start Seeing"
    // button appears to do nothing). Auto-pick the primary screen so screen-share is one click.
    session.defaultSession.setDisplayMediaRequestHandler(
        (_request, callback) => {
            desktopCapturer
                .getSources({ types: ['screen'] })
                .then((sources) => {
                    if (!sources.length) {
                        console.error('[YURI:main] No screen sources available (check macOS Screen Recording permission).')
                        // Electron types require a video source; cast through unknown to deny cleanly.
                        callback({} as unknown as Electron.Streams)
                        return
                    }
                    console.log(`[YURI:main] Screen share → sharing "${sources[0].name}"`)
                    callback({ video: sources[0] })
                })
                .catch((err) => {
                    console.error('[YURI:main] desktopCapturer.getSources failed:', err)
                    callback({} as unknown as Electron.Streams)
                })
        },
        // Prefer the OS-native picker where the platform/Electron supports it.
        { useSystemPicker: true },
    )

    if (process.platform === 'darwin') {
        const screenAccess = systemPreferences.getMediaAccessStatus('screen')
        console.log(`[YURI:main] macOS Screen Recording permission: ${screenAccess}`)
    }
    // config.json, not YURI_PORT: Settings → Advanced is where it is changed now.
    const port = readDaemonPort()
    const alreadyRunning = await checkPort(port)

    if (!alreadyRunning) {
        spawnDaemon()
    }

    try {
        await waitForDaemon(port)
        console.log('[YURI:main] Daemon is ready')
    } catch (error) {
        // The UI still opens — the tray and settings are worth having — but a
        // window that silently cannot read your config or save anything is worse
        // than an error, so say what happened.
        console.warn('[YURI:main] Daemon not ready, starting UI anyway:', error)
        const detail = daemonFailure ?? `Nothing is listening on port ${port}.`
        dialog.showMessageBox({
            type: 'error',
            title: 'Yuri could not start her daemon',
            message: 'Yuri is running without her daemon, so she cannot read ~/.yuri/config.json, remember anything, or speak.',
            detail,
            buttons: ['Continue anyway'],
        }).catch(() => { })
    }


    if (notchSettings.enabled) {
        // No Dock sync here: the dashboard is created right after and syncs on
        // ready-to-show; syncing first would hide the Dock only to show it again.
        const r = startNotch(notchSettings)
        // Launch keeps whatever shortcut is in force; the settings view reports a clash.
        if (r.shortcutError && r.activeShortcut === null) console.warn('[YURI:main] notch shortcut unavailable:', notchSettings.shortcut)
    } else {
        createMiniWindow()
        createTray()
    }
    registerNotchIpc()

    watchForFrozenWindows()

    /**
     * OS permissions, for the setup flow.
     *
     * The daemon cannot answer any of this — permissions belong to the app
     * bundle, not the child process — so the main process owns it and the UI
     * joins it with the daemon's half of readiness.
     */
    /**
     * Does this install have an API key yet?
     *
     * Read straight from ~/.yuri/config.json rather than asked over the daemon
     * socket. Opening a socket just to ask would make the daemon start a Gemini
     * Live session — it starts one for any client once a key exists — so merely
     * checking readiness would spend voice quota and grab the mic on every
     * launch. The file is the same source the daemon loads from.
     */
    ipcMain.handle('setup-state', () => readSetupState())
    // Yuri IDE: native pickers and Finder. The renderer gets a path back only when the user chose one.
    ipcMain.handle('ide-pick-folder', async (e) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      const opts: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      return r.canceled ? null : r.filePaths[0] ?? null
    })
    ipcMain.handle('ide-pick-file', async (e) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      const opts: Electron.OpenDialogOptions = { properties: ['openFile', 'showHiddenFiles'] }
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      return r.canceled ? null : r.filePaths[0] ?? null
    })
    ipcMain.handle('ide-pick-files', async (e) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      const opts: Electron.OpenDialogOptions = { properties: ['openFile', 'openDirectory', 'multiSelections', 'showHiddenFiles'] }
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      return r.canceled ? [] : r.filePaths
    })
    // The daemon checked this path is inside a registered project; main checks again against the daemon's
    // own allow-list file (a compromised renderer cannot widen it).
    ipcMain.handle('ide-trash', async (_e, p: unknown) => {
      if (!isTrashable(p, homedir(), readTrashRoots(join(homedir(), '.yuri', 'ide', 'trash-roots.json')))) return { ok: false, error: 'Refusing to move that to the Trash' }
      try { await shell.trashItem(p); return { ok: true } } catch (err) { return { ok: false, error: (err as Error).message } }
    })
    ipcMain.handle('ide-reveal', (_e, p: unknown) => { if (typeof p === 'string' && p.startsWith('/')) shell.showItemInFolder(p) })
    // Yuri IDE app chrome: the renderer decides when, main applies.
    ipcMain.on('ide-keep-awake', (_e, on: unknown) => ideKeepAwake.set(on === true))
    ipcMain.on('ide-badge', (_e, n: unknown) => { if (process.platform === 'darwin') app.setBadgeCount(badgeCount(n)) })
    ipcMain.on('ide-zoom', (e, z: unknown) => { e.sender.setZoomFactor(zoomFactor(z)) })
    ipcMain.on('ide-notify', (_e, v: unknown) => {
      const n = notificationText(v)
      if (!n || !Notification.isSupported() || !ideNotifyLimit.allow()) return
      const note = new Notification({ title: n.title, body: n.body })
      note.on('click', () => { const w = mainWindow; if (w && !w.isDestroyed()) { w.show(); w.focus() } })
      note.show()
    })
    ipcMain.handle('main-window-focus-get', () => dashboardFocused())
    // macOS thermal pressure (NSProcessInfo.thermalState) for the Home "This Mac" card: Apple silicon
    // exposes no temperature without root, and the daemon runs as plain Node, so main answers this one.
    ipcMain.handle('thermal-state', () => powerMonitor.getCurrentThermalState())
    ipcMain.handle('notch-settings-get', () => notchSettings)
    ipcMain.handle('notch-settings-set', (_e, patch: unknown) => {
        const prev = notchSettings
        const next = mergeNotchSettings(prev, typeof patch === 'object' && patch !== null ? patch as Partial<NotchSettings> : {})
        notchSettings = next
        const result = applyNotchSettings(prev, next)
        saveNotchSettings(notchSettings)
        // Every window: the dashboard's switch and the notch's own settings must agree.
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send('notch-settings-changed', notchSettings)
        return { settings: notchSettings, ...result }
    })
    // Sync: the windows ask while rendering, before they open their socket.
    ipcMain.on('daemon-port', (e) => { e.returnValue = readDaemonPort() })
    // Sync too, asked on every (re)connect: the daemon refuses a socket without it.
    // A forked daemon that exited is replaced by whichever one is listening now.
    ipcMain.on('daemon-token', (e) => { e.returnValue = readDaemonToken(daemonProcess ? forkedDaemonToken : null) })

    ipcMain.handle('mac-permissions', async () => {
        return readMacPermissions()
    })

    ipcMain.handle('mac-permissions-test-automation', async () => {
        return testAutomation()
    })

    ipcMain.handle('media-permission', (_e, kind: 'microphone' | 'screen') => {
        if (process.platform !== 'darwin') return 'granted'  // only macOS gates these
        return systemPreferences.getMediaAccessStatus(kind)
    })

    ipcMain.handle('request-microphone', async () => {
        if (process.platform !== 'darwin') return true
        try {
            return await systemPreferences.askForMediaAccess('microphone')
        } catch {
            return false
        }
    })

    /**
     * Open the relevant System Settings pane.
     *
     * macOS only ever shows its permission prompt ONCE. After a denial the app
     * can no longer ask, so the only honest thing left is to take the user to
     * the switch — screen recording never prompts at all.
     */
    ipcMain.handle('open-privacy-settings', async (_e, kind: MacPermissionKind) => {
        if (process.platform !== 'darwin') return false
        if (!Object.prototype.hasOwnProperty.call(PANES, kind)) return false
        const pane = PANES[kind]
        if (!pane) return false

        if (kind === 'microphone') {
            const status = systemPreferences.getMediaAccessStatus('microphone')
            if (status === 'not-determined') {
                try {
                    const granted = await systemPreferences.askForMediaAccess('microphone')
                    if (granted) return true
                } catch {
                    // fall through to open pane
                }
            }
        } else if (kind === 'accessibility') {
            systemPreferences.isTrustedAccessibilityClient(true)
        }

        void shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`)
        return true
    })

    /**
     * Show a log file from the Activity view in Finder. Confined to ~/.yuri:
     * the path arrives from the renderer, and an unchecked one would let any
     * page script reveal (and so locate) arbitrary files.
     */
    /** Settings → Memory vault: choose a folder. */
    ipcMain.handle('pick-folder', async (e) => {
        const win = BrowserWindow.fromWebContents(e.sender)
        const r = win
            ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
            : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
        return r.canceled ? null : r.filePaths[0] ?? null
    })

    /** "Open in Obsidian": only obsidian:// URIs, never arbitrary schemes from a page. */
    ipcMain.handle('open-external-uri', (_e, uri: unknown) => {
        if (typeof uri !== 'string' || !uri.startsWith('obsidian://')) return false
        void shell.openExternal(uri)
        return true
    })

    ipcMain.handle('reveal-log', (_e, p: unknown) => {
        if (typeof p !== 'string') return false
        const root = resolve(homedir(), '.yuri') + sep
        const target = resolve(p)
        if (!target.startsWith(root) || !existsSync(target)) return false
        shell.showItemInFolder(target)
        return true
    })

    /** "Open in editor" for a memory note: only inside the vault folders. */
    ipcMain.handle('open-memory-path', async (_e, p: unknown) => {
        if (typeof p !== 'string') return false
        let cfg: string | null = null
        try { cfg = readFileSync(join(homedir(), '.yuri', 'config.json'), 'utf8') } catch { /* none yet */ }
        if (!canOpenMemoryPath(p, allowedMemoryRoots(homedir(), cfg))) return false
        return (await shell.openPath(resolve(p))) === ''
    })

    /** Read a local text/data file (for CSV, JSON, markdown, code showcase) */
    ipcMain.handle('read-local-file', async (_e, p: unknown) => {
        if (typeof p !== 'string' || !p.trim()) return { ok: false, error: 'Invalid path' }
        try {
            const resolved = resolveShowcasePath(p)
            if (!existsSync(resolved)) {
                return { ok: false, error: `File not found: ${resolved}` }
            }
            const content = readFileSync(resolved, 'utf8')
            return { ok: true, content, path: resolved }
        } catch (err: any) {
            return { ok: false, error: err?.message || String(err) }
        }
    })

    /** Open a local file in system default application (e.g. Preview for PDF/Image) */
    ipcMain.handle('open-file-path', async (_e, p: unknown) => {
        if (typeof p !== 'string' || !p.trim()) return false
        try {
            const resolved = resolveShowcasePath(p)
            if (!existsSync(resolved)) return false
            const err = await shell.openPath(resolved)
            return err === ''
        } catch {
            return false
        }
    })

    /** Copy text to clipboard using Electron's clipboard API (fallback for navigator.clipboard). */
    ipcMain.handle('copy-text', async (_e, text: string) => {
        const { clipboard } = require('electron')
        clipboard.writeText(text)
    })

    /** Open (or re-show) the opencode window. The renderer passes what the daemon
     *  answered to `open_opencode`; only a loopback http URL is accepted. */
    ipcMain.handle('open-opencode', (_e, args: { url: string; username: string; password: string; path?: string }) =>
        openOpencodeWindow(args ?? ({} as any)))

    ipcMain.on('show-mini-window', () => {
        // The wake word calls this; with the notch on, "Hey Yuri" opens the notch.
        if (notchWindow()) {
            sendNotchCommand('open')
            return
        }
        if (miniWindow?.isVisible()) {
            miniWindow.focus()
            return
        }
        // Position relative to the tray icon when we can; tray.getBounds() is reliable on
        // macOS/Windows. Fall back to a top-right anchor if bounds are unavailable.
        const bounds = tray?.getBounds()
        if (bounds && bounds.width > 0) {
            showMiniWindowAt(bounds)
        } else {
            const { screen } = require('electron')
            const { width: screenWidth } = screen.getPrimaryDisplay().workAreaSize
            showMiniWindowAt({ x: screenWidth - 200, y: 0, width: 0, height: 24 })
        }
    })

    ipcMain.on('open-full-dashboard', () => {
        miniWindow?.hide()
        if (!mainWindow) createWindow()
        else {
            if (process.platform === 'darwin' && mainWindow.isFullScreen()) {
                mainWindow.setFullScreen(false)
            }
            void showDashboard()
        }
    })

    createWindow()

    app.on('activate', () => {
        // The hidden dashboard and the notch always exist, so "no windows" is not the
        // test: clicking the Dock icon brings the dashboard back whenever it is hidden.
        if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) void showDashboard()
    })
})

app.on('window-all-closed', () => {
    // Overridden: keep app running in tray
})

app.on('before-quit', () => {
  ideKeepAwake.stop()
    isQuitting = true
    destroyNotchWindow()
    // Yuri IDE's session host outlives daemon restarts on purpose; quitting the app ends it.
    try {
        const rec = JSON.parse(readFileSync(join(homedir(), '.yuri', 'ide', 'host.json'), 'utf8')) as { pid?: number }
        if (typeof rec.pid === 'number' && rec.pid > 0) process.kill(rec.pid, 'SIGTERM')
    } catch { /* no host running */ }

    if (daemonProcess) {
        daemonProcess.kill()
        daemonProcess = null
    }
})