// 一条线一本清单（ops-private spec 2026-10-09「清单挂在线上」D1、D6、D7）。
//
// 会话清单（_list.mjs）每轮追加一整份快照，读时只看最后一份。线清单换成多个对话一起写：
// 两个对话各拿一份旧快照改完再整份写回，后写的会把先写的那件盖回去。所以这里一行只记一件——
//   {v, at, id, item, change, session, turnId, turnIndex, via}
// item 是这一件改完以后的整件（和会话快照 items 里的一项同形）。读时从头过一遍，每个编号取最后一行：
// 不同的件互不影响，同一件被两个对话改，以后写的为准（D7）。
//
// 编号按线算，换对话不变。新增要拿号：在锁里读、算号、追加，锁是一个目录（spec ◌）；只改已有的件不加锁，
// 一次改动是一次 appendFileSync，几件一起写也是一次。
// 文件：<状态目录>/lines/<线名>.jsonl。不进任何仓（D6）；备份另做（plan ⑪）。

import { readFileSync, appendFileSync, existsSync, mkdirSync, rmdirSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './_willow.mjs';
import { applyOps, label, readList } from './_list.mjs';
import { pick } from './_lang.mjs';
import { itemCheck, checkEvidence, lineOwner } from './_check.mjs';

export const LINE_EVENT_VERSION = 1;

export function linesDir() {
  return join(stateDir(), 'lines');
}

// 线名就是文件名（spec ◌）：作者认的短名，可以是中文。不许有路径分隔符、不许以点开头、不许首尾空白，40 字以内。
const LINE_NAME = /^[^/\\\0.\s](?:[^/\\\0]{0,38}[^/\\\0\s])?$/u;

export function validLineName(name) {
  return typeof name === 'string' && LINE_NAME.test(name) && !name.includes('..');
}

export function linePath(name) {
  if (!validLineName(name)) throw new Error(`线名不合法：${JSON.stringify(name)}`);
  return join(linesDir(), `${name}.jsonl`);
}

const idNum = (id) => Number(String(id).slice(1)) || 0;

/**
 * 重放一本线清单。没有文件是 null。
 * 读不出的行跳过、计数（bad）：追加是一次写完的，读不出只会是崩在半途或被手改过，不能因此把整本当空的。
 * 返回 {items（按编号排）, events, bad, lastAt}。
 */
export function readLine(name) {
  const p = linePath(name);
  if (!existsSync(p)) return null;
  const byId = new Map();
  const atOf = {};   // 每件最后一次改的时刻：各对话的轮次不能互比，排「最近动过」只能看它
  let events = 0, bad = 0, lastAt = null;
  for (const raw of readFileSync(p, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try { e = JSON.parse(raw); } catch { bad += 1; continue; }
    if (!e || typeof e.id !== 'string' || !e.item || typeof e.item !== 'object' || e.item.id !== e.id) { bad += 1; continue; }
    byId.set(e.id, e.item);
    events += 1;
    if (typeof e.at === 'string') { lastAt = e.at; atOf[e.id] = e.at; }
  }
  const items = [...byId.values()].sort((a, b) => idNum(a.id) - idNum(b.id));
  return { items, events, bad, lastAt, atOf };
}

const CLOSED = new Set(['做完', '撤掉']);
export const isOpen = (x) => !CLOSED.has(x.status);

/**
 * 给 listBlock 的快照形状（_list.mjs 读会话清单得到的那种）：{items, problems, at, turnIndex, atOf, line}。
 * turnIndex 放事件数：listBlock 拿 turnIndex@at 判「清单变没变」，线清单每写一行它就变。没有文件就是空的一本。
 */
export function lineSnapshot(name) {
  const r = readLine(name);
  if (!r) return { items: [], problems: [], at: null, turnIndex: 0, atOf: {}, line: name };
  return { items: r.items, problems: r.bad ? [`线清单有 ${r.bad} 行读不出，跳过了`] : [], at: r.lastAt, turnIndex: r.events, atOf: r.atOf, line: name };
}

/** 已有的线：[{name, open, waitingYou, lastAt}]，最近写过的在前。读不出的那本照列，open 为 null。 */
export function listLines() {
  let names = [];
  try { names = readdirSync(linesDir()).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -'.jsonl'.length)).filter(validLineName); } catch { return []; }
  return names.map((name) => {
    try {
      const r = readLine(name);
      const open = (r?.items ?? []).filter(isOpen);
      return { name, open: open.length, waitingYou: open.filter((x) => x.status === '等你').length, lastAt: r?.lastAt ?? null };
    } catch { return { name, open: null, waitingYou: null, lastAt: null }; }
  }).sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
}

