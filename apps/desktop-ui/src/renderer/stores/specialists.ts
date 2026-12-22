import { create } from 'zustand'
import type { SpecialistColor, SpecialistTimeLimit } from '../lib/team/specialist-ui'

export type SpecialistPermissionUI = 'readonly' | 'ask' | 'edits'

export interface SpecialistUI {
  id: string
  name: string
  initials: string
  goodAt: string
  instructions: string
  agent: 'opencode' | 'claude' | 'agy' | string
  model: string
  effort: string
  permission: SpecialistPermissionUI
  folders: string[]
  connectors: string[]
  skills: string[]
  color: SpecialistColor
  timeLimitMin: SpecialistTimeLimit
  /** Auto mode: safe commands run with no card and Yuri decides the rest. Off on a daemon from before it existed. */
  autoMode?: boolean
  enabled: boolean
  source: { kind: 'claude-agent' | 'opencode-agent'; path: string; importedAt: number; sha256: string } | null
  createdAt: number
  updatedAt: number
  changedBy: 'user' | 'yuri'
  changedOnDisk?: boolean
}

export type SpecialistImportKindUI = 'claude-agent' | 'opencode-agent'
export interface SpecialistImportUI {
  path: string
  kind: SpecialistImportKindUI
  name: string
  description: string
  body: string
  model?: string
  sha256: string
  duplicateOf: string[]
}

export interface ChangeUI {
  versionId: string
  specialistId: string
  name: string
  reason: string
  at: number
}

export interface OpResult {
  ok: boolean
  id?: string
  errors?: Record<string, string>
}

export interface HistoryRowUI {
  jobId: string
  specialistId?: string
  specialistName?: string
  task: string
  status: string
  outcome: string
  brain: string
  model: string
  startedAt: number
  endedAt: number | null
  costUsd: number | null
  tokensIn: number
  tokensOut: number
  flagged?: boolean
}

export interface HistoryStateUI {
  rows: HistoryRowUI[]
  hasMore: boolean
  requestId: string
}

export type DecisionKind = 'edit' | 'shell' | 'read' | 'connector' | 'subagent' | 'other'
export type DecisionValue = 'allow' | 'deny' | 'user'
export type ReasonType = 'hard_line' | 'grant' | 'rule' | 'verdict_rule' | 'brain' | 'brain_timeout' | 'cap' | 'headless'
export interface DecisionRowUI {
  id: string
  at: number
  runId: string
  specialistId: string
  kind: DecisionKind
  target: string
  decision: DecisionValue
  reasonType: ReasonType
  reason: string
  verdict: null | 'wrong' | 'always_fine'
  costUsd: number | null
}
export interface BuiltinDefaultUI {
  key: string
  kind: DecisionKind
  pattern: string
  decision: 'allow' | 'deny'
  editorsOnly: boolean
  enabled: boolean
}

export interface PolicyRuleUI {
  id: string
  kind: DecisionKind | 'guidance'
  pattern: string
  decision: 'allow' | 'deny'
  /** `card_always`: what you always allowed for one specialist from a permission card (an exact grant, not a rule). */
  source: 'user_verdict' | 'user_edit' | 'default' | 'card_always'
  createdAt: number
  specialistId: string | null
}
export interface DecisionsPageUI {
  rows: DecisionRowUI[]
  hasMore: boolean
  requestId: string
}

interface SpecialistsStore {
  specialists: SpecialistUI[]
  changedByYuri: ChangeUI[]
  opResults: Record<string, OpResult>
  history: HistoryStateUI
  imports: SpecialistImportUI[]
  decisions: DecisionsPageUI
  liveDecisions: DecisionRowUI[]
  policy: PolicyRuleUI[]
  builtins: { hardLines: string[]; defaults: BuiltinDefaultUI[] }
  decisionsSeenAt: number
  seenChangesAt: number
  /** A specialist another surface (the run drawer) asked the Team page to open for editing; TeamView takes it. */
  editRequest: string | null

  historyRequestId: string | null
  decisionsRequestId: string | null
  setExpectedHistoryRequestId: (id: string | null) => void
  setExpectedDecisionsRequestId: (id: string | null) => void

