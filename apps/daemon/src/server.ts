import { WebSocketServer, WebSocket } from 'ws';
import { GoogleGenAI, Modality } from '@google/genai';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import type { MemoryVault, YuriConfig, MCPServerEntry, EngagementConfig, UsageSnapshot, ModelsConfig, GeminiModelGroups, GeminiKeyHealth, MacPermissionStatus, MacPermissionStatuses, ReasoningEffort, Specialist } from '@yuri/shared-types';
import { DEFAULT_AWARENESS_CONFIG, DEFAULT_USAGE_CONFIG, DEFAULT_MODELS_CONFIG, DEFAULT_GEMINI_MODEL_GROUPS, isContinuousGate, MAC_PERMISSION_KINDS } from '@yuri/shared-types';
import { GeminiKeyPool } from './providers/gemini-key-pool';
import type { ProjectHooks, ToolAgent } from './agents/tool-agent';
import { randomBytes } from 'node:crypto';
import type { MCPServerManager } from './mcp/server-manager';
import { persistentMemory, addDays, ConversationStore, MAIN_CONVERSATION_ID, migrateToMainThread, getDb, localDayKey, localDayBounds, PersonStore, ProjectStore, RoutineStore, SpecialistStore, SpecialistDecisionStore, SpendStore, ThreadStore, VaultIndex, UsageStore, WorkLogStore, ActivityStore, PeriodStore, AwarenessStore, AWARENESS_KEEP_MS, pruneRetention, LessonStore, lessonScore, PlaybookVersionStore, HarnessStore, createGeminiEmbedder, type Embedder, type ProjectRecord, type StoredMessage } from '@yuri/memory-engine';
import { findProjectRoot } from './projects/project-context';
import { VaultService, VaultWriteError } from './vault/vault-service';
import { obsidianUri, resolveVaultRoots, toWriteRel } from './vault/vault-roots';
import { makeLinkResolver, parseNote } from './vault/note-format';
import { buildMemoryGraph, noteNodeId } from './memory-graph/graph';
import { dayLabel } from './thread/day-label';
import { dayMarkdown, memoryMarkdown, parseNodeId } from './memory-graph/node-markdown';
import { hubRel } from './projects/project-notes';
import { runEmbedBackfill, shouldNotifyPaused } from './vault/embed-backfill';
import { detectObsidianVaults, moveYuriNotes, obsidianConfigPath } from './vault/obsidian';
import { ProjectMemory } from './projects/project-memory';
import { matchProject } from './projects/match-project';
import { createSpeakerIdentifier, type SpeakerIdentifier } from '@yuri/voice-engine';
import { activityLog, describeError, activityStoreAdapter } from './activity-log';
import { startFocusWatch } from './awareness/focus-watcher';
import { ScreenSampler, screenRetryDelayMs } from './awareness/screen-sampler';
import { AROUND_YOU_WINDOW_MS, aroundYouBlock } from './awareness/context-block';
import { formatWhatHappened, whatHappenedRange } from './awareness/what-happened';
import { detectorsOn, runDetectors } from './awareness/detectors';
import { doItPrompt, SuggestionService, type SuggestionAction } from './awareness/suggestion-service';
import { AWARENESS_BLOCK_CHARS, LESSONS_BLOCK_CHARS } from './brain/conversation-budget';
import { lessonsBlock } from './lessons/lessons-block';
import { applySelfEdit, learnLesson, proposeSection, undoPlaybookChange, type SelfEditDeps } from './lessons/self-edit';
import { CONSOLIDATE_TIMEOUT_MS, LessonConsolidator } from './lessons/consolidator';
import { parseActivityPageRequest } from './activity-page';
import { UsageMeter } from './usage-meter';
import { SpendLedger } from './spend/ledger';
import { CalendarGlance } from './home/calendar-glance';
import { SystemStatsSampler } from './home/system-stats';
import { runBooked } from './spend/book-run';
import { OVER_BUDGET_REFUSAL, SpendGuard, overBudgetAction, parseDailyBudget } from './spend/guard';
import type { TextProvider, StructuredRequest, StructuredResult } from './providers/text-provider';
import { requestContents } from './providers/text-provider';
import { findExecutable } from './system-path';
import { removeTokenFile, verifyUpgrade, writeTokenFile, type SocketAuth } from './socket-auth';
import { opencodeBrain, type Worker } from './brain/opencode-brain';
import { applyBrainConfig, brain } from './brain/brain-router';
import { BRAIN_DEFAULTS, resolveBrainChoices } from './brain/brain-choice';
import { agyHookChanged, createCliBrains, type CliBrains } from './brain/cli-brains';
import { isBrainJob } from './brain/agy/approve';
import type { BrainRun } from './brain/runs';
import { hooksPath as agyHooksPath } from './agy/approval-hook';
import type { ThinkerStatus } from './brain/brain';
import { answersFromQuestionReply, failedFormReply, formQuestion, formSpeech, formToQuestionRequest, isYuriFormId, type YuriForm } from './brain/forms';
import { brainCanRun, thinkerStatusMessage } from './brain/thinker-status';
import { openInTerminalTab } from './brain/open-terminal';
import { DENIED_MSG } from './notch/actions';
import { AFTER_RELAY_REFUSAL, ThinkRelayGuard, duplicateThink, isThinkNote, thinkResultNote, trivialThinkReason, type ThinkOutcome } from './brain/think-guard';
import { jobManager, routineJobOutcome, type Job } from './job-manager';
import { agentsPromptBlock, applyAgentsUpdate, checkDispatch } from './agents/agent-policy';
import { jobAnnouncement, opencodeWebPath } from './job-progress';
import { jobGroups } from './job-groups';
import { isE2E } from './e2e-mode';
import { echoTailMs, isSelfEcho } from './barge-in';
import { clampSpeakerThreshold, decideSpeaker, SPEAKER_MATCH_DEFAULTS, TurnSpeakers } from './speaker-match';
import { rememberSpeaker, rememberPronouns, type LastVoice } from './remember-speaker';
import { saveClip } from './voice-clips';
import { checkTeachSample, TeachSamples, teachTarget, TEACH_MIN_SAMPLES } from './voice-teach';
import { APPROVAL_TIMEOUT_MS, ApprovalBroker, type ApprovalNeed, approvalNeeded, connectorApprovalNeed, noWindowReply, withCallerSession, type YuriApprovalRequest } from './approvals';
import { ConnectorHub, type ConnectorApproval } from './connectors/hub';
import { KeychainSecretStore } from './connectors/secret-store';
import { appendBackup, listCustomManifests, runMcpMigration } from './connectors/migrate-mcp';
import { createLogoCache } from './connectors/logo-cache';
import { builtinClients } from './connectors/builtin-clients';
import { startConnectorEndpoint, type ClaudeApproveRequest, type ClaudeApproveResult, type ConnectorEndpoint } from './connectors/endpoint';
import { ReachLimiter } from './connectors/reach-tools';
import { agyHookStatusMessage, parseAgyHookMessage, runAgyHookAction } from './agy/agy-hook-messages';
import { AgyAlways, createAgyApproveHandler, withAgyJob, type AgyApproveHandler, type AgyReply } from './agy/agy-approvals';
import { ApprovalBurst, approvalGroupKey, burstNotification, burstSpeech, type BurstItem } from './approval-burst';
import { claudeApprovalNeed, claudeApprovalOutcome, claudeJobForHint, withClaudeJob } from './connectors/claude-approval';
import { setConnectorEndpoint } from './connectors/consumers';
import {
  ErrorDeduper, connectorCallActivity, isOpenableUrl, loggableToolArgs, parseConnectorMessage, parseCustomManifest, type ConnectorMessage,
} from './connectors/daemon-glue';
import { buildVoiceModeBlock, MODE_NAMES, parseModeChange } from './conversation-mode';
import { applySettings, settingsDto, type SettingsUpdate } from './settings';
import { formatRecall, selectRecall, worthRecalling } from './brain/proactive-recall';
import { isPermissionReply, type PermissionReply, type PermissionRequest } from './brain/permissions';
import { DaemonAgentWatch, isWatchedId, watchMessageAgent } from './notch/agent-watch';
import { createOpencodeWatch } from './notch/opencode-watch';
import { openReadonlyDb } from './notch/readonly-db';
import { AgentPlugins } from './notch/agent-plugins';
import { agentForToken, hasAgentToken, mintAgentToken, restoreAgentToken, revokeAgentToken, snapshotAgentToken } from './notch/agent-tokens';
import { createClaudeAdapter, createITerm, createOpencodeAdapter, discardTaskFile, writeTaskFile } from '@yuri/agent-watch/node';
import { saveMemoryFor } from './agents/save-memory';
import { handleForModel, liveModelsForVoice, toolsForModel } from './live-model';
import { KNOWN_AGENTS } from '@yuri/shared-types';
import { SpeechGate } from './speech-gate';
import { shouldStartSession, endSessionAction, primaryAfterVoiceChange, primaryAfterClaim, claimDecision, shouldRunHeldReconnect } from './session-owners';
import { DroppedTurnBreaker, ThinkingState } from './thinking-state';
import { connectorsPromptInput, connectorsSignature, connectorsThinkerContext, shouldNotify } from './connectors/prompt';
import { buildActiveMemoryBlock, buildRecentWorkBlock, buildProjectDirsBlock, buildSystemInstruction, buildPersonBlock, buildModelsBlock, buildCapabilityBlock, connectorsPromptBlock, ORCHESTRATION_PLAYBOOK, type CurrentPerson } from './system-instruction';
import { answerApproval, ownerChoice, ownerUtteranceAt, speakerIsFresh, specialistCards, type OwnCard } from './notch/voice-approval';
import { configureRecall, embedText, gatherContext } from './brain/recall';
import { MacPermissionNotices, chromeFailureText } from './mac-permissions/notices';
import { delegateOutcome, pluginHandlers, PluginError, type BrainRunSources, type NoteResult, type PluginHandlers, type PluginSources } from './connectors/plugin-routes';
import { delegateCwd, isDirectory } from './agents/job-cwd';
import { recordDispatchedJob } from './agents/job-record';
import { mergeBullets, touchUpdated } from './vault/note-edit';
import { extractAndStoreMemories, extractPersonProfile } from './brain/extract-memory';
import { isOverloaded, memoryRetryDelayMs } from './brain/transient';
import { classifyDays } from './thread/classify-days';
import { buildConversationSoFar, loadOlderDays, promptDialogue } from './thread/conversation-so-far';
import { parseThreadRequest } from './thread/thread-request';
import { compactDay } from './thread/compact-day';
import { COMPACTION_QUOTA_TITLE, DayCompactor } from './thread/day-compactor';
import { PeriodRoller, ROLLUP_TIMEOUT_MS } from './thread/period-roller';
import type { DayInfo } from './thread/periods';
import { RoutineGrants } from './routines/grants';
import { RoutineService, type PendingGreeting } from './routines/service';
import { ContinuousGreetingHandoff } from './routines/greeting-handoff';
import { handleRoutineMessage } from './routines/ws-contract';
import { SpecialistService } from './specialists/service';
import { rosterBlock } from './specialists/roster';
import { resolveSpecialistCwd, toSpecialistRun } from './specialists/run';
import { handleSpecialistMessage, SPECIALIST_TYPES, specialistsStateMessage, specialistPolicyMessage } from './specialists/ws-contract';
import { scanImports, changedOnDisk } from './specialists/import';
import { reviewHandback } from './specialists/handback';
import type { AgentFacts } from './specialists/validate';
import { SpecialistJudge } from './specialists/judge';
import { OpencodeCardGrants, rememberGrant, type CardGrant } from './specialists/card-grants';
import { CLAUDE_SHELL_JUDGEABLE } from './brain/claude/sandbox';
import { isHarnessEnabled } from './harness/harness-flag';
import { HarnessLearner } from './harness/learner';
import { buildHarnessStateUI } from './harness/harness-state';
import { rollbackActiveVersion, getHarnessDir, loadActiveHarness } from './harness/harness-files';
import { approveConnectorWrite } from './routines/auto-approve';
import { routineJobOptions, type RoutineJobRequest } from './routines/runner';
import { getTaskScheduler } from './tasks/task-scheduler';
import { taskView } from './tasks/task-view';
import { MAX_HOLDS as MEMORY_HOLD_LIMIT, formatHoldCount, holdDecision, nextWatermark, parseHoldCount, sessionSummaryRow, trimTimestampTies } from './thread/extraction-window';


/**
 * Where the speaker-ID model is cached.
 *
 * transformers.js otherwise caches into its own node_modules, which is read-only
 * inside an installed .app — so in a packaged build the first download failed and
 * voice recognition never came up. ~/.yuri is the user's, writable, and already
 * where the rest of Yuri's state lives, so a model fetched in dev is reused by
 * the packaged app and vice versa.
 */
const MODEL_CACHE_DIR = path.join(os.homedir(), '.yuri', 'models');
/** Opt-in speaker-ID clips (engagement.speakerId.saveClips), for scripts/speaker-eval. */
const VOICE_CLIPS_DIR = path.join(os.homedir(), '.yuri', 'voice-clips');

const BROWSER_TOOLS = new Set(['openWebsite', 'setReminder', 'getTime', 'searchWeb', 'show_dashboard_modal', 'present_content', 'set_mute']);

/**
 * How many `think` calls may reason in parallel. Each runs in its own opencode
 * session (so no context bleed), but each is also a request to a possibly-congested
 * free-tier gateway — past that point they start hanging rather than finishing, and
 * she can only SPEAK one result at a time anyway.
 */
const MAX_PARALLEL_THINKS = 3;

/** Wraps raw little-endian PCM16 mono samples in a minimal WAV container (base64 in, base64 out). */
export function pcm16ToWavBase64(base64Pcm: string, sampleRate: number): string {
  const pcm = Buffer.from(base64Pcm, 'base64');
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2; // mono, 16-bit
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // audio format = PCM
  header.writeUInt16LE(1, 22); // channels = 1
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString('base64');
}

/** The "where we left off" note, in ~/.yuri — plain markdown the user can read and edit. */
const WORKING_STATE_FILE = 'state.md';
/** Messages one memory extraction reads after the watermark (one memory-model call). */
const MEMORY_WINDOW_MAX = 200;
/** Full windows one extraction run walks before leaving the rest of a gap for the next trigger. */
const MEMORY_WINDOWS_PER_RUN = 3;

/** Custom connector manifests, relative to ~/.yuri (one `<id>.json` each). */
const CUSTOM_CONNECTORS_DIR = path.join('connectors', 'custom');
/** Fetched connector logos (one JSON per connector), under ~/.yuri. */
const LOGO_CACHE_DIR = path.join(os.homedir(), '.yuri', 'connectors', 'logos');
/** A connector's failure reaches the activity log at most this often. */
const CONNECTOR_ERROR_WINDOW_MS = 60 * 60_000;
const CONNECTORS_NOTICE_DEBOUNCE_MS = 2000;
const CONNECTORS_STATE_DEBOUNCE_MS = 100;
/** A run's end touches routines_state twice (the service and the runner) — one broadcast for both. */
const ROUTINES_STATE_DEBOUNCE_MS = 100;
const SPECIALISTS_STATE_DEBOUNCE_MS = 250;
/** Startup waits this long for saved connections before the thinker starts without them. */
const CONNECTORS_SETTLE_MS = 10_000;
const DEFAULT_CONNECTOR_REDIRECT_PORT = 47823;

const isDialogue = (m: StoredMessage): boolean => m.role === 'user' || m.role === 'assistant';
const threadMessageDto = (m: StoredMessage) => ({ id: m.id, role: m.role, content: m.content, ts: m.ts, day: m.day });

export class DaemonServer {
  private wss: WebSocketServer | null = null;
  private socketAuth: SocketAuth | null = null;
  private config: YuriConfig;
  private toolAgent: ToolAgent;
  private mcpManager: MCPServerManager;
  private activeSession: any = null;
  /** Signature of the connectors block the live session was last given; null when no session. */
  private connectorsToldSig: string | null = null;
  private connectorsNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Serializes injected speech (think results, job/task updates) so Yuri finishes one turn before the next. */
  private speechGate: SpeechGate | null = null;
  /** Latest resumable session handle from Gemini — used to transparently reconnect a long session. */
  private sessionResumptionHandle: { value: string; model: string } | null = null;
  /** Guards against overlapping reconnect attempts (goAway + close can both fire). */
  private reconnecting = false;
  /** Consecutive failed reconnects — drives backoff and the give-up cap. */
  private reconnectFailures = 0;
  /** All connected windows (main + tray). State is broadcast to all so their UIs stay in sync. */
  private clients = new Set<WebSocket>();
  /** The window that currently owns live audio I/O (mic in + Yuri's voice out) — the focused one. */
  private primaryClient: WebSocket | null = null;
  /** A claim_session received mid-turn, applied when the turn ends (see claimDecision). */
  private pendingClaimant: WebSocket | null = null;
  /** Guards against two windows racing to start the single shared Live session. */
  private sessionStarting = false;
  /**
   * Windows that asked for voice (`start_session`) and have not stopped. A socket
   * alone is only a data link — every page reads through it, voice on or off — so
   * connecting costs no Gemini quota. The Live session lives exactly as long as
   * this set is non-empty (see session-owners.ts).
   */
  private voiceClients = new Set<WebSocket>();
  /** A reconnect asked for while a start was in flight; beginSession runs it after. */
  private heldReconnectReason: string | null = null;
  /** Multi-account Gemini key rotation engine + one cached client per key index. */
  private keyPool: GeminiKeyPool;
  private geminiClients = new Map<number, GoogleGenAI>();
  /** Cached embedders per `${keyIndex}:${model}` for pooled, key-rotating embeddings. */
  private embedders = new Map<string, Embedder>();
  private conversationStore = new ConversationStore();
  /** Day bookkeeping for the one thread: the extraction watermark and session summaries. */
  private threadStore = new ThreadStore();
  /** The persisted Activity log, for paging; set at the top of start(). */
  private activityStore?: ActivityStore;
  /** Messages older than this were not in her prompt at connect, so recall may surface them. */
  private recallFloorTs = 0;
  /** Ids of the raw messages already in her prompt; recall must not repeat them. */
  private recallInContextIds: Set<string> = new Set();
  private vaultIndex = new VaultIndex();
  private vault!: VaultService;
  private backfillTimer: NodeJS.Timeout | null = null;
  private activityPruneTimer: NodeJS.Timeout | null = null;
  /** Ambient awareness rows (app focus, screen lines, the user's agent sessions). Created on
   *  first use — the agent watch's forwarder needs it before the focus watcher starts. */
  private awarenessStore: AwarenessStore | null = null;
  /** `awareness.enabled` (config.json): false stops every producer and every read of the timeline. */
  private awarenessOn(): boolean {
    return (this.config.awareness ?? DEFAULT_AWARENESS_CONFIG).enabled;
  }
  private awareness(): AwarenessStore {
    if (!this.awarenessStore) this.awarenessStore = new AwarenessStore();
    return this.awarenessStore;
  }
  /** The "Around you" prompt block from the last ~90 min of awareness rows; '' when awareness
   *  is off or nothing happened. Local reads only, no model call. */
  private aroundYouText(): string {
    if (!this.awarenessOn()) return '';
    try {
      const now = Date.now();
      const { events } = this.awareness().page({ since: now - AROUND_YOU_WINDOW_MS, limit: 200 });
      return aroundYouBlock({ events, now, budget: AWARENESS_BLOCK_CHARS });
    } catch (err) {
      console.error('[YURI:daemon] around-you block failed:', err);
      return '';
    }
  }
  /** Awareness keeps 30 days (AWARENESS_KEEP_MS): pruned when the watcher starts and hourly
   *  with the Activity log. Only once a store exists — pruning never creates one. */
  private pruneAwareness(): void {
    try { this.awarenessStore?.pruneOlderThan(Date.now() - AWARENESS_KEEP_MS); }
    catch (err) { console.error('[YURI:daemon] awareness prune failed:', err); }
  }
  private focusWatchStop: (() => void) | null = null;
  /** What Yuri learned from feedback (lessons/*); the suggestion service is its first writer. */
  private lessonStore: LessonStore | null = null;
  private lessons(): LessonStore {
    if (!this.lessonStore) this.lessonStore = new LessonStore();
    return this.lessonStore;
  }
  /** Changes Yuri made to her own playbook (yuri_self_edit), whole-file snapshots for Undo. */
  private readonly playbookVersions = new PlaybookVersionStore();
  /** What yuri_self_edit and Undo read and write: ~/.yuri/playbook.md and nothing else. */
  private selfEditDeps(): SelfEditDeps {
    return {
      read: () => this.readYuriFile('playbook.md') ?? '',
      write: (text) => this.writeYuriFileOrThrow('playbook.md', text),
      versions: this.playbookVersions,
      // A deliberate yes on screen (a self_change card, never grouped, never "Always"); no window → no.
      ask: async (need) => ['once', 'always'].includes(await this.askBackgroundCard(need)),
      now: () => Date.now(),
      onChange: () => {
        this.broadcast(this.playbookChangesMessage());
        activityLog.record({ kind: 'system', status: 'ok', title: 'playbook · changed by Yuri', detail: 'She edited her playbook. It applies from her next session; Undo is in Settings.' });
      },
    };
  }
  /** The last 7 days of her playbook changes, for the "Changed by Yuri · Undo" lines. */
  private playbookChangesMessage(): Record<string, unknown> {
    try {
      const rows = this.playbookVersions.since(Date.now() - 7 * 86_400_000)
        .map((v) => ({ id: v.id, ts: v.ts, section: v.section, kind: v.kind, revertedAt: v.revertedAt }));
      return { type: 'playbook_changes', rows };
    } catch (err) {
      console.error('[YURI:daemon] playbook changes failed:', err);
      return { type: 'playbook_changes', rows: [] };
    }
  }
  /** The "What I've learned" prompt block: the top-scoring lessons, as notes. Local read only. */
  private lessonsText(): string {
    try {
      return lessonsBlock(this.lessons().topLessons(12), LESSONS_BLOCK_CHARS);
    } catch (err) {
      console.error('[YURI:daemon] lessons block failed:', err);
      return '';
    }
  }
  /** The active lessons with their deterministic score, for the "What I've learned" list. */
  private lessonsStateMessage(): Record<string, unknown> {
    try {
      const now = Date.now();
      const lessons = this.lessons().list('active').map((l) => ({
        id: l.id, text: l.text, source: l.source, ts: l.ts, helpful: l.helpful, not_helpful: l.not_helpful, score: lessonScore(l, now),
      }));
      return { type: 'lessons_state', lessons };
    } catch (err) {
      console.error('[YURI:daemon] lessons state failed:', err);
      return { type: 'lessons_state', lessons: [] };
    }
  }
  /** Proactive suggestions over the awareness rows (awareness/suggestion-service.ts). */
  private suggestions: SuggestionService | null = null;
  private suggestionsTimer: NodeJS.Timeout | null = null;
  /** Ambient screen sampling (awareness/screen-sampler.ts); the frames come from the
   *  `video` messages, so it is started eagerly with the focus watcher. */
  private screenSampler: ScreenSampler | null = null;
  private screenRetryTimer: NodeJS.Timeout | null = null;
  private screenRetryAttempt = 0;
  private backfillPausedDay = '';
  /** Week / month roll-ups of day summaries (thread/period-roller.ts); started by startPeriodRoller(). */
  private periodStore = new PeriodStore();
  private periodRoller = new PeriodRoller({
    now: () => Date.now(),
    today: () => localDayKey(Date.now()),
    days: () => this.periodDays(),
    existing: () => this.periodStore.list(),
    put: (p) => this.periodStore.put(p),
    summarise: (text, max) => brain.summarise(text, max, { timeoutMs: ROLLUP_TIMEOUT_MS }),
    thinkerReady: () => brain.statusFor('summary').state === 'ready',
    brainBusy: () => this.brainBusy(),
    record: (a) => (a.status === 'running'
      ? activityLog.record({ kind: 'think', status: 'running', title: a.title, detail: a.detail, refId: a.refId })
      : activityLog.update(a.refId, { status: a.status, detail: a.detail })),
  });
  private periodRollerTimer: NodeJS.Timeout | null = null;
  /** Weekly lesson tidy-up (lessons/consolidator.ts): same readiness as the roller, ≤ 1 run a week. */
  private lessonConsolidator = new LessonConsolidator({
    now: () => Date.now(),
    kv: this.threadStore,
    lessons: { list: (s) => this.lessons().list(s), supersede: (id, by) => this.lessons().supersede(id, by), topLessons: (n, now) => this.lessons().topLessons(n, now) },
    judge: async (prompt) => (await brain.judge(prompt, { runId: `lessons-${localDayKey(Date.now())}`, timeoutMs: CONSOLIDATE_TIMEOUT_MS, label: 'Yuri tidying lessons' }))?.text ?? '',
    thinkerReady: () => brain.statusFor('summary').state === 'ready',
    brainBusy: () => this.brainBusy(),
    proposeSection: (section, content) => proposeSection(section, content, this.selfEditDeps()),
    record: (a) => {
      if (a.status === 'running') activityLog.record({ kind: 'think', status: 'running', title: a.title, detail: a.detail, refId: a.refId });
      else activityLog.update(a.refId, { status: a.status, detail: a.detail });
      if (a.status === 'ok') this.broadcast(this.lessonsStateMessage());
    },
  });
  /** Set by stop(): a thinker warm that finishes during shutdown must not start the roller. */
  private stopped = false;
  /** Project studies run on her opencode outside the job manager; a roll-up waits for them too. */
  private bootstrapsRunning = 0;

  /** Embed the user's notes a batch at a time (every 2 min), within the daily cap.
   *  Her own notes are embedded right after each write instead. */
  private scheduleEmbedBackfill(): void {
    if (this.backfillTimer) return;
    const tick = async () => {
      const day = new Date().toISOString().slice(0, 10);
      if (this.backfillPausedDay === day || this.keyPool.keyCount === 0 || this.vault.roots().mode !== 'obsidian') return;
      try {
        const r = await runEmbedBackfill({ vault: this.vault, index: this.vaultIndex, cap: this.config.vaultEmbedDailyCap ?? 300, day, batch: 25 });
        if (r.exhausted) {
          this.backfillPausedDay = day;
          if (shouldNotifyPaused(r, this.vaultIndex.pendingEmbeddings(1, 'user').length > 0)) {
            activityLog.record({ kind: 'system', status: 'info', title: 'memory vault · embedding paused', detail: 'Reached today\'s embedding budget for your notes — keyword search still finds them; more tomorrow.' });
          }
        }
      } catch (err) { console.error('[YURI:vault] backfill failed:', err); }
    };
    this.backfillTimer = setInterval(() => { void tick(); }, 120_000);
    void tick();
  }
  private projectMemory!: ProjectMemory;
  /** Errors already shown this session — vault problems are reported once, not per write. */
  private reportedVaultErrors = new Set<string>();
  private personStore = new PersonStore();
  private usageStore = new UsageStore();
  private usageMeter: UsageMeter;
  /** What her thinks and jobs cost (as the agents report it), and the daily budget's gate. */
  private spendLedger = new SpendLedger(
    new SpendStore(), this.usageStore, () => this.dailyBudget(),
    // The Gemini row is read in quota days, like the usage meter that writes them.
    () => this.config.usage?.resetTimeZone ?? DEFAULT_USAGE_CONFIG.resetTimeZone,
  );
  private spendGuard = new SpendGuard(this.spendLedger, () => this.dailyBudget(), {
    get: (k) => this.threadStore.getKv(k) ?? null,
    set: (k, v) => this.threadStore.setKv(k, v),
  });
  private speakerId: SpeakerIdentifier;
  /** Settings → Teach Yuri a voice: accepted recordings waiting to be saved (voice-teach.ts). */
  private teachSamples = new TeachSamples();
  // Every message lands in the one continuous thread; sessions no longer own a conversation.
  private currentConversationId: string | undefined = MAIN_CONVERSATION_ID;
  /** A Live session is up and has turns that still need finalizing. */
  private sessionOpen = false;
  private userTurnBuffer = '';
  private modelTurnBuffer = '';

  // --- Engagement / speaker state (reset per session in connectLiveSession) ---
  /** Yuri answers without a fresh wake phrase until now() passes this timestamp. */
  private engagedUntilMs = 0;
  /** The person who currently "holds" the conversation (drives follow-up grace). */
  private engagedPersonId: string | undefined;
  /** The person Yuri believes she is speaking with right now. */
  private currentPerson: CurrentPerson | undefined;
  /** person_id to attribute the next persisted user turn to (set per utterance). */
  private pendingUserPersonId: string | null = null;
  /** Distinct people heard this session (for "2 people are talking" awareness). */
  private sessionSpeakerIds = new Set<string>();
  /** One download at a time — the model is ~384 MB. */
  private speakerModelDownloading = false;
  /** Most recent screen-share frame (base64 JPEG), attached to addressed turns so
   *  Yuri answers about what the user is currently showing. */
  private lastVideoFrame: string | null = null;
  /** Whether we've already surfaced a "voice recognition unavailable" notice. */
  private speakerWarned = false;
  /** Grace tail after Yuri stops speaking, during which mic input is still treated
   *  as her own echo (speaker→mic bleed arrives slightly late). */
  private selfEchoUntilMs = 0;
  /** Reported by the primary window. On headphones there is no speaker→mic bleed,
   *  so the echo tail after her turn can be short. */
  private headphones = false;
  /** The user talked over her (barge-in). Until the cut turn ends, her remaining
   *  audio is dropped instead of forwarded, and the self-echo guard steps aside so
   *  what they are saying reaches her. */
  private bargeInHold = false;
  /** Whether the CURRENT Live session was opened with Gemini's own activity
   *  detection (continuous mode). Fixed at connect — see isContinuousGate. */
  private liveContinuous = false;
  /** Who the MOST RECENT utterance matched (null: no embedding, or nobody known). Gates voice approvals. */
  private lastUtteranceSpeaker: { personId: string | null; at: number } | undefined;
  /** Continuous mode: who was identified when, to tag the turn Gemini took on its own. */
  private turnSpeakers = new TurnSpeakers();
  /** The turn currently being written (flushTurn), so turns persist in order. */
  private turnPersisting: Promise<void> = Promise.resolve();
  /** When the user's text for the current turn started arriving (continuous attribution). */
  private userTurnStartedAt = 0;
  /** The last clip's voice and where it was enrolled — so remember_speaker can move a
   *  clip that was put on the wrong person instead of renaming that person. */
  private lastVoice: LastVoice | undefined;
  /** The gap between the user's turn ending and her voice starting, surfaced as
   *  `status: thinking` so the UI shows her working out an answer instead of
   *  still listening. */
  private readonly thinking = new ThinkingState((state) => this.broadcast({ type: 'status', state }));
  /** What background agents did, across restarts (RECENT AGENT WORK in her prompt). */
  private readonly workLog = new WorkLogStore();
  /** Durable run ledger for harness runs, attempts, and feedback (H2). */
  private readonly harnessStore = new HarnessStore();
  /** Code projects (per-project context in ~/.yuri/projects/<slug>.md). */
  private readonly projectStore = new ProjectStore();
  /** On-screen approvals for her own risky tool calls (approvals.ts). */
  private readonly approvals = new ApprovalBroker();
  /** Per-job "Always" (and whether the user denied) for Antigravity commands; cleared when the job ends. */
  private readonly agyAlwaysSet = new AgyAlways();
  /** Pending agy card id -> job id, so a window joining mid-wait still gets the job on the card. */
  private readonly agyCardJobs = new Map<string, string>();
  /** Pending Claude Code job card id -> job id (same reason). */
  private readonly claudeCardJobs = new Map<string, string>();
  /** Connector-write cards: her opencode session that made the call, so the card groups with that
   *  session's other requests (and keeps it in a join snapshot). Display only. */
  private readonly connCardSessions = new Map<string, string>();
  /** On-screen approvals for connector writes. Not reset in closeSession(): background
   *  agents outlive the voice session and may still be waiting on one. */
  private readonly connectorApprovals = new ApprovalBroker(APPROVAL_TIMEOUT_MS, 'yuri-conn-');
  /** One notification (and at most one spoken note) per burst of approvals from one asking session,
   *  matching the grouped cards on screen (approval-burst.ts). The cards are still broadcast at once. */
  private readonly approvalBurst = new ApprovalBurst({
    isPending: (id) => this.pendingApprovalIds().has(id),
    flush: (b) => {
      const n = burstNotification(b);
      this.sendToPrimary({ type: 'notify', title: n.title, body: n.body });
      const speech = burstSpeech(b);
      if (speech) this.speechGate?.submit(speech);
    },
  });
  /** The connector hub (Integrations). Null until startConnectors() succeeds, or when it failed. */
  private connectorHub: ConnectorHub | null = null;
  private readonly macPermissionNotices = new MacPermissionNotices((m) => this.broadcast(m));
  /** Offline learner that drafts proposals for approval cards at idle (H6). */
  private readonly harnessLearner = new HarnessLearner({
    now: () => Date.now(),
    today: () => localDayKey(Date.now()),
    isHarnessEnabled: () => isHarnessEnabled(this.config.ai),
    thinkerReady: () => brain.statusFor('summary').state === 'ready' || brain.statusFor('think').state === 'ready',
    brainBusy: () => this.brainBusy(),
    harnessStore: this.harnessStore,
    consultFast: async (prompt) => brain.summarise(prompt, 2000, { timeoutMs: 90_000 }),
    requestApproval: (need, onOpen) => this.askBackgroundCard(need, onOpen),
    recordActivity: (a) => (a.status === 'running'
      ? activityLog.record({ kind: 'think', status: 'running', title: a.title, detail: a.detail, refId: a.refId })
      : activityLog.update(a.refId, { status: a.status, detail: a.detail })),
  });
  private harnessLearnerTimer: NodeJS.Timeout | null = null;
  /** The notch on the user's OWN opencode v2 background service (discovered, never started):
   *  their sessions, approvals and forms, sends, Recent and transcripts. Yuri's server never sees
   *  those (events are per process), and her own sessions are filtered out of it. */
  private readonly opencodeWatch = createOpencodeWatch();
  /** The notch's agent watching (Claude Code / OpenCode / agy sessions the user runs). Like
   *  connectorApprovals it is NOT reset in closeSession(): those agents have nothing to do with
   *  the voice session. Started by startAgentWatch() (with opencodeWatch), stopped at shutdown. */
  private readonly agentWatch = new DaemonAgentWatch({
    broadcast: (m) => this.broadcast(m),
    record: (e) => activityLog.record(e),
    update: (refId, patch) => activityLog.update(refId, patch),
    openDb: openReadonlyDb,
    opencode: this.opencodeWatch,
    onStatusChange: () => { void this.agentPlugins.statusMessage().then((m) => this.broadcast(m)).catch(() => {}); },
    // The user's agent sessions are the 'agent' producer of ambient awareness (agent-forward.ts).
    awareness: { record: (e) => { if (this.awarenessOn()) this.awareness().record(e); } },
  });
  private connectorEndpoint: ConnectorEndpoint | null = null;
  /** Per-agent caps on yuri_ask_user / yuri_notify; one per daemon so a restarted endpoint keeps them. */
  private readonly reachLimits = new ReachLimiter();
  /** The voice side's project/notes hooks, shared with the opencode plugin's notes and brief. */
  private projectHooks!: ProjectHooks;
  /** Acting on the user's own agent sessions (ActionBroker + VoiceFloor + AgentAskQueue) and the
   *  Reach Yuri lines, behind the agent_* messages. Like agentWatch it is NOT reset in closeSession():
   *  pending cards and agents' questions outlive the voice session. Stopped at shutdown. */
  /** One iTerm driver for AgentPlugins and "Open in terminal" (both write to tabs they create). */
  private readonly iterm = createITerm();
  private readonly agentPlugins = new AgentPlugins({
    broadcast: (m) => this.broadcast(m),
    record: (e) => activityLog.record(e),
    sessions: () => this.agentWatch.current().sessions,
    settings: () => this.agentWatch.currentSettings(),
    watchStatus: () => this.agentWatch.status(),
    iterm: this.iterm,
    promptServer: (sessionId, text) => this.opencodeWatch.prompt(sessionId, text),
    openDb: openReadonlyDb,
    opencode: this.opencodeWatch,
    home: os.homedir(),
    exists: (p) => fs.existsSync(p),
    writeTaskFile: (text) => writeTaskFile(text),
    discardTaskFile: (f) => discardTaskFile(f),
    projectDirs: () => this.config.projectDirs ?? [],
    voice: {
      voiceApprovals: () => this.agentWatch.currentSettings()?.voiceApprovals === true,
      ownerId: () => this.personStore.getOwner()?.id ?? null,
      speakerAvailable: () => this.speakerId.available,
      continuous: () => this.liveContinuous,
      speakerFresh: () => speakerIsFresh(this.lastUtteranceSpeaker, this.currentPerson?.id, Date.now()),
      currentPerson: () => this.currentPerson && { id: this.currentPerson.id, isNew: this.currentPerson.isNew },
      // A voice yes / answer counts only when this is newer than what it answers (the readback).
      lastOwnerUtteranceAt: () => ownerUtteranceAt(this.lastUtteranceSpeaker, this.personStore.getOwner()?.id ?? null),
    },
    asks: {
      voiceUp: () => !!this.activeSession,
      isResponding: () => !!this.speechGate?.isResponding,
      speak: (t) => { this.speechGate?.submit(t); },
    },
    reach: {
      adapters: { claude: createClaudeAdapter({ home: os.homedir() }), opencode: createOpencodeAdapter({ home: os.homedir() }) },
      endpoint: () => this.connectorEndpoint,
      tokens: { mint: (a) => mintAgentToken(a), revoke: (a) => revokeAgentToken(a), has: (a) => hasAgentToken(a), snapshot: (a) => snapshotAgentToken(a), restore: (a, s) => restoreAgentToken(a, s) },
    },
  });
  /** Resolves when saved connections have started (or CONNECTORS_SETTLE_MS passed). */
  private connectorsSettled: Promise<void> = Promise.resolve();
  private readonly connectorErrors = new ErrorDeduper(CONNECTOR_ERROR_WINDOW_MS);
  private connectorsStateTimer: ReturnType<typeof setTimeout> | null = null;
  /** Today's/tomorrow's events for Home (via the calendar connector; no Gemini). Started by startHome(). */
  private calendarGlance: CalendarGlance | null = null;
  /** CPU/memory/disk/battery for the Home "This Mac" card; sampled only when a window asks. */
  private readonly systemStats = new SystemStatsSampler();
  /** Run-scoped auto-approval tokens for "allow changes" routines. A field initializer, so it
   *  exists before startConnectors() hands the hub its autoApprove. */
  private readonly routineGrants = new RoutineGrants();
  /** Her CLI brains (Claude Code, agy) and their shared run registry, approvals and questions. */
  private readonly cliBrains: CliBrains;
  /** The `yuri` plugin's handler table: /plugin/* for her opencode, `yuri_*` MCP tools for CLI-brain runs. */
  private pluginHandlerTable: PluginHandlers | null = null;
  /** Scheduled routines: CRUD, the runner, and what is delivered when. Started by startRoutines(). */
  private readonly routines: RoutineService;
  private readonly specialists: SpecialistService;
  private specialistJudge: SpecialistJudge | null = null;
  /** Pairs Yuri's judgment with the card opencode then raises, so a specialist's "Always" is Yuri's own grant. */
  private readonly opencodeCardGrants = new OpencodeCardGrants();
  private readonly specialistDecisions = new SpecialistDecisionStore();
  /** Continuous mode: routine results go out through the speech gate after her answer, never
   *  injected on the utterance (it would race Gemini's own turn detection). */
  private readonly routineHandoff = new ContinuousGreetingHandoff({
    hasPending: () => this.routines.hasPendingGreeting(),
    isResponding: () => !!this.speechGate?.isResponding,
    deliver: () => this.deliverRoutineNoteProactively(),
  });
  private routinesStateTimer: ReturnType<typeof setTimeout> | null = null;
  private specialistsStateTimer: ReturnType<typeof setTimeout> | null = null;
  private specialistsPromptTimer: ReturnType<typeof setTimeout> | null = null;
  /** Past messages already volunteered this session (proactive recall never repeats one). */
  private sharedRecallIds = new Set<string>();
  /** The project in her context right now — so a switch is announced once, not per call. */
  private activeProjectSlug: string | undefined;
  /** Summaries run one at a time: each merges into ~/.yuri/state.md, and two
   *  merging at once would each overwrite the other's update. */
  private memoryQueue: Promise<void> = Promise.resolve();
  /** Folds past days into summaries (startup, session start, midnight) on that same queue. */
  private compactor: DayCompactor;
  /** Stops the reconnect loop when Gemini keeps killing sessions mid-turn. */
  private readonly droppedTurns = new DroppedTurnBreaker();
  /** When the last real exchange with Yuri happened — gates the tight fast path so a
   *  conversation that has moved on (a call, another person) gets re-classified. */
  private lastExchangeAt = 0;
  /** Explicit do-not-disturb ("hold on, I'm on a call") until this timestamp. */
  private dndUntilMs = 0;
  /** Normalized task → start time of think calls currently reasoning in the
   *  background. Loop-breaker: Yuri re-dispatching the same task while the first
   *  run is still in flight (or after a timeout) is how she gets stuck repeating
   *  herself — duplicates are rejected instead of started. */
  private inflightThinks = new Map<string, { topic: string; startedAt: number; task: string }>();
  /** Was the last thing she was given a think result? A think started then answers the result, not the user. */
  private thinkRelay = new ThinkRelayGuard();

