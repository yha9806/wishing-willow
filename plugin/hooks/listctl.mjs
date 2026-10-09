#!/usr/bin/env node
// 一轮中途改清单：node listctl.mjs --session <会话号> "<一行>" ["<一行>" …]
// （测试与脚本也可以不带参数，从 stdin 喂 {"session_id": …, "lines": […]}。）
//
// 一行的写法和回复末尾「清单变化：」里的一样（_list.mjs parseOps）。命令一跑就追加一份快照，
// 刘海不用等这一轮结束；快照记下 via = 'command' 和原样的行，同一轮回复末尾再写一遍时 extract 跳过。
// 只改已有会话的清单：会话号对不上就不写——写错一个号会凭空多出一张清单。
//
// node listctl.mjs --session <会话号> --line "<线名>"：把这场对话认到一条线上（spec 2026-10-09「清单挂在线上」D3，作者回「.」之后才跑）。
// 认了以后这里的改动写进那条线的清单（_lines.mjs），会话清单不再写；第一次认线时会话清单上还开着的件带过去、换线上的编号。
// node listctl.mjs --session <会话号> --find "<词>"：在本线开着的件里找（线清单开头只列几件）。
//
// node listctl.mjs --session <会话号> --hookup-preview [--inbox <目录>]：开对号之前，看这场对话现在会报出哪几行
// （spec「稿件待做挂上对话清单」D4）。只读，不管开关；--inbox 换一个留言目录（写作循环那边的改动还没装上时，用它生成的留言）。

import { readFileSync } from 'node:fs';
import { readState, writeState } from './_willow.mjs';
import { parseOps, applyOps, readList, appendSnapshot, inlineLine, hookupCheck } from './_list.mjs';
import { hookupNotes } from './_inbox.mjs';
import { sessionLang, pick } from './_lang.mjs';
import { retryInherit, inheritedLine } from './_inherit.mjs';
import { readChecks, startChecker, recheckForDone } from './_check.mjs';
import { validLineName, readLine, writeLine, carryIntoLine, findInLine, firstThree, itemLine, isOpen, checksOwner, missingChecks } from './_lines.mjs';

// 回话的语言：会话记下的；还没读到会话时按系统语言。
let lang = sessionLang(null);
const T = (zh, en) => pick(lang, zh, en);

function fail(msg, code = 2) {
  process.stderr.write(`listctl：${msg}\n`);
  process.exit(code);
}

let sessionId = null;
// --by author：作者在 lintel 面板里点的（app 代为调用，spec 清单实时 C）。快照记 via = 'author'，下一轮告诉模型。
let by = null;
let lines = [];
let preview = false;
let inboxDir = null;
let lineArg = null;
let findArg = null;
const argv = process.argv.slice(2);
if (argv.length) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--session') { sessionId = argv[i + 1] ?? null; i += 1; } else if (argv[i] === '--by') { by = argv[i + 1] ?? null; i += 1; }
    else if (argv[i] === '--hookup-preview') preview = true;
    else if (argv[i] === '--line') { lineArg = argv[i + 1] ?? ''; i += 1; } else if (argv[i] === '--find') { findArg = argv[i + 1] ?? ''; i += 1; }
    else if (argv[i] === '--inbox') { inboxDir = argv[i + 1] ?? null; i += 1; } else lines.push(argv[i]);
  }
} else {
  try {
    const o = JSON.parse(readFileSync(0, 'utf8'));
    sessionId = typeof o?.session_id === 'string' ? o.session_id : null;
    lines = Array.isArray(o?.lines) ? o.lines.filter((x) => typeof x === 'string') : [];
    by = typeof o?.by === 'string' ? o.by : null;
  } catch { fail(T('没有参数，stdin 也不是 {session_id, lines}', 'no arguments, and stdin is not {session_id, lines}')); }
}
lines = lines.flatMap((l) => l.split('\n')).map((l) => l.trim()).filter(Boolean);

if (by !== null && by !== 'author') fail(T('--by 只认 author', '--by only accepts author'));
if (!sessionId || !/^[A-Za-z0-9._-]+$/.test(sessionId)) fail(T('要 --session <会话号>', 'needs --session <session id>'));
if (!preview && lineArg === null && findArg === null && !lines.length) fail(T('没有要记的行', 'no lines to record'));
const prev = readState(sessionId);
if (!prev) fail(T(`没有这个会话：${sessionId}`, `no such session: ${sessionId}`));
lang = sessionLang(prev);
const bound = prev.line && validLineName(prev.line) ? prev.line : null;

