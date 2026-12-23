import Foundation

/// 许愿柳作为 lintel 的来源程序：把每个会话写成一份活动（lintel 活动格式 v1）。
///
/// 灵动岛原来在视图里现算的东西——两翼标签、胶囊、耳朵、精简卡两行、「你的要求 / Claude 的理解 / Claude 在做」、
/// 数据条、点击面板的轮次与图表——在这里算成数据，lintel 只负责画。
/// 规则一条都不在这里新发明：每一段都对应一处原视图代码（注释里写了出处），迁移前后同一份状态必须画出同一个样子。
///
/// 依赖「你看过没有」的地方不在这里判：看过由 lintel 记。这里用两份临时的已读记录各算一遍（没看过 / 看过），
/// 写出「看过之后缩回」的开关或看过之后的另一种写法。
///
/// 输出是 JSON 字典，不依赖 lintel 的 Swift 代码：许愿柳公开仓不能引用私有仓，而且活动格式本来就是 JSON 协议。
/// 字段与 lintel `Sources/LintelCore/Validation.swift` 的结构表对齐，漂了由 `lintel validate` 抓。
@MainActor
enum ActivityExport {
    static let producerId = "willow"

    /// 许愿柳在 lintel 登记里的样子（`lintel register` 等价物，供 --lintel-register 与测试用）。
    static var registration: [String: Any] {
        [
            "name": L("许愿柳", "Wishing Willow"),
            "initial": "W",
            "events": [
                "declaration": ["attention": true],
                "choice": ["attention": true],
                "withdraw-interrupted": ["attention": false, "dismissExpandedAfter": 1.8],
                "withdraw-queued": ["attention": false],
                // 长清单出现新的等你、打回、撤掉、认可时发（spec V3）。09-27 发布前才发现漏登记：本机的登记表是手工加的，
                // 照 README 用 --with-registry 登记的人，清单一变整份活动就被 lintel 拒收。
                "list": ["attention": true],
            ],
            "nouns": [
                "activities": L("会话", "Sessions"),
                "history": L("轮次", "Turns"),
                "recentHistory": L("最近的轮次", "Recent turns"),
                "noTag": L("还没有标签", "No tag yet"),
            ],
        ]
    }