  constructor(config: YuriConfig, toolAgent: ToolAgent, mcpManager: MCPServerManager) {
    this.config = config;
    this.vault = new VaultService({
      index: this.vaultIndex,
      roots: () => resolveVaultRoots(this.config.memoryVault),
      embed: (t) => this.pooledEmbed(t),
      onChange: () => { this.memoryGraphChanged(); void this.vault?.embedPending(10, 'yuri').catch(() => 0); },
    });
    this.projectMemory = new ProjectMemory({ vault: this.vault, projects: this.projectStore, index: this.vaultIndex });
    this.toolAgent = toolAgent;
    this.mcpManager = mcpManager;
    const sid = config.engagement?.speakerId;
    this.speakerId = createSpeakerIdentifier({ enabled: sid?.enabled !== false, cacheDir: MODEL_CACHE_DIR });
    this.keyPool = new GeminiKeyPool(this.geminiKeys());
    this.compactor = new DayCompactor({
      thread: this.threadStore,
      memories: {
        list: () => persistentMemory.getMemories(),
        updateStatus: (id, s) => persistentMemory.updateStatus(id, s),
        deleteMemory: (id) => persistentMemory.deleteMemory(id),
        updateContent: (id, c, e) => persistentMemory.updateContent(id, c, e),
      },
      compact: (i) => { const { provider, model } = this.resolveTextProvider(); return compactDay(provider, model, i); },
      embed: (t) => this.pooledEmbed(t),
      readState: () => this.readWorkingState(),
      writeState: (md) => this.writeYuriFile(WORKING_STATE_FILE, `${md.trim()}\n`),
      enqueue: (job) => this.enqueueMemory(job),
      canCall: () => this.keyPool.keyCount > 0,
      coolingDown: () => this.keyPool.isExhausted(this.modelGroups().text),
      scheduleRetry: (key, rerun) => this.scheduleMemoryRetry(key, rerun),
      clearRetry: (key) => this.clearMemoryRetry(key),
      // Quota notes share the extraction's once-a-day guard, so a spent day says so once.
      record: (e) => (e.title === COMPACTION_QUOTA_TITLE ? this.noteQuotaOnce(e.detail ?? '') : activityLog.record(e)),
      onChanged: () => this.memoryGraphChanged(),
    });

    // Model-usage meter for the quota page. Limits are operator estimates (no
    // quota API exists); usage is counted locally and persisted across restarts.
    const usageCfg = config.usage ?? DEFAULT_USAGE_CONFIG;
    this.usageMeter = new UsageMeter({
      store: this.usageStore,
      timeZone: usageCfg.resetTimeZone ?? DEFAULT_USAGE_CONFIG.resetTimeZone,
      limits: usageCfg.limits ?? DEFAULT_USAGE_CONFIG.limits,
    });

    // Every think and job (opencode, Claude Code, agy, delegated, routine runs) books its spend here.
    brain.onSpend = jobManager.onSpend = (r) => this.spendLedger.record(r);
    // Live progress ("Yuri is cooking"): already throttled to 4/s by BrainTasks.
    brain.onTasksChange = (tasks) => this.broadcast({ type: 'brain_tasks', tasks });
    brain.setHarnessStore(this.harnessStore);
    // A job's check runs a project script only after a yes on screen (shell always asks).
    brain.setCheckApprover(async (command, cwd) => (await this.askBackgroundCard({
      kind: 'agent_shell', action: 'wants to run a check after a job', target: `${command} (in ${cwd})`, once: true,
    })) !== 'reject');
    this.harnessStore.onChange(() => this.broadcast(this.harnessStateMessage()));
    this.spendLedger.onChange(() => this.spendChanged());

    // Her CLI brains, registered with the router, which only uses one that `ai.brain` names (no
    // `ai.brain` → today's opencode alone). The restart sweep runs first, before any run can start:
    // runs a previous process left running are interrupted and their dirs (dead bearers) removed.
    this.cliBrains = createCliBrains({
      runsFile: path.join(os.homedir(), '.yuri', 'brain-runs.json'),
      claudeSettingsFile: path.join(os.homedir(), '.yuri', 'claude-brain', 'settings.json'),
      agyHooksFile: agyHooksPath(os.homedir()),
      grants: this.routineGrants,
      activity: activityLog,
      endpoint: () => {
        const ep = this.connectorEndpoint;
        return ep ? { url: ep.url, token: ep.token, baseUrl: ep.baseUrl } : null;
      },
      briefFor: (run) => this.brainHandlers().forRun(run).brief(run.sessionId || `brain_${run.id}`),
      // Only asked for a specialist's run, so a specialist that is gone (deleted, undone) gets none, never all.
      specialistConnectors: async (id) => this.specialists.get(id)?.connectors ?? [],
      judge: (run, toolName, input, real) => this.judgeRunApproval(run, toolName, input, real),
      rememberAlways: (specialistId, grant) => this.rememberSpecialistAlways(specialistId, grant),
      hasWindow: () => this.clients.size > 0,
      speakDeny: (run, _toolName, input) => {
        const target = typeof (input as any)?.command === 'string' ? (input as any).command : run.title;
        this.speechGate?.submit(`I stopped ${this.specialists.get(run.specialistId ?? '')?.name ?? 'the specialist'} from ${String(target).slice(0, 120)}.`);
      },
      claudeModels: () => this.configuredModelsOf('claude'),
    });
    this.cliBrains.sweep();
    this.registerCliBrains(this.cliBrains);
    // So the first Settings / Routine form open does not wait ~5 s on `agy models`.
    void brain.prefetchModels();

    // Let Yuri bind a name to the current speaker's voiceprint (quota-free DB write),
    // so a recognized voice is greeted by name instead of being asked every session.
    this.toolAgent.setRememberSpeaker((name) => {
      try {
        const out = rememberSpeaker(this.personStore, name, this.currentPerson, this.lastVoice, Date.now());
        if (out.changed) {
          this.currentPerson = out.current;
          if (out.current) this.sessionSpeakerIds.add(out.current.id);
          this.memoryGraphChanged();
        }
        return out.result;
      } catch (err) {
        console.error('[YURI:daemon] remember_speaker failed:', err);
        return "Sorry, I couldn't save that just now.";
      }
    });
    this.toolAgent.setRememberPronouns((pronouns, person) => {
      try {
        const out = rememberPronouns(this.personStore, pronouns, person, this.currentPerson);
        if (out.changed) this.currentPerson = out.current;
        return out.result;
      } catch (err) {
        console.error('[YURI:daemon] remember_pronouns failed:', err);
        return "Sorry, I couldn't save that just now.";
      }
    });
    this.toolAgent.setMacPermissions(this.macPermissionNotices);
    this.agentPlugins.broker.setAutomationDeniedHandler(() => this.macPermissionNotices.raise({ kind: 'automation', reason: "Yuri isn't allowed to control iTerm.", feature: 'iterm' }));

    // Owner-voice approval of the user's own coding agent (notch). No model call.
    // Voice side of acting on those sessions: propose / confirm / answer an agent's question.
    this.toolAgent.setAgentAction((args) => this.agentPlugins.agentAction(args));
    this.toolAgent.setConfirmAgentAction((decision) => this.agentPlugins.confirmAgentAction(decision));
    this.toolAgent.setAnswerAgentQuestion((answer) => this.agentPlugins.answerAgentQuestion(answer));
    this.toolAgent.setAnswerApproval((decision) => answerApproval({
      voiceApprovals: () => this.agentWatch.currentSettings()?.voiceApprovals === true,
      ownerId: () => this.personStore.getOwner()?.id ?? null,
      speakerAvailable: () => this.speakerId.available,
      continuous: () => this.liveContinuous,
      speakerFresh: () => speakerIsFresh(this.lastUtteranceSpeaker, this.currentPerson?.id, Date.now()),
      currentPerson: () => this.currentPerson && { id: this.currentPerson.id, isNew: this.currentPerson.isNew },
      newestPending: () => this.agentWatch.newestPending('approval'),
      reply: (id, reply) => this.agentWatch.reply(id, reply),
      // Her specialists' cards may be answered by the owner's voice; every other card of her own team needs a click.
      ownCards: () => this.voiceCards(),
      replyOwn: (id, reply) => {
        if (!brain.listPermissions().some((r) => r.id === id)) return false;
        void this.handlePermissionReply(id, reply);
        return true;
      },
      ownerUtteranceAt: () => ownerUtteranceAt(this.lastUtteranceSpeaker, this.personStore.getOwner()?.id ?? null),
      ownPending: () => brain.listPermissions().length > this.voiceCards().length
        || this.approvals.list().length > 0 || this.connectorApprovals.list().length > 0,
    }, decision));

    // Let Yuri introspect her own parallel thinking ("what are you working on?").
    this.toolAgent.setListThoughts(() => this.currentThoughts());

    // Explicit, device-independent "stay out of this" control. The user's call or
    // meeting may be on a phone or another machine that this Mac can't observe, so
    // their word is the signal: go silent until they summon her with "Hey Yuri".
    this.toolAgent.setAvailability((busy, minutes) => {
      if (busy) {
        const mins = minutes && minutes > 0 ? minutes : 60;
        this.dndUntilMs = Date.now() + mins * 60_000;
        this.engagedUntilMs = 0;
        this.engagedPersonId = undefined;
        this.speechGate?.pause();
        this.broadcast({ type: 'availability', busy: true, untilMs: this.dndUntilMs });
        activityLog.record({
          kind: 'system', title: 'availability · quiet', status: 'ok',
          detail: `Staying quiet for up to ${mins} min — say "Hey Yuri" to bring her back.`,
        });
        console.log(`[YURI:daemon] Do-not-disturb ON for ${mins} min (wake phrase still works).`);
        return `Got it — going quiet for up to ${mins} minutes. Say "Hey Yuri" whenever you need me.`;
      }
      this.dndUntilMs = 0;
      this.speechGate?.resume();
      this.broadcast({ type: 'availability', busy: false });
      activityLog.record({ kind: 'system', title: 'availability · listening', status: 'ok', detail: 'Back to normal listening.' });
      console.log('[YURI:daemon] Do-not-disturb OFF.');
      return "Welcome back — I'm listening again.";
    });

    // Let Yuri switch her own provider/model by voice (persists + broadcasts to UI).
    // Settings → Background agents decides which agents dispatch_subagent may use.
    this.toolAgent.setAgentSettings(() => this.config.agents);
    this.toolAgent.setHarnessEnabledFn(() => isHarnessEnabled(this.config.ai));
    // continueJob: this run's jobs first (so a still-running one is caught),
    // then the work log, which survives restarts.
    this.toolAgent.setApprovalGate((name, args) => this.approveToolCall(name, args));
    this.toolAgent.setSpendGate((label) => this.overBudgetGate(label));
    this.toolAgent.setConversationMode((mode, bargeIn) => this.switchConversationMode(mode, bargeIn));
    this.toolAgent.setProjectDirsFn(() => this.config.projectDirs ?? []);
    // A job in one of these folders may reach the max tier (brain/tiers.ts jobTier).
    brain.setProjectDirs(() => this.config.projectDirs ?? []);
    this.projectHooks = {
      touch: (dir) => this.noteProject(dir),
      editNotes: (dir, note, text, action) => this.editProjectNotes(dir, note, text, action),
      briefFor: async (dir, task) => {
        const root = dir ? findProjectRoot(dir) : undefined;
        const record = dir ? (root ? this.projectStore.findByPath(root) : undefined)
          : this.activeProjectSlug ? this.projectStore.get(this.activeProjectSlug) : undefined;
        if (!record) return undefined;
        try { return await this.projectMemory.briefFor(record, task); } catch (err) { this.reportVaultError(err); return undefined; }
      },
      searchNotes: async (query, scope, project) => {
        try { this.vault.rescan(); } catch (err) { this.reportVaultError(err); }
        const slug = project ? matchProject(project, this.projectStore.list(100))?.slug : undefined;
        const owner = scope === 'yuri' ? 'yuri' : scope === 'mine' ? 'user' : undefined;
        const hits = this.vault.search(query, { owner, projectSlug: slug, k: 8 });
        if (!hits.length) return `No notes match "${query}".`;
        return hits.map((h) => `- ${h.title} [${h.owner === 'yuri' ? 'yours' : 'user\'s'}] path: ${h.path}\n  ${h.snippet || h.summary}`).join('\n');
      },
      readNote: (p) => {
        const md = this.vault.readIndexed(p);
        if (md === undefined) return { error: `no note at ${p} (use a path from search_notes).` };
        return md.length > 8000 ? `${md.slice(0, 8000)}\n… (truncated)` : md;
      },
      setActive: (q) => {
        const record = matchProject(q, this.projectStore.list(100));
        if (!record) return `Error: I don't know a project called "${q}" yet — work in its folder once (or name the path) and I'll remember it.`;
        this.noteProject(record.rootPath);
        return `Active project: ${record.name}. Its memory is loaded.`;
      },
    };
    this.toolAgent.setProjectHooks(this.projectHooks);
    // Her own job that ran on a CLI brain is continued as her own job again ('opencode' dispatch,
    // naming the brain): the router resumes it on the brain that owns its session, never as a worker
    // process. A worker's job keeps its agent.
    const ownJob = (agent: string, viaBrain: boolean, sessionId?: string): { agent: string; brain?: 'claude' | 'agy' } => {
      if (agent !== 'claude' && agent !== 'agy') return { agent };
      const hers = viaBrain || (!!sessionId && brain.ownerOf(sessionId)?.id === agent);
      return hers ? { agent: 'opencode', brain: agent } : { agent };
    };
    this.toolAgent.setPastJobLookup((id) => {
      const live = jobManager.list().find((j) => j.id === id);
      if (live) return { id: live.id, ...ownJob(live.agent, !!live.viaBrain, live.sessionId), sessionId: live.sessionId, directory: live.cwd, status: live.status, ...(live.specialistId ? { specialistId: live.specialistId } : {}) };
      const past = this.workLog.get(id);
      return past ? { id: past.id, ...ownJob(past.agent, false, past.sessionId), sessionId: past.sessionId, directory: past.directory, status: past.status, ...(past.specialistId ? { specialistId: past.specialistId } : {}) } : undefined;
    });
    this.toolAgent.setSwitchModel((model) => {
      const current = this.currentModelsConfig();
      const merged: ModelsConfig = {
        provider: current.provider,
        primaryModel: model ?? current.primaryModel,
      };
      const invalid = this.validateModelsSelection(merged.provider, merged.primaryModel);
      if (invalid) return invalid;
      this.applyModelsDto(merged);
      try {
        this.saveConfig();
      } catch (err) {
        console.error('[YURI:daemon] Failed to persist model switch:', err);
      }
      this.applyModelSwitch();
      this.broadcast({ type: 'models_config', config: merged });
      activityLog.record({
        kind: 'system', title: 'models · switched (voice)', status: 'ok',
        detail: `${merged.provider} · ${merged.primaryModel}`,
      });
      return `Done — I'll use ${merged.provider} (${merged.primaryModel}) for reasoning and memory. Voice and embeddings stay on Gemini.`;
    });

    // When a background job (dispatch_subagent) finishes — even after the stream stopped — Yuri
    // proactively reports it (queued + spoken on reconnect) and fires a desktop notification.
    jobManager.onComplete = (job, tail) => this.handleJobComplete(job, tail);
    // Each background agent gets a live tab in the dock: its status, and what it
    // is doing as it does it. Broadcast — both windows show the same jobs.
    jobManager.onUpdate = (job) => this.broadcast({ type: 'job_update', job });
    jobManager.onOutput = (id, text, mode) => this.broadcast({ type: 'job_output', id, text, mode });
    // An Antigravity job's "Always" approvals end with the job.
    jobManager.agyUserDenied = (jobId) => this.agyAlwaysSet.userDenied(jobId);
    jobManager.onAgyJobEnd = (jobId) => this.agyAlwaysSet.endJob(jobId);
    jobManager.onAgyApprovalsUnavailable = (jobId) => activityLog.record({
      kind: 'error', status: 'failed', title: 'Antigravity approvals unavailable',
      detail: `Antigravity job ${jobId.replace(/^job_/, '').slice(0, 4)} runs without asking before commands: integrations failed to start, so approvals are unavailable.`,
    });
    // Her brains' approvals: a session stops and waits until someone answers, so
    // each one becomes a toast in every window (and a word from Yuri).
    brain.onPermission = (req) => this.handlePermissionAsked(req);
    brain.onPermissionResolved = (id, reply) => {
      this.opencodeCardGrants.forget(id);
      this.broadcast({ type: 'permission_resolved', id, reply });
      activityLog.update(`perm-${id}`, {
        status: reply === 'reject' ? 'failed' : reply === 'expired' ? 'info' : 'ok',
        detail: reply === 'reject' ? 'Denied' : reply === 'always' ? 'Allowed (always, for this pattern)' : reply === 'once' ? 'Allowed once' : 'No longer waiting',
      });
    };

    // Questions from Yuri's own opencode sessions (v2 forms): the same card the user's agents' questions use.
    brain.onForm = (f) => this.handleFormAsked(f);
    brain.onFormResolved = (id) => {
      this.formReplyFailed.delete(id);
      this.broadcast({ type: 'agent_question_resolved', id: `yuri-form-${id}` });
      activityLog.update(`form-${id}`, { status: 'ok', detail: 'Answered or no longer waiting' });
    };

    // Routines. Constructed (and bridged) here; started by startRoutines() once connectors settle.
    this.routines = new RoutineService({
      store: new RoutineStore(),
      startJob: (req) => this.startRoutineJob(req),
      cancelJob: (id) => { jobManager.cancel(id); },
      activityLog,
      grants: this.routineGrants,
    });
    this.specialists = new SpecialistService({
      store: new SpecialistStore(),
      agents: async () => (await brain.agentsInfo()).map((agent) => ({
        agent: agent.agent,
        state: agent.status.state,
        ...(agent.status.detail ? { detail: agent.status.detail } : {}),
        capabilities: agent.capabilities,
        models: agent.models.map((model) => ({ id: model.model, efforts: model.efforts as ReasoningEffort[] })),
      } as AgentFacts)),
      projectDirs: () => this.config.projectDirs ?? [],
      connected: () => this.connectorHub?.views().filter((view) => view.status === 'connected').map((view) => view.manifest.id) ?? [],
      activity: (event) => activityLog.record(event),
      onChange: () => {
        this.scheduleSpecialistsState();
        this.scheduleSpecialistsPrompt();
      },
    });
    this.specialistJudge = new SpecialistJudge({
      store: this.specialistDecisions, brain,
      specialists: this.specialists, home: os.homedir(),
      realpath: (value) => fs.realpathSync.native(value),
      readJson: (value) => JSON.parse(fs.readFileSync(value, 'utf8')),
      shellJudgeable: (agent) => agent === 'claude' && CLAUDE_SHELL_JUDGEABLE,
      defaultsOff: () => this.specialistDefaultsOff(),
      // `row`, as CLAUDE.md §4 names it and the renderer reads it.
      broadcast: (row) => this.broadcast({ type: 'specialist_decision', row }),
      noteFailure: (detail) => this.noteJudgeFailure(detail),
    });
    this.toolAgent.setSpecialistService(this.specialists);
    this.routines.setBridges({
      isVoiceLive: () => !!this.activeSession && !!this.speechGate,
      // Through the one live session's gate, so a result waits for her current turn to end.
      speak: (t) => this.speechGate?.submit(t),
      // notify is primary only, or each window would raise its own notification. Cards are
      // broadcast: only the dashboard mounts RoutineResultCard (so it opens once), and a tray
      // that happens to be primary must not swallow them.
      notify: (title, body) => this.sendToPrimary({ type: 'notify', title, body }),
      showCards: (cards) => this.broadcast({ type: 'routine_result', cards }),
      changed: () => this.scheduleRoutinesState(),
    });
    this.toolAgent.setRoutineService(this.routines);
    try {
      getTaskScheduler().setChangeListener(() => this.broadcast(this.tasksStateMessage()));
    } catch (e) { console.error('[YURI:daemon] Task scheduler not ready; Running tasks will not update live:', e); }
  }

  /** One routine run as an opencode job, on the readonly or routine-allow profile (routineJobOptions). */
  private startRoutineJob(req: RoutineJobRequest): { jobId: string; done: Promise<string> } {
    let settle!: (job: Job, text: string) => void;
    const done = new Promise<string>((resolve, reject) => {
      settle = (job, text) => {
        // A declined run resolves with the declined text: a `ready` run, not a failure toast.
        const r = routineJobOutcome(job, text);
        if (r.ok) resolve(r.text); else reject(new Error(r.error));
      };
    });
    // Always 'opencode' = through the brain router, never a raw CLI worker (which would skip the routine's
    // readonly profile and grant). A routine's own brain/model rides routineJobOptions as a pin.
    const job = jobManager.dispatch('opencode', req.label, undefined, routineJobOptions(req, this.routineGrants, (j, text) => settle(j, text)));
    return { jobId: job.id, done };
  }

  /** Start the Home calendar glance. index.ts calls this after connectors settle (needs the hub). */
  startHome(): void {
    const hub = this.connectorHub;
    if (!hub || this.calendarGlance) return;
    try {
      this.calendarGlance = new CalendarGlance(
        hub,
        (glance) => this.broadcast({ type: 'calendar_glance', glance }),
        Date.now,
        // Once per ok→error (CalendarGlance de-dupes); its tool calls are quiet, so this is the only entry.
        (error) => activityLog.record({ kind: 'error', status: 'failed', title: "Couldn't read your calendar", detail: error }),
      );
      this.calendarGlance.start();
    } catch (err) {
      console.error('[YURI:daemon] Calendar glance failed to start:', err);
    }
  }

  private calendarGlanceMessage(): Record<string, unknown> {
    return {
      type: 'calendar_glance',
      glance: this.calendarGlance?.current() ?? { status: 'not_connected', events: [], fetchedAt: null },
    };
  }

  /**
   * Every day row the periods can cover: each day with dialogue (as the compactor counts it), plus
   * any day whose summary outlived its rows. The full history, never a recent window, or a period
   * would read as complete with days missing.
   */
  private periodDays(): DayInfo[] {
    const summaries = new Map(this.threadStore.listDaySummaries().filter((d) => d.summary.trim()).map((d) => [d.day, d]));
    const days = new Set(this.threadStore.dayStats().filter((d) => d.total > 0).map((d) => d.day));
    for (const day of summaries.keys()) days.add(day);
    return [...days].map((day) => {
      const s = summaries.get(day);
      return { day, hasDialogue: true, ...(s ? { summary: s.summary, summarizedAt: s.compactedAt } : {}) };
    });
  }

  /** A think, a job (routine runs are jobs) or a project study is using her opencode. */
  private brainBusy(): boolean {
    return this.inflightThinks.size > 0 || this.bootstrapsRunning > 0 || jobManager.list().some((j) => j.status === 'running');
  }

  /** Check for ready roll-ups now, then hourly. index.ts calls this once the thinker has warmed. */
  startPeriodRoller(): void {
    if (this.stopped || this.periodRollerTimer) return;
    // The lesson tidy-up goes after the roll-up, never alongside it: one tool-free run at a time.
    const rollThenTidy = () => { void this.periodRoller.tick().then(() => this.lessonConsolidator.tick()); };
    rollThenTidy();
    this.periodRollerTimer = setInterval(rollThenTidy, 60 * 60 * 1000);
    if ((this as any).harnessLearner) {
      void (this as any).harnessLearner.tick();
      (this as any).harnessLearnerTimer = setInterval(() => { void (this as any).harnessLearner.tick(); }, 60 * 60 * 1000);
    }
  }

  /** Start the routine runner (catch-up included). index.ts calls this after connectors settle,
   *  so a run due at launch can reach the user's mail and calendar. */
  startRoutines(): void {
    try {
      this.routines.start();
    } catch (err) {
      console.error('[YURI:daemon] Routines failed to start:', err);
      activityLog.record({ kind: 'error', status: 'failed', title: 'routines · unavailable', detail: describeError(err) });
    }
  }

  /** Ambient focus watcher (awareness/focus-watcher.ts): polls the frontmost app, deduped,
   *  into the awareness store — no Gemini. index.ts calls this once, gated out of e2e. */
  startFocusWatch(): void {
    if (this.stopped || this.focusWatchStop) return;
    const awareness = this.config.awareness ?? DEFAULT_AWARENESS_CONFIG;
    if (!awareness.enabled) return;
    try {
      this.pruneAwareness();
      this.focusWatchStop = startFocusWatch(this.awareness(), { mutedApps: awareness.mutedApps, urls: awareness.urls });
    } catch (err) {
      console.error('[YURI:daemon] Focus watcher failed to start:', err);
      activityLog.record({ kind: 'error', status: 'failed', title: 'focus watcher · unavailable', detail: describeError(err) });
    }
  }

  /** Settings changed an awareness switch: stop the watcher and suggestions, then start what is on. */
  private restartAwareness(): void {
    if (this.focusWatchStop) { this.focusWatchStop(); this.focusWatchStop = null; }
    if (this.suggestionsTimer) { clearInterval(this.suggestionsTimer); this.suggestionsTimer = null; }
    this.suggestions?.stop();
    this.suggestions = null;
    // index.ts never starts them in test mode; a Settings change must not either.
    if (isE2E()) return;
    this.startFocusWatch();
    this.startSuggestions();
  }

  /** Proactive suggestions: the detectors run once a minute over the last 30 min of awareness,
   *  and the suggestion service gates what they find (budget, cooldown, mid-turn, busy, quiet
   *  hours, the detector's lesson). Local only — no model call. Gated out of e2e like the watcher. */
  startSuggestions(): void {
    if (this.stopped || this.suggestions) return;
    const awareness = this.config.awareness ?? DEFAULT_AWARENESS_CONFIG;
    if (!awareness.enabled) return;
    this.suggestions = new SuggestionService({
      candidates: () => {
        const now = Date.now();
        const { events } = this.awareness().page({ since: now - 30 * 60_000, limit: 200 });
        return runDetectors(now, events, detectorsOn((this.config.awareness ?? DEFAULT_AWARENESS_CONFIG).detectors));
      },
      kv: this.threadStore,
      lessons: this.lessons(),
      broadcast: (m) => this.broadcast(m),
      speak: (text, claim) => this.speechGate?.submit(text, { claim }),
      hasVoice: () => !!this.activeSession,
      midTurn: () => this.speechGate?.isResponding ?? false,
      busy: () => brain.tasks.list().some((t) => !['done', 'failed', 'cancelled', 'blocked'].includes(t.stage)),
      config: () => (this.config.awareness ?? DEFAULT_AWARENESS_CONFIG).proactive,
      onLessonsChange: () => this.broadcast(this.lessonsStateMessage()),
      // Handed to Yuri as a [System] note through the speech gate — never as a typed user turn, so the
      // agent text in it is not stored as the user's words, replayed, or extracted into a lesson.
      // Every step she then takes asks on screen as usual. No voice session: no one to hand it to.
      act: (s) => {
        if (!this.activeSession || !this.speechGate) return false;
        this.speechGate.submit(doItPrompt(s));
        return true;
      },
    });
    this.suggestionsTimer = setInterval(() => this.suggestions?.tick(), 60_000);
    this.suggestionsTimer.unref?.();
  }

  /** Ambient screen sampler (awareness/screen-sampler.ts): one stored line per changed
   *  frame, at most `awareness.screen.dailyCap` a day, latching off for the rest of the
   *  local day on a quota 429. Frames arrive with the `video` messages, so this is
   *  started with the focus watcher — one awareness start, one store. Gated out of e2e. */
  startScreenSampler(): void {
    if (this.stopped || this.screenSampler) return;
    // Off unless `awareness.screen.enabled`: each sample spends the text pool memory
    // extraction and day compaction need (CLAUDE.md §6); the focus rows are the free signal.
    const awareness = this.config.awareness ?? DEFAULT_AWARENESS_CONFIG;
    if (!awareness.enabled || !awareness.screen.enabled) return;
    try {
      this.screenSampler = new ScreenSampler({
        store: this.awareness(),
        dailyCap: awareness.screen.dailyCap,
        minGapMs: awareness.screen.minGapMin * 60_000,
        // The quota latch and the day's counter live in the same kv table the
        // day compactor uses (thread/kv), so a restart that day honours both.
        kv: this.threadStore,
        summarize: (frame) => this.summarizeScreenFrame(frame),
        canCall: () => this.keyPool.keyCount > 0,
        coolingDown: () => this.keyPool.isExhausted(this.modelGroups().text),
        scheduleRetry: (rerun) => this.scheduleScreenRetry(rerun),
        clearRetry: () => this.clearScreenRetry(),
        record: (a) => activityLog.record(a),
        now: () => Date.now(),
      });
    } catch (err) {
      console.error('[YURI:daemon] Screen sampler failed to start:', err);
      activityLog.record({ kind: 'error', status: 'failed', title: 'screen sampler · unavailable', detail: describeError(err) });
    }
  }

  /**
   * ONE call on the memory-model bucket for one captured frame: a single line.
   * The same pooled text provider memory extraction uses (same bucket, same key
   * rotation), with the image riding the request — it is discarded with the answer.
   */
  private async summarizeScreenFrame(frame: string): Promise<string> {
    const { provider } = this.resolveTextProvider();
    const result = await provider.generateStructured({
      model: '',
      userText: 'Describe what is on this screen in one short line of at most 12 words. Name the app or the file if you recognise it. Answer only with the JSON.',
      schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      temperature: 0.1,
      inlineData: { mimeType: 'image/jpeg', data: frame },
    });
    const summary = String(result.data?.summary ?? result.raw ?? '');
    return summary.replace(/\s+/g, ' ').trim();
  }

  /** 503 overload: 1, 5 then 15 min — the same ladder memory extraction uses, and
   *  never for a quota error (a spent daily quota does not come back in minutes). */
  private scheduleScreenRetry(rerun: () => void): void {
    if (this.screenRetryTimer) clearTimeout(this.screenRetryTimer);
    const delay = screenRetryDelayMs(this.screenRetryAttempt);
    if (delay === null) {
      this.screenRetryAttempt = 0;
      return;
    }
    const attempt = this.screenRetryAttempt;
    this.screenRetryAttempt = attempt + 1;
    if (attempt === 0) {
      activityLog.record({ kind: 'system', status: 'info', title: 'awareness · screen busy', detail: `Gemini is overloaded — retrying the screen sample in ${Math.round(delay / 60_000)} min.` });
    }
    this.screenRetryTimer = setTimeout(() => { this.screenRetryTimer = null; rerun(); }, delay);
  }

  private clearScreenRetry(): void {
    if (this.screenRetryTimer) { clearTimeout(this.screenRetryTimer); this.screenRetryTimer = null; }
    this.screenRetryAttempt = 0;
  }

  private routinesStateMessage(): Record<string, unknown> {
    try {
      return { type: 'routines_state', routines: this.routines.views() };
    } catch (err) {
      console.error('[YURI:daemon] routines_state failed:', err);
      return { type: 'routines_state', routines: [] };
    }
  }

