import { useUIStore } from '../stores/ui'
import { useShowcaseStore } from '../stores/showcase'
import { useMemoryGraphStore } from '../stores/memoryGraph'
import { useEffect, useRef, useCallback } from 'react'
import { PlaybackQueue, AudioStreamer, UtteranceSegmenter, detectHeadphones } from '../lib/audio'
import { setMicMutedShared } from '../lib/mute'
import { isWindowVisible } from '../lib/visibility'
import { daemonUrl, enqueue, linkRetryDelayMs, linkStateAfterFailure, voiceAfterLinkDrop } from '../lib/link'
import { useConnectionStore } from '../stores/connection'
import { useConversationStore } from '../stores/conversation'
import { useEngagementStore, isContinuousGate } from '../stores/engagement'
import { useToolsStore } from '../stores/tools'
import { useAudioStore } from '../stores/audio'
import { useMCPServersStore } from '../stores/mcp-servers'
import { useIntegrationsStore } from '../stores/integrations'
import { useRoutinesStore } from '../stores/routines'
import { useSpecialistsStore } from '../stores/specialists'
import { useActivityStore } from '../stores/activity'
import { useJobsStore } from '../stores/jobs'
import { useAgentsStore } from '../stores/agents'
import { usePermissionsStore } from '../stores/permissions'
import { useAgentWatchStore } from '../stores/agent-watch'
import { useIdeStore } from '../stores/ide'
import { IDE_UNQUEUED, applyIdeMessage, setIdeSender } from '../lib/ide-messages'
import { applyAgentMessage } from '../lib/agent-watch-messages'
import { useChatHistoryStore } from '../stores/chat-history'
import { useUsageStore } from '../stores/usage'
import { useSpendStore } from '../stores/spend'
import { useBrainTasksStore } from '../stores/brainTasks'
import { useCalendarStore } from '../stores/calendar'
import { useSystemStatsStore } from '../stores/systemStats'
import { useSuggestionsStore } from '../stores/suggestions'
import { useLessonsStore } from '../stores/lessons'
import { parseSuggestion } from '../lib/suggestions'
import { useModelsStore } from '../stores/models'
import { useThinkerStore } from '../stores/thinker'
import { lostPrimary } from '../lib/session-role'
import { useSetupStore } from '../stores/setup'
import { useSettingsStore } from '../stores/settings'
import { useVaultStore } from '../stores/vault'
import { useHarnessStore } from '../stores/harness'
import { useVoiceTeachStore } from '../stores/voiceTeach'
import { useMacPermissionsStore } from '../stores/macPermissions'
import { MAC_PERMISSION_KINDS, type MacPermissionKind } from '../lib/mac-permissions'

type ProjectDirsCallback = (dirs: string[]) => void;

/** Browser tools whose whole effect is putting something on screen. */
const DISPLAY_ONLY_TOOLS = new Set(['show_dashboard_modal', 'present_content'])

/**
 * Apply a tool's on-screen effect without performing an action or answering it.
 *
 * `tool_call` is broadcast to every window but only the primary executes, so a
 * modal Yuri pushes at the user would otherwise land only in whichever window
 * happened to have focus — including the tray, which has nowhere to show it.
 * Display-only tools are safe to apply everywhere: showing the same thing twice
 * in two windows is the point, where opening the same URL twice is a bug.
 */
function applyDisplayOnlyTool(call: { name: string; args: Record<string, any> }): void {
  if (call.name !== 'show_dashboard_modal' && call.name !== 'present_content') return
  const { title, content, type } = call.args
  useShowcaseStore.getState().openShowcase(title, content, type || 'auto')
  useUIStore.getState().openModal(title, content, type || 'text')
}

