#!/usr/bin/env node
// SessionStart（source = compact）——上下文刚被压缩：把清单和清单的写法重新交给模型。
//
// 清单和那几条写法是每轮开头由 capture 注入的，压缩之后这一轮开头那份多半已经不在上下文里。
// 2026-09-24 实测：一轮中途自动压缩后，那一轮的回复既没写「清单变化」也没带清单那一行，做完的两项一直开着。
// 所以压缩一结束就重交一份完整的，并把「上次完整列出」清掉，下一轮开头照样完整列，不说「其余和第 N 轮一样」；
// 待触发条目同理（shown 清掉，下一轮重新说）。别的字段不动：这一轮的原话、偏移、声明都还是这一轮的。
// 压缩后能不能交话给模型：Claude Code 2.1.280 的 SessionStart 匹配值有 compact，「Exit code 0 - stdout shown to Claude」，
// 输出里认 hookSpecificOutput.additionalContext。

import { readStdin, parseInput, readState, writeState, quietExit } from './_willow.mjs';
import { listBlock, listRules, commandRule, listCommand } from './_list.mjs';
import { validLineName, lineSnapshot, checksOwner } from './_lines.mjs';
import { selfLine } from './_links.mjs';
import { cardRule } from './_card.mjs';
import { sessionLang, pick } from './_lang.mjs';
import { retryInherit, inheritedLine } from './_inherit.mjs';

const HEAD_ZH = '【Wishing-Willow · 压缩后】上下文刚被压缩，这一轮开头交给你的清单和写法可能已经不在了，这里重交一份。'
  + '这一轮里已经做完或变了的事，照下面的写法在回复末尾补上。';
const HEAD_EN = '[Wishing-Willow · After compaction] The context was just compacted, so the list and its rules handed to you at the start of this turn '
  + 'may be gone. Here they are again. Anything already finished or changed this turn, add at the end of your reply as described below.';

try {
  const input = parseInput(readStdin());
  if (!input || input.source !== 'compact') quietExit();
  const sessionId = input.session_id;
  if (typeof sessionId !== 'string') quietExit();

  const prev = readState(sessionId);
  const lang = sessionLang(prev);
  // 续接后第一轮就被压缩、清单还没接上：先补查，重交的就是接上的那份，并说继承自哪里（_inherit.mjs）。
  let listInherit = prev?.listInherit ?? null;
  // 认了线：重交那条线的清单，不补查续接（plan ⑥）。
  const line = prev?.line && validLineName(prev.line) ? prev.line : null;
  const r = prev && !line ? retryInherit(sessionId, listInherit, typeof input.transcript_path === 'string' ? input.transcript_path : prev.transcriptPath, prev.turnIndex) : null;
  let list = null;
  try {
    list = (line
      ? listBlock(sessionId, 'full', prev?.turnIndex ?? null, null, lang, undefined, { line, cur: lineSnapshot(line), findCommand: `${listCommand(sessionId)} --find`, checksOwner: checksOwner(sessionId, prev) })
      : listBlock(sessionId, 'full', prev?.turnIndex ?? null, null, lang)).text;
    if (list && r?.from) list = pick(lang, '【Wishing-Willow · 清单】', '[Wishing-Willow · List] ') + inheritedLine(r.from, lang) + '\n' + list;
  } catch {
    list = pick(lang, '【Wishing-Willow · 清单】清单读不出，不能当作没有开着的事。', '[Wishing-Willow · List] The list can\'t be read. Don\'t take that as nothing being open.');
  }
  // 写作循环等别的来源转达过什么也一起忘掉：上下文里那份可能已被压缩掉，下一轮全部重说（_inbox.mjs）。
  if (r) listInherit = r.from ? { ...r, told: !!list } : r;
  if (prev) writeState(sessionId, { ...prev, listShown: null, shown: null, inboxSaid: null, listInherit });

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: [pick(lang, HEAD_ZH, HEAD_EN), `${listRules(lang)}\n${cardRule(lang)}\n${commandRule(sessionId, lang)}\n${selfLine(sessionId, lang)}`, list].filter(Boolean).join('\n\n'),
    },
  }));
  process.exit(0);
} catch {
  quietExit();
}