  setState: (data: { specialists: SpecialistUI[]; changedByYuri?: ChangeUI[]; seenChangesAt?: number }) => void
  setOpResult: (requestId: string, res: OpResult) => void
  setHistory: (hist: HistoryStateUI) => void
  setImports: (offers: SpecialistImportUI[]) => void
  dismissImport: (path: string) => void
  setDecisions: (page: DecisionsPageUI) => void
  clearDecisions: () => void
  addLiveDecision: (row: DecisionRowUI) => void
  setPolicy: (rules: PolicyRuleUI[]) => void
  setBuiltins: (builtins: { hardLines: string[]; defaults: BuiltinDefaultUI[] }) => void
  markDecisionsSeen: (upTo?: number) => void
  markChangesSeen: () => void
  requestEdit: (specialistId: string | null) => void
}

export const useSpecialistsStore = create<SpecialistsStore>((set) => ({
  specialists: [],
  changedByYuri: [],
  opResults: {},
  history: { rows: [], hasMore: false, requestId: '' },
  imports: [],
  decisions: { rows: [], hasMore: false, requestId: '' },
  liveDecisions: [],
  policy: [],
  builtins: { hardLines: [], defaults: [] },
  decisionsSeenAt: 0,
  seenChangesAt: 0,
  editRequest: null,
  historyRequestId: null,
  decisionsRequestId: null,

  setExpectedHistoryRequestId: (id) => set({ historyRequestId: id }),
  setExpectedDecisionsRequestId: (id) => set({ decisionsRequestId: id }),

  setState: (data) =>
    set((state) => ({
      specialists: data.specialists,
      changedByYuri: data.changedByYuri ?? state.changedByYuri,
      seenChangesAt: data.seenChangesAt !== undefined ? data.seenChangesAt : state.seenChangesAt,
    })),

  // Only the latest answers matter (the form reads its own save); keep the newest 50, not every one ever.
  setOpResult: (requestId, res) =>
    set((state) => ({
      opResults: Object.fromEntries([...Object.entries(state.opResults), [requestId, res]].slice(-50)),
    })),

  setHistory: (history) =>
    set((state) => {
      if (state.historyRequestId && history.requestId !== state.historyRequestId) return state
      return { history }
    }),

  setImports: (imports) => set({ imports }),

  dismissImport: (path) => set((state) => ({ imports: state.imports.filter((offer) => offer.path !== path) })),

  setDecisions: (page) =>
    set((state) => {
      if (state.decisionsRequestId && page.requestId !== state.decisionsRequestId) return state
      return {
        decisions: {
          ...page,
          rows: [...state.decisions.rows, ...page.rows]
            .reduce<DecisionRowUI[]>((rows, row) => {
              const existing = rows.findIndex((item) => item.id === row.id)
              if (existing >= 0) rows[existing] = row
              else rows.push(row)
              return rows
            }, [])
            .sort((a, b) => b.at - a.at),
        },
      }
    }),

  clearDecisions: () => set({ decisions: { rows: [], hasMore: false, requestId: '' } }),

  addLiveDecision: (row) =>
    set((state) => {
      const liveDecisions = [row, ...state.liveDecisions.filter((item) => item.id !== row.id)]
        .sort((a, b) => b.at - a.at)
        .slice(0, 200)
      const rows = [row, ...state.decisions.rows.filter((item) => item.id !== row.id)]
        .sort((a, b) => b.at - a.at)
      return { liveDecisions, decisions: { ...state.decisions, rows } }
    }),

  setPolicy: (policy) => set({ policy }),

  setBuiltins: (builtins) => set({ builtins }),

  markDecisionsSeen: (upTo) => set((state) => {
    const seenAt = Math.max(state.decisionsSeenAt, upTo ?? 0, ...state.liveDecisions.map((row) => row.at))
    return seenAt === state.decisionsSeenAt ? state : { decisionsSeenAt: seenAt }
  }),

  markChangesSeen: () => set({ seenChangesAt: Date.now() }),

  requestEdit: (editRequest) => set({ editRequest }),
}))
