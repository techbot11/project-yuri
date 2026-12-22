import { describe, it, expect, vi } from 'vitest'
vi.mock('../brain/recall', () => ({ embedText: async () => null, gatherContext: async () => '' }))
const { ToolAgentImpl } = await import('./tool-agent')

describe('answer_approval tool', () => {
  it('is a Safe developer tool declared with an approve/deny enum, and says which of Yuri\'s own cards it covers', () => {
    const agent = new ToolAgentImpl()
    const t = agent.getRegistry().get('answer_approval')!
    expect(t.permissionTier).toBe('safe')
    expect(t.category).toBe('developer')
    expect(t.description).toContain("one of Yuri's specialists")
    expect(t.description).toContain('only after the user has just said to approve or deny')
    expect(t.description).toContain("Yuri's other approvals")
    const d = (agent.getToolDeclarations() as any[]).find((x) => x.name === 'answer_approval')
    expect(d.parameters.properties.decision.enum).toEqual(['approve', 'deny'])
    expect(d.parameters.required).toEqual(['decision'])
  })
  it('returns the injected speech as result', async () => {
    const agent = new ToolAgentImpl()
    agent.setAnswerApproval((d) => `got ${d}`)
    const r = await agent.handleToolCall('answer_approval', { decision: 'deny' })
    expect(r.result).toBe('got deny')
  })
})
