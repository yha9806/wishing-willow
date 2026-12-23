#!/usr/bin/env node
// In the Claude Code desktop app (the Code tab) Wishing-Willow keeps only the four opening lines.
//
//   node tests/desktop/run.mjs                              # against plugin/hooks
//   WILLOW_HOOKS_DIR=/old/hooks node tests/desktop/run.mjs  # against another copy (an older one must fail)
//
// Why (2026-11-28, the author): the desktop app has its own task list and next-step box. The plugin's list, list changes,
// "Next:" line, plan card, session-id line and one-key accept duplicated them. Terminal sessions keep everything.
//
// How a hook tells the desktop app: CLAUDE_CODE_ENTRYPOINT in its environment. The desktop app starts claude with it set to
// claude-desktop and claude keeps a value it is given; an interactive terminal session gets cli, `claude -p` gets sdk-cli.
// The hook payload carries no such field. tests/runtime checks that the installed claude still reads it this way.
//
// The variable can also be inherited: `open x.command` run from a desktop session starts Terminal.app with that session's
// environment, and every claude started in it afterwards says claude-desktop (2026-12-23). The transcript rows still say cli,
// so claude-desktop counts only when the transcript doesn't say otherwise.
//
// Every scenario runs twice in a fresh state directory: first as a terminal session, the control (the list is injected
// and written, so this test can see it happen), then as a desktop session.

