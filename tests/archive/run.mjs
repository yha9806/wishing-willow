#!/usr/bin/env node
// The turn log is archived, never deleted.
//
//   node tests/archive/run.mjs                              # against plugin/hooks
//   WILLOW_HOOKS_DIR=/old/hooks node tests/archive/run.mjs  # against another copy (an older one must fail)
//
// Why (2026-11-29, the author approved P6): `<session>.log.jsonl` keeps only the last 20 turns, and a week after the
// session's process is gone the whole file was deleted. The log exists to measure how long a misreading went unnoticed,
// and nothing ever read it before it was gone. Now every turn is also appended to `archive/<session>.log.jsonl`, the
// live file still keeps 20 lines for the notch app, and pruning moves what the archive lacks before it removes the
// live file. If the archive cannot be written, the live file stays.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOKS = process.env.WILLOW_HOOKS_DIR || join(ROOT, 'plugin', 'hooks');
const W = await import(pathToFileURL(join(HOOKS, '_willow.mjs')).href);

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `：${detail}`}`);
  if (!ok) failed++;
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'willow-archive-'));
  process.env.WILLOW_STATE_DIR = dir;
  delete process.env.WILLOW_ARCHIVE_DIR;
  return dir;
}
const lines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()) : []);
const turn = (i) => ({ turnId: `t${i}`, at: `2026-11-01T00:00:${String(i).padStart(2, '0')}Z`, prompt: `p${i}`, decode: `d${i}` });
/** A pid that is certainly not running: a child that has already exited. */
const deadPid = () => spawnSync('true').pid;
function stale(dir, sid, logRows) {
  const state = join(dir, `${sid}.json`);
  writeFileSync(state, JSON.stringify({ schema: W.SCHEMA, sessionId: sid, pid: deadPid() }));
  if (logRows) writeFileSync(join(dir, `${sid}.log.jsonl`), logRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  utimesSync(state, old, old);
  return state;
}

console.log('\n  archive · 轮次日志归档、不删\n');

// 1. 每一轮也进归档：活日志留 20 条，归档留全部，顺序不变。
{
  const dir = fresh();
  for (let i = 1; i <= 25; i++) W.appendTurnLog('s1', turn(i));
  const live = lines(join(dir, 's1.log.jsonl'));
  const arch = lines(join(dir, 'archive', 's1.log.jsonl'));
  check('活日志仍只留最近 20 条', live.length === 20 && JSON.parse(live[0]).turnId === 't6', `活日志 ${live.length} 条`);
  check('归档有全部 25 条，按顺序', arch.length === 25 && arch.every((l, i) => JSON.parse(l).turnId === `t${i + 1}`), `归档 ${arch.length} 条`);
  rmSync(dir, { recursive: true, force: true });
}

// 2. 装上之前就在的活日志：第一次追加时整份先进归档，再接上新的一条。
{
  const dir = fresh();
  writeFileSync(join(dir, 's2.log.jsonl'), [1, 2, 3].map((i) => JSON.stringify(turn(i))).join('\n') + '\n');
  W.appendTurnLog('s2', turn(4));
  const arch = lines(join(dir, 'archive', 's2.log.jsonl'));
  check('旧活日志在第一次追加时并进归档', arch.length === 4 && JSON.parse(arch[3]).turnId === 't4', `归档 ${arch.length} 条`);
  W.appendTurnLog('s2', turn(5));
  check('之后只追加，不重复种', lines(join(dir, 'archive', 's2.log.jsonl')).length === 5, `归档 ${lines(join(dir, 'archive', 's2.log.jsonl')).length} 条`);
  rmSync(dir, { recursive: true, force: true });
}

// 3. 过期清理：活日志的内容移进归档，活日志才移走。
{
  const dir = fresh();
  const state = stale(dir, 's3', [turn(1), turn(2), turn(3)]);
  W.pruneState('someone-else');
  const arch = lines(join(dir, 'archive', 's3.log.jsonl'));
  check('清理后状态文件照旧清掉', !existsSync(state), '状态文件还在');
  check('清理后日志三条都在归档里', arch.length === 3 && JSON.parse(arch[2]).turnId === 't3', `归档 ${arch.length} 条`);
  check('清理后活日志移走', !existsSync(join(dir, 's3.log.jsonl')), '活日志还在');
  rmSync(dir, { recursive: true, force: true });
}

// 4. 归档已有的行不重复写。
{
  const dir = fresh();
  for (let i = 1; i <= 22; i++) W.appendTurnLog('s4', turn(i));   // 归档 22 条，活日志 3..22
  stale(dir, 's4', null);
  W.pruneState('someone-else');
  const arch = lines(join(dir, 'archive', 's4.log.jsonl'));
  check('清理时不把活日志里已归档的行再写一遍', arch.length === 22, `归档 ${arch.length} 条`);
  rmSync(dir, { recursive: true, force: true });
}

// 5. 归档写不进去：活日志留着，一条不丢。
{
  const dir = fresh();
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  process.env.WILLOW_ARCHIVE_DIR = blocker;            // 是个文件，建不了目录
  stale(dir, 's5', [turn(1)]);
  W.pruneState('someone-else');
  check('归档写不进去时活日志不删', lines(join(dir, 's5.log.jsonl')).length === 1, '活日志没了');
  check('归档写不进去时状态文件也留着，下次清理还找得到这份日志', existsSync(join(dir, 's5.json')), '状态文件被清了');
  W.appendTurnLog('s5', turn(2));
  check('归档写不进去不挡活日志', lines(join(dir, 's5.log.jsonl')).length === 2, `活日志 ${lines(join(dir, 's5.log.jsonl')).length} 条`);
  rmSync(dir, { recursive: true, force: true });
}

// 6. 对照：进程还在、或者没过 7 天，什么都不动（新旧代码都该过）。
{
  const dir = fresh();
  const state = join(dir, 's6.json');
  writeFileSync(state, JSON.stringify({ schema: W.SCHEMA, sessionId: 's6', pid: process.pid }));
  writeFileSync(join(dir, 's6.log.jsonl'), JSON.stringify(turn(1)) + '\n');
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  utimesSync(state, old, old);
  mkdirSync(join(dir, 'archive'), { recursive: true });
  W.pruneState('someone-else');
  check('对照：进程还活着的会话不动', existsSync(state) && lines(join(dir, 's6.log.jsonl')).length === 1, '被清了');
  rmSync(dir, { recursive: true, force: true });
}

// 7. 归档的位置可以改（WILLOW_ARCHIVE_DIR）。
{
  const dir = fresh();
  const elsewhere = join(dir, 'elsewhere');
  process.env.WILLOW_ARCHIVE_DIR = elsewhere;
  W.appendTurnLog('s7', turn(1));
  check('WILLOW_ARCHIVE_DIR 指定的位置收到归档', lines(join(elsewhere, 's7.log.jsonl')).length === 1, '没写到指定位置');
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `\n  ${failed} 项失败\n` : '\n  全部通过\n');
process.exit(failed ? 1 : 0);
