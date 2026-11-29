#!/usr/bin/env node
// A relay's own `claude -p` is not the author: with WILLOW_SKIP=1 no hook records anything.
//
//   node tests/relay/run.mjs                         # against plugin/hooks
//   WILLOW_HOOKS_DIR=/old/hooks node tests/relay/run.mjs   # against another copy (an older one must fail)
//
// Why (2026-11-28): Antigravity's claude-desktop-bridge starts a `claude -p` for every message it relays, and the
// prompt of that process is the relay's instruction. From 11-18 to 11-25, 32 such sessions were recorded as the
// author's words (origin: user). The relay now sets WILLOW_SKIP=1 for its process.
//
// The control comes first: without the variable, capture.mjs must write state, so this test can see a recording.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOKS = process.env.WILLOW_HOOKS_DIR || join(ROOT, 'plugin', 'hooks');

// 这套测的是终端会话：从桌面端会话里跑测试时，环境里带着 CLAUDE_CODE_ENTRYPOINT=claude-desktop，
// 钩子会只留开头四行（_willow.mjs isDesktop）。钉回终端；桌面端另由 tests/desktop 测。
process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
function run(hook, payload, extraEnv) {
  const dir = mkdtempSync(join(tmpdir(), 'willow-relay-'));
  const env = { ...process.env, WILLOW_STATE_DIR: dir, ...extraEnv };
  delete env.WILLOW_SKIP;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [join(HOOKS, hook)], { input: JSON.stringify(payload), env, encoding: 'utf8', timeout: 15000 });
  const files = readdirSync(dir);
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, stdout: (r.stdout || '').trim(), files };
}

const base = { session_id: 'relay-test-0001', transcript_path: '/dev/null', cwd: tmpdir(), permission_mode: 'default' };
const prompt = { ...base, hook_event_name: 'UserPromptSubmit', prompt: '你是一个纯文本消息中继（agy-bridge），只转发不擅自改意。' };

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `：${detail}`}`);
  if (!ok) failed++;
}

const control = run('capture.mjs', prompt, {});
check('对照：不带 WILLOW_SKIP 时 capture 会记下这条提示词', control.files.length > 0, `状态目录是空的（${JSON.stringify(control)}）`);

for (const [hook, payload] of [
  ['capture.mjs', prompt],
  ['extract.mjs', { ...base, hook_event_name: 'Stop', stop_hook_active: false }],
  ['end.mjs', { ...base, hook_event_name: 'SessionEnd', reason: 'other' }],
  ['compacted.mjs', { ...base, hook_event_name: 'SessionStart', source: 'compact' }],
]) {
  const r = run(hook, payload, { WILLOW_SKIP: '1' });
  check(`${hook} 在 WILLOW_SKIP=1 时什么都不写、不注入`, r.status === 0 && r.files.length === 0 && r.stdout === '',
    `退出码 ${r.status}，写了 ${JSON.stringify(r.files)}，输出 ${r.stdout.slice(0, 80)}`);
}

console.log(failed ? `  ${failed} 项没过` : '  全部通过');
process.exit(failed ? 1 : 0);
