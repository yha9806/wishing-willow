#!/usr/bin/env node
// Read-only summary of misread turns, taken from Claude Code's transcripts.
//
//   node tools/misreads.mjs [--days 7 | --since 2026-11-22 [--until 2026-11-29]] [--out <dir>] [--projects <dir>]
//
// Two kinds of turn are pulled out (the author's P6, 2026-11-29):
//   self_flag   the model's own decode line (我读成了：…) starts with ⚠;
//   correction  the author's next message starts with 不对 / 不是 / 我是说 / 不.
// The bare 不 also catches 不错 and 不用: the prefix is recorded so a reader can tell, not filtered here.
//
// The transcript is the source of truth, not the plugin's turn log (see _willow.mjs appendTurnLog).
// Only the author's turns count: Claude Code marks them turnOrigin "human"; older transcripts have no turnOrigin,
// so there a turn is the author's when it is not meta, not a claude -p run, and not an envelope once those are stripped.
//
// Without --out it prints counts only. With --out it writes misreads.tsv and summary.json there. Those carry the
// author's own words, so --out is refused inside any Wishing-Willow checkout: this repository is public. The intended
// place is the evidence directory of the private ops repository.
//
// It never writes anywhere else, and it opens transcripts read-only.

import { createReadStream, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanMessage, assistantTexts, stripEnvelopes, isSystemEnvelope } from '../plugin/hooks/_willow.mjs';

const PREFIXES = ['不对', '不是', '我是说', '不'];   // longest first: 不对 must not be recorded as 不
const NOT_HUMAN = [
  /^This session is being continued from a previous conversation/,
  /^<artifact-content-authored-by-others\s*\/>/,
  /^\[Request interrupted by user/,
  /^Another Claude session sent a message/,
  /^\[Cross-session idle notice\]/,
  /^Your claude\.ai usage limit has reset/,
];
const CLIP = 300;

function args(argv) {
  const a = { days: 7, since: null, until: null, out: null, projects: join(homedir(), '.claude', 'projects') };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--days') { a.days = Number(v); i++; }
    else if (k === '--since') { a.since = v; i++; }
    else if (k === '--until') { a.until = v; i++; }
    else if (k === '--out') { a.out = v; i++; }
    else if (k === '--projects') { a.projects = v; i++; }
    else { console.error(`不认识的参数：${k}`); process.exit(2); }
  }
  const since = a.since ? Date.parse(a.since) : Date.now() - a.days * 86400_000;
  const until = a.until ? Date.parse(a.until) + 86400_000 : Infinity;   // --until is inclusive of that day
  if (!Number.isFinite(since) || Number.isNaN(until)) { console.error('日期读不出'); process.exit(2); }
  return { ...a, since, until };
}