  private specialistsStateMessage(): Record<string, unknown> {
    try {
      return specialistsStateMessage(
        this.specialists,
        (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
        this.specialistChangesSeenAt(),
      );
    } catch (err) {
      console.error('[YURI:daemon] specialists_state failed:', err);
      return { type: 'specialists_state', specialists: [], changedByYuri: [] };
    }
  }

  private markSpecialistChangesSeen(): number {
    const at = Date.now();
    getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('specialist_changes_seen_at', String(at));
    return at;
  }

  private specialistChangesSeenAt(): number {
    const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get('specialist_changes_seen_at') as { value?: string } | undefined;
    const at = Number(row?.value);
    return Number.isFinite(at) ? at : 0;
  }

  private markDecisionsSeen(): number {
    const at = Date.now();
    getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('decisions_seen_at', String(at));
    return at;
  }

  private dismissedSpecialistImports(): Set<string> {
    const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get('specialist_import_dismissed') as { value?: string } | undefined;
    try { const value = JSON.parse(row?.value ?? '[]'); return new Set(Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []); } catch { return new Set(); }
  }

  private dismissSpecialistImport(file: string): void {
    const paths = this.dismissedSpecialistImports(); paths.add(file);
    getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('specialist_import_dismissed', JSON.stringify([...paths]));
  }

  private decisionsSeenAt(): number {
    const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get('decisions_seen_at') as { value?: string } | undefined;
    const at = Number(row?.value);
    return Number.isFinite(at) ? at : 0;
  }

  private specialistPolicySnapshot(): Record<string, unknown> {
    return specialistPolicyMessage(this.specialistDecisions, this.decisionsSeenAt(), this.specialistDefaultsOff());
  }

  /** The shipped default rules the user switched off in Team → Rules (keys from `defaultRuleKey`). */
  private specialistDefaultsOff(): Set<string> {
    const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get('specialist_defaults_off') as { value?: string } | undefined;
    try { const value = JSON.parse(row?.value ?? '[]'); return new Set(Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []); } catch { return new Set(); }
  }

  private setSpecialistDefaultEnabled(key: string, enabled: boolean): void {
    const off = this.specialistDefaultsOff();
    if (enabled) off.delete(key); else off.add(key);
    getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('specialist_defaults_off', JSON.stringify([...off]));
  }

  private tasksStateMessage(): Record<string, unknown> {
    try {
      return { type: 'tasks_state', tasks: getTaskScheduler().list().map(taskView) };
    } catch {
      return { type: 'tasks_state', tasks: [] };
    }
  }

  private scheduleRoutinesState(): void {
    if (this.routinesStateTimer) return;
    this.routinesStateTimer = setTimeout(() => {
      this.routinesStateTimer = null;
      this.broadcast(this.routinesStateMessage());
    }, ROUTINES_STATE_DEBOUNCE_MS);
  }

  private scheduleSpecialistsState(): void {
    if (this.specialistsStateTimer) return;
    this.specialistsStateTimer = setTimeout(() => {
      this.specialistsStateTimer = null;
      this.broadcast(this.specialistsStateMessage());
    }, SPECIALISTS_STATE_DEBOUNCE_MS);
  }

  /** Replaces the roster already given to the live session when Yuri or the user changes it. */
  private scheduleSpecialistsPrompt(): void {
    if (this.specialistsPromptTimer) return;
    this.specialistsPromptTimer = setTimeout(() => {
      this.specialistsPromptTimer = null;
      const session = this.activeSession;
      if (!session) return;
      const block = rosterBlock(this.specialists.enabled());
      const update = block || 'There are no enabled specialists right now.';
      try {
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: `[System] The specialist roster changed. This replaces what you were told before:\n${update}` }] }],
          turnComplete: false,
        });
      } catch (e) {
        console.error('[YURI:daemon] Failed to tell the live session about specialists:', e);
      }
    }, SPECIALISTS_STATE_DEBOUNCE_MS);
    this.specialistsPromptTimer.unref?.();
  }

  /**
   * Routine results waiting for the user's next turn: marks them delivered, shows their cards and
   * returns the system note to put before the turn (null when none). A second call in the same
   * turn returns null. Gated modes and typed text only — continuous mode uses the hand-off.
   */
  private takeRoutineNote(): string | null {
    let pending: PendingGreeting | null;
    try {
      pending = this.routines.planGreetingNote('turn');
    } catch (err) {
      console.error('[YURI:daemon] Routine greeting note failed:', err);
      return null;
    }
    return pending && this.commitRoutineNote(pending) ? pending.note : null;
  }

  /** Continuous mode: hand the waiting results to the speech gate, which speaks them once she is
   *  quiet. They are marked delivered (and their cards shown) only when the gate really sends. */
  private deliverRoutineNoteProactively(): void {
    const gate = this.speechGate;
    if (!gate) return;
    let pending: PendingGreeting | null;
    try {
      pending = this.routines.planGreetingNote('proactive');
    } catch (err) {
      console.error('[YURI:daemon] Routine greeting note failed:', err);
      return;
    }
    if (!pending) return;
    const p = pending;
    gate.submit(p.note, { claim: () => this.commitRoutineNote(p) });
  }

  /** Marks a planned note's runs spoken, shows their cards and logs it. False when they already
   *  went out another way — then nothing is said. */
  private commitRoutineNote(p: PendingGreeting): boolean {
    try {
      if (!this.routines.commitGreeting(p)) return false;
    } catch (err) {
      console.error('[YURI:daemon] Routine greeting commit failed:', err);
      return false;
    }
    // Broadcast — see showCards above: only the dashboard shows them.
    this.broadcast({ type: 'routine_result', cards: p.cards });
    activityLog.record({
      kind: 'task', status: 'ok', title: 'routine · delivered',
      detail: p.cards.map((c) => c.name).join(', ').slice(0, 160),
    });
    return true;
  }

  /** Put the waiting routine note ahead of the user's turn without starting a reply. */
  private injectRoutineNote(session: any): void {
    const note = this.takeRoutineNote();
    if (!note) return;
    try {
      session.sendClientContent({ turns: [{ role: 'user', parts: [{ text: note }] }], turnComplete: false });
    } catch (err) {
      console.error('[YURI:daemon] Failed to inject routine results:', err);
    }
  }

  /** Deliver a finished background job's result: queue a spoken update + a desktop notification. */
  /** Remember what a background job did, for her next session. opencode jobs use
   *  the session's own digest (its compacted summary when it made one). */
  private async recordWork(job: Job, tail: string, changed: string[] | null): Promise<void> {
    let outcome = (tail || '').trim();
    let flagged = false;
    // The git view first (any agent); opencode's own digest refines it below.
    let files: string[] | undefined = changed?.length ? changed : undefined;
    if ((job.viaBrain || job.agent === 'opencode') && job.sessionId && job.cwd) {
      const d = await brain.digestSession(job.sessionId, job.cwd).catch(() => null);
      if (d) {
        if (d.outcome) outcome = d.outcome;
        if (d.files.length) files = d.files;
      }
    }
    if (job.error && job.status !== 'completed') outcome = `${job.error}${outcome ? ` — ${outcome}` : ''}`;
    if (job.specialistId) {
      const reviewed = reviewHandback(outcome); outcome = reviewed.text; flagged = reviewed.flagged;
      const hardLines = job.id ? getDb().prepare("SELECT run_id FROM specialist_decisions WHERE reason_type = 'hard_line' AND decision = 'user' AND (run_id = ? OR run_id = ?) ").all(job.id, job.sessionId ?? '') as Array<{ run_id: string }> : [];
      const pendingSessions = new Set(brain.listPermissions().map((request) => request.sessionId));
      const pending = hardLines.some((row) => pendingSessions.has(row.run_id) || row.run_id === job.sessionId && pendingSessions.has(job.sessionId!));
      brain.tasks.reviewJob(job.id, pending ? 'blocked' : 'done', flagged);
    }
    this.workLog.record({
      id: job.id, agent: job.agent, task: job.task, status: job.status, outcome: outcome || undefined, files,
      sessionId: job.sessionId, directory: job.cwd, startedAt: job.startTime, endedAt: job.endTime,
      ...(job.viaBrain ? { brain: job.agent, model: job.model || 'default' } : job.model ? { model: job.model } : {}),
      ...(job.specialistId ? { specialistId: job.specialistId } : {}),
      ...(job.specialistId ? { flagged } : {}),
    });
    const project = job.cwd ? this.projectStore.findByPath(job.cwd) : undefined;
    if (project) {
      try {
        this.projectMemory.appendLog(project.slug, {
          at: new Date(job.endTime ?? Date.now()), agent: job.agent, status: job.status,
          task: job.task, outcome: outcome || undefined, files,
        });
      } catch (err) { this.reportVaultError(err); }
    }
  }

  private handleJobComplete(job: Job, tail: string): void {
    void this.finishJob(job, tail).catch((e) => console.error('[YURI:daemon] Failed to report job:', e));
  }

  private async finishJob(job: Job, tail: string): Promise<void> {
    const changed = await jobManager.changedFiles(job).catch(() => null);
    void this.recordWork(job, tail, changed).catch((e) => console.error('[YURI:daemon] Failed to record work:', e));
    const verb = job.status === 'completed' ? 'finished' : job.status;
    const rawSummary = (tail || '').trim().slice(-500) || '(no output captured)';
    const summary = (job.specialistId ? reviewHandback(rawSummary).text : rawSummary);
    // The whole log tail, not the 800-char excerpt Yuri is told about: when a job
    // fails, the reason is almost always in its last lines (stderr, a stack trace).
    let output = tail;
    try { output = fs.readFileSync(job.logFile, 'utf8'); } catch { /* keep the excerpt */ }
    const failed = job.status !== 'completed';
    const why = job.error
      ?? (job.signal ? `killed by ${job.signal}` : job.exitCode != null && job.exitCode !== 0 ? `exited with code ${job.exitCode}` : undefined);
    activityLog.record({
      kind: 'job', title: `job · ${job.agent} ${verb}`, status: failed ? 'failed' : 'ok',
      refId: job.id,
      // Lead with WHY when it failed; the task is still in the debug facts.
      detail: failed && why ? `${why} — ${String(job.task).slice(0, 100)}` : String(job.task).slice(0, 120),
      debug: {
        error: failed ? why : undefined,
        output,
        logFile: job.logFile,
        facts: {
          job: job.id,
          agent: job.agent,
          status: job.status,
          'exit code': job.exitCode ?? '',
          signal: job.signal ?? '',
          duration: job.endTime ? `${((job.endTime - job.startTime) / 1000).toFixed(1)}s` : '',
          cwd: job.cwd ?? '',
          task: String(job.task),
        },
      },
    });
    // Queue-or-speak: delivered immediately if streaming, else when the user re-streams.
    import('./tasks/task-scheduler').then((m) => {
      try {
        const specialistName = job.specialistName
          ?? (job.specialistId ? this.specialists.get(job.specialistId)?.name : undefined);
        // A member of a group Yuri dispatched together waits for the rest: she is told once, with every part.
        const text = jobGroups.finish(job.id, jobAnnouncement(job, verb, summary, changed, specialistName));
        if (text) m.getTaskScheduler().announce(text);
      } catch (e) { console.error('[YURI:daemon] job announce failed:', e); }
    }).catch(() => {});
    // Desktop notification to the focused window only (avoids a duplicate from each window).
    this.sendToPrimary({ type: 'notify', title: `Yuri — ${job.agent} job ${verb}`, body: String(job.task).slice(0, 140) });
  }

  /** How recently a project must have been worked in to be "the" project at session start. */
  private static readonly ACTIVE_PROJECT_WINDOW_MS = 3 * 86_400_000;

  private graphChangedTimer: NodeJS.Timeout | null = null;

  /** Tell every window the memory graph changed — debounced, since one extract writes many notes. */
  private memoryGraphChanged(): void {
    if (this.graphChangedTimer) clearTimeout(this.graphChangedTimer);
    this.graphChangedTimer = setTimeout(() => {
      this.graphChangedTimer = null;
      this.broadcast({ type: 'memory_graph_changed' });
      this.broadcast(this.memoryStatsMessage());
    }, 2_000);
  }

  private memoryStatsMessage() {
    return { type: 'memory_stats', memories: persistentMemory.getMemories().length, notes: this.vaultIndex.list({ owner: 'yuri' }).length };
  }

  private buildGraphPayload(includeWholeVault: boolean) {
    try { this.vault.rescan(); } catch (err) { this.reportVaultError(err); }
    const today = localDayKey(Date.now());
    const summarized = this.threadStore.listDaySummaries().filter((d) => d.summary.trim());
    const recentDays = this.recentGraphDays(today, new Set(summarized.map((d) => d.day)));
    const recentMessages = this.recentGraphMessages(recentDays);
    let harnessSkills: Array<{ id: string; name: string; project?: string; updatedAt?: number }> = [];
    let harnessTips: Array<{ id: string; title: string; updatedAt?: number }> = [];
    try {
      const bundle = loadActiveHarness(getHarnessDir());
      harnessSkills = bundle.skills.map((s) => ({
        id: s.name,
        name: `skill:${s.name}`,
        updatedAt: Date.now(),
      }));
      const tipLines = bundle.tipsMd.split('\n').filter((l) => l.trim().startsWith('- ['));
      harnessTips = tipLines.map((line, idx) => {
        const match = line.match(/^-\s*\[([^\]]+)\]\s*(.*)$/);
        const id = match ? match[1] : `tip-${idx + 1}`;
        const title = match ? match[2].split('(')[0].trim() : line.replace(/^-\s*/, '');
        return {
          id,
          title: title.slice(0, 48),
          updatedAt: Date.now(),
        };
      });
    } catch {
      // Harness uninitialized or directory unreadable; skip gracefully
    }
    return buildMemoryGraph({
      projects: this.projectStore.list(200),
      notes: this.vaultIndex.list(),
      links: this.vaultIndex.links(),
      memories: persistentMemory.getMemories(),
      persons: this.personStore.list(200),
      days: summarized.map((d) => ({ day: d.day, summary: d.summary })),
      recent: recentMessages.length ? { updatedAt: recentMessages[recentMessages.length - 1].ts } : null,
      recentDays,
      dayProjects: this.vaultIndex.dayProjects(),
      dayPersons: this.threadStore.dayPersons(),
      memoryVectors: persistentMemory.embeddings(),
      noteVectors: this.vaultIndex.embeddings({ owner: 'yuri' }),
      includeWholeVault,
      now: Date.now(),
      skills: harnessSkills,
      tips: harnessTips,
    });
  }

  /** Same split as the prompt, minus days that already have their own summary node (shown once, not twice). */
  private recentGraphDays(today: string, summarizedDays: Set<string>): string[] {
    return classifyDays(this.threadStore.dayStats(), today).recentDays.filter((d) => !summarizedDays.has(d));
  }

  private recentGraphMessages(recentDays: string[]): StoredMessage[] {
    return recentDays.flatMap((d) => this.threadStore.dayMessages(d)).filter((m) => !m.archived);
  }

  private memoryNodeMessage(id: string): { type: 'memory_node'; id: string; title: string; markdown: string; meta: Record<string, any> } {
    const p = parseNodeId(id);
    const roots = this.vault.roots();
    const base = { type: 'memory_node' as const, id };
    if (!p) return { ...base, title: 'Unknown', markdown: '', meta: { type: 'unknown', editable: false, links: {} } };
    if (p.kind === 'note' || p.kind === 'vault') {
      const md = this.vault.readIndexed(p.ref) ?? '';
      const parsed = parseNote(md, p.ref.split('/').pop()!.replace(/\.md$/, ''));
      const rec = this.vaultIndex.get(p.ref);
      const links: Record<string, string> = {};
      const resolve = parsed.links.length ? makeLinkResolver(this.vaultIndex.list().map((n) => n.path)) : undefined;
      for (const t of parsed.links) {
        const to = resolve!(t, p.ref);
        const target = to ? this.vaultIndex.get(to) : undefined;
        if (target) links[t] = noteNodeId(target);
      }
      return {
        ...base, title: parsed.title, markdown: parsed.body,
        meta: {
          type: p.kind === 'note' ? 'note' : 'user-note', project: rec?.projectSlug ?? undefined, path: path.join(roots.readRoot, p.ref),
          updated: rec?.updatedAt, sources: parsed.frontmatter.sources, obsidianUri: obsidianUri(roots, p.ref),
          editable: p.kind === 'note' && toWriteRel(roots, p.ref) !== undefined, links,
        },
      };
    }
    if (p.kind === 'project') {
      const rec = this.projectStore.get(p.ref);
      if (rec && this.projectMemory.hub(rec)) {
        const inner = this.memoryNodeMessage(`note:${roots.yuriPrefix}${hubRel(rec.slug)}`);
        return { ...inner, id, meta: { ...inner.meta, type: 'project', editable: false } };
      }
      return { ...base, title: rec?.name ?? p.ref, markdown: rec ? `Root: ${rec.rootPath}` : '', meta: { type: 'project', editable: false, links: {} } };
    }
    if (p.kind === 'day') {
      if (p.ref === 'recent') {
        const today = localDayKey(Date.now());
        const summarized = new Set(this.threadStore.listDaySummaries().filter((d) => d.summary.trim()).map((d) => d.day));
        const messages = this.recentGraphMessages(this.recentGraphDays(today, summarized)).slice(-20);
        return { ...base, title: 'Recent', markdown: dayMarkdown('Recent', null, messages), meta: { type: 'conversation', updated: messages.at(-1)?.ts, editable: false, links: {} } };
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.ref)) return { ...base, title: 'Unknown', markdown: '', meta: { type: 'unknown', editable: false, links: {} } };
      const summary = this.threadStore.getDaySummary(p.ref);
      return { ...base, title: dayLabel(p.ref), markdown: dayMarkdown(dayLabel(p.ref), summary?.summary ?? null, []), meta: { type: 'conversation', updated: localDayBounds(p.ref).startMs, editable: false, links: {} } };
    }
    if (p.kind === 'person') {
      // Only a real person id reaches the file path — `person:../../x` must not read anything.
      const person = this.personStore.get(p.ref);
      return { ...base, title: person?.displayName || 'Someone', markdown: (person ? this.readPersonFile(person.id) : undefined) ?? person?.summary ?? '', meta: { type: 'person', updated: person?.lastSeen, editable: false, links: {} } };
    }
    if (p.kind === 'mem') {
      const m = persistentMemory.getMemories().find((x) => x.id === p.ref);
      return { ...base, title: m ? m.content.slice(0, 60) : 'Memory', markdown: m ? memoryMarkdown(m) : '', meta: { type: m?.type ?? 'fact', updated: m ? Date.parse(m.timestamp) : undefined, editable: !!m, links: {} } };
    }
    if (p.kind === 'skill') {
      try {
        const bundle = loadActiveHarness(getHarnessDir());
        const skill = bundle.skills.find((s) => s.name === p.ref);
        if (skill) {
          return {
            ...base,
            title: `skill:${skill.name}`,
            markdown: skill.raw,
            meta: {
              type: 'skill',
              editable: false,
              links: { Yuri: 'yuri' },
              harness: { version: bundle.version },
            },
          };
        }
      } catch {}
      return { ...base, title: `skill:${p.ref}`, markdown: '_Skill not found._', meta: { type: 'skill', editable: false, links: {} } };
    }
    if (p.kind === 'tip') {
      try {
        const bundle = loadActiveHarness(getHarnessDir());
        const tipLines = bundle.tipsMd.split('\n').filter((l) => l.trim().startsWith('- ['));
        const line = tipLines.find((l) => l.includes(`[${p.ref}]`));
        if (line) {
          return {
            ...base,
            title: `tip:${p.ref}`,
            markdown: `### Harness Learned Tip\n\n${line}\n\n*Active in Harness ${bundle.version}*`,
            meta: {
              type: 'tip',
              editable: false,
              links: { Yuri: 'yuri' },
              harness: { version: bundle.version },
            },
          };
        }
      } catch {}
      return { ...base, title: `tip:${p.ref}`, markdown: '_Tip not found._', meta: { type: 'tip', editable: false, links: {} } };
    }
    return { ...base, title: 'Yuri', markdown: this.readYuriFile('identity.md') ?? 'This is me.', meta: { type: 'yuri', editable: false, links: {} } };
  }

  private forgetMemoryNode(ws: WebSocket, id: string): void {
    const p = parseNodeId(id);
    let ok = false;
    if (p?.kind === 'mem') ok = persistentMemory.deleteMemory(p.ref);
    else if (p?.kind === 'note') {
      const rel = toWriteRel(this.vault.roots(), p.ref);
      ok = rel !== undefined && this.vault.remove(rel);
    }
    if (!ok) { this.send(ws, { type: 'error', message: "That memory can't be forgotten from here." }); return; }
    activityLog.record({ kind: 'system', status: 'ok', title: 'memory · forgotten', detail: id });
    this.memoryGraphChanged();
  }

  private vaultSettingsMessage() {
    const roots = this.vault.roots();
    return {
      type: 'vault_settings',
      current: this.config.memoryVault ?? { kind: 'app' },
      roots: { readRoot: roots.readRoot, writeRoot: roots.writeRoot, mode: roots.mode },
      writeAvailable: this.vault.writeAvailable(),
      detectedVaults: detectObsidianVaults(obsidianConfigPath(process.platform, os.homedir(), process.env)),
    };
  }

  /** Settings → Memory vault: switch roots, optionally carrying her notes across. */
  private handleUpdateVaultSettings(ws: WebSocket, next: MemoryVault | undefined, moveExisting: boolean): void {
    if (!next || (next.kind !== 'app' && next.kind !== 'obsidian')) return;
    if (next.kind === 'obsidian') {
      let isDir = false;
      try { isDir = fs.statSync(next.vaultPath).isDirectory(); } catch { /* missing */ }
      if (!isDir) { this.send(ws, { type: 'error', message: `No folder at ${next.vaultPath}` }); return; }
    }
    const before = this.vault.roots();
    const after = resolveVaultRoots(next);
    try {
      if (moveExisting && before.writeRoot !== after.writeRoot) {
        const r = moveYuriNotes(before.writeRoot, after.writeRoot);
        activityLog.record({ kind: 'system', status: 'ok', title: 'memory vault · moved', detail: `${r.moved} note(s) moved to ${after.writeRoot}${r.skipped ? `, ${r.skipped} kept in ${before.writeRoot} (destination already had them)` : ''}` });
      }
    } catch (err) {
      this.send(ws, { type: 'error', message: `Could not move notes: ${(err as Error).message}` });
      return;
    }
    this.config.memoryVault = next;
    this.saveConfig();
    this.reportedVaultErrors.clear();
    this.vaultIndex.clear();
    try { this.vault.rescan(); } catch (err) { this.reportVaultError(err); }
    this.broadcast(this.vaultSettingsMessage());
    this.memoryGraphChanged();
  }

  /** A vault failure, shown once per distinct message per session (CLAUDE.md §7). */
  private reportVaultError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[YURI:vault]', message);
    if (this.reportedVaultErrors.has(message)) return;
    this.reportedVaultErrors.add(message);
    const missing = err instanceof VaultWriteError && /not found/.test(message);
    activityLog.record({
      kind: 'error', status: 'failed', title: 'memory vault',
      detail: missing ? `${message} — reconnect it in Settings → Memory vault.` : message,
    });
  }

  /**
   * Work just happened in `dir` (a job, a diff, a test run): make its project the
   * active one and refresh the facts in its file. When that changes which project
   * is active mid-session, tell her — her system prompt is fixed at connect.
   */
  private noteProject(dir: string): void {
    const root = findProjectRoot(dir);
    if (!root) return;
    const record = this.projectStore.touch(root);
    try { this.projectMemory.refreshHub(record); } catch (err) { this.reportVaultError(err); }
    // Studies run on her own pinned opencode, so they wait for her brain (not the user's PATH):
    // a download, version mismatch or failed start is not a daily failure toast, and an
    // unattempted study runs on a later touch once the brain is up.
    if (brainCanRun(brain.statusFor('bootstrap'))) {
      // 'plan' is opencode's read-only agent: studying a repo nobody asked her to touch must not edit it.
      void this.projectMemory.maybeBootstrap(record, (prompt, cwd) => {
        this.bootstrapsRunning++;
        // Not a job-manager job, so its spend is booked here (runBooked) or the study never counts.
        return runBooked(
          (onSession, onRoute) => brain.runJob(prompt, cwd, { timeoutMs: 10 * 60_000, agent: 'plan', profile: 'readonly', kind: 'bootstrap', onSession, onRoute }),
          { label: `Study ${record.name}`, takeUsage: (ids) => brain.takeUsage(ids), record: (r) => this.spendLedger.record(r) },
        ).finally(() => { this.bootstrapsRunning--; });
      })
        .then((r) => {
          if (r === 'done') activityLog.record({ kind: 'system', status: 'ok', title: 'project · studied', detail: `Wrote first notes for ${record.name}` });
          if (r === 'failed') activityLog.record({ kind: 'error', status: 'failed', title: 'project · study failed', detail: `${record.name}: the answer had no architecture section — will retry tomorrow` });
        }).catch((err) => {
          activityLog.record({ kind: 'error', status: 'failed', title: 'project · study failed', detail: `${record.name}: ${(err as Error).message} — will retry tomorrow` });
        });
    }
    this.vaultIndex.linkDayProject(localDayKey(Date.now()), record.slug);
    if (record.slug === this.activeProjectSlug) return;
    this.activeProjectSlug = record.slug;
    activityLog.record({ kind: 'system', title: 'project · active', status: 'ok', detail: `${record.name} — ${record.rootPath}` });
    try {
      this.activeSession?.sendClientContent({
        turns: [{ role: 'user', parts: [{ text: `[system] ${this.projectMemory.projectBlock(record)}` }] }],
        turnComplete: false,
      });
    } catch (err) {
      console.error('[YURI:daemon] Failed to inject project context:', err);
    }
  }

  /** update_project_notes: edit a hub section or a knowledge/topic note. */
  private editProjectNotes(dir: string | undefined, note: string, text: string, action: 'add' | 'remove'): string {
    let record: ProjectRecord | undefined;
    if (dir) {
      const root = findProjectRoot(dir);
      if (!root) return `Error: ${dir} is not a project folder.`;
      this.noteProject(root);
      record = this.projectStore.findByPath(root);
    } else {
      record = this.activeProjectSlug ? this.projectStore.get(this.activeProjectSlug) : undefined;
    }
    if (!record) return 'Error: no active project — say which project folder this is for.';
    try { return this.projectMemory.editNote(record, note, text, action); }
    catch (err) { this.reportVaultError(err); return `Error: ${(err as Error).message}`; }
  }

  /** The engagement config (with defaults applied) as sent to the UI. */
  private publicEngagementConfig(): EngagementConfig {
    const c = this.engagementCfg;
    return {
      gateEnabled: c.gateEnabled,
      gateMode: c.gateMode,
      windowMs: c.windowMs,
      bargeIn: c.bargeIn,
      capturePassive: c.capturePassive,
      speakerId: {
        enabled: c.speakerEnabled,
        matchThreshold: c.matchThreshold,
        saveClips: this.config.engagement?.speakerId?.saveClips === true,
      },
    };
  }

  /** Applies a UI-driven engagement config change, persists it, and re-arms speaker ID. */
  private handleUpdateEngagement(_ws: WebSocket, incoming: Partial<EngagementConfig> | undefined): void {
    if (!incoming) return;
    this.applyEngagement(incoming);
  }

  /**
   * Merge, persist and broadcast an engagement change, from Settings or her voice.
   * `deferReconnect`: the change came from her own tool call, which is still
   * waiting for its answer — reconnecting now would cut her off mid-confirmation
   * and drop the tool response, so the reconnect waits for her turn to end.
   */
  private applyEngagement(incoming: Partial<EngagementConfig>, opts: { deferReconnect?: boolean } = {}): EngagementConfig {
    const current = this.publicEngagementConfig();
    const merged: EngagementConfig = {
      gateEnabled: incoming.gateEnabled ?? current.gateEnabled,
      gateMode: incoming.gateMode ?? current.gateMode,
      windowMs: incoming.windowMs ?? current.windowMs,
      bargeIn: incoming.bargeIn ?? current.bargeIn,
      capturePassive: incoming.capturePassive ?? current.capturePassive,
      speakerId: {
        enabled: incoming.speakerId?.enabled ?? current.speakerId.enabled,
        matchThreshold: clampSpeakerThreshold(incoming.speakerId?.matchThreshold ?? current.speakerId.matchThreshold),
        saveClips: incoming.speakerId?.saveClips ?? current.speakerId.saveClips,
      },
    };

    const was = this.engagementCfg;
    this.config.engagement = merged;
    if (merged.speakerId.enabled !== was.speakerEnabled) {
      this.speakerId = createSpeakerIdentifier({ enabled: merged.speakerId.enabled, cacheDir: MODEL_CACHE_DIR });
      this.speakerWarned = false;
    }

    try {
      this.saveConfig();
    } catch (err) {
      console.error('[YURI:daemon] Failed to persist engagement config:', err);
    }
    this.broadcast({ type: 'engagement_config', config: this.publicEngagementConfig() });

    // Activity detection is part of the session's connect config, so moving into or
    // out of continuous mode only takes effect on a new session — whose prompt then
    // carries the new VOICE MODE line.
    if (this.activeSession && isContinuousGate(merged) !== this.liveContinuous) {
      if (opts.deferReconnect) this.scheduleModeReconnect();
      else void this.reconnectLiveSession('conversation mode changed');
    } else if (this.activeSession && !opts.deferReconnect &&
      (merged.gateMode !== current.gateMode || merged.gateEnabled !== current.gateEnabled || merged.bargeIn !== current.bargeIn)) {
      // No reconnect, so her prompt still names the old mode — correct it. (A change
      // she made herself is already in her tool result.)
      try {
        this.activeSession.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: `[system] The user changed the voice mode in Settings. ${buildVoiceModeBlock(merged)}` }] }],
          turnComplete: false,
        });
      } catch (err) {
        console.error('[YURI:daemon] Failed to inject voice mode:', err);
      }
    }
    return merged;
  }

  /**
   * Apply a Settings-page change. Valid fields are saved even when another is
   * rejected; the page is told the result either way, so a rejected field snaps
   * back to the saved value instead of looking saved.
   */
  private handleUpdateSettings(incoming: unknown): void {
    if (!incoming || typeof incoming !== 'object') return;
    const res = applySettings(this.config, incoming as SettingsUpdate);
    const changed = res.reconnectVoice || res.thinker || res.brain || res.awareness || res.restart.length > 0;
    if (changed) this.saveConfig();
    this.broadcast({ type: 'settings_config', settings: settingsDto(this.config), errors: res.errors, restart: res.restart });
    if (res.errors.length) {
      activityLog.record({ kind: 'error', status: 'failed', title: 'settings · not saved', detail: res.errors.join(' ') });
    }
    if (res.thinker || res.brain) {
      this.applyModelSwitch();
      // The windows' brain list follows the new choice now, and again once a newly chosen CLI brain's version check lands.
      this.announceThinkerStatus();
      void brain.warm().then(() => this.announceThinkerStatus());
    }
    if (res.restart.length) {
      activityLog.record({ kind: 'system', status: 'info', title: 'settings · restart needed', detail: `Restart Yuri to apply the new ${res.restart.join(' and ')}.` });
    }
    // The awareness switches apply at once: the watcher restarts with them (asking a browser for its
    // address only once URLs are on), and suggestions stop or start with the master switch.
    if (res.awareness) this.restartAwareness();
    // Language, voice and personality are fixed when the voice session connects.
    if (res.reconnectVoice && this.activeSession) void this.reconnectLiveSession('voice settings changed');
    if (changed) activityLog.record({ kind: 'system', status: 'ok', title: 'settings · saved', detail: [res.reconnectVoice && 'voice', res.thinker && 'thinker', res.brain && 'brain', ...res.restart].filter(Boolean).join(', ') });
  }

  /** A mode switch she made by voice: reconnect once her confirming turn ends. */
  private modeReconnectPending = false;
  private modeReconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private scheduleModeReconnect(): void {
    this.modeReconnectPending = true;
    if (this.modeReconnectTimer) clearTimeout(this.modeReconnectTimer);
    // If her turn never completes (she stays silent), do not leave the old mode on.
    this.modeReconnectTimer = setTimeout(() => this.runModeReconnect(), 15_000);
  }

  private runModeReconnect(): void {
    if (!this.modeReconnectPending) return;
    this.modeReconnectPending = false;
    if (this.modeReconnectTimer) { clearTimeout(this.modeReconnectTimer); this.modeReconnectTimer = null; }
    void this.reconnectLiveSession('conversation mode changed');
  }

  /** set_conversation_mode: the voice side of the activation-mode setting. */
  private switchConversationMode(mode: string, bargeIn: string | undefined): string {
    const parsed = parseModeChange(mode, bargeIn);
    if (!parsed.ok) return parsed.error;
    const before = this.liveContinuous;
    const next = this.applyEngagement(parsed.change, { deferReconnect: true });
    activityLog.record({ kind: 'system', title: 'voice · mode', status: 'ok', detail: buildVoiceModeBlock(next).split('\n')[1] });
    const reconnect = isContinuousGate(next) !== before;
    return `Done — mode is now ${next.gateEnabled === false ? 'open mic' : MODE_NAMES[next.gateMode]}.` +
      (reconnect
        ? ' Your voice will reconnect for a moment right after you speak: tell the user in ONE short sentence, e.g. "Switching now — give me a second."'
        : ' Confirm it to the user in one short sentence.');
  }

  /** All Gemini account keys for the rotation pool. */
  private geminiKeys(): string[] {
    return [...new Set((this.config.ai.gemini.keys ?? []).filter(Boolean))];
  }

  /** Per-role Gemini model pools (config override or defaults). */
  private modelGroups(): GeminiModelGroups {
    return this.config.ai.gemini.models ?? DEFAULT_GEMINI_MODEL_GROUPS;
  }

  /** The Live models for her chosen voice (never empty): some voices exist only on newer models. */
  private voiceModels(): string[] {
    const configured = this.modelGroups().voice;
    return liveModelsForVoice(this.config.voice?.voiceName || 'Kore', configured?.length ? configured : DEFAULT_GEMINI_MODEL_GROUPS.voice);
  }

  /** Cached Gemini client for a given key index in the pool. */
  private clientForKey(index: number): GoogleGenAI {
    let client = this.geminiClients.get(index);
    if (!client) {
      client = new GoogleGenAI({ apiKey: this.keyPool.keyAt(index), httpOptions: { headers: { 'User-Agent': 'yuri-daemon' } } });
      this.geminiClients.set(index, client);
    }
    return client;
  }

  /** Parse a 429's suggested retry delay (ms), clamped by the pool to 30s–5min. */
  private retryDelayMs(message: string): number {
    const suggested = Number(/retryDelay"?:\s*"?(\d+)/i.exec(message)?.[1]);
    return Number.isFinite(suggested) && suggested > 0 ? suggested * 1000 : 60_000;
  }

  /** Surface a per-key/model quota exhaustion to the UI (deduped by the activity log). */
  private noteKeyQuota(keyIndex: number, model: string, message: string): void {
    this.keyPool.note429(keyIndex, model, this.retryDelayMs(message));
    const daily = /PerDay|per day|free_tier/i.test(message);
    console.warn(`[YURI:daemon] Gemini quota hit on key#${keyIndex}/${model} — rotating.`);
    activityLog.record({
      kind: 'error', status: 'failed', title: 'Gemini quota reached',
      detail: daily
        ? `Daily free-tier limit hit on ${model} (account ${keyIndex + 1}/${this.keyPool.keyCount}). Rotating to the next key/model.`
        : `Rate limit on ${model} (account ${keyIndex + 1}) — rotating.`,
      // Google's own 429 text names the exact limit (per-minute vs per-day, which
      // metric) and the retry delay — the summary above only paraphrases it.
      debug: {
        error: message,
        facts: { model, account: `${keyIndex + 1}/${this.keyPool.keyCount}`, limit: daily ? 'daily' : 'rate', 'retry after': `${Math.round(this.retryDelayMs(message) / 1000)}s` },
      },
    });
  }

  /** Engagement config with defaults applied (config may predate this feature). */
  private get engagementCfg() {
    const e = this.config.engagement;
    return {
      gateEnabled: e?.gateEnabled !== false,
      gateMode: e?.gateMode ?? 'wakeword',
      windowMs: e?.windowMs ?? 20000,
      // How soon after an exchange an utterance still counts as an immediate
      // follow-up (skips the classifier). Short on purpose — see the fast path.
      continuityMs: (e as { continuityMs?: number } | undefined)?.continuityMs ?? 8000,
      bargeIn: e?.bargeIn ?? 'auto',
      capturePassive: e?.capturePassive ?? true,
      speakerEnabled: e?.speakerId?.enabled !== false,
      // `resnet34Threshold` was this field's name on the branch that added ResNet34.
      matchThreshold: clampSpeakerThreshold(
        e?.speakerId?.matchThreshold ?? (e?.speakerId as { resnet34Threshold?: number } | undefined)?.resnet34Threshold,
      ),
    };
  }

  private speakerThreshold(): number {
    return this.engagementCfg.matchThreshold;
  }

  start(port: number | undefined, auth: SocketAuth): void {
    const p = port ?? this.config.server.port;
    const host = this.config.server.host;
    this.socketAuth = auth;

    // First thing: startup failures below (vault, history merge) are recorded as activity,
    // and must land in the store. attachStore also keeps anything recorded before it.
    try {
      this.activityStore = new ActivityStore();
      activityLog.attachStore(activityStoreAdapter(this.activityStore));
    } catch (err) { console.error('[YURI:daemon] Activity history unavailable:', err); }

    // Harness run ledger (H2): sweep interrupted runs from a prior crash or restart, and prune older than 90 days.
    try {
      const interrupted = this.harnessStore.sweepInterrupted();
      if (interrupted.length > 0) {
        console.log(`[YURI:harness] Swept ${interrupted.length} interrupted run(s) from previous daemon session`);
      }
      this.harnessStore.prune(90);
    } catch (err) {
      console.error('[YURI:harness] Failed to sweep/prune harness runs:', err);
    }

    // Vault: move pre-vault project files in, then index what is on disk — BEFORE any
    // client can connect. A noteProject arriving first would create a fresh hub, and
    // migrateLegacy skips any project that already has one, stranding its legacy file.
    try {
      const moved = this.projectMemory.migrateLegacy(path.join(os.homedir(), '.yuri', 'projects'));
      if (moved) console.log(`[YURI:daemon] Moved ${moved} project file(s) into the memory vault`);
      const { changed, removed } = this.vault.rescan();
      console.log(`[YURI:daemon] Memory vault indexed (${changed} changed, ${removed} removed)`);
      if (!this.vault.writeAvailable()) this.reportVaultError(new VaultWriteError(`Memory vault not found at ${this.vault.roots().readRoot}`));
    } catch (err) { this.reportVaultError(err); }

    // One-time fold of the old per-session conversations into the single thread — before any client connects.
    try {
      const m = migrateToMainThread(getDb());
      if (m.ran && m.days > 0) {
        activityLog.record({ kind: 'system', status: 'ok', title: 'memory · history merged', detail: `${m.stitched} past day(s) became summaries; ${m.queued} wait for compaction` });
      }
    } catch (err) {
      activityLog.record({ kind: 'error', status: 'failed', title: 'memory · history merge failed', detail: (err as Error).message });
    }
    try {
      this.conversationStore.ensureMain();
    } catch (err) {
      activityLog.record({ kind: 'error', status: 'failed', title: 'memory · main thread unavailable', detail: (err as Error).message });
    }

    // Only the Electron renderer, with this launch's token (socket-auth.ts): any web page can reach loopback.
    this.wss = new WebSocketServer({
      host,
      port: p,
      verifyClient: (info, done) => {
        const v = verifyUpgrade({ origin: info.origin, url: info.req.url }, auth);
        if (v.ok) return done(true);
        console.warn(`[YURI:daemon] Refused a socket from ${JSON.stringify(info.origin ?? '(no origin)')}: ${v.reason}`);
        done(false, v.code, v.reason);
      },
    });

    this.wss.on('listening', () => {
      console.log(`[YURI:daemon] WebSocket server listening on ${host}:${p}`);
      // How a window finds the token when main did not fork this daemon (dev: turbo starts it).
      try { writeTokenFile(auth.token); } catch (err) { console.error('[YURI:daemon] Could not write the socket token:', err); }
      // Test mode: no Gemini-backed background work (embeddings, extraction, compaction) — e2e-mode.ts.
      if (isE2E()) return;
      // After startup settles: embed the user's notes in the background.
      setTimeout(() => {
        try { this.scheduleEmbedBackfill(); } catch (err) { this.reportVaultError(err); }
      }, 2_000);
      // ...and extract what the last run never got to (a crash or quit mid-session).
      setTimeout(() => {
        void this.enqueueMemory(() => this.extractSessionMemory());
        // Queued behind the extraction: what the last run left unextracted is read before its day is archived.
        this.compactor.run('startup');
      }, 15_000);
      this.compactor.startMidnightTimer();
    });

    persistentMemory.onChange = () => this.memoryGraphChanged();

    // Tables nothing else prunes (spend 180 d, work log 365 d, routine runs 90 d keeping the
    // newest 50 per routine, day-keyed counters 60 d): at start, then with the hourly prune.
    const pruneOld = () => {
      try {
        const r = pruneRetention(getDb());
        if (r.spend + r.workLog + r.routineRuns + r.kv + r.vaultBudget > 0) console.log('[YURI:daemon] retention prune:', r);
      } catch (err) { console.error('[YURI:daemon] retention prune failed:', err); }
    };
    pruneOld();
    this.activityPruneTimer = setInterval(() => {
      activityLog.prune();
      pruneOld();
      this.specialistDecisions.prune(90 * 24 * 60 * 60 * 1000);
      this.pruneAwareness();
      try { this.playbookVersions.pruneOlderThan(Date.now() - 30 * 86_400_000); } catch (err) { console.error('[YURI:daemon] playbook versions prune failed:', err); }
    }, 60 * 60 * 1000);

    activityLog.onChange = (event) => {
      this.broadcast({ type: 'activity', event });
    };

    this.usageMeter.onChange = (entry) => {
      this.broadcast({ type: 'usage_update', entry });
    };

    this.wss.on('connection', (ws, req) => {
      // Lightweight wake-word path: no Gemini Live session, just one-shot phrase checks.
      if ((req?.url || '').includes('mode=wake')) {
        this.handleWakeConnection(ws, req);
        return;
      }

      console.log('[YURI:daemon] Client connected');
      this.clients.add(ws);
      if (!this.primaryClient) this.primaryClient = ws; // first window owns audio until one claims it

      // Snapshot full state to the JOINING window only (others already have it).
      for (const m of [
        this.memoryStatsMessage(),
        { type: 'activity_snapshot', events: activityLog.list() },
        { type: 'jobs_snapshot', jobs: jobManager.list() },
        { type: 'permission_snapshot', requests: [...brain.listPermissions().map((r) => this.withJob(this.opencodeCardGrants.view(r))), ...this.approvals.list(), ...this.agentWatch.current().requests, ...this.connectorApprovals.list().map((r) => this.connectorCard(r))] },
        this.connectorsStateMessage(),
        this.routinesStateMessage(),
        this.specialistsStateMessage(),
        this.specialistPolicySnapshot(),
        this.calendarGlanceMessage(),
        this.tasksStateMessage(),
        { type: 'brain_tasks', tasks: brain.tasks.list() },
        ...(this.suggestions?.pending() ?? []).map((suggestion) => ({ type: 'suggestion', suggestion })),
        this.lessonsStateMessage(),
        this.playbookChangesMessage(),
        { type: 'mcp_servers_update', servers: this.mcpManager.getStatus() },
        { type: 'project_dirs', dirs: this.config.projectDirs || [] },
        { type: 'engagement_config', config: this.publicEngagementConfig() },
        { type: 'settings_config', settings: settingsDto(this.config) },
        this.vaultSettingsMessage(),
        { type: 'usage_snapshot', snapshot: this.buildUsageSnapshot() },
        { type: 'spend_state', state: this.spendLedger.state() },
        { type: 'models_config', config: this.currentModelsConfig() },
        this.agentsConfigMessage(),
        agyHookStatusMessage(os.homedir()),
        this.thinkerStatusMsg(),
        this.harnessStateMessage(),
        { type: 'setup_status', status: this.setupStatus() },
        // Deliberately no `session` state here: a window that pressed Connect
        // while its link was opening sends start_session from onopen, and a
        // snapshot `active: false` landing after that would switch it off again.
      ]) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
      }
      this.sendAgentWatchJoin(ws);
      this.broadcastRoles();

      // Connecting deliberately does NOT start the Live session. Every window holds
      // this link from launch so its pages can load with voice off; the session
      // starts only on `start_session` (the user pressing Connect).

      ws.on('message', (data) => {
        try {
          this.handleMessage(ws, JSON.parse(data.toString()));
        } catch (err) {
          console.error('[YURI:daemon] Failed to parse message:', err);
        }
      });

      const cleanup = () => {
        this.clients.delete(ws);
        this.voiceClients.delete(ws);
        if (this.pendingClaimant === ws) this.pendingClaimant = null;
        if (this.primaryClient === ws) {
          this.primaryClient = this.clients.values().next().value ?? null;
          // The survivor is now the executor and has to hear about it, or a
          // tool call after the tray closes is executed by nobody.
          this.broadcastRoles();
        }
        this.rebindPrimaryToVoice();
        // Tear down the shared session only when the LAST voice window goes — a
        // data-only window closing must not end a session another one is using.
        this.endSessionIfUnowned();
      };
      ws.on('close', () => { console.log('[YURI:daemon] Client disconnected'); cleanup(); });
      ws.on('error', (err) => { console.error('[YURI:daemon] WebSocket error:', err); cleanup(); });
    });
  }

  /** Token counts from a @google/genai generateContent response (0 if absent). */
  private tokensOf(response: any): { tokensIn: number; tokensOut: number } {
    const m = response?.usageMetadata;
    return {
      tokensIn: Number(m?.promptTokenCount ?? 0),
      tokensOut: Number(m?.candidatesTokenCount ?? 0),
    };
  }

  /** Current global model selection as the WS DTO (derived from config.ai). */
  private currentModelsConfig(): ModelsConfig {
    const primaryModel = this.config.ai.gemini.models?.text?.[0] ?? DEFAULT_MODELS_CONFIG.primaryModel;
    return { provider: 'gemini', primaryModel };
  }

  /**
   * Apply a Models-panel selection to config.ai. The primary model IS the head of the
   * Gemini text pool, so the chosen model moves to the front and the rest stay behind
   * it as quota fallbacks.
   */
  private applyModelsDto(dto: ModelsConfig): void {
    const text = this.config.ai.gemini.models.text.filter((m) => m !== dto.primaryModel);
    this.config.ai.gemini.models = { ...this.config.ai.gemini.models, text: [dto.primaryModel, ...text] };
  }

  /** Longest active per-(key, model) cooldown across the gate pool (for the usage banner). */
  private gateCooldownUntil(): number {
    let max = 0;
    for (const k of this.keyPool.health()) {
      for (const t of Object.values(k.coolingModels)) if (t > max) max = t;
    }
    return max;
  }

  /**
   * One cheap audio→structured-JSON gate call (wake-word or classifier), rotating over the
   * (key × gate-model) pool: drains the high-RPD model across all accounts, then the next model,
   * cooling each (key, model) on a 429. Returns parsed JSON, or `exhausted` when every combo is
   * spent (caller decides fail-open / fallback). Throws on a hard non-quota error.
   */
  private async gateCall(
    promptText: string,
    schema: Record<string, any>,
    wavBase64: string,
    role: 'wake' | 'classifier',
  ): Promise<{ exhausted: boolean; data: any | null }> {
    const models = this.modelGroups().gate;
    let transientFailures = 0;
    for (;;) {
      const choice = this.keyPool.pick(models);
      if (!choice) return { exhausted: true, data: null };
      try {
        const response = await this.clientForKey(choice.keyIndex).models.generateContent({
          model: choice.model,
          contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: wavBase64 } }, { text: promptText }] }],
          config: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 },
        });
        this.usageMeter.record('gemini', choice.model, this.tokensOf(response), role);
        return { exhausted: false, data: response.text ? JSON.parse(response.text) : null };
      } catch (err: any) {
        const message = err?.message || String(err);
        if (/RESOURCE_EXHAUSTED|429/i.test(message)) {
          this.usageMeter.record('gemini', choice.model, { error: true }, role);
          this.noteKeyQuota(choice.keyIndex, choice.model, message);
          continue; // rotate to the next (key, model)
        }
        // Gemini-side transient failure (500 INTERNAL / 503 UNAVAILABLE) — not quota.
        // Some models intermittently 500 on audio input; cool this (key, model) briefly
        // so pick() rotates to the next gate model instead of giving up. Bounded so a
        // platform-wide outage fails open (caller responds anyway) rather than looping.
        if (/INTERNAL|UNAVAILABLE|overloaded|high demand/i.test(message)) {
          this.usageMeter.record('gemini', choice.model, { error: true }, role);
          transientFailures++;
          if (transientFailures >= 4) return { exhausted: true, data: null };
          console.warn(`[YURI:daemon] Gemini ${role} transient error on ${choice.model} — rotating to next model: ${message.slice(0, 120)}`);
          this.keyPool.note429(choice.keyIndex, choice.model, 30_000);
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Register her CLI brains with the router and wire its one status listener now, at startup, so a
   * status a CLI brain reaches while warming up is broadcast too (not only after a model/brain switch).
   */
  private registerCliBrains(cli: Pick<CliBrains, 'claude' | 'agy'>): void {
    brain.register(cli.claude);
    brain.register(cli.agy);
    brain.setOnStatusChange(() => this.announceThinkerStatus());
  }

  /** Apply a provider/model or brain switch everywhere: reconfigure the router and opencode's chain. */
  private applyModelSwitch(): void {
    applyBrainConfig(this.config);
    // The router's one status listener (every brain's changes come through it).
    brain.setOnStatusChange(() => this.announceThinkerStatus());
  }

  /**
   * Validate a proposed model selection. Returns an error string if invalid, else null.
   * Shared by the UI path (update_models) and the voice tool (switch_model).
   */
  private validateModelsSelection(provider: string, primaryModel: unknown): string | null {
    if (provider !== 'gemini') {
      return `Unknown provider "${provider}". Only "gemini" is available.`;
    }
    if (typeof primaryModel !== 'string' || !primaryModel.trim()) {
      return 'A non-empty primaryModel is required.';
    }
    return null;
  }

  /** A permission request plus which background job asked, when it was one. */
  private withJob(req: PermissionRequest): PermissionRequest & { job?: { id: string; agent: string; task: string } } {
    const job = jobManager.list().find((j) => j.sessionId === req.sessionId);
    return job ? { ...req, job: { id: job.id, agent: job.agent, task: job.task } } : req;
  }

  /**
   * A question card names the agent that asks (formToQuestionRequest says opencode): a CLI brain's in
   * the notch's own vocabulary (`claude`, `antigravity`). opencode's cards are unchanged.
   */
  private formCard<T extends { agent: string }>(req: T, formId: string): T {
    const owner = brain.formOwner(formId);
    return owner === 'opencode' ? req : { ...req, agent: owner === 'agy' ? 'antigravity' : owner };
  }

  /** Forms whose failed reply was already logged (one error per form). */
  private formReplyFailed = new Set<string>();

  private handleFormAsked(f: YuriForm): void {
    const job = jobManager.list().find((j) => j.sessionId === f.sessionId);
    const where = job?.task ?? 'her thinking';
    this.broadcast({ type: 'agent_question', request: this.formCard(formToQuestionRequest(f), f.id) });
    activityLog.record({
      kind: job ? 'job' : 'think', status: 'running', title: 'question for you', refId: `form-${f.id}`,
      detail: `${where} asks: ${formQuestion(f) || 'a question'}`.slice(0, 200),
      debug: { facts: { form: f.id, session: f.sessionId, directory: f.directory } },
    });
    this.sendToPrimary({ type: 'notify', title: 'Yuri — a question for you', body: where });
    // Through the speech gate: held until her current turn completes, never mid-turn.
    this.speechGate?.submit(formSpeech(where, formQuestion(f)));
  }

  /** An "allow changes" routine run's own permissions never get here: the plugin's evaluate
   *  hook asks the daemon's grant check (plugin-routes.ts) and they are allowed in opencode. */
  private handlePermissionAsked(req: PermissionRequest): void {
    this.askPermissionOnScreen(this.opencodeCardGrants.card(req));
  }

  /** Yuri's judge did not answer, so a specialist's request went to a card: say why once per ten minutes (§7). */
  private judgeFailureNotedAt = new Map<string, number>();
  private noteJudgeFailure(detail: string): void {
    const now = Date.now();
    for (const [key, at] of this.judgeFailureNotedAt) if (now - at > 10 * 60_000) this.judgeFailureNotedAt.delete(key);
    if (this.judgeFailureNotedAt.has(detail)) return;
    this.judgeFailureNotedAt.set(detail, now);
    activityLog.record({
      kind: 'error', status: 'failed', title: "Yuri's judgment didn't answer",
      detail: `A specialist's request went to you instead. ${detail}`.slice(0, 400),
    });
  }

  /** "Always" on a specialist's card: saved as that specialist's own grant, shown under it in Team → Specialists. */
  private rememberSpecialistAlways(specialistId: string, grant: CardGrant): void {
    const saved = rememberGrant(this.specialistDecisions, specialistId, grant);
    if (!saved) return;
    const name = this.specialists.get(specialistId)?.name ?? 'that specialist';
    activityLog.record({ kind: 'system', status: 'info', title: `You always allow this for the ${name}`, detail: grant.pattern.slice(0, 200) });
    this.broadcast(this.specialistPolicySnapshot());
  }

  private askPermissionOnScreen(req: PermissionRequest): void {
    const r = this.withJob(req);
    this.broadcast({ type: 'permission_request', request: r });
    const who = r.job ? `${r.job.agent} job ${r.job.id.replace(/^job_/, '').slice(0, 4)}` : 'Her thinking';
    activityLog.record({
      kind: r.job ? 'job' : 'think', status: 'running', title: 'approval needed', refId: `perm-${req.id}`,
      detail: `${who} ${req.action}${req.target ? `: ${req.target}` : ''}`,
      debug: {
        facts: {
          permission: req.kind, request: req.id, session: req.sessionId, directory: req.directory,
          patterns: req.patterns.join(', '), 'always allows': req.always.join(', '),
          ...(r.job ? { job: r.job.id, task: r.job.task } : {}),
        },
      },
    });
    // The session is stalled until someone answers; say so once, out loud (once per burst).
    this.announceApproval(r, { who, action: req.action, target: req.target, speak: true, ...(this.voiceCanAnswer(req.id) ? { voice: true } : {}) });
  }

  /** Pending cards raised by a specialist's run: the only cards of her own team a voice may answer. */
  private voiceCards(): OwnCard[] {
    return specialistCards(brain.listPermissions(), jobManager.list(), (id) => this.specialists.get(id)?.name);
  }

  /** Whether to tell her this card can be answered aloud: a specialist's, with voice approvals set up and usable. */
  private voiceCanAnswer(id: string): boolean {
    return this.agentWatch.currentSettings()?.voiceApprovals === true && !!this.personStore.getOwner()
      && !this.liveContinuous && this.speakerId.available && this.voiceCards().some((c) => c.id === id);
  }

  /** Every approval id still waiting on a card in Yuri's own brokers or her opencode server. */
  private pendingApprovalIds(): Set<string> {
    return new Set([
      ...brain.listPermissions().map((r) => r.id),
      ...this.approvals.list().map((r) => r.id),
      ...this.connectorApprovals.list().map((r) => r.id),
    ]);
  }

  /** The notification / spoken note for a card that was just broadcast, coalesced per group. */
  private announceApproval(
    req: { id: string; who?: string; sessionId: string; job?: { id: string } },
    note: Omit<BurstItem, 'id' | 'key'>,
  ): void {
    this.approvalBurst.add({ id: req.id, key: approvalGroupKey(req), ...note });
  }

  private dailyBudget(): number | null {
    return this.config.spend?.dailyBudgetUsd ?? null;
  }

  /** Spend or the budget changed: every window gets the new state; the day's first crossing is logged. */
  private spendChanged(): void {
    this.broadcast({ type: 'spend_state', state: this.spendLedger.state() });
    if (this.spendGuard.firstCrossingToday()) {
      activityLog.record({ kind: 'system', status: 'info', title: 'spend · over today\'s budget' });
    }
  }

  /** Settings → daily budget. null clears it; anything outside (0, 1000] is refused. */
  private handleUpdateSpend(ws: WebSocket, value: unknown): void {
    const parsed = parseDailyBudget(value);
    if (!parsed.ok) {
      this.send(ws, { type: 'error', message: 'A daily budget must be more than $0 and at most $1000.' });
      return;
    }
    const spend = { ...this.config.spend };
    if (parsed.value === null) delete spend.dailyBudgetUsd;
    else spend.dailyBudgetUsd = parsed.value;
    this.config.spend = spend;
    this.saveConfig();
    this.spendChanged();
  }

  /**
   * Over today's budget, a new think or (non-routine) job asks on screen before it starts; a yes
   * covers the rest of the day. Null = start; otherwise the tool's error. Routine runs never come
   * here (they dispatch through the routine runner), and neither do jobs a think or job delegates
   * mid-run (that run was already allowed to start). A soft limit must never mute her: with no
   * window open it starts anyway, and says so in the log.
   */
  private async overBudgetGate(label: string): Promise<string | null> {
    if (!this.spendGuard.needsAsk()) return null;
    const target = label.replace(/\s+/g, ' ').trim().slice(0, 120) || 'this task';
    if (noWindowReply(this.clients.size)) {
      activityLog.record({ kind: 'system', status: 'info', title: 'spend · over budget, started anyway (no window open)', detail: target });
      return null;
    }
    const need: ApprovalNeed = { kind: 'over_budget', once: true, action: overBudgetAction(this.dailyBudget() ?? 0), target };
    let requestId = '';
    const reply = await this.approvals.request(need, (req) => {
      requestId = req.id;
      this.broadcast({ type: 'permission_request', request: req });
      this.announceApproval(req, { who: 'Yuri', action: need.action, target, speak: true });
    });
    this.broadcast({ type: 'permission_resolved', id: requestId, reply });
    if (reply === 'reject') return OVER_BUDGET_REFUSAL;
    this.spendGuard.acknowledge();
    return null;
  }

  /**
   * Ask on screen before a tool call that needs it. Null = go ahead; otherwise the
   * reason, which becomes the tool's error so she knows not to retry.
   */
  private async approveToolCall(name: string, args: Record<string, unknown>): Promise<string | null> {
    const need = approvalNeeded(name, args, {
      projectDirs: this.config.projectDirs ?? [],
      // update_routine: whether it turns "make changes" on, judged against the saved routine.
      routine: (id) => this.routines?.resolve(id),
    });
    if (!need || this.approvals.isAllowed(need)) return null;
    if (this.clients.size === 0) return `Not done: this ${need.action.replace(/^wants to /, 'would ')}, which needs the user's approval on screen, and no Yuri window is open.`;
    let requestId = '';
    const reply = await this.approvals.request(need, (req) => {
      requestId = req.id;
      this.broadcast({ type: 'permission_request', request: req });
      this.announceApproval(req, { who: 'Yuri', action: need.action, target: need.target });
      activityLog.record({
        kind: 'system', status: 'running', title: 'approval needed', refId: `perm-${req.id}`,
        detail: `Yuri ${need.action}: ${need.target.slice(0, 120)}`,
        debug: { facts: { tool: name, kind: need.kind, target: need.target } },
      });
    });
    // Clear the toast in every window, whichever answered (or the timeout did).
    this.broadcast({ type: 'permission_resolved', id: requestId, reply });
    const approved = reply !== 'reject';
    activityLog.update(`perm-${requestId}`, { status: approved ? 'ok' : 'failed', detail: `${approved ? 'Approved' : 'Not approved'}: ${need.target.slice(0, 120)}` });
    if (!approved) {
      return `The user did not approve this on screen (${need.action}: ${need.target}) — they denied it or did not answer within 2 minutes. Do not retry; ask what they would like instead.`;
    }
    return null;
  }

  private async handlePermissionReply(id: unknown, reply: unknown): Promise<void> {
    if (typeof id !== 'string' || !isPermissionReply(reply)) return;
    // A watched agent's approval (Claude Code, OpenCode in the user's own terminal): the engine
    // answers it. Checked first, or an `aw-` id would be sent to opencode and wait out its timeout.
    if (isWatchedId(id)) {
      this.agentWatch.reply(id, reply);
      return;
    }
    // One of Yuri's own approvals (her tool calls or a connector write), not opencode's.
    if (ApprovalBroker.owns(id)) {
      if (!this.approvals.reply(id, reply)) this.connectorApprovals.reply(id, reply);
      return;
    }
    // A specialist's card on opencode: "always" is saved as Yuri's grant and opencode is told "once" (its own
    // "always" would allow a whole pattern for the project, for every session, with nothing of Yuri's asked again).
    const answer = this.opencodeCardGrants.reply(id, reply);
    if (answer.remember) this.rememberSpecialistAlways(answer.remember.specialistId, answer.remember.grant);
    const res = await brain.replyPermission(id, answer.reply);
    if (!res.ok) {
      // Already answered elsewhere (the opencode window) or gone — clear it here too.
      this.broadcast({ type: 'permission_resolved', id, reply: 'expired' });
      activityLog.update(`perm-${id}`, { status: 'failed', detail: res.error ?? 'Could not send the answer', debug: { error: res.error } });
    }
  }

  // ── Integrations (connector hub) ─────────────────────────────────────────

  /**
   * Bring the connector hub up: start its saved connections, open the loopback MCP
   * endpoint, and register it for the coding agents. index.ts awaits this BEFORE the
   * WebSocket server opens and the thinker warms, because opencode's MCP config is
   * fixed when its server starts — a server started first would never see the hub.
   * Never throws: a failure is logged and Yuri runs without integrations.
   */
  async startConnectors(): Promise<void> {
    const secrets = new KeychainSecretStore();
    // One-time: hand-added Settings MCP servers become custom connectors. Must run before
    // the hub loads its manifests and connections. Never throws.
    await this.migrateSettingsMcpServers(secrets);
    const hub = new ConnectorHub({
      secrets,
      // The hub edits the returned object in place and hands it back to saveConnections.
      getConnections: () => (this.config.connections ??= {}),
      saveConnections: (c) => { this.config.connections = c; this.saveConfig(); },
      loadCustom: () => this.loadCustomConnectors(),
      // Throws on failure, so addCustom answers ok:false instead of claiming a save it did not make.
      saveCustom: (m) => this.writeYuriFileOrThrow(path.join(CUSTOM_CONNECTORS_DIR, `${m.id}.json`), `${JSON.stringify(m, null, 2)}\n`),
      deleteCustom: (id) => this.deleteCustomConnector(id),
      approve: (a) => this.connectorApprove(a),
      // A write carrying a live "allow changes" routine run's grant needs no click.
      autoApprove: (token, a) => approveConnectorWrite(this.routineGrants, token, a, (e) => activityLog.record(e)),
      recordCall: (c) => {
        const name = this.connectorHub?.views().find((v) => v.manifest.id === c.connectorId)?.manifest.name;
        activityLog.record(connectorCallActivity(c, name));
      },
      reportError: (id, title, detail) => this.reportConnectorError(id, title, detail),
      onToolFailure: (_id, text) => chromeFailureText(text, this.macPermissionNotices),
      openUrl: (url) => this.openExternalUrl(url),
      redirectPort: this.config.connectorRedirectPort ?? DEFAULT_CONNECTOR_REDIRECT_PORT,
      findExecutable,
      stateDir: (account) => path.join(os.homedir(), '.yuri', 'connectors', 'state', account),
      logos: createLogoCache({ dir: LOGO_CACHE_DIR }),
      builtinClients: builtinClients(),
    });
    const unsubscribe = hub.onChange(() => { this.scheduleConnectorsState(); this.scheduleConnectorsNotice(); void this.calendarGlance?.connectorsChanged(); });
    const pluginToken = randomBytes(32).toString('hex');
    // Her opencode server's `yuri` MCP bearer: the only one the endpoint treats as `opencode`, so
    // only her server's sessions can carry a routine grant (the shared one is in Claude Code jobs' files).
    const brainToken = randomBytes(32).toString('hex');
    try {
      // start() loads the custom manifests synchronously, then brings the saved
      // accounts up. The endpoint reads the hub live (find_connected_tools covers what
      // connects later), so it opens at once; slow local servers only delay the warm-up.
      const started = hub.start();
      this.connectorsSettled = Promise.race([
        started.then(() => undefined, () => undefined),
        new Promise<void>((r) => { setTimeout(r, CONNECTORS_SETTLE_MS).unref?.(); }),
      ]);
      // A stable port (the user's agents hold its URL in their own config); busy -> a free one, said once.
      // agy's approval bridge: an agy brain run (`brain_<run id>`) asks through its run's cards; every
      // other id is a worker job's, answered exactly as before.
      const workerAgyApprove = createAgyApproveHandler({ always: this.agyAlwaysSet, ask: (job, cmd) => this.askAgyApproval(job, cmd) });
      const agyApprove: AgyApproveHandler = (job, body, signal) =>
        isBrainJob(job) ? this.cliBrains.agyApprove(job, body, signal) : workerAgyApprove(job, body);
      const handlers = this.brainHandlers();
      const endpoint = await startConnectorEndpoint(hub, agyApprove, {
        port: this.config.connectorAgentPort ?? 4198,
        agentTokens: { agentForToken: (t) => agentForToken(t) },
        reach: {
          ask: (agent, question, signal) => this.agentPlugins.queue.ask(agent, question, signal),
          remember: (content, key, type) => saveMemoryFor(content, key, type),
          notify: (title, body) => this.sendToPrimary({ type: 'notify', title, body }),
          record: (agent, message) => { activityLog.record({ kind: 'system', status: 'info', title: `${agent} · notification`, detail: message.slice(0, 200) }); },
          limits: this.reachLimits,
        },
        // The `yuri` plugin in Yuri's own opencode server: its own bearer, fresh per daemon process.
        pluginToken,
        plugin: handlers.opencode,
        // Her CLI-brain runs: each known by its own bearer, served her `yuri_*` tools by the same
        // handlers, and Claude Code's permission prompts answered with that brain's cards.
        brainRun: (t) => this.cliBrains.runs.byToken(t),
        specialistConnectors: async (sessionId, run) => {
          if (run) return this.cliBrains.specialistConnectors(run);
          const specialistId = sessionId ? await opencodeBrain.sessionSpecialistId(sessionId) : undefined;
          return specialistId ? this.specialists.get(specialistId)?.connectors ?? [] : null;
        },
        brainTools: handlers,
        approveBrainTool: (run, toolName, input, signal) => this.cliBrains.approveTool(run, toolName, input, signal),
        // A roll-up (summary) session's connector calls are refused (connectors/endpoint.ts).
        sessionKind: (sid) => brain.sessionKind(sid),
        onPluginUnauthorized: () => {
          activityLog.record({ kind: 'error', status: 'failed', title: 'opencode plugin · unauthorized', detail: "Yuri's opencode plugin called with a wrong token, so its memory tools and approvals fail. Restart Yuri so her opencode server gets the current one." });
        },
        grants: this.routineGrants,
        brainToken,
        // Her Claude Code jobs' permission prompts (--permission-prompt-tool) become cards.
        claudeApprove: (r) => this.askClaudeApproval(r),
      });
      if (endpoint.fallback) {
        activityLog.record({ kind: 'error', status: 'failed', title: 'agent port busy', detail: "Yuri's agent port was busy — agents installed earlier need Reach Yuri reinstalled." });
      }
      setConnectorEndpoint(endpoint);
      this.connectorHub = hub;
      this.toolAgent.setConnectorHub(hub);
      this.toolAgent.setConnectorsContextFn(() => connectorsThinkerContext(connectorsPromptInput(hub.views())));
      this.connectorEndpoint = endpoint;
      // Her opencode server's `yuri` MCP uses the brain token (consumer `opencode`), and its plugin the plugin token.
      opencodeBrain.setBrainEndpoint({ mcpUrl: endpoint.url, token: brainToken, pluginToken, base: endpoint.baseUrl });
      console.log('[YURI:daemon] Connector hub ready');
    } catch (err) {
      unsubscribe();
      this.connectorsSettled = Promise.resolve();
      setConnectorEndpoint(null);
      opencodeBrain.setBrainEndpoint(null); // a start waiting for it goes on without
      await hub.stop().catch(() => {});
      const detail = err instanceof Error ? err.message : String(err);
      console.error('[YURI:daemon] Connector hub failed to start; running without integrations:', detail);
      activityLog.record({ kind: 'error', status: 'failed', title: 'integrations · unavailable', detail: `Connected platforms are off for this run: ${detail.slice(0, 200)}` });
    }
  }

  /** The `yuri` plugin's one handler table (built once: it holds the brief cache). */
  private brainHandlers(): PluginHandlers {
    this.pluginHandlerTable ??= pluginHandlers(this.pluginSources());
    return this.pluginHandlerTable;
  }

  /** What the `yuri` plugin's methods are served from: her opencode's /plugin/* and her CLI-brain runs' `yuri_*` tools. */
  private pluginSources(): PluginSources & BrainRunSources {
    return {
      context: (q) => gatherContext(q),
      sessionInfo: (sid) => brain.sessionInfo(sid),
      connectorsContext: () => this.connectorHub ? connectorsThinkerContext(connectorsPromptInput(this.connectorHub.views())) : '',
      harnessEnabled: () => isHarnessEnabled(this.config.ai),
      aroundYou: () => this.aroundYouText(),
      learn: async (text) => {
        const answer = learnLesson(this.lessons(), text, Date.now());
        this.broadcast(this.lessonsStateMessage());
        return answer;
      },
      selfEdit: (edit) => applySelfEdit(edit, this.selfEditDeps()),
      lessons: () => this.lessonsText(),
      whatHappened: async (range) => {
        // Off means off: the timeline is not read either, including rows from before it was turned off.
        if (!this.awarenessOn()) return 'Ambient awareness is turned off, so there is no timeline to read.';
        const r = whatHappenedRange(range, Date.now());
        if ('error' in r) return r.error;
        return formatWhatHappened(this.awareness().between(r.from, r.to), { query: range.query }).join('\n');
      },
      projectBrief: async (dir, task) => this.projectHooks.briefFor?.(dir, task),
      userName: () => this.personStore.getOwner()?.displayName ?? undefined,
      saveMemory: (content, key, type) => saveMemoryFor(content, key, type),
      person: (name) => this.describePerson(name),
      searchNotes: async (q) => {
        if (!this.projectHooks.searchNotes) throw new PluginError('Notes are not available.');
        return this.projectHooks.searchNotes(q, 'all');
      },
      readNote: (p) => {
        if (!this.projectHooks.readNote) throw new PluginError('Notes are not available.');
        return this.projectHooks.readNote(p);
      },
      updateNote: (p, bullets) => this.appendNoteBullets(p, bullets),
      reach: {
        ask: (agent, question, signal) => this.agentPlugins.queue.ask(agent, question, signal),
        remember: (content, key, type) => saveMemoryFor(content, key, type),
        notify: (title, body) => this.sendToPrimary({ type: 'notify', title, body }),
        record: (agent, message) => { activityLog.record({ kind: 'system', status: 'info', title: `${agent} · notification`, detail: message.slice(0, 200) }); },
        limits: this.reachLimits,
      },
      sessionWorkers: (sid) => brain.sessionWorkers(sid),
      sessionKind: (sid) => brain.sessionKind(sid),
      sessionSpecialistId: (sid) => opencodeBrain.sessionSpecialistId(sid),
      judge: async (sessionID, action, resources, raw) => {
        const specialistId = await opencodeBrain.sessionSpecialistId(sessionID);
        const specialist = specialistId ? this.specialists.get(specialistId) : null;
        if (!specialist || !this.specialistJudge) return null;
        const info = await brain.sessionInfo(sessionID).catch(() => null);
        const toolName = action === 'shell' ? 'Bash' : action === 'subagent' ? 'subagent' : action === 'edit' ? 'Edit' : action;
        // opencode sends a line's commands one by one (`ls | head` → ['ls', 'head']): a newline keeps each its own
        // command for the hard lines and rules. Joined by a space, `cat notes | sh` once read as one `cat`.
        // What is judged is the shell tool's own input (the whole line, and its `workdir`), captured by the plugin:
        // opencode's `resources` drop `cd`, `VAR=x`, `export …` and the folder, so a command judged from them is not
        // the command that runs. With none captured (an older plugin, or it could not tell which call) the judge
        // is told the command is partial, and asks.
        const whole = action === 'shell' && raw && !raw.workdir?.startsWith('~') ? raw : undefined;
        const directory = info?.directory ?? '';
        const input = action === 'shell' ? { command: whole?.command ?? resources.join('\n') } : { file_path: resources[0] ?? '', resources };
        const outcome = await this.specialistJudge.decide({
          runId: sessionID, specialistId: specialist.id, agent: 'opencode', task: String(info?.title ?? specialist.name ?? 'Specialist task'),
          cwd: whole?.workdir && directory ? path.resolve(directory, whole.workdir) : directory,
          recentLog: [], headless: this.clients.size === 0, shellJudgeable: false, partial: action === 'shell' && !whole,
        }, toolName, input);
        // opencode raises the card itself next: note what its Always should save (or that it has none).
        if (outcome.decision !== 'allow') this.opencodeCardGrants.noteAsk(sessionID, resources, specialist.id, outcome.grant ?? null);
        return outcome;
      },
      specialists: () => this.specialists.enabled(),
      runSpecialist: (sessionID, specialist, task, directory, signal) =>
        this.dispatchSpecialist(sessionID, specialist, task, directory, signal),
      runDelegate: (sid, worker, task, directory, signal) => this.delegateToWorker(sid, worker, task, directory, signal),
      grants: this.routineGrants,
      record: (e) => activityLog.record(e),
      askUser: (run, question, options, signal) => this.cliBrains.askUser(run, question, options, signal),
      delegateForRun: (run, worker, task, directory, signal) => this.delegateForRun(run, worker, task, directory, signal),
    };
  }

  private async judgeRunApproval(run: BrainRun, toolName: string, input: unknown, real?: { cwd?: string; partial?: boolean }) {
    const judge = this.specialistJudge;
    if (!judge || !run.specialistId) return null;
    const task = brain.tasks.list().find((row) => row.jobId === run.jobId || row.jobId === run.id);
    return judge.decide({
      runId: run.id, specialistId: run.specialistId, agent: run.agent, task: run.title, cwd: real?.cwd ?? run.cwd,
      ...(real?.partial ? { partial: true } : {}),
      recentLog: task?.log.slice(-10).map((entry) => entry.text) ?? [],
      headless: this.clients.size === 0, shellJudgeable: run.shellJudgeable ?? (run.agent === 'claude' && CLAUDE_SHELL_JUDGEABLE),
    }, toolName, input);
  }

  /** A worker the user named, run as a real job for an opencode session; resolves with its final text. */
  private async delegateToWorker(sessionID: string, worker: Worker, task: string, directory?: string, signal?: AbortSignal): Promise<string> {
    const info = await brain.sessionInfo(sessionID).catch(() => null);
    return this.runDelegation(sessionID, info?.directory, worker, task, directory, signal);
  }

  /** The same for a CLI-brain run (the plugin already checked the user named that worker for it). */
  private delegateForRun(run: BrainRun, worker: Worker, task: string, directory?: string, signal?: AbortSignal): Promise<string> {
    // An agy think's folder is its temp workspace (gone after the run): never a place to work in.
    const sessionDir = run.agent === 'agy' && run.kind === 'think' ? undefined : run.cwd;
    return this.runDelegation(run.sessionId || `brain_${run.id}`, sessionDir, worker, task, directory, signal);
  }

  /** A thinker hands the work off; the job has its own session and survives that think. */
  private async dispatchSpecialist(
    sessionID: string,
    specialist: Specialist,
    task: string,
    directory?: string,
    _signal?: AbortSignal,
  ): Promise<{ jobId: string; text: string }> {
    const refusal = await this.specialists.refusal(specialist);
    if (refusal) throw new PluginError(refusal);
    const specialistRun = toSpecialistRun(specialist);
    const resolved = resolveSpecialistCwd(
      specialistRun,
      directory,
      path.join(os.homedir(), '.yuri', 'workspace'),
    );
    if (!resolved.ok) throw new PluginError(resolved.error);
    const overBudget = await this.overBudgetGate(task);
    if (overBudget) throw new PluginError(overBudget);
    const cwd = resolved.cwd;
    try { this.projectHooks.touch(cwd); } catch { /* project bookkeeping must not block delegation */ }
    const brief = await this.projectHooks.briefFor?.(cwd, task).catch(() => undefined);
    const job = jobManager.dispatch(specialist.agent as any, task, cwd, {
      specialist: specialistRun,
      ...(brief ? { brief } : {}),
    });
    recordDispatchedJob(job, task, { 'delegated from': sessionID, specialist: specialist.name });
    return { jobId: job.id, text: `The ${specialist.name} is on it; I'll hear when it's done.` };
  }

  private async runDelegation(sessionID: string, sessionDir: string | undefined, worker: Worker, task: string, directory?: string, signal?: AbortSignal): Promise<string> {
    // Same guard as dispatch_subagent: an agent turned off in Settings stays off for the plugin too.
    const check = checkDispatch(worker, this.config.agents);
    if (!check.ok) throw new PluginError(check.error);
    const cwd = delegateCwd({
      directory, sessionDir, task, projectDirs: this.config.projectDirs ?? [],
      home: os.homedir(), exists: isDirectory,
      listDir: (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
    });
    const brief = cwd ? await this.projectHooks.briefFor?.(cwd, task).catch(() => undefined) : undefined;
    const r = await jobManager.dispatchAndWait(worker, task, {
      parentSessionId: sessionID, cwd, brief, model: check.model, signal,
      // The same memory entry and running Activity row a voice dispatch gets.
      onDispatched: (job) => recordDispatchedJob(job, task, { 'delegated from': sessionID }),
    });
    return delegateOutcome(r);
  }

  /** The plugin's person lookup: name match, then what she knows (summary + profile notes). */
  private describePerson(name: string): string {
    const q = name.trim().toLowerCase();
    const people = this.personStore.list(200).filter((p) => p.displayName);
    const person = people.find((p) => p.displayName!.toLowerCase() === q) ?? people.find((p) => p.displayName!.toLowerCase().includes(q));
    if (!person) return `I don't know anyone called "${name}".`;
    const profile = this.readPersonFile(person.id);
    return [
      `${person.displayName}${person.isOwner ? ' (the user)' : ''}`,
      person.summary ?? '',
      profile ? (profile.length > 4000 ? `${profile.slice(0, 4000)}\n… (truncated)` : profile) : '',
    ].filter(Boolean).join('\n\n');
  }

  /** The plugin's note_update: adds bullets to one of HER notes (the user's own are read-only to her). */
  private appendNoteBullets(indexPath: string, bullets: string[]): NoteResult {
    const rel = toWriteRel(this.vault.roots(), indexPath);
    if (!rel || !indexPath.toLowerCase().endsWith('.md')) return { error: `${indexPath} is not one of Yuri's notes — only her own notes can be updated.` };
    if (rel.split(/[\\/]/).some((seg) => seg.startsWith('.'))) return { error: `no note at ${indexPath}.` };
    const current = this.vault.read(rel);
    if (current === undefined) return { error: `no note at ${indexPath} (use a path from notes_search).` };
    // The project log is daemon-written; merging bullets into it would corrupt its entries.
    if (/^projects\/[^/]+\/log\.md$/.test(rel)) return { error: 'the work log is written automatically — pick another note.' };
    const { md, added } = mergeBullets(current, bullets);
    if (!added.length) return 'Already noted.';
    try { this.vault.write(rel, touchUpdated(md)); } catch (err) { this.reportVaultError(err); return { error: (err as Error).message }; }
    return `Added ${added.length} line${added.length === 1 ? '' : 's'} to ${indexPath}.`;
  }

  private async migrateSettingsMcpServers(secrets: KeychainSecretStore): Promise<void> {
    try {
      const customDir = path.join(os.homedir(), '.yuri', CUSTOM_CONNECTORS_DIR);
      const { migrated } = await runMcpMigration({
        config: this.config,
        saveConfig: () => this.saveConfigOrThrow(),
        secrets,
        now: () => Date.now(),
        saveCustom: (m) => this.writeYuriFileOrThrow(path.join(CUSTOM_CONNECTORS_DIR, `${m.id}.json`), `${JSON.stringify(m, null, 2)}\n`),
        deleteCustom: (id) => this.deleteCustomConnector(id),
        takenIds: () => listCustomManifests(customDir).taken,
        existingMigrated: () => listCustomManifests(customDir).migrated,
        // The backup holds the original entries (headers/env may carry secrets): 0600, never logged.
        writeBackup: (json) => appendBackup(path.join(os.homedir(), '.yuri', 'mcp-servers.migrated.json'), json, Date.now()),
        record: (e) => { activityLog.record(e); },
        reportError: (title, detail) => { activityLog.record({ kind: 'error', status: 'failed', title, detail }); },
      });
      // The orchestrator already started these from config this run; the hub runs them now.
      for (const name of migrated) await this.mcpManager.stopServer(name).catch(() => {});
    } catch (err) {
      console.error('[YURI:daemon] MCP server migration failed:', err instanceof Error ? err.message : String(err));
    }
  }

  /** Resolves once saved connections are up (or after CONNECTORS_SETTLE_MS). Never rejects. */
  whenConnectorsSettled(): Promise<void> {
    return this.connectorsSettled;
  }

  /** Shutdown: stop every platform server and close the endpoint. Pending connector approvals are denied. */
  async stopConnectors(): Promise<void> {
    const hub = this.connectorHub;
    const endpoint = this.connectorEndpoint;
    this.connectorHub = null;
    this.toolAgent.setConnectorHub(null);
    this.toolAgent.setConnectorsContextFn(null);
    this.clearConnectorsNoticeTimer();
    this.connectorEndpoint = null;
    setConnectorEndpoint(null);
    this.connectorApprovals.reset();
    this.approvalBurst.stop();
    await Promise.allSettled([hub?.stop(), endpoint?.close()]);
  }

  // ── Agent watching (the notch) ───────────────────────────────────────────

  /** Never throws. index.ts calls this early, so the first events of the user's OpenCode service count. */
  async startAgentWatch(): Promise<void> {
    try { await this.agentWatch.start(); } catch (err) { console.error('[YURI:daemon] Agent watch failed to start:', err); }
    this.agentPlugins.start();
    // Prime agent detection (a start / resume is refused for an agent not known to be installed).
    void this.agentPlugins.statusMessage().catch(() => {});
  }

  async stopAgentWatch(): Promise<void> {
    this.agentPlugins.dispose();
    await this.agentWatch.stop().catch(() => {});
  }

  /** Join snapshot: sessions, pending questions (the live message type), and install status. */
  private sendAgentWatchJoin(ws: WebSocket): void {
    const send = (m: Record<string, unknown>) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    const cur = this.agentWatch.current();
    send({ type: 'agent_sessions_state', sessions: cur.sessions });
    for (const q of cur.questions) send({ type: 'agent_question', request: q });
    for (const f of brain.listForms()) send({ type: 'agent_question', request: this.formCard(formToQuestionRequest(f), f.id) });
    for (const m of this.agentPlugins.join()) send(m);
    void this.agentPlugins.statusMessage().then(send).catch(() => {});
  }

  /** One recording: check it, embed it, keep it until the set is saved. */
  private async handleTeachSample(ws: WebSocket, payload: any): Promise<void> {
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
    const reply = (r: Record<string, unknown>) => this.send(ws, { type: 'voice_teach_sample_result', requestId, ...r });
    if (typeof payload?.data !== 'string') return reply({ ok: false, error: 'No audio arrived.' });
    // ~10 s cap: a recording is 5 s; anything far larger is not one of ours.
    if (payload.data.length > 450_000) return reply({ ok: false, error: 'That recording is too long.' });
    const pcm = Buffer.from(payload.data, 'base64');
    const check = checkTeachSample(pcm);
    if (!check.ok) return reply({ ok: false, error: check.error, seconds: check.seconds, rms: check.rms });
    const embedding = await this.speakerId.embed(pcm).catch(() => null);
    if (!embedding) {
      return reply({ ok: false, error: this.speakerId.available ? "Couldn't read a voice in that recording. Try again." : "The voice model isn't loaded yet. Try again in a moment." });
    }
    // How it compares with what she knows now (null = no voiceprints yet). Display only.
    const ranked = this.personStore.rank(embedding, this.speakerId.modelId);
    const target = typeof payload.personId === 'string' ? ranked.find((r) => r.person.id === payload.personId) : undefined;
    reply({ ok: true, sampleId: this.teachSamples.add(embedding), seconds: check.seconds, rms: check.rms, score: target?.score ?? null });
  }

  /** Save the accepted recordings as the person's taught voiceprints. */
  private handleTeachFinish(ws: WebSocket, payload: any): void {
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
    const reply = (r: Record<string, unknown>) => this.send(ws, { type: 'voice_teach_result', requestId, ...r });
    const target = teachTarget(payload ?? {});
    if (!target) return reply({ ok: false, error: 'Choose who this voice belongs to.' });
    const embeddings = this.teachSamples.take(payload.sampleIds);
    if (embeddings.length < TEACH_MIN_SAMPLES) {
      return reply({ ok: false, error: `Record at least ${TEACH_MIN_SAMPLES} prompts first (some may have expired: start again).` });
    }
    let person = 'personId' in target ? this.personStore.get(target.personId) : this.personStore.findByName(target.name);
    if ('personId' in target && !person) return reply({ ok: false, error: 'That person is no longer known.' });
    if (!person && 'name' in target) person = this.personStore.create({ displayName: target.name });
    if (!person) return reply({ ok: false, error: 'Choose who this voice belongs to.' });
    const model = this.speakerId.modelId;
    const before = this.personStore.voiceConsistency(person.id, model);
    this.personStore.teachVoiceprints(person.id, embeddings, model);
    const after = this.personStore.voiceConsistency(person.id, model);
    // The last voice heard was enrolled under the old prints: a remember_speaker undo
    // must not take back one of the new ones.
    this.lastVoice = undefined;
    activityLog.record({
      kind: 'system',
      status: 'ok',
      title: person.displayName ? `Learned ${person.displayName}'s voice` : 'Learned a voice',
      detail: `${Math.min(embeddings.length, PersonStore.MAX_TAUGHT)} recordings saved as reference voiceprints.`,
    });
    reply({
      ok: true,
      person: { id: person.id, displayName: person.displayName },
      saved: Math.min(embeddings.length, PersonStore.MAX_TAUGHT),
      before,
      after,
    });
    this.broadcast(this.voiceOwnerMessage());
    this.broadcast(this.voiceProfilesMessage());
  }

  /**
   * Everyone she knows by voice or name, with how their voice is known to the current
   * model (taught / learned / only an older model) and how well their prints agree.
   * Unnamed voices are listed too: that is where a misheard owner shows up.
   */
  private voiceProfilesMessage(): Record<string, unknown> {
    const model = this.speakerId.modelId;
    const ownerId = this.personStore.getOwner()?.id ?? null;
    const people = this.personStore.list(200)
      .map((p) => ({ p, v: this.personStore.voiceSummary(p.id, model) }))
      .filter(({ p, v }) => !!p.displayName?.trim() || v.taught + v.learned > 0)
      .map(({ p, v }) => ({
        id: p.id,
        displayName: p.displayName?.trim() || null,
        isOwner: p.id === ownerId,
        lastSeen: p.lastSeen,
        ...v,
        agreement: this.personStore.voiceConsistency(p.id, model),
      }));
    return { type: 'voice_profiles', people };
  }

  private voiceOwnerMessage(): Record<string, unknown> {
    return {
      type: 'voice_owner',
      ownerId: this.personStore.getOwner()?.id ?? null,
      people: this.personStore.list(20)
        .filter((p) => !!p.displayName && p.displayName.trim() !== '')
        .map((p) => ({ id: p.id, displayName: p.displayName, lastSeen: p.lastSeen })),
    };
  }

  private handleAgentWatchMessage(ws: WebSocket, payload: any): void {
    const agent = watchMessageAgent(payload);
    switch (payload?.type) {
      case 'agent_watch_install':
      case 'agent_watch_remove':
        if (!agent) return;
        if (payload.type === 'agent_watch_install') this.agentWatch.install(agent); else this.agentWatch.remove(agent);
        void this.agentPlugins.statusMessage().then((m) => this.broadcast(m)).catch(() => {});
        break;
      case 'agent_watch_status_get':
        // Re-detect for the asker (the settings view), so a version or hook edited outside the app shows.
        void this.agentPlugins.statusMessage().then((m) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }).catch(() => {});
        break;
      case 'agent_watch_plan':
        if (!agent) return;
        try {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'agent_watch_plan', agent, plan: this.agentWatch.plan(agent) }));
        } catch (err) { console.error('[YURI:daemon] agent_watch_plan failed:', err); }
        break;
      case 'agent_question_reply': {
        const a = payload.answers;
        if (typeof payload.id !== 'string' || typeof a !== 'object' || a === null || Array.isArray(a)) return;
        // A value is one label, or (Yuri's own forms) the picked labels of a multi-select as an array.
        const answers: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(a)) {
          if (typeof v === 'string') answers[k] = v;
          else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) answers[k] = v;
        }
        // Her own sessions' questions go back to opencode; every other id is a user agent's.
        if (isYuriFormId(payload.id)) {
          const form = brain.listForms().find((x) => `yuri-form-${x.id}` === payload.id);
          if (form) {
            void brain.replyForm(payload.id, answersFromQuestionReply(form, answers)).then((ok) => {
              if (ok) return;
              // Not delivered: say so once per form, and re-send the card (fresh askedAt) so it unlocks.
              const r = failedFormReply(form, { reported: this.formReplyFailed.has(form.id), pending: brain.listForms().some((x) => x.id === form.id), now: Date.now() });
              const owner = brain.formOwner(form.id);
              if (r.report) {
                this.formReplyFailed.add(form.id);
                activityLog.record({ kind: 'error', status: 'failed', title: 'question · answer not delivered', detail: `${owner === 'opencode' ? 'opencode' : owner === 'claude' ? 'Claude Code' : 'Antigravity'} did not take the answer to "${form.title || 'a question'}". Try again.` });
              }
              if (r.resend) this.broadcast({ type: 'agent_question', request: this.formCard(r.resend, form.id) });
            });
          }
          return;
        }
        // The user's agents take one label per question.
        this.agentWatch.answerQuestion(payload.id, Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])));
        break;
      }
      case 'agent_request_release':
        if (typeof payload.id === 'string') this.agentWatch.release(payload.id);
        break;
    }
  }

  private connectorsStateMessage(): Record<string, unknown> {
    return { type: 'connectors_state', connectors: this.connectorHub?.views() ?? [] };
  }

  private harnessStateMessage(): Record<string, unknown> {
    return {
      type: 'harness_state',
      state: buildHarnessStateUI({
        enabled: isHarnessEnabled(this.config.ai),
        harnessStore: this.harnessStore,
        learner: this.harnessLearner,
      }),
    };
  }

  /**
   * Tells the live voice session when its connected platforms changed, once per burst (a Google
   * sign-in flips six cards). Debounced 2 s; skipped when nothing she was told has changed.
   */
  private clearConnectorsNoticeTimer(): void {
    if (this.connectorsNoticeTimer) clearTimeout(this.connectorsNoticeTimer);
    this.connectorsNoticeTimer = null;
  }

  private scheduleConnectorsNotice(): void {
    if (this.connectorsNoticeTimer || !this.activeSession) return;
    this.connectorsNoticeTimer = setTimeout(() => {
      this.connectorsNoticeTimer = null;
      try {
        const session = this.activeSession;
        const hub = this.connectorHub;
        if (!session || !hub || this.connectorsToldSig === null) return;
        const input = connectorsPromptInput(hub.views());
        const sig = connectorsSignature(input);
        if (!shouldNotify(this.connectorsToldSig, sig)) return;
        this.connectorsToldSig = sig;
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: `[System] Your connected platforms changed. This replaces what you were told before:\n${connectorsPromptBlock(input)}` }] }],
          turnComplete: false,
        });
      } catch (e) {
        console.error('[YURI:daemon] Failed to tell the live session about connectors:', e);
      }
    }, CONNECTORS_NOTICE_DEBOUNCE_MS);
    this.connectorsNoticeTimer.unref?.();
  }

  /** Coalesces a burst of hub changes (connect walks several statuses) into one broadcast. */
  private scheduleConnectorsState(): void {
    if (this.connectorsStateTimer) return;
    this.connectorsStateTimer = setTimeout(() => {
      this.connectorsStateTimer = null;
      this.broadcast(this.connectorsStateMessage());
    }, CONNECTORS_STATE_DEBOUNCE_MS);
  }

  /** Every ~/.yuri/connectors/custom/*.json, raw — the hub validates and reports bad ones. */
  private loadCustomConnectors(): unknown[] {
    const dir = path.join(os.homedir(), '.yuri', CUSTOM_CONNECTORS_DIR);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => parseCustomManifest(this.readYuriFile(path.join(CUSTOM_CONNECTORS_DIR, f))));
  }

  private deleteCustomConnector(id: string): void {
    // Ids are slugs (validated by the hub); refuse anything that could leave the directory.
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) return;
    fs.rmSync(path.join(os.homedir(), '.yuri', CUSTOM_CONNECTORS_DIR, `${id}.json`), { force: true });
  }

  /** Sign-in pages open in the user's browser. Web URLs only, passed as one argv element (no shell). */
  private openExternalUrl(url: string): void {
    if (!isOpenableUrl(url)) {
      console.warn('[YURI:daemon] Refused to open a non-web URL for a connector sign-in');
      return;
    }
    execFile('/usr/bin/open', [url], (err) => {
      if (err) console.error('[YURI:daemon] Could not open the browser for a connector sign-in:', err.message);
    });
  }

  /** A connector failure, at most once per connector per hour (§7). */
  private reportConnectorError(connectorId: string, title: string, detail: string): void {
    console.warn(`[YURI:daemon] connector ${connectorId}: ${title}`);
    if (!this.connectorErrors.shouldReport(connectorId)) return;
    activityLog.record({ kind: 'error', status: 'failed', title, detail });
  }

  /**
   * A connector write waits for a click on screen — the same toast and steps as
   * approveToolCall. With no window open nobody could answer, so it is refused at once.
   */
  private async connectorApprove(a: ConnectorApproval): Promise<PermissionReply> {
    const none = noWindowReply(this.clients.size);
    if (none) return none;
    const need = connectorApprovalNeed(a);
    // Where it came from groups the card: her opencode session, or the Claude Code job it names.
    const job = a.who === 'Claude Code' ? claudeJobForHint(a.jobHint, jobManager.list()) : undefined;
    let requestId = '';
    const reply = await this.connectorApprovals.request(need, (req) => {
      requestId = req.id;
      if (a.sessionId) this.connCardSessions.set(req.id, a.sessionId);
      if (job) this.claudeCardJobs.set(req.id, job.id);
      const card = this.connectorCard(req);
      this.broadcast({ type: 'permission_request', request: card });
      this.announceApproval(card, { who: a.who, action: need.action, target: need.target });
      activityLog.record({
        kind: 'system', status: 'running', title: 'approval needed', refId: `perm-${req.id}`,
        detail: `${a.who} ${need.action}`.slice(0, 200),
        debug: { facts: { connector: a.connectorId, tool: a.tool, kind: need.kind, who: a.who } },
      });
    }, a.who);
    this.connCardSessions.delete(requestId);
    this.claudeCardJobs.delete(requestId);
    this.broadcast({ type: 'permission_resolved', id: requestId, reply });
    const approved = reply !== 'reject';
    activityLog.update(`perm-${requestId}`, { status: approved ? 'ok' : 'failed', detail: `${approved ? 'Approved' : 'Not approved'}: ${a.summary.slice(0, 120)}` });
    return reply;
  }

  /**
   * Antigravity wants to run a command: a click-only card, same steps as connectorApprove. It uses the
   * connector broker because background agents run with no voice session and closeSession() resets
   * `approvals`. The broker cannot say why it rejected, so a reject that arrives after the full wait is
   * reported as a timeout. "Always" is per job (AgyAlways), never the broker's global set (need.once).
   */
  /**
   * A Yuri card for background harness work (a job's check, a learner proposal). On the connector
   * broker, which closeSession() does not reset: this work outlives the voice session. Published to
   * every window and cleared when answered; no window open ⇒ reject.
   */
  private async askBackgroundCard(need: ApprovalNeed, onOpen?: (req: YuriApprovalRequest) => void): Promise<PermissionReply> {
    if (noWindowReply(this.clients.size)) return 'reject';
    let requestId = '';
    const reply = await this.connectorApprovals.request(need, (req) => {
      requestId = req.id;
      this.broadcast({ type: 'permission_request', request: req });
      this.announceApproval(req, { who: 'Yuri', action: need.action, target: need.target });
      onOpen?.(req);
    }, 'Yuri');
    this.broadcast({ type: 'permission_resolved', id: requestId, reply });
    return reply;
  }

  private async askAgyApproval(job: string, commandLine: string): Promise<AgyReply> {
    if (noWindowReply(this.clients.size)) return 'no_window';
    const need: ApprovalNeed = { kind: 'agent_shell', action: 'wants to run a command', target: commandLine, always: 'this exact command, for this task', once: true };
    const startedAt = Date.now();
    let requestId = '';
    const reply = await this.connectorApprovals.request(need, (req) => {
      requestId = req.id;
      this.agyCardJobs.set(req.id, job);
      const card = withAgyJob(req, jobManager.list().find((j) => j.id === job));
      this.broadcast({ type: 'permission_request', request: card });
      this.announceApproval(card, { who: 'Antigravity', action: need.action, target: need.target });
      activityLog.record({
        kind: 'system', status: 'running', title: 'approval needed', refId: `perm-${req.id}`,
        detail: `Antigravity wants to run: ${commandLine.slice(0, 120)}`,
        debug: { facts: { kind: need.kind, job } },
      });
    }, 'Antigravity');
    this.agyCardJobs.delete(requestId);
    this.broadcast({ type: 'permission_resolved', id: requestId, reply });
    const approved = reply !== 'reject';
    activityLog.update(`perm-${requestId}`, { status: approved ? 'ok' : 'failed', detail: `${approved ? 'Approved' : 'Not approved'}: ${commandLine.slice(0, 120)}` });
    if (reply === 'reject' && Date.now() - startedAt >= APPROVAL_TIMEOUT_MS - 1000) return 'timeout';
    return reply;
  }

  /** A connector-broker card with its job, for a window that joins while it waits. */
  private connectorCard(r: YuriApprovalRequest): YuriApprovalRequest {
    const agy = this.agyCardJobs.get(r.id);
    if (agy) return withAgyJob(r, jobManager.list().find((j) => j.id === agy));
    const claude = this.claudeCardJobs.get(r.id);
    if (claude) return withClaudeJob(r, jobManager.list().find((j) => j.id === claude));
    return withCallerSession(r, this.connCardSessions.get(r.id), jobManager.list());
  }

  /**
   * One of her Claude Code jobs needs permission (its --permission-prompt-tool is the endpoint's
   * approval_prompt): a card on the connector broker, as for agy, since background jobs outlive the
   * voice session and closeSession() resets `approvals`. Once-only: "Always" allows this one prompt.
   * The job id is the X-Yuri-Job hint — it only labels the card.
   */
  private async askClaudeApproval(r: ClaudeApproveRequest): Promise<ClaudeApproveResult> {
    if (noWindowReply(this.clients.size)) return claudeApprovalOutcome('no_window', false);
    const planned = claudeApprovalNeed(r.toolName, r.input);
    // Too long to show in full: refused, since an allow would approve text the user never saw.
    if (!planned.ok) return { allow: false, message: planned.message };
    const need = planned.need;
    const job = claudeJobForHint(r.jobHint, jobManager.list());
    const who = job ? `claude job ${job.id.replace(/^job_/, '').slice(0, 4)}` : 'A Claude Code job';
    const startedAt = Date.now();
    let requestId = '';
    const reply = await this.connectorApprovals.request(need, (req) => {
      requestId = req.id;
      if (job) this.claudeCardJobs.set(req.id, job.id);
      const card = withClaudeJob(req, job);
      this.broadcast({ type: 'permission_request', request: card });
      activityLog.record({
        kind: 'job', status: 'running', title: 'approval needed', refId: `perm-${req.id}`,
        detail: `${who} ${need.action}: ${need.target.slice(0, 120)}`,
        debug: { facts: { kind: need.kind, tool: r.toolName, ...(job ? { job: job.id, task: job.task } : {}) } },
      });
      // The job is stalled until someone answers; say so once, out loud (once per burst).
      this.announceApproval(card, { who, action: need.action, target: need.target, speak: true });
    }, 'Claude Code', r.signal);
    this.claudeCardJobs.delete(requestId);
    // The job went away (killed, connection closed) while the card was up: withdraw it as expired.
    if (r.signal?.aborted) {
      if (requestId) {
        this.broadcast({ type: 'permission_resolved', id: requestId, reply: 'expired' });
        activityLog.update(`perm-${requestId}`, { status: 'failed', detail: `Withdrawn — the job stopped: ${need.target.slice(0, 120)}` });
      }
      return { allow: false, message: 'The request was withdrawn.' };
    }
    this.broadcast({ type: 'permission_resolved', id: requestId, reply });
    const approved = reply !== 'reject';
    activityLog.update(`perm-${requestId}`, { status: approved ? 'ok' : 'failed', detail: `${approved ? 'Approved' : 'Not approved'}: ${need.target.slice(0, 120)}` });
    return claudeApprovalOutcome(reply, reply === 'reject' && Date.now() - startedAt >= APPROVAL_TIMEOUT_MS - 1000);
  }

  private handleConnectorMessage(ws: WebSocket, msg: ConnectorMessage): void {
    const hub = this.connectorHub;
    const replyTo = (m: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    if (!hub) {
      if (msg.type === 'connector_add_custom' || msg.type === 'connector_update_custom') replyTo({ type: 'connector_custom_result', ok: false, errors: ['Integrations are unavailable in this run.'] });
      return;
    }
    const fail = (id: string, title: string) => (err: unknown) =>
      this.reportConnectorError(id, title, err instanceof Error ? err.message.slice(0, 300) : 'Unknown error');
    switch (msg.type) {
      case 'connector_connect':
        // Not awaited: sign-in can take minutes. The hub sets the status (broadcast via
        // onChange) and reports its own failures; its error text never carries `fields`.
        hub.connect(msg.id, msg.fields).catch(() => {});
        break;
      case 'connector_disconnect':
        hub.disconnect(msg.id).catch(fail(msg.id, 'Integration could not be disconnected'));
        break;
      case 'connector_add_custom': {
        let r: { ok: true } | { ok: false; errors: string[] };
        try { r = hub.addCustom(msg.manifest); } catch (err) { r = { ok: false, errors: [err instanceof Error ? err.message : String(err)] }; }
        replyTo(r.ok ? { type: 'connector_custom_result', ok: true } : { type: 'connector_custom_result', ok: false, errors: r.errors });
        break;
      }
      case 'connector_update_custom': {
        let r: { ok: true } | { ok: false; errors: string[] };
        try { r = hub.updateCustom(msg.id, msg.manifest); } catch (err) { r = { ok: false, errors: [err instanceof Error ? err.message : String(err)] }; }
        replyTo(r.ok ? { type: 'connector_custom_result', ok: true } : { type: 'connector_custom_result', ok: false, errors: r.errors });
        break;
      }
      case 'connector_remove_custom':
        hub.removeCustom(msg.id).catch(fail(msg.id, 'Custom integration could not be removed'));
        break;
      case 'connector_tool_mode':
        hub.setToolMode(msg.id, msg.tool, msg.mode);
        break;
    }
  }

  /**
   * Open one of Yuri's opencode sessions in a new iTerm tab with her pinned binary. The tab only
   * types `/bin/sh '<script>'`; that script (brain/open-terminal.ts) reads the server password from
   * a 0600 temp file, deletes it, and `exec`s opencode — so the password is never in the command
   * text (iTerm shows it, `ps` lists argv), the tab's own shell, or a log. Not gated by
   * `typeIntoITerm`: this launches Yuri's own work rather than typing into the user's session.
   */
  private async handleBrainOpenTerminal(payload: any, reply: (m: Record<string, unknown>) => void): Promise<void> {
    const result = (ok: boolean, error?: string) => reply({ type: 'brain_open_terminal_result', ok, ...(error ? { error } : {}) });
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return result(false, 'No session to open.');
    const directory = typeof payload?.directory === 'string' && path.isAbsolute(payload.directory)
      ? payload.directory
      : path.join(os.homedir(), '.yuri', 'workspace');
    try {
      // Another brain's session opens with that brain's own command; opencode's below keeps its
      // own errors (the adapter's null would lose them).
      const owner = brain.ownerOf(sessionId);
      if (owner && owner.id !== 'opencode') {
        const cmd = await owner.openInTerminalCommand(sessionId, directory);
        // A CLI brain's resume line holds no secret (no server password to hide) and needs no env:
        // the tab only types the command, so one that needed env would open without it — refused.
        if (!cmd || Object.keys(cmd.env).length) return result(false, "I can't open that session in a terminal.");
        const r = await this.iterm.openTab(directory, cmd.command);
        if (r === 'ok') return result(true);
        return result(false, r === 'denied' ? DENIED_MSG : "I couldn't open a new tab.");
      }
      // Starts the server if it is not up (it is, whenever a session exists).
      if (!(await opencodeBrain.ensureServer())) return result(false, "Yuri's opencode isn't running.");
      const { command, env } = opencodeBrain.openInTerminalCommand(sessionId, directory);
      const r = await openInTerminalTab(
        { openTab: (cwd, line) => this.iterm.openTab(cwd, line) },
        { command, password: env.OPENCODE_PASSWORD, directory },
      );
      if (r === 'ok') return result(true);
      return result(false, r === 'denied' ? DENIED_MSG : "I couldn't open a new tab.");
    } catch (err) {
      return result(false, err instanceof Error ? err.message : String(err));
    }
  }

  private async handleOpenOpencode(ws: WebSocket, payload: any): Promise<void> {
    const reply = (m: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    const access = await opencodeBrain.webAccess().catch(() => null);
    if (!access) {
      activityLog.record({
        kind: 'error', status: 'failed', title: 'opencode window unavailable',
        detail: "Yuri's opencode server isn't running, so there is nothing to open. Check Tools → Thinker.",
        debug: { facts: { thinker: opencodeBrain.status.state } },
      });
      reply({ type: 'opencode_web', ok: false });
      return;
    }
    // v2's deep link names the server, not the folder (`payload.directory` is no longer needed).
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined;
    reply({ type: 'opencode_web', ok: true, ...access, path: opencodeWebPath(access.url, sessionId) });
  }

  /** The agents settings for the UI, with the registry so a newly added agent
   *  shows up in Settings without a UI change. */
  private agentsConfigMessage(): Record<string, unknown> {
    return { type: 'agents_config', agents: this.config.agents ?? {}, known: KNOWN_AGENTS };
  }

  /** Apply + persist a Background agents change, and tell Yuri at once — her
   *  prompt and tool list are fixed for the session, so without this she would
   *  keep offering a disabled agent until the next reconnect. */
  private handleUpdateAgents(incoming: unknown, session: any): void {
    const { agents, rejected } = applyAgentsUpdate(this.config.agents, incoming);
    this.config.agents = agents;
    try { this.saveConfig(); } catch (err) { console.error('[YURI:daemon] Failed to persist agents config:', err); }
    this.toolAgent.refreshAgentTool();
    this.broadcast(this.agentsConfigMessage());
    if (rejected.length) {
      activityLog.record({
        kind: 'error', status: 'failed', title: 'agents · model rejected',
        detail: `Not a valid model name: ${rejected.join(', ')}. Kept the previous model.`,
        debug: { facts: { rejected: rejected.join(', ') } },
      });
    }
    activityLog.record({
      kind: 'system', status: 'ok', title: 'agents · updated',
      detail: KNOWN_AGENTS.map((a) => `${a.id} ${agents[a.id]?.enabled ? 'on' : 'off'}${agents[a.id]?.model ? ` (${agents[a.id]!.model})` : ''}`).join(' · '),
    });
    if (session) {
      try {
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: `[System] The user changed which background agents you may use. This replaces what you were told before:
${agentsPromptBlock(agents)}` }] }],
          turnComplete: false,
        });
      } catch (e) {
        console.error('[YURI:daemon] Failed to tell the live session about agents:', e);
      }
    }
  }

  /** Apply + persist a UI/voice-driven model switch, rebroadcast, and inform the live session. */
  private handleUpdateModels(ws: WebSocket, incoming: Partial<ModelsConfig> | undefined, session: any): void {
    if (!incoming) return;
    const current = this.currentModelsConfig();
    const merged: ModelsConfig = {
      provider: incoming.provider ?? current.provider,
      primaryModel: incoming.primaryModel ?? current.primaryModel,
    };
    const invalid = this.validateModelsSelection(merged.provider, merged.primaryModel);
    if (invalid) {
      console.warn(`[YURI:daemon] Rejected model switch: ${invalid}`);
      // Surface via the activity log (toast + modal, §7) — NOT a {type:'error'} which would
      // disconnect the session. Re-send the current config so the UI reverts its selection.
      activityLog.record({ kind: 'error', title: 'models · rejected', status: 'failed', detail: invalid });
      this.send(ws, { type: 'models_config', config: current });
      return;
    }
    this.applyModelsDto(merged);
    try {
      this.saveConfig();
    } catch (err) {
      console.error('[YURI:daemon] Failed to persist model config:', err);
    }
    this.applyModelSwitch();
    this.send(ws, { type: 'models_config', config: merged });
    activityLog.record({
      kind: 'system', title: 'models · switched', status: 'ok',
      detail: `${merged.provider} · ${merged.primaryModel}`,
    });
    if (session) {
      try {
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: `[System] Your model configuration changed — provider: ${merged.provider}, primary model: ${merged.primaryModel}. Voice and embeddings still use Gemini.` }] }],
          turnComplete: true,
        });
      } catch (e) {
        console.error('[YURI:daemon] Failed to notify live session of model change:', e);
      }
    }
  }

  /** List selectable text models per provider (Gemini is the only one). */
  private async fetchAvailableModels(): Promise<{ gemini: string[] }> {
    const gemini = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'];
    return { gemini };
  }

  private async handleGetAvailableModels(ws: WebSocket): Promise<void> {
    this.send(ws, { type: 'available_models', models: await this.fetchAvailableModels() });
  }

  /** Embed text via the Gemini key pool (rotates keys on 429). Returns null when all exhausted. */
  private async pooledEmbed(text: string): Promise<Float32Array | null> {
    const models = this.modelGroups().embeddings;
    for (;;) {
      const choice = this.keyPool.pick(models);
      if (!choice) return null; // exhausted → recall falls back to keyword search
      const cacheKey = `${choice.keyIndex}:${choice.model}`;
      let emb = this.embedders.get(cacheKey);
      if (!emb) {
        emb = createGeminiEmbedder(this.keyPool.keyAt(choice.keyIndex), choice.model);
        this.embedders.set(cacheKey, emb);
      }
      try {
        const vec = await emb.embed(text);
        if (vec) this.usageMeter.record('gemini', choice.model, {}, 'embeddings');
        return vec;
      } catch (err: any) {
        const m = err?.message || String(err);
        if (/RESOURCE_EXHAUSTED|429/i.test(m)) { this.noteKeyQuota(choice.keyIndex, choice.model, m); continue; }
        console.error('[YURI:daemon] pooledEmbed error:', m);
        return null;
      }
    }
  }

  /** TextProvider for memory/profiles — self-records usage; rotates the Gemini key×model pool. */
  private resolveTextProvider(): { provider: TextProvider; model: string } {
    return { provider: { id: 'text', generateStructured: (req) => this.textGenerate(req) }, model: '' };
  }

  /**
   * Generate structured text for memory/profiles over the Gemini key×model text pool
   * (rotating on 429). Throws RESOURCE_EXHAUSTED once every key/model is spent — memory
   * extraction fails soft on that. Self-records usage under the actual model used.
   */
  private async textGenerate(req: StructuredRequest): Promise<StructuredResult> {
    const models = this.modelGroups().text;
    // Models overloaded for THIS request: a 503 is about the model, not the key or
    // its quota, so move to the next text model now instead of failing the call.
    const busy = new Set<string>();
    for (;;) {
      const choice = this.keyPool.pick(models.filter((m) => !busy.has(m)));
      if (!choice) {
        if (busy.size) throw new Error(`UNAVAILABLE: every Gemini text model is overloaded right now (${[...busy].join(', ')})`);
        throw new Error('RESOURCE_EXHAUSTED: Gemini text pool exhausted');
      }
      try {
        const response = await this.clientForKey(choice.keyIndex).models.generateContent({
          model: choice.model,
          contents: [{ role: 'user', parts: requestContents(req) }],
          config: { responseMimeType: 'application/json', responseSchema: req.schema, temperature: req.temperature ?? 0.2 },
        });
        this.usageMeter.record('gemini', choice.model, this.tokensOf(response), 'memory');
        const raw = response.text ?? '';
        let data: any = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        return { data, raw, usage: { tokensIn: this.tokensOf(response).tokensIn, tokensOut: this.tokensOf(response).tokensOut } };
      } catch (err: any) {
        const m = err?.message || String(err);
        if (/RESOURCE_EXHAUSTED|429/i.test(m)) { this.noteKeyQuota(choice.keyIndex, choice.model, m); continue; }
        if (isOverloaded(err)) {
          console.warn(`[YURI:daemon] ${choice.model} is overloaded (503) — trying the next text model`);
          busy.add(choice.model);
          continue;
        }
        throw err;
      }
    }
  }

  /** Today's full usage picture: locally-counted models + cooldown + key-pool health. */
  private buildUsageSnapshot(): UsageSnapshot {
    const snap = this.usageMeter.snapshot({ cooldownUntil: this.gateCooldownUntil() });
    return { ...snap, geminiKeys: this.geminiKeysHealth() };
  }

  private maskKey(k: string): string {
    if (!k) return '—';
    return k.length <= 8 ? `…${k.slice(-4)}` : `${k.slice(0, 4)}…${k.slice(-4)}`;
  }

  /** Masked per-key health for the UI (which models are cooling on each account). */
  private geminiKeysHealth(): GeminiKeyHealth[] {
    return this.keyPool.health().map((h) => ({
      index: h.index,
      masked: this.maskKey(this.keyPool.keyAt(h.index)),
      primary: false, // all keys are equal pool entries now (dashboard-managed)
      coolingModels: Object.keys(h.coolingModels),
    }));
  }

  /** Rebuild the key pool after the key list changes (UI add/remove) and drop cached clients. */
  private rebuildKeyPool(): void {
    this.keyPool = new GeminiKeyPool(this.geminiKeys());
    this.geminiClients.clear();
    this.embedders.clear();
    // Setup watches this: adding the first key is what ends a fresh install's
    // gate, and removing the last one puts it back.
    this.broadcast({ type: 'setup_status', status: this.setupStatus() });
  }

  private sessionInputs() {
    return {
      voiceClients: this.voiceClients.size,
      hasKey: this.keyPool.keyCount > 0,
      active: !!this.activeSession,
      starting: this.sessionStarting,
      reconnecting: this.reconnecting,
    };
  }

  private beginSession(ws: WebSocket): void {
    this.sessionStarting = true;
    void this.connectLiveSession(ws).finally(() => {
      this.sessionStarting = false;
      // Everyone who wanted voice left (or pressed Disconnect) while it was
      // starting: closing then saw no session, so close the one that just opened.
      this.endSessionIfUnowned();
      // A goAway/close that landed during the tail of the start was held back
      // (reconnecting then would have opened a second session) — run it now.
      const held = this.heldReconnectReason;
      this.heldReconnectReason = null;
      if (shouldRunHeldReconnect({ held, active: !!this.activeSession, voiceClients: this.voiceClients.size })) void this.reconnectLiveSession(held!);
    });
  }

  /** `start_session`: this window wants voice. Joins the shared session, starting it if needed. */
  private handleStartSession(ws: WebSocket): void {
    if (this.keyPool.keyCount === 0) {
      // The setup gate normally prevents this; if it happens anyway, say so
      // rather than leaving the window showing "connected" to nothing. Refused
      // before it joins, so primary is not moved onto a window with no voice.
      this.send(ws, { type: 'error', message: 'No Gemini API key configured' });
      this.broadcast({ type: 'session', active: false });
      return;
    }
    this.voiceClients.add(ws);
    this.rebindPrimaryToVoice();
    if (shouldStartSession(this.sessionInputs())) this.beginSession(ws);
  }

  /** `stop_session`: this window no longer wants voice. Its data link stays open. */
  private handleStopSession(ws: WebSocket): void {
    this.voiceClients.delete(ws);
    this.rebindPrimaryToVoice();
    this.endSessionIfUnowned();
  }

  /**
   * Keep audio ownership on a window that has voice on. Utterances are taken only
   * from the primary and her voice is sent only to it, so a voice-off primary
   * (e.g. the hidden tray, which can win focus when both links open at launch)
   * would leave her deaf and mute.
   */
  /** Apply a claim_session deferred during a turn, re-validated against the voice clients now. */
  private applyPendingClaim(): void {
    const c = this.pendingClaimant;
    if (!c) return;
    this.pendingClaimant = null;
    if (!this.clients.has(c)) return;
    const next = primaryAfterClaim(c, this.primaryClient, [...this.voiceClients]);
    if (next === this.primaryClient) return;
    this.primaryClient = next;
    this.broadcastRoles();
  }

  private rebindPrimaryToVoice(): void {
    const next = primaryAfterVoiceChange(this.primaryClient, [...this.voiceClients]);
    if (next === this.primaryClient) return;
    this.primaryClient = next;
    this.broadcastRoles();
  }

  /**
   * A reconnect gave up (quota, repeated mid-turn drops, too many failures):
   * finalize and fully close, so a later start_session starts a fresh session
   * instead of joining the dead one, and tell every window to stop its voice.
   */
  private abandonSession(): void {
    void this.finalizeSession();
    this.closeSession();
    this.broadcast({ type: 'session', active: false });
  }

  /** Finalize the conversation and close the Live session once no window wants voice. */
  private endSessionIfUnowned(): void {
    // 'defer' mid-start or mid-reconnect: closing now would be overwritten when
    // the attempt lands. beginSession / reconnectLiveSession re-check when it does.
    if (endSessionAction({
      voiceClients: this.voiceClients.size,
      active: !!this.activeSession,
      hasConversation: this.sessionOpen,
      starting: this.sessionStarting,
      reconnecting: this.reconnecting,
    }) !== 'end') return;
    void this.finalizeSession();
    this.closeSession();
  }

  /** Add a Gemini account key to the pool (persisted to config.json), then rebroadcast health. */
  private handleAddGeminiKey(ws: WebSocket, key: unknown): void {
    const k = typeof key === 'string' ? key.trim() : '';
    if (!k || this.config.ai.gemini.keys.includes(k)) return; // empty or dupe
    this.config.ai.gemini.keys = [...this.config.ai.gemini.keys, k];
    try { this.saveConfig(); } catch (e) { console.error('[YURI:daemon] persist keys failed:', e); }
    this.rebuildKeyPool();
    activityLog.record({ kind: 'system', title: 'gemini · account added', status: 'ok', detail: `${this.keyPool.keyCount} accounts in rotation` });
    this.send(ws, { type: 'usage_snapshot', snapshot: this.buildUsageSnapshot() });
    // No session is started here: one starts only on start_session, and a
    // start_session without a key is refused (the window is not kept as a voice
    // client), so there is never a voice window waiting for this key.
  }

  /** Remove a Gemini key from the pool by index. */
  private handleRemoveGeminiKey(ws: WebSocket, index: unknown): void {
    const idx = Number(index);
    const keys = this.config.ai.gemini.keys;
    if (!Number.isInteger(idx) || idx < 0 || idx >= keys.length) return;
    this.config.ai.gemini.keys = keys.filter((_, i) => i !== idx);
    try { this.saveConfig(); } catch (e) { console.error('[YURI:daemon] persist keys failed:', e); }
    this.rebuildKeyPool();
    activityLog.record({ kind: 'system', title: 'gemini · account removed', status: 'ok', detail: `${this.keyPool.keyCount} accounts in rotation` });
    this.send(ws, { type: 'usage_snapshot', snapshot: this.buildUsageSnapshot() });
  }

  private readYuriFile(name: string): string | undefined {
    try {
      const p = path.join(os.homedir(), '.yuri', name);
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, 'utf-8');
      }
    } catch (err) {
      console.error(`[YURI:daemon] Failed to read ~/.yuri/${name}:`, err);
    }
    return undefined;
  }

  private async connectLiveSession(ws: WebSocket, opts: { resumeHandle?: string } = {}): Promise<void> {
    if (this.keyPool.keyCount === 0) {
      this.send(ws, { type: 'error', message: 'No Gemini API key configured' });
      this.broadcast({ type: 'session', active: false });
      return;
    }

    // Pick a healthy key from the pool for the voice model (Live RPD is effectively unlimited,
    // so this rarely rotates, but it uses a non-cooling account when one is available).
    const voiceModels = this.voiceModels();
    const voiceModel = voiceModels[0];
    const voicePick = this.keyPool.pick(voiceModels) ?? { keyIndex: 0, model: voiceModel };
    const ai = this.clientForKey(voicePick.keyIndex);

    const basePrompt = this.config.voice?.systemPrompt ||
      "Your name is Yuri. You are a young, confident, witty, and charming female AI assistant. " +
      "You are friendly, highly supportive, and conversational. Keep responses concise.";

    const toolDeclarations = toolsForModel(voiceModel, this.toolAgent.getToolDeclarations());

    // Load layered personality files (identity/policy/playbook) and user profile.
    const identity = this.readYuriFile('identity.md');
    const policy = this.readYuriFile('policy.md');
    const playbook = this.readYuriFile('playbook.md');
    const userProfile = this.readYuriFile('user.md');

    // On a fresh session, start a new persisted conversation and reset engagement/speaker
    // state (always start DISENGAGED — the app may open without a wake summon). On a
    // transparent RECONNECT (resumeHandle set) we keep the conversation and engagement
    // window so the long session continues seamlessly where it left off.
    this.userTurnBuffer = '';
    this.modelTurnBuffer = '';
    if (!opts.resumeHandle) {
      // No new conversation per session: everything continues in `main`.
      this.sessionOpen = true;
      this.engagedUntilMs = 0;
      this.engagedPersonId = undefined;
      this.currentPerson = undefined;
      this.pendingUserPersonId = null;
      this.sessionSpeakerIds = new Set();
      this.turnSpeakers.clear();
      this.lastVoice = undefined;
      this.lastVideoFrame = null;
      this.inflightThinks.clear();
      this.thinkRelay.reset();
      this.sharedRecallIds = new Set();
      this.selfEchoUntilMs = 0;
      this.lastExchangeAt = 0;
      this.dndUntilMs = 0;
    }
    configureRecall({
      conversationStore: this.conversationStore,
      getConversationId: () => this.currentConversationId,
      embed: (t) => this.pooledEmbed(t),
    });

    // Federated memory: preferences + open tasks/jobs injected directly into context.
    const activeMemory = buildActiveMemoryBlock(persistentMemory.getMemories());
    // The one thread so far, plus the "where we left off" note, so the user never re-explains.
    let soFar: { text: string; inContextSince: number | null; inContextIds: Set<string> };
    try {
      soFar = this.conversationSoFar();
    } catch (err) {
      // A broken thread read must not stop the session; she starts without the block and recall
      // treats nothing as already in context.
      console.error('[YURI:daemon] Building the conversation so far failed:', err);
      activityLog.record({ kind: 'error', status: 'failed', title: 'memory · context unavailable', detail: (err as Error).message });
      soFar = { text: '', inContextSince: null, inContextIds: new Set() };
    }
    if (!opts.resumeHandle) {
      this.recallFloorTs = soFar.inContextSince ?? Date.now();
      this.recallInContextIds = soFar.inContextIds;
    }
    const recentWork = buildRecentWorkBlock(this.workLog.recent(5));

    // MCP status (for logging/activity; MCP tools appear in the capability map below).
    const mcpServers = this.mcpManager.getStatus();
    const connectedMcpServers = mcpServers.filter(s => s.status === 'connected');
    if (connectedMcpServers.length > 0) {
      console.log(`[YURI:daemon] Connected MCP servers: ${connectedMcpServers.map(s => s.name).join(', ')}`);
    }

    const loadedFiles = ['identity.md', 'policy.md', 'playbook.md', 'user.md']
      .filter((_, i) => [identity, policy, playbook, userProfile][i] !== undefined);
    console.log(`[YURI:daemon] Loaded personality files: ${loadedFiles.join(', ') || 'none'}`);

    // Live capability map from the ACTUAL registry (incl. MCP tools registered as
    // 'mcp:<server>'), so Yuri knows exactly what she can do this session.
    // In harness mode (H1b), omit descriptions to reduce prompt size (they ride declarations).
    const capabilityMap = buildCapabilityBlock(this.toolAgent.getRegistry().list(), {
      compact: isHarnessEnabled(this.config.ai),
    });

    const projectDirs = buildProjectDirsBlock(this.config.projectDirs || []);
    // The project worked in most recently (if lately) rides along in her prompt.
    const recentProject = this.projectStore.mostRecent(DaemonServer.ACTIVE_PROJECT_WINDOW_MS);
    this.activeProjectSlug = recentProject?.slug;
    // Set here, not at conversation start: the slug is only resolved at connect.
    if (this.activeProjectSlug) this.vaultIndex.linkDayProject(localDayKey(Date.now()), this.activeProjectSlug);
    try { this.vault.rescan(); } catch (err) { this.reportVaultError(err); }
    let activeProject = '';
    // A broken vault must not stop the session from starting; she just goes without the block.
    try { activeProject = recentProject ? this.projectMemory.projectBlock(recentProject) : ''; } catch (err) { this.reportVaultError(err); }
    const modelsContext = buildModelsBlock(this.currentModelsConfig().primaryModel);

    // The block carries the current state, so remember its signature: only a later change is announced.
    const connectorsInput = connectorsPromptInput(this.connectorHub?.views() ?? []);
    // A resumed session keeps the context it was first given, so keep what it was last told (a change
    // made during the reconnect is then announced once it is active); a fresh one carries this block.
    if (!(opts.resumeHandle && this.connectorsToldSig !== null)) this.connectorsToldSig = connectorsSignature(connectorsInput);
    const systemInstruction = buildSystemInstruction({
      basePrompt,
      identity,
      policy,
      capabilityMap,
      orchestrationPlaybook: ORCHESTRATION_PLAYBOOK,
      playbook,
      userProfile,
      activeMemory,
      projectDirs,
      modelsContext,
      agentsContext: agentsPromptBlock(this.config.agents),
      specialistsContext: rosterBlock(this.specialists.enabled()),
      connectorsContext: connectorsPromptBlock(connectorsInput),
      voiceMode: buildVoiceModeBlock(this.publicEngagementConfig()),
      conversationSoFar: soFar.text,
      aroundYou: this.aroundYouText(),
      lessons: this.lessonsText(),
      activeProject,
      recentWork,
    });
    console.log(`[YURI:daemon] System instruction assembled (${systemInstruction.length} chars, ${this.toolAgent.getRegistry().list().length} tools mapped)`);
    // Built from the thread as it was; a day compacted now shows in the next session. Planned on a
    // later tick and never awaited — connecting must not wait on it.
    if (!opts.resumeHandle) setImmediate(() => this.compactor.run('session'));

    const continuous = isContinuousGate(this.config.engagement);

    try {
      this.send(ws, { type: 'status', state: 'connecting' });

      // Identity holder so onclose can tell an unexpected drop (still the active session)
      // from a deliberate close/reconnect (active session already swapped or nulled).
      let liveSession: any = null;
      const session = await ai.live.connect({
        model: voiceModel,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: this.config.voice?.voiceName || 'Kore' },
            },
            // Lock the output language so the model can't switch languages mid-response.
            languageCode: this.config.voice?.language || 'gu-IN',
          },
          systemInstruction,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          // Gated modes: Gemini's automatic VAD is OFF — the daemon decides which
          // utterances become answered turns via manual activityStart/End.
          // Continuous mode (the user's explicit choice): VAD ON, the mic streams
          // straight in and Gemini takes turns itself. The renderer still holds the
          // mic while she plays through speakers, so she does not hear herself.
          realtimeInputConfig: { automaticActivityDetection: { disabled: !continuous } },
          tools: toolDeclarations.length > 0 ? [{ functionDeclarations: toolDeclarations }] : undefined,
          // Keep long sessions alive: compress context so we don't hit the window cap,
          // and request resumption handles so we can transparently reconnect on goAway/drop.
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: opts.resumeHandle ? { handle: opts.resumeHandle } : {},
        },
        callbacks: {
          onmessage: (msg: any) => {
            try {
              const audioChunk = msg.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
              // Barged in on: the rest of the cut turn is not played. (Gemini keeps
              // generating it until the user's own turn reaches it.)
              if (audioChunk && !this.bargeInHold) {
                // She's speaking now → hold any background injections until this turn ends.
                this.speechGate?.noteTurnStart();
                this.thinking.answered();
                this.droppedTurns.noteAnswered();
                // Voice plays only in the focused window (avoids double playback across windows).
                this.sendToPrimary({ type: 'audio', data: audioChunk });
              }

              if (msg.serverContent?.interrupted) {
                this.bargeInHold = false;
                this.speechGate?.noteInterrupted();
                this.applyPendingClaim();
                this.thinking.cancel();
                this.send(ws, { type: 'interrupted' });
              }

              const modelText = msg.serverContent?.outputTranscription?.text;
              if (modelText) {
                this.modelTurnBuffer += modelText;
                this.send(ws, { type: 'model_transcription', text: modelText });
              }

              const userText = msg.serverContent?.inputTranscription?.text;
              if (userText) {
                // Continuous: the user is speaking — arm a waiting routine result from here. The
                // utterance can arrive after her reply has begun and be dropped as self-echo.
                if (this.liveContinuous && this.dndUntilMs <= Date.now()) this.routineHandoff.onUserSpeech();
                if (!this.userTurnBuffer) this.userTurnStartedAt = Date.now();
                this.thinkRelay.noteInput(Date.now());
                this.userTurnBuffer += userText;
                this.send(ws, { type: 'user_transcription', text: userText });
              }

              if (msg.serverContent?.turnComplete) {
                // Turn finished → release the next held injection (if any), in order.
                this.speechGate?.noteTurnComplete();
                this.applyPendingClaim();
                this.agentPlugins.queue.pump();
                // Continuous mode: a routine result armed by the user's last utterance goes now.
                this.routineHandoff.onTurnComplete();
                this.thinking.cancel();
                // Keep ignoring mic input briefly: the tail of her speech is still
                // travelling speaker→mic and would otherwise look like a new utterance.
                // Not after a barge-in — the mic then holds the user, mid-sentence.
                this.selfEchoUntilMs = this.bargeInHold ? 0 : Date.now() + echoTailMs(this.headphones);
                this.bargeInHold = false;
                // She has confirmed a voice mode switch out loud — now apply it.
                if (this.modeReconnectPending) setTimeout(() => this.runModeReconnect(), 300);
                void this.flushTurn();
                this.send(ws, { type: 'status', state: 'done' });
              }

              if (msg.toolCall?.functionCalls) {
                for (const fCall of msg.toolCall.functionCalls) {
                  console.log(`[YURI:daemon] Tool call: ${fCall.name}`);
                  this.handleToolCall(ws, session, fCall);
                }
              }

              // Stash the latest resumable handle so a reconnect restores context.
              const resume = msg.sessionResumptionUpdate;
              if (resume?.resumable && resume.newHandle) {
                this.sessionResumptionHandle = { value: resume.newHandle, model: voiceModel };
              }

              // Server is about to drop us → reconnect proactively (transparent to the user).
              if (msg.goAway) {
                console.warn(`[YURI:daemon] Live goAway (timeLeft=${msg.goAway.timeLeft ?? '?'}) — reconnecting`);
                void this.reconnectLiveSession('goAway');
              }
            } catch (err) {
              console.error('[YURI:daemon] Error parsing Live message:', err);
            }
          },
          onerror: (e: any) => {
            console.error('[YURI:daemon] Live session error:', e?.message ?? e);
          },
          onclose: (e: any) => {
            // Only an UNEXPECTED drop (this is still the active session) triggers a reconnect;
            // deliberate closes null/swap activeSession first, so this guard short-circuits them.
            if (liveSession && this.activeSession === liveSession) {
              const why = String(e?.reason ?? '');
              console.warn('[YURI:daemon] Live session closed unexpectedly:', why);
              // Died while the user was still waiting for an answer: that is a
              // failure they can hear (silence), so it must reach the toaster —
              // once per streak, since the breaker below ends the streak anyway.
              const midTurn = this.thinking.active;
              if (this.droppedTurns.noteClosed(midTurn) === 1 && midTurn) {
                activityLog.record({
                  kind: 'error', status: 'failed', title: 'Voice session dropped',
                  detail: `Gemini closed the session before Yuri could answer (${why || 'no reason given'}). Reconnecting…`,
                  debug: {
                    error: `WebSocket close ${e?.code ?? '?'}: ${why || '(no reason)'}`,
                    facts: { model: voiceModel, 'close code': e?.code ?? '', 'mid-turn drops': this.droppedTurns.count, 'resume handle': !!this.sessionResumptionHandle },
                  },
                });
              }
              // Pass the reason through — reconnectLiveSession uses it to drop a stale
              // resumption handle ("Precondition check failed") and to stop entirely on quota.
              void this.reconnectLiveSession(`closed: ${why}`);
            }
          },
        },
      });
      liveSession = session;

      this.activeSession = session;
      // A change while connecting was missed (no active session); the signature dedupe makes this a no-op otherwise.
      this.scheduleConnectorsNotice();
      this.liveContinuous = continuous;
      this.bargeInHold = false;
      // Speech serializer for this session: anything injected (job/task updates, think
      // results) goes through the gate so Yuri finishes her current turn first.
      this.speechGate = new SpeechGate((text: string) => {
        if (isThinkNote(text)) this.thinkRelay.noteRelay(Date.now());
        else this.thinkRelay.noteInput(Date.now());
        try {
          session.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true });
        } catch (e) { console.error('[YURI:daemon] speech inject failed:', e); }
      });
      // Voice is up: an agent's waiting question can now be asked aloud instead of as a card.
      this.agentPlugins.queue.pump();
      // Count each Live voice session as one request against its (separate) bucket.
      this.usageMeter.record('gemini', voiceModel, {}, 'voice');
      const { getTaskScheduler } = await import('./tasks/task-scheduler');
      try {
        getTaskScheduler().setSpeakBridge((text: string) => this.speechGate?.submit(text));
        getTaskScheduler().setNotifyBridge((title, body) => this.sendToPrimary({ type: 'notify', title, body }));
      } catch { /* scheduler not ready yet */ }
      console.log('[YURI:daemon] Gemini Live session established');
      this.send(ws, { type: 'status', state: 'listening' });
      this.broadcast({ type: 'session', active: true });

      // Session lifecycle events so the Activity Log reflects what's happening
      // even before any tool fires.
      activityLog.record({ kind: 'system', title: 'session · live', status: 'ok', detail: 'Voice session connected — listening.' });
      if (connectedMcpServers.length > 0) {
        activityLog.record({
          kind: 'mcp', title: 'mcp · connected', status: 'ok',
          detail: connectedMcpServers.map((s) => s.name).join(', '),
        });
      }
    } catch (err: any) {
      const message = err?.message || String(err);
      console.error('[YURI:daemon] Live session failed:', message);
      if (/RESOURCE_EXHAUSTED|429/i.test(message)) {
        this.noteKeyQuota(voicePick.keyIndex, voiceModel, message);
      }
      this.send(ws, { type: 'error', message: `Gemini connection failed: ${message}` });
      // Every voice window stops its mic on this (and sends stop_session); the
      // data link stays up, so the pages keep working.
      this.broadcast({ type: 'session', active: false });
    }
  }

  /**
   * Transparently reconnects the Live session after a goAway or unexpected drop, resuming
   * from the latest handle so conversation context (and the engagement window) carry over.
   * The user shouldn't notice beyond a brief pause. No-op if nobody is connected.
   */
  private async reconnectLiveSession(reason: string): Promise<void> {
    // A start in flight will set its own session; reconnecting alongside it
    // would open a second one and orphan whichever lands first.
    if (this.reconnecting) return;
    if (this.sessionStarting) { this.heldReconnectReason = reason; return; }
    if (this.voiceClients.size === 0) return; // nobody wants voice — a fresh session starts on next start_session

    // A stale resumption handle makes Gemini reject the reconnect ("Precondition check
    // failed") — retrying with the SAME handle just loops. Drop it and go fresh.
    if (/precondition/i.test(reason)) {
      this.sessionResumptionHandle = null;
    }
    // Quota exhaustion won't recover by reconnecting; stop and tell the user.
    if (/quota|RESOURCE_EXHAUSTED|429/i.test(reason)) {
      console.error('[YURI:daemon] Live quota exhausted — not reconnecting.');
      activityLog.record({
        kind: 'error', status: 'failed', title: 'Voice quota exhausted',
        detail: 'The live voice model hit its quota. Reconnecting will not help — wait for the daily reset or enable billing.',
      });
      this.reconnectFailures = 0;
      this.abandonSession();
      return;
    }
    // Gemini keeps killing fresh sessions mid-turn. Every reconnect "succeeds",
    // so the bound below never sees a failure — this is the one that stops it.
    if (this.droppedTurns.tripped) {
      console.error(`[YURI:daemon] Live session died mid-turn ${this.droppedTurns.count}x in a row — not reconnecting.`);
      activityLog.record({
        kind: 'error', status: 'failed', title: 'Voice session keeps failing',
        detail: `Gemini ended ${this.droppedTurns.count} sessions in a row before Yuri could answer (${reason.replace(/^closed:\s*/, '') || 'no reason given'}). Stopped retrying — this is on Google's side or in what was sent, not your mic. Toggle the orb to try again.`,
        debug: { error: reason, facts: { 'consecutive mid-turn drops': this.droppedTurns.count } },
      });
      this.thinking.cancel();
      this.broadcast({ type: 'status', state: 'idle' });
      this.abandonSession();
      return;
    }
    // Bound the storm: back off, and give up after a few consecutive failures so we
    // don't re-inject the 40k system prompt over and over (which also made Yuri
    // repeat herself after every reconnect).
    if (this.reconnectFailures >= 4) {
      console.error(`[YURI:daemon] Giving up reconnecting after ${this.reconnectFailures} attempts.`);
      activityLog.record({
        kind: 'error', status: 'failed', title: 'Voice session lost',
        detail: 'Could not re-establish the live session after several tries. Toggle the orb to reconnect.',
      });
      this.reconnectFailures = 0;
      this.abandonSession();
      return;
    }

    this.reconnecting = true;
    if (this.reconnectFailures > 0) {
      const backoffMs = Math.min(1000 * 2 ** this.reconnectFailures, 15_000);
      console.log(`[YURI:daemon] Reconnect backoff ${backoffMs}ms (attempt ${this.reconnectFailures + 1})`);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
    // Everyone turned voice off during the backoff: don't open a session for
    // nobody — close the old one (and finalize) instead.
    if (this.voiceClients.size === 0) {
      this.reconnecting = false;
      this.endSessionIfUnowned();
      return;
    }
    const handle = handleForModel(this.sessionResumptionHandle, this.voiceModels()[0]);
    activityLog.record({
      kind: 'system', title: 'session · reconnect', status: 'info',
      detail: `${reason}${handle ? ' — resuming' : ' — fresh'}`,
    });
    try {
      // Drop the old session WITHOUT tripping its onclose→reconnect guard (null activeSession first).
      const old = this.activeSession;
      this.activeSession = null;
      // A question read aloud to the old session is lost with it: back to a card until the new one asks again.
      this.agentPlugins.queue.pump();
      if (this.speechGate) { this.speechGate.clear(); this.speechGate = null; }
      this.routineHandoff.reset();
      this.thinking.cancel();
      if (old) { try { old.close(); } catch { /* already gone */ } }

      const target = this.primaryClient ?? this.clients.values().next().value ?? null;
      if (target) await this.connectLiveSession(target, { resumeHandle: handle });
      this.reconnectFailures = 0; // recovered
    } catch (e: any) {
      this.reconnectFailures++;
      console.error('[YURI:daemon] Live reconnect failed:', e?.message ?? e);
      activityLog.record({
        kind: 'error', title: 'session · reconnect', status: 'failed',
        detail: String(e?.message ?? e).slice(0, 160),
        debug: { error: describeError(e), facts: { reason, attempt: this.reconnectFailures, resumed: !!handle } },
      });
    } finally {
      this.reconnecting = false;
      // The last voice window left mid-reconnect: don't keep the new session alive for nobody.
      this.endSessionIfUnowned();
    }
  }

  /**
   * Handles a standby "wake word" connection. Unlike a normal connection this opens NO
   * Gemini Live session — it only answers one-shot "did the user say Hey Yuri?" checks on
   * short audio clips the client streams when it detects speech. This keeps client CPU and
   * Gemini usage minimal (no continuous audio, no live session while idle).
   */
  private handleWakeConnection(ws: WebSocket, req: any): void {
    const url = new URL(req.url || '', `http://${req.headers.host}`);
    const wakeEnabled = url.searchParams.get('enabled') === 'true';
    
    if (!wakeEnabled) {
      console.log('[YURI:daemon] Wake-word connection rejected: wake word is disabled');
      ws.close(4003, 'Wake word disabled');
      return;
    }

    console.log('[YURI:daemon] Wake-word client connected');
    let busy = false;

    ws.on('message', async (data) => {
      try {
        const payload = JSON.parse(data.toString());
        if (payload.type !== 'wake_check' || !payload.data) return;
        // Drop overlapping checks rather than queueing them — keeps latency and cost low.
        if (busy) return;
        busy = true;
        try {
          const detected = await this.checkWakeWord(payload.data);
          this.send(ws, { type: 'wake_result', detected });
        } finally {
          busy = false;
        }
      } catch (err) {
        console.error('[YURI:daemon] Wake check failed:', err);
      }
    });

    ws.on('close', () => console.log('[YURI:daemon] Wake-word client disconnected'));
    ws.on('error', () => {});
  }

  /**
   * Asks Gemini (a cheap one-shot generateContent call, not the Live model) whether a short
   * audio clip contains the "Hey Yuri" wake phrase. Returns false on any error so a flaky
   * network never produces a false wake.
   */
  private async checkWakeWord(base64Pcm16: string): Promise<boolean> {
    if (this.keyPool.keyCount === 0) return false;
    const wavBase64 = pcm16ToWavBase64(base64Pcm16, 16000);
    const prompt =
      'You are a strict wake-word detector. The audio is a short microphone clip. ' +
      'Respond detected=true ONLY if the speaker clearly says the wake phrase "Hey Yuri" ' +
      '(also accept very close variants: "hey yuri", "ok yuri", "okay yuri", "hello yuri", "hi yuri", "wake up yuri"). ' +
      'If you are unsure, or it is background speech/noise, respond detected=false. ' +
      'Respond ONLY with JSON {"detected": boolean}.';
    const schema = { type: 'object', properties: { detected: { type: 'boolean' } }, required: ['detected'] };
    try {
      const { exhausted, data } = await this.gateCall(prompt, schema, wavBase64, 'wake');
      if (exhausted) return false; // every key/model spent → no false wake
      return data?.detected === true;
    } catch (err: any) {
      console.error('[YURI:daemon] Wake-word model error:', err?.message || err);
      return false;
    }
  }

  private async handleToolCall(ws: WebSocket, session: any, fCall: any): Promise<void> {
    const { name, args, id } = fCall;
    const isMacOSTool = !BROWSER_TOOLS.has(name);

    if (isMacOSTool) {
      const kind = name === 'think' ? 'think' : 'tool';
      // A platform call's arguments (mail bodies, messages) never reach the log or the feed.
      const shownArgs = loggableToolArgs(name, args);
      activityLog.record({
        kind, title: `${kind} · ${name}`, status: 'running', refId: id,
        detail: name === 'think' ? String((args?.task ?? '')).slice(0, 120) : undefined,
        // What she called it WITH — half of debugging a tool failure is seeing
        // that the arguments were wrong.
        debug: { facts: { tool: name, call: id, args: Object.keys(shownArgs).length ? JSON.stringify(shownArgs) : '' } },
      });
      const toolStart = Date.now();
      this.send(ws, { type: 'backend_tool_start', call: { id, name, args: shownArgs } });

      if (name === 'think') {
        // Each think runs in its OWN opencode session (see OpencodeBrain), so several
        // can reason in parallel without bleeding into each other. What follows is the
        // bookkeeping that lets Yuri KNOW what she has in flight: a short topic label
        // per thought, a concurrency cap, and results relayed against their label.
        const task = String((args as { task?: unknown })?.task ?? '').trim();
        const taskKey = task.toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
        const topic = String((args as { topic?: unknown })?.topic ?? '').trim().slice(0, 60)
          || task.slice(0, 60) || 'your request';
        const IN_FLIGHT_TTL_MS = 5 * 60_000; // stale-entry safety net

        // Drop stale entries so a crashed think never blocks the slot forever.
        for (const [k, v] of this.inflightThinks) {
          if (Date.now() - v.startedAt > IN_FLIGHT_TTL_MS) this.inflightThinks.delete(k);
        }

        // Refused BEFORE "Started thinking": a refusal that came back from the background run was
        // reported to her as a think that "did NOT complete", one more turn for her to think about.
        // First a think that answers a think result (nothing new from the user since it was handed
        // over), then one that is small talk or about her own thoughts.
        const refusal = this.thinkRelay.afterRelay(Date.now())
          ? AFTER_RELAY_REFUSAL
          : trivialThinkReason(task, String((args as { topic?: unknown })?.topic ?? '').trim() || undefined);
        if (refusal) {
          session.sendToolResponse({ functionResponses: [{ id, name, response: { output: { refused: true, message: refusal } } }] });
          this.send(ws, { type: 'backend_tool_end', id, success: true, result: 'Think not started — nothing new to think about' });
          activityLog.update(id, { status: 'ok', detail: `Not started: "${topic}" (no new request to think about)`, debug: { output: refusal } });
          console.log(`[YURI:daemon] Think refused — "${topic}": ${refusal.slice(0, 80)}`);
          return;
        }

        // Loop-breaker: the same task already reasoning → don't start it twice. A rephrasing
        // counts too (duplicateThink): each repeat is a full multi-step thinker run.
        const existing = taskKey
          ? this.inflightThinks.get(taskKey) ?? duplicateThink(task, topic, [...this.inflightThinks.values()])
          : undefined;
        if (existing) {
          const secs = Math.round((Date.now() - existing.startedAt) / 1000);
          session.sendToolResponse({
            functionResponses: [{
              id, name,
              response: { output: { alreadyThinking: true, topic: existing.topic, runningForSeconds: secs, message: `You are ALREADY thinking about "${existing.topic}" (started ${secs}s ago). Do NOT start it again — tell the user you're still on it and keep the conversation going until the result arrives.` } },
            }],
          });
          this.send(ws, { type: 'backend_tool_end', id, success: true, result: `Duplicate think ignored ("${existing.topic}" already running)` });
          activityLog.update(id, { status: 'ok', detail: `Already thinking about "${existing.topic}" (${secs}s)` });
          console.log(`[YURI:daemon] Duplicate think ignored — "${existing.topic}" already in flight (${secs}s)`);
          return;
        }

        // Concurrency cap: parallel thinking is good, but each thought is a call to a
        // (free-tier, easily congested) gateway — too many at once makes them all hang.
        // Refuse politely instead of piling on.
        if (this.inflightThinks.size >= MAX_PARALLEL_THINKS) {
          const running = [...this.inflightThinks.values()].map((t) => t.topic).join('; ');
          session.sendToolResponse({
            functionResponses: [{
              id, name,
              response: { output: { atCapacity: true, running, message: `You already have ${this.inflightThinks.size} lines of thought running (${running}). Finish or report on one of those before starting another — tell the user what you're already working on.` } },
            }],
          });
          this.send(ws, { type: 'backend_tool_end', id, success: true, result: `Think refused — at capacity (${running})` });
          activityLog.update(id, { status: 'ok', detail: `At capacity (${this.inflightThinks.size} thoughts running)` });
          console.log(`[YURI:daemon] Think refused — ${this.inflightThinks.size} already running: ${running}`);
          return;
        }

        this.inflightThinks.set(taskKey, { topic, startedAt: Date.now(), task });
        this.broadcastThoughts();

        // Non-blocking think: unblock the session immediately, run reasoning in background.
        // When complete, inject the result into the session so Yuri can relay it.
        session.sendToolResponse({
          functionResponses: [{
            id, name,
            response: { output: { thinking: true, topic, message: `Started thinking about "${topic}" in the background. Tell the user briefly that you're on it, then carry on — the result will reach you when it's ready.` } },
          }],
        });
        this.send(ws, { type: 'backend_tool_end', id, success: true, result: `Thinking started: "${topic}"` });
        activityLog.update(id, { status: 'ok', detail: `Thinking about "${topic}" in background` });

        this.toolAgent.handleToolCall(name, args || {}).then((result) => {
          this.inflightThinks.delete(taskKey);
          this.broadcastThoughts();
          const text = result.success && result.result ? String(result.result) : (result.error || 'No answer');
          const r = result as unknown as Record<string, unknown>;
          // Typed status from consultResult (H1); fallback to regex if absent (legacy)
          // Only a real failure is one: a think the user cancelled or declined is relayed quietly,
          // as before the typed status (its text says so), never an error toast or a retry offer.
          const failed = typeof r.status === 'string'
            ? r.status === 'failed' || r.status === 'unavailable'
            : (!result.success ||
              /taking me longer than expected|took too long|temporarily unavailable|couldn't reach my reasoning|exited with an error|didn't get a clear answer/i.test(text));
          // The entry said "thinking in background" since dispatch; settle it now,
          // or a think that timed out stays green forever. The model-by-model
          // trace of WHY is recorded by the brain itself ("think · …" entry).
          // A think the over-budget gate declined is the user's choice, not a failure (no error toast).
          const declined = !result.success && result.error === OVER_BUDGET_REFUSAL;
          const cancelled = r.status === 'cancelled';
          const briefBytes = typeof r.briefBytes === 'number' ? r.briefBytes : undefined;
          activityLog.update(id, {
            status: failed && !declined ? 'failed' : 'ok',
            detail: declined ? 'Not started (over budget)' : failed ? `Did not finish: ${text.slice(0, 120)}`
              : cancelled ? `Cancelled: "${topic}"` : `Finished thinking about "${topic}"`,
            debug: {
              ...(declined ? {} : failed ? { error: text } : { output: text }),
              facts: { duration: `${((Date.now() - toolStart) / 1000).toFixed(1)}s`, ...(briefBytes ? { 'brief bytes': briefBytes } : {}) },
            },
          });
          // A cancelled think is the user's own click: nothing to relay (thinkResultNote is null).
          const outcome: ThinkOutcome = declined ? 'over_budget' : failed ? 'failed' : cancelled ? 'cancelled' : 'ok';
          const note = thinkResultNote(topic, outcome, text);
          if (note) this.speechGate?.submit(note);
        }).catch((err) => {
          this.inflightThinks.delete(taskKey);
          this.broadcastThoughts();
          console.error('[YURI:daemon] Background think failed:', err);
          activityLog.update(id, { status: 'failed', detail: `Think crashed: ${String(err?.message ?? err).slice(0, 120)}`, debug: { error: describeError(err) } });
        });
        return;
      }

      try {
        const result = await this.toolAgent.handleToolCall(name, args || {});

        activityLog.update(id, {
          status: result.success ? 'ok' : 'failed',
          detail: String(result.success ? (result.result ?? 'ok') : result.error).slice(0, 160),
          debug: {
            // capture_screen's result is a base64 JPEG — nothing to read there.
            ...(result.success
              ? (name === 'capture_screen' ? {} : { output: typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? '') })
              : { error: String(result.error ?? 'failed with no error message') }),
            facts: { duration: `${((Date.now() - toolStart) / 1000).toFixed(1)}s` },
          },
        });
        this.send(ws, { type: 'backend_tool_end', id, success: result.success, result: result.success ? result.result || 'Success' : result.error });
        if (name === 'capture_screen' && result.success && result.result) {
          session.sendRealtimeInput({
            video: { data: result.result, mimeType: 'image/jpeg' },
          });
          session.sendToolResponse({
            functionResponses: [{
              id,
              name,
              response: { output: { success: true, message: 'Screen captured' } },
            }],
          });
        } else {
          session.sendToolResponse({
            functionResponses: [{ id, name, response: { output: result } }],
          });
        }
      } catch (err: any) {
        activityLog.update(id, {
          status: 'failed', detail: String(err.message).slice(0, 160),
          debug: { error: describeError(err), facts: { duration: `${((Date.now() - toolStart) / 1000).toFixed(1)}s` } },
        });
        this.send(ws, { type: 'backend_tool_end', id, success: false, result: err.message });
        session.sendToolResponse({
          functionResponses: [{ id, name, response: { output: { success: false, error: err.message } } }],
        });
      }
    } else {
      // Browser tools execute in the UI; we don't get a completion here, so
      // record a single event when dispatched (still real Yuri activity).
      const detail = args && Object.keys(args).length ? JSON.stringify(args).slice(0, 140) : undefined;
      activityLog.record({
        kind: 'tool', title: `tool · ${name}`, status: 'ok', detail,
        debug: { facts: { tool: name, call: id, runs: 'in the app window', args: detail ? JSON.stringify(args) : '' } },
      });
      this.send(ws, {
        type: 'tool_call',
        call: { name, args: args || {}, id },
      });
    }
  }

  private handleMessage(ws: WebSocket, payload: any): void {
    const session = this.activeSession;

    // The Routines page (create / update / pause / resume / delete / run now / preview / runs,
    // and stopping a running task). Answers go to the asking window only.
    const replyTo = (m: object) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    if (SPECIALIST_TYPES.has(payload?.type)) {
      void handleSpecialistMessage(this.specialists, (query) => this.workLog.historyPage(query), payload, replyTo, {
        decisions: this.specialistDecisions,
        markSeen: () => this.markDecisionsSeen(),
        broadcastPolicy: () => this.broadcast(this.specialistPolicySnapshot()),
        broadcastDecision: (row) => this.broadcast({ type: 'specialist_decision', row }),
        setDefaultEnabled: (key, enabled) => this.setSpecialistDefaultEnabled(key, enabled),
        markChangesSeen: () => {
          this.markSpecialistChangesSeen();
          this.broadcast(this.specialistsStateMessage());
        },
      }, {
        offers: () => scanImports({ home: os.homedir(), projectDirs: this.config.projectDirs ?? [], read: (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }, list: (dir) => { try { return fs.readdirSync(dir); } catch { return []; } }, realpath: (value) => fs.realpathSync.native(value), dismissed: this.dismissedSpecialistImports() }),
        dismiss: (file) => this.dismissSpecialistImport(file),
      })
        .catch((e) => console.error('[YURI:daemon] specialist message failed:', e));
      return;
    }
    if (handleRoutineMessage(this.routines, payload, replyTo, (id) => getTaskScheduler().stop(id))) return;

    switch (payload.type) {
      case 'mac_permissions_state': {
        const raw = payload.statuses;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) break;
        const values: MacPermissionStatus[] = ['granted', 'missing', 'unknown', 'not_needed'];
        const statuses: Partial<MacPermissionStatuses> = {};
        for (const kind of MAC_PERMISSION_KINDS) if (values.includes(raw[kind])) statuses[kind] = raw[kind];
        this.macPermissionNotices.setStatuses(statuses);
        break;
      }
      case 'mac_permission_dismiss': {
        if (MAC_PERMISSION_KINDS.includes(payload.kind)) this.macPermissionNotices.dismiss(payload.kind);
        break;
      }
      case 'mac_permission_raise': {
        // Only when that permission is known to be off: a cancelled screen picker rejects with the same
        // NotAllowedError as a denied permission, and showed "Screen Recording is off" on every cancel.
        if (MAC_PERMISSION_KINDS.includes(payload.kind) && typeof payload.reason === 'string' && typeof payload.feature === 'string'
          && this.macPermissionNotices.status(payload.kind) === 'missing') {
          this.macPermissionNotices.raise({ kind: payload.kind, reason: payload.reason.slice(0, 300), feature: payload.feature.slice(0, 300) });
        }
        break;
      }
      // Setup: prove a pasted key works before it is committed to config.
      case 'verify_gemini_key':
        void this.verifyGeminiKey(ws, String(payload.key ?? ''));
        break;

      // Setup: fetch the speaker-ID model up front instead of on first speech.
      case 'download_speaker_model':
        void this.downloadSpeakerModel(ws);
        break;

      // Integrations view. Malformed messages are ignored.
      case 'connector_connect':
      case 'connector_disconnect':
      case 'connector_add_custom':
      case 'connector_update_custom':
      case 'connector_remove_custom':
      case 'connector_tool_mode': {
        const msg = parseConnectorMessage(payload);
        if (msg) this.handleConnectorMessage(ws, msg);
        break;
      }

      // An approval toast's Allow once / Always / Deny.
      case 'permission_reply':
        void this.handlePermissionReply(payload.id, payload.reply);
        break;

      case 'voice_owner_get':
        this.send(ws, this.voiceOwnerMessage());
        break;

      // Settings → Teach Yuri a voice (voice-teach.ts). Both answer the asking window only.
      case 'voice_teach_sample':
        void this.handleTeachSample(ws, payload);
        break;
      case 'voice_teach_finish':
        this.handleTeachFinish(ws, payload);
        break;
      // Settings → Known voices: who she knows by voice, and how (asking window only).
      case 'get_voice_profiles':
        this.send(ws, this.voiceProfilesMessage());
        break;
      case 'voice_owner_set': {
        // Only a named person (or null) changes it; either way every window gets the current state.
        const choice = ownerChoice(payload.personId, (id) => this.personStore.get(id));
        if (choice) this.personStore.setOwner(choice.set);
        this.broadcast(this.voiceOwnerMessage());
        break;
      }

      // The notch's agent watching (install / remove / plan, question answers, "answer in terminal").
      case 'agent_watch_install':
      case 'agent_watch_remove':
      case 'agent_watch_plan':
      case 'agent_watch_status_get':
      case 'agent_question_reply':
      case 'agent_request_release':
        this.handleAgentWatchMessage(ws, payload);
        break;

      // Acting on those sessions (propose / confirm / cancel / open in iTerm / transcript), agents'
      // questions, and Reach Yuri. Answers go to the asking window only.
      case 'agent_action_propose':
      case 'agent_action_confirm':
      case 'agent_action_cancel':
      case 'agent_focus':
      case 'agent_transcript_get':
      case 'agent_recent_get':
      case 'agent_ask_reply':
      case 'agent_reach_plan':
      case 'agent_reach_install':
      case 'agent_reach_remove':
        this.agentPlugins.handle(payload, replyTo);
        break;

      // "Open in opencode": where the embedded server's web UI is, and how to sign
      // in. Answered to the ASKING window only — never broadcast — because it
      // carries the server's password.
      case 'open_opencode':
        void this.handleOpenOpencode(ws, payload);
        break;

      // "Open in terminal": Yuri's session in a new iTerm tab. Answered to the ASKING window only.
      case 'brain_open_terminal':
        void this.handleBrainOpenTerminal(payload, replyTo);
        break;

      // Settings → Background agents: turn agents on/off, set claude's model.
      case 'update_agents':
        this.handleUpdateAgents(payload.agents, session);
        break;

      // Settings → Antigravity: ask-before-commands hook. get answers the asker; install/remove tell every window.
      case 'agy_hook_get':
      case 'agy_hook_install':
      case 'agy_hook_remove': {
        const action = parseAgyHookMessage(payload.type)!;
        const { message, error } = runAgyHookAction(action, os.homedir());
        if (error) activityLog.record({ kind: 'error', status: 'failed', title: 'Antigravity approvals · install failed', detail: `${action}: ${error}` });
        if (action === 'get') replyTo(message);
        else {
          this.broadcast(message);
          // The agy brain's approvals capability follows this hook; only a chosen agy is re-checked in full.
          void agyHookChanged(this.cliBrains, resolveBrainChoices(this.config).choices.some((c) => c.agent === 'agy'));
        }
        break;
      }

      // "Changed by Yuri · Undo" on a playbook change: restores the exact file, only if nothing changed since.
      case 'undo_playbook_change':
        if (typeof payload.versionId === 'number') {
          const r = undoPlaybookChange(payload.versionId, this.selfEditDeps());
          if (!r.ok) this.send(ws, { type: 'error', message: r.error });
        }
        break;

      // The "What I've learned" list: Delete removes a lesson for good; there is no editing.
      case 'delete_lesson':
        if (typeof payload.id === 'number' && this.lessons().delete(payload.id)) this.broadcast(this.lessonsStateMessage());
        break;

      // A suggestion card's buttons (Do it / Show me / Not now / helpful / not helpful).
      case 'suggestion_feedback':
        if (typeof payload.id === 'string' && ['do', 'show', 'not_now', 'helpful', 'not_helpful'].includes(payload.action)) {
          this.suggestions?.feedback(payload.id, payload.action as SuggestionAction);
        }
        break;

      // The Cancel button on an In-motion row: a running think or job (a roll-up or finished task is not).
      case 'cancel_brain_task':
        if (typeof payload.taskId === 'string') brain.cancelTask(payload.taskId, (id) => jobManager.cancel(id));
        break;

      // The Cancel button on a job's tab. The same path as Yuri's cancel_agent_task,
      // so a cancel from either side lands identically (status, log, tab).
      case 'cancel_job':
        if (typeof payload.id === 'string' && !jobManager.cancel(payload.id)) {
          activityLog.record({
            kind: 'job', status: 'failed', title: 'job · cancel failed', refId: `cancel-${payload.id}`,
            detail: `Could not cancel ${payload.id} — it may have already finished.`,
            debug: { facts: { job: payload.id } },
          });
        }
        break;

      // Voice on/off. The socket itself is only a data link; these start and end
      // this window's share of the one Live session.
      case 'start_session':
        this.handleStartSession(ws);
        break;

      case 'stop_session':
        this.handleStopSession(ws);
        break;

      // The focused window claims audio ownership (mic + voice). Sent on window focus/show.
      // A voice-off window gaining focus does not take audio from one with voice
      // on (primaryAfterClaim); roles are re-sent either way so it knows.
      case 'claim_session':
        {
          const d = claimDecision({
            responding: !!this.speechGate?.isResponding,
            claimant: ws,
            primary: this.primaryClient,
            voiceClients: [...this.voiceClients],
          });
          this.pendingClaimant = d.defer;
          if (d.apply) this.primaryClient = d.apply;
          this.broadcastRoles();
        }
        break;

      // Raw mic stream — continuous mode only. In the gated modes loose audio
      // outside an activity window is meaningless (and may be dropped by Gemini),
      // so it is not forwarded. Do-not-disturb holds it too: only the wake phrase,
      // which arrives as an utterance, may end that.
      case 'audio':
        if (!session || ws !== this.primaryClient) return; // only the focused window feeds mic
        if (!this.liveContinuous || this.dndUntilMs > Date.now()) return;
        if (payload.data) {
          session.sendRealtimeInput({
            audio: { data: payload.data, mimeType: 'audio/pcm;rate=16000' },
          });
        }
        break;

      // A discrete utterance segmented client-side. The daemon decides whether
      // it's addressed to Yuri (respond) or ambient/side speech (capture only).
      case 'utterance':
        if (!session || ws !== this.primaryClient) return; // only the focused window feeds mic
        if (payload.data) {
          void this.handleUtterance(ws, session, payload.data, payload.herVoice === true);
        }
        break;

      // The user started talking over her and the window has already silenced her
      // playback. Stop forwarding the rest of the cut turn; their utterance (gated
      // modes) or Gemini's own detection (continuous) ends it.
      case 'user_interrupted':
        if (!session || ws !== this.primaryClient) return;
        if (!this.speechGate?.isResponding) return; // nothing to cut
        this.bargeInHold = true;
        this.selfEchoUntilMs = 0;
        this.thinking.cancel();
        activityLog.record({ kind: 'system', title: 'voice · interrupted', status: 'ok', detail: 'You spoke over her — she stopped.' });
        break;

      // Whether output is going to headphones (decides the echo tail). Not gated on
      // primary: both windows share the Mac's one output device, so they agree.
      case 'audio_route':
        this.headphones = payload.headphones === true;
        break;

      // Test mode only (e2e-mode.ts): plays the part of Gemini choosing a tool, so the e2e suite can drive the
      // real tool path without a Live session. Absent from the switch outside test mode, like any unknown type.
      case 'e2e_tool_call': {
        // Compiled out of the shipped daemon (e2e-build.d.ts); refused at runtime outside test mode as well.
        if (typeof __YURI_E2E_BUILD__ !== 'undefined' && __YURI_E2E_BUILD__ && isE2E()) {
          const requestId = payload.requestId;
          const name = typeof payload.name === 'string' ? payload.name : '';
          void this.toolAgent.handleToolCall(name, payload.args && typeof payload.args === 'object' ? payload.args : {})
            .then((result) => replyTo({ type: 'e2e_tool_result', requestId, result }))
            .catch((err) => replyTo({ type: 'e2e_tool_result', requestId, result: { success: false, error: String(err?.message ?? err) } }));
        }
        break;
      }

      // A message TYPED in the app's composer (task / requirement / info / link).
      case 'user_text':
        if (!session) return;
        if (typeof payload.text === 'string' && payload.text.trim()) {
          this.handleUserText(session, payload.text.trim());
        }
        break;

      case 'video':
        // Deliberately NOT gated on primaryClient the way mic audio is: that
        // flag tracks which window owns AUDIO, and only the dashboard ever
        // captures the screen. Gating on it meant clicking the tray silently
        // stopped Yuri seeing the screen the dashboard was still sharing.
        if (!payload.data) break;
        // Ambient awareness samples from this frame too, voice session or not:
        // the sampler holds the frame for the length of its ONE memory-model
        // call and records nothing but a one-line summary. Never rejects.
        void this.screenSampler?.offer(payload.data);
        if (!session) break;
        // Remember the latest frame so it can be bound to the next addressed
        // turn (manual activity detection means loose frames aren't tied to a turn).
        this.lastVideoFrame = payload.data;
        session.sendRealtimeInput({
          video: { data: payload.data, mimeType: 'image/jpeg' },
        });
        break;

      case 'tool_response':
        if (!session) return;
        if (payload.response) {
          const { id, name, result } = payload.response;
          session.sendToolResponse({
            functionResponses: [{ id, name, response: { output: result } }],
          });
        }
        break;

      case 'get_memory_graph':
        this.send(ws, { type: 'memory_graph', ...this.buildGraphPayload(payload.includeWholeVault === true) });
        break;

      case 'get_memory_node':
        if (typeof payload.id === 'string') this.send(ws, this.memoryNodeMessage(payload.id));
        break;

      case 'forget_memory_node':
        if (typeof payload.id === 'string') this.forgetMemoryNode(ws, payload.id);
        break;

      case 'get_project_dirs':
        this.send(ws, { type: 'project_dirs', dirs: this.config.projectDirs || [] });
        break;

      case 'get_usage':
        this.send(ws, { type: 'usage_snapshot', snapshot: this.buildUsageSnapshot() });
        break;

      case 'get_calendar_glance':
        if (this.calendarGlance) void this.calendarGlance.refresh();
        this.send(ws, this.calendarGlanceMessage());
        break;

      case 'get_system_stats':
        void this.systemStats.sample().then(
          (stats) => this.send(ws, { type: 'system_stats', stats }),
          () => { /* a failed read just skips this tick */ },
        );
        break;

      case 'get_spend':
        this.send(ws, { type: 'spend_state', state: this.spendLedger.state() });
        break;

      case 'get_harness_state':
        this.send(ws, this.harnessStateMessage());
        break;

      case 'harness_rollback':
        if (typeof payload.version === 'string') {
          const ok = rollbackActiveVersion(getHarnessDir(), payload.version);
          if (ok) {
            this.broadcast(this.harnessStateMessage());
          }
        }
        break;

      case 'update_spend':
        this.handleUpdateSpend(ws, payload.dailyBudgetUsd);
        break;

      case 'get_models_config':
        this.send(ws, { type: 'models_config', config: this.currentModelsConfig() });
        break;

      // Settings → Her thinker: the providers/models the user's opencode can run.
      case 'get_thinker_models':
        void this.handleGetThinkerModels(ws, payload.force === true);
        break;

      case 'get_available_models':
        void this.handleGetAvailableModels(ws);
        break;

      case 'update_models':
        this.handleUpdateModels(ws, payload.config, session);
        break;

      case 'add_gemini_key':
        this.handleAddGeminiKey(ws, payload.key);
        break;

      case 'remove_gemini_key':
        this.handleRemoveGeminiKey(ws, payload.index);
        break;

      case 'update_project_dirs':
        this.handleUpdateProjectDirs(ws, payload.dirs, session);
        break;

      case 'get_vault_settings':
        this.send(ws, this.vaultSettingsMessage());
        break;

      case 'update_vault_settings':
        this.handleUpdateVaultSettings(ws, payload.memoryVault, payload.moveExisting === true);
        break;

      // Settings → Voice / Thinker / Advanced: the values that used to be env vars.
      case 'get_settings':
        this.send(ws, { type: 'settings_config', settings: settingsDto(this.config) });
        break;

      case 'update_settings':
        this.handleUpdateSettings(payload.settings);
        break;

      case 'get_engagement_config':
        this.send(ws, { type: 'engagement_config', config: this.publicEngagementConfig() });
        break;

      case 'update_engagement':
        this.handleUpdateEngagement(ws, payload.config);
        break;

      case 'mcp_get_servers':
        this.send(ws, { type: 'mcp_servers_update', servers: this.mcpManager.getStatus() });
        break;

      case 'mcp_add_server':
        this.handleMcpAddServer(ws, payload.config);
        break;

      case 'mcp_remove_server':
        this.handleMcpRemoveServer(ws, payload.name);
        break;

      case 'mcp_restart_server':
        this.handleMcpRestartServer(ws, payload.name);
        break;

      case 'mcp_reload':
        this.handleMcpReload(ws);
        break;

      case 'get_thread': {
        const { limit, before } = parseThreadRequest(payload);
        const today = localDayKey(Date.now());
        const yesterday = addDays(today, -1);
        const page = this.threadStore.threadPage({ before, limit, recentDays: [yesterday, today] });
        this.send(ws, {
          type: 'thread',
          days: page.days,
          messages: page.messages.filter(isDialogue).map(threadMessageDto),
          hasMore: page.hasMore,
          today,
          yesterday,
          before,
        });
        break;
      }

      case 'get_day_archive': {
        const day = payload.day;
        if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          this.send(ws, { type: 'error', message: 'Bad day' });
          break;
        }
        this.send(ws, { type: 'day_archive', day, messages: this.threadStore.dayMessages(day).filter(isDialogue).map(threadMessageDto) });
        break;
      }

      // Older Activity entries, to the asking window only; `request` is echoed so it can drop stale pages.
      case 'get_activity_page': {
        const { seq, query } = parseActivityPageRequest(payload.request);
        let page: { events: unknown[]; hasMore: boolean } = { events: [], hasMore: false };
        try { if (this.activityStore) page = this.activityStore.page(query); } catch (err) { console.error('[YURI:daemon] Activity page failed:', err); }
        this.send(ws, { type: 'activity_page', events: page.events, hasMore: page.hasMore, request: { ...query, seq } });
        break;
      }

      default:
        console.log('[YURI:daemon] Unknown message type:', payload.type);
    }
  }

  private async handleMcpAddServer(ws: WebSocket, config: MCPServerEntry): Promise<void> {
    try {
      await this.mcpManager.addServer(config);
      // Replace any existing entry with the same name, then persist so the server
      // (incl. remote URL + headers) survives a daemon restart.
      this.config.mcpServers = [
        ...(this.config.mcpServers || []).filter((s) => s.name !== config.name),
        config,
      ];
      try { this.saveConfig({ mcpServers: this.config.mcpServers }); } catch (e) { console.error('[YURI:daemon] Failed to persist MCP servers:', e); }
      this.send(ws, { type: 'mcp_server_added', name: config.name, success: true });
      this.send(ws, { type: 'mcp_servers_update', servers: this.mcpManager.getStatus() });
    } catch (err: unknown) {
      this.send(ws, {
        type: 'mcp_server_added', name: config.name, success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleMcpRemoveServer(ws: WebSocket, name: string): Promise<void> {
    try {
      // A server that is not running (failed to start, or never converted) must still be removable.
      await this.mcpManager.removeServer(name).catch(() => {});
      if (this.config.mcpServers) {
        this.config.mcpServers = this.config.mcpServers.filter((s) => s.name !== name);
        try { this.saveConfig({ mcpServers: this.config.mcpServers }); } catch (e) { console.error('[YURI:daemon] Failed to persist MCP servers:', e); }
      }
      this.send(ws, { type: 'mcp_server_removed', name, success: true });
      this.send(ws, { type: 'mcp_servers_update', servers: this.mcpManager.getStatus() });
    } catch (err: unknown) {
      this.send(ws, {
        type: 'mcp_server_removed', name, success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleMcpRestartServer(ws: WebSocket, name: string): Promise<void> {
    try {
      await this.mcpManager.restartServer(name);
      this.send(ws, { type: 'mcp_server_restarted', name, success: true });
      this.send(ws, { type: 'mcp_servers_update', servers: this.mcpManager.getStatus() });
    } catch (err: unknown) {
      this.send(ws, {
        type: 'mcp_server_restarted', name, success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleMcpReload(ws: WebSocket): Promise<void> {
    try {
      await this.mcpManager.stopAll();
      if (this.config.mcpServers && this.config.mcpServers.length > 0) {
        console.log(`[YURI:daemon] Reloading ${this.config.mcpServers.length} MCP servers from config...`);
        await this.mcpManager.startAll(this.config.mcpServers);
      }
      this.send(ws, { type: 'mcp_reloaded', success: true });
      this.send(ws, { type: 'mcp_servers_update', servers: this.mcpManager.getStatus() });
    } catch (err: unknown) {
      this.send(ws, {
        type: 'mcp_reloaded', success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Settings → Her brain: what every registered brain can run. `providers`/`available` are
   * opencode's list exactly as before; `agents` adds each brain's status, capabilities, models
   * (with the efforts each offers) and tier defaults. A brain that is not installed is not asked
   * for models; a never-checked one only runs its cached `--version` check (`warm`).
   */
  /** The models the user set for one CLI agent in ai.brain (every tier), for its model list. */
  private configuredModelsOf(agent: 'claude'): string[] {
    return resolveBrainChoices(this.config).choices
      .filter((c) => c.agent === agent)
      .flatMap((c) => Object.values(c.tiers).map((t) => t?.model ?? ''))
      .filter(Boolean);
  }

  private async handleGetThinkerModels(ws: WebSocket, force = false): Promise<void> {
    // Test mode: the real opencode never starts (the e2e fake brain stands for it, e2e-mode.ts), so asking it for
    // providers would wait forever; its models come through the router's agents like every other brain's.
    // Side by side (they used to run one after the other); both opencode lists share one request.
    const [providers, agents] = await Promise.all([
      isE2E() ? Promise.resolve(null) : opencodeBrain.listModels(),
      brain.agentsInfo({ force }),
    ]);
    // Merge enabled status from config.agents (note: brain uses 'agy', config uses 'antigravity')
    const configAgents = this.config.agents ?? {};
    const agentIdMap: Record<string, string> = { agy: 'antigravity' };
    const agentsWithEnabled = agents.map(a => {
      const configKey = agentIdMap[a.agent] ?? a.agent;
      return {
        ...a,
        enabled: configAgents[configKey as keyof typeof configAgents]?.enabled ?? true
      };
    });
    this.send(ws, { type: 'thinker_models', providers: providers ?? [], available: providers !== null, agents: agentsWithEnabled });
  }

  /** `status` is the primary brain's, exactly as before; `statuses` lists every configured brain. */
  private thinkerStatusMsg() {
    const { agent: _agent, version: _version, ...primary } = brain.status;
    return thinkerStatusMessage(primary as ThinkerStatus, brain.statuses);
  }

  /**
   * Broadcast state to ALL connected windows so main + tray stay in sync. (The `ws` arg is
   * retained for call-site clarity but ignored — there is one shared session, mirrored everywhere.)
   */
  /**
   * Tell every window whether the thinker can run.
   *
   * The activity-log error for `version_mismatch` / `failed` is recorded once per outage by
   * the brain itself (CLAUDE.md §7), so this only broadcasts: recording here too would toast twice.
   */
  private announceThinkerStatus(): void {
    this.broadcast(this.thinkerStatusMsg());
  }

  /**
   * Fetch the speaker-ID model on request, reporting progress.
   *
   * 26 MB, but setup still asks before spending it rather than having the first thing
   * the user says stall behind a silent download. A dedicated identifier is used
   * so the progress callback does not leak into the live one.
   */
  private async downloadSpeakerModel(ws: WebSocket): Promise<void> {
    if (this.speakerModelDownloading) return;
    this.speakerModelDownloading = true;
    let lastSent = -1;
    try {
      const fetcher = createSpeakerIdentifier({
        enabled: true,
        cacheDir: MODEL_CACHE_DIR,
        onProgress: (percent) => {
          // Whole percents only: the download reports per chunk and this is a
          // broadcast to every window.
          const whole = Math.floor(percent);
          if (whole === lastSent) return;
          lastSent = whole;
          this.broadcast({ type: 'speaker_model_progress', percent: whole });
        },
      });
      const ok = await fetcher.prefetch();
      this.broadcast({ type: 'speaker_model_progress', percent: 100, done: true, ok });
      activityLog.record({
        kind: 'system', title: 'speaker model', status: ok ? 'ok' : 'failed',
        detail: ok ? 'downloaded — Yuri can recognise voices' : 'download failed',
      });
    } catch (err: any) {
      this.broadcast({ type: 'speaker_model_progress', percent: 0, done: true, ok: false, error: String(err?.message ?? err).slice(0, 160) });
    } finally {
      this.speakerModelDownloading = false;
    }
  }

  /**
   * What still stands between this install and a working Yuri.
   *
   * Only the API key is decided here — microphone and screen permissions belong
   * to the OS and are read by the Electron main process, which the daemon has no
   * access to. The UI joins the two halves.
   */
  private setupStatus(): { hasKey: boolean; keyCount: number } {
    return { hasKey: this.keyPool.keyCount > 0, keyCount: this.keyPool.keyCount };
  }

  /**
   * Prove a key works before it is saved.
   *
   * `models.list` is a metadata call, not `generateContent`, so this does not
   * spend from the free tier's 20-a-day budget — which matters, because the
   * whole point is to catch a typo now instead of at the first thing she is
   * asked to do.
   */
  private async verifyGeminiKey(ws: WebSocket, key: string): Promise<void> {
    const trimmed = (key || '').trim();
    if (!trimmed) {
      this.send(ws, { type: 'gemini_key_verified', ok: false, error: 'Paste a key first.' });
      return;
    }
    try {
      const probe = new GoogleGenAI({ apiKey: trimmed, httpOptions: { headers: { 'User-Agent': 'yuri-daemon' } } });
      const page = await probe.models.list();
      let count = 0;
      for await (const _ of page) { count++; if (count > 0) break; }
      this.send(ws, { type: 'gemini_key_verified', ok: true });
    } catch (err: any) {
      // Google's message is long and mentions internals; keep the part a person
      // can act on and let the activity log carry the rest.
      const raw = String(err?.message ?? err);
      const friendly = /API_KEY_INVALID|API key not valid/i.test(raw)
        ? 'That key was rejected by Google — check you copied all of it.'
        : /PERMISSION_DENIED|SERVICE_DISABLED/i.test(raw)
          ? 'That key is valid but the Generative Language API is not enabled for its project.'
          : /fetch failed|ENOTFOUND|ETIMEDOUT/i.test(raw)
            ? 'Could not reach Google — check your connection and try again.'
            : raw.slice(0, 160);
      this.send(ws, { type: 'gemini_key_verified', ok: false, error: friendly });
    }
  }

  private send(_ws: WebSocket | null, message: Record<string, unknown>): void {
    this.broadcast(message);
  }

  private broadcast(message: Record<string, unknown>): void {
    const data = JSON.stringify(message);
    for (const c of this.clients) {
      if (c.readyState === WebSocket.OPEN) c.send(data);
    }
  }

  /**
   * Tell every window whether IT is the one that owns audio I/O.
   *
   * A window has to know, because two things must happen exactly once no matter
   * how many windows are open: playing Yuri's voice, and EXECUTING a browser
   * tool. `tool_call` is broadcast (every window logs it, so both activity feeds
   * agree), so without this the tray and the dashboard would both open the same
   * website and both answer the same call.
   */
  private broadcastRoles(): void {
    for (const c of this.clients) {
      if (c.readyState === WebSocket.OPEN) {
        c.send(JSON.stringify({ type: 'session_role', primary: c === this.primaryClient }));
      }
    }
  }

  /** Send only to the window that owns audio I/O (mic + Yuri's voice) — avoids double playback. */
  private sendToPrimary(message: Record<string, unknown>): void {
    const c = this.primaryClient;
    if (c && c.readyState === WebSocket.OPEN) c.send(JSON.stringify(message));
  }

  private closeSession(): void {
    this.applyPendingClaim();
    this.thinking.cancel();
    // A voice-made mode switch still waiting to reconnect would otherwise fire
    // after this and open a session for nobody.
    this.modeReconnectPending = false;
    if (this.modeReconnectTimer) { clearTimeout(this.modeReconnectTimer); this.modeReconnectTimer = null; }
    this.heldReconnectReason = null;
    // Nobody left to answer; "Always" lasts one session.
    this.approvals.reset();
    // The user reconnecting by hand is their "try again".
    this.droppedTurns.reset();
    import('./tasks/task-scheduler').then(m => { try { m.getTaskScheduler().setSpeakBridge(null); } catch {} }).catch(() => {});
    if (this.speechGate) {
      this.speechGate.clear();
      this.speechGate = null;
    }
    this.routineHandoff.reset();
    // Null first so the session's onclose treats this as deliberate (no auto-reconnect).
    const old = this.activeSession;
    this.activeSession = null;
    this.connectorsToldSig = null;
    this.clearConnectorsNoticeTimer();
    this.sessionResumptionHandle = null; // full teardown — don't resume a stale handle later
    if (old) {
      try { old.close(); } catch {}
    }
    // Voice is down: a question that was being asked aloud goes to the notch as a card. Nothing else
    // about the agent plugins is reset here.
    this.agentPlugins.queue.pump();
  }

  /**
   * Core engagement pipeline for one segmented utterance:
   *  1. identify the speaker (voice embedding → PersonStore) and classify the
   *     clip ("addressed to Yuri?") in parallel,
   *  2. switch person context if a different/new voice is heard,
   *  3. if addressed → forward audio to Live bracketed by activityStart/End so
   *     Yuri responds; otherwise capture the transcript passively (no response).
   */
  private async handleUtterance(ws: WebSocket, session: any, base64Pcm: string, herVoice = false): Promise<void> {
    const cfg = this.engagementCfg;
    let pcm: Buffer;
    try {
      pcm = Buffer.from(base64Pcm, 'base64');
    } catch {
      return;
    }

    // Speaker embedding is local + free — computed for every clip, except one the window
    // captured while her own voice was playing (`herVoice`). The daemon's echo guard
    // below cannot see that: Gemini finishes SENDING a reply long before the speakers
    // finish PLAYING it. On 2026-11-21 (barge-in "Always", speakers) her announcements
    // became two new "people" and pulled the user's own lines onto them. Such a clip
    // keeps whoever is speaking: no match, no new person, no voiceprint.
    const embedding = cfg.speakerEnabled && !herVoice ? await this.speakerId.embed(pcm).catch(() => null) : null;
    if (herVoice && cfg.speakerEnabled) console.log('[YURI:daemon] speaker skipped: clip overlaps her playback');
    // Surface (once) if speaker recognition is on but the voice model isn't usable.
    if (cfg.speakerEnabled && !this.speakerId.available && !this.speakerWarned) {
      this.speakerWarned = true;
      activityLog.record({
        kind: 'error',
        status: 'failed',
        title: 'Voice recognition unavailable',
        detail: "Speaker model failed to load — Yuri can't tell speakers apart this session. She'll still respond normally.",
      });
    }
    // Continuous: arm a waiting routine result BEFORE the echo guard — Gemini usually starts her
    // reply before this utterance arrives, so the guard would drop it. Delivery still waits for
    // her turn to end (greeting-handoff.ts); the input transcription arms it too.
    if (this.liveContinuous && this.dndUntilMs <= Date.now()) this.routineHandoff.onUtterance();

    // SELF-ECHO GUARD: while Yuri is mid-turn, her own voice leaks from the speakers
    // into the mic and arrives here as an "utterance". Since she's engaged with the
    // same speaker, the fast path below would answer it — she'd reply to herself and
    // appear to repeat things. Drop utterances captured while she's speaking (and for
    // a short tail afterwards, to catch the last words still in flight).
    if (isSelfEcho({
      responding: !!this.speechGate?.isResponding,
      now: Date.now(),
      selfEchoUntilMs: this.selfEchoUntilMs,
      bargeInHold: this.bargeInHold,
    })) {
      console.log('[YURI:daemon] Ignored utterance captured while Yuri was speaking (self-echo guard)');
      return;
    }

    // Only now, past the echo guard: a clip of her own voice through the speakers must
    // never be matched to someone or saved as their voiceprint.
    const personId = this.resolveSpeaker(ws, session, embedding, pcm);

    // CONTINUOUS: the mic already streams into Live and Gemini takes the turn on its
    // own. Utterances still arrive for what only they can do — speaker ID (above) and
    // ending do-not-disturb with the wake phrase. Never open a manual activity here:
    // with automatic detection on, Gemini rejects activityStart/End.
    if (this.liveContinuous) {
      // A waiting routine result was armed above (never injected here — Gemini is already
      // taking this turn on its own). Outside do-not-disturb there is nothing else to do.
      if (this.dndUntilMs <= Date.now()) return;
      if (await this.checkWakeWord(base64Pcm)) {
        console.log('[YURI:daemon] Wake phrase during do-not-disturb → resuming (continuous).');
        this.dndUntilMs = 0;
        this.speechGate?.resume();
        this.broadcast({ type: 'availability', busy: false });
        // The streamed copy of this clip was held during DND; replay it so she answers.
        session.sendRealtimeInput({ audio: { data: base64Pcm, mimeType: 'audio/pcm;rate=16000' } });
      }
      return;
    }

    // OPEN MIC: gate disabled → respond to every utterance, no wake/classifier API call.
    if (!cfg.gateEnabled) {
      this.respondToUtterance(ws, session, base64Pcm, personId);
      return;
    }

    const now = Date.now();
    const engaged = now < this.engagedUntilMs;
    // Same speaker if: no one holds the conversation yet, we have no voiceprint
    // (can't tell people apart → assume one), or the voiceprint matches.
    const sameSpeaker = !this.engagedPersonId || !embedding || personId === this.engagedPersonId;

    // DO NOT DISTURB (user said "hold on / I'm on a call"): ONLY the wake phrase gets
    // through, no matter the gate mode. Fully device-independent — works for a call on
    // a phone or another computer, which this Mac can't see.
    if (this.dndUntilMs > now) {
      const detected = await this.checkWakeWord(base64Pcm);
      if (detected) {
        console.log('[YURI:daemon] Wake phrase during do-not-disturb → resuming.');
        this.dndUntilMs = 0;
        this.broadcast({ type: 'availability', busy: false });
        this.respondToUtterance(ws, session, base64Pcm, personId);
      } else {
        this.send(ws, { type: 'engagement', state: 'passive' });
      }
      return;
    }

    // FAST PATH: an immediate follow-up in a live back-and-forth → respond with no
    // Gemini call (saves latency AND daily quota). Deliberately TIGHT: only within
    // `continuityMs` of the last exchange. Beyond that the conversation may have moved
    // on (you took a call, someone walked in) — those utterances get classified below
    // instead of being answered blindly, which is how she used to butt into calls.
    // Talking over her is the most live a conversation gets — that is a follow-up.
    const inContinuity = this.bargeInHold || now - this.lastExchangeAt < cfg.continuityMs;
    if (engaged && sameSpeaker && inContinuity) {
      this.respondToUtterance(ws, session, base64Pcm, personId);
      return;
    }

    // WAKE-WORD MODE: don't run the heavy classifier — only the wake phrase
    // re-engages Yuri. This is the cheapest, most predictable gate.
    if (cfg.gateMode === 'wakeword') {
      const detected = await this.checkWakeWord(base64Pcm);
      if (detected) {
        this.respondToUtterance(ws, session, base64Pcm, personId);
      } else {
        this.send(ws, { type: 'engagement', state: 'passive' });
      }
      return;
    }

    // CLASSIFIER MODE: decide whether this utterance is addressed to Yuri. The classifier rotates
    // over the (key × gate-model) pool, so it only reports `errored` (→ fail-open below) once EVERY
    // account+model is spent — which, with multiple keys and gemini-3.1-flash-lite (500 RPD), is rare.
    const cls = await this.classifyUtterance(base64Pcm);

    // No speech recognized at all → ignore. (When the classifier errored we have
    // no transcript but must NOT drop the turn — fall through and fail open.)
    if (!cls.transcript && !cls.wakePhrase && !cls.errored) return;

    // Addressed if: the wake phrase was used, the classifier judged it directed at
    // Yuri, or the classifier was unreachable AND this isn't obvious side talk
    // (fail-open, so an outage never makes her mute — but never fail-open INTO
    // someone else's conversation).
    const addressed = cls.wakePhrase || cls.addressed || (cls.errored && !cls.sideConversation);
    if (cls.errored) {
      console.warn('[YURI:daemon] Classifier unavailable — responding anyway (fail-open).');
    }

    if (addressed) {
      this.respondToUtterance(ws, session, base64Pcm, personId);
      return;
    }

    // Clearly NOT for her (a call, a meeting, someone else in the room): actively
    // CLOSE the engagement window. Otherwise a stale window keeps re-qualifying the
    // rest of the conversation and she drifts back into interrupting.
    if (cls.sideConversation && this.engagedUntilMs > now) {
      console.log('[YURI:daemon] Side conversation detected → disengaging (staying out of it).');
      this.engagedUntilMs = 0;
      this.engagedPersonId = undefined;
    }

    // Passive: heard but not for Yuri. Surface it to the UI and (optionally) remember it.
    this.send(ws, { type: 'engagement', state: 'passive' });
    this.send(ws, { type: 'user_transcription', text: cls.transcript, passive: true });
    if (cfg.capturePassive && cls.transcript && this.currentConversationId) {
      try {
        const emb = await embedText(cls.transcript);
        this.conversationStore.addMessage(this.currentConversationId, 'user', cls.transcript, {
          embedding: emb,
          personId: personId ?? null,
          meta: { passive: true },
        });
      } catch (err) {
        console.error('[YURI:daemon] Failed to persist passive turn:', err);
      }
    }
  }

  /** Forwards an addressed utterance to Live (with current screen frame) so Yuri
   *  answers, and (re)opens the engagement window. */
  private respondToUtterance(ws: WebSocket, session: any, base64Pcm: string, personId: string | undefined): void {
    const cfg = this.engagementCfg;
    this.lastExchangeAt = Date.now();
    this.engagedUntilMs = Date.now() + cfg.windowMs;
    this.engagedPersonId = personId ?? this.engagedPersonId;
    this.pendingUserPersonId = personId ?? null;
    this.send(ws, { type: 'engagement', state: 'engaged' });
    // Routine results waiting for this turn go in first, as a note (no reply of its own),
    // so she opens with them. Before activityStart: nothing is injected mid-utterance.
    this.injectRoutineNote(session);
    try {
      // Manual turn: open activity, attach the screen the user is currently
      // showing (if any), stream the clip, close activity → Yuri answers about it.
      session.sendRealtimeInput({ activityStart: {} });
      if (this.lastVideoFrame) {
        session.sendRealtimeInput({ video: { data: this.lastVideoFrame, mimeType: 'image/jpeg' } });
      }
      session.sendRealtimeInput({ audio: { data: base64Pcm, mimeType: 'audio/pcm;rate=16000' } });
      session.sendRealtimeInput({ activityEnd: {} });
      // A model response is now incoming — hold background injections until it completes.
      this.speechGate?.noteTurnStart();
      this.thinking.start();
    } catch (err) {
      console.error('[YURI:daemon] Failed to forward addressed utterance:', err);
    }
  }

  /**
   * Identifies the speaker of an utterance from its voice embedding and updates
   * the current-speaker context (loading their person.md + telling Yuri mid-
   * session when the voice changes). Returns the person_id, or undefined when
   * acoustic ID is unavailable.
   */
  private resolveSpeaker(ws: WebSocket, session: any, embedding: Float32Array | null, pcm: Buffer): string | undefined {
    const now = Date.now();
    const clipSeconds = pcm.length / 2 / 16000;
    // No usable embedding (model unavailable, or the clip was too short to identify
    // from) → keep whoever we already believe is speaking rather than guessing.
    if (!embedding) {
      this.lastUtteranceSpeaker = { personId: null, at: now };
      return this.currentPerson?.id;
    }

    const model = this.speakerId.modelId;
    const threshold = this.speakerThreshold();
    const ranked = this.personStore.rank(embedding, model);
    const decision = decideSpeaker(
      ranked.map((r) => ({ id: r.person.id, score: r.score })),
      { clipSeconds, currentId: this.currentPerson?.id },
      { ...SPEAKER_MATCH_DEFAULTS, threshold },
    );
    const runnerUp = ranked[1] ? ` runner-up=${ranked[1].score.toFixed(2)}` : '';
    const voice: LastVoice = { embedding, at: now, model };
    this.lastVoice = voice;
    if (this.config.engagement?.speakerId?.saveClips === true) {
      const guess = decision.kind === 'new' ? null : ranked.find((r) => r.person.id === decision.id)?.person.displayName ?? null;
      saveClip(VOICE_CLIPS_DIR, Buffer.from(pcm16ToWavBase64(pcm.toString('base64'), 16000), 'base64'), new Date(now), decision.kind, guess);
    }

    let person = decision.kind === 'new' ? undefined : (decision.id ? this.personStore.get(decision.id) ?? undefined : undefined);
    let isNew = false;
    if (decision.kind === 'new') {
      // Created with this clip as its first (and only) exemplar. persons.voice_vector
      // is WavLM's legacy centroid: ResNet34 keeps exemplars only.
      person = this.personStore.create({ embedding: null });
      const voiceprintId = this.personStore.addVoiceprint(person.id, embedding, model);
      if (voiceprintId) voice.enrolledTo = { personId: person.id, voiceprintId };
      isNew = true;
    } else if (decision.kind === 'match' && person) {
      this.personStore.touchLastSeen(person.id);
      // Only a confident match on a long clip teaches the voiceprint: a marginal one
      // pulls it toward whoever it was confused with.
      if (decision.enrol) {
        const voiceprintId = this.personStore.addVoiceprint(person.id, embedding, model);
        if (voiceprintId) voice.enrolledTo = { personId: person.id, voiceprintId };
      }
    }
    console.log(
      `[YURI:daemon] speaker ${decision.kind}${decision.kind === 'match' && decision.enrol ? '+enrol' : ''} ` +
      `${person?.displayName ?? person?.id.slice(0, 8) ?? '-'} (score=${decision.score.toFixed(2)}${runnerUp}, threshold=${threshold} ${model}, ${clipSeconds.toFixed(1)}s)`,
    );

    // A close call is never a voiceprint match: it must not answer an owner-only approval.
    this.lastUtteranceSpeaker = { personId: decision.kind === 'match' && person ? person.id : null, at: now };
    if (!person) return this.currentPerson?.id;
    if (decision.kind !== 'unsure') this.turnSpeakers.note(person.id, now);
    // A new voice is a new person node in the memory graph.
    if (isNew) this.memoryGraphChanged();

    // First time we've heard this voice this session → note it (diarization).
    const firstThisSession = !this.sessionSpeakerIds.has(person.id);
    if (firstThisSession) {
      this.sessionSpeakerIds.add(person.id);
      if (this.sessionSpeakerIds.size > 1) {
        activityLog.record({
          kind: 'system', title: 'speaker · new voice', status: 'ok',
          detail: `Now ${this.sessionSpeakerIds.size} distinct speakers this session.`,
        });
      }
    }

    // Switched to a different person → reload context and tell Yuri who it is now.
    if (this.currentPerson?.id !== person.id) {
      this.currentPerson = { id: person.id, displayName: person.displayName, isNew, pronouns: person.pronouns };
      const personMd = this.readPersonFile(person.id);
      const block = buildPersonBlock(this.currentPerson, personMd);
      this.send(ws, { type: 'person', id: person.id, displayName: person.displayName, isNew });
      activityLog.record({
        kind: 'system', title: 'speaker · identified', status: 'ok',
        detail: person.displayName ? `Speaking with ${person.displayName}` : 'New / unrecognized voice',
      });
      try {
        // Inject the speaker context mid-session (system instruction is fixed at connect).
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: `[system] ${block}` }] }],
          turnComplete: false,
        });
      } catch (err) {
        console.error('[YURI:daemon] Failed to inject speaker context:', err);
      }
    }

    return person.id;
  }

  /**
   * One-shot classification of a short clip: transcript + whether it's addressed
   * to Yuri. Generalizes the wake-word check. Retries transient (503/429) errors.
   * On final failure it returns `errored: true` so the caller can fail OPEN
   * (respond) rather than leaving Yuri mute during a Gemini outage.
   */
  private async classifyUtterance(
    base64Pcm16: string,
  ): Promise<{ transcript: string; addressed: boolean; wakePhrase: boolean; sideConversation: boolean; errored: boolean }> {
    const empty = { transcript: '', addressed: false, wakePhrase: false, sideConversation: false, errored: false };
    if (this.keyPool.keyCount === 0) return empty;

    const wavBase64 = pcm16ToWavBase64(base64Pcm16, 16000);
    const prompt =
      'You are the attention gate for a voice assistant named "Yuri". A short microphone clip ' +
      'is provided. Yuri hears EVERYTHING in the room but must only respond when the user is ' +
      'actually speaking TO her — not when the user is on a phone/video call, in a meeting, or ' +
      'talking to another person. Transcribe any speech, then classify.\n' +
      '- addressed=true ONLY if the speaker is clearly talking to the assistant: a direct ' +
      'question, command, or request to Yuri, or the wake phrase "Hey Yuri".\n' +
      '- wakePhrase=true only if it contains "Hey Yuri" / "Yuri" as a direct address.\n' +
      '- sideConversation=true if the speech is NOT for the assistant. Strong signals of this:\n' +
      '   • one side of a phone/video call — the user answers or reacts to someone you cannot ' +
      'hear ("yeah… no, tell them Monday works", "can you hear me?", "sorry, you go ahead"),\n' +
      '   • meeting/discussion talk, greetings or small talk aimed at a person ("hey, how are you", ' +
      '"nice to meet you"), replies like "yes", "okay", "haha" with no reference to Yuri,\n' +
      '   • background/TV speech, or the user thinking aloud.\n' +
      'The call or meeting may be on another device (phone, another computer) — judge ONLY from ' +
      'whether the words are aimed at Yuri, not from any assumption about what is on screen.\n' +
      'When it is ambiguous, prefer addressed=false and sideConversation=true — staying silent ' +
      'during a call is far better than interrupting it.\n' +
      'transcript should be the verbatim speech ("" if none).\n' +
      'Respond ONLY with JSON {"transcript": string, "addressed": boolean, "wakePhrase": boolean, "sideConversation": boolean}.';
    const schema = {
      type: 'object',
      properties: {
        transcript: { type: 'string' },
        addressed: { type: 'boolean' },
        wakePhrase: { type: 'boolean' },
        sideConversation: { type: 'boolean' },
      },
      required: ['transcript', 'addressed', 'wakePhrase', 'sideConversation'],
    };

    try {
      const { exhausted, data } = await this.gateCall(prompt, schema, wavBase64, 'classifier');
      // Every key/model spent → report errored so the caller fails open (don't go mute).
      if (exhausted) return { ...empty, errored: true };
      if (!data) return empty;
      return {
        transcript: typeof data.transcript === 'string' ? data.transcript.trim() : '',
        addressed: data.addressed === true,
        wakePhrase: data.wakePhrase === true,
        sideConversation: data.sideConversation === true,
        errored: false,
      };
    } catch (err: any) {
      console.error('[YURI:daemon] Utterance classify error:', err?.message || err);
      return { ...empty, errored: true };
    }
  }

  /**
   * A typed message from the app's composer (task, requirement, information, or a
   * link to process). Typed input is EXPLICIT — it bypasses the audio engagement
   * gate entirely: engage, persist as a user turn, echo to all windows, and inject
   * into the live session as an actionable request (with the current screen frame
   * attached when screen-share is active, same as addressed voice turns).
   */
  private handleUserText(session: any, text: string): void {
    this.thinkRelay.noteInput(Date.now());
    const personId = this.currentPerson?.id ?? null;
    this.engagedUntilMs = Date.now() + this.engagementCfg.windowMs;
    this.engagedPersonId = personId ?? this.engagedPersonId;
    this.pendingUserPersonId = personId;
    this.broadcast({ type: 'engagement', state: 'engaged' });
    // Echo to every window so the typed message shows in all transcripts (the
    // sender rendered it optimistically; dedupe is harmless for a display string).
    this.broadcast({ type: 'user_transcription', text, typed: true });
    activityLog.record({ kind: 'system', title: 'typed · message', status: 'ok', detail: text.slice(0, 120) });

    // Persist immediately — typed text never flows through the ASR turn buffers.
    const convId = this.currentConversationId;
    if (convId) {
      void (async () => {
        try {
          const emb = await embedText(text);
          this.conversationStore.addMessage(convId, 'user', text, { embedding: emb, personId, meta: { typed: true } });
        } catch (err) {
          console.error('[YURI:daemon] Failed to persist typed message:', err);
        }
      })();
    }

    try {
      if (this.lastVideoFrame) {
        session.sendRealtimeInput({ video: { data: this.lastVideoFrame, mimeType: 'image/jpeg' } });
      }
      // Routine results waiting for this turn ride in front of it (one turn, one reply).
      const routineNote = this.takeRoutineNote();
      session.sendClientContent({
        turns: [{
          role: 'user',
          parts: [{
            text:
              (routineNote ? `${routineNote}\n\n` : '') +
              '[The user TYPED this in the app composer — it may be a task, a requirement, information worth remembering, or a link to process.]\n\n' +
              `${text}\n\n` +
              'Handle it per your playbook: act with your tools where action is called for, save durable information to memory, and if it needs background work announce briefly out loud that you are starting. Reply in speech as usual.',
          }],
        }],
        turnComplete: true,
      });
      this.thinking.start();
    } catch (err) {
      console.error('[YURI:daemon] Failed to inject typed message:', err);
      activityLog.record({
        kind: 'error', status: 'failed', title: 'typed message failed', detail: 'Could not deliver your typed message to the live session.',
        debug: { error: describeError(err), facts: { message: text.slice(0, 200) } },
      });
    }
  }

  /** A snapshot of what Yuri is currently thinking about, oldest first. */
  private currentThoughts(): Array<{ topic: string; runningForSeconds: number }> {
    const now = Date.now();
    return [...this.inflightThinks.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((t) => ({ topic: t.topic, runningForSeconds: Math.round((now - t.startedAt) / 1000) }));
  }

  /** Push the in-flight thought list to every window (UI can show what she's working on). */
  private broadcastThoughts(): void {
    this.broadcast({ type: 'thoughts', thoughts: this.currentThoughts(), max: MAX_PARALLEL_THINKS });
  }

  /** Reads a person's profile markdown from ~/.yuri/people/<id>.md (undefined if none). */
  private readPersonFile(id: string): string | undefined {
    return this.readYuriFile(path.join('people', `${id}.md`));
  }

  /**
   * Who spoke a continuous-mode turn: the speaker identified most during it. The clip
   * that identifies them lands at the end of their speech, often just after the turn
   * completes, so wait briefly for it before falling back to the current speaker.
   */
  private async continuousTurnSpeaker(from: number, to: number): Promise<string | null> {
    for (let waited = 0; ; waited += 250) {
      const id = this.turnSpeakers.speakerFor(from, to);
      if (id) return id;
      if (waited >= 2500) return this.currentPerson?.id ?? null;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Persist the just-completed turn (user + model text) with embeddings. */
  private async flushTurn(): Promise<void> {
    const convId = this.currentConversationId;
    if (!convId) return;
    const userText = this.userTurnBuffer.trim();
    const modelText = this.modelTurnBuffer.trim();
    const turnStart = this.userTurnStartedAt;
    this.userTurnBuffer = '';
    this.modelTurnBuffer = '';
    // Continuous: Gemini took the turn on its own, so nothing set pendingUserPersonId —
    // that left almost every turn unattributed and every person profile empty.
    const turnEnd = Date.now();
    const continuous = this.liveContinuous && !!userText;
    const pendingPersonId = this.pendingUserPersonId;

    // One turn at a time: a turn waiting for its speaker must not land after the next one.
    const prev = this.turnPersisting;
    const run = (async () => {
      await prev;
      const personId = continuous
        ? await this.continuousTurnSpeaker(turnStart || turnEnd, turnEnd)
        : pendingPersonId;
      await this.persistTurn(convId, userText, modelText, personId);
    })();
    this.turnPersisting = run.catch(() => {});
    await run;
  }

  private async persistTurn(convId: string, userText: string, modelText: string, personId: string | null): Promise<void> {
    try {
      if (userText) {
        const emb = await embedText(userText);
        this.conversationStore.addMessage(convId, 'user', userText, { embedding: emb, personId });
        this.proactiveRecall(userText, emb);
      }
      if (modelText) {
        const emb = await embedText(modelText);
        this.conversationStore.addMessage(convId, 'assistant', modelText, { embedding: emb, personId });
      }
    } catch (err) {
      console.error('[YURI:daemon] Failed to persist turn:', err);
    }
  }

  /**
   * Bring up what earlier conversations said about what the user just said, ready
   * for her next turn. Reuses the vector the turn was just stored with — no extra
   * API call — and never starts a reply (turnComplete: false).
   */
  private proactiveRecall(userText: string, emb: Float32Array | null): void {
    const session = this.activeSession;
    if (!session || !worthRecalling(userText)) return;
    try {
      const picked = selectRecall({
        keyword: this.conversationStore.searchKeyword(userText, 12),
        semantic: emb ? this.conversationStore.searchSemantic(emb, 12) : [],
        inContextSince: this.recallFloorTs,
        inContext: this.recallInContextIds,
        alreadyShared: this.sharedRecallIds,
      });
      if (picked.length === 0) return;
      for (const m of picked) this.sharedRecallIds.add(m.id);
      session.sendClientContent({ turns: [{ role: 'user', parts: [{ text: formatRecall(picked) }] }], turnComplete: false });
      console.log(`[YURI:daemon] Proactive recall: ${picked.length} past snippet(s) added to context.`);
    } catch (err) {
      console.error('[YURI:daemon] Proactive recall failed:', err);
    }
  }

  /** On disconnect: flush any pending turn, then extract memory from what the watermark has not covered. */
  private async finalizeSession(): Promise<void> {
    if (!this.sessionOpen) return;
    // Cleared before the flush's await, so a second caller meanwhile is a no-op.
    this.sessionOpen = false;
    try { await this.flushTurn(); } catch (err) { console.error('[YURI:daemon] Failed to flush turn:', err); }
    await this.enqueueMemory(() => this.extractSessionMemory());
  }

  /** Queue a memory job; resolves when it is done. */
  private enqueueMemory(job: () => Promise<void>): Promise<void> {
    const run = this.memoryQueue.then(job);
    this.memoryQueue = run.catch(() => {});
    return run;
  }

  /**
   * Extract durable facts, project notes, a session summary and the updated
   * "where we left off" note from the messages after the persisted watermark —
   * ONE text-model call per window. The watermark only moves once a window is
   * done, so a crash, quit or overload leaves the gap for the next trigger
   * (session end, retry, or startup) instead of losing it. A gap larger than one
   * window is walked oldest-first, a few windows per run to bound quota.
   */
  private async extractSessionMemory(): Promise<void> {
    // Memory needs at least one Gemini key in the pool.
    if (this.keyPool.keyCount === 0) return;
    let wroteSummary = false;
    // Messages of the windows that advanced — profiles run once on all of them, after the loop.
    const extracted: StoredMessage[] = [];
    try {
      for (let pass = 0; pass < MEMORY_WINDOWS_PER_RUN; pass++) {
        const watermark = this.threadStore.getWatermark();
        const read = this.conversationStore.messagesAfter(watermark, MEMORY_WINDOW_MAX);
        const window = trimTimestampTies(read, MEMORY_WINDOW_MAX);
        if (window.length === 0) break;
        const days = [...new Set(window.map((m) => m.day ?? localDayKey(m.ts)))];
        const touched = this.vaultIndex.projectsForDays(days)
          .map((slug) => this.projectStore.get(slug))
          .filter((p): p is ProjectRecord => !!p);
        const result = await extractAndStoreMemories(window, {
          previousState: this.readWorkingState().text,
          recentWork: buildRecentWorkBlock(this.workLog.recent(5)),
          activeRoutines: this.routines.activeRoutines(),
          projects: touched.map((p) => ({ slug: p.slug, name: p.name, known: this.projectMemory.digestForExtract(p.slug) })),
        });
        if (result.projectNotes.length) {
          try {
            const n = await this.projectMemory.applyNoteUpdates(result.projectNotes, `day:${days[0]}`, (t) => this.pooledEmbed(t));
            if (n) activityLog.record({ kind: 'system', status: 'ok', title: 'memory · project notes', detail: `${n} new note(s) for ${touched.map((p) => p.name).join(', ')}` });
          } catch (err) { this.reportVaultError(err); }
        }
        if (result.state) this.writeYuriFile(WORKING_STATE_FILE, `${result.state.trim()}\n`);
        if (result.lessons.length) {
          // Corrections the user spoke, from the same extraction call (no extra request). An exact
          // repeat of an active lesson is the same row (lesson-store dedupes by text).
          try {
            const at = window[window.length - 1]?.ts ?? Date.now();
            for (const text of result.lessons) this.lessons().record({ text, source: 'spoken', ts: at });
            activityLog.record({ kind: 'system', status: 'ok', title: 'memory · lessons', detail: `Learned from what you said: ${result.lessons.join(' · ').slice(0, 200)}` });
            this.broadcast(this.lessonsStateMessage());
          } catch (err) { console.error('[YURI:daemon] lessons not saved:', err); }
        }
        const row = sessionSummaryRow(window, result.summary);
        if (row) { this.threadStore.addSessionSummary(row); wroteSummary = true; }

        let next = nextWatermark(window, result);
        if (next === null && !result.ok && !result.busy && !result.quota) {
          // A generic failure: hold, but not forever — a window that always errors is skipped on the third try.
          const hold = holdDecision(parseHoldCount(this.threadStore.getKv('memory_hold_count')), watermark);
          if (hold.advance) {
            next = window[window.length - 1].ts;
            activityLog.record({ kind: 'error', status: 'failed', title: 'memory · extraction skipped', detail: `Extraction failed ${MEMORY_HOLD_LIMIT} times on the same ${window.length} messages, so they were skipped — their memory was not saved.` });
          } else {
            this.threadStore.setKv('memory_hold_count', formatHoldCount({ watermark, count: hold.count }));
            // De-duped per watermark: the first failure there is reported, the retries are not.
            if (hold.count === 1) activityLog.record({ kind: 'error', status: 'failed', title: 'memory · extraction failed', detail: 'Memory extraction failed; it will be retried at the next session end or start.' });
          }
        }
        if (next === null) {
          // Held: this window is read again by the retry or the next trigger.
          if (result.busy) this.scheduleMemoryRetry('extract', () => { void this.enqueueMemory(() => this.extractSessionMemory()); });
          else if (result.quota) this.noteQuotaOnce('The daily Gemini quota is spent, so memory from this session was not saved yet — it will catch up at the next session end or start.');
          break;
        }
        // Advance right after the writes, with no await in between: a crash after
        // this point must not re-extract (and re-file) the same window.
        this.threadStore.setWatermark(next);
        this.threadStore.setKv('memory_hold_count', '');
        this.clearMemoryRetry('extract');
        extracted.push(...window);
        console.log(
          `[YURI:daemon] Memory extracted (${window.length} messages); +${result.factsAdded} facts, +${result.preferencesAdded} preferences${result.state ? ', state updated' : ''}`,
        );
        if (read.length < MEMORY_WINDOW_MAX) break;
      }
      if (extracted.length) await this.updatePersonProfiles(extracted);
    } catch (err) {
      console.error('[YURI:daemon] Memory extraction failed:', err);
    } finally {
      // A session summary changes the graph's day nodes.
      if (wroteSummary) this.memoryGraphChanged();
    }
  }

  /** Overload retries per memory job (`'extract'`, `'compact:<day>'`): attempts made and the pending timer. */
  private memoryRetries = new Map<string, { attempt: number; timer: NodeJS.Timeout | null }>();

  /**
   * Every text model was overloaded (503) when this memory job ran, so nothing was
   * saved. Try again later — 1, 5, then 15 min — rather than waiting for the next
   * trigger (which still covers it if these run out). `rerun` re-queues the job and
   * owns any skip-if-done check. Never used for quota errors: a spent daily quota
   * does not come back in minutes.
   */
  private scheduleMemoryRetry(key: string, rerun: () => void): void {
    const prev = this.memoryRetries.get(key);
    if (prev?.timer) clearTimeout(prev.timer);
    const attempt = prev?.attempt ?? 0;
    const delay = memoryRetryDelayMs(attempt);
    if (delay === null) {
      this.memoryRetries.delete(key);
      activityLog.record({ kind: 'system', status: 'info', title: 'memory · still busy', detail: 'Gemini stayed overloaded — memory will retry at the next session end or start.' });
      return;
    }
    if (attempt === 0) {
      activityLog.record({ kind: 'system', status: 'info', title: 'memory · busy', detail: `Gemini is overloaded — retrying in ${Math.round(delay / 60_000)} min.` });
    }
    const timer = setTimeout(() => {
      const entry = this.memoryRetries.get(key);
      if (entry) entry.timer = null;
      rerun();
    }, delay);
    this.memoryRetries.set(key, { attempt: attempt + 1, timer });
  }

  /** The job succeeded: cancel any pending retry and reset its attempts. */
  private clearMemoryRetry(key: string): void {
    const entry = this.memoryRetries.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    this.memoryRetries.delete(key);
  }

  /** The local day a memory quota note was last recorded — one per day is enough, it will not clear sooner. */
  private quotaNotedDay = '';

  private noteQuotaOnce(detail: string): void {
    const today = localDayKey(Date.now());
    if (this.quotaNotedDay === today) return;
    this.quotaNotedDay = today;
    activityLog.record({ kind: 'system', status: 'info', title: 'memory · quota', detail });
  }

  /** The CONVERSATION SO FAR block: older days as day/week/month summaries, yesterday and today verbatim, the working note. */
  private conversationSoFar(): { text: string; inContextSince: number | null; inContextIds: Set<string> } {
    const now = Date.now();
    const today = localDayKey(now);
    const { recentDays, olderDays } = classifyDays(this.threadStore.dayStats(), today);
    const recent = promptDialogue(recentDays.flatMap((d) => this.threadStore.dayMessages(d))).filter((m) => !m.archived);
    const older = loadOlderDays(olderDays, {
      daySummary: (day) => this.threadStore.getDaySummary(day)?.summary,
      sessionSummaries: (day) => this.threadStore.sessionSummariesFor([day]).map((s) => s.summary),
      messages: (day) => this.threadStore.dayMessages(day),
    });
    return buildConversationSoFar({
      today,
      yesterday: addDays(today, -1),
      olderDays: older,
      recent,
      workingNote: this.readWorkingState(),
      periods: this.periodStore.list(),
      now,
    });
  }

  /** The "where we left off" note and when it was last written. */
  private readWorkingState(): { text?: string; updatedAt?: number } {
    const text = this.readYuriFile(WORKING_STATE_FILE);
    let updatedAt: number | undefined;
    try { updatedAt = fs.statSync(path.join(os.homedir(), '.yuri', WORKING_STATE_FILE)).mtimeMs; } catch { /* none yet */ }
    return { text, updatedAt };
  }

  /**
   * For each distinct person heard this session, refresh their ~/.yuri/people/<id>.md
   * profile + stored summary from the turns they spoke in. Best-effort per person.
   */
  private async updatePersonProfiles(transcript: StoredMessage[]): Promise<void> {
    for (const personId of this.sessionSpeakerIds) {
      try {
        const turns = transcript.filter((m) => m.personId === personId);
        if (turns.length === 0) continue;
        const person = this.personStore.get(personId);
        if (!person) continue;
        const existingMd = this.readPersonFile(personId);
        const profile = await extractPersonProfile({
          displayName: person.displayName,
          personId,
          existingMd,
          transcript: turns,
        });
        if (!profile) continue;
        this.writeYuriFile(path.join('people', `${personId}.md`), profile.profileMd);
        if (profile.summary) this.personStore.setSummary(personId, profile.summary);
        this.memoryGraphChanged();
        console.log(`[YURI:daemon] Updated profile for person ${person.displayName || personId}`);
      } catch (err) {
        console.error(`[YURI:daemon] Failed to update profile for ${personId}:`, err);
      }
    }
  }

  /** Writes a file under ~/.yuri/<name>, creating parent dirs as needed. Throws on failure. */
  private writeYuriFileOrThrow(name: string, contents: string): void {
    const p = path.join(os.homedir(), '.yuri', name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, contents, 'utf-8');
  }

  /** Writes a file under ~/.yuri/<name>, creating parent dirs as needed. */
  private writeYuriFile(name: string, contents: string): void {
    try {
      this.writeYuriFileOrThrow(name, contents);
    } catch (err) {
      console.error(`[YURI:daemon] Failed to write ~/.yuri/${name}:`, err);
    }
  }

  private async handleUpdateProjectDirs(ws: WebSocket, dirs: string[], session: any): Promise<void> {
    this.config.projectDirs = dirs;

    // Persist to ~/.yuri/config.json
    try {
      this.saveConfig({ projectDirs: dirs });
    } catch (err) {
      console.error('[YURI:daemon] Failed to persist project dirs:', err);
    }

    this.send(ws, { type: 'project_dirs_updated', dirs, success: true });

    // Notify the active live session so Yuri knows about the new dirs immediately
    if (session) {
      try {
        const list = dirs.length > 0
          ? dirs.map((d) => `- ${d}`).join('\n')
          : 'None configured yet.';
        session.sendClientContent({
          turns: [{
            role: 'user',
            parts: [{ text: `[System] Your project directories have been updated:\n${list}\n\nUse listDirectory, readFile, writeFile, searchFiles, and openPath within these directories to assist the user.` }],
          }],
          turnComplete: true,
        });
      } catch (e) {
        console.error('[YURI:daemon] Failed to notify live session of project dirs:', e);
      }
    }
  }

  /**
   * Persist the full current config to ~/.yuri/config.json in the clean v2 schema. Callers update
   * `this.config` first, then call this — the whole config is re-serialized (the optional partial
   * arg is ignored; it's kept only so existing call sites read clearly).
   */
  /** Like saveConfig, but a failed write throws (for callers that must not claim a save they did not make). */
  private saveConfigOrThrow(): void {
    fs.writeFileSync(path.join(os.homedir(), '.yuri', 'config.json'), JSON.stringify(this.config, null, 2), 'utf-8');
  }

  private saveConfig(_partial?: Partial<YuriConfig>): void {
    try {
      this.saveConfigOrThrow();
    } catch (err) {
      console.error('[YURI:daemon] Failed to write config:', err);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.connectorsStateTimer) { clearTimeout(this.connectorsStateTimer); this.connectorsStateTimer = null; }
    // Running routine jobs are not cancelled here; a run still `running` is failed as interrupted on next start.
    this.routines.stop();
    if (this.routinesStateTimer) { clearTimeout(this.routinesStateTimer); this.routinesStateTimer = null; }
    if (this.specialistsStateTimer) { clearTimeout(this.specialistsStateTimer); this.specialistsStateTimer = null; }
    if (this.specialistsPromptTimer) { clearTimeout(this.specialistsPromptTimer); this.specialistsPromptTimer = null; }
    if (this.backfillTimer) { clearInterval(this.backfillTimer); this.backfillTimer = null; }
    if (this.activityPruneTimer) { clearInterval(this.activityPruneTimer); this.activityPruneTimer = null; }
    if (this.focusWatchStop) { this.focusWatchStop(); this.focusWatchStop = null; }
    this.screenSampler?.stop();
    if (this.suggestionsTimer) { clearInterval(this.suggestionsTimer); this.suggestionsTimer = null; }
    this.suggestions?.stop();
    if (this.screenRetryTimer) { clearTimeout(this.screenRetryTimer); this.screenRetryTimer = null; }
    if (this.periodRollerTimer) { clearInterval(this.periodRollerTimer); this.periodRollerTimer = null; }
    if (this.harnessLearnerTimer) { clearInterval(this.harnessLearnerTimer); this.harnessLearnerTimer = null; }
    this.compactor.stop();
    this.spendLedger.dispose();
    this.calendarGlance?.stop();
    this.closeSession();
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }
    if (this.socketAuth) removeTokenFile(this.socketAuth.token);
  }
}
