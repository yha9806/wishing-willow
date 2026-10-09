#!/usr/bin/env node
// 认线与线清单的写入路（ops-private plan 2026-10-09「清单挂在线上」⑥⑦，spec V4）：真的跑钩子和 listctl。
//
// 状态目录用临时目录（WILLOW_STATE_DIR），标题全是虚构的。
// node tests/lines/flow.mjs                       正常跑
// WILLOW_TEST_HOOKS=<另一份 hooks 目录> node …    拿别的版本跑（先在改之前的代码上跑一遍，确认会变红）

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = process.env.WILLOW_TEST_HOOKS || join(HERE, '..', '..', 'plugin', 'hooks');
const STATE = mkdtempSync(join(tmpdir(), 'willow-flow-'));
const TRANSCRIPT = join(STATE, 'transcript.jsonl');
writeFileSync(TRANSCRIPT, '');
// 回复解析钉成写清单：认了线的对话即使开关是写，也只写影子（plan ⑦：接不接等对照的数）。
const ENV = { ...process.env, LANG: 'zh_CN.UTF-8', LC_ALL: '', LC_MESSAGES: '', WILLOW_LANG: '', WILLOW_REPLY_PATH: 'list', WILLOW_STATE_DIR: STATE };

const failures = [];
function check(label, ok, detail) {
  if (!ok) failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.log(`    ${ok ? '·' : '✗'} ${label}${ok || !detail ? '' : `  (${String(detail).slice(0, 300)})`}`);
  return ok;
}

