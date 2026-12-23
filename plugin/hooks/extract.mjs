#!/usr/bin/env node
// Stop — pull the model's decode line out of the turn it just finished.
//
// If the line isn't there, we leave `decode` null and say nothing. A missing
// declaration is not an error to be corrected here; it is the state the reader
// is supposed to show you.

import {
  SCHEMA, readStdin, parseInput, readState, writeState, appendTurnLog, pruneState, findDeclaration, findNext, touchedPaths, mergeTouched, quietExit,
  turnAssistantRows, turnLastAt, turnFirstAt, turnCommits, locateTurnStart, turnFinalText, entrypoint } from './_willow.mjs';
import { parseOps, applyOps, readList, appendSnapshot, appendShadow, appliedRows, commandedLines, normLine, nextProblem, heldProblem, sweepDue, sweepText, openAsked } from './_list.mjs';
import { sessionLang } from './_lang.mjs';
import { hookupNotes, sessionVerdicts } from './_inbox.mjs';
import { cardProblem } from './_card.mjs';
import { claimProblem } from './_claim.mjs';
import { retryInherit } from './_inherit.mjs';
import { readChecks, startChecker, recheckForDone } from './_check.mjs';

// 回复末尾的「清单变化：」写到哪（ops-private spec 2026-10-09 D8 的对照，11-28 报数后作者选 C）：
//   by-turn（默认）：这一轮跑过清单命令（listctl.mjs），就只写 <会话>.shadow.jsonl——命令记过的再写进清单就是重复，
//                   影子期 3173 条里同轮重复占 78%；一条命令都没跑，回复是这一轮唯一的记法，照写清单——影子期这类 474 条，
//                   其中更早被命令记过的（跨轮重复）2 条。
//   shadow：一律只写影子（10-09 到 11-28 的默认）；list：一律写清单（10-09 以前）。
// 换回哪一种都只改下面这一个词。环境变量只给测试用（tests/replay 钉成 list）。
const REPLY_PATH = process.env.WILLOW_REPLY_PATH || 'by-turn';