if (lineArg !== null) {
  if (!validLineName(lineArg)) fail(T(`线名不能用：${JSON.stringify(lineArg)}（不带斜杠、不以点开头、首尾不留空白、40 字以内）`,
    `can't use that line name: ${JSON.stringify(lineArg)} (no slashes, no leading dot, no surrounding spaces, 40 characters at most)`));
  const at = new Date().toISOString();
  const existed = readLine(lineArg) !== null;
  let carried = [];
  if (bound !== lineArg && !bound) {
    // 第一次认线：会话清单上开着的件带过去。读不出就不认——带不过去的件会从此看不见。
    const own = readList(sessionId);
    if (own?.error) fail(T(`会话清单读不出（${own.error}），没认线：认了以后那些件就看不见了`, `the conversation's list can't be read (${own.error}); not bound: its items would vanish from view`), 1);
    try {
      carried = carryIntoLine(lineArg, own?.items, { session: sessionId, turnId: prev.turnId ?? null, turnIndex: prev.turnIndex ?? null, at }).map;
    } catch (e) { fail(T(`没认线：${e?.message ?? e}`, `not bound: ${e?.message ?? e}`), 1); }
  }
  if (bound !== lineArg) writeState(sessionId, { ...prev, line: lineArg, lineAt: at });
  const items = readLine(lineArg)?.items ?? [];
  const open = items.filter(isOpen);
  const atOf = readLine(lineArg)?.atOf ?? {};
  const top = firstThree(open, atOf);
  process.stdout.write([
    bound === lineArg ? T(`这场对话已经在「${lineArg}」线上。`, `This conversation is already on the "${lineArg}" line.`)
      : T(`认了：这场对话记在「${lineArg}」线上${existed ? `，线上开着 ${open.length - carried.length} 项` : '（新线）'}。`,
        `Bound: this conversation now records to the "${lineArg}" line${existed ? `, which has ${open.length - carried.length} open` : ' (new line)'}.`)
        + (bound ? T(`原来那条「${bound}」线上的件留在那边。`, ` Items on the old "${bound}" line stay there.`) : ''),
    carried.length ? T(`带过来 ${carried.length} 件，编号换成线上的：${carried.map(([a, b]) => `${a}→${b}`).join('、')}`,
      `Carried over ${carried.length}, renumbered for the line: ${carried.map(([a, b]) => `${a}→${b}`).join(', ')}`) : null,
    top.length ? T('本线等你拍板的（最多三件）：', 'Waiting on you on this line (three at most):') : null,
    ...top.map((x) => itemLine(x, lang)),
    inlineLine(open, lang),
  ].filter(Boolean).join('\n') + '\n');
  process.exit(0);
}

if (findArg !== null) {
  if (!bound) fail(T('这场对话还没认线：会话清单开头列全了，不用找', 'this conversation has no line yet; the conversation list is shown in full, nothing to find'));
  const { hits, more } = findInLine(bound, findArg);
  process.stdout.write((hits.length ? hits.map((x) => itemLine(x, lang)).concat(more ? [T(`还有 ${more} 件，词再具体些`, `${more} more; use more specific words`)] : []).join('\n')
    : T(`「${bound}」线上开着的件里没找到「${findArg}」`, `nothing open on the "${bound}" line matches "${findArg}"`)) + '\n');
  process.exit(0);
}

if (preview) {
  const ms = hookupNotes(sessionId, { dir: inboxDir ?? undefined, anySwitch: true });
  if (!ms.length) {
    process.stdout.write(T('这场对话没有带待做的稿件留言（要本会话是那篇稿子的改稿会话、留言里有 todo），开了也不会说什么。\n',
      'No manuscript note with to-do items for this conversation (it must be the manuscript\'s own conversation and the note must carry todo); turning it on would say nothing.\n'));
    process.exit(0);
  }
  const cur = readList(sessionId);
  if (cur?.error) fail(T(`清单文件读不出（${cur.error}）`, `the list file can't be read (${cur.error})`), 1);
  const said = hookupCheck(cur?.items ?? [], ms, cur?.unhooked, lang).lines(true);
  process.stdout.write((said.length ? said.join('\n') : T('开着的待做都挂上了，也没有对不上的：开了这一轮什么也不说。', 'Every open item is hooked up and nothing mismatches: turning it on would say nothing now.')) + '\n');
  process.exit(0);
}