export { firstThree, FIRST_MAX, noWhy } from './_list.mjs';
import { noWhy } from './_list.mjs';

/** 一件写成一行：编号、状态、标题，带一句为什么（D2）：换状态时写的理由优先，没有就用依据。 */
export function itemLine(x, lang = 'zh') {
  const why = x.note || (x.basis && x.basis !== '预测' ? x.basis : null);
  const gap = !why && noWhy(x);
  return lang === 'en'
    ? `${x.id} ${label(x, 'en')}: ${x.text}${why ? ` (why: ${why})` : ''}${gap ? ` (no why given: add "${x.id} → waiting on you: <why>")` : ''}`
    : `${x.id} ${label(x)}：${x.text}${why ? `（为什么：${why}）` : ''}${gap ? `（没写为什么：补一句「${x.id} → 等你：<为什么>」）` : ''}`;
}

/** 本线里标题或依据含这几个词的开着的件（listctl --find）。词之间是「都要有」。 */
export function findInLine(name, query, max = 10) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const items = (readLine(name)?.items ?? []).filter(isOpen);
  const hits = items.filter((x) => words.every((w) => `${x.text} ${x.basis ?? ''} ${x.note ?? ''}`.toLowerCase().includes(w)));
  return { hits: hits.slice(0, max), more: Math.max(0, hits.length - max) };
}

