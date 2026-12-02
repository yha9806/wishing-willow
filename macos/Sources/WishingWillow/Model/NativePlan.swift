import Foundation

/// Claude 桌面端自带的步骤表与下一步框，从聊天记录里回放出来（作者 2026-11-29「就这么做」）。
///
/// 桌面端的 Claude 用 `mcp__ccd_turn__update_plan` 记这一轮的步骤，用 `mcp__ccd_turn__wrap_up` 写下一步框，
/// 两者都以 tool_use 落进聊天记录；许愿柳在桌面端不再写自己的清单（插件 _willow.mjs isDesktop，作者 2026-11-28），
/// 刘海改读这一份。只读：不往模型里加规则，也不往回写。
///
/// 回放规则（与工具自己的回话对过）：
/// - `items`：整份换掉。少了 `scope` 工具拒收（回话不以 Plan shown / Plan updated 开头），拒收的不算。
/// - `advance`：在做的第一项做完，它后面第一项待做的开始；没有在做的，就开始第一项待做的。
/// - `done` / `start`：按 1 起的编号勾掉、开始。开始不会把别的在做项改回去（工具会回「steps 1, 4 … are in progress」）。
/// 2026-11-29 在本机 218 场桌面会话、10,526 次调用上逐条对过工具的回话：10,515 次一致；另 11 次的清单起点
/// 不在这份记录里（续接来的会话只有 advance），回放给「不知道」，不显示。样本在 Tests/…/Fixtures/native-plan-replay.jsonl。
///
/// 下一步框不改步骤的真实状态：照「顺手勾掉在做的」回放，与之后的回话反而多错 2 处。但桌面端的说明写它会把清单勾掉，
/// 所以显示时把在做的画成做完（`shown`），回放状态不动。框里有问题时记下来，你回了话就撤掉。
struct NativePlan: Sendable {
    enum Status: String, Sendable { case pending, inProgress = "in_progress", completed }

    struct Step: Sendable, Equatable {
        var text: String
        var status: Status
    }

    struct Ask: Sendable, Equatable {
        var text: String
        var options: [String]
    }

    /// nil：还没见过一份被接受的完整清单（起点不知道）。
    private(set) var steps: [Step]?
    /// 最近一次步骤变动之后写过下一步框。按调用的先后判，不按回话的先后：两者常在同一条消息里并行发出，
    /// 回话谁先落盘不一定（2026-11-29 样本里 3 处清单的回话落在下一步框之后）。
    var closed: Bool { wrapSeq > planSeq }
    /// 下一步框里在等你回的问题。
    private(set) var ask: Ask?

    private enum Op: Sendable {
        case items([Step]), advance, mark(done: [Int], start: Int?), wrap(Ask?), invalid
    }

    /// 发出了、还没收到回话的调用（tool_use id → 第几次调用、调用）。回话里才看得出工具收没收。
    private var waiting: [String: (seq: Int, op: Op)] = [:]
    private var calls = 0
    private var planSeq = 0
    private var wrapSeq = 0
    /// 压缩会把旧消息原样（同一个 uuid）重写进记录末尾，同一行只算一次。
    private var seenRows: Set<String> = []

    var pendingIds: [String] { Array(waiting.keys) }

    /// 显示用：收尾以后，在做的那项算做完。
    var shown: [Step]? {
        guard closed, let s = steps else { return steps }
        return s.map { $0.status == .inProgress ? Step(text: $0.text, status: .completed) : $0 }
    }

    mutating func ingest(_ row: [String: Any]) {
        guard (row["isSidechain"] as? Bool) != true else { return }
        if let u = row["uuid"] as? String, !seenRows.insert(Self.own(u)).inserted { return }
        let blocks = (row["message"] as? [String: Any])?["content"] as? [[String: Any]]
        switch row["type"] as? String {
        case "assistant":
            for b in blocks ?? [] where (b["type"] as? String) == "tool_use" {
                guard let id = (b["id"] as? String).map(Self.own) else { continue }
                let input = b["input"] as? [String: Any] ?? [:]
                switch b["name"] as? String {
                case "mcp__ccd_turn__update_plan": calls += 1; waiting[id] = (calls, Self.op(input))
                case "mcp__ccd_turn__wrap_up": calls += 1; waiting[id] = (calls, .wrap(Self.ask(input)))
                default: break
                }
            }
        case "user":
            let results = (blocks ?? []).filter { ($0["type"] as? String) == "tool_result" }
            if results.isEmpty {
                if ask != nil, let t = TranscriptTail.userText(row), !t.isEmpty { ask = nil }   // 你回了话
                return
            }
            for b in results {
                guard let id = b["tool_use_id"] as? String, let w = waiting.removeValue(forKey: id) else { continue }
                apply(w.op, seq: w.seq, accepted: Self.accepted(b["content"]))
            }
        default:
            break
        }
    }

    private mutating func apply(_ op: Op, seq: Int, accepted: Bool) {
        if case .wrap(let a) = op {
            guard seq > wrapSeq else { return }
            wrapSeq = seq
            ask = a                                   // 框里没问题（只有回顾）：先前的问题也算过去了
            return
        }
        guard accepted else { return }
        switch op {
        case .items(let s):
            steps = s
        case .advance:
            guard var s = steps else { return }
            if let i = s.firstIndex(where: { $0.status == .inProgress }) {
                s[i].status = .completed
                if let j = s[(i + 1)...].firstIndex(where: { $0.status == .pending }) { s[j].status = .inProgress }
            } else if let j = s.firstIndex(where: { $0.status == .pending }) {
                s[j].status = .inProgress
            }
            steps = s
        case .mark(let done, let start):
            guard var s = steps else { return }
            for n in done where s.indices.contains(n - 1) { s[n - 1].status = .completed }
            if let n = start, s.indices.contains(n - 1) { s[n - 1].status = .inProgress }
            steps = s
        case .wrap, .invalid:
            return
        }
        planSeq = max(planSeq, seq)
    }

