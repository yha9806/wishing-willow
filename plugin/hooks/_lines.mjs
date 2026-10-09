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

import { readFileSync, appendFileSync, existsSync, mkdirSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './_willow.mjs';
import { applyOps } from './_list.mjs';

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
  let events = 0, bad = 0, lastAt = null;
  for (const raw of readFileSync(p, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try { e = JSON.parse(raw); } catch { bad += 1; continue; }
    if (!e || typeof e.id !== 'string' || !e.item || typeof e.item !== 'object' || e.item.id !== e.id) { bad += 1; continue; }
    byId.set(e.id, e.item);
    events += 1;
    if (typeof e.at === 'string') lastAt = e.at;
  }
  const items = [...byId.values()].sort((a, b) => idNum(a.id) - idNum(b.id));
  return { items, events, bad, lastAt };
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
 * meta = {session, turnId, turnIndex, via, at}；via 记是哪条路写的：command / author / check / migrate（spec ◌）。
 * 带新增的在锁里做；只改已有的不加锁。改了的件各追加一行，一次写完。
 * 返回 applyOps 的结果（items、changes、problems）加上 written（追加了几行）。
 */
export function writeLine(name, ops, meta = {}, { lang = 'zh', ctx = {} } = {}) {
  const run = () => {
    const cur = readLine(name);
    const before = new Map((cur?.items ?? []).map((x) => [x.id, JSON.stringify(x)]));
    const turn = { turnId: meta.turnId ?? null, turnIndex: meta.turnIndex ?? null };
    const r = applyOps(cur?.items ?? [], ops, turn, lang, ctx);
    const at = meta.at ?? new Date().toISOString();
    const events = r.items
      .filter((x) => before.get(x.id) !== JSON.stringify(x))
      .map((x) => ({
        v: LINE_EVENT_VERSION, at, id: x.id, item: x,
        change: r.changes.filter((c) => mentions(c, x.id)),
        session: meta.session ?? null, turnId: turn.turnId, turnIndex: turn.turnIndex, via: meta.via ?? null,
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
