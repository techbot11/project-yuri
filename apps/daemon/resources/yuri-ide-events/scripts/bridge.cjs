#!/usr/bin/env node
// Yuri IDE hook bridge: Claude Code runs this on each registered hook with the event JSON on stdin.
// It appends ONE compact line to $YURI_IDE_EVENTS_PATH keyed by $YURI_IDE_SESSION_ID, which the
// session host tails into the session's status. A no-op outside a Yuri IDE session.
'use strict';
const fs = require('node:fs');

const SKILL_KEYS = ['skill', 'name', 'command', 'skill_name'];
const MAX_SKILL_LEN = 120;

function readSkillName(toolName, toolInput) {
  if (toolName !== 'Skill' || !toolInput || typeof toolInput !== 'object') return undefined;
  for (const key of SKILL_KEYS) {
    const value = toolInput[key];
    if (typeof value !== 'string') continue;
    const name = value.trim().replace(/^\//, '').split(/\s+/)[0];
    if (name) return name.slice(0, MAX_SKILL_LEN);
  }
  return undefined;
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  const out = process.env.YURI_IDE_EVENTS_PATH;
  const sid = process.env.YURI_IDE_SESSION_ID;
  if (!out || !sid) return;
  const line = { event: 'unknown', sid, ts: Date.now() };
  try {
    const p = JSON.parse(raw);
    if (p && typeof p === 'object') {
      if (typeof p.hook_event_name === 'string') line.event = p.hook_event_name;
      // A permission request is a "needs you" notification; a failed or denied tool still ends the tool.
      if (line.event === 'PermissionRequest') { line.event = 'Notification'; line.nt = 'permission_prompt'; }
      if (line.event === 'PostToolUseFailure' || line.event === 'PermissionDenied') line.event = 'PostToolUse';
      if (typeof p.session_id === 'string') line.cid = p.session_id;
      if (typeof p.tool_name === 'string') line.tool = p.tool_name;
      if (typeof p.tool_use_id === 'string') line.tid = p.tool_use_id;
      if (typeof p.notification_type === 'string') line.nt = p.notification_type;
      if (typeof p.agent_type === 'string') line.at = p.agent_type;
      if (typeof p.agent_id === 'string') line.aid = p.agent_id;
      const sk = readSkillName(line.tool, p.tool_input);
      if (sk) line.sk = sk;
      if (line.event === 'PreToolUse' && line.tool === 'Bash' && p.tool_input && p.tool_input.run_in_background === true) line.bg = true;
    }
  } catch { /* unparseable payload: still record that something happened */ }
  try { fs.appendFileSync(out, JSON.stringify(line) + '\n'); } catch { /* never fail the agent's hook */ }
});