export function useDaemonSocket(port = 9600, onProjectDirs?: ProjectDirsCallback) {
  const wsRef = useRef<WebSocket | null>(null)
  const streamerRef = useRef<AudioStreamer | null>(null)
  const segmenterRef = useRef<UtteranceSegmenter | null>(null)
  const pbQueueRef = useRef<PlaybackQueue | null>(null)
  /** The analyser pump's rAF handle. Held so disconnect can actually stop it:
   *  the loop used to re-arm on `wsRef.current` being truthy, so a reconnect
   *  started a second pump while the first kept running against the new socket,
   *  and every reconnect added another. */
  const analyserRafRef = useRef(0)
  /** Timestamp of Yuri's most recent output audio chunk — for half-duplex echo suppression. */
  const lastModelAudioAtRef = useRef(0)
  /** The user wants voice in this window: `start_session` is sent (or will be,
   *  the moment the link opens). Separate from the socket, which is always held. */
  const voiceWantedRef = useRef(false)
  /** Voice actually went out on the current link (start_session sent). A drop
   *  then is a real loss; before that, Connect just waits for the link. */
  const voiceBegunRef = useRef(false)
  /** Bumped whenever voice stops, so a mic start still awaiting permission
   *  knows it was overtaken and releases what it acquired. */
  const voiceGenRef = useRef(0)
  /** Pending link reconnect, and how many attempts in a row have failed. */
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const linkAttemptRef = useRef(0)
  /** When the current run of failed attempts began (0 while the link is up). */
  const firstFailureAtRef = useRef(0)
  /** Set on unmount: a socket closing then must not schedule a reconnect. */
  const disposedRef = useRef(false)
  /** Messages queued while the link was not open; kept across a drop, flushed on open. */
  const outboxRef = useRef<string[]>([])
  /** Whether her voice is going to headphones — see bargeInAllowed. */
  const headphonesRef = useRef(false)
  /** Removes the devicechange listener that keeps headphonesRef current. */
  const stopRouteWatchRef = useRef<(() => void) | null>(null)
  /** The user talked over her: drop the rest of the cut turn's audio still in
   *  flight, until the daemon says the turn is over. */
  const bargeInHoldRef = useRef(false)

  /** Whether talking over her may cut her off (Settings → barge-in). */
  const bargeInAllowed = () => {
    const mode = useEngagementStore.getState().config.bargeIn ?? 'auto'
    return mode === 'on' || (mode === 'auto' && headphonesRef.current)
  }

  const setStatus = useConnectionStore((s) => s.setStatus)
  const setDaemonState = useConnectionStore((s) => s.setDaemonState)
  const setError = useConnectionStore((s) => s.setError)
  const pushUserText = useConversationStore((s) => s.pushUserText)
  const pushYuriText = useConversationStore((s) => s.pushYuriText)
  const setAnalyserData = useAudioStore((s) => s.setAnalyserData)
  const addLog = useToolsStore((s) => s.addLog)
  const updateLog = useToolsStore((s) => s.updateLog)

  const setMCPServers = useMCPServersStore((s) => s.setServers)
  const removeMCPServer = useMCPServersStore((s) => s.removeServer)

  /** Stop the mic, her playback and the analyser pump. The link is untouched. */
  const stopAudio = useCallback(() => {
    voiceGenRef.current++
    stopRouteWatchRef.current?.()
    stopRouteWatchRef.current = null
    bargeInHoldRef.current = false
    cancelAnimationFrame(analyserRafRef.current)
    analyserRafRef.current = 0
    if (streamerRef.current) {
      streamerRef.current.stop()
      streamerRef.current = null
    }
    if (segmenterRef.current) {
      segmenterRef.current.reset()
      segmenterRef.current = null
    }
    if (pbQueueRef.current) {
      // close(), not just stopAll(): every Connect makes a fresh AudioContext.
      pbQueueRef.current.close()
      pbQueueRef.current = null
    }
  }, [])

  /**
   * Start the mic and her playback. Runs only when the user turns voice on —
   * never at launch, where the link alone is opened — so the macOS microphone
   * prompt still belongs to the moment that explains it (setup's mic step, or
   * the user pressing Connect). macOS asks once, ever.
   */
  const startAudio = useCallback(async () => {
    const gen = voiceGenRef.current
    try {
      const outCtx = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 })
      const pbQueue = new PlaybackQueue()
      pbQueue.init(outCtx)
      pbQueueRef.current = pbQueue

      // Segment mic audio into discrete utterances and let the daemon decide
      // whether each is addressed to Yuri (engagement gate), instead of
      // streaming continuous audio that Gemini would auto-answer.
      const segmenter = new UtteranceSegmenter((base64Utterance, meta) => {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'utterance', data: base64Utterance, herVoice: meta.herVoice }))
        }
      })
      // Barge-in: sustained speech while she is talking cuts her off at once,
      // here, rather than after the utterance ends and a round trip completes.
      segmenter.onSpeechStart = () => {
        const pb = pbQueueRef.current
        if (!pb?.isPlaying || !bargeInAllowed()) return
        pb.stopAll()
        bargeInHoldRef.current = true
        setDaemonState('listening')
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'user_interrupted' }))
        }
      }
      segmenterRef.current = segmenter

      const streamer = new AudioStreamer()
      await streamer.start((base64PCM) => {
        // Muted: the mic keeps running (the analyser still drives the waveform,
        // so the user can see the meter is alive and it is *we* who are not
        // listening) but nothing is segmented or sent, so nothing reaches Yuri.
        // Reset first — a half-built utterance from before the mute must not be
        // flushed the moment it is lifted.
        if (useAudioStore.getState().micMuted) {
          segmenterRef.current?.reset()
          return
        }
        // Both windows hold a mic so both waveforms stay live and switching
        // focus costs no re-acquire, but only the window that owns audio may
        // segment and send — the daemon drops the rest anyway, and building
        // utterances twice is pure waste.
        if (!useConnectionStore.getState().isPrimary) {
          segmenterRef.current?.reset()
          return
        }
        // Half-duplex: ignore the mic while Yuri is speaking (and for a short tail after) so
        // her own voice — which slips past browser echo-cancellation — is never segmented into
        // an utterance that barges in on her current turn (she'd interrupt herself + repeat).
        // Barge-in lifts this when her voice cannot reach the mic (headphones, or 'on').
        const pb = pbQueueRef.current
        const herTurn = pb?.isPlaying || Date.now() - lastModelAudioAtRef.current < 600
        if (herTurn && !bargeInAllowed()) {
          segmenterRef.current?.reset()
          return
        }
        // Continuous mode: Gemini hears the raw stream and takes turns itself. The
        // segmenter still runs alongside for speaker ID and the do-not-disturb wake.
        if (isContinuousGate(useEngagementStore.getState().config) && wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'audio', data: base64PCM }))
        }
        // A clip that overlaps her playback is never used to tell who spoke: through
        // speakers it holds her voice, and headphone detection is only a label guess.
        segmenterRef.current?.push(base64PCM, !!herTurn)
      }, {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      })
      // Voice was turned off (or off and on again) while the mic was being
      // acquired — this start was overtaken, so give back what it took.
      if (gen !== voiceGenRef.current) {
        streamer.stop()
        return
      }
      streamerRef.current = streamer

      // Where her voice goes decides whether barge-in is safe. Re-checked when a
      // device comes or goes (AirPods connecting mid-session).
      const reportRoute = async () => {
        headphonesRef.current = await detectHeadphones()
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'audio_route', headphones: headphonesRef.current }))
        }
      }
      void reportRoute()
      navigator.mediaDevices.addEventListener('devicechange', reportRoute)
      stopRouteWatchRef.current = () => navigator.mediaDevices.removeEventListener('devicechange', reportRoute)

      // One scratch buffer for the whole session rather than two fresh
      // typed arrays every frame: this runs at the display's rate for as
      // long as voice is on, so the allocations are the cost, not the
      // read. fftSize is 256 on both analysers, so one size fits both.
      let scratch: Uint8Array<ArrayBuffer> | null = null

      const updateAnalyser = () => {
        analyserRafRef.current = requestAnimationFrame(updateAnalyser)

        // Nothing renders this in a window that cannot be seen, and the tray
        // window is created hidden and usually never opened — Chromium still
        // calls it visible, so without this the pump ran there all session.
        if (!isWindowVisible()) return

        const pb = pbQueueRef.current
        const st = streamerRef.current
        // While Yuri is speaking, visualize her output; otherwise visualize the mic (user speaking).
        // (pb.analyser always exists, so gate on isPlaying — else the mic wave never shows.)
        const analyser = pb?.isPlaying && pb.analyser ? pb.analyser : st?.analyser
        if (!analyser) return

        if (!scratch || scratch.length !== analyser.frequencyBinCount) {
          scratch = new Uint8Array(analyser.frequencyBinCount)
        }
        analyser.getByteFrequencyData(scratch)
        // The store's consumers (the orb, the waveform) read this array on
        // their own frames and never hold it, but it still has to be a fresh
        // array: handing out the scratch buffer would make every reader see
        // the NEXT frame's samples the moment we overwrite it.
        setAnalyserData(Array.from(scratch))
      }
      cancelAnimationFrame(analyserRafRef.current)
      analyserRafRef.current = requestAnimationFrame(updateAnalyser)
    } catch (err: any) {
      if (gen !== voiceGenRef.current) return
      console.error('[Yuri] Mic startup failed:', err)
      setError(`Microphone error: ${err.message || err}`)
      // Voice off; the link (and every page) stays up.
      disconnect()
    }
  }, [])

  /** Link is open and voice is wanted: join (or start) the shared session. */
  const beginVoice = (ws: WebSocket) => {
    ws.send(JSON.stringify({ type: 'start_session' }))
    voiceBegunRef.current = true
    // The link claimed audio when it opened, voice or not — so a window that
    // turns voice on while focused re-claims it, rather than leaving it with a
    // voice-off window (the daemon also moves it onto a voice window).
    if (document.hasFocus()) ws.send(JSON.stringify({ type: 'claim_session' }))
    setStatus('connected')
    void startAudio()
  }

  /**
   * Open the daemon link. Every window holds one from launch, voice or not, so
   * every page can load data while Yuri is asleep. Opening it costs nothing: the
   * daemon starts the Gemini Live session only on `start_session` (connect()).
   * If it drops — the daemon restarting — it is reopened with backoff.
   */
  const openLink = useCallback(() => {
    if (disposedRef.current) return
    const current = wsRef.current
    if (current && (current.readyState === WebSocket.CONNECTING || current.readyState === WebSocket.OPEN)) return
    // A socket still CLOSING is abandoned rather than waited for: its onclose
    // then sees it was superseded and does nothing, so voice intent survives
    // and this new link picks it up on open.
    if (current) wsRef.current = null
    if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null }
    // Once reported down, stay down until it is actually up — flipping back to
    // 'connecting' for each retry is what made the Memory view flicker.
    const conn = useConnectionStore.getState()
    if (conn.link !== 'down') conn.setLink('connecting')

    const ws = new WebSocket(daemonUrl(port))
    wsRef.current = ws

    // Tell the daemon this window is focused → it owns mic + voice for the shared session.
    const claimSession = () => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'claim_session' }))
      }
    }

    ws.onopen = () => {
      if (wsRef.current !== ws) return
      linkAttemptRef.current = 0
      firstFailureAtRef.current = 0
      useConnectionStore.getState().setLink('up')
      // The join snapshot re-sends every question still pending; one answered while we were
      // away would otherwise linger (there is no resolved message for it).
      useAgentWatchStore.getState().clearQuestions()
      // Same for pending actions and agent asks (the snapshot re-sends the live ones).
      useAgentWatchStore.getState().clearActionsAndAsks()
      useChatHistoryStore.getState().resumeOlder()
      for (const queued of outboxRef.current.splice(0)) ws.send(queued)
      ws.send(JSON.stringify({ type: 'mcp_get_servers' }))
      // The join snapshot has it too; asking also refreshes a glance that went stale while the link was down.
      ws.send(JSON.stringify({ type: 'get_calendar_glance' }))
      ws.send(JSON.stringify({ type: 'get_harness_state' }))
      // Claim audio ownership for this window (one shared session; focused window owns mic+voice).
      ws.send(JSON.stringify({ type: 'claim_session' }))
      window.addEventListener('focus', claimSession)
      // Connect was pressed while the link was still opening.
      if (voiceWantedRef.current) beginVoice(ws)
    }
    ws.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data)
        // Yuri IDE's whole family is handled in one pure place (lib/ide-messages.ts).
        if (typeof payload?.type === 'string' && payload.type.startsWith('ide_') && applyIdeMessage(useIdeStore, payload)) return
        switch (payload.type) {
          case 'status':
            // 'done' ends the turn that was cut, if any.
            if (payload.state === 'done') bargeInHoldRef.current = false
            setDaemonState(payload.state)
            break
          case 'session_role':
            // Who owns audio I/O. The daemon follows window focus, so this
            // changes as the user moves between the tray and the dashboard.
            {
              const was = useConnectionStore.getState().isPrimary
              // Safety net: audio already queued here must not keep playing once
              // another window owns her voice (two windows speaking in parallel).
              if (lostPrimary(was, !!payload.primary)) pbQueueRef.current?.stopAll()
              useConnectionStore.getState().setPrimary(!!payload.primary)
            }
            break
          case 'audio':
            // Still in flight from the turn the user just talked over — or voice
            // is off here and there is nothing to play it on.
            if (bargeInHoldRef.current || !voiceWantedRef.current) break
            setDaemonState('speaking')
            lastModelAudioAtRef.current = Date.now()
            pbQueueRef.current?.playChunk(payload.data)
            break
          case 'interrupted':
            bargeInHoldRef.current = false
            pbQueueRef.current?.stopAll()
            setDaemonState('listening')
            break
          case 'model_transcription':
            setDaemonState('speaking')
            // The store owns the accumulation AND commits the other side's turn
            // to the thread. These used to be called with updater functions the
            // setters do not accept, which stored the function itself as the
            // transcript — which is why nothing ever appeared on screen.
            pushYuriText(payload.text)
            useChatHistoryStore.getState().bumpRefresh()
            break
          case 'user_transcription':
            // The transcript of a turn keeps arriving after the turn has ended,
            // so it must not knock "thinking" back to listening — the daemon
            // ends thinking itself, when her voice starts.
            if (useConnectionStore.getState().daemonState !== 'thinking') setDaemonState('listening')
            // Typed composer message (broadcast to all windows): replace, don't
            // append — the sending window already echoed it optimistically.
            pushUserText(payload.text, !!payload.typed)
            useChatHistoryStore.getState().bumpRefresh()
            break
          case 'engagement':
            useConversationStore.getState().setEngagement(payload.state === 'engaged' ? 'engaged' : 'passive')
            break
          case 'person':
            useConversationStore.getState().setCurrentSpeaker({
              id: payload.id,
              displayName: payload.displayName ?? null,
              isNew: !!payload.isNew,
            })
            break
          case 'engagement_config':
            if (payload.config) useEngagementStore.getState().setConfig(payload.config)
            break
          case 'vault_settings':
            useVaultStore.getState().set({
              current: payload.current, roots: payload.roots,
              writeAvailable: payload.writeAvailable, detectedVaults: payload.detectedVaults ?? [],
            })
            break
          case 'thinker_models':
            useSettingsStore.getState().setThinkerModels({
              available: payload.available === true,
              providers: Array.isArray(payload.providers) ? payload.providers : [],
              agents: Array.isArray(payload.agents) ? payload.agents : [],
            })
            break
          case 'settings_config':
            if (payload.settings) {
              useSettingsStore.getState().set(
                payload.settings,
                Array.isArray(payload.errors) ? payload.errors : [],
                Array.isArray(payload.restart) ? payload.restart : [],
              )
            }
            break
                    case 'backend_tool_start':
            addLog({
              id: payload.call.id,
              name: payload.call.name,
              args: payload.call.args,
              timestamp: Date.now(),
              status: 'pending'
            })
            break
          case 'backend_tool_end':
            updateLog(payload.id, {
              status: payload.success ? 'success' : 'failed',
              result: payload.result,
              endedAt: Date.now(),
            })
            break
          case 'tool_call': {
            // Browser tools run in the renderer and send no end event — log start
            // + finish here so they show in the activity feed like backend tools.
            //
            // The call is BROADCAST to every window, so every window logs it and
            // both feeds agree. Only the primary window actually runs it and
            // answers, or opening a website with the tray and the dashboard both
            // up would open it twice and send two responses for one call.
            const c = payload.call
            addLog({ id: c.id, name: c.name, args: c.args || {}, timestamp: Date.now(), status: 'pending' })
            if (useConnectionStore.getState().isPrimary) {
              handleToolCall(c, ws).finally(() =>
                updateLog(c.id, { status: 'success', endedAt: Date.now() }),
              )
            } else {
              // Display-only tools still apply here, so what Yuri pushes at the
              // user appears in whichever window they are actually looking at.
              applyDisplayOnlyTool(c)
              updateLog(c.id, { status: 'success', endedAt: Date.now() })
            }
            break
          }
          case 'memory_graph':
            useMemoryGraphStore.getState().setGraph({ nodes: payload.nodes ?? [], links: payload.links ?? [] })
            break
          case 'memory_graph_changed':
            useMemoryGraphStore.getState().markStale()
            break
          case 'memory_node':
            useMemoryGraphStore.getState().setDetail({ id: payload.id, title: payload.title, markdown: payload.markdown, meta: payload.meta })
            break
          case 'memory_stats':
            useMemoryGraphStore.getState().setStats({ memories: payload.memories ?? 0, notes: payload.notes ?? 0 })
            break
          case 'project_dirs':
            if (payload.dirs && onProjectDirs) {
              onProjectDirs(payload.dirs);
            }
            break;
          case 'project_dirs_updated':
            if (payload.dirs && onProjectDirs) {
              onProjectDirs(payload.dirs);
            }
            break;
          case 'mcp_servers_update':
            if (payload.servers) {
              setMCPServers(payload.servers);
            }
            break;
          // Integrations: the hub's whole state (snapshot on join, broadcast on change).
          case 'connectors_state':
            if (Array.isArray(payload.connectors)) useIntegrationsStore.getState().setConnectors(payload.connectors);
            break;
          // The answer to this window's connector_add_custom (sent to the asking socket only).
          case 'connector_custom_result':
            useIntegrationsStore.getState().setCustomResult({
              ok: payload.ok === true,
              ...(Array.isArray(payload.errors) ? { errors: payload.errors.map(String) } : {}),
            });
            break;
          // Routines page: state arrives in the join snapshot and on every change.
          case 'routines_state':
            if (Array.isArray(payload.routines)) useRoutinesStore.getState().setRoutines(payload.routines);
            break;
          case 'specialists_state':
            if (Array.isArray(payload.specialists)) {
              useSpecialistsStore.getState().setState({
                specialists: payload.specialists,
                changedByYuri: Array.isArray(payload.changedByYuri) ? payload.changedByYuri : undefined,
              });
            }
            break;
          case 'specialist_imports':
            if (Array.isArray(payload.offers)) useSpecialistsStore.getState().setImports(payload.offers);
            break;
          case 'specialist_op_result': {
            const reqId = String(payload.requestId ?? '');
            useSpecialistsStore.getState().setOpResult(reqId, {
              ok: payload.ok === true,
              ...(typeof payload.id === 'string' ? { id: payload.id } : {}),
              ...(payload.errors && typeof payload.errors === 'object' ? { errors: payload.errors } : {}),
            });
            // The form shows its own save errors ('spec-' ids); nothing read the others, so a failed undo,
            // delete, enable or verdict ("That one is always yours to decide") said nothing. Toast them.
            if (payload.ok !== true && !reqId.startsWith('spec-')) {
              const why = payload.errors && typeof payload.errors === 'object'
                ? Object.values(payload.errors as Record<string, unknown>).find((v) => typeof v === 'string') as string | undefined
                : undefined;
              useActivityStore.getState().upsertEvent({
                id: `specialist-op-${reqId || Date.now()}`, ts: Date.now(), kind: 'error', status: 'failed',
                title: "Specialists · that didn't work", ...(why ? { detail: why } : {}),
              });
            }
            break;
          }
          case 'specialist_history':
            useSpecialistsStore.getState().setHistory({
              requestId: String(payload.requestId ?? ''),
              rows: Array.isArray(payload.rows) ? payload.rows : [],
              hasMore: payload.hasMore === true,
            });
            break;
          case 'specialist_decisions':
            useSpecialistsStore.getState().setDecisions({
              requestId: String(payload.requestId ?? ''),
              rows: Array.isArray(payload.rows) ? payload.rows : [],
              hasMore: payload.hasMore === true,
            });
            break;
          case 'specialist_decision':
            if (payload.row && typeof payload.row === 'object') {
              useSpecialistsStore.getState().addLiveDecision(payload.row);
            }
            break;
          case 'specialist_policy':
            if (Array.isArray(payload.rules)) useSpecialistsStore.getState().setPolicy(payload.rules);
            if (payload.builtins && typeof payload.builtins === 'object') {
              useSpecialistsStore.getState().setBuiltins({
                hardLines: Array.isArray(payload.builtins.hardLines) ? payload.builtins.hardLines : [],
                defaults: Array.isArray(payload.builtins.defaults) ? payload.builtins.defaults : [],
              });
            }
            if (typeof payload.decisionsSeenAt === 'number') {
              useSpecialistsStore.getState().markDecisionsSeen(payload.decisionsSeenAt);
            }
            break;
          case 'tasks_state':
            if (Array.isArray(payload.tasks)) useRoutinesStore.getState().setTasks(payload.tasks);
            break;
          case 'routine_preview':
            useRoutinesStore.getState().setPreview({
              requestId: String(payload.requestId ?? ''),
              ok: payload.ok === true,
              nextRunText: payload.nextRunText ?? null,
              scheduleText: payload.scheduleText,
              deliveryText: payload.deliveryText,
              error: payload.error,
            });
            break;
          case 'routine_op_result':
            useRoutinesStore.getState().setOpResult({
              requestId: String(payload.requestId ?? ''),
              ok: payload.ok === true,
              ...(typeof payload.id === 'string' ? { id: payload.id } : {}),
              ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
            });
            break;
          case 'routine_runs':
            if (typeof payload.routineId === 'string' && Array.isArray(payload.runs)) {
              useRoutinesStore.getState().setRuns(payload.routineId, payload.runs);
            }
            break;
          // Yuri's proactive offers (daemon awareness/suggestion-service.ts): broadcast, replayed on join.
          case 'suggestion': {
            const sug = parseSuggestion(payload.suggestion);
            if (sug) useSuggestionsStore.getState().add(sug);
            break;
          }
          case 'suggestion_resolved':
            if (typeof payload.id === 'string') useSuggestionsStore.getState().resolve(payload.id);
            break;
          // What she learned from feedback: join snapshot + every change.
          case 'lessons_state':
            useLessonsStore.getState().set(payload.lessons);
            break;
          // Yuri's own playbook edits (yuri_self_edit): join snapshot + every change.
          case 'playbook_changes':
            useLessonsStore.getState().setChanges(payload.rows);
            break;
          // Broadcast to every window; only the dashboard mounts RoutineResultCard, so it opens once.
          case 'routine_result':
            if (Array.isArray(payload.cards) && payload.cards.length > 0) useRoutinesStore.getState().showCards(payload.cards);
            break;
          case 'activity':
            if (payload.event) useActivityStore.getState().upsertEvent(payload.event);
            break;
          case 'activity_page':
            if (Array.isArray(payload.events)) useActivityStore.getState().applyPage({ events: payload.events, hasMore: !!payload.hasMore, request: payload.request });
            break;
          case 'activity_snapshot':
            if (payload.events) useActivityStore.getState().setSnapshot(payload.events);
            break;
          // opencode approvals — a session is paused until one is answered.
          case 'permission_snapshot':
            if (Array.isArray(payload.requests)) usePermissionsStore.getState().snapshot(payload.requests);
            break;
          case 'permission_request':
            if (payload.request?.id) usePermissionsStore.getState().add(payload.request);
            break;
          case 'permission_resolved':
            if (typeof payload.id === 'string') usePermissionsStore.getState().resolve(payload.id);
            break;
          case 'mac_permission_needed':
            if (
              payload.kind &&
              MAC_PERMISSION_KINDS.includes(payload.kind as MacPermissionKind) &&
              typeof payload.reason === 'string'
            ) {
              useMacPermissionsStore.getState().open({
                kind: payload.kind as MacPermissionKind,
                reason: payload.reason,
                feature: typeof payload.feature === 'string' ? payload.feature : '',
              });
            }
            break;
          case 'mac_permission_resolved':
            if (payload.kind && MAC_PERMISSION_KINDS.includes(payload.kind as MacPermissionKind)) {
              useMacPermissionsStore.getState().close(payload.kind as MacPermissionKind);
            }
            break;
          // The notch's watching of the user's own agent sessions (daemon notch/agent-watch.ts).
          case 'agent_sessions_state':
            if (Array.isArray(payload.sessions)) useAgentWatchStore.getState().setSessions(payload.sessions);
            break;
          // The agent-plugins messages (pure handling in lib/agent-watch-messages.ts, tested there).
          case 'agent_watch_status':
          case 'agent_action_pending':
          case 'agent_action_resolved':
          case 'agent_action_result':
          case 'agent_ask':
          case 'agent_ask_resolved':
          case 'agent_transcript':
          case 'agent_recent':
          case 'agent_reach_plan':
          case 'agent_reach_result':
            applyAgentMessage(payload);
            break;
          case 'agent_watch_plan':
            if (typeof payload.agent === 'string' && payload.plan) useAgentWatchStore.getState().setPlan(payload.agent, payload.plan);
            break;
          case 'agent_question':
            if (payload.request?.id) useAgentWatchStore.getState().addQuestion(payload.request);
            break;
          case 'agent_question_resolved':
            if (typeof payload.id === 'string') useAgentWatchStore.getState().resolveQuestion(payload.id);
            break;
          case 'voice_owner':
            if (Array.isArray(payload.people)) useAgentWatchStore.getState().setOwner({ ownerId: payload.ownerId ?? null, people: payload.people });
            break;
          // Settings → Teach Yuri a voice (answers to this window only).
          case 'voice_teach_sample_result':
            if (typeof payload.requestId === 'string') useVoiceTeachStore.getState().setSample(payload);
            break;
          case 'voice_teach_result':
            if (typeof payload.requestId === 'string') useVoiceTeachStore.getState().setFinish(payload);
            break;
          case 'voice_profiles':
            if (Array.isArray(payload.people)) useVoiceTeachStore.getState().setProfiles(payload.people);
            break;
          // Answer to an "Open in opencode" click (sent only to this window).
          case 'opencode_web':
            if (payload.ok) {
              void (window as any).yuri?.openOpencode?.({
                url: payload.url, username: payload.username, password: payload.password, path: payload.path,
              })
            }
            break;
          // Which background agents Yuri may use (Tools → Background agents).
          case 'agents_config':
            if (Array.isArray(payload.known)) useAgentsStore.getState().set(payload.known, payload.agents ?? {});
            break;
          // Antigravity approvals hook state (Tools → Background agents → Antigravity).
          case 'agy_hook_status':
            useAgentsStore.getState().setAgyHook(payload);
            break;
          // Background agent jobs — each gets a live tab in the dock.
          case 'jobs_snapshot':
            if (Array.isArray(payload.jobs)) useJobsStore.getState().snapshot(payload.jobs);
            break;
          case 'job_update':
            if (payload.job?.id) useJobsStore.getState().upsert(payload.job);
            break;
          case 'job_output':
            if (typeof payload.id === 'string' && typeof payload.text === 'string') {
              useJobsStore.getState().output(payload.id, payload.text, payload.mode === 'replace' ? 'replace' : 'append');
            }
            break;
          case 'thread':
            if (Array.isArray(payload.days) && Array.isArray(payload.messages)) useChatHistoryStore.getState().applyThread(payload);
            break;
          case 'day_archive':
            if (typeof payload.day === 'string') useChatHistoryStore.getState().applyArchive(payload.day, payload.messages ?? []);
            break;
          case 'usage_snapshot':
            if (payload.snapshot) useUsageStore.getState().setSnapshot(payload.snapshot);
            break;
          case 'usage_update':
            if (payload.entry) useUsageStore.getState().upsertEntry(payload.entry);
            break;
          case 'system_stats':
            if (payload.stats) useSystemStatsStore.getState().setStats(payload.stats);
            break;
          case 'calendar_glance':
            if (payload.glance) useCalendarStore.getState().setGlance(payload.glance);
            break;
          case 'brain_tasks':
            useBrainTasksStore.getState().setTasks(payload.tasks);
            break;
          case 'spend_state':
            if (payload.state) useSpendStore.getState().setState(payload.state);
            break;
          case 'harness_state':
            if (payload.state) useHarnessStore.getState().setState(payload.state);
            break;
          case 'setup_status':
            if (payload.status) useSetupStore.getState().setDaemonStatus(payload.status);
            break;
          case 'gemini_key_verified':
            useSetupStore.getState().finishKeyCheck(!!payload.ok, payload.error);
            break;
          case 'speaker_model_progress': {
            const setup = useSetupStore.getState();
            if (payload.done) {
              setup.setModelProgress(null);
              setup.setModelReady(!!payload.ok);
            } else {
              setup.setModelProgress(typeof payload.percent === 'number' ? payload.percent : 0);
            }
            break;
          }
          case 'thinker_status':
            if (payload.status) useThinkerStore.getState().setStatus(payload.status, Array.isArray(payload.statuses) ? payload.statuses : undefined);
            break;
          // Answer to an "Open in terminal" click (sent only to this window).
          case 'brain_open_terminal_result':
            useThinkerStore.getState().setTerminal({ ok: !!payload.ok, error: typeof payload.error === 'string' ? payload.error : undefined });
            break;
          case 'models_config':
            if (payload.config) useModelsStore.getState().setConfig(payload.config);
            break;
          case 'available_models':
            if (payload.models) useModelsStore.getState().setAvailable(payload.models);
            break;
          case 'notify':
            // Background-job completion etc. — surface a desktop notification even when in the tray.
            try {
              if (typeof Notification !== 'undefined') {
                if (Notification.permission === 'granted') {
                  new Notification(payload.title || 'Yuri', { body: payload.body || '' });
                } else if (Notification.permission !== 'denied') {
                  Notification.requestPermission().then((p) => {
                    if (p === 'granted') new Notification(payload.title || 'Yuri', { body: payload.body || '' });
                  });
                }
              }
            } catch (e) { console.error('[Yuri] notify failed:', e); }
            break;
          case 'mcp_server_removed':
            if (payload.name) {
              removeMCPServer(payload.name);
            }
            break;
          case 'error':
            // Shown, but the link stays: an error used to close the socket, which
            // now would blank every page. A failed voice session is ended by
            // the `session` message below instead.
            setError(payload.message)
            useChatHistoryStore.getState().cancelOlder()
            break
          case 'session':
            // The daemon's Live session failed or gave up. Stop this window's
            // voice so the pill, orb and mic agree with it (and say stop_session,
            // so a later Connect starts fresh). `active: true` needs nothing: the
            // window that asked already shows connected.
            if (payload.active === false && voiceWantedRef.current) disconnect()
            break
        }
      } catch (err) {
        console.error('[Yuri] Message parse error:', err)
      }
    }

    ws.onclose = () => {
      window.removeEventListener('focus', claimSession)
      // Superseded (unmount, or a StrictMode remount that opened a fresh one).
      if (wsRef.current !== ws) return
      wsRef.current = null
      // The outbox is kept: what was queued is flushed when the link reopens.
      const failures = ++linkAttemptRef.current
      if (!firstFailureAtRef.current) firstFailureAtRef.current = Date.now()
      const link = linkStateAfterFailure(failures, Date.now() - firstFailureAtRef.current)
      useConnectionStore.getState().setLink(link)
      useChatHistoryStore.getState().cancelOlder()
      // Voice that was up cannot outlive its link (a daemon restart ends the
      // session anyway). A Connect pressed while the daemon is still starting is
      // kept through the backoff — onopen starts it — until the link is down.
      const voice = voiceAfterLinkDrop({ wanted: voiceWantedRef.current, begun: voiceBegunRef.current, link })
      if (voice === 'lost') {
        setError("Lost the connection to Yuri's daemon")
        disconnect()
      } else if (voice === 'unreachable') {
        setError("Can't reach Yuri's daemon")
        disconnect()
      }
      if (disposedRef.current) return
      const delay = linkRetryDelayMs(failures - 1)
      retryTimerRef.current = setTimeout(() => { retryTimerRef.current = null; openLink() }, delay)
    }

    // onclose always follows; it does the cleanup and the retry.
    ws.onerror = () => {}
  }, [port])

  /** Retry the link now (the Memory view's Retry), skipping any backoff wait. */
  const retryLink = useCallback(() => {
    linkAttemptRef.current = 0
    const ws = wsRef.current
    if (!ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      useConnectionStore.getState().setLink('connecting')
    }
    openLink()
  }, [openLink])

  /**
   * Turn voice ON: join the shared Gemini Live session (the daemon starts it if
   * no window has yet) and start the mic. Idempotent — useSharedSession relies on
   * it — and safe while the link is still opening: onopen picks it up.
   */
  const connect = useCallback(() => {
    if (voiceWantedRef.current) return
    voiceWantedRef.current = true
    setStatus('connecting')
    const ws = wsRef.current
    if (ws?.readyState === WebSocket.OPEN) beginVoice(ws)
    // No socket, or one still CLOSING/CLOSED: try the link now; its onopen
    // starts voice. The backoff counter and link state are left alone, so if the
    // daemon is still starting this Connect waits through the normal retries
    // (see voiceAfterLinkDrop). CONNECTING needs nothing — onopen does it.
    else if (ws?.readyState !== WebSocket.CONNECTING) openLink()
  }, [openLink])

  /**
   * Turn voice OFF: stop the mic and her playback and leave the session (the
   * daemon ends it once no window wants voice). The link stays open, so every
   * page keeps working. Idempotent.
   */
  const disconnect = useCallback(() => {
    const wanted = voiceWantedRef.current
    voiceWantedRef.current = false
    voiceBegunRef.current = false
    stopAudio()
    const ws = wsRef.current
    if (wanted && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stop_session' }))
    setStatus('disconnected')
    setDaemonState('idle')
  }, [stopAudio])

  // The link lives as long as the window does.
  useEffect(() => {
    disposedRef.current = false
    openLink()
    return () => {
      disposedRef.current = true
      if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null }
      disconnect()
      const ws = wsRef.current
      wsRef.current = null
      ws?.close()
    }
  }, [openLink, disconnect])


  const handleToolCall = useCallback(async (call: { name: string; args: Record<string, any>; id: string }, ws: WebSocket) => {
    const newLog = {
      id: call.id,
      name: call.name,
      args: call.args,
      timestamp: Date.now(),
      status: 'pending' as const,
    }
    addLog(newLog)

    // Applied in every window (see the tool_call case); the primary runs it here
    // as well so the one code path that shows it is the same one everywhere.
    if (DISPLAY_ONLY_TOOLS.has(call.name)) applyDisplayOnlyTool(call)

    let result: any = null
    try {
      switch (call.name) {
        case 'getTime': {
          const localTime = new Date().toLocaleTimeString()
          const localDate = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
          result = { currentTime: localTime, currentDate: localDate, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }
          break
        }
        case 'openWebsite': {
          const { url } = call.args
          window.open(url, '_blank')
          result = { success: true, openedUrl: url }
          break
        }
        case 'setReminder': {
          const { text, delaySeconds } = call.args
          setTimeout(() => {
            try {
              const chimeCtx = new (window.AudioContext || (window as any).webkitAudioContext)()
              const osc = chimeCtx.createOscillator()
              const gain = chimeCtx.createGain()
              osc.type = 'sine'
              osc.frequency.setValueAtTime(880, chimeCtx.currentTime)
              osc.frequency.exponentialRampToValueAtTime(1760, chimeCtx.currentTime + 0.4)
              gain.gain.setValueAtTime(0.25, chimeCtx.currentTime)
              gain.gain.exponentialRampToValueAtTime(0.001, chimeCtx.currentTime + 0.7)
              osc.connect(gain)
              gain.connect(chimeCtx.destination)
              osc.start()
              osc.stop(chimeCtx.currentTime + 0.7)
            } catch {}
          }, delaySeconds * 1000)
          result = { success: true, message: `Reminder set for ${delaySeconds}s: ${text}` }
          break
        }
        case 'searchWeb': {
          const { query } = call.args
          result = { success: true, query, summary: `Search results for "${query}": This is a simulated search response.` }
          break
        }
        case 'show_dashboard_modal':
        case 'present_content': {
          // Display-only: every window already applied this above. The primary
          // just owns the answer.
          result = { success: true, message: 'Content displayed to user on dashboard' }
          break
        }
        case 'set_mute': {
          // The mic lives here, in the renderer, so muting is a UI action even
          // though Yuri is the one deciding to take it. Both windows share one
          // session, so the flag is broadcast rather than set locally (see
          // useSharedSession) — otherwise the tray would keep feeding her audio
          // the dashboard thinks it has cut.
          const muted = call.args.muted !== false
          setMicMutedShared(muted)
          result = {
            success: true,
            message: muted
              ? 'Microphone muted. The user must press the on-screen Mute button to bring it back — you will not hear them until they do.'
              : 'Microphone unmuted. You can hear the user again.',
          }
          break
        }
        default:
          result = { success: false, error: `Unknown tool: ${call.name}` }
      }

      updateLog(call.id, { status: 'success', result })
    } catch (err: any) {
      result = { success: false, error: err.message }
      updateLog(call.id, { status: 'failed', result: err.message })
    }

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'tool_response', response: { id: call.id, name: call.name, result } }))
    }
  }, [addLog, updateLog])

  /** Send a typed task/question/link to the daemon; it's injected into the live
   *  session as an actionable user turn. Echoes locally for instant feedback. */
  const sendTextMessage = useCallback((content: string) => {
    const text = content.trim()
    if (!text) return
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'user_text', text }))
      // Optimistic echo through the same path as speech, so a typed message
      // lands in the thread beside spoken turns rather than beside them.
      useConversationStore.getState().pushUserText(text, true)
    }
  }, [])

  const sendCancel = useCallback(() => {
    pbQueueRef.current?.stopAll()
  }, [])

  const sendRawJSON = useCallback((data: Record<string, unknown>) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data))
      return
    }
    // Not open: hold it rather than dropping it, and flush it when the link
    // opens. The daemon only listens after indexing the vault, so the link
    // cycles at startup — a setup "Check this key" or Save lost then left the
    // spinner hanging and the gate closed on a key the daemon never got.
    // Screen frames are the exception: a stale one is worthless and large.
    // So are terminal keystrokes and resizes: replayed later they would type into the wrong moment.
    if (data.type === 'video' || IDE_UNQUEUED.has(String(data.type))) return
    outboxRef.current = enqueue(outboxRef.current, JSON.stringify(data))
    // Only queue — never retryLink() here: that resets the backoff, so every send
    // from a page while the daemon is down would hammer reconnects and flicker
    // the link state. A closed link always has a retry timer pending; kick one
    // only in the odd case it has none, without touching the counter or state.
    const closed = !ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED
    if (closed && !retryTimerRef.current) openLink()
  }, [openLink])

  // Yuri IDE components send through this window's link from anywhere (lib/ide-messages.ts).
  useEffect(() => {
    setIdeSender(sendRawJSON)
    return () => setIdeSender(null)
  }, [sendRawJSON])

  const mcpRemoveServer = useCallback((name: string) => {
    sendRawJSON({ type: 'mcp_remove_server', name })
  }, [sendRawJSON])

  const mcpRestartServer = useCallback((name: string) => {
    sendRawJSON({ type: 'mcp_restart_server', name })
  }, [sendRawJSON])

  const mcpRefreshServers = useCallback(() => {
    sendRawJSON({ type: 'mcp_get_servers' })
  }, [sendRawJSON])

  const mcpReload = useCallback(() => {
    sendRawJSON({ type: 'mcp_reload' })
  }, [sendRawJSON])

  const daemonState = useConnectionStore((s) => s.daemonState)

  return {
    sendTextMessage,
    sendCancel,
    sendRawJSON,
    connect,
    disconnect,
    retryLink,
    daemonState,
    streamerRef,
    pbQueueRef,
    mcpRemoveServer,
    mcpRestartServer,
    mcpRefreshServers,
    mcpReload,
  }
}