/** 这场对话这一轮用命令记过的行（_list.mjs commandedLines 的线清单版）。 */
export function lineCommandedLines(name, sessionId, turnId, norm = (l) => l) {
  const out = new Set();
  const p = linePath(name);
  if (!existsSync(p) || turnId === null || turnId === undefined) return out;
  for (const raw of readFileSync(p, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (e?.via !== 'command' || e.session !== sessionId || e.turnId !== turnId) continue;
    for (const l of Array.isArray(e.lines) ? e.lines : []) if (typeof l === 'string') out.add(norm(l));
  }
  return out;
}

/** 某条路（via）某一刻之后写的改动说明。作者在面板里改的是 author（spec 清单实时 C，换成线清单），机器关的是 check。 */
export function lineViaChanges(name, sinceIso, via) {
  const p = linePath(name);
  if (!existsSync(p)) return [];
  const out = [];
  for (const raw of readFileSync(p, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (e?.via !== via || (sinceIso && !(String(e.at) > sinceIso))) continue;
    for (const c of Array.isArray(e.change) ? e.change : []) if (typeof c === 'string' && !out.includes(c)) out.push(c);
  }
  return out;
}
export const lineAuthorChanges = (name, sinceIso) => lineViaChanges(name, sinceIso, 'author');

/** 某一刻之后机器关掉、现在还是关着的件：「L3 标题（机器核到：…）」。重开过的不再列。 */
export function lineClosedByCheck(name, sinceIso, lang = 'zh') {
  const r = readLine(name);
  const p = linePath(name);
  if (!r || !existsSync(p)) return [];
  const ids = [];
  for (const raw of readFileSync(p, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (e?.via === 'check' && e.item?.status === '做完' && (!sinceIso || String(e.at) > sinceIso) && !ids.includes(e.id)) ids.push(e.id);
  }
  const now = new Map(r.items.map((x) => [x.id, x]));
  return ids.map((id) => now.get(id)).filter((x) => x && x.status === '做完')
    .map((x) => (lang === 'en' ? `${x.id} ${x.text} (${x.evidence ?? ''})` : `${x.id} ${x.text}（${x.evidence ?? ''}）`));
}

/** 核查结果存在哪（_check.mjs checksPath 的 owner）：认了线按线存，没认按会话存。 */
export function checksOwner(sessionId, state) {
  return state?.line && validLineName(state.line) ? lineOwner(state.line) : sessionId;
}

/**
 * 机器核到判据全部满足、件还开着的，关掉（D4；五项第 4 项改了 10-07 spec 的「不自动关」）。
 * 只关线清单上的：会话清单照旧只点名。事件记 via = check，证据写核到了什么；下一轮开头 capture 列出来（lineViaChanges）。
 * 人工判的（判据里有认不出的部分）、没满足、核不了的都不动。返回关掉的编号。
 */
export function autoClose(name, cache, meta = {}, lang = 'zh') {
  const cur = readLine(name);
  // 同一句判据只自动关一次：机器关了、有人重开，说明判据不够，再关就成了来回打转；改了判据（「L3 判据：…」）才再关。
  const met = (cur?.items ?? []).filter((x) => isOpen(x) && typeof x.check === 'string' && x.check
    && x.autoClosedCheck !== x.check && itemCheck(x, cache).state === 'met');
  if (!met.length) return [];
  const T = (zh, en) => pick(lang, zh, en);
  const ops = met.map((x) => ({ op: 'done', id: x.id, note: T(`机器核到：${checkEvidence(x, cache, lang)}`, `checked by machine: ${checkEvidence(x, cache, lang)}`) }));
  writeLine(name, ops, { ...meta, via: 'check' }, { lang, ctx: { checks: cache, now: meta.at ?? new Date().toISOString() },
    patch: (x) => { if (x.status === '做完' && x.check) x.autoClosedCheck = x.check; } });
  return met.map((x) => x.id);
}

/**
 * 新记的事没写判据（D4：新记的事当场写「怎么算做完」）：在做、等别的这两种多半落在提交、PR、文件上，提醒补一句；
 * 等你的是作者拍板，机器核不了，不提醒。返回编号。
 */
export function missingChecks(before, after) {
  const had = new Set((before ?? []).map((x) => x.id));
  return (after ?? []).filter((x) => !had.has(x.id) && (x.status === '在做' || x.status === '等') && !x.check).map((x) => x.id);
}

/**
 * 这场对话现在该读的那一本：认了线读线清单，没认读会话清单（readList 的形状，读不出是 {error}）。
 * state 是 readState(sessionId) 读出的会话状态；读者别各自判，判错一处就会把旧的会话快照当成现状。
 */
export function currentList(sessionId, state) {
  if (state?.line && validLineName(state.line)) {
    try { return lineSnapshot(state.line); } catch (e) { return { error: String(e?.message ?? e) }; }
  }
  return readList(sessionId);
}

/**
 * 认线时把会话清单上还开着的件带进线里（D1：事记在线上；不带的话认线前记的事就看不见了）。
 * 在锁里一次拿号：每件换成线上的新编号，挡着的编号跟着换，件上记来源 from = {session, id}，迁移（⑨）据此不再搬第二次。
 * 会话清单不动（spec 非目标：旧文件只读保留）。返回 {map: [[旧号, 新号]…], written}。
 */
export function carryIntoLine(name, items, meta = {}) {
  const open = (items ?? []).filter(isOpen);
  if (!open.length) return { map: [], written: 0 };
  return withLineLock(name, () => {
    const cur = readLine(name);
    let n = Math.max(0, ...(cur?.items ?? []).map((x) => idNum(x.id)));
    const map = new Map(open.map((x) => [x.id, `L${(n += 1)}`]));
    const at = meta.at ?? new Date().toISOString();
    const events = open.map((x) => {
      const id = map.get(x.id);
      const item = { ...x, id, from: { session: meta.session ?? null, id: x.id } };
      if (Array.isArray(x.blocks)) item.blocks = x.blocks.map((b) => map.get(b) ?? b);
      return { v: LINE_EVENT_VERSION, at, id, item, change: [`从对话带来 ${x.id} → ${id}`],
        session: meta.session ?? null, turnId: meta.turnId ?? null, turnIndex: meta.turnIndex ?? null, via: 'carry' };
    });
    mkdirSync(linesDir(), { recursive: true });
    appendFileSync(linePath(name), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return { map: [...map], written: events.length };
  });
}

/** 还没认线时开工注入的一段（D3）。 */
export function lineAskText(command, lang = 'zh') {
  const T = (zh, en) => pick(lang, zh, en);
  const lines = listLines();
  const known = lines.length
    ? lines.slice(0, 12).map((l) => (l.open === null ? T(`${l.name}（读不出）`, `${l.name} (unreadable)`) : T(`${l.name}（开着 ${l.open}）`, `${l.name} (${l.open} open)`))).join(T('、', ', '))
      + (lines.length > 12 ? T(` 等 ${lines.length} 条`, ` and ${lines.length - 12} more`) : '')
    : T('还没有', 'none yet');
  return T(
    `【Wishing-Willow · 认线】这场对话还没认是哪条线。已有的线：${known}。在这条回复里提议「这次是 X 线」（没有合适的就起个短名当新线），`
      + `作者回「.」确认后跑 ${command} --line "<线名>"。认了以后清单记在那条线上，换对话也接得上。`,
    `[Wishing-Willow · Line] This conversation has no line yet. Existing lines: ${known}. In this reply propose "this is the X line" (or a short new name), `
      + `and once the author confirms with "." run ${command} --line "<line name>". After that the list lives on that line and carries across conversations.`);
}

// 同步地等一小会儿（钩子是同步代码）。
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 10000;

/**
 * 拿号的锁：建 <线文件>.lock 目录，拿到就做，做完就删。
 * 等满 3 秒还拿不到：锁目录 10 秒以上没动过，当成崩掉的对话留下的，清掉再拿；否则报错，什么都不写。
 * WILLOW_LINES_LOCK=off 只给测试用（证明没有锁时编号会撞）。
 */
export function withLineLock(name, fn) {
  if (process.env.WILLOW_LINES_LOCK === 'off') return fn();
  const lock = `${linePath(name)}.lock`;
  mkdirSync(linesDir(), { recursive: true });
  const start = Date.now();
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    if (Date.now() - start > LOCK_WAIT_MS) {
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }   // 刚被放掉：再拿
      if (age > LOCK_STALE_MS) { try { rmdirSync(lock); } catch { /* 别人先清了 */ } continue; }
      throw new Error(`线「${name}」的锁 ${LOCK_WAIT_MS / 1000} 秒没拿到，没写`);
    }
    pause(5 + Math.floor(Math.random() * 15));
  }
  try { return fn(); } finally { try { rmdirSync(lock); } catch { /* 已不在 */ } }
}

// 一条改动说明里点到的编号（「新增 L3」「K2 认可（L4、L5）」）。
const mentions = (change, id) => new RegExp(`(?<![A-Za-z0-9])${id}(?![0-9])`).test(change);

/**
 * 往一本线清单里记一批改动（ops 是 _list.mjs parseOps 的输出）。
 * meta = {session, turnId, turnIndex, via, at}；via 记是哪条路写的：command / author / reply / check / migrate，认线时带进来的是 carry（spec ◌）。
 * 带新增的在锁里做；只改已有的不加锁。改了的件各追加一行，一次写完。
 * 返回 applyOps 的结果（items、changes、problems）加上 written（追加了几行）。
 */
export function writeLine(name, ops, meta = {}, { lang = 'zh', ctx = {}, patch = null } = {}) {
  const run = () => {
    const cur = readLine(name);
    const before = new Map((cur?.items ?? []).map((x) => [x.id, JSON.stringify(x)]));
    const turn = { turnId: meta.turnId ?? null, turnIndex: meta.turnIndex ?? null };
    const r = applyOps(cur?.items ?? [], ops, turn, lang, ctx);
    // patch：改了的件写下去之前再加几个字段（autoClose 记下关它时的判据）。
    if (typeof patch === 'function') for (const x of r.items) if (before.get(x.id) !== JSON.stringify(x)) patch(x);
    const at = meta.at ?? new Date().toISOString();
    const events = r.items
      .filter((x) => before.get(x.id) !== JSON.stringify(x))
      .map((x) => ({
        v: LINE_EVENT_VERSION, at, id: x.id, item: x,
        change: r.changes.filter((c) => mentions(c, x.id)),
        session: meta.session ?? null, turnId: turn.turnId, turnIndex: turn.turnIndex, via: meta.via ?? null,
        // 命令原样的行：同一轮回复末尾又写一遍时，回复解析（影子）据此跳过，和会话快照的 lines 同一用处。
        ...(Array.isArray(meta.lines) && meta.lines.length ? { lines: meta.lines } : {}),
      }));
    if (events.length) {
      mkdirSync(linesDir(), { recursive: true });
      appendFileSync(linePath(name), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    }
    return { ...r, written: events.length };
  };
  if (!validLineName(name)) throw new Error(`线名不合法：${JSON.stringify(name)}`);
  return ops.some((o) => o.op === 'add') ? withLineLock(name, run) : run();
}