function hook(script, payload) {
  const r = spawnSync(process.execPath, [join(HOOKS, script)], { input: JSON.stringify(payload), env: ENV, encoding: 'utf8', timeout: 15_000 });
  let ctx = '';
  try { ctx = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? ''; } catch { /* 没注入 */ }
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ctx };
}
let turn = 0;
const capture = (sid, prompt) => hook('capture.mjs', {
  session_id: sid, transcript_path: TRANSCRIPT, cwd: '/tmp/fake/project', prompt_id: `p-${sid}-${(turn += 1)}`,
  hook_event_name: 'UserPromptSubmit', prompt,
});
const listctl = (sid, ...args) => {
  const r = spawnSync(process.execPath, [join(HOOKS, 'listctl.mjs'), '--session', sid, ...args], { env: ENV, encoding: 'utf8', timeout: 15_000 });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const state = (sid) => { try { return JSON.parse(readFileSync(join(STATE, `${sid}.json`), 'utf8')); } catch { return null; } };
const file = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null);
const sha = (p) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : null);
const LINE = '合成线';
const linePath = join(STATE, 'lines', `${LINE}.jsonl`);
const events = () => (file(linePath) ?? '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const listOf = (sid) => join(STATE, `${sid}.list.jsonl`);
const A = 'flow-sess-a';
const B = 'flow-sess-b';

console.log('\n  lines · 认线与写入路\n');

// ⑥ 没认线：开工请模型提议线名，问过的十轮内不再问
let c = capture(A, '把合成事项甲的稿子改完，再看看合成事项乙');
check('没认线的对话：第一轮注入里有认线一段', c.ctx.includes('认线') && c.ctx.includes('这次是 X 线') && c.ctx.includes('--line'), c.ctx.slice(-400));
check('认线一段说出已有的线：还没有', c.ctx.includes('已有的线：还没有'), c.ctx.slice(-400));
c = capture(A, '接着改合成事项甲那一节的第二段');
check('问过以后下一轮不再问', !c.ctx.includes('【Wishing-Willow · 认线】'));

// 认线之前照旧写会话清单
let r = listctl(A, '+ 在做：合成事项甲');
check('认线前：命令写进会话清单', r.code === 0 && existsSync(listOf(A)) && !existsSync(linePath), `${r.code} ${r.stderr}`);

// 认线：带走会话清单上开着的件，会话清单一个字节不动
const shaA = sha(listOf(A));
r = listctl(A, '--line', LINE);
check('认线：说认了、是新线、带过来 1 件', r.code === 0 && r.stdout.includes(`认了：这场对话记在「${LINE}」线上（新线）`) && r.stdout.includes('带过来 1 件') && r.stdout.includes('L1→L1'),
  `${r.code} ${r.stdout} ${r.stderr}`);
check('认线记进会话状态', state(A)?.line === LINE, JSON.stringify(state(A)?.line));
let ev = events();
check('带过来的件记了来源、走的是 carry', ev.length === 1 && ev[0].via === 'carry' && ev[0].item.from?.session === A && ev[0].item.from?.id === 'L1',
  JSON.stringify(ev));
check('认线时会话清单逐字节不变', sha(listOf(A)) === shaA);

// ⑦ 命令写进线清单，不写会话清单
r = listctl(A, '+ 等你：合成事项乙（依据：合成提交 abc1234）', '+ 等你：合成事项丙', '+ 等你：合成事项丁', '+ 等你：合成事项戊');
check('认线后：命令写进线清单', r.code === 0 && events().length === 5 && events().slice(1).every((e) => e.via === 'command' && e.session === A),
  `${r.code} ${r.stderr} events=${events().length}`);
check('认线后：会话清单不再写', sha(listOf(A)) === shaA);
check('线事件带原样的行（回复解析据此跳过重复）', events()[1]?.lines?.includes('+ 等你：合成事项乙（依据：合成提交 abc1234）'), JSON.stringify(events()[1]?.lines));
r = listctl(A, 'L3 → 等你：要你在两种写法里挑一种', 'L1 挡着：L2、L3');
check('改已有的件：写成线事件', r.code === 0 && events().length === 7, `${r.code} ${r.stderr} events=${events().length}`);

// 另一个对话：认线一段列出这条线，认了以后看得到 A 记的
c = capture(B, '看看合成线上还有什么要我定的');
check('另一个对话的认线一段列出已有的线和开着的件数', c.ctx.includes(`${LINE}（开着 5）`), c.ctx.slice(-400));
r = listctl(B, '--line', LINE);
check('B 认线：说线上开着 5 项、不带东西', r.code === 0 && r.stdout.includes('线上开着 5 项') && !r.stdout.includes('带过来'), `${r.code} ${r.stdout} ${r.stderr}`);
const topLines = r.stdout.split('\n').filter((l) => /^L\d+ 等你：/.test(l));
check('B 认线：只摆三件等你，每件带为什么，没写的照实标出', topLines.length === 3 && topLines.every((l) => l.includes('为什么'))
  && topLines.some((l) => l.startsWith('L4 ') && l.includes('没写为什么：补一句「L4 → 等你：<为什么>」')),
  topLines.join(' ｜ ') || r.stdout);
check('B 认线：挡着别的多的、换状态写了理由的在前', topLines[0]?.startsWith('L3 ') && topLines.some((l) => l.startsWith('L2 ') && l.includes('合成提交 abc1234')),
  topLines.join(' ｜ '));

// V4：认了线的对话，开头注入线清单，等你不超过三件，其余给找的办法
c = capture(B, '先把合成事项丙那件定下来');
check('B 开头注入的是线清单', c.ctx.includes(`【Wishing-Willow · 清单 · ${LINE} 线】开着 5 项`), c.ctx.slice(0, 600));
const youRows = c.ctx.split('\n').filter((l) => /^L\d+ 等你：/.test(l));
check('V4：本线等你不超过三件', youRows.length > 0 && youRows.length <= 3, `${youRows.length}：${youRows.join(' ｜ ')}`);
check('V4：每件带为什么或依据，没写的照实标出', youRows.every((l) => l.includes('为什么') || l.includes('依据'))
  && youRows.some((l) => l.includes('没写为什么')), youRows.join(' ｜ '));
check('其余的给找的办法', c.ctx.includes('其余') && c.ctx.includes('--find'), c.ctx.slice(0, 900));
check('认了线不再问线', !c.ctx.includes('【Wishing-Willow · 认线】'));
check('B 没有会话清单', !existsSync(listOf(B)));

// ⑦ 作者在面板里点的（--by author）：写成线事件，下一轮另一个对话里也说出来
r = listctl(B, '--by', 'author', 'L1 做完：合成证据');
const last = events().at(-1);
check('面板写进线清单，记 via = author', r.code === 0 && last?.via === 'author' && last?.session === B && last?.item.status === '做完', `${r.code} ${r.stderr} ${JSON.stringify(last)}`);
c = capture(A, '合成事项甲那一节接着写');
check('A 下一轮说出作者在面板里改的', c.ctx.includes('你在面板里改了') && c.ctx.includes('L1'), c.ctx.slice(0, 900));

// 找
r = listctl(A, '--find', '戊');
check('--find 找得到本线开着的件', r.code === 0 && /^L5 等你：合成事项戊/m.test(r.stdout), r.stdout + r.stderr);
r = listctl(A, '--find', '合成事项甲');
check('--find 不列关掉的件', r.code === 0 && r.stdout.includes('没找到'), r.stdout);

// 线名不合法：不认、状态不变
r = listctl(A, '--line', '../x');
check('线名不合法：退出 2、状态不变', r.code === 2 && state(A)?.line === LINE, `${r.code} ${r.stderr}`);

// 拿号的锁被占着：新增不写、照实报错
mkdirSync(`${linePath}.lock`, { recursive: true });
const n0 = events().length;
r = listctl(A, '+ 在做：合成事项己');
check('锁被占着：新增退出 1、说没写、线清单不变', r.code === 1 && r.stderr.includes('没写') && events().length === n0, `${r.code} ${r.stderr}`);
rmdirSync(`${linePath}.lock`);

// 回复里写的清单变化：认了线也只进影子，线清单不变（开关钉成写清单也一样）
const n1 = events().length;
appendFileSync(TRANSCRIPT, JSON.stringify({ type: 'assistant', uuid: 'flow-a1', isSidechain: false, timestamp: new Date().toISOString(),
  message: { role: 'assistant', content: [{ type: 'text', text: '改完了。\n\n清单变化：\n+ 在做：回复里写的合成事项庚\n\n下一步：L3 等你挑' }] } }) + '\n');
const st = hook('extract.mjs', { session_id: A, transcript_path: TRANSCRIPT, cwd: '/tmp/fake/project', prompt_id: state(A)?.turnId,
  hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: '改完了。\n\n下一步：L3 等你挑' });
const shadow = file(join(STATE, `${A}.shadow.jsonl`)) ?? '';
check('回复解析：线清单不变', st.code === 0 && events().length === n1, `${st.code} ${st.stderr} events=${events().length}`);
check('回复解析：会话清单不变', sha(listOf(A)) === shaA);
check('回复解析：进了影子、记着是哪条线', shadow.includes('回复里写的合成事项庚') && shadow.includes(`"line":"${LINE}"`), shadow.slice(-300));

// 压缩后重交：认了线就重交线清单
const cp = hook('compacted.mjs', { session_id: B, transcript_path: TRANSCRIPT, cwd: '/tmp/fake/project', hook_event_name: 'SessionStart', source: 'compact' });
check('压缩后重交的是线清单', cp.ctx.includes(`【Wishing-Willow · 清单 · ${LINE} 线】`), cp.ctx.slice(0, 600));

if (failures.length) {
  console.log(`\n  ${failures.length} 项没过\n`);
  process.exit(1);
}
console.log('\n  全部通过\n');