    /// 带时区与毫秒（与插件 `toISOString()` 同一种写法）。lintel 拒收不带时区的时刻。
    static func iso(_ d: Date?) -> Any { d.map { $0.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)) } ?? NSNull() }
    static func opt(_ v: Any?) -> Any { v ?? NSNull() }

    /// lintel 的短字段（标签、名字、注……）上限 64 字（Validation.Limit.short），超了整份活动被拒收、会话从刘海上消失，
    /// 刘海上一直挂着「有拒收」。10-12 实见：模型把一整句写成了「标签：」，78 字的标签进了右翼、耳朵、翻面标题、面板标题与轮次，五处一起拒。
    static func short(_ s: String) -> String { s.count > 64 ? String(s.prefix(63)) + "…" : s }

    /// 全部会话 → [活动 id: 活动字典]。
    static func activities(_ store: WillowStore, now: Date = Date()) -> [String: [String: Any]] {
        var out: [String: [String: Any]] = [:]
        for s in store.sessions { out[s.id] = activity(s, store, now: now) }
        return out
    }

    /// 这一轮还在进行：声明在等、而且会话进程还在。进程不在了（一轮没写完就关掉），这一轮不会再进行——
    /// 先前照样导出成「在跑」：计时从几天前一直走、胶囊在闪、带心跳，来源进程每 30 秒重写这些文件（F9，lintel 负担报告 2026-09-18）。
    static func turnLive(_ s: SessionState) -> Bool { s.declaration == .inProgress && s.isOpen }

    static func activity(_ s: SessionState, _ store: WillowStore, now: Date) -> [String: Any] {
        let unseen = SeenStore(ephemeral: true)
        let seen = SeenStore(ephemeral: true)
        if let t = s.record.turnId { seen.markSeen(sessionId: s.id, turnId: t) }
        let p = store.progress(for: s)
        let tl = store.timeline(for: s)

        var a: [String: Any] = [
            "schema": 1,
            "id": s.id,
            "revision": opt(s.record.turnId),
            "updatedAt": iso(s.record.updatedAt),
            "open": s.isOpen,
            "running": s.isRunning,
            "stale": s.isStale,
            "inProgress": turnLive(s),
            "rank": rank(s, store),
            "flagged": s.flaggedByModel,
            "activityAt": iso(WillowStore.activity(s)),
            "closedAt": iso(DetailView.closedAt(s)),
            "group": ["id": s.record.cwd ?? s.workspace, "name": s.workspace],
            "events": events(s, store),
            "status": status(s, store),
        ]
        // 对话的名字（桌面端的标题），不随每轮变；lintel 的名字上限 64 字，超了整份活动被拒收，这边先截短。
        if let n = SessionTitleCache.shared.title(path: s.record.transcriptPath) {
            a["name"] = short(n)
        }
        // 进行中的一轮计时在走：许愿柳停了（来源进程退出），lintel 要能看出「没有消息」，不能让计时一直走下去。
        if turnLive(s) { a["heartbeatSeconds"] = 60 }

        // 右翼：FocusRule.label；看过之后是否缩回
        let lu = FocusRule.label(s, unseen, store)
        let ls = FocusRule.label(s, seen, store)
        a["label"] = lu.map { ["text": short($0.text), "tone": s.declaration == .unreadable ? "red" : ($0.carried ? "white55" : "white")] } ?? NSNull()
        a["labelUntilSeen"] = lu != nil && ls == nil

        // 胶囊：FocusRule.pill + SessionPill
        let pu = FocusRule.pill(s, unseen, store)
        let ps = FocusRule.pill(s, seen, store)
        // 关掉的会话不上刘海（stale），胶囊不导出：它里面的「在跑」符号与计时只会是旧的。
        a["pill"] = s.isOpen ? (pu.map { pill($0, s, store) } ?? NSNull()) : NSNull()
        a["pillUntilSeen"] = s.isOpen && pu != nil && ps == nil

        // 耳朵：IslandExpandedContent.ears
        let tu = IslandExpandedContent.earTag(s, store: store, seen: unseen)
        let ts = IslandExpandedContent.earTag(s, store: store, seen: seen)
        var ears: [String: Any] = ["leading": s.workspace, "tag": earTag(tu, s), "phase": IslandExpandedContent.phaseWord(s, store: store)]
        if tu != ts { ears["tagSeen"] = earTag(ts, s) }
        a["ears"] = ears

        a["popup"] = IslandExpandedContent.compactLines(s, store: store).map { line -> [String: Any] in
            let tone: String = switch line.tone {
            case .primary: "primary"
            case .secondary: "secondary"
            case .warning: "warning"
            case .accent: "accent"
            case .quiet: "quiet"
            }
            return ["label": line.label, "text": line.text, "tone": tone, "lines": line.lines]
        }

        var body: [[String: Any]] = [request(s, tl), reading(s, tl, p)]
        if let tl { body.append(working(tl, asked: s.record.reminded != false)) }
        body.append(["kind": "stats", "cells": islandStats(s, tl, store)])
        a["body"] = body

        a["flip"] = ["title": title(s, store), "subtitle": s.workspace, "phase": IslandExpandedContent.phaseWord(s, store: store)]
        a["detail"] = detail(s, store, tl: tl, unseen: unseen, seen: seen)
        // 整场对话的长清单（ops-private spec 2026-09-24 对话层 V1–V6，lintel 分镜 ⑦④ ⑦⑦ ⑦⑨）：字这边写好，lintel 只排版。
        // 主动弹出只放变化（spec V3，分镜 ⑦⑤）：这一轮的清单快照里有该弹的变化，就发 list 事件，弹卡只列这几项。
        // 理解写出时照旧弹「要求 / 理解」（一轮开头）；清单变化在一轮结束时才记下，两者不在同一时刻。
        // 桌面端的对话不带清单（插件 _willow.mjs isDesktop，作者 2026-11-28）：新钩子在那里不写清单，
        // 改动以前记下的那份还在文件里，照读就是一份不再更新的旧清单一直挂着。弹卡、chain、「等你 N」、计划卡进度都不出。
        // 桌面端的 chain 改由 Claude 自带的步骤表来（下面 nativeChain，2026-11-29）。
        let listOn = !s.record.isDesktop
        if listOn, case .snapshot(let last) = ConversationList.read(sessionId: s.id, directory: store.directory),
           let turn = s.record.turnId, last.turnId == turn {
            let hits = ConversationList.triggers(previous: ConversationList.previous(sessionId: s.id, directory: store.directory), last: last)
            if !hits.isEmpty {
                a["popup"] = hits.prefix(4).map { kind, x -> [String: Any] in
                    // 两行：一行时事项被截成「…」，读不全（09-24 实拍）。
                    ["label": kind, "text": x.text, "tone": kind == L("等你", "Waiting") ? "accent" : "secondary", "lines": 2]
                }
                var ev = a["events"] as? [[String: Any]] ?? []
                ev.append(["id": "list|\(turn)|\(last.at ?? "")", "type": "list", "at": opt(last.at)])
                a["events"] = ev
            }
        }
        if listOn, let c = chain(s, store) {
            a["chain"] = c
            // 「等你 N」常驻（spec V2）：看过就缩回的标签，看过之后换成它；本来没有标签的，直接就是它。
            // N 只数新的（最近 freshTurns 轮提出或动过）：09-24 刘海上一直是「等你 26」，大半是早上提的、没人再问过，
            // 数字大到不看。旧的照样在悬停与面板的清单里，10 轮以上没动的标着几轮没动。
            var n = 0
            var card: String?
            if case .snapshot(let snap) = ConversationList.read(sessionId: s.id, directory: store.directory) {
                n = freshWaiting(snap.items, now: s.record.turnIndex)
                card = cardProgress(snap.items)
            }
            // 有计划卡在跑时，标签是卡的进度（轻计划 D5）：一眼看出第几步、在等什么；它比「等你 N」具体。
            stand(&a, card.map { ["text": $0, "tone": "white"] }
                ?? (n > 0 ? ["text": L("等你", "Waiting"), "tone": "white", "count": n] : nil))
        }
        // 桌面端：刘海显示 Claude 自带的步骤表，下一步框里的问题进「等你」（作者 2026-11-29「就这么做」，NativePlan）。
        if !listOn, let plan = store.nativePlan(for: s), let c = nativeChain(plan) {
            a["chain"] = c
            stand(&a, nativeStanding(plan))
        }
        return a
    }

    /// 常驻标签（spec V2）：看过就缩回的标签，看过之后换成它；本来没有标签的，直接就是它。
    private static func stand(_ a: inout [String: Any], _ standing: [String: Any]?) {
        guard let standing else { return }
        if a["label"] is NSNull {
            a["label"] = standing
            a["labelUntilSeen"] = false
        } else if a["labelUntilSeen"] as? Bool == true {
            a["labelSeen"] = standing
        }
    }

    /// Claude 自带的步骤表 → lintel 的 `chain`。步骤编号 P1…，下一步框的问题是 Q。不给复选框：
    /// 那是 Claude 自己的清单，许愿柳不往回写。起点不知道（只见过 advance）的不导出。
    static func nativeChain(_ p: NativePlan) -> [String: Any]? {
        guard let shown = p.shown else { return nil }
        var items: [[String: Any]] = shown.prefix(lintelListLimit - 1).enumerated().map { i, x in
            let state = switch x.status {
            case .completed: "done"
            case .inProgress: "doing"
            case .pending: "later"
            }
            return ["id": "P\(i + 1)", "text": x.text, "state": state]
        }
        if let q = p.ask {
            var item: [String: Any] = ["id": "Q", "text": q.text, "state": "you"]
            if !q.options.isEmpty { item["note"] = short(L("回：", "Reply: ") + q.options.joined(separator: " / ")) }
            items.append(item)
        }
        guard !items.isEmpty else { return nil }
        let labels: [String: String] = ["doing": L("在做", "Doing"), "you": L("等你", "Waiting on you"),
                                        "other": L("等别的", "Waiting on other"), "later": L("待做", "To do"), "done": L("做完", "Done")]
        return ["items": items, "problems": [String](), "labels": labels]
    }

    /// 桌面会话的常驻标签：有问题在等你写「等你」；有一步在做写「2/5 · 在做」；都没有不写。
    static func nativeStanding(_ p: NativePlan) -> [String: Any]? {
        if p.ask != nil { return ["text": L("等你", "Waiting"), "tone": "white"] }
        guard let s = p.shown, s.contains(where: { $0.status == .inProgress }) else { return nil }
        let done = s.filter { $0.status == .completed }.count
        return ["text": "\(done)/\(s.count) · " + L("在做", "doing"), "tone": "white"]
    }

    /// lintel 的清单最多 500 项（LintelCore Validation.Limit.list）。超了整份活动被拒收，菜单栏一直挂着「有拒收」：
    /// 2026-11-29 实见两场早关了的长对话，清单 830 项、798 项，每天零点重写、照样被拒。
    static let lintelListLimit = 500

    /// 截到上限以内，原来的先后不变。开着的项全留；放不下的先省最早做完的；开着的本身就超了，留最新的。
    static func capped(_ items: [[String: Any]]) -> (items: [[String: Any]], dropped: Int) {
        guard items.count > lintelListLimit else { return (items, 0) }
        let open = items.indices.filter { items[$0]["state"] as? String != "done" }
        let done = items.indices.filter { items[$0]["state"] as? String == "done" }
        var keep = Set(open.suffix(lintelListLimit))
        let room = lintelListLimit - keep.count
        if room > 0 { keep.formUnion(done.suffix(room)) }
        let kept = items.indices.filter { keep.contains($0) }.map { items[$0] }
        return (kept, items.count - kept.count)
    }

    /// 插件长清单最后一份快照 → lintel 的 `chain`。撤掉的项不出现；注：做完的写证据（没附就写没附），
    /// 其余写依据，没有依据的（预测）不带注。「在做」5 轮以上没动的带上几轮。没有文件不导出；读不出导出一句读不出。
    static func chain(_ s: SessionState, _ store: WillowStore) -> [String: Any]? {
        let labels: [String: String] = ["doing": L("在做", "Doing"), "you": L("等你", "Waiting on you"),
                                        "other": L("等别的", "Waiting on other"), "later": L("以后", "Later"), "done": L("做完", "Done")]
        switch ConversationList.read(sessionId: s.id, directory: store.directory) {
        case .none:
            return nil
        case .unreadable(let why):
            return ["items": [Any](), "problems": [String](), "labels": labels,
                    "error": L("清单读不出（\(why)），不能当作没有开着的事", "The list cannot be read (\(why)); that is not the same as nothing open")]
        case .snapshot(let snap):
            let now = s.record.turnIndex
            // 这一轮还在跑：最近动过的那项「在做」写上第几步、几分钟（作者 09-24 要求进度和内容实时更新）。
            let live = store.progress(for: s).flatMap { $0.interruptedAt == nil ? $0 : nil }
            let active = live == nil ? nil : activeDoing(snap.items)
            let items = snap.items.compactMap { x -> [String: Any]? in
                let state: String
                switch x.status {
                case "做完": state = "done"
                case "在做": state = "doing"
                case "等你": state = "you"
                case "等": state = "other"
                case "以后": state = "later"
                default: return nil   // 撤掉的，和认不出的状态
                }
                // 标题留在 text；状态变过、写了「现在要你做什么」的，那一句进 now，lintel 画在第二行；「等别的」等什么进 wait。
                // 09-27 grill 1 曾把那一句顶进 text、标题挪进 was：第二轮 N3 实拍，说明句多是增量写法，离开标题读不懂；
                // N2：顶掉以后「· 等 X」也跟着没了。
                let current: String? = state == "done" ? nil
                    : x.note.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty || $0 == x.text ? nil : $0 }
                let wait: String? = state == "other" ? x.wait.flatMap { $0.isEmpty ? nil : $0 } : nil
                // 预测不带注（09-24 起）：面板上每行都挂一个预测标记是噪音。有证据的写证据，没写的就是还没有证据。
                let note: String?
                // 旁注一栏装三种东西，写明是哪种：lintel 不猜（09-28 面板 grill 第三轮 R2：一段没标签的等宽字，看不出是依据）。
                if state == "done" {
                    note = x.evidence.flatMap { $0.isEmpty ? nil : L("证据 ", "evidence ") + $0 } ?? L("没附证据", "no evidence given")
                } else if x.id == active, let p = live {
                    note = progressNote(steps: p.steps.count, since: s.record.updatedAt, now: Date())
                } else if let b = x.basis, !b.isEmpty, b != "预测" {
                    note = L("依据 ", "basis ") + b
                } else {
                    note = nil
                }
                var out: [String: Any] = ["id": x.id, "text": x.text, "state": state]
                if let current { out["now"] = current }
                // lintel 的 wait 上限 64 字，超了整份活动被拒收：先截短。
                if let wait { out["wait"] = short(wait) }
                // 挡着什么（lintel blocks：字符串数组、每个 ≤64 字、最多 16 个；超了整份活动被拒收，这边先截）。
                if !x.blocks.isEmpty { out["blocks"] = x.blocks.prefix(16).map(short) }
                // lintel 的注上限 64 字，超了整份活动被拒收、会话从刘海上消失（09-24 实见）：这边先截短。
                if let note { out["note"] = short(note) }
                // 到了日子的「等别的」「以后」（ops-private spec 2026-10-06 刘海 D1）：天数和字这边算好，lintel 只看有没有。
                // 10-06 实见：一件答应了两周多没做的、一件约在当天的，都在「以后」「等别的」里，弹出框不放以后、窗口里以后折着。
                if let due = due(x.text, state: state) { out["due"] = due }
                if x.approved { out["approved"] = true }
                if state == "doing", let n = now, let t = x.touched, n - t >= 5 { out["idle"] = n - t }
                if state == "you", let n = now, let t = x.touched, n - t >= staleWaitingTurns { out["idle"] = n - t }
                // 作者在面板里能直接点的（09-28 spec「清单实时」C）：第一个是复选框。lintel 原样写回本来源的收件，ListInbox 处理。
                if state != "done" { out["actions"] = ListInbox.actions(item: x.id, state: state) }
                return out
            }
            let (kept, dropped) = capped(items)
            var problems = Array(snap.problems.prefix(16))
            if dropped > 0 {
                let said = L("清单有 \(items.count) 项，刘海只放得下 \(lintelListLimit) 项：省了 \(dropped) 项，先省最早做完的",
                             "The list has \(items.count) items and the notch holds \(lintelListLimit): \(dropped) left out, the oldest done ones first")
                problems = Array(([said] + problems).prefix(16))
            }
            return ["items": kept, "problems": problems, "labels": labels]
        }
    }

    /// 计划卡的进度（轻计划 D5，插件 _card.mjs）：标题以「K<n>·」开头的项是卡 K<n> 的步骤。取还有没做完步骤的卡里编号
    /// 最大的一张，写「K1 1/3 · 等 CI」：做完几步 / 步数（撤掉的不算），再写现在那一步——卡上编号（①②…）最小的没做完的那步——
    /// 在做、等你、等什么、还没开始（待做）。没有卡、卡都做完了：nil，标签照旧。
    static func cardProgress(_ items: [ListSnapshot.Item]) -> String? {
        let circled = Array("①②③④⑤⑥⑦⑧⑨⑩")
        func card(_ t: String) -> (id: String, n: Int, step: Int)? {
            let t = t.trimmingCharacters(in: .whitespaces)
            guard t.first == "K" || t.first == "k" else { return nil }
            let digits = t.dropFirst().prefix { $0.isNumber }
            guard let n = Int(digits), !digits.isEmpty else { return nil }
            let rest = t.dropFirst(1 + digits.count).drop { $0 == " " }
            guard let sep = rest.first, "·・.".contains(sep) else { return nil }
            let step = rest.dropFirst().drop { $0 == " " }.first.flatMap { circled.firstIndex(of: $0) }.map { $0 + 1 } ?? Int.max
            return ("K\(n)", n, step)
        }
        let steps = items.enumerated().compactMap { i, x in card(x.text).map { (card: $0, order: i, item: x) } }
            .filter { $0.item.status != "撤掉" }
        let open = steps.filter { $0.item.status != "做完" }
        guard let latest = open.map(\.card.n).max() else { return nil }
        let mine = steps.filter { $0.card.n == latest }
        guard let now = mine.filter({ $0.item.status != "做完" }).min(by: { ($0.card.step, $0.order) < ($1.card.step, $1.order) })
        else { return nil }
        let done = mine.filter { $0.item.status == "做完" }.count
        let word: String
        switch now.item.status {
        case "在做": word = L("在做", "doing")
        case "等你": word = L("等你", "waiting on you")
        case "等":
            let w = (now.item.wait ?? "").trimmingCharacters(in: .whitespaces)
            let short = w.count > 8 ? String(w.prefix(8)) + "…" : w
            word = short.isEmpty ? L("等别的", "waiting") : L("等 ", "waiting on ") + short
        default: word = L("待做", "to do")
        }
        return "K\(latest) \(done)/\(mine.count) · \(word)"
    }

    /// 这一项要不要带 `due`：只看「等别的」「以后」，标题里认得出日期、已过或 DueDate.window 天内到。
    static func due(_ text: String, state: String, today: Date = Date()) -> [String: Any]? {
        guard state == "other" || state == "later", let d = dueDays(text, today: today), d <= DueDate.window else { return nil }
        return ["days": d, "text": DueDate.text(d)]
    }

    /// 标题 → 离今天几天。导出几秒一次，同一个标题同一天只解析一次（全局〈十五〉）；换了一天整个清掉，攒多了也清。
    private static var dueMemo: [String: Int?] = [:]
    private static var dueMemoDay: DateComponents?

    static func dueDays(_ text: String, today: Date = Date()) -> Int? {
        let day = Calendar.current.dateComponents([.year, .month, .day], from: today)
        if day != dueMemoDay || dueMemo.count > 2_000 {
            dueMemo = [:]
            dueMemoDay = day
        }
        if let hit = dueMemo[text] { return hit }
        let d = DueDate.days(text, today: today)
        dueMemo[text] = d
        return d
    }

    /// 「等你」算新的：最近几轮提出或动过（插件 applyOps 在新增、改状态时写 touched）。
    static let freshTurns = 3
    /// 「等你」这么多轮没动就标出几轮没动（与插件 STALE_YOU_TURNS 一致）。
    static let staleWaitingTurns = 10

    /// 刘海上「等你 N」的 N：新的等你。不知道轮次（旧快照、状态文件缺轮次）的算新的——宁可多数，不把事藏起来。
    static func freshWaiting(_ items: [ListSnapshot.Item], now: Int?) -> Int {
        items.filter { x in
            guard x.status == "等你" else { return false }
            guard let n = now, let t = x.touched else { return true }
            return n - t < freshTurns
        }.count
    }

    /// 这一轮的进度挂在哪一项上：「在做」里最近动过的那项（touched 最大），一样大取清单里靠后的（后加的）。
    /// 进度属于这一轮，不属于某一项；挂在最近动过的那项上是猜，猜错的代价是进度挂在了隔壁一行。
    static func activeDoing(_ items: [ListSnapshot.Item]) -> String? {
        var best: ListSnapshot.Item?
        for x in items where x.status == "在做" {
            if best == nil || (x.touched ?? -1) >= (best?.touched ?? -1) { best = x }
        }
        return best?.id
    }

    /// 「本轮 12 次操作 · 3 分钟」。操作数是这一轮的工具调用数；分钟从这一轮开始算，不到一分钟写「刚开始」。
    /// 原来写「第 12 步」，读者不知道「步」是工具调用还是清单上的步骤（09-28 面板 grill 第三轮 R4）。
    static func progressNote(steps: Int, since: Date?, now: Date) -> String {
        let minutes = since.map { Int(now.timeIntervalSince($0) / 60) } ?? 0
        let time = minutes < 1 ? L("刚开始", "just started") : L("\(minutes) 分钟", "\(minutes) min")
        return L("本轮 \(steps) 次操作 · ", "\(steps) tool calls this turn · ") + time
    }

    // MARK: 排序字段

    /// 原 FocusRule.focus 的前三条（排序本身在 lintel 的 Ordering）：插件坏了 > 等你选择 > 刚撤回。
    static func rank(_ s: SessionState, _ store: WillowStore) -> String {
        if s.declaration == .unreadable { return "anomaly" }
        if store.progress(for: s)?.pendingChoice != nil { return "waiting" }
        if store.recentWithdraw[s.id] != nil { return "event" }
        return "none"
    }

    /// WillowStore 的 onDeclarationArrived / onChoiceArrived / onWithdraw，改成按状态写出的事件。id 稳定：同一件事每次导出都是同一个 id，lintel 只展开一次。
    static func events(_ s: SessionState, _ store: WillowStore) -> [[String: Any]] {
        guard let turn = s.record.turnId else { return [] }
        var out: [[String: Any]] = []
        let p = store.progress(for: s)
        let decoded = (p?.decode != nil && p?.interruptedAt == nil) || s.record.decode?.isEmpty == false
        if decoded {
            out.append(["id": "declaration|\(turn)", "type": "declaration", "at": iso(p?.declaredAt ?? s.record.updatedAt)])
        }
        if let c = p?.pendingChoice {
            out.append(["id": "choice|\(c.id)", "type": "choice", "at": iso(c.at)])
        }
        if let at = p?.interruptedAt {
            out.append(["id": "withdraw-interrupted|\(turn)", "type": "withdraw-interrupted", "at": iso(at)])
        }
        if let n = p?.withdrawnQueued.count, n > 0 {
            out.append(["id": "withdraw-queued|\(turn)|\(n)", "type": "withdraw-queued", "at": iso(store.recentWithdraw[s.id]?.at)])
        }
        return out
    }

    // MARK: 收起态

    /// WingStatus + DuoGlyph。
    static func status(_ s: SessionState, _ store: WillowStore) -> [String: Any] {
        let p = store.progress(for: s)
        let withdraw = store.recentWithdraw[s.id]
        let snap = ClaudeStatus.snapshot(store.timeline(for: s)?.progress, compactWindows: store.compactWindows)
        let center: String = switch StatusCenter.of(s, progress: p, withdrawn: withdraw != nil) {
        case .live: "live"
        case .waiting: "waiting"
        case .done: "done"
        case .flagged: "flagged"
        case .broken: "broken"
        case .withdrawn: "withdrawn"
        case .idle: "idle"
        }
        var out: [String: Any] = ["center": center == "live" && !s.isOpen ? "idle" : center]
        if let snap {
            out["ringRemaining"] = snap.remaining
            out["lastWriteAt"] = iso(snap.lastWrite)
            out["summary"] = L("上下文剩 \(Int((snap.remaining * 100).rounded()))%（已用 \(ClaudeStatus.compact(snap.contextUsed)) / \(ClaudeStatus.compact(snap.window))）",
                               "Context \(Int((snap.remaining * 100).rounded()))% left (\(ClaudeStatus.compact(snap.contextUsed)) of \(ClaudeStatus.compact(snap.window)) used)")
        } else {
            out["summary"] = L("还没有这一轮的 token 数据", "No token data for this turn yet")
        }
        if let w = withdraw { out["bounceAt"] = iso(w.at) }
        if let w = withdraw, w.kind == .interrupted, let start = s.record.updatedAt, let end = p?.interruptedAt {
            out["clock"] = ["style": "frozen", "seconds": end.timeIntervalSince(start)]
        } else if let c = p?.pendingChoice, s.isOpen {
            out["clock"] = ["style": "live", "since": iso(c.at ?? s.record.updatedAt ?? Date()), "opacity": 0.8]
        } else if turnLive(s), let start = s.record.updatedAt {
            out["clock"] = ["style": "live", "since": iso(start), "opacity": 0.7]
        } else if s.declaration != .unreadable, let end = s.record.turnEndedAt ?? s.record.updatedAt {
            out["clock"] = ["style": "ago", "since": iso(end)]
        }
        return out
    }

    /// SessionPill：符号 / 圆点 + 计时或两三个字。
    static func pill(_ pill: FocusRule.Pill, _ s: SessionState, _ store: WillowStore) -> [String: Any] {
        var out: [String: Any] = ["pulse": false]
        switch pill {
        case .broken: out["symbol"] = "exclamationmark.triangle.fill"; out["tint"] = "red"
        case .choice(let plan, let since):
            out["symbol"] = plan ? "checklist" : "questionmark.bubble.fill"; out["tint"] = "blue"
            if let since { out["clockSince"] = iso(since) }
        case .withdraw: out["symbol"] = "arrow.uturn.backward"
        case .running(let since):
            out["symbol"] = "ellipsis"; out["pulse"] = true
            if let since { out["clockSince"] = iso(since) }
        case .fresh(_, let flagged): out["dot"] = flagged ? "orange" : "white"
        case .silent: out["dot"] = "orange"
        }
        if let t = SessionPill.title(pill) { out["title"] = t }
        out["preview"] = short(store.progress(for: s)?.tag ?? s.tag ?? FocusRule.lastLoggedTag(s, store) ?? s.workspace)
        return out
    }

    static func earTag(_ t: (text: String, carried: Bool), _ s: SessionState) -> [String: Any] {
        ["text": short(t.text), "tone": s.flaggedByModel ? "orange" : (t.carried ? "inkTertiary" : "inkPrimary")]
    }

    // MARK: 展开态三块（IslandExpandedContent.request / reading / working / stats）

    static func section(_ title: String, value: String? = nil, valueTone: String? = nil, badge: String? = nil, items: [[String: Any]]) -> [String: Any] {
        var out: [String: Any] = ["kind": "section", "title": title, "items": items]
        if let value { out["value"] = value }
        if let valueTone { out["valueTone"] = valueTone }
        if let badge { out["badge"] = badge }
        return out
    }

    static func para(_ text: String, _ tone: String) -> [String: Any] { ["kind": "para", "text": text, "tone": tone] }

    static func request(_ s: SessionState, _ tl: TurnTimeline?) -> [String: Any] {
        let system = s.record.isSystemMessage
        let start = tl?.startedAt ?? (s.declaration == .inProgress ? s.record.updatedAt : nil)
        let value = [start.map(IslandExpandedContent.clock), system ? nil : PromptSource.spoken(s.prompt).map { L("\($0.count) 字", "\($0.count) chars") }]
            .compactMap { $0 }.joined(separator: " · ")
        return section(system ? L("这一轮", "This turn") : L("你的要求", "Your request"), value: value.isEmpty ? nil : value, items: [
            para(system ? L("系统消息（\(PromptSource.describe(s.prompt))），不是你说的", "System message (\(PromptSource.describe(s.prompt))) — not from you")
                        : (PromptSource.spoken(s.prompt).map(IslandExpandedContent.oneLine) ?? "—"),
                 system ? "inkSecondary" : "inkPrimary"),
        ])
    }

    static func offsetNote(_ d: Date?, _ tl: TurnTimeline?) -> String? {
        guard let d, let start = tl?.startedAt else { return nil }
        return "+" + Clock.text(d.timeIntervalSince(start))
    }

    static func reading(_ s: SessionState, _ tl: TurnTimeline?, _ p: TurnProgress?) -> [String: Any] {
        let title = L("Claude 的理解", "Claude’s reading")
        switch s.declaration {
        case .declared(let d):
            var parts: [String] = []
            if let at = offsetNote(tl?.progress.declaredAt, tl) { parts.append(at + L(" 写出", " written")) }
            parts.append(s.flaggedByModel ? L("⚠ Claude 自标不一致", "⚠ Claude flagged a mismatch") : L("已结束", "Ended"))
            return section(title, value: parts.joined(separator: " · "), valueTone: s.flaggedByModel ? "orange" : "inkTertiary",
                           items: [para(d, s.flaggedByModel ? "orange" : "inkPrimary")])
        case .undeclared:
            return section(title, value: L("已结束 · 没有写", "Ended · none written"), valueTone: "orange",
                           items: [para(L("问了，Claude 没写理解", "Asked, but Claude wrote no reading"), "orange")])
        case .unverifiable:
            return section(title, value: L("中途追加 · 无法核对", "Sent mid-turn · can’t verify"), items: [
                para(L("这条是 Claude 干活时追加的。之后写的理解不会存进聊天记录，这一轮核对不了——不代表没写。",
                       "You sent this while Claude was working. A reading written after it isn’t saved to the transcript, so this turn can’t be checked — that doesn’t mean none was written."),
                     "inkTertiary"),
            ])
        case .unreadable:
            return section(title, value: L("插件读不到输入", "Plugin can’t read the input"), valueTone: "red", items: [
                para(L("读不到本轮输入 —— 插件坏了，不是 Claude 没说话", "Can’t read this turn’s input — the plugin is broken, Claude isn’t silent"), "red"),
            ])
        case .awaiting:
            return section(title, value: L("等待开始", "Waiting to start"), items: [para(L("等这一轮开始", "Waiting for this turn to start"), "inkTertiary")])
        case .notAsked:
            return section(title, value: L("这一轮没问", "Not asked this turn"),
                           items: [para(L("这一轮没问（太短或是系统消息）", "Not asked (too short, or a system message)"), "inkTertiary")])
        case .interrupted:
            var items: [[String: Any]] = [["kind": "iconLine", "symbol": "arrow.uturn.backward", "text": L("你撤回了这一轮", "You withdrew this turn")]]
            if let d = p?.decode { items.append(para(L("撤回前的理解：", "Reading before you withdrew: ") + d, "inkTertiary")) }
            return section(title, value: offsetNote(p?.interruptedAt, tl).map { L("撤回于 ", "Withdrawn at ") + $0 }, items: items)
        case .inProgress where s.record.reminded == false:
            return section(title, value: L("这一轮没问", "Not asked this turn"),
                           items: [para(L("这一轮没问（太短或是系统消息）", "Not asked (too short, or a system message)"), "inkTertiary")])
        case .inProgress:
            if let d = p?.decode {
                return section(title, value: offsetNote(p?.declaredAt, tl).map { $0 + L(" 写出", " written") }, badge: L("实时", "Live"),
                               items: [para(d, d.hasPrefix("⚠") ? "orange" : "inkPrimary")])
            }
            var pending: [String: Any] = ["kind": "pending", "symbol": "ellipsis", "text": IslandExpandedContent.phase(p)]
            if let start = s.record.updatedAt { pending["clockSince"] = iso(start) }
            return section(title, value: L("还没写出", "Not written yet"), items: [pending])
        }
    }

    static func working(_ tl: TurnTimeline, asked: Bool, stepLimit: Int = 2) -> [String: Any] {
        let p = tl.progress
        let live = tl.endedAt == nil && p.interruptedAt == nil
        var value = [L("\(p.steps.count) 步", "\(p.steps.count) steps")]
        if let first = p.firstWriteAt { value.append(L("首次落盘 +", "first write +") + Clock.text(first.timeIntervalSince(tl.startedAt))) }
        var items: [[String: Any]] = []
        if live, let c = p.pendingChoice { items.append(choice(c)) }
        items.append(timeline(tl, asked: asked, sentLabel: true))
        if !(live && p.pendingChoice != nil), !p.steps.isEmpty { items.append(steps(tl, limit: stepLimit)) }
        return section(live ? L("Claude 在做", "Claude is working") : L("Claude 做了", "What Claude did"), value: value.joined(separator: " · "), items: items)
    }

    /// ChoiceCard 的文字。
    static func choice(_ c: TurnProgress.Choice) -> [String: Any] {
        var out: [String: Any] = [
            "kind": "choice",
            "choiceKind": c.kind == .plan ? "plan" : "question",
            "title": c.kind == .plan ? L("Claude 在等你批准计划", "Claude is waiting for plan approval") : L("Claude 在等你选择", "Claude is waiting for your choice"),
            "options": c.options,
            "action": c.kind == .plan ? L("回到 Claude Code 里批准", "Approve in Claude Code") : L("回到 Claude Code 里选择", "Answer in Claude Code"),
        ]
        if c.count > 1 { out["countNote"] = L("共 \(c.count) 题", "\(c.count) questions") }
        if let at = c.at { out["at"] = iso(at) }
        if let q = c.question { out["question"] = q }
        return out
    }

    /// TurnBar.segments 改用时刻表达：lintel 按「现在」现算比例。
    static func timeline(_ tl: TurnTimeline, asked: Bool, sentLabel: Bool) -> [String: Any] {
        let d = tl.progress.declaredAt
        let c = tl.endedAt == nil ? tl.progress.pendingChoice?.at : nil
        func seg(_ k: TurnBar.Segment.Kind, _ from: Date?, _ to: Date?, mergeIfEmpty: Bool = false) -> [String: Any] {
            let swatch: String = switch k {
            case .before: "purple"
            case .after: "mint"
            case .waiting: "deepBlue"
            case .turn: "gray"
            }
            var out: [String: Any] = ["name": TurnBar.name(k), "swatch": swatch, "from": iso(from), "to": iso(to)]
            if mergeIfEmpty { out["mergeIfEmpty"] = true }
            return out
        }
        var segs: [[String: Any]] = []
        if !asked {
            segs.append(seg(.turn, nil, c))
        } else if let d {
            // 分不分成前后两段由 lintel 按比例现算（TurnBar.segments 的 `d < end` 是在截到 0…1 的比例上比的，不是按时刻先后）。
            segs.append(seg(.before, nil, d))
            segs.append(seg(.after, d, c, mergeIfEmpty: true))
        } else {
            segs.append(seg(.before, nil, c))
        }
        if let c { segs.append(seg(.waiting, c, nil)) }
        return [
            "kind": "timeline",
            "startedAt": iso(tl.startedAt),
            "endedAt": iso(tl.endedAt),
            "segments": segs,
            "markAt": iso(d),
            "ticks": tl.progress.steps.suffix(120).compactMap(\.at).map { iso($0) },
            "endLabel": tl.progress.interruptedAt != nil ? L("撤回", "Withdrawn") : (tl.endedAt == nil ? L("现在", "Now") : L("结束", "Ended")),
            "sentPrefix": sentLabel ? L("回车 ", "Sent ") : NSNull(),
        ]
    }

    static func steps(_ tl: TurnTimeline, limit: Int) -> [String: Any] {
        let all = tl.progress.steps
        let recent = Array(all.suffix(limit))
        return [
            "kind": "steps",
            "offset": all.count - recent.count,
            "items": recent.map { ["symbol": ToolSymbol.name($0.tool), "text": $0.text, "at": iso($0.at)] },
            "startedAt": iso(tl.startedAt),
            "live": tl.endedAt == nil && tl.progress.interruptedAt == nil,
            "limit": limit,
        ]
    }

    static func ringTone(_ remaining: Double) -> String {
        switch ClaudeStatus.level(remaining: remaining) {
        case .critical: "red"
        case .low: "orange"
        case .normal: "inkPrimary"
        }
    }

    static func islandStats(_ s: SessionState, _ tl: TurnTimeline?, _ store: WillowStore) -> [[String: Any]] {
        let status = ClaudeStatus.snapshot(tl?.progress, compactWindows: store.compactWindows)
        let log = TurnLog.read(sessionId: s.id, directory: store.directory)
        let asked = log.filter { $0.reminded == true && $0.interrupted != true }
        let wrote = asked.filter(\.declared).count
        return [
            ["label": status.map { L("上下文 · \(ClaudeStatus.compact($0.window)) 窗口", "Context · \(ClaudeStatus.compact($0.window))") } ?? L("上下文", "Context"),
             "value": status.map { "\(ClaudeStatus.compact($0.contextUsed)) · \(IslandExpandedContent.percent($0.usedFraction))" } ?? "—",
             "tone": status.map { ringTone($0.remaining) } ?? "inkTertiary"],
            ["label": L("缓存命中", "Cache hits"), "value": status.map { IslandExpandedContent.percent($0.cacheHit) } ?? "—"],
            ["label": L("本轮输出", "Output this turn"), "value": status.map { ClaudeStatus.compact($0.outputTokens) } ?? "—"],
            ["label": L("写了理解", "Readings written"), "value": asked.isEmpty ? "—" : L("\(wrote)/\(asked.count) 轮", "\(wrote)/\(asked.count) turns")],
        ]
    }

    static func title(_ s: SessionState, _ store: WillowStore) -> String {
        short(store.progress(for: s)?.tag ?? s.tag ?? FocusRule.lastLoggedTag(s, store) ?? L("还没有标签", "No tag yet"))
    }

    // MARK: 点击面板（DetailView）

    static func dot(_ s: SessionState, _ store: WillowStore, _ seen: SeenStore) -> String {
        if s.isStale { return "white25" }
        if s.declaration == .unreadable { return "red" }
        if store.progress(for: s)?.pendingChoice != nil { return "blue" }
        if s.declaration == .inProgress { return "white70" }
        if s.flaggedByModel || s.declaration == .undeclared { return "orange" }
        return seen.isUnread(s) ? "white" : "white35"
    }

    static func line(_ label: String, _ text: String, _ tone: String) -> [String: Any] { ["label": label, "text": text, "tone": tone] }

    /// midTurn：这一条是在 Claude 干活时追加进来的（09-27 grill 7：原先这个标记落在被接走的上一条上）。
    static func askedLine(system: Bool, prompt: String?, midTurn: Bool = false) -> [String: Any] {
        system ? line(L("要求", "Asked"), L("系统消息（\(PromptSource.describe(prompt))），不是你说的", "System message (\(PromptSource.describe(prompt))) — not from you"), "inkTertiary")
               : line(midTurn ? L("中途追加", "Sent mid-turn") : L("要求", "Asked"), PromptSource.spoken(prompt) ?? "—", "inkPrimary")
    }

    /// DetailView.decodeLine：「被打断」「问了没答」「没问」「不知道」是不同的话。
    static func readLine(_ t: TurnLogEntry) -> [String: Any] {
        let label = L("理解", "Read")
        if t.declared { return line(label, t.decode ?? "", t.flaggedByModel ? "orange" : "inkPrimary") }
        if t.interrupted == true { return line(label, L("被打断，没来得及写", "Interrupted before one was written"), "inkTertiary") }
        // 两种情形分开说（09-27 grill 7）：这一条本身是中途追加的 → 之后写的理解存不进记录，核对不了；
        // 这一条是被你中途追加的下一条接走的 → 它没有自己的理解，回复是和下一条一起写的。
        if t.unverifiable, t.midTurn == true { return line(label, L("中途追加，无法核对", "Sent mid-turn — can’t verify"), "inkTertiary") }
        if t.unverifiable { return line(label, L("途中你又发了一条，这一轮和它合在一起回答", "You sent another message mid-turn; both were answered together"), "inkTertiary") }
        if t.reminded == true { return line(label, L("问了，Claude 没写理解", "Asked, but Claude wrote no reading"), "orange") }
        if t.reminded == false { return line(label, L("这一轮没问（太短或是系统消息）", "Not asked (too short, or a system message)"), "inkTertiary") }
        return line(label, L("不知道这一轮问没问", "Unknown whether this turn was asked"), "inkTertiary")
    }

    static func chartSwatch(_ o: SessionChart.Outcome?) -> String {
        switch o {
        case .declared: "white85"
        case .flagged: "orange"
        case .silent: "coral"
        case .notAsked: "white28"
        case .interrupted: "white50"
        case .unverifiable: "slate"
        case nil: "white18"
        }
    }

    /// 悬停一根柱的小卡（lintel 分镜 52）：时刻 · 标签 · 时长，下一行是理解那一句。
    static func barNote(_ e: TurnLogEntry) -> String? {
        guard let at = e.at else { return nil }
        var head = [IslandExpandedContent.clock(at), e.tag].compactMap { $0 }.joined(separator: " ")
        if let d = e.duration, d >= 1 { head += " · " + DetailView.duration(d) }
        // 理解那一句只要开头：小卡不是用来读全文的（09-21 实拍：整段 200 字占了七行）。
        var why = e.decode?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if why.count > 72 { why = String(why.prefix(72)) + "…" }
        return why.isEmpty ? head : head + "\n" + why
    }

    static func detail(_ s: SessionState, _ store: WillowStore, tl: TurnTimeline?, unseen: SeenStore, seen: SeenStore) -> [String: Any] {
        let entries = TurnLog.read(sessionId: s.id, directory: store.directory)
        let p = store.progress(for: s)
        let status = ClaudeStatus.snapshot(tl?.progress, compactWindows: store.compactWindows)
        var out: [String: Any] = ["listTitle": title(s, store), "dot": dot(s, store, unseen)]
        let ds = dot(s, store, seen)
        if ds != out["dot"] as? String { out["dotSeen"] = ds }

        let times = entries.compactMap(\.at)
        if let first = times.min(), let last = times.max() {
            out["historyNote"] = "\(IslandExpandedContent.clock(first))–\(IslandExpandedContent.clock(last)) · " + L("\(entries.count) 轮", "\(entries.count) turns")
        }
        out["history"] = entries.reversed().map { t -> [String: Any] in
            var turn: [String: Any] = [
                "id": t.id, "at": iso(t.at), "tag": opt(t.tag.map(short)),
                "badge": t.interrupted == true ? L("被打断", "Interrupted") : NSNull(),
                "duration": t.duration.flatMap { $0 >= 1 ? DetailView.duration($0) : nil } ?? NSNull(),
                "lines": [askedLine(system: t.isSystemMessage, prompt: t.prompt, midTurn: t.midTurn == true), readLine(t)],
                "expandable": (PromptSource.spoken(t.prompt)?.count ?? 0) > 36 || (t.decode?.count ?? 0) > 36,
            ]
            // 系统消息开始的一轮（后台任务通知等）：宿主画成一行细条，不和真实的轮次一样占整张卡（09-28 面板 grill 第三轮 R3）。
            if t.isSystemMessage { turn["quiet"] = true }
            return turn
        }
        if turnLive(s), let turn = s.record.turnId, !entries.contains(where: { $0.turnId == turn }) {
            var live: [String: Any] = [
                "at": iso(s.record.updatedAt), "tag": opt((p?.tag ?? s.tag).map(short)), "badge": L("进行中", "Live"), "clockSince": iso(s.record.updatedAt),
                "lines": [
                    askedLine(system: s.record.isSystemMessage, prompt: s.prompt, midTurn: s.record.midTurn == true),
                    p?.decode.map { line(L("理解", "Read"), $0, $0.hasPrefix("⚠") ? "orange" : "inkPrimary") }
                        ?? line(L("理解", "Read"), IslandExpandedContent.phase(p), "inkTertiary"),
                ],
            ]
            if let tl {
                if let c = p?.pendingChoice { var x = choice(c); x.removeValue(forKey: "kind"); live["choice"] = x }
                var t = timeline(tl, asked: s.record.reminded != false, sentLabel: false); t.removeValue(forKey: "kind"); live["timeline"] = t
                if !tl.progress.steps.isEmpty { var x = steps(tl, limit: 3); x.removeValue(forKey: "kind"); live["steps"] = x }
            }
            out["live"] = live
        }

        // SessionChart
        let ds2 = entries.compactMap(\.duration).sorted()
        let running = turnLive(s) ? tl?.startedAt : nil
        let headline = ds2.isEmpty
            ? (running == nil ? L("还没有记录", "No records yet") : L("这一轮还在进行", "This turn is still running"))
            : L("\(entries.count) 轮 · 中位 \(DetailView.duration(ds2[ds2.count / 2]))", "\(entries.count) turns · median \(DetailView.duration(ds2[ds2.count / 2]))")
        let counts = Dictionary(grouping: entries.compactMap(SessionChart.outcome)) { $0 }.mapValues(\.count)
        // lintel 分镜 52（借写作循环的每日柱）：柱下写时刻、悬停一根柱出小卡；「对数纵轴」从副标题挪进标题悬停。
        out["chart"] = [
            "title": L("各轮时长", "Turn durations"),
            "headline": headline,
            "hint": L("纵轴是对数的（1 秒 … 1 小时）· 柱上的数是那一轮的时长，柱多了只标最长与最近一根 · 悬停一根柱看那一轮",
                      "Log axis (1 s … 1 h) · labels are turn durations; with many bars only the longest and the latest · hover a bar for that turn"),
            "bars": entries.map { e -> [String: Any] in
                ["seconds": opt(e.duration), "swatch": chartSwatch(SessionChart.outcome(e)),
                 "label": opt(e.at.map(IslandExpandedContent.clock)), "note": opt(barNote(e))]
            },
            "runningSince": iso(running),
            "legend": SessionChart.Outcome.allCases.map { ["name": SessionChart.name($0), "swatch": chartSwatch($0), "count": counts[$0] ?? 0] },
        ] as [String: Any]

        // DetailView.statusStrip
        let asked = entries.filter { $0.reminded == true && $0.interrupted != true }
        let wrote = asked.filter(\.declared).count
        let longest = entries.compactMap(\.duration).max()
        var context: [String: Any] = [
            "label": status.map { L("上下文 · \(ClaudeStatus.compact($0.contextUsed))/\(ClaudeStatus.compact($0.window))", "Context · \(ClaudeStatus.compact($0.contextUsed))/\(ClaudeStatus.compact($0.window))") } ?? L("上下文", "Context"),
            "value": status.map { IslandExpandedContent.percent($0.usedFraction) } ?? "—",
            "tone": status.map { ringTone($0.remaining) } ?? "inkTertiary",
        ]
        if let status { context["gauge"] = status.usedFraction }
        // lintel 分镜 53：一轮一点的走势线，末点就是上面那个占比；至少两点才画。
        let series = store.contextSeries(for: s)
        if series.count >= 2 { context["series"] = Array(series.suffix(400)) }
        var cache: [String: Any] = ["label": L("缓存命中", "Cache hits"), "value": status.map { IslandExpandedContent.percent($0.cacheHit) } ?? "—"]
        if let status { cache["dots"] = ClaudeStatus.dots(cacheHit: status.cacheHit) }
        out["stats"] = [
            context, cache,
            ["label": status.map { L("输出 · \($0.requests) 次请求", "Output · \($0.requests) req") } ?? L("本轮输出", "Output this turn"),
             "value": status.map { ClaudeStatus.compact($0.outputTokens) } ?? "—"],
            ["label": L("写了理解", "Readings written"), "value": asked.isEmpty ? "—" : L("\(wrote)/\(asked.count) 轮", "\(wrote)/\(asked.count) turns")],
            ["label": L("最长一轮", "Longest turn"), "value": longest.map(DetailView.duration) ?? "—"],
        ]
        return out
    }

    // MARK: 写盘

    /// lintel 正文字段的上限（Validation.Limit.line）。超了整份活动被拒收，这场会话就从刘海上消失（09-27 实见：
    /// 一场会话贴了三四万字的原话，body 与 popup 的 text 各超一次，rejects.jsonl 里连着几条）。
    static let lintelLineLimit = 20_000

    /// 写盘前的收尾：任何超过上限的字符串截短，末尾写明原来多长，看得出是截过的。短上限（64）的字段各自在造的地方截。
    static func fitted(_ v: Any) -> Any {
        switch v {
        case let s as String:
            // 字数（按字形数）不会多于 UTF-8 字节数，字节数没超就不必逐字去数（K11 功耗，2026-10-14：
            // 每次导出都把每个字符串逐字数一遍。83 个会话的快照上，收尾加编码从约 50 ms 降到约 38 ms）。
            guard s.utf8.count > lintelLineLimit, s.count > lintelLineLimit else { return s }
            let tail = L("…（原文 \(s.count) 字，截到这里）", "… (\(s.count) characters, cut here)")
            return String(s.prefix(lintelLineLimit - tail.count)) + tail
        case let d as [String: Any]:
            return d.mapValues(fitted)
        case let a as [Any]:
            return a.map(fitted)
        default:
            return v
        }
    }

    static func encode(_ obj: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])
    }

    /// 写一份活动：先写临时文件再改名，lintel 读不到半个文件。内容没变就不写（mtime 不变），心跳另算。
    @discardableResult
    static func write(_ activity: [String: Any], to dir: URL, force: Bool = false) throws -> Bool {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let id = activity["id"] as! String
        let url = dir.appendingPathComponent("\(id).json", isDirectory: false)
        let data = try encode(fitted(activity))
        if !force, let old = try? Data(contentsOf: url), old == data { return false }
        let tmp = dir.appendingPathComponent(".\(id).json.\(getpid()).tmp", isDirectory: false)
        try data.write(to: tmp)
        if FileManager.default.fileExists(atPath: url.path) {
            _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
        } else {
            try FileManager.default.moveItem(at: tmp, to: url)
        }
        return true
    }
}
