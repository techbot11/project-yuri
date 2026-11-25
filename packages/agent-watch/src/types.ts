// The one shape every agent session takes in the notch, whoever started it: Yuri's own
// jobs and the user's terminal sessions alike, so the UI never branches on the source.

/** Every agent the notch can watch: the one list the node adapters, the daemon's message checks and the UI derive from. */
export const WATCHED_AGENTS = ['claude', 'opencode', 'antigravity', 'hermes'] as const
export type WatchedAgentName = (typeof WATCHED_AGENTS)[number]
export const isWatchedAgent = (v: unknown): v is WatchedAgentName =>
  typeof v === 'string' && (WATCHED_AGENTS as readonly string[]).includes(v)

export type AgentKind = 'yuri' | 'opencode' | 'claude' | 'antigravity' | 'hermes'

export type SessionState = 'working' | 'waiting' | 'asks' | 'idle' | 'done' | 'error' | 'not_responding'

export interface RequestChoice {
  id: string
  label: string
  /** The choice ↩ picks. */
  primary?: boolean
}

/** One question an agent asks the user, with the answers it offers. */
export interface RequestQuestion {
  question: string
  header?: string
  options: string[]
  multiSelect: boolean
  /** Free text is allowed besides the options (opencode forms): the card adds an "Other…" field. */
  custom?: boolean
}

/** Something a session is waiting on the user for. */
export interface PendingRequest {
  id: string
  kind: 'approval' | 'question'
  title: string
  detail?: string
  choices: RequestChoice[]
  /** For a question: what to ask and the options to pick from (rendered as buttons). */
  questions?: RequestQuestion[]
  askedAt: number
}

/** What the notch can do with one agent's session; the UI shows only the controls that are true. */
export interface AgentCapabilities {
  watch: boolean
  approve: boolean
  /** How text reaches the session: typed into its iTerm tab, via the user's OpenCode service API, or not at all. */
  send: 'iterm' | 'server' | false
  launch: boolean
  reachYuri: boolean
}

export interface NotchSession {
  id: string
  agent: AgentKind
  /** 'ide': a Yuri IDE session (listed and remembered like the user's, but never typed into via iTerm). */
  source: 'yuri' | 'user' | 'ide'
  name: string
  folder?: string
  /** Where it runs, for grouping and the row ("iTerm"). */
  where?: string
  state: SessionState
  activity?: string
  model?: string
  effort?: string
  /** Tokens in the model's context (input + cache), from the latest transcript usage; the window size is unknown. */
  contextTokens?: number
  pending: PendingRequest[]
  startedAt: number
  updatedAt: number
  /** The agent's own session id (user sessions). */
  sessionId?: string
  /** Raw working directory (`folder` is the tildified display form). */
  cwd?: string
  /** Raw `ITERM_SESSION_ID` of the tab it runs in; never set for a viaServer row. */
  term?: string
  /** Seen on the user's OpenCode v2 service (sends go through its API, not a tab). */
  viaServer?: boolean
}
