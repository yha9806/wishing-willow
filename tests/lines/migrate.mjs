#!/usr/bin/env node
// 迁移预演（ops-private plan 2026-10-09「清单挂在线上」⑨，spec D5、D7、V7）：去重、分线、件数对得上、旧的会话清单一个字节都不改。
//
// 状态目录用临时目录（WILLOW_STATE_DIR），会话清单是造出来的，标题全是虚构的。
// node tests/lines/migrate.mjs                       正常跑
// WILLOW_TEST_HOOKS=<另一份 hooks 目录> node …       拿别的版本跑（变异：去掉续接合并，应当变红）

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = process.env.WILLOW_TEST_HOOKS || join(HERE, '..', '..', 'plugin', 'hooks');
const STATE = mkdtempSync(join(tmpdir(), 'willow-migrate-'));
const PROJECTS = join(STATE, '.claude', 'projects');   // HOME 指到状态目录，迁移脚本按 ~/.claude/projects 找对话标题
const OUT = mkdtempSync(join(tmpdir(), 'willow-migrate-out-'));
const ENV = { ...process.env, WILLOW_STATE_DIR: STATE, HOME: STATE };

const failures = [];
function check(label, ok, detail) {
  if (!ok) failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.log(`    ${ok ? '·' : '✗'} ${label}${ok || !detail ? '' : `  (${String(detail).slice(0, 300)})`}`);
  return ok;
}
const item = (id, text, status, extra = {}) => ({ id, text, status, wait: status === '等' ? '别的' : null, basis: '预测', sourceTurn: 't', since: 0, touched: 0, ...extra });
const snap = (at, items, extra = {}) => ({ at, turnId: null, turnIndex: 1, items, changes: [], problems: [], rows: [], via: 'command', ...extra });
function session(sid, title, snaps) {
  writeFileSync(join(STATE, `${sid}.list.jsonl`), snaps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  mkdirSync(join(PROJECTS, 'p'), { recursive: true });
  writeFileSync(join(PROJECTS, 'p', `${sid}.jsonl`), `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: sid })}\n`);
}

// 前身 P：三件。续接 C 第一份快照是复制，之后把 L1 关掉、L2 改了说法、新加 L4。
session('mig-p', '合成甲线的对话', [
  snap('2026-10-01T10:00:00Z', [item('L1', '合成甲事一', '等你'), item('L2', '合成甲事二', '以后'), item('L3', '合成甲事三', '做完')]),
]);
session('mig-c', '合成甲线的对话（续）', [
  snap('2026-10-02T10:00:00Z', [item('L1', '合成甲事一', '等你', { since: 5 }), item('L2', '合成甲事二', '以后', { since: 5 }), item('L3', '合成甲事三', '做完', { since: 5 })],
    { inheritedFrom: { sessionId: 'mig-p', turnIndex: 1, at: '2026-10-01T10:00:00Z' } }),
  snap('2026-10-02T11:00:00Z', [item('L1', '合成甲事一', '做完', { evidence: 'x' }), item('L2', '合成甲事二（改了说法）', '以后'), item('L3', '合成甲事三', '做完'),
    item('L4', '合成乙事四', '在做')]),
]);
// 另一个对话：一件和 C 的 L4 同名（同线并成一件），一件像两条线、对话标题指向乙线。
session('mig-q', '合成乙线的对话', [
  snap('2026-10-03T10:00:00Z', [item('L1', '合成乙事四', '在做'), item('L3', '合成甲乙都提到的事', '等你')]),
]);
// 标题也看不出线的对话：这一件进未分线。
session('mig-r', '杂事', [snap('2026-10-03T12:00:00Z', [item('L1', '无从归类的事', '等')])]);
const rules = join(OUT, 'rules.json');
writeFileSync(rules, JSON.stringify({ lines: [
  { name: '甲线', text: ['合成甲'], title: ['合成甲线'] },
  { name: '乙线', text: ['合成乙', '甲乙'], title: ['合成乙线'] },
] }));

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const before = Object.fromEntries(readdirSync(STATE).filter((n) => n.endsWith('.list.jsonl')).map((n) => [n, sha(join(STATE, n))]));
const run = (...args) => spawnSync(process.execPath, [join(HOOKS, 'migrate.mjs'), ...args], { env: ENV, encoding: 'utf8', timeout: 20_000 });

console.log('\n  lines · 迁移预演\n');

const r = run('--rules', rules, '--json', join(OUT, 'plan.json'), '--report', join(OUT, 'report.md'));
check('预演正常退出', r.status === 0, `${r.status} ${r.stderr}`);
let plan = null;
try { plan = JSON.parse(readFileSync(join(OUT, 'plan.json'), 'utf8')); } catch (e) { check('明细读得出', false, String(e)); }
const c = plan?.counts ?? {};
const keep = plan?.keep ?? [];
const find = (text) => keep.find((t) => t.item.text === text);

check('V7：最后一份快照里开着的件数照实数（P 2、C 2、Q 2、R 1）', c.itemsInLastSnapshots === 7, JSON.stringify(c));
check('续接复制的合成一件：P 的 3 件和 C 的前 3 件是同 3 件事，加 C 的 L4、Q 的 2 件、R 的 1 件，一共 7 件事', c.things === 7, JSON.stringify(c));
check('改得最晚的那份算数：C 把 L1 关了，L1 不迁', !keep.some((t) => t.item.text === '合成甲事一'), keep.map((t) => t.item.text).join('｜'));
check('C 改了说法的 L2 按新说法迁，记 2 份、出生在 P', find('合成甲事二（改了说法）')?.copies === 2 && find('合成甲事二（改了说法）')?.born.sid === 'mig-p',
  JSON.stringify(find('合成甲事二（改了说法）')));
check('D5：「以后」迁过去是待做', find('合成甲事二（改了说法）')?.status === '待做' && c.later === 1, JSON.stringify(c));
check('同一条线上一字不差的并成一件、两处来源都记着', keep.filter((t) => t.item.text === '合成乙事四').length === 1 && c.mergedSameTitle === 1
  && find('合成乙事四')?.sources.length === 2, JSON.stringify(find('合成乙事四')));
check('V7：件数对得上（开着的事 − 并掉的 = 要迁的）', c.openThings - c.mergedSameTitle === c.toMigrate && c.toMigrate === keep.length, JSON.stringify(c));
check('按事项标题分线', find('合成甲事二（改了说法）')?.line === '甲线' && find('合成乙事四')?.line === '乙线');
check('像两条线：看出生对话的标题', find('合成甲乙都提到的事')?.line === '乙线' && find('合成甲乙都提到的事')?.by === '对话标题或目录',
  JSON.stringify(find('合成甲乙都提到的事')));
check('都不像：进未分线', find('无从归类的事')?.line === '未分线');
const md = existsSync(join(OUT, 'report.md')) ? readFileSync(join(OUT, 'report.md'), 'utf8') : '';
check('报告有分线表和校验值', md.includes('| 甲线 |') && md.includes('| 未分线 |') && md.includes(`mig-p ${before['mig-p.list.jsonl']}`), md.slice(0, 400));
const after = Object.fromEntries(readdirSync(STATE).filter((n) => n.endsWith('.list.jsonl')).map((n) => [n, sha(join(STATE, n))]));
check('V7：会话清单逐字节不变', JSON.stringify(after) === JSON.stringify(before));
check('预演不写线清单', !existsSync(join(STATE, 'lines')));
const a = run('--rules', rules, '--apply');
check('真迁还没做：--apply 拒绝、退出 2', a.status === 2 && a.stderr.includes('还没做'), `${a.status} ${a.stderr}`);

if (failures.length) {
  console.log(`\n  ${failures.length} 项没过\n`);
  process.exit(1);
}
console.log('\n  全部通过\n');
