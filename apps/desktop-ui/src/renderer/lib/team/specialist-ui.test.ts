import { describe, expect, it } from 'vitest'
import { autoModeHint, costText, instructionsTooLong, INSTRUCTIONS_MAX, levelLabel, levelSupport, modelDisplayName } from './specialist-ui'
import type { SpecialistPermissionUI } from '../../stores/specialists'
import type { AgentInfo } from '../brain-choice'

describe('levelLabel', () => {
  it('maps readonly/ask/edits to the three spec phrases', () => {
    expect(levelLabel('readonly')).toBe('Read-only')
    expect(levelLabel('ask')).toBe('Asks first')
    expect(levelLabel('edits')).toBe('Edits its folders')
  })
})

describe('modelDisplayName', () => {
  const agents: AgentInfo[] = [{
    agent: 'opencode',
    status: { state: 'ready' },
    capabilities: { toolFreeRuns: true, approvals: 'cards' },
    models: [{ model: 'console-nvidia/deepseek-ai/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', efforts: [] }],
    defaults: {},
    enabled: true,
  }]

  it('uses the model label when it is available', () => {
    expect(modelDisplayName(agents, 'opencode', 'console-nvidia/deepseek-ai/deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash')
  })

  it('falls back to the last model id segment when the model is not found or agents are empty', () => {
    expect(modelDisplayName(agents, 'opencode', 'provider/team/model-id')).toBe('model-id')
    expect(modelDisplayName([], 'opencode', 'provider/team/model-id')).toBe('model-id')
  })
})

describe('costText', () => {
  it('shows $ for a cost, tokens for agy (null cost), never invents', () => {
    // With cost
    expect(costText({ costUsd: 0.042, tokensIn: 1000, tokensOut: 500, brain: 'claude' })).toBe('$0.04')
    expect(costText({ costUsd: 1.2, tokensIn: 100, tokensOut: 50, brain: 'opencode' })).toBe('$1.20')

    // Null cost, agy: tokens only
    expect(costText({ costUsd: null, tokensIn: 12000, tokensOut: 4500, brain: 'agy' })).toBe('16.5k tok')
    expect(costText({ costUsd: null, tokensIn: 800, tokensOut: 200, brain: 'agy' })).toBe('1k tok')

    // Null cost, non-agy: not reported
    expect(costText({ costUsd: null, tokensIn: 1000, tokensOut: 500, brain: 'claude' })).toBe('not reported')
  })
})

describe('levelSupport', () => {
  const claudeAgent: AgentInfo = {
    agent: 'claude',
    status: { state: 'ready' },
    capabilities: { toolFreeRuns: true, approvals: 'cards' },
    models: [{ model: 'sonnet', label: 'Claude 3.5 Sonnet', efforts: ['default'] }],
    defaults: {},
    enabled: true,
  }

  const agyAgent: AgentInfo = {
    agent: 'agy',
    status: { state: 'ready' },
    capabilities: { toolFreeRuns: false, approvals: 'shell-only' },
    models: [{ model: 'flash', label: 'Flash', efforts: ['default'] }],
    defaults: {},
    enabled: true,
  }

  it('reports capabilities correctly for agy vs claude', () => {
    const claudeSupport = levelSupport(claudeAgent)
    expect(claudeSupport.readonly.ok).toBe(true)
    expect(claudeSupport.ask.ok).toBe(true)
    expect(claudeSupport.edits.ok).toBe(true)

    const agySupport = levelSupport(agyAgent)
    expect(agySupport.readonly.ok).toBe(false)
    expect(agySupport.readonly.reason).toMatch(/enforce read-only/i)
    expect(agySupport.ask.ok).toBe(true)
    expect(agySupport.edits.ok).toBe(false)
    expect(agySupport.edits.reason).toMatch(/audit.*edits/i)
  })

  it('matches the daemon: no approvals means no "Asks first" or edits, and capabilities win over the agent id', () => {
    const noHook = levelSupport({ ...agyAgent, capabilities: { toolFreeRuns: false, approvals: 'none' } })
    expect(noHook.ask.ok).toBe(false)
    expect(noHook.ask.reason).toMatch(/approval hook/i)
    expect(noHook.edits.ok).toBe(false)
    const strictClaude = levelSupport({ ...claudeAgent, capabilities: { toolFreeRuns: true, approvals: 'cards', enforcedReadonly: false, auditedEdits: false } })
    expect(strictClaude.readonly.ok).toBe(false)
    expect(strictClaude.edits.ok).toBe(false)
    expect(strictClaude.ask.ok).toBe(true)
  })

  it('instructionsTooLong flags instructions over INSTRUCTIONS_MAX characters', () => {
    expect(instructionsTooLong('short text')).toBe(false)
    expect(instructionsTooLong('a'.repeat(INSTRUCTIONS_MAX))).toBe(false)
    expect(instructionsTooLong('a'.repeat(INSTRUCTIONS_MAX + 1))).toBe(true)
  })
})

describe('autoModeHint', () => {
  it('says a read-only specialist still asks for anything off the safe list', () => {
    expect(autoModeHint('readonly')).toBe('Safe read-only commands inside its folders run without asking. Any other command still asks you.')
  })
  it('says Yuri decides the rest for the other levels, and what still asks', () => {
    const hint = 'Safe read-only commands inside its folders run without asking and Yuri decides the rest. Deleting, installing, the network, secrets and commands that reach outside its folders still ask you.'
    expect(autoModeHint('ask')).toBe(hint)
    expect(autoModeHint('edits')).toBe(hint)
  })
})
