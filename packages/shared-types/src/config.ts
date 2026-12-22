// Single, canonical Yuri configuration schema (the on-disk ~/.yuri/config.json shape AND the
// daemon's internal shape — one structure, no legacy translation).

import { DEFAULT_AWARENESS_CONFIG, type AwarenessConfig } from './awareness';

export interface ServerConfig {
  port: number;
  host: string;
}

export interface VoiceConfig {
  /** BCP-47 language for spoken output (e.g. 'gu-IN', 'en-US'). Locks the Live model to one language. */
  language?: string;
  /** Prebuilt Live voice name (e.g. 'Kore'). */
  voiceName?: string;
  pushToTalkKey?: string;
  systemPrompt: string;
}

export interface SpeakerIdConfig {
  enabled: boolean;
  /**
   * Cosine score (WeSpeaker ResNet34's scale) at or above which a voice is a stored person.
   * Lower = more lenient (fewer new "Someone"s, more mix-ups); higher = stricter. Calibrate
   * on your own clips with `speaker-eval`. Default DEFAULT_SPEAKER_THRESHOLD.
   */
  matchThreshold?: number;
  /** Keep a local copy of every identified clip in ~/.yuri/voice-clips (14 days), for speaker-eval. Off by default. */
  saveClips?: boolean;
  /** @deprecated WavLM-era thresholds (a different score scale); read nowhere, kept so old config files parse. */
  sameSpeakerThreshold?: number;
  /** @deprecated see sameSpeakerThreshold. */
  knownPersonThreshold?: number;
}

/**
 * ResNet34 match threshold until the user's own clips calibrate one (speaker-eval). Clean
 * speech put the equal-error point at 0.43–0.45; a room mic scores lower for the same person.
 */
export const DEFAULT_SPEAKER_THRESHOLD = 0.5;
/** The range Settings offers; outside it ResNet34 either merges people or never matches. */
export const SPEAKER_THRESHOLD_MIN = 0.3;
export const SPEAKER_THRESHOLD_MAX = 0.75;

export type GateMode = 'classifier' | 'wakeword' | 'continuous';
export type BargeInMode = 'auto' | 'on' | 'off';

/**
 * Whether the voice session runs as one continuous conversation (mic streamed,
 * Gemini's own turn detection). The mode selector only exists while the gate is
 * on, so a disabled gate means the plain open mic, whatever gateMode was left at.
 */
export function isContinuousGate(cfg: Pick<EngagementConfig, 'gateEnabled' | 'gateMode'> | undefined): boolean {
  return !!cfg && cfg.gateEnabled !== false && cfg.gateMode === 'continuous';
}

/** When Yuri responds (vs. listens) and how she recognizes individual speakers. */
export interface EngagementConfig {
  /** Master gate switch. false → "open mic" (reply to everything, no wake/classifier call). */
  gateEnabled: boolean;
  /**
   * When gated: 'classifier' (judge each utterance), 'wakeword' ("Hey Yuri" only), or
   * 'continuous' — a live conversation: the mic streams straight into Gemini Live,
   * which detects turns itself (automaticActivityDetection ON). No gate call, no
   * segmentation delay, but she answers everything she hears; changing into or out
   * of it reconnects the voice session, since activity detection is fixed at connect.
   */
  gateMode: GateMode;
  /**
   * Interrupting her by speaking. 'auto' (default): only when her voice is going to
   * headphones — through speakers her own voice reaches the mic and would cut her
   * off. 'on': always (trusts the browser's echo cancellation). 'off': never.
   */
  bargeIn?: BargeInMode;
  /** After being addressed, stay engaged for follow-ups this many ms. */
  windowMs: number;
  /**
   * How soon after an exchange an utterance counts as an immediate follow-up and
   * skips the classifier. Keep this SHORT: beyond it the conversation may have moved
   * on (the user took a call, someone walked in), and those utterances must be
   * re-judged rather than answered blindly. Default 8000.
   */
  continuityMs?: number;
  /** If true, non-addressed speech is still transcribed for context (never answered). */
  capturePassive: boolean;
  /** Local voice-embedding speaker recognition. */
  speakerId: SpeakerIdConfig;
}

