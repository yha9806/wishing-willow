import Testing
import Foundation
@testable import WishingWillow

/// NativePlan 的回放规则拿真实会话对：Fixtures/native-plan-replay.jsonl 是 2026-11-29 从本机 4 场桌面会话里抽的
/// 352 次 update_plan 调用、下一步框和你说话的先后，步骤文字、问题、按钮、原话一律去掉，只留状态、编号和工具自己的回话。
/// 4 场是按情况挑的：被拒、几项同时在做、都没在做、全做完、下一步框之后接着改、问题被回答。
/// 工具每次都回一句现状（「step 3 of 6 is in progress」），这里逐条拿回放结果去对。
@MainActor
@Suite("NativePlan：回放对得上工具自己的回话")
struct NativePlanReplayTests {
    private struct Event: Decodable {
        var s: Int
        var plan: [String: AnyJSON]?
        var result: String?
        var wrap: Wrap?
        var user: Int?
        struct Wrap: Decodable { var ask: Bool; var actions: Int }
    }

    /// 样本里的值只有布尔、整数、字符串和它们的数组。
    private enum AnyJSON: Decodable {
        case bool(Bool), int(Int), string(String), array([AnyJSON])
        init(from d: Decoder) throws {
            let c = try d.singleValueContainer()
            if let v = try? c.decode(Bool.self) { self = .bool(v) }
            else if let v = try? c.decode(Int.self) { self = .int(v) }
            else if let v = try? c.decode(String.self) { self = .string(v) }
            else { self = .array(try c.decode([AnyJSON].self)) }
        }
        var any: Any {
            switch self {
            case .bool(let v): v
            case .int(let v): v
            case .string(let v): v
            case .array(let v): v.map(\.any)
            }
        }
    }

    private static let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("Fixtures/native-plan-replay.jsonl")

    /// 样本事件 → 聊天记录行，与真实记录同形。
    private final class Rows {
        var n = 0
        var lastCall: String?
        /// 样本里的回话都是清单调用的回话：并行发出的下一步框不能把它接走。
        var lastPlanCall: String?
        func row(_ type: String, _ content: Any) -> [String: Any] {
            n += 1
            return ["type": type, "uuid": "u\(n)", "timestamp": "2026-11-29T00:00:00.000Z", "message": ["role": type, "content": content]]
        }
        func call(_ name: String, _ input: [String: Any]) -> [String: Any] {
            let id = "toolu_\(n + 1)"
            lastCall = id
            if name == "update_plan" { lastPlanCall = id }
            return row("assistant", [["type": "tool_use", "id": id, "name": "mcp__ccd_turn__\(name)", "input": input]])
        }
        func result(_ text: String) -> [String: Any] {
            row("user", [["type": "tool_result", "tool_use_id": lastCall ?? "", "content": [["type": "text", "text": text]]]])
        }
        func planResult(_ text: String) -> [String: Any] {
            row("user", [["type": "tool_result", "tool_use_id": lastPlanCall ?? "", "content": [["type": "text", "text": text]]]])
        }
    }

    /// 工具回话 → 对回放结果的判断；nil 表示通过。
    private func mismatch(_ text: String, _ steps: [NativePlan.Step]?) -> String? {
        guard let s = steps else { return "回放说不知道，工具说「\(text)」" }
        let doing = s.indices.filter { s[$0].status == .inProgress }.map { $0 + 1 }
        let done = s.filter { $0.status == .completed }.count
        let nums = { (t: String) in t.split(whereSeparator: { !$0.isNumber }).compactMap { Int($0) } }
        let got = "doing \(doing) done \(done)/\(s.count)"
        if text.hasPrefix("Plan shown") { return nums(text).first == s.count ? nil : "\(text) ≠ \(got)" }
        if text.hasPrefix("Plan updated: every step is done") { return done == s.count ? nil : "\(text) ≠ \(got)" }
        if text.hasPrefix("Plan updated: no step is in progress") {
            let k = nums(text)
            return doing.isEmpty && k == [done, s.count] ? nil : "\(text) ≠ \(got)"
        }
        if text.hasPrefix("Plan updated: step ") || text.hasPrefix("Plan updated: steps ") {
            let head = text.components(separatedBy: " are in progress").first!.components(separatedBy: " is in progress").first!
            var k = nums(head)
            let total = k.removeLast()
            return doing == k && total == s.count ? nil : "\(text) ≠ \(got)"
        }
        if text == "Plan updated." { return nil }
        return "认不出的回话：\(text)"
    }

