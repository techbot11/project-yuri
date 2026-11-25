import { create } from 'zustand'
import type { ChatItem, IdeApprovalRequest, IdeLspStatus, IdeSessionStatus, IdeState } from '../lib/ide-types'

/** Yuri IDE state as the daemon reports it. Terminal bytes are NOT here: they go straight to xterm (ideTerminalBus). */
export interface IdeStoreState {
  state: IdeState | null
  status: Record<string, IdeSessionStatus>
  chat: Record<string, ChatItem[]>
  queue: Record<string, { id: string; text: string }[]>
  approvals: IdeApprovalRequest[]
  opencodeAvailable: boolean
  exited: Record<string, number | null>
  /** Language server state per `projectId::languageId` (ide_lsp_status). */
  lsp: Record<string, IdeLspStatus>
  /** The session open in the centre pane. */
  activeSessionId: string | null
  setActiveSession(id: string | null): void
}

export const useIdeStore = create<IdeStoreState>((set) => ({
  state: null,
  status: {},
  chat: {},
  queue: {},
  approvals: [],
  opencodeAvailable: false,
  exited: {},
  lsp: {},
  activeSessionId: null,
  setActiveSession: (id) => set({ activeSessionId: id }),
}))

export type IdeStoreApi = typeof useIdeStore