/** True when this directory or one above it is a Wishing-Willow checkout. */
function insideWillow(p) {
  let d = resolve(p);
  for (;;) {
    if (existsSync(join(d, '.claude-plugin')) && existsSync(join(d, 'plugin', 'hooks', '_willow.mjs'))) return true;
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
}

const isToolResult = (row) => Array.isArray(row.message?.content) && row.message.content.some((b) => b?.type === 'tool_result');
/** A user row that starts something: the author, an envelope, an interrupt. Tool results do not. */
const isBoundary = (row) => row?.type === 'user' && row.isSidechain !== true && !isToolResult(row);

function userText(row) {
  const c = row.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/** The author's own words, or null when this row is not the author speaking. */
function authorText(row) {
  if (!isBoundary(row) || row.isMeta === true) return null;
  const origin = row.turnOrigin;
  if (origin && origin !== 'human') return null;
  if (row.entrypoint === 'sdk-cli') return null;                // claude -p
  if (!origin && row.promptSource === 'system') return null;
  const raw = userText(row);
  if (isSystemEnvelope(raw)) return null;
  const t = stripEnvelopes(raw);
  if (!t || NOT_HUMAN.some((re) => re.test(t))) return null;
  return t;
}

const clip = (s) => (s ?? '').replace(/[\t\r\n]+/g, ' ').trim().slice(0, CLIP);
const prefixOf = (t) => PREFIXES.find((p) => t.startsWith(p)) ?? '';

/** All of the author's turns in one transcript, each with its decode and the author's next message. */
async function readTranscript(path) {
  const turns = [];
  let cur = null;          // the author's turn whose reply is still being read
  let last = null;         // the author's latest turn, waiting for the next author message
  let interrupted = false;
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'assistant') {
      if (cur && cur.decode === null && row.isSidechain !== true) {
        for (const t of assistantTexts(row)) {
          const hit = scanMessage(t);
          if (hit) { cur.decode = hit.decode; cur.tag = hit.tag; break; }
        }
      }
      continue;
    }
    if (!isBoundary(row)) continue;
    cur = null;                                                 // anything that starts a turn ends the decode window
    if (/^\s*\[Request interrupted by user/.test(userText(row))) interrupted = true;
    const said = authorText(row);
    if (said === null) continue;
    if (last) last.next = { at: row.timestamp ?? null, text: said, interrupted };
    interrupted = false;
    cur = {
      session: row.sessionId ?? null, cwd: row.cwd ?? null, surface: row.entrypoint ?? null,
      at: row.timestamp ?? null, prompt: said, decode: null, tag: null, next: null,
    };
    turns.push(cur);
    last = cur;
  }
  return turns;
}

function transcripts(root, since) {
  const out = [];
  let dirs = [];
  try { dirs = readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    let names = [];
    try { names = readdirSync(join(root, d)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const p = join(root, d, n);
      try { if (statSync(p).mtimeMs < since) continue; } catch { continue; }
      out.push(p);
    }
  }
  return out.sort();
}

const a = args(process.argv.slice(2));
if (a.out && insideWillow(a.out)) {
  console.error(`拒绝：${resolve(a.out)} 在许愿柳仓里。这份汇总带作者原话，许愿柳是公开仓；写到 ops-private 的 evidence 目录。`);
  process.exit(3);
}

const files = transcripts(a.projects, a.since);
const rows = [];
let human = 0, withDecode = 0;
for (const f of files) {
  for (const t of await readTranscript(f)) {
    const at = Date.parse(t.at ?? '');
    if (!(at >= a.since && at < a.until)) continue;
    human++;
    if (t.decode !== null) withDecode++;
    const flag = t.decode?.startsWith('⚠') === true;
    const prefix = t.next ? prefixOf(t.next.text) : '';
    if (!flag && !prefix) continue;
    const nextAt = Date.parse(t.next?.at ?? '');
    rows.push({
      kind: flag && prefix ? 'both' : flag ? 'self_flag' : 'correction',
      session: t.session ?? '', cwd: t.cwd ?? '', surface: t.surface ?? '', turn_at: t.at ?? '',
      prompt: clip(t.prompt), decode: clip(t.decode), tag: clip(t.tag),
      next_at: t.next?.at ?? '', minutes_to_next: Number.isFinite(nextAt) ? ((nextAt - at) / 60000).toFixed(1) : '',
      interrupted: t.next?.interrupted ? '1' : '0', next_prefix: prefix, next_text: clip(t.next?.text),
    });
  }
}
rows.sort((x, y) => (x.turn_at < y.turn_at ? -1 : x.turn_at > y.turn_at ? 1 : 0));

const count = (pred) => rows.filter(pred).length;
const byPrefix = {};
for (const r of rows) if (r.next_prefix) byPrefix[r.next_prefix] = (byPrefix[r.next_prefix] ?? 0) + 1;
const summary = {
  since: new Date(a.since).toISOString(),
  until: Number.isFinite(a.until) ? new Date(a.until).toISOString() : null,
  transcripts_scanned: files.length,
  human_turns: human,
  turns_with_decode: withDecode,
  self_flag: count((r) => r.kind !== 'correction'),
  correction: count((r) => r.kind !== 'self_flag'),
  both: count((r) => r.kind === 'both'),
  correction_without_decode: count((r) => r.kind === 'correction' && !r.decode),
  by_prefix: byPrefix,
  generated_at: new Date().toISOString(),
};

for (const [k, v] of Object.entries(summary)) console.log(`${k}\t${typeof v === 'object' && v ? JSON.stringify(v) : v}`);

if (a.out) {
  mkdirSync(a.out, { recursive: true });
  const cols = ['kind', 'session', 'cwd', 'surface', 'turn_at', 'prompt', 'decode', 'tag', 'next_at', 'minutes_to_next', 'interrupted', 'next_prefix', 'next_text'];
  writeFileSync(join(a.out, 'misreads.tsv'), [cols.join('\t'), ...rows.map((r) => cols.map((c) => r[c]).join('\t'))].join('\n') + '\n', 'utf8');
  writeFileSync(join(a.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log(`wrote\t${resolve(a.out)}`);
}
