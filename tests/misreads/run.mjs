#!/usr/bin/env node
// tools/misreads.mjs: the read-only summary of misread turns, taken from Claude Code's transcripts.
//
//   node tests/misreads/run.mjs
//
// Two kinds of turn are pulled out (author's P6, 2026-11-29):
//   self_flag   the model's own decode line starts with ⚠;
//   correction  the author's next message starts with 不 / 不对 / 不是 / 我是说.
// Both are counted from the transcript, not from the plugin's turn log: the transcript is the source of truth.
// The output carries the author's own words, so it must never be written inside this public repository.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOOL = process.env.WILLOW_MISREADS || join(ROOT, 'tools', 'misreads.mjs');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `：${detail}`}`);
  if (!ok) failed++;
}

// ── 造一份聊天记录 ──
let clock = Date.parse('2026-11-20T10:00:00Z');
const ts = () => new Date((clock += 60_000)).toISOString();
const human = (text, extra = {}) => ({ type: 'user', turnOrigin: 'human', promptSource: 'sdk', entrypoint: 'claude-desktop', cwd: '/w/proj', timestamp: ts(), message: { role: 'user', content: text }, ...extra });
const legacyHuman = (text) => ({ type: 'user', entrypoint: 'cli', cwd: '/w/proj', timestamp: ts(), message: { role: 'user', content: [{ type: 'text', text }] } });
const peer = (text) => ({ type: 'user', turnOrigin: 'peer', promptSource: 'system', isMeta: true, timestamp: ts(), message: { role: 'user', content: text } });
const note = () => ({ type: 'user', turnOrigin: 'task_notification', promptSource: 'system', timestamp: ts(), message: { role: 'user', content: '<task-notification><task-id>x</task-id></task-notification>' } });
const interrupt = () => ({ type: 'user', timestamp: ts(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
const toolResult = () => ({ type: 'user', timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } });
const said = (text, extra = {}) => ({ type: 'assistant', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });
const four = (decode, tag = '做某事') => `你批准的：某事\n我读成了：${decode}\n我补上的：无\n标签：${tag}\n\n正文。`;

function transcript(dir, project, sid, rows) {
  const d = join(dir, project);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${sid}.jsonl`), rows.map((r) => JSON.stringify({ sessionId: sid, ...r })).join('\n') + '\n');
}

const projects = mkdtempSync(join(tmpdir(), 'willow-misreads-'));
transcript(projects, '-w-proj', 'sess-a', [
  human('把表格改成三列'),
  said(four('⚠ 把表格改成三栏的图', '改图')),          // A1 自标 ⚠
  human('好的'),
  said(four('确认')),
  human('把第二节压短'),
  said(four('删掉第二节', '删第二节')),                 // A2 下一条「不对」
  toolResult(),
  said('做完了。'),
  human('不对，是压短不是删'),
  said(four('压短第二节')),
  human('换个标题'),
  said(four('换标题')),                                 // A3 中间夹通知，下一条「我是说」
  note(),
  said('通知收到。'),
  human('我是说副标题'),
  said(four('换副标题')),
  human('跑一下测试'),
  said(four('跑测试')),                                 // A4 被打断后「不是」
  interrupt(),
  human('<system-reminder>Linked sessions now: x</system-reminder>\n不是这个仓'),
  said(four('换仓跑测试')),
  human('看看日志'),
  said(four('看日志')),                                 // 对照：同行发来的「不对」不是作者说的
  peer('不对，先停一下'),
  said('收到。'),
  human('不错，继续'),                                   // A5 「不」开头也算，前缀记成「不」，读的人自己判
  said('```\n我读成了：⚠ 引用别人的话不算\n```\n正文'),  // 对照：栅栏里的 ⚠ 不算
  human('好'),
  said(four('⚠ 子代理说的不算'), { isSidechain: true }),  // 对照：子代理
  human('This session is being continued from a previous conversation that ran out of context.', { turnOrigin: 'human' }),
  said(four('续上')),
  human('嗯'),
]);
// 旧版聊天记录没有 turnOrigin：照信封与 isMeta 认人说的话。
transcript(projects, '-w-old', 'sess-b', [
  legacyHuman('写个脚本'),
  said(four('写脚本')),
  legacyHuman('我是说 shell 脚本'),
  said(four('写 shell 脚本')),
]);
// 窗口外的一轮：--since 之后不该出现。
clock = Date.parse('2026-10-01T10:00:00Z');
transcript(projects, '-w-early', 'sess-c', [human('早先的话'), said(four('⚠ 早先读偏')), human('不对')]);

function run(args) {
  return spawnSync(process.execPath, [TOOL, '--projects', projects, ...args], { encoding: 'utf8' });
}
function readTsv(p) {
  const [head, ...rows] = readFileSync(p, 'utf8').split('\n').filter((l) => l);
  const cols = head.split('\t');
  return rows.map((l) => Object.fromEntries(l.split('\t').map((v, i) => [cols[i], v])));
}

console.log('\n  misreads · 读偏汇总（只读）\n');

const out = mkdtempSync(join(tmpdir(), 'willow-misreads-out-'));
const r = run(['--out', out, '--since', '2026-11-01']);
check('跑成功', r.status === 0, r.stderr || r.stdout);
const tsvPath = join(out, 'misreads.tsv');
const rows = existsSync(tsvPath) ? readTsv(tsvPath) : [];
const find = (pred) => rows.find(pred);

const a1 = find((x) => x.decode?.startsWith('⚠ 把表格'));
check('自标 ⚠ 的一轮抽出来，kind=self_flag', a1?.kind === 'self_flag', JSON.stringify(a1));
check('自标那一轮带作者原话与标签', a1?.prompt === '把表格改成三列' && a1?.tag === '改图', JSON.stringify(a1));

const a2 = find((x) => x.decode === '删掉第二节');
check('下一条以「不对」开头 → correction，前缀记「不对」', a2?.kind === 'correction' && a2?.next_prefix === '不对', JSON.stringify(a2));
check('隔着工具结果也找得到下一条作者消息', a2?.next_text === '不对，是压短不是删', JSON.stringify(a2));

const a3 = find((x) => x.decode === '换标题');
check('中间夹着任务通知，跳过它看作者的下一条', a3?.next_prefix === '我是说', JSON.stringify(a3));

const a4 = find((x) => x.decode === '跑测试');
check('剥掉 system-reminder 再看开头', a4?.next_prefix === '不是', JSON.stringify(a4));
check('中间被打断记成 interrupted=1', a4?.interrupted === '1', JSON.stringify(a4));

check('同行会话发来的「不对」不算作者纠正', !find((x) => x.decode === '看日志' && x.next_prefix === '不对'), JSON.stringify(find((x) => x.decode === '看日志')));
const a5 = find((x) => x.decode === '看日志');
check('「不错」照规则记成前缀「不」，留给读的人判', a5?.next_prefix === '不' && a5?.next_text === '不错，继续', JSON.stringify(a5));

check('栅栏里引用的 ⚠ 不算', !find((x) => x.decode?.includes('引用别人')), '被算进去了');
check('子代理的 ⚠ 不算', !find((x) => x.decode?.includes('子代理')), '被算进去了');
check('续接摘要不算作者消息', !find((x) => x.prompt?.startsWith('This session is being continued')), '被算进去了');

const b = find((x) => x.decode === '写脚本');
check('旧版聊天记录（没有 turnOrigin）照样认', b?.next_prefix === '我是说', JSON.stringify(b));

check('--since 之外的轮不出现', !find((x) => x.decode?.includes('早先')), '出现了');
check('共抽出 6 轮', rows.length === 6, `${rows.length} 轮`);

const sum = existsSync(join(out, 'summary.json')) ? JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')) : null;
check('summary.json 给出分母（有解码的作者轮）', sum?.turns_with_decode === 11, JSON.stringify(sum));
check('summary.json 分开数两类', sum?.self_flag === 1 && sum?.correction === 5, JSON.stringify(sum));

// 不给 --out：只报数，不吐原话。
const c = run(['--since', '2026-11-01']);
check('不给 --out 只报数', c.status === 0 && !c.stdout.includes('把表格改成三列') && /self_flag/.test(c.stdout), c.stdout + c.stderr);

// 不许写进公开仓。
const inside = join(ROOT, 'tests', 'misreads', 'tmp-out');
const d = run(['--out', inside, '--since', '2026-11-01']);
check('--out 落在许愿柳仓里就拒绝', d.status !== 0 && !existsSync(join(inside, 'misreads.tsv')), `exit=${d.status}`);
rmSync(inside, { recursive: true, force: true });

// 只读：跑完聊天记录一个字节都没变。
const before = readFileSync(join(projects, '-w-proj', 'sess-a.jsonl'), 'utf8');
run(['--out', out]);
check('聊天记录没被改', readFileSync(join(projects, '-w-proj', 'sess-a.jsonl'), 'utf8') === before, '变了');

rmSync(projects, { recursive: true, force: true });
rmSync(out, { recursive: true, force: true });
console.log(failed ? `\n  ${failed} 项失败\n` : '\n  全部通过\n');
process.exit(failed ? 1 : 0);
