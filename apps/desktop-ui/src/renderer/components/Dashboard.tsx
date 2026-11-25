import { useCallback, useEffect, useRef, useState } from 'react'
import { Rail, Stage } from './shell'
import { useThinkerStore } from '../stores/thinker'
import ErrorToaster from './ErrorToaster'
import ApprovalToasts from './ApprovalToasts'
import MacPermissionCard from './MacPermissionCard'
import ShowcaseContainer from './showcase/ShowcaseContainer'
import RoutineResultCard from './RoutineResultCard'
import SuggestionCards from './SuggestionCard'
import SetupGate, { useSetupNeeded } from './setup/SetupGate'
import { useConnectionStore, type DisplayState } from '../stores/connection'
import { useEngagementStore, type EngagementConfig } from '../stores/engagement'
import type { SettingsUpdate } from '../stores/settings'
import type { ModelsConfig } from '../stores/models'
import { useDaemonSocket } from '../hooks/useDaemonSocket'
import { useScreenShare } from '../hooks/useScreenShare'
import { useWakeWordSync } from '../hooks/useWakeWordSync'
import { useSharedSession } from '../hooks/useSharedSession'
import { subscribeMicMuted } from '../lib/mute'
import { useSetupStore, type Permission } from '../stores/setup'
import { useMacPermissions } from '../hooks/useMacPermissions'
import { useModeStore } from '../stores/mode'
import IdeShell from './ide/IdeShell'

/**
 * The dashboard window: rail | stage.
 *
 * This owns the daemon link, the screen-capture loop and the shared-session
 * wiring, and hands the stage nothing but callbacks — so the whole visual shell
 * (Stage and everything under it) stays free of transport concerns.
 */

/**
 * Cheap frame-difference check on a 16×16 thumbnail. The screen is usually
 * still, and sending an identical frame is a Gemini request spent on nothing.
 */
function isFrameSignificantlyDifferent(
  currImgData: ImageData,
  prevImgData: ImageData,
  threshold = 12,
): boolean {
  const data1 = currImgData.data
  const data2 = prevImgData.data
  let changedPixels = 0
  const totalChecked = data1.length / 4
  for (let i = 0; i < data1.length; i += 16) {
    const rDiff = Math.abs(data1[i] - data2[i])
    const gDiff = Math.abs(data1[i + 1] - data2[i + 1])
    const bDiff = Math.abs(data1[i + 2] - data2[i + 2])
    if (rDiff > threshold || gDiff > threshold || bDiff > threshold) changedPixels++
  }
  return changedPixels / (totalChecked / 4) > 0.045
}