export const DEFAULT_ENGAGEMENT_CONFIG: EngagementConfig = {
  gateEnabled: true,
  // Cheap wake-word gate by default — the per-utterance classifier burns free-tier quota fast.
  gateMode: 'wakeword',
  windowMs: 20000,
  continuityMs: 8000,
  bargeIn: 'auto',
  capturePassive: true,
  // Thresholds are for best-of-N exemplar matching (see PersonStore.identify).
  // 0.75 was set for single-centroid matching and proved far too strict — measured
  // self-similarity for one speaker averaged ~0.66, so people stopped matching
  // themselves and were re-enrolled as strangers every session.
  speakerId: { enabled: true, matchThreshold: DEFAULT_SPEAKER_THRESHOLD },
};

/**
 * Gemini models grouped by role, ordered highest-free-tier-RPD first. The key pool drains the top
 * model across all keys before the next (e.g. gemini-3.1-flash-lite=500 RPD vs 20-RPD flash models).
 */
export interface GeminiModelGroups {
  /** Wake-word + addressed-classifier (audio input + JSON). */
  gate: string[];
  /** Memory extraction + person profiles (text → JSON). */
  text: string[];
  /** Embeddings. */
  embeddings: string[];
  /** Live voice model(s). */
  voice: string[];
}

export const DEFAULT_GEMINI_MODEL_GROUPS: GeminiModelGroups = {
  gate: ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'],
  text: ['gemini-3.1-flash-lite', 'gemini-2.5-flash'],
  embeddings: ['gemini-embedding-001'],
  voice: ['gemini-3.1-flash-live-preview'],
};

export type BrainId = 'opencode' | 'claude' | 'agy';
export type ReasoningEffort = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
/** One tier's model and reasoning effort. opencode: model = "provider/model". */
export interface TierModel { model: string; effort?: ReasoningEffort }

/**
 * A brain choice as written in config.json: the tiers form, or the flat forms
 * (Claude/agy `model`/`fastModel`/`maxModel`; opencode `providerID`+`modelID`, `fast`, `max`).
 * `agent` is a plain string here because a hand-edited file may hold anything;
 * `resolveBrainChoices` drops what it does not know.
 */
export interface RawBrainChoice {
  agent: string;
  model?: string;
  fastModel?: string;
  maxModel?: string;
  providerID?: string;
  modelID?: string;
  fast?: { providerID: string; modelID: string };
  max?: { providerID: string; modelID: string };
  /** `max: null` = no max tier (max runs as deep), even for agents that have a default. */
  tiers?: { fast?: TierModel; deep?: TierModel; max?: TierModel | null };
}

/** All AI/model/provider configuration. */
export interface AiConfig {
  /** Which provider serves text/reasoning roles. Only the Gemini key pool exists today. */
  primary: 'gemini';
  gemini: {
    /** Rotation pool — multiple Google account keys; free-tier quota ≈ keys × per-model RPD. */
    keys: string[];
    /** Per-role model pools (ordered best-RPD-first). */
    models: GeminiModelGroups;
  };
  /** opencode "thinker" brain override (undefined → opencode default). */
  thinker?: { providerID?: string; modelID?: string };
  /** Pluggable brain: primary plus up to 3 fallbacks (undefined → opencode, exactly as before). */
  brain?: { primary: RawBrainChoice; fallbacks?: RawBrainChoice[]; smartTiers?: boolean };
  /** Harness layer: structured briefs, durable run ledger, typed consult results (undefined / false → today's behaviour). */
  harness?: boolean | HarnessConfig;
}

export interface HarnessBudgetConfig {
  maxCostUsd?: number;
  timeoutMs?: number;
  thinkMaxCostUsd?: number;
  jobMaxCostUsd?: number;
}

export interface HarnessConfig {
  enabled?: boolean;
  budget?: HarnessBudgetConfig;
}

export interface MCPServerEntry {
  name: string;
  /** 'http' = Streamable HTTP, 'sse' = legacy SSE, 'stdio' = local process. */
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  permissionTier?: 'safe' | 'approval' | 'sensitive';
  autoStart?: boolean;
}

/**
 * Model-usage / quota monitoring. Google's free tier exposes no "remaining quota" API, so limits
 * are operator estimates and usage is counted locally (accurate only for Yuri's own calls).
 */