    @Test("352 次调用逐条对上；问题在你回话后撤掉")
    func replay() throws {
        let lines = try String(contentsOf: Self.fixture, encoding: .utf8).split(separator: "\n")
        let events = try lines.map { try JSONDecoder().decode(Event.self, from: Data($0.utf8)) }
        #expect(events.count > 700, "样本读到了")
        var plans: [Int: NativePlan] = [:]
        var rows: [Int: Rows] = [:]
        var checked = 0, rejected = 0, asks = 0, answered = 0
        var problems: [String] = []
        for (i, e) in events.enumerated() {
            var p = plans[e.s] ?? NativePlan()
            let r = rows[e.s] ?? Rows()
            rows[e.s] = r
            if let plan = e.plan {
                var input = plan.mapValues(\.any)
                if let statuses = input["items"] as? [Any] {      // 样本只留了状态；文字换成编号
                    input["items"] = statuses.enumerated().map { ["content": "s\($0.offset + 1)", "status": $0.element] }
                }
                p.ingest(r.call("update_plan", input))
            } else if let text = e.result {
                let before = p.steps
                p.ingest(r.planResult(text))
                if text == "rejected" {
                    rejected += 1
                    if p.steps != before { problems.append("第 \(i + 1) 行：被拒的调用改了清单") }
                } else {
                    checked += 1
                    if let m = mismatch(text, p.steps) { problems.append("第 \(i + 1) 行（会话 \(e.s)）：\(m)") }
                }
            } else if let w = e.wrap {
                p.ingest(r.call("wrap_up", ["recap": "r", "ask": w.ask ? "q" : "",
                                            "actions": (0..<w.actions).map { ["label": "a\($0 + 1)"] }]))
                p.ingest(r.result("Shown in the next-step box."))
                if w.ask { asks += 1; if p.ask == nil { problems.append("第 \(i + 1) 行：框里有问题，没记下") } }
            } else if e.user != nil {
                if p.ask != nil { answered += 1 }
                p.ingest(r.row("user", "回话"))
                if p.ask != nil { problems.append("第 \(i + 1) 行：你回了话，问题还挂着") }
            }
            plans[e.s] = p
        }
        #expect(problems.isEmpty, "\(problems.prefix(5))")
        #expect(checked + rejected == 352, "调用数：对过 \(checked)、拒收 \(rejected)")
        #expect(rejected > 0 && asks > 0 && answered > 0, "样本该覆盖拒收、问题、回答：\(rejected) \(asks) \(answered)")
    }

    @Test("清单和下一步框并行发出、下一步框的回话先落盘：照样算收尾")
    func parallelOrder() {
        let r = Rows()
        var p = NativePlan()
        p.ingest(r.call("update_plan", ["items": [["content": "a", "status": "in_progress"], ["content": "b", "status": "pending"]],
                                        "scope": "first_task"]))
        p.ingest(r.result("Plan shown (2 steps)."))
        p.ingest(r.call("update_plan", ["advance": true]))
        p.ingest(r.call("wrap_up", ["recap": "r", "ask": "提交吗？", "actions": [["label": "提交"]]]))
        p.ingest(r.result("Shown in the next-step box."))
        p.ingest(r.planResult("Plan updated: step 2 of 2 is in progress."))
        #expect(p.closed)
        #expect(p.shown?.map(\.status) == [.completed, .completed])
        #expect(p.ask?.text == "提交吗？")
    }