import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOKS = process.env.WILLOW_HOOKS_DIR || join(ROOT, 'plugin', 'hooks');
const SID = 'desktop-test-0001';
const FOUR = ['你批准的：', '我读成了：', '我补上的：', '标签：'];

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `：${detail}`}`);
  if (!ok) failed++;
}

/** 跑一个钩子或命令。entrypoint 为 null 时不带这个变量（作者面板经 app 调 listctl 就是这样）。 */
function run(dir, script, { stdin = null, argv = [], entrypoint }) {
  const env = { ...process.env, WILLOW_STATE_DIR: dir, LANG: 'zh_CN.UTF-8', LC_ALL: '', LC_MESSAGES: '', WILLOW_LANG: '' };
  delete env.WILLOW_SKIP;
  delete env.WILLOW_CHECK_SPAWN;   // 核查进程照常起：要看桌面端起没起
  delete env.WILLOW_REPLY_PATH;   // 用代码里的默认值（影子）
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (entrypoint) env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
  const r = spawnSync(process.execPath, [join(HOOKS, script), ...argv], {
    input: stdin === null ? '' : JSON.stringify(stdin), env, encoding: 'utf8', timeout: 15000,
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
const ctxOf = (out) => { try { return JSON.parse(out || '{}')?.hookSpecificOutput?.additionalContext ?? ''; } catch { return ''; } };
const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null);
const lines = (p) => (readText(p) ?? '').split('\n').filter((l) => l.trim()).length;

/**
 * 一场对话走一遍：开头已有一份清单（改动以前记下的），一轮里回复写了清单变化，模型又跑了一次清单命令，接着压缩、用户只回「.」。
 * entrypoint 是钩子环境里的，written 是 claude 写进聊天记录每一行的；平时两者一样。
 */
async function scenario(entrypoint, written = entrypoint) {
  const dir = mkdtempSync(join(tmpdir(), 'willow-desktop-'));
  const tr = join(dir, 'transcript.jsonl');
  const listP = join(dir, `${SID}.list.jsonl`);
  const shadowP = join(dir, `${SID}.shadow.jsonl`);
  const base = { session_id: SID, transcript_path: tr, cwd: tmpdir(), permission_mode: 'default' };
  const now = (s = 0) => new Date(Date.now() + s * 1000).toISOString();
  const row = (type, uuid, at, content) => JSON.stringify({ type, uuid, isSidechain: false, entrypoint: written, timestamp: at, message: { role: type, content } }) + '\n';

  writeFileSync(tr, row('user', 'd-u0', now(-600), '更早的一轮，贴过一行记录："entrypoint":"cli","type":"user"'));
  // 改动以前就有的清单：一项在做，带一条已满足的判据（文件在）。终端一轮结束会起核查进程，写下 <会话>.checks。
  const met = join(dir, 'met.txt');
  writeFileSync(met, 'x');
  const item = { id: 'L1', text: '合成事项甲', status: '在做', wait: null, basis: '预测', sourceTurn: null, since: 0, touched: 0, check: `文件 ${met}` };
  writeFileSync(listP, JSON.stringify({ at: now(-500), turnId: 'p0', turnIndex: 0, items: [item], changes: ['新增 L1'], problems: [], rows: [], via: 'command', lines: ['+ 在做：合成事项甲'] }) + '\n');
  const listBefore = readText(listP);

  const out = { dir };
  // ① 一轮开头。
  const c1 = run(dir, 'capture.mjs', { entrypoint, stdin: { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p1', prompt: '把合成事项甲做完，再看看合成事项乙要不要做' } });
  out.capture = { ...c1, ctx: ctxOf(c1.stdout) };
  // ② 这一轮的回复：开头四行，末尾写了清单变化和下一步。
  appendFileSync(tr, row('user', 'd-u1', now(1), '把合成事项甲做完，再看看合成事项乙要不要做'));
  appendFileSync(tr, row('assistant', 'd-a1', now(2), [{ type: 'text', text:
    '你批准的：做完合成事项甲，看合成事项乙\n我读成了：做完合成事项甲，判断合成事项乙\n我补上的：无\n标签：做完事项甲\n\n做完了。\n\n'
    + '清单变化：\nL1 做完：合成证据\n+ 等你：合成事项乙要不要做\n\n下一步：等你看过——你定了再接着做；回「做」' }]));
  // ③ 模型照旧跑一次清单命令（长对话里，改动以前注入的写法还留在上下文里）。
  out.listctl = run(dir, 'listctl.mjs', { entrypoint, argv: ['--session', SID, '+ 以后：合成事项丙'] });
  // ④ 一轮结束。
  out.extract = run(dir, 'extract.mjs', { entrypoint, stdin: { ...base, hook_event_name: 'Stop', prompt_id: 'p1', stop_hook_active: false } });
  out.state = JSON.parse(readText(join(dir, `${SID}.json`)) ?? 'null');
  for (let i = 0; i < 30 && !existsSync(join(dir, `${SID}.checks`)); i++) await sleep(100);
  out.checks = existsSync(join(dir, `${SID}.checks`));
  out.listChanged = readText(listP) !== listBefore;
  out.shadowLines = lines(shadowP);
  // ⑤ 压缩。
  const k = run(dir, 'compacted.mjs', { entrypoint, stdin: { ...base, hook_event_name: 'SessionStart', source: 'compact' } });
  out.compacted = { ...k, ctx: ctxOf(k.stdout) };
  // ⑥ 用户只回「.」。
  appendFileSync(tr, row('user', 'd-u2', now(3), '.'));
  const c2 = run(dir, 'capture.mjs', { entrypoint, stdin: { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p2', prompt: '.' } });
  out.accept = { ...c2, ctx: ctxOf(c2.stdout) };
  out.files = readdirSync(dir).sort();
  await sleep(200);   // 让可能还在写的核查进程写完，再删目录
  rmSync(dir, { recursive: true, force: true });
  return out;
}

// ── 对照：终端会话。这些都看得到，下面桌面端的「没有」才有意义。 ──
const t = await scenario('cli');
check('对照·终端：开头注入四行', FOUR.every((s) => t.capture.ctx.includes(s)), t.capture.ctx.slice(0, 120));
check('对照·终端：开头注入清单写法、清单命令、会话号、计划卡和已有的清单',
  ['清单变化', 'listctl', '会话号', '计划卡', '合成事项甲'].every((s) => t.capture.ctx.includes(s)), t.capture.ctx.slice(0, 200));
check('对照·终端：模型跑清单命令，清单多一份快照', t.listChanged,`清单没变（listctl：${t.listctl.stdout.slice(0, 80)}）`);
check('对照·终端：回复末尾的清单变化记进影子', t.shadowLines === 1, `影子 ${t.shadowLines} 份`);
check('对照·终端：压缩后重交清单', t.compacted.ctx.includes('清单'), `压缩后输出：${t.compacted.stdout.slice(0, 80)}`);
check('对照·终端：只回「.」时按上一条的 回「做」来办', t.accept.ctx.includes('「做」'), t.accept.ctx.slice(0, 120));
check('对照·终端：判据满足的项，一轮结束起核查进程', t.checks, JSON.stringify(t.files));
check('对照·终端：「下一步」没点编号，记下问题下一轮说', typeof t.state?.nextProblem === 'string', `nextProblem=${JSON.stringify(t.state?.nextProblem)}`);

// ── 桌面端 ──
const d = await scenario('claude-desktop');
check('桌面端：开头注入四行', d.capture.status === 0 && FOUR.every((s) => d.capture.ctx.includes(s)), `退出码 ${d.capture.status}，注入：${d.capture.ctx.slice(0, 120)}`);
// 桌面端开着专注模式时，Claude 被告知用户只看得到最后一条消息，「最开头」就被读成最后那条的开头，四行要等一轮快结束才写。
check('桌面端：说明四行写在第一次用工具之前，用户只看得到最后一条时再写一遍', ['第一次用工具之前', '再写一遍'].every((s) => d.capture.ctx.split('\n')[0].includes(s)), d.capture.ctx.split('\n')[0]);
check('对照·终端：这句照旧', t.capture.ctx.startsWith('【Wishing-Willow】请在本轮回复的最开头写四行，再回答：\n'), t.capture.ctx.split('\n')[0]);
{
  const dir = mkdtempSync(join(tmpdir(), 'willow-desktop-'));
  const en = (entrypoint, sid) => ctxOf(run(dir, 'capture.mjs', { entrypoint, stdin: { session_id: sid, cwd: tmpdir(), permission_mode: 'default', hook_event_name: 'UserPromptSubmit', prompt_id: 'e1', prompt: 'Please find out why the synthetic report prints the wrong total and fix it.' } }).stdout).split('\n')[0];
  const [ed, et] = [en('claude-desktop', 'desktop-en-0001'), en('cli', 'desktop-en-0002')];
  check('桌面端·英文：同上', ['before your first tool call', 'repeat them'].every((s) => ed.includes(s)), ed);
  check('对照·终端·英文：这句照旧', et === '[Wishing-Willow] Open this reply with four lines, then answer:', et);
  rmSync(dir, { recursive: true, force: true });
}
for (const s of ['清单', '下一步', '计划卡', 'listctl', '会话号', '合成事项甲']) {
  check(`桌面端：开头注入里没有「${s}」`, !d.capture.ctx.includes(s), d.capture.ctx.slice(0, 200));
}
check('桌面端：一轮结束照样读出四行（我读成了、标签）',
  d.state?.decode === '做完合成事项甲，判断合成事项乙' && d.state?.tag === '做完事项甲', `decode=${JSON.stringify(d.state?.decode)} tag=${JSON.stringify(d.state?.tag)}`);
check('桌面端：状态里记下界面', d.state?.entrypoint === 'claude-desktop', `entrypoint=${JSON.stringify(d.state?.entrypoint)}`);
check('桌面端：模型跑清单命令，清单不变、退出码 0、告诉它这里不记',
  !d.listChanged && d.listctl.status === 0 && d.listctl.stdout.includes('桌面端'), `清单变了=${d.listChanged} 退出码 ${d.listctl.status} 输出：${d.listctl.stdout.slice(0, 80)}`);
check('桌面端：回复末尾的清单变化不记影子', d.shadowLines === 0 && !d.files.includes(`${SID}.shadow.jsonl`), `影子 ${d.shadowLines} 份`);
check('桌面端：不起核查进程、不写核查结果', !d.checks && !d.files.some((f) => f.startsWith(`${SID}.checks`)), JSON.stringify(d.files));
check('桌面端：一轮结束不判「下一步」、不攒提交后核对和计划卡问题',
  d.state && d.state.nextProblem == null && d.state.listSweep == null && d.state.cardProblem == null && d.state.listHeld == null,
  JSON.stringify({ nextProblem: d.state?.nextProblem, listSweep: d.state?.listSweep, cardProblem: d.state?.cardProblem, listHeld: d.state?.listHeld }));
check('桌面端：不续接前身的清单（listInherit 不动）', d.state && (d.state.listInherit ?? null) === null, `listInherit=${JSON.stringify(d.state?.listInherit)}`);
check('桌面端：压缩后不重交清单，什么都不注入', d.compacted.status === 0 && d.compacted.stdout === '', `退出码 ${d.compacted.status}，输出：${d.compacted.stdout.slice(0, 80)}`);
check('桌面端：只回「.」不当成回了建议', !d.accept.ctx.includes('只回了'), d.accept.ctx.slice(0, 120));
check('对照·终端：状态里记下界面', t.state?.entrypoint === 'cli', `entrypoint=${JSON.stringify(t.state?.entrypoint)}`);

// ── 从桌面端会话里打开的终端：环境变量是继承来的 claude-desktop，聊天记录里写的是 cli。要和终端会话完全一样。 ──
const i = await scenario('claude-desktop', 'cli');
check('继承了桌面端环境的终端：状态里记成 cli', i.state?.entrypoint === 'cli', `entrypoint=${JSON.stringify(i.state?.entrypoint)}`);
check('继承了桌面端环境的终端：开头注入和终端会话一样', ['清单变化', 'listctl', '会话号', '计划卡', '合成事项甲'].every((s) => i.capture.ctx.includes(s)), i.capture.ctx.slice(0, 200));
check('继承了桌面端环境的终端：清单命令照记', i.listChanged, `清单没变（listctl：${i.listctl.stdout.slice(0, 80)}）`);
check('继承了桌面端环境的终端：一轮结束照做清单那一套', i.shadowLines === 1 && i.checks && typeof i.state?.nextProblem === 'string', JSON.stringify({ shadow: i.shadowLines, checks: i.checks, nextProblem: i.state?.nextProblem }));
check('继承了桌面端环境的终端：压缩后重交清单', i.compacted.ctx.includes('清单'), `压缩后输出：${i.compacted.stdout.slice(0, 80)}`);

// 新会话的第一轮，聊天记录可能还没建出来：先信环境变量，一轮结束时按记录改过来（app 读的是状态里的这个字段）。
{
  const dir = mkdtempSync(join(tmpdir(), 'willow-desktop-'));
  const tr = join(dir, 'transcript.jsonl');
  const base = { session_id: SID, transcript_path: tr, cwd: tmpdir(), permission_mode: 'default', prompt_id: 'f1' };
  const stateOf = () => JSON.parse(readText(join(dir, `${SID}.json`)) ?? 'null')?.entrypoint;
  run(dir, 'capture.mjs', { entrypoint: 'claude-desktop', stdin: { ...base, hook_event_name: 'UserPromptSubmit', prompt: '新会话的第一句合成的话' } });
  const first = stateOf();
  writeFileSync(tr, JSON.stringify({ type: 'user', uuid: 'f-u1', promptId: 'f1', entrypoint: 'cli', timestamp: new Date().toISOString(), message: { role: 'user', content: '新会话的第一句合成的话' } }) + '\n');
  run(dir, 'extract.mjs', { entrypoint: 'claude-desktop', stdin: { ...base, hook_event_name: 'Stop', stop_hook_active: false } });
  check('第一轮还没有聊天记录：先按环境变量，一轮结束按记录改成 cli', first === 'claude-desktop' && stateOf() === 'cli', `开头 ${first}，结束 ${stateOf()}`);
  // 反过来，桌面端的对话拿到终端里接着跑：环境是 cli，旧行写着 claude-desktop，按环境走。
  writeFileSync(tr, JSON.stringify({ type: 'user', uuid: 'f-u1', entrypoint: 'claude-desktop', message: { role: 'user', content: 'x' } }) + '\n');
  run(dir, 'capture.mjs', { entrypoint: 'cli', stdin: { ...base, prompt_id: 'f2', hook_event_name: 'UserPromptSubmit', prompt: '拿到终端里接着跑的合成的话' } });
  check('桌面端的对话在终端里接着跑：按终端', stateOf() === 'cli', `entrypoint=${stateOf()}`);
  rmSync(dir, { recursive: true, force: true });
}

// 作者在 lintel 面板里点的（app 调 listctl --by author，app 的环境里没有 CLAUDE_CODE_ENTRYPOINT）不受影响：那是作者本人的操作。
{
  const dir = mkdtempSync(join(tmpdir(), 'willow-desktop-'));
  const tr = join(dir, 'transcript.jsonl');
  writeFileSync(tr, '');
  run(dir, 'capture.mjs', { entrypoint: 'claude-desktop', stdin: { session_id: SID, transcript_path: tr, cwd: tmpdir(), permission_mode: 'default', hook_event_name: 'UserPromptSubmit', prompt_id: 'q1', prompt: '作者面板那一路照旧能写清单吗' } });
  const r = run(dir, 'listctl.mjs', { entrypoint: null, argv: ['--session', SID, '--by', 'author', '+ 以后：作者点的一项'] });
  check('作者面板（不带界面变量）照旧写清单', r.status === 0 && lines(join(dir, `${SID}.list.jsonl`)) === 1, `退出码 ${r.status}，输出：${(r.stdout || r.stderr).slice(0, 80)}`);
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `  ${failed} 项没过` : '  全部通过');
process.exit(failed ? 1 : 0);