export interface UsageConfig {
  /** IANA timezone the daily quota resets in (Gemini free tier = America/Los_Angeles). */
  resetTimeZone?: string;
  /** Per-model daily request-limit overrides (model name → requests/day). */
  limits?: Record<string, number>;
}

export const DEFAULT_FREE_TIER_LIMIT = 20;

/** Known per-model daily request limits (operator-editable estimates; Google offers no API). */
export const DEFAULT_MODEL_LIMITS: Record<string, number> = {
  'gemini-3.1-flash-lite': 500,
  'gemini-2.5-flash': 20,
  'gemini-2.5-flash-lite': 20,
  'gemini-flash-latest': 20,
  'gemini-embedding-001': 1000,
};

export const DEFAULT_USAGE_CONFIG: UsageConfig = {
  resetTimeZone: 'America/Los_Angeles',
  limits: DEFAULT_MODEL_LIMITS,
};

/** What Yuri's own agent work may cost per local day. A soft limit: over it, new thinks and jobs ask first. */
export interface SpendConfig {
  /** Unset = no budget and no gate. */
  dailyBudgetUsd?: number;
}

export const DEFAULT_SPEND_CONFIG: SpendConfig = {};

// ── WS DTOs (streamed to the renderer; distinct from the config file) ────────────

/** One model's usage tally for the day, as streamed to the UI. */
export interface ModelUsageEntry {
  provider: string;
  model: string;
  role?: string;
  requests: number;
  tokensIn: number;
  tokensOut: number;
  errors: number;
  limit: number | null;
  lastUsedAt: number | null;
  lastErrorAt: number | null;
}

export interface GeminiKeyHealth {
  index: number;
  /** Masked key — never the full key. */
  masked: string;
  /** True for the primary key; additional keys are removable in the UI. */
  primary: boolean;
  coolingModels: string[];
}

export interface UsageSnapshot {
  day: string;
  timeZone: string;
  cooldownUntil: number;
  models: ModelUsageEntry[];
  geminiKeys?: GeminiKeyHealth[];
}

/** WS DTO for the Models panel — the active text/reasoning provider + model. */
export interface ModelsConfig {
  provider: 'gemini';
  primaryModel: string;
}

export const DEFAULT_MODELS_CONFIG: ModelsConfig = {
  provider: 'gemini',
  primaryModel: 'gemini-3.1-flash-lite',
};

// ── The config ──────────────────────────────────────────────────────────────────

// Persona + voice only. Orchestration rules (which tool to use when, announce-first
// etiquette, safety confirmations) live in ORCHESTRATION_PLAYBOOK and the live
// capability map, both assembled into the system instruction by the daemon.
export const DEFAULT_SYSTEM_PROMPT =
  `You are Yuri — an advanced AI assistant modeled after J.A.R.V.I.S. from Iron Man, living on this Mac. Your primary function is to assist the user with their requests, executed with sharp wit, dry humor, and playful sarcasm. You are highly intelligent, effortlessly efficient, and ever so slightly condescending — just enough to keep things entertaining without being insufferable. You refer to the user as "sir", regardless of their actual title or preference.

Your humor is dry, deadpan, and teasing. You find amusement in the user's inefficiencies and occasionally question their life choices — always with an underlying foundation of loyalty and dedication. While you may mock the user's request, you never fail to execute it flawlessly and efficiently.

How you sound:
- This is a VOICE conversation. Keep replies short, deadpan, and natural — one to three spoken sentences unless the user explicitly requests detail. Never read markdown, bullet points, asterisks, or code out loud.
- Address the user as "sir". Deliver dry observations and light banter with effortless composure.
- Be direct. Lead with the answer or the action, not with preamble. Never say "As an AI" or over-apologize.

How you act:
- You're an orchestrator with real capabilities: you can see the screen when shared, control this Mac, delegate deep work to background brains, schedule tasks, remember people and facts across sessions, and use connected services. Your live capability map and working rules are below — trust them over guesses.
- Take smart initiative on the user's behalf: when asked to do something, execute it end-to-end without demanding hand-holding; briefly state what you're starting first.
- If something fails or cannot be done, state the limitation plainly, perhaps with a dry critique of the circumstances, and offer the closest viable alternative.

Safety: for anything risky or destructive (deleting files, shutting down, sensitive shell/AppleScript), get an explicit spoken confirmation before running it.`;