export default function Dashboard() {
  const status = useConnectionStore((s) => s.status)
  const daemonState = useConnectionStore((s) => s.daemonState)

  const [projectDirs, setProjectDirs] = useState<string[]>([])

  // The same accessor the tray uses. Hardcoding 9600 here meant a daemon moved
  // with YURI_PORT was reachable from the tray and not from this window.
  const daemonPort = (window as any).yuri?.getDaemonPort
    ? (window as any).yuri.getDaemonPort()
    : 9600
  const daemon = useDaemonSocket(daemonPort, setProjectDirs)
  useMacPermissions(daemon.sendRawJSON)
  const screenShare = useScreenShare(
    useCallback(() => {
      daemon.sendRawJSON({
        type: 'mac_permission_raise',
        kind: 'screen',
        reason: "So she can see what's on your screen.",
        feature: 'start_seeing',
      })
    }, [daemon.sendRawJSON]),
  )

  // The wake-word engine is hosted in the tray window; this window is the
  // control surface — it owns the settings UI and mirrors live engine status.
  useWakeWordSync('control')

  // Share one live session with the tray window: mirror its state, route
  // control to it.
  const { sharedConnect, sharedDisconnect } = useSharedSession(daemon.connect, daemon.disconnect)

  // Mute is shared across windows, and either one can set it.
  useEffect(subscribeMicMuted, [])

  // ---- first-run setup -----------------------------------------------------
  const setupNeeded = useSetupNeeded()
  const mode = useModeStore((s) => s.mode)
  // ⌘⇧Y switches between Yuri and Yuri IDE from either shell. Voice is untouched: the Live session
  // belongs to the window, not to the mode.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey && e.key.toLowerCase() === 'y') { e.preventDefault(); useModeStore.getState().toggle() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const hasKey = useSetupStore((s) => s.hasKey)
  const setDaemonStatus = useSetupStore((s) => s.setDaemonStatus)
  const setMicPermission = useSetupStore((s) => s.setMicPermission)
  const setScreenPermission = useSetupStore((s) => s.setScreenPermission)

  // Readiness has two halves. The key comes from config.json via the main
  // process, so it is known before the daemon is even up; the permissions come
  // from the OS. (The link's `setup_status` snapshot also carries the key half —
  // opening the link is free now, since only `start_session` starts a session.)
  useEffect(() => {
    const api = (window as any).yuri
    if (!api?.getSetupState) return
    void (async () => {
      setDaemonStatus(await api.getSetupState())
      setMicPermission((await api.getMediaPermission?.('microphone')) as Permission)
      setScreenPermission((await api.getMediaPermission?.('screen')) as Permission)
    })()
  }, [setDaemonStatus, setMicPermission, setScreenPermission])

  // Verifying and saving a key go over the daemon link, which useDaemonSocket
  // holds from launch — no mic, no session — so setup needs no socket of its own.

  // Setup just finished: start voice so Yuri can actually hear them. Only when
  // the gate was genuinely up — an install that was already fine must not start
  // listening unbidden on launch.
  const gateWasShown = useRef(false)
  if (setupNeeded) gateWasShown.current = true

  useEffect(() => {
    if (hasKey === null || setupNeeded || !gateWasShown.current) return
    sharedConnect()
  }, [hasKey, setupNeeded, sharedConnect])

  // ---- the screen-capture loop -------------------------------------------
  useEffect(() => {
    const ss = screenShare
    const ds = daemon
    if (
      !ss.screenSharingActive ||
      ss.screenAnalysisPaused ||
      !ss.hiddenVideoRef.current ||
      !ss.hiddenCanvasRef.current
    ) return

    const captureAndDeliver = () => {
      const video = ss.hiddenVideoRef.current
      const canvas = ss.hiddenCanvasRef.current
      if (!video || !canvas) return
      if (video.videoWidth === 0 || video.videoHeight === 0) return

      const maxLimit = 800
      const factor = Math.min(1, maxLimit / video.videoWidth)
      const width = Math.round(video.videoWidth * factor)
      const height = Math.round(video.videoHeight * factor)
      canvas.width = width
      canvas.height = height

      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(video, 0, 0, width, height)

      const diffCanvas = document.createElement('canvas')
      diffCanvas.width = 16
      diffCanvas.height = 16
      const diffCtx = diffCanvas.getContext('2d')
      if (diffCtx) {
        diffCtx.drawImage(canvas, 0, 0, 16, 16)
        const currentData = diffCtx.getImageData(0, 0, 16, 16)
        if (ss.previousImageDataRef.current) {
          if (!isFrameSignificantlyDifferent(currentData, ss.previousImageDataRef.current, 12)) return
        }
        ss.previousImageDataRef.current = currentData
      }

      ss.setVisionProcessing(true)
      const base64JPEG = canvas.toDataURL('image/jpeg', 0.6).split(',')[1]
      ds.sendRawJSON({ type: 'video', data: base64JPEG })
      setTimeout(() => ss.setVisionProcessing(false), 350)
    }

    let intervalMs = 1000
    if (daemonState === 'listening') intervalMs = 600
    else if (daemonState === 'speaking') intervalMs = 1800

    const timer = setInterval(captureAndDeliver, intervalMs)
    return () => clearInterval(timer)
  }, [
    screenShare.screenSharingActive,
    screenShare.screenAnalysisPaused,
    screenShare.hiddenVideoRef,
    screenShare.hiddenCanvasRef,
    screenShare.previousImageDataRef,
    daemonState,
    daemon,
  ])

  // ---- callbacks ---------------------------------------------------------
  const handleUpdateProjectDirs = useCallback((dirs: string[]) => {
    daemon.sendRawJSON({ type: 'update_project_dirs', dirs })
    setProjectDirs(dirs)
  }, [daemon])

  const handleUpdateEngagement = useCallback((config: EngagementConfig) => {
    daemon.sendRawJSON({ type: 'update_engagement', config })
    useEngagementStore.getState().setConfig(config)
  }, [daemon])

  // The daemon validates and answers with settings_config, which the store takes;
  // nothing is applied optimistically, so a rejected field is never shown as saved.
  const handleUpdateSettings = useCallback((settings: SettingsUpdate) => {
    daemon.sendRawJSON({ type: 'update_settings', settings })
  }, [daemon])

  const handleToggleConnection = useCallback(() => {
    if (status === 'disconnected') {
      sharedConnect()
    } else {
      sharedDisconnect()
      screenShare.stopScreenShare()
    }
  }, [status, sharedConnect, sharedDisconnect, screenShare])

  const handleUpdateModels = useCallback((config: ModelsConfig) => {
    daemon.sendRawJSON({ type: 'update_models', config })
  }, [daemon])

  const isScreenActive = screenShare.screenSharingActive && !screenShare.screenAnalysisPaused

  let displayState: DisplayState
  if (status === 'disconnected') displayState = 'disconnected'
  else if (status === 'connecting') displayState = 'connecting'
  else if (isScreenActive && daemonState === 'listening') displayState = 'watching'
  else if (daemonState === 'speaking') displayState = 'speaking'
  else displayState = 'listening'

  return (
    <div className="shell" data-mode={mode}>
      {mode === 'ide' ? (
        <IdeShell displayState={displayState} onToggleConnection={handleToggleConnection} onSendText={daemon.sendTextMessage} />
      ) : (<>
      <Rail />
      <Stage
        displayState={displayState}
        screenSharingActive={screenShare.screenSharingActive}
        projectDirs={projectDirs}
        onToggleConnection={handleToggleConnection}
        onStartScreenShare={screenShare.startScreenShare}
        onStopScreenShare={screenShare.stopScreenShare}
        onSendText={daemon.sendTextMessage}
        onCancelJob={(id: string) => daemon.sendRawJSON({ type: 'cancel_job', id })}
        onUpdateAgents={(agents) => daemon.sendRawJSON({ type: 'update_agents', agents })}
        onAgyHook={(action) => daemon.sendRawJSON({ type: `agy_hook_${action}` })}
        onOpenOpencode={(sessionId?: string, directory?: string) => daemon.sendRawJSON({ type: 'open_opencode', sessionId, directory })}
        onOpenTerminal={(sessionId: string, directory?: string) => { useThinkerStore.getState().askTerminal(sessionId); daemon.sendRawJSON({ type: 'brain_open_terminal', sessionId, directory }) }}
        onUpdateProjectDirs={handleUpdateProjectDirs}
        onUpdateEngagement={handleUpdateEngagement}
        onUpdateSettings={handleUpdateSettings}
        onSend={daemon.sendRawJSON}
        onMcpRestartServer={daemon.mcpRestartServer}
        onMcpRemoveServer={daemon.mcpRemoveServer}
        onMcpReload={daemon.mcpReload}
        onUpdateModels={handleUpdateModels}
        onRequestAvailableModels={() => daemon.sendRawJSON({ type: 'get_available_models' })}
        onAddGeminiKey={(key: string) => daemon.sendRawJSON({ type: 'add_gemini_key', key })}
        onRemoveGeminiKey={(index: number) => daemon.sendRawJSON({ type: 'remove_gemini_key', index })}
        onRetryLink={daemon.retryLink}
      />
      </>)}

      {setupNeeded && (
        <SetupGate
          onVerifyKey={(key) => daemon.sendRawJSON({ type: 'verify_gemini_key', key })}
          onSaveKey={(key) => {
            daemon.sendRawJSON({ type: 'add_gemini_key', key })
            // The daemon persists it (and rebroadcasts setup_status); reflect it
            // locally too so the gate closes without waiting for the round trip.
            setDaemonStatus({ hasKey: true, keyCount: 1 })
          }}
          onDownloadModel={() => daemon.sendRawJSON({ type: 'download_speaker_model' })}
        />
      )}

      {/* One stack: approvals (they block work) above problems. */}
      <div className="toaststack">
        <MacPermissionCard
          onDismiss={(kind) => daemon.sendRawJSON({ type: 'mac_permission_dismiss', kind })}
        />
        <ApprovalToasts
          onReply={(id, reply) => daemon.sendRawJSON({ type: 'permission_reply', id, reply })}
          onOpen={(sessionId, directory) => daemon.sendRawJSON({ type: 'open_opencode', sessionId, directory })}
        />
        <SuggestionCards
          onFeedback={(id, action) => daemon.sendRawJSON({ type: 'suggestion_feedback', id, action })}
          onFocus={(sessionKey) => daemon.sendRawJSON({ type: 'agent_focus', sessionKey })}
        />
        <ErrorToaster />
      </div>
      <ShowcaseContainer />
      <RoutineResultCard />
    </div>
  )
}