    @Test("下一步框以后：在做的显示成做完，回放状态不动；再改清单就不算收尾")
    func closedOnlyInDisplay() {
        let r = Rows()
        var p = NativePlan()
        p.ingest(r.call("update_plan", ["items": [["content": "a", "status": "completed"], ["content": "b", "status": "in_progress"],
                                                  ["content": "c", "status": "pending"]], "scope": "first_task"]))
        p.ingest(r.result("Plan shown (3 steps)."))
        p.ingest(r.call("wrap_up", ["recap": "r"]))
        p.ingest(r.result("Nothing is pending, so the app draws no box."))
        #expect(p.shown?.map(\.status) == [.completed, .completed, .pending])
        #expect(p.steps?.map(\.status) == [.completed, .inProgress, .pending])
        #expect(p.ask == nil)
        p.ingest(r.call("update_plan", ["advance": true]))
        p.ingest(r.result("Plan updated: step 3 of 3 is in progress."))
        #expect(p.shown?.map(\.status) == [.completed, .completed, .inProgress])
    }

    @Test("跟读器：没追到末尾不给清单，免得刚启动时挂出早先的旧清单")
    func noStalePlanWhileCatchingUp() throws {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent("willow-plan-\(UUID().uuidString).jsonl").path
        defer { try? FileManager.default.removeItem(atPath: path) }
        let r = Rows()
        func line(_ o: [String: Any]) -> String { String(data: try! JSONSerialization.data(withJSONObject: o), encoding: .utf8)! + "\n" }
        var text = line(r.call("update_plan", ["items": [["content": "旧", "status": "in_progress"]], "scope": "first_task"]))
            + line(r.result("Plan shown (1 steps)."))
        for _ in 0..<20 { text += line(r.row("user", "填充的一句话，让文件比一次能读的多")) }
        text += line(r.call("update_plan", ["items": [["content": "新", "status": "in_progress"]], "scope": "continuation"]))
            + line(r.result("Plan shown (1 steps)."))
        try text.write(toFile: path, atomically: false, encoding: .utf8)
        let f = PlanFollower(chunkCap: 256)
        var seen: [String] = []
        for _ in 0..<200 {
            if let p = f.plan(path: path) { seen.append(p.steps?.first?.text ?? "nil"); break }
        }
        #expect(seen == ["新"], "追到末尾之前不该给出清单：\(seen)")
    }

    @Test("跟读器：半行等读到换行；只读新增；文件变短从头读；压缩副本不重放")
    func follower() throws {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent("willow-plan-\(UUID().uuidString).jsonl").path
        defer { try? FileManager.default.removeItem(atPath: path) }
        let r = Rows()
        func line(_ o: [String: Any]) -> String { String(data: try! JSONSerialization.data(withJSONObject: o), encoding: .utf8)! + "\n" }
        let items = line(r.call("update_plan", ["items": [["content": "a", "status": "in_progress"], ["content": "b", "status": "pending"]],
                                                "scope": "first_task"])) + line(r.result("Plan shown (2 steps)."))
        let adv = line(r.call("update_plan", ["advance": true])) + line(r.result("Plan updated: step 2 of 2 is in progress."))
        let f = PlanFollower()
        let cut = items.index(items.endIndex, offsetBy: -10)
        try String(items[..<cut]).write(toFile: path, atomically: false, encoding: .utf8)
        #expect(f.plan(path: path)?.steps == nil, "回话那行还没写完，不算")
        try (items + adv).write(toFile: path, atomically: false, encoding: .utf8)
        #expect(f.plan(path: path)?.steps?.map(\.status) == [.completed, .inProgress])
        // 压缩：旧行原样（同一个 uuid）重写到末尾，不能把清单拨回第一份
        try (items + adv + items).write(toFile: path, atomically: false, encoding: .utf8)
        #expect(f.plan(path: path)?.steps?.map(\.status) == [.completed, .inProgress])
        // 文件被重写得更短：从头读
        try items.write(toFile: path, atomically: false, encoding: .utf8)
        #expect(f.plan(path: path)?.steps?.map(\.status) == [.inProgress, .pending])
    }
}
