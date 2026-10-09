#!/usr/bin/env node
// 把会话清单迁到线清单上（ops-private plan 2026-10-09「清单挂在线上」⑨，spec D1、D5、V7）。这一版只做预演：读、算、写报告，不写线清单。
//
// node migrate.mjs --rules <分线规则.json> [--report <报告.md>] [--json <明细.json>]
//
// 1. 去重。续接复制出的清单（第一份快照带 inheritedFrom）里，第一份快照上的每一件和前身的同号那件是同一件事。
//    同一件事有几份，取最后改过的那份（D7：以后写的为准）；复制本身不算改。
// 2. 只迁开着的件（在做、等你、等、以后）；「以后」报成待做（D5）。关掉的留在旧文件里。
// 3. 分线。规则文件按线给几组正则：text 对事项标题，title 对它出生的那个对话的标题，cwd 对那个对话的目录。
//    事项标题只像一条线就归它；不像任何线、或像好几条线，再看出生对话的标题和目录，只像一条线才归它；其余进「未分线」。
//    同一条线上标题一字不差的开着的件，并成一件。
// 4. 迁移前后会话清单逐字节不变：预演只读；报告里记每份会话清单的 sha256，真迁以后拿它对。
//
// 规则文件和报告都含清单内容，只放本机或私有仓，不进公开仓。

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { stateDir } from './_willow.mjs';

const OPEN = new Set(['在做', '等你', '等', '以后']);
const UNSORTED = '未分线';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const norm = (t) => String(t ?? '').replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
// 比较两份同一件事时不看会随轮次平移的字段（续接复制时整体平移过）。
const body = (x) => { const { since, touched, ...rest } = x; return JSON.stringify(rest); };

function snapshotsOf(file) {
  const out = [];
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { const s = JSON.parse(l); if (s && Array.isArray(s.items)) out.push(s); } catch { /* 坏行跳过，报告里计数 */ out.push(null); }
  }
  return out;
}

// 对话标题与目录：状态文件里的 transcriptPath 优先，没有就在 ~/.claude/projects 下按会话号找。
function sessionMeta(sid, dir, projectsDir) {
  let st = {};
  try { st = JSON.parse(readFileSync(join(dir, `${sid}.json`), 'utf8')); } catch { /* 没有状态文件 */ }
  let tp = typeof st.transcriptPath === 'string' && existsSync(st.transcriptPath) ? st.transcriptPath : null;
  if (!tp) {
    try {
      for (const p of readdirSync(projectsDir)) {
        const f = join(projectsDir, p, `${sid}.jsonl`);
        if (existsSync(f)) { tp = f; break; }
      }
    } catch { /* 没有 projects 目录 */ }
  }
  let title = '';
  let cwd = typeof st.cwd === 'string' ? st.cwd : '';
  if (tp) {
    for (const l of readFileSync(tp, 'utf8').split('\n')) {
      if (l.includes('"custom-title"')) { try { title = JSON.parse(l).customTitle || title; } catch { /* 坏行 */ } }
      else if (!cwd && l.includes('"cwd"')) { try { cwd = JSON.parse(l).cwd || cwd; } catch { /* 坏行 */ } }
    }
  }
  return { title, cwd: cwd.replace(homedir(), '~'), transcript: !!tp };
}

function compileRules(raw) {
  const lines = (raw?.lines ?? []).map((r) => ({
    name: r.name,
    text: (r.text ?? []).map((p) => new RegExp(p, 'iu')),
    title: (r.title ?? []).map((p) => new RegExp(p, 'iu')),
    cwd: (r.cwd ?? []).map((p) => new RegExp(p, 'iu')),
  }));
  for (const r of lines) if (!r.name || r.name === UNSORTED) throw new Error(`规则里的线名不合法：${JSON.stringify(r.name)}`);
  return lines;
}

const hits = (rules, key, s) => new Set(s ? rules.filter((r) => r[key].some((re) => re.test(s))).map((r) => r.name) : []);

