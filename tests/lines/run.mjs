#!/usr/bin/env node
// 线清单（_lines.mjs）的检查：一行一件、重放、拿号的锁、两个对话同时写（ops-private spec 2026-10-09「清单挂在线上」V2）。
//
// 状态目录用临时目录（WILLOW_STATE_DIR），不碰真的 ~/.claude/willow。标题全是虚构的。
// node tests/lines/run.mjs             正常跑
// node tests/lines/run.mjs --mutation  把锁关掉再跑并发那一段，必须变红：证明这段并发检查抓得到编号相撞

import { mkdtempSync, appendFileSync, mkdirSync, utimesSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = join(HERE, '..', '..', 'plugin', 'hooks');
const mutation = process.argv.includes('--mutation');

process.env.WILLOW_STATE_DIR = mkdtempSync(join(tmpdir(), 'willow-lines-'));
const L = await import(pathToFileURL(join(HOOKS, '_lines.mjs')).href);
const { parseOps } = await import(pathToFileURL(join(HOOKS, '_list.mjs')).href);
const ops = (...lines) => parseOps(lines.map((l) => `清单变化：\n${l}`));

const failures = [];
function check(label, ok, detail) {
  if (!ok) failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.log(`    ${ok ? '·' : '✗'} ${label}${ok || !detail ? '' : `  (${detail})`}`);
  return ok;
}

console.log('\n  lines · 一条线一本清单\n');

if (!mutation) {
  // 线名
  for (const n of ['许愿柳', 'IPM', 'AWT-loop', '清单 积压']) check(`线名可用：${n}`, L.validLineName(n));
  for (const n of ['', '.hidden', '../x', 'a/b', ' x', 'x ', 'a\\b', 'x'.repeat(41)]) check(`线名不可用：${JSON.stringify(n)}`, !L.validLineName(n));

  // 没有文件
  check('没有文件读出 null', L.readLine('空线') === null);

  // 新增、改动、重放
  const r1 = L.writeLine('甲线', ops('+ 在做：合成事项一', '+ 等你：合成事项二（依据：合成提交 abc1234）'), { session: 's-a', via: 'command', turnIndex: 1 });
  check('新增两件：写了两行', r1.written === 2, `written=${r1.written}`);
  const r2 = L.writeLine('甲线', ops('L1 做完：合成证据'), { session: 's-b', via: 'command', turnIndex: 1 });
  check('只改一件：只写一行', r2.written === 1, `written=${r2.written}`);
  const a = L.readLine('甲线');
  check('重放：两件，编号 L1、L2', a.items.map((x) => x.id).join(',') === 'L1,L2', a.items.map((x) => x.id).join(','));
  check('重放：L1 做完、L2 等你', a.items[0].status === '做完' && a.items[1].status === '等你', JSON.stringify(a.items.map((x) => x.status)));
  check('重放：三行事件、没有坏行', a.events === 3 && a.bad === 0, `events=${a.events} bad=${a.bad}`);
  const lines = readFileSync(L.linePath('甲线'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  check('事件记了对话、哪条路、改动说明', lines[2].session === 's-b' && lines[2].via === 'command' && lines[2].change.some((c) => c.includes('L1')),
    JSON.stringify({ session: lines[2].session, via: lines[2].via, change: lines[2].change }));

  // 换对话编号不变：另一个对话接着加，号接着排
  L.writeLine('甲线', ops('+ 在做：合成事项三'), { session: 's-c', via: 'command' });
  check('另一个对话新增：编号接着排成 L3', L.readLine('甲线').items.at(-1).id === 'L3');

  // 以后写的为准：另一个对话拿着旧的那件写回来，也是它为准（D7 选的就是这个）
  const stale = { ...a.items[0], status: '在做', text: '合成事项一（旧的那份）' };
  appendFileSync(L.linePath('甲线'), JSON.stringify({ v: 1, at: new Date().toISOString(), id: 'L1', item: stale, change: [], session: 's-old', via: 'command' }) + '\n');
  const b = L.readLine('甲线');
  check('同一件以后写的为准', b.items[0].status === '在做' && b.items[0].text.includes('旧的那份'), JSON.stringify(b.items[0]));
  check('别的件不受影响', b.items[1].status === '等你' && b.items[2].id === 'L3');

  // 坏行跳过、计数，不当成空清单
  appendFileSync(L.linePath('甲线'), 'not json\n{"v":1,"id":"L9"\n{"v":1,"id":"L8","item":{"id":"L7"}}\n');
  const c = L.readLine('甲线');
  check('坏行跳过并计数', c.bad === 3 && c.items.length === 3, `bad=${c.bad} items=${c.items.length}`);
  L.writeLine('甲线', ops('+ 在做：合成事项四'), { session: 's-c', via: 'command' });
  check('有坏行时照样拿号（L4）', L.readLine('甲线').items.at(-1).id === 'L4');

  // 锁：只改已有的不等锁；新增等锁；锁久了当成崩掉的清掉
  const lock = `${L.linePath('甲线')}.lock`;
  mkdirSync(lock);
  let t = Date.now();
  const r3 = L.writeLine('甲线', ops('L2 → 在做'), { session: 's-d', via: 'command' });
  check('锁被占着：只改已有的照写、不等', r3.written === 1 && Date.now() - t < 1000, `${Date.now() - t} ms`);
  t = Date.now();
  let threw = null;
  try { L.writeLine('甲线', ops('+ 在做：合成事项五'), { session: 's-d', via: 'command' }); } catch (e) { threw = String(e.message); }
  check('锁被占着且是新的：新增等满 3 秒报错、没写', threw !== null && Date.now() - t >= 3000 && L.readLine('甲线').items.length === 4,
    `threw=${threw} ${Date.now() - t} ms`);
  const old = new Date(Date.now() - 20000);
  utimesSync(lock, old, old);
  L.writeLine('甲线', ops('+ 在做：合成事项五'), { session: 's-d', via: 'command' });
  check('锁 20 秒没动：当成崩掉的清掉，新增写进去（L5）', L.readLine('甲线').items.at(-1).id === 'L5' && !existsSync(lock));
}

// 并发（V2）：两个进程各新增 200 件，同时一个把 L1–L20 的单号做完、一个把双号改题。
const N = 200, SEED = 20;
const line = mutation ? '并发线-变异' : '并发线';
L.writeLine(line, ops(...Array.from({ length: SEED }, (_, i) => `+ 在做：合成种子 ${i + 1}`)), { session: 'seed', via: 'command' });
const worker = (tag) => `
  const L = await import(${JSON.stringify(pathToFileURL(join(HOOKS, '_lines.mjs')).href)});
  const { parseOps } = await import(${JSON.stringify(pathToFileURL(join(HOOKS, '_list.mjs')).href)});
  const op = (l) => parseOps(['清单变化：\\n' + l]);
  for (let i = 1; i <= ${N}; i++) {
    L.writeLine(${JSON.stringify(line)}, op('+ 在做：${tag}-' + i), { session: '${tag}', via: 'command' });
    if (i % 20 === 0) {
      const k = i / 20;   // 1–10：只动种子 L1–L20
      const id = '${tag}' === 'A' ? 'L' + (2 * k - 1) : 'L' + (2 * k);
      L.writeLine(${JSON.stringify(line)}, op('${tag}' === 'A' ? id + ' 做完：合成证据' : id + ' 改题：B 改的 ' + id), { session: '${tag}', via: 'command' });
    }
  }`;
const run = (tag) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['--input-type=module', '-e', worker(tag)], {
    env: { ...process.env, ...(mutation ? { WILLOW_LINES_LOCK: 'off' } : {}) }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => resolve({ code, err }));
});
const t0 = Date.now();
const [ra, rb] = await Promise.all([run('A'), run('B')]);
const ms = Date.now() - t0;
const results = [];
const ok = (label, cond, detail) => { results.push({ label, cond, detail }); };
ok('两个进程都正常退出', ra.code === 0 && rb.code === 0, `${ra.code}/${rb.code} ${ra.err}${rb.err}`.slice(0, 300));
const d = L.readLine(line);
const texts = d.items.map((x) => x.text);
const want = [...['A', 'B'].flatMap((tag) => Array.from({ length: N }, (_, i) => `${tag}-${i + 1}`))];
const missing = want.filter((w) => !texts.includes(w));
ok('没有坏行', d.bad === 0, `bad=${d.bad}`);
ok(`${2 * N} 件新增一件不丢`, missing.length === 0, `丢了 ${missing.length} 件，如 ${missing.slice(0, 3).join('、')}`);
ok('编号不撞：L1 起连续、件数对得上', d.items.length === SEED + 2 * N && d.items.every((x, i) => x.id === `L${i + 1}`), `items=${d.items.length}`);
const seeds = d.items.slice(0, SEED);
ok('A 改的单号全是做完', seeds.filter((_, i) => i % 2 === 0).every((x) => x.status === '做完'));
ok('B 改的双号全改了题', seeds.filter((_, i) => i % 2 === 1).every((x) => x.text === `B 改的 ${x.id}`));
const ev = readFileSync(L.linePath(line), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
const per = (tag) => ev.filter((e) => e.session === tag).length;
ok(`每个进程的事件都在（各 ${N + N / 20} 行）`, per('A') === N + N / 20 && per('B') === N + N / 20, `A=${per('A')} B=${per('B')}`);

if (mutation) {
  const red = results.filter((x) => !x.cond);
  console.log(`  变异（锁关掉）并发 ${ms} ms：${red.length ? `变红 ${red.length} 项` : '没变红'}`);
  for (const x of red) console.log(`    ✗ ${x.label}  (${x.detail})`);
  console.log(red.length ? '\n  变异如期变红：并发检查抓得到编号相撞\n' : '\n  变异没变红：这段并发检查抓不到没锁的情形\n');
  process.exit(red.length ? 0 : 1);
}
console.log(`\n  并发：两个进程各 ${N} 件，${ms} ms`);
for (const x of results) check(x.label, x.cond, x.detail);

if (failures.length) {
  console.log(`\n  ${failures.length} 项没过\n`);
  process.exit(1);
}
console.log('\n  全部通过\n');