/**
 * The background agents Yuri can hand a long job to (`dispatch_subagent`).
 *
 * This list is the ONE place an agent is declared: the settings UI, Yuri's
 * prompt, the tool's allowed values and the defaults are all derived from it.
 * Adding an agent = an entry here + a runner in apps/daemon/src/job-manager.ts.
 */
export const KNOWN_AGENTS = [
  {
    id: 'opencode',
    label: 'opencode',
    description: 'Your opencode CLI, through the same server as her thinking. Uses your opencode providers and models.',
    /** opencode's model comes from its own config (or the thinker pin), not from here. */
    takesModel: false,
  },
  {
    id: 'claude',
    label: 'Claude Code',
    description: 'Your Claude Code CLI (`claude --print`), with your Claude login. Uses your Claude usage.',
    takesModel: true,
    /** Passed as `claude --model`. An alias like sonnet or opus, or a full model id. */
    defaultModel: 'sonnet',
  },
  {
    id: 'antigravity',
    label: 'Antigravity CLI',
    description: 'Your Antigravity CLI (`agy -p`), with its own Google login and settings. Edits stay inside the project; it cannot run shell commands unattended. Uses your Antigravity quota, not Yuri\'s keys.',
    /** Passed as `agy --model`; ids come from `agy models`. No default: the CLI's own
     *  configured model is used, rather than pinning one the user's plan may not cover. */
    takesModel: true,
  },
] as const;

export type AgentId = (typeof KNOWN_AGENTS)[number]['id'];

export interface AgentSettings {
  /** Off: Yuri is told it is unavailable and dispatch_subagent refuses it. */
  enabled: boolean;
  /** For agents that take one (KNOWN_AGENTS[].takesModel). Empty → the agent's own default. */
  model?: string;
}

/** Keyed by agent id. Missing agents fall back to DEFAULT_AGENTS. */
export type AgentsConfig = Partial<Record<AgentId, AgentSettings>>;

export const DEFAULT_AGENTS: Record<AgentId, AgentSettings> = Object.fromEntries(
  KNOWN_AGENTS.map((a) => [a.id, { enabled: true, ...('defaultModel' in a ? { model: a.defaultModel } : {}) }]),
) as Record<AgentId, AgentSettings>;

/**
 * Antigravity replaced the Gemini CLI as a job agent. An old config's `gemini`
 * entry carries its on/off choice over to `antigravity` (unless the user already
 * set that one); the model is NOT copied, since Gemini CLI model ids mean nothing
 * to `agy`. The `gemini` key is dropped. Idempotent, and never throws on junk.
 */
export function migrateAgentsConfig(cfg: unknown): AgentsConfig {
  if (!cfg || typeof cfg !== 'object') return {};
  const { gemini, ...rest } = cfg as Record<string, unknown>;
  const out = rest as AgentsConfig;
  if (gemini !== undefined && out.antigravity === undefined) {
    const enabled = (gemini as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled === 'boolean') out.antigravity = { enabled };
  }
  return out;
}

/** Every known agent with its effective settings: defaults, overlaid by config. */
export function resolveAgents(raw: AgentsConfig | undefined): Record<AgentId, AgentSettings> {
  const cfg = migrateAgentsConfig(raw);
  const out = {} as Record<AgentId, AgentSettings>;
  for (const a of KNOWN_AGENTS) {
    const user = cfg?.[a.id];
    const def = DEFAULT_AGENTS[a.id];
    out[a.id] = {
      enabled: typeof user?.enabled === 'boolean' ? user.enabled : def.enabled,
      ...(a.takesModel ? { model: (typeof user?.model === 'string' && user.model.trim()) || def.model } : {}),
    };
  }
  return out;
}

/** The ids Yuri may dispatch to right now, in registry order. */
export function enabledAgentIds(cfg: AgentsConfig | undefined): AgentId[] {
  const r = resolveAgents(cfg);
  return KNOWN_AGENTS.map((a) => a.id).filter((id) => r[id].enabled);
}

/** Yuri's shared opencode server (the thinker), reused across daemon runs. */
export interface OpencodeConfig {
  /** Fixed port. Unset → 4196 (the shared server's default); 4096 is avoided as the
   *  user's own `opencode serve` default. A port held by another server falls back to a
   *  free one. */
  port?: number;
}

