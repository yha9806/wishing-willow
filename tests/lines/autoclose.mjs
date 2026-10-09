#!/usr/bin/env node
// 线清单上机器核到判据满足就自动关（ops-private plan 2026-10-09「清单挂在线上」⑧，spec D4、V5）：真跑 listctl、核查进程和开头钩子。
//
// 状态目录用临时目录（WILLOW_STATE_DIR），判据只用临时目录里的文件，不调 gh。标题全是虚构的。
// node tests/lines/autoclose.mjs                       正常跑
// WILLOW_TEST_HOOKS=<另一份 hooks 目录> node …         拿别的版本跑（先在改之前的代码上跑一遍，确认会变红）

import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = process.env.WILLOW_TEST_HOOKS || join(HERE, '..', '..', 'plugin', 'hooks');
const STATE = mkdtempSync(join(tmpdir(), 'willow-autoclose-'));
const FILES = mkdtempSync(join(tmpdir(), 'willow-autoclose-files-'));
const TRANSCRIPT = join(STATE, 'transcript.jsonl');
writeFileSync(TRANSCRIPT, '');
// 不让 listctl 在后台起核查进程：核查由测试自己同步跑，结果不靠运气。
const ENV = { ...process.env, LANG: 'zh_CN.UTF-8', LC_ALL: '', LC_MESSAGES: '', WILLOW_LANG: '', WILLOW_STATE_DIR: STATE, WILLOW_CHECK_SPAWN: '0' };

const failures = [];
function check(label, ok, detail) {
  if (!ok) failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.log(`    ${ok ? '·' : '✗'} ${label}${ok || !detail ? '' : `  (${String(detail).slice(0, 300)})`}`);
  return ok;
}
const run = (script, args, input) => {
  const r = spawnSync(process.execPath, [join(HOOKS, script), ...args], { input, env: ENV, encoding: 'utf8', timeout: 20_000 });
  let ctx = '';
  try { ctx = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? ''; } catch { /* 没注入 */ }
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ctx };
};
let n = 0;
const capture = (sid, prompt) => run('capture.mjs', [], JSON.stringify({
  session_id: sid, transcript_path: TRANSCRIPT, cwd: '/tmp/fake/project', prompt_id: `p-${sid}-${(n += 1)}`, hook_event_name: 'UserPromptSubmit', prompt,
}));
const listctl = (sid, ...args) => run('listctl.mjs', ['--session', sid, ...args]);
const checker = (sid) => run('check.mjs', ['--session', sid]);
const LINE = '合成线丙';
const linePath = join(STATE, 'lines', `${LINE}.jsonl`);
const events = () => (existsSync(linePath) ? readFileSync(linePath, 'utf8') : '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const itemNow = (id) => { let x = null; for (const e of events()) if (e.id === id) x = e.item; return x; };
const f = (name) => join(FILES, name);
const A = 'ac-sess-a';
const C = 'ac-sess-c';

console.log('\n  lines · 机器核到就关\n');

capture(A, '把合成事项甲到丁这几件做完');
let r = listctl(A, '--line', LINE);
check('认线', r.code === 0, r.stderr);
r = listctl(A, `+ 在做：合成事项甲（判据：文件 ${f('done-a.txt')}）`, `+ 在做：合成事项乙（判据：文件 ${f('done-b.txt')}）`,
  '+ 在做：合成事项丙（判据：作者说可以）', '+ 在做：合成事项丁');
check('记下四件', r.code !== null && events().length === 4, `${r.code} ${r.stderr}`);
check('新记的没写判据：只提醒没写的那件', r.stdout.includes('新记的 L4 没写判据') && !/新记的[^\n]*L[123]/.test(r.stdout), r.stdout);

// 判据满足一件：核查进程关它，别的不动
writeFileSync(f('done-a.txt'), 'x');
r = checker(A);
const l1 = itemNow('L1');
const closeEv = events().find((e) => e.id === 'L1' && e.via === 'check');
check('核查进程正常退出', r.code === 0, r.stderr);
check('V5：判据满足的那件被关掉', l1?.status === '做完', JSON.stringify(l1));
check('V5：事件写明是机器关的、证据写核到了什么', closeEv && closeEv.session === A && /机器核到：.*done-a\.txt 已存在/.test(l1?.evidence ?? ''),
  JSON.stringify(closeEv));
check('判据没满足的不动', itemNow('L2')?.status === '在做');
check('人工判的判据不动', itemNow('L3')?.status === '在做');
check('核查结果按线存，不按会话存', existsSync(join(STATE, 'lines', `${LINE}.checks`)) && !existsSync(join(STATE, `${A}.checks`)));

// V5：下一轮开头列出机器关掉的，只列一次
let c = capture(A, '接着把合成事项乙也做完');
check('V5：下一轮开头列出机器关掉的', c.ctx.includes('机器核到判据满足，关掉了：L1 合成事项甲（机器核到：'), c.ctx.slice(0, 900));
c = capture(A, '再看一下合成事项丙');
check('只列一次', !c.ctx.includes('关掉了：L1'));

// 重开：同一句判据不再自动关；改了判据、新判据满足了才再关
r = listctl(A, 'L1 → 在做：还要再看一遍');
check('重开', r.code === 0 && itemNow('L1')?.status === '在做', `${r.code} ${r.stderr}`);
checker(A);
check('重开后同一句判据不再自动关', itemNow('L1')?.status === '在做', JSON.stringify(itemNow('L1')));
r = listctl(A, `L1 判据：文件 ${f('done-c.txt')}`);
writeFileSync(f('done-c.txt'), 'x');
checker(A);
check('改了判据、新判据满足：再关', itemNow('L1')?.status === '做完', JSON.stringify(itemNow('L1')));

// 没认线的对话：照旧只点名，不自动关（10-07 spec 的会话清单不动）
capture(C, '把合成事项戊做完再说');
r = listctl(C, `+ 在做：合成事项戊（判据：文件 ${f('done-a.txt')}）`);
checker(C);
const sessList = readFileSync(join(STATE, `${C}.list.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
check('没认线：会话清单上的不自动关', sessList.items.find((x) => x.id === 'L1')?.status === '在做', JSON.stringify(sessList.items));
c = capture(C, '合成事项戊怎么样了');
check('没认线：照旧点名判据已满足', c.ctx.includes('L1 的判据已经满足'), c.ctx.slice(0, 900));

if (failures.length) {
  console.log(`\n  ${failures.length} 项没过\n`);
  process.exit(1);
}
console.log('\n  全部通过\n');