// 一行一块地读：parseOps 在认不出的行处结束一个块，多行拼成一块时一行写错会连带丢掉后面的。
const ops = parseOps(lines.map((l) => `清单变化：\n${l}`));   // 块头两种语言都认，这里用哪个都一样
const known = ops.filter((o) => o.op !== 'bad');
if (ops.length < lines.length) {
  // 把没读到的那几行照实说出来，别让模型以为记上了。
  const seen = new Set(ops.map((o) => o.raw));
  const missed = lines.filter((l) => !seen.has(l.replace(/^[-*]\s+/, '')));
  if (missed.length) process.stderr.write(T(`listctl：这几行不是清单变化，没记：${missed.join(' ｜ ')}\n`, `listctl: not list changes, not recorded: ${missed.join(' | ')}\n`));
}
if (!ops.length) fail(T('没有认得的清单变化', 'no list changes it could read'));

// 续接时 capture 比抄旧消息还早、清单还没接上：先接上前身的清单，再记这次的改动——不然这一条命令就成了
// 本会话自己的清单，以后再也接不上（10-06 实见：一轮里先用命令记了清单，前身的清单整份没接上，模型只好凭记忆重建）。
// 命令的输出就是对模型说了；作者在面板里点的（--by author）模型没看见，记 told: false，留给下一轮开头说。
let inheritedFrom = null;
const li = bound ? null : retryInherit(sessionId, prev.listInherit ?? null, prev.transcriptPath, prev.turnIndex);
if (li) {
  writeState(sessionId, { ...prev, listInherit: li.from && by === 'author' ? { ...li, told: false } : li });
  inheritedFrom = li.from;
}

const turn = { turnId: prev.turnId ?? null, turnIndex: prev.turnIndex ?? null };
// 开了对号的稿件：「属于」「不挂」写的编号对它们核（spec「稿件待做挂上对话清单」D2）。
const at = new Date().toISOString();
// 写做完时缓存里还是「未满足」的，当场再核（这是模型跑的命令，可以等 gh）：推完、合完紧接着写做完是常态（L11）。
const owner = checksOwner(sessionId, prev);
const checks = readChecks(owner);
const via = by === 'author' ? 'author' : 'command';
let r;
let unchecked = [];
if (bound) {
  const before = readLine(bound)?.items ?? [];
  // 认了线：改动记成线清单的事件，会话清单不再写（_lines.mjs）。拿不到号的锁就什么都不写，照实报错。
  try {
    r = writeLine(bound, ops, { session: sessionId, ...turn, via, at, lines: via === 'command' ? known.map((o) => o.raw) : [] }, { lang, ctx: { manuscripts: hookupNotes(sessionId), checks, now: at,
      recheck: (it) => recheckForDone(it, checks, { net: true }) } });
  } catch (e) { fail(T(`没写：${e?.message ?? e}`, `nothing written: ${e?.message ?? e}`), 1); }
  unchecked = via === 'command' ? missingChecks(before, r.items) : [];
} else {
  const cur = readList(sessionId);
  if (cur?.error) fail(T(`清单文件读不出（${cur.error}），没写——拿空清单盖掉它比读不出更糟`, `the list file can't be read (${cur.error}); nothing written — overwriting it with an empty list would be worse`), 1);
  r = applyOps(cur?.items, ops, turn, lang, { manuscripts: hookupNotes(sessionId), unhooked: cur?.unhooked, checks, now: at,
    recheck: (it) => recheckForDone(it, checks, { net: true }) });
  appendSnapshot(sessionId, {
    at, ...turn, ...r, rows: [], via, lines: known.map((o) => o.raw),
  });
}
const open = r.items.filter((x) => x.status !== '做完' && x.status !== '撤掉');
// 记了判据就起核查进程，结果在下一轮开头之前多半已经写好（_check.mjs）。
try { if (open.some((x) => x.check)) startChecker(sessionId, open, Date.now(), owner); } catch { /* 不核 */ }
process.stdout.write([
  inheritedFrom ? inheritedLine(inheritedFrom, lang) : null,
  r.changes.length ? T(`记下了：${r.changes.join('、')}`, `Recorded: ${r.changes.join(', ')}`) : T('没有改动', 'No change'),
  r.problems.length ? T(`问题：${r.problems.join('；')}`, `Problems: ${r.problems.join('; ')}`) : null,
  // 线清单上判据满足就自动关（D4），所以新记的事当场写判据最划算；核不了的不用补。
  unchecked.length ? T(`新记的 ${unchecked.join('、')} 没写判据：做完能由机器核（合并、推到、文件、进程退出）就补「${unchecked[0]} 判据：…」，判据满足会自动关；核不了不用补。`,
    `${unchecked.join(', ')} ${unchecked.length === 1 ? 'has' : 'have'} no check: if a machine can tell it is done (merged, pushed, file, exited), add "${unchecked[0]} check: …" and it closes itself once it holds; skip it if not.`) : null,
  inlineLine(open, lang),
].filter(Boolean).join('\n') + '\n');
process.exit(r.problems.length ? 1 : 0);