    private static func op(_ input: [String: Any]) -> Op {
        if let items = input["items"] as? [[String: Any]] {
            return .items(items.map { x in
                Step(text: own((x["content"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)),
                     status: Status(rawValue: x["status"] as? String ?? "") ?? .pending)
            })
        }
        if (input["advance"] as? Bool) == true { return .advance }
        if input["done"] != nil || input["start"] != nil {
            return .mark(done: (input["done"] as? [Int]) ?? [], start: input["start"] as? Int)
        }
        return .invalid
    }

    private static func ask(_ input: [String: Any]) -> Ask? {
        guard let q = (input["ask"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty else { return nil }
        let options = (input["actions"] as? [[String: Any]] ?? []).compactMap { a -> String? in
            let t = ((a["label"] as? String) ?? (a["action"] as? String))?.trimmingCharacters(in: .whitespaces)
            return t?.isEmpty == false ? t.map(own) : nil
        }
        return Ask(text: own(q), options: options)
    }

    /// 存下来的字符串复制成 Swift 自己的一份：从解析结果桥接来的是 CFString 的包装，复制以后池子排空时那些对象才放得掉。
    private static func own(_ s: String) -> String { String(decoding: Array(s.utf8), as: UTF8.self) }

    /// 工具收下了：回话以 Plan shown / Plan updated 开头。拒收的回话是一句用法说明或参数错误。
    private static func accepted(_ content: Any?) -> Bool {
        let text = (content as? String)
            ?? (content as? [[String: Any]])?.compactMap { $0["text"] as? String }.joined(separator: " ")
            ?? ""
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.hasPrefix("Plan shown") || t.hasPrefix("Plan updated")
    }
}

/// 一场会话的聊天记录从头读一次，之后只读新增的部分（全局〈十五〉）。只解析可能相关的行：
/// 带 `mcp__ccd_turn__` 的调用、还没收到回话的调用的回话、有问题在等你时你说的话。
/// 2026-11-29 本机最大的一份记录 14.6 MB；每次最多读 4 MB，读不完的下次接着读。
@MainActor
final class PlanFollower {
    private struct Cursor {
        var readTo = 0
        var remainder = Data()
        var plan = NativePlan()
    }

    private var cursors: [String: Cursor] = [:]
    private let chunkCap: Int

    init(chunkCap: Int = 4 << 20) { self.chunkCap = chunkCap }
    private static let turnTool = Data("mcp__ccd_turn__".utf8)
    private static let userRow = Data("\"type\":\"user\"".utf8)
    private static let toolResult = Data("\"tool_result\"".utf8)

    func plan(path: String) -> NativePlan? {
        guard let stamp = FileStamp.of(path) else { cursors[path] = nil; return nil }
        let size = Int(stamp.size)
        var c = cursors[path] ?? Cursor()
        if size < c.readTo { c = Cursor() }                       // 变短了 = 被重写过，从头再来
        if size > c.readTo, let h = FileHandle(forReadingAtPath: path) {
            defer { try? h.close() }
            let cap = chunkCap
            autoreleasepool { Self.advance(&c, h, size: size, cap: cap) }
        }
        cursors[path] = c
        // 还没追到末尾就不给：刚启动时从头追一份十几 MB 的记录要读好几次，中途的清单是这场会话早先的旧清单
        // （2026-11-29 实见：重启后头几秒刘海上挂着两小时前的步骤）。
        return c.readTo >= size ? c.plan : nil
    }

    /// 读一段、解析相关的行。包在 autoreleasepool 里调：读出的 NSData 和 JSON 解析出的对象是自动释放的，
    /// 这个 app 只靠定时器跑、很少有事件，池子排空得很少（2026-11-29 实测：不包时刚启动三分钟常驻 250 MB、
    /// 堆里 364 个 NSData 共 185 MB，改前 78 MB）。
    private static func advance(_ c: inout Cursor, _ h: FileHandle, size: Int, cap: Int) {
        try? h.seek(toOffset: UInt64(c.readTo))
        let data = (try? h.read(upToCount: min(size - c.readTo, cap))) ?? Data()
        c.readTo += data.count
        let buf = c.remainder + data
        var start = buf.startIndex
        while let nl = buf[start...].firstIndex(of: 0x0A) {
            let line = buf[start..<nl]
            // 每行复制成一小块再解析：解析结果不连着整块读缓冲。
            if wanted(line, c.plan),
               let obj = try? JSONSerialization.jsonObject(with: buf.subdata(in: start..<nl)) as? [String: Any] {
                c.plan.ingest(obj)
            }
            start = buf.index(after: nl)
        }
        // 剩下的半行显式复制出来，不留着整块读缓冲的切片。
        c.remainder = buf.subdata(in: start..<buf.endIndex)
    }

    private static func wanted(_ line: Data.SubSequence, _ p: NativePlan) -> Bool {
        if line.range(of: turnTool) != nil { return true }
        for id in p.pendingIds where line.range(of: Data(id.utf8)) != nil { return true }
        return p.ask != nil && line.range(of: userRow) != nil && line.range(of: toolResult) == nil
    }

    func forget(keeping paths: Set<String>) {
        cursors = cursors.filter { paths.contains($0.key) }
    }
}