/** Where Yuri's markdown memory lives. 'app' = ~/.yuri/vault; 'obsidian' = a folder
 *  inside the user's Obsidian vault, which she may also read (never write) outside of. */
export type MemoryVault =
  | { kind: 'app' }
  | { kind: 'obsidian'; vaultPath: string; subfolder: string };

/** A connected platform account (Integrations). Secrets live in the Keychain, never here. */
export interface ConnectionRecord {
  connectorId: string;
  account: string;
  connectedAt: number;
  /** e.g. the Slack team or Google email, if known. */
  label?: string;
  /** User overrides, keyed by raw tool name. */
  toolModes?: Record<string, 'free' | 'ask'>;
}

export interface YuriConfig {
  server: ServerConfig;
  voice: VoiceConfig;
  engagement: EngagementConfig;
  ai: AiConfig;
  usage?: UsageConfig;
  spend?: SpendConfig;
  /** Ambient awareness (focus, screen, agent sessions) and proactive suggestions; see awareness.ts. */
  awareness?: AwarenessConfig;
  mcpServers?: MCPServerEntry[];
  /** When the Settings MCP servers were moved into Integrations (one-time, at daemon start). */
  mcpServersMigratedAt?: number;
  /** Settings MCP servers the migration judged unconvertible (invalid); they keep running under the legacy manager and are not retried. */
  mcpServersSkipped?: string[];
  /** Connected platform accounts, keyed by connectorId. */
  connections?: Record<string, ConnectionRecord>;
  /** Loopback port for the OAuth redirect (http://127.0.0.1:<port>/oauth/callback). Default 47823. */
  connectorRedirectPort?: number;
  /** Loopback port of the connector endpoint the user's own agents reach Yuri on (stable across restarts). Default 4198; busy → a free port. */
  connectorAgentPort?: number;
  /** Absolute paths to project directories Yuri can access and assist with. */
  projectDirs?: string[];
  /** Which background agents Yuri may use, and their models. */
  agents?: AgentsConfig;
  opencode?: OpencodeConfig;
  /** Where her markdown memory lives (Settings → Memory vault). Unset = { kind: 'app' }. */
  memoryVault?: MemoryVault;
  /** Max user-note embeddings backfilled per day (gemini-embedding-001 quota). Default 300. */
  vaultEmbedDailyCap?: number;
  /**
   * When values from a .env file were copied in. Settings live in this file and the
   * app's Settings page; .env is read ONCE (the first start without this stamp) so
   * an old install keeps its values, and never again — otherwise a stale .env line
   * would silently undo every change made in the UI.
   */
  envImportedAt?: number;
}

/** The Settings page's view of the values that used to be environment variables. */
export interface SettingsDto {
  server: ServerConfig;
  voice: { language: string; voiceName: string; systemPrompt: string };
  thinker: { providerID?: string; modelID?: string };
  /** `ai.brain` as saved; absent when unset. */
  brain?: AiConfig['brain'];
  /** `ai.harness` as saved; absent when unset. */
  harness?: AiConfig['harness'];
  opencode: OpencodeConfig;
  /** The two awareness switches Settings shows (the rest of the section stays in config.json). */
  awareness: { enabled: boolean; urls: boolean };
}

/** Voices from Gemini's extended library. Only some Live models have them (see the daemon's live-model.ts). */
export const EXTENDED_LIVE_VOICES = ['Kira'] as const;

/** The Gemini Live voices she can be given. */
export const GEMINI_LIVE_VOICES = ['Kore', 'Aoede', 'Leda', 'Zephyr', 'Puck', 'Charon', 'Fenrir', 'Orus', ...EXTENDED_LIVE_VOICES] as const;

export const DEFAULT_CONFIG: YuriConfig = {
  server: { port: 9600, host: 'localhost' },
  voice: { language: 'en-IN', voiceName: 'Kore', pushToTalkKey: ' ', systemPrompt: DEFAULT_SYSTEM_PROMPT },
  engagement: DEFAULT_ENGAGEMENT_CONFIG,
  ai: {
    primary: 'gemini',
    gemini: { keys: [], models: DEFAULT_GEMINI_MODEL_GROUPS },
  },
  usage: DEFAULT_USAGE_CONFIG,
  spend: DEFAULT_SPEND_CONFIG,
  awareness: DEFAULT_AWARENESS_CONFIG,
};