export function plan({ dir = stateDir(), projectsDir = join(homedir(), '.claude', 'projects'), rules = [] } = {}) {
  const files = readdirSync(dir).filter((n) => n.endsWith('.list.jsonl')).sort();
  const sessions = new Map();
  const bad = [];
  for (const name of files) {
    const sid = name.slice(0, -'.list.jsonl'.length);
    const path = join(dir, name);
    const buf = readFileSync(path);
    const snaps = snapshotsOf(path);
    const good = snaps.filter(Boolean);
    if (snaps.length !== good.length) bad.push({ sid, lines: snaps.length - good.length });
    if (!good.length) continue;
    sessions.set(sid, { sid, sha256: sha(buf), snaps: good, from: good[0].inheritedFrom?.sessionId ?? null, ...sessionMeta(sid, dir, projectsDir) });
  }

  // 每份会话清单里每一件：现在的样子、最后改的时刻、是不是从前身复制来的。
  const members = new Map();   // `${sid} ${id}` → member
  for (const s of sessions.values()) {
    const seen = new Map();
    s.snaps.forEach((snap, k) => {
      for (const x of snap.items) {
        const b = body(x);
        const prev = seen.get(x.id);
        if (!prev) seen.set(x.id, { item: x, b, changedAt: k === 0 && s.from ? null : snap.at, copied: k === 0 && !!s.from });
        else if (prev.b !== b) seen.set(x.id, { ...prev, item: x, b, changedAt: snap.at });
        else prev.item = x;
      }
    });
    for (const [id, m] of seen) members.set(`${s.sid} ${id}`, { sid: s.sid, id, ...m });
  }

  // 并查集：复制来的那件和前身的同号那件是同一件事。
  const parent = new Map();
  const find = (k) => { while (parent.has(k) && parent.get(k) !== k) k = parent.get(k); return k; };
  for (const m of members.values()) {
    if (!m.copied) continue;
    const s = sessions.get(m.sid);
    const up = `${s.from} ${m.id}`;
    if (members.has(up)) parent.set(find(`${m.sid} ${m.id}`), find(up));
  }
  const groups = new Map();
  for (const [k, m] of members) {
    const root = find(k);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(m);
  }

  const things = [];
  for (const [root, ms] of groups) {
    // 改得最晚的那份为准；都没改过（只是复制）就用出生那份。
    const born = members.get(root);
    let pick = born;
    for (const m of ms) if (m.changedAt && (!pick.changedAt || m.changedAt > pick.changedAt)) pick = m;
    const x = pick.item;
    const where = sessions.get(born.sid);
    const textHit = hits(rules, 'text', `${norm(x.text)}\n${norm(x.firstText)}`);
    const bornHit = new Set([...hits(rules, 'title', where.title), ...hits(rules, 'cwd', where.cwd)]);
    let line = UNSORTED;
    let by = '';
    if (textHit.size === 1) { line = [...textHit][0]; by = '事项标题'; }
    else {
      const both = textHit.size > 1 ? new Set([...bornHit].filter((n) => textHit.has(n))) : bornHit;
      if (both.size === 1) { line = [...both][0]; by = '对话标题或目录'; }
      else by = textHit.size > 1 || both.size > 1 ? `像好几条线：${[...(textHit.size > 1 ? textHit : both)].join('、')}` : '都不像';
    }
    things.push({
      key: root, born: { sid: born.sid, id: born.id }, from: { sid: pick.sid, id: pick.id }, copies: ms.length,
      item: x, open: OPEN.has(x.status), status: x.status === '以后' ? '待做' : x.status, wasLater: x.status === '以后',
      line, by, bornTitle: where.title, bornCwd: where.cwd, at: pick.changedAt ?? where.snaps[0].at,
      sources: ms.map((m) => ({ sid: m.sid, id: m.id })),
    });
  }

  // 同一条线上标题一字不差的开着的件并成一件，留最后改的那份。
  const open = things.filter((t) => t.open);
  const byText = new Map();
  for (const t of open) {
    const k = `${t.line}\n${norm(t.item.text)}`;
    if (!byText.has(k)) byText.set(k, []);
    byText.get(k).push(t);
  }
  const keep = [];
  let mergedAway = 0;
  for (const ts of byText.values()) {
    ts.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const [head, ...rest] = ts;
    if (rest.length) { head.sources = [...head.sources, ...rest.flatMap((t) => t.sources)]; head.sameTitle = rest.length; mergedAway += rest.length; }
    keep.push(head);
  }

  // 像重复但没并的：去掉计划卡前缀（K1·②）和标点后，一件是另一件的开头。只报告，不并。
  const loose = (t) => norm(t).replace(/^K\d+·[\u2460-\u2473]\s*/u, '').replace(/[\s\p{P}]/gu, '');
  const near = [];
  const perLine = new Map();
  for (const t of keep) { if (!perLine.has(t.line)) perLine.set(t.line, []); perLine.get(t.line).push(t); }
  for (const ts of perLine.values()) {
    for (let i = 0; i < ts.length; i += 1) for (let j = i + 1; j < ts.length; j += 1) {
      const [a, b] = [loose(ts[i].item.text), loose(ts[j].item.text)];
      const [s1, s2] = a.length <= b.length ? [a, b] : [b, a];
      if (s1.length >= 8 && s2.startsWith(s1)) near.push([ts[i], ts[j]]);
    }
  }
  // 判据线索（D4 后半「旧的从文字里猜」）：只数，不猜。⑧ 的判据要「合并 o/r#n」这类带仓名的写法。
  const clue = (t, re) => re.test(['text', 'firstText', 'note', 'basis'].map((k) => t.item[k] ?? '').join(' '));
  const clues = {
    fullPr: keep.filter((t) => clue(t, /[\w.-]+\/[\w.-]+#\d+/)).length,
    barePr: keep.filter((t) => clue(t, /(?<![\w/])#\d+/) && !clue(t, /[\w.-]+\/[\w.-]+#\d+/)).length,
    commit: keep.filter((t) => clue(t, /\b[0-9a-f]{7,40}\b/)).length,
    hasCheck: keep.filter((t) => t.item.check).length,
  };

  const openRaw = [...members.values()].length;   // 仅作参考
  const lastOpen = [...sessions.values()].reduce((n, s) => n + s.snaps.at(-1).items.filter((x) => OPEN.has(x.status)).length, 0);
  return {
    sessions: [...sessions.values()].map(({ snaps, ...s }) => ({ ...s, snapshots: snaps.length, open: snaps.at(-1).items.filter((x) => OPEN.has(x.status)).length })),
    bad, things, keep, near, clues,
    counts: {
      sessionLists: sessions.size, itemsInLastSnapshots: lastOpen, memberItems: openRaw,
      things: things.length, openThings: open.length, mergedSameTitle: mergedAway, toMigrate: keep.length,
      later: keep.filter((t) => t.wasLater).length,
    },
  };
}

const short = (sid) => String(sid).slice(0, 8);

function report(p) {
  const c = p.counts;
  const byLine = new Map();
  for (const t of p.keep) {
    if (!byLine.has(t.line)) byLine.set(t.line, []);
    byLine.get(t.line).push(t);
  }
  const order = [...byLine.keys()].sort((a, b) => (a === UNSORTED) - (b === UNSORTED) || byLine.get(b).length - byLine.get(a).length);
  const out = [];
  out.push('# 清单迁移预演', '', `生成：${new Date().toISOString()}。只读，没写任何线清单。`, '');
  out.push('怎么看：先看「分到哪条线」那张表，线名都是提议，可以改名、并线、拆线；再翻「未分线」和「像重复」；某件放错了线，把标题和该去的线告诉我。', '');
  out.push('## 数一数', '');
  out.push(`- 会话清单 ${c.sessionLists} 份，各自最后一份快照里开着的件加起来 ${c.itemsInLastSnapshots}。`);
  out.push(`- 续接复制合并以后是 ${c.things} 件事，其中开着的 ${c.openThings}；同一条线上标题一字不差的又并掉 ${c.mergedSameTitle}，要迁 ${c.toMigrate} 件。`);
  out.push(`- 要迁的里面原来是「以后」的 ${c.later} 件，迁过去改成「待做」。`);
  if (p.bad.length) out.push(`- 有坏行的会话清单 ${p.bad.length} 份（坏行跳过）：${p.bad.map((b) => `${short(b.sid)}×${b.lines}`).join('、')}。`);
  out.push('', '## 分到哪条线', '');
  out.push('| 线 | 件数 | 等你 | 原来是以后 | 怎么分的（事项标题 / 对话标题或目录） |', '|---|---|---|---|---|');
  for (const n of order) {
    const ts = byLine.get(n);
    const by = (s) => ts.filter((t) => t.by === s).length;
    out.push(`| ${n} | ${ts.length} | ${ts.filter((t) => t.status === '等你').length} | ${ts.filter((t) => t.wasLater).length} | ${n === UNSORTED ? '—' : `${by('事项标题')} / ${by('对话标题或目录')}`} |`);
  }
  const k = p.clues;
  out.push('', '## 判据', '');
  out.push(`- 要迁的 ${c.toMigrate} 件里已经写了判据的 ${k.hasCheck} 件；写了带仓名的 PR（o/r#n）的 ${k.fullPr} 件，只写了 #号的 ${k.barePr} 件，带提交号的 ${k.commit} 件。`);
  out.push('- 提交号多半是依据（「依据：提交 abc1234」），不是做完的条件；只有 #号的不知道是哪个仓。所以这次不从文字里猜判据，迁过去以后新记的照 ⑧ 写判据。');
  if (p.near.length) {
    out.push('', `## 像重复（${p.near.length} 对，没并，你看）`, '');
    for (const [a, b] of p.near) out.push(`- ${a.line}：「${norm(a.item.text)}」｜「${norm(b.item.text)}」`);
  }
  for (const n of order) {
    const ts = byLine.get(n).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    out.push('', `## ${n}（${ts.length}）`, '');
    for (const t of ts) {
      const why = n === UNSORTED ? `；${t.by}` : t.by === '事项标题' ? '' : '；按对话';
      out.push(`- ${t.status}${t.item.wait ? ` ${t.item.wait}` : ''}：${norm(t.item.text)}　〔出生在「${t.bornTitle || '没有标题'}」${short(t.born.sid)} 的 ${t.born.id}${t.copies > 1 ? `，${t.copies} 份` : ''}${t.sameTitle ? `，并了 ${t.sameTitle} 件同名` : ''}${why}〕`);
    }
  }
  out.push('', '## 会话清单校验值（真迁以后逐份对，必须一字不差）', '');
  for (const s of p.sessions) out.push(`- ${s.sid} ${s.sha256}`);
  return `${out.join('\n')}\n`;
}

if (process.argv[1] && basename(process.argv[1]) === 'migrate.mjs') {
  if (process.argv.includes('--apply')) {
    console.error('真迁还没做：先看预演报告，作者看过分线结果再做（plan ⑨）。');
    process.exit(2);
  }
  const rulesPath = arg('--rules');
  let rules = [];
  try { rules = compileRules(rulesPath ? JSON.parse(readFileSync(rulesPath, 'utf8')) : {}); } catch (e) {
    console.error(`规则文件读不了：${e?.message ?? e}`);
    process.exit(2);
  }
  const p = plan({ rules });
  const md = report(p);
  const rp = arg('--report');
  const jp = arg('--json');
  if (rp) writeFileSync(rp, md);
  if (jp) writeFileSync(jp, `${JSON.stringify({ counts: p.counts, sessions: p.sessions, keep: p.keep }, null, 1)}\n`);
  const c = p.counts;
  console.log(`预演：会话清单 ${c.sessionLists} 份，开着的 ${c.itemsInLastSnapshots} 件 → 去重后 ${c.openThings} 件事 → 并同名后迁 ${c.toMigrate} 件（以后改待做 ${c.later}）。`
    + `${rp ? ` 报告：${rp}` : ''}${jp ? ` 明细：${jp}` : ''}`);
}

export { report, compileRules, UNSORTED };
