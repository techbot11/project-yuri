// Layer 0-live: switching her voice to one only a newer Live model has, mid-session, opt-in.
//   YURI_E2E_LIVE=1 pnpm --filter @yuri/e2e e2e:live
// Spends two Live turns per run. Asserts that she speaks and calls tools on both models, never on her wording.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startDaemon, type Daemon } from '../../harness/daemon'

const LIVE = process.env.YURI_E2E_LIVE === '1'
let d: Daemon

/** Waits for a message that arrives after `from`. */
async function after(from: number, what: string, pred: (m: any) => boolean, ms = 45_000): Promise<any> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const hit = d.client.received.slice(from).find(pred)
    if (hit) return hit
    await new Promise((r) => setTimeout(r, 200))
  }
  const errors = d.client.received.slice(from).filter((m: any) => m.type === 'error' || m.event?.kind === 'error')
  throw new Error(`Timed out waiting for ${what}. Errors: ${JSON.stringify(errors).slice(0, 600)}`)
}

describe.skipIf(!LIVE)('changing her voice in Settings (real Gemini)', () => {
  beforeAll(async () => {
    d = await startDaemon({ live: true, scripts: [{ match: 'Your role: Frontend reviewer', steps: [{ answer: 'No issues.' }] }] })
    const input = { name: 'Frontend reviewer', goodAt: 'Reviews UI code', instructions: 'Review.', agent: 'opencode', model: 'e2e/scripted', effort: 'default', permission: 'readonly', folders: [], connectors: [], skills: [] }
    expect((await d.client.request({ type: 'create_specialist', input }, 'specialist_op_result')).ok).toBe(true)
    d.client.send({ type: 'start_session' })
    await d.client.waitFor('session', (m) => m.active === true, 30_000)
  }, 90_000)

  afterAll(async () => {
    d?.client.send({ type: 'stop_session' })
    await d?.stop()
  })

  it('speaks as Kore, then as Kira with her tools still working', async () => {
    let from = d.client.received.length
    d.client.send({ type: 'user_text', text: 'Say hello in three words.' })
    await after(from, 'audio as Kore', (m) => m.type === 'audio')
    await after(from, 'the end of the Kore turn', (m) => m.type === 'status' && m.state === 'done')

    from = d.client.received.length
    d.client.send({ type: 'update_settings', settings: { voice: { voiceName: 'Kira' } } })
    const saved = await after(from, 'the saved settings', (m) => m.type === 'settings_config')
    expect(saved.errors).toEqual([])
    expect(saved.settings.voice.voiceName).toBe('Kira')
    await after(from, 'the new session', (m) => m.type === 'session' && m.active === true)

    from = d.client.received.length
    d.client.send({ type: 'user_text', text: 'Ask the frontend reviewer to review the settings page.' })
    await after(from, 'a tool call as Kira', (m) => m.type === 'backend_tool_start' && m.call?.name === 'dispatch_subagent')
    await after(from, 'audio as Kira', (m) => m.type === 'audio')
  }, 150_000)
})