try {
  if (process.env.WILLOW_SKIP === '1') quietExit();  // 中继进程不记，见 capture.mjs
  const input = parseInput(readStdin());
  if (!input) quietExit();

  const sessionId = input.session_id;
  if (typeof sessionId !== 'string') quietExit();

  let prev = readState(sessionId);
  // capture 那一刻聊天记录还没建出来，偏移是空的：按这一轮的 promptId 找回开头，下面读这一轮的都靠它，写回状态。
  // 没有它，这一轮只读得到最后一段文字，写在中间的清单变化、动过的文件、提交都丢掉（10-06 实见）。
  if (prev && typeof prev.transcriptOffset !== 'number') {
    const off = locateTurnStart(input.transcript_path, prev.turnId);
    if (off !== null) prev = { ...prev, transcriptOffset: off };
  }
  const found = findDeclaration(input, prev);
  const decode = found?.decode ?? null;
  const tag = found?.tag ?? null;
  const plan = found?.plan ?? null;
  const next = findNext(input, prev);
  const touched = mergeTouched(prev?.touched, touchedPaths(input, prev));

  // Only ever touch `decode` and the timestamp. `prompt` stays exactly as
  // capture.mjs wrote it — this hook has no business rewriting what you said.
  // 结束时刻取这一轮最后一条消息的时间；取不到（回答还没写进记录也算），或它不早于此刻，才用钩子跑的时刻（turnLastAt）。
  const nowMs = Date.now();
  const lastMs = turnLastAt(input, prev);
  const endedAt = new Date(lastMs !== null && lastMs < nowMs ? lastMs : nowMs).toISOString();

  // 长清单：这一轮的「清单变化：」块应用到上一份快照上，追加一份新的。旧清单读不出就不写——
  // 拿空清单盖掉它比读不出更糟；capture 会照实说读不出。清单出错不许拖垮下面声明的记录。
  // 续接时 capture 比抄旧消息还早、清单还没接上：先接上前身的清单，再记这一轮的变化（_inherit.mjs）。
  // 这一轮没对模型说过继承自哪里，记 told: false，下一轮开头说一次。
  // 桌面端只留开头四行（_willow.mjs isDesktop）：下面凡是清单的——续接前身的清单、解析回复末尾的清单变化、
  // 「下一步」点没点编号、提交后核等你、起核查进程、计划卡的形状——都不做。四行照读，轮次日志照记。
  const surface = entrypoint(input.transcript_path ?? prev?.transcriptPath);
  const desktop = surface === 'claude-desktop';
  let listInherit = prev?.listInherit ?? null;
  if (prev && !desktop) {
    const r = retryInherit(sessionId, listInherit, typeof input.transcript_path === 'string' ? input.transcript_path : prev.transcriptPath, prev.turnIndex);
    if (r) listInherit = r.from ? { ...r, told: false } : r;
  }

  let held = null;
  if (!desktop) try {
    // 这一轮已经用命令记过的行（listctl.mjs），回复末尾又写了一遍的，不再执行。
    const commanded = commandedLines(sessionId, prev?.turnId ?? null);
    // 写影子还是写清单：按轮分流看这一轮跑没跑过清单命令（见上面 REPLY_PATH）。
    const shadow = REPLY_PATH === 'shadow' || (REPLY_PATH === 'by-turn' && commanded.size > 0);
    // 已经执行过的消息不再执行：压缩会把它们原样重写进这一轮后面（见 appliedRows、turnSlice）。
    // 只要可能写过影子，影子里记过的也算执行过：同一轮结束钩子跑第二次时，前一次可能写进了清单或影子里的任何一边。
    const done = appliedRows(sessionId, { shadow: REPLY_PATH !== 'list' });
    const fresh = turnAssistantRows(input, prev).filter((r) => r.uuid === null || !done.has(r.uuid));
    const ops = parseOps(fresh.flatMap((r) => r.texts)).filter((o) => !(o.raw && commanded.has(normLine(o.raw))));
    // 一轮很长、中途没用命令记过、变化全攒到末尾：下一轮说出来（spec 清单实时 A）。
    // 一轮多长按记录里这一轮第一条与最后一条消息算；读不到开头再退回 capture 跑的时刻。
    const firstMs = turnFirstAt(input, prev) ?? Date.parse(prev?.updatedAt ?? '');
    held = heldProblem(ops, commanded.size, firstMs, lastMs ?? Date.parse(endedAt), sessionLang(prev));
    if (ops.length) {
      const cur = readList(sessionId);
      if (!cur?.error) {
        const turn = { turnId: prev?.turnId ?? null, turnIndex: prev?.turnIndex ?? null };
        const rows = fresh.filter((r) => r.uuid !== null && parseOps(r.texts).length).map((r) => r.uuid);
        // 写做完时只重核本机的判据；一轮结束的钩子不同步调 gh，联网的确认不了就不报（L11）。
        const checks = readChecks(sessionId);
        const snap = { at: endedAt, ...turn, ...applyOps(cur?.items, ops, turn, sessionLang(prev),
          { manuscripts: hookupNotes(sessionId), unhooked: cur?.unhooked, checks, now: endedAt,
            recheck: (it) => recheckForDone(it, checks, { net: false }) }), rows };
        if (shadow) appendShadow(sessionId, { ...snap, shadow: true }); else appendSnapshot(sessionId, snap);
      }
    }
  } catch { /* 见上 */ }

  // 「下一步」有没有点到清单上开着的项（spec D2）：有问题下一轮在【清单】里说出来。读不出清单就不判。
  // 这一轮提交过：之前记下、这一轮没碰过的等你，下一轮请模型逐条核一遍（sweepDue）。清单在这一轮的变化应用之后读。
  let nextIssue = null;
  let sweep = null;
  let swept = prev?.listSwept ?? null;
  if (!desktop) try {
    const latest = readList(sessionId);
    if (latest && !latest.error) {
      nextIssue = nextProblem(next, latest.items, sessionLang(prev));
      const commits = turnCommits(input, prev);
      const ti = prev?.turnIndex;
      if (commits.length && typeof ti === 'number') {
        const due = sweepDue(latest.items, ti, swept);
        sweep = sweepText(commits, due, sessionLang(prev));
        // 只留还开着的项：做完、撤掉的不必再记它上次什么时候问过（这张记录也管挂久了的点名，见 idleDue）。
        swept = openAsked({ ...(swept ?? {}), ...Object.fromEntries(due.map((x) => [x.id, ti])) }, latest.items);
      }
    }
  } catch { /* 不判 */ }

  // 做完判据（_check.mjs）：开着的项里有该核的，起一个脱离的核查进程，不等它；结果下一轮开头读。
  if (!desktop) try {
    const latest = readList(sessionId);
    if (latest && !latest.error && latest.items.some((x) => x.check)) startChecker(sessionId, latest.items);
  } catch { /* 不核 */ }

  // 计划卡的形状（轻计划 D2）：超过 8 行、有步没写「→ 怎么验」，下一轮说一次。读不出这一轮就不判。
  let card = null;
  if (!desktop) try { card = cardProblem(turnAssistantRows(input, prev).flatMap((r) => r.texts), sessionLang(prev)); } catch { card = null; }

  // 回复最后一段说做完了、可以投了，本会话所属的留言却判的是没就绪：下一轮开头说一次（_claim.mjs）。读不出就不判。
  // 同一轮里结束钩子跑了两次（别的 Stop 钩子把这一轮拦回去接着做）：前一次记下的不丢。capture 每轮开头清掉，所以 prev 里的只会是这一轮的。
  let claim = null;
  try { claim = claimProblem(turnFinalText(input, prev), () => sessionVerdicts(sessionId), sessionLang(prev)); } catch { claim = null; }

  if (prev) {
    writeState(sessionId, { ...prev, entrypoint: surface, decode, tag, plan, next, touched, turnEndedAt: endedAt, updatedAt: endedAt, nextProblem: nextIssue, listHeld: held,
      listSweep: sweep, listSwept: swept, cardProblem: card, claimProblem: claim ?? prev.claimProblem ?? null, listInherit });
    // 只在 capture 跑过的时候记日志：没有 capture 就没有原话，也没有「问没问」，
    // 记一条三个字段都是 null 的东西只会让统计更难看懂。
    appendTurnLog(sessionId, {
      turnId: prev.turnId ?? null,
      at: prev.updatedAt ?? null,
      endedAt,
      interrupted: false,
      supersededAt: null,
      midTurn: prev.midTurn === true,
      reminded: prev.reminded ?? null,
      promptField: prev.promptField ?? null,
      origin: prev.origin ?? null,
      prompt: prev.prompt ?? null,
      decode,
      tag,
    });
  } else {
    // Stop without a preceding capture (plugin installed mid-turn, state wiped).
    // Record what we can rather than inventing a prompt.
    writeState(sessionId, {
      schema: SCHEMA,
      sessionId,
      pid: process.ppid,
      cwd: typeof input.cwd === 'string' ? input.cwd : null,
      turnId: typeof input.prompt_id === 'string' ? input.prompt_id : null,
      // 轮次只有 capture 知道，而这条路径正是「没有 capture」。
      // 写 0 是编一个看起来确定的数；不知道就写 null，读方显示「—」。
      turnIndex: null,
      updatedAt: new Date().toISOString(),
      prompt: null,
      decode,
      tag,
      plan,
      next,
      turnEndedAt: endedAt,
      midTurn: false,
      endedAt: null,
    });
  }
  pruneState(sessionId);
  process.exit(0);
} catch {
  quietExit();
}
