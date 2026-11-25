export type { MemoryStore } from './memory-store';
export { SessionStore } from './session-store';
export type { ConversationTurn, MemoryConfig } from './types';
export { DEFAULT_MEMORY_CONFIG } from './types';

// SQLite-backed durable memory + conversation history.
export { openDb, getDb } from './db';
export type { DB } from './db';
export {
  createGeminiEmbedder,
  cosineSim,
  vecToBlob,
  blobToVec,
} from './embeddings';
export type { Embedder } from './embeddings';
export { ConversationStore, MAIN_CONVERSATION_ID, SEMANTIC_WINDOW_MS } from './conversation-store';
export { pruneRetention, RETENTION } from './retention';
export type { RetentionCounts } from './retention';
export { ThreadStore } from './thread-store';
export { migrateToMainThread } from './thread-migration';
export type { DaySummary, SessionSummary, DayStat, ThreadDay, ThreadPage } from './thread-store';
export { fuseRankings, recencyMultiplier, RRF_K } from './hybrid-search';
export type { FusionOptions } from './hybrid-search';
export type {
  MessageRole,
  StoredMessage,
  SemanticHit,
} from './conversation-store';

export * from './persistent-store';

export { PersonStore, LEGACY_VOICE_MODEL } from './person-store';
export type { Person, IdentifyResult, PersonScore } from './person-store';

export { TaskStore } from './task-store';
export { RoutineStore, WEEKDAYS } from './routine-store';
export { SpecialistStore } from './specialist-store';
export { SpecialistDecisionStore } from './specialist-decision-store';
export type { DecisionKind, DecisionValue, ReasonType, DecisionRow, PolicyRule, PolicyKind } from './specialist-decision-store';
export type { SpecialistVersion } from './specialist-store';
export type {
  Weekday, RoutineSchedule, RoutineDelivery, RoutineRunStatus, DeliveredVia, Routine, RoutineRun,
} from './routine-store';
export { WorkLogStore, OUTCOME_CAP } from './work-log-store';
export { ActivityStore } from './activity-store';
export type { StoredActivity, ActivityPageQuery } from './activity-store';
export { AwarenessStore, AWARENESS_KEEP_MS } from './awareness-store';
export type { StoredAwareness, AwarenessEventInput, AwarenessPageQuery } from './awareness-store';
export {
  LessonStore, LESSON_TEXT_CAP, LESSON_MONTH_MS, lessonScore, isSuperseded,
} from './lesson-store';
export type {
  StoredLesson, LessonInput, LessonSource, LessonStatus, ScoreableLesson,
} from './lesson-store';
export { PlaybookVersionStore } from './playbook-version-store';
export type { PlaybookVersion, PlaybookVersionInput } from './playbook-version-store';
export { ProjectStore, projectSlug } from './project-store';
export type { ProjectRecord } from './project-store';
export type { WorkLogEntry, HistoryQuery, HistoryPage, HistoryRow } from './work-log-store';
export type { TaskKind, TaskStatus, TaskAction, StopWhen, BackgroundTask } from './task-store';

export { UsageStore, usageDayKey } from './usage-store';
export type { ModelUsage, UsageDelta } from './usage-store';
export { SpendStore } from './spend-store';
export type { SpendSource, SpendEntryInput } from './spend-store';

export { VaultIndex } from './vault-index';
export type { VaultNoteRecord, IndexedNoteInput, VaultSearchHit } from './vault-index';
export { toFtsQuery } from './conversation-store';

export { localDayKey, addDays, localDayBounds, msUntilNextLocalMidnight } from './day-key';
export { PeriodStore } from './period-store';
export type { PeriodSummary } from './period-store';

export { HarnessStore } from './harness-store';
export { IdeStore } from './ide-store';
export type {
  HarnessOutcome,
  HarnessRunStatus,
  HarnessRunInput,
  HarnessRun,
  HarnessAttempt,
  HarnessFeedback,
} from './harness-store';
