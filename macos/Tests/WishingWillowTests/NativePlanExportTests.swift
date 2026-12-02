import Testing
import Foundation
@testable import WishingWillow

/// 桌面端对话的刘海卡显示 Claude 自带的步骤表（作者 2026-11-29「就这么做」）。
///
/// 桌面端的 Claude 用 `mcp__ccd_turn__update_plan` 记这一轮的步骤、用 `mcp__ccd_turn__wrap_up` 写下一步框；
/// 两者都以 tool_use 落进聊天记录。许愿柳只读记录，不往模型里加规则，也不往回写（复选框不给）。
/// 回放规则在 2026-11-29 本机 218 场桌面会话、10,526 次调用上与工具自己的回话逐条对过，10,515 次一致，
/// 另 11 次是清单起点不在这份记录里（续接来的），那种不显示。
/// 只用 JSON 写状态和聊天记录，不调新加的名字，改之前的代码上照样编译、能验红。
@MainActor
@Suite("导出：桌面端的对话显示 Claude 自带的步骤表")
struct NativePlanExportTests {
    init() { Lang.current = .zh }

    private let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

    private final class Rows {
        var lines: [String] = []
        var n = 0
        let t0 = Date().addingTimeInterval(-600)
        private let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

        private func add(_ type: String, _ content: Any) {
            n += 1
            let row: [String: Any] = ["type": type, "uuid": "u\(n)", "timestamp": iso.format(t0.addingTimeInterval(Double(n))),
                                      "sessionId": "s", "message": ["role": type, "content": content]]
            lines.append(String(data: try! JSONSerialization.data(withJSONObject: row), encoding: .utf8)!)
        }
        func call(_ name: String, _ input: [String: Any], result: String?) {
            let id = "toolu_\(n + 1)"
            add("assistant", [["type": "tool_use", "id": id, "name": "mcp__ccd_turn__\(name)", "input": input]])
            if let result { add("user", [["type": "tool_result", "tool_use_id": id, "content": [["type": "text", "text": result]]]]) }
        }
        func say(_ text: String) { add("user", text) }
        func other() {
            let id = "toolu_\(n + 1)"
            add("assistant", [["type": "tool_use", "id": id, "name": "Bash", "input": ["command": "ls", "description": "列文件"]]])
            add("user", [["type": "tool_result", "tool_use_id": id, "content": "a\nb"]])
        }
    }

    private func steps(_ s: [(String, String)]) -> [[String: Any]] { s.map { ["content": $0.0, "status": $0.1] } }

    /// 一个会话：状态文件 + 聊天记录，导出它的活动。
    private func activity(entrypoint: String = "claude-desktop", ended: Bool = false, _ build: (Rows) -> Void) throws -> [String: Any] {
        let d = FileManager.default.temporaryDirectory.appendingPathComponent("willow-native-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: d) }
        let rows = Rows()
        rows.say("一句够长的请求")
        build(rows)
        let transcript = d.appendingPathComponent("s.jsonl")
        try (rows.lines.joined(separator: "\n") + "\n").write(to: transcript, atomically: true, encoding: .utf8)
        var obj: [String: Any] = ["schema": 20, "sessionId": "s", "pid": Int(ProcessInfo.processInfo.processIdentifier),
                                  "cwd": "/x/w", "turnId": "t9", "turnIndex": 9, "entrypoint": entrypoint,
                                  "transcriptPath": transcript.path, "transcriptOffset": 0,
                                  "updatedAt": iso.format(Date()), "prompt": "一句够长的请求", "promptField": "prompt",
                                  "origin": "user", "reminded": true, "decode": NSNull(), "tag": NSNull(),
                                  "turnEndedAt": iso.format(Date())]
        if ended { obj["endedAt"] = iso.format(Date()) }
        try JSONSerialization.data(withJSONObject: obj).write(to: d.appendingPathComponent("s.json"))
        let s = WillowStore(directory: d)
        s.reload()
        return try #require(ActivityExport.activities(s)["s"])
    }

    private func items(_ a: [String: Any]) -> [[String: Any]] { (a["chain"] as? [String: Any])?["items"] as? [[String: Any]] ?? [] }
    private func states(_ a: [String: Any]) -> [String] { items(a).compactMap { $0["state"] as? String } }

    @Test("清单进刘海：做完、在做、待做三种，文字原样，没有复选框")
    func plan() throws {
        let a = try activity { r in
            r.call("update_plan", ["items": steps([("查记录", "in_progress"), ("改导出", "pending"), ("截图", "pending")]), "scope": "continuation"],
                   result: "Plan shown (3 steps).")
            r.other()
            r.call("update_plan", ["advance": true], result: "Plan updated: step 2 of 3 is in progress.")
        }
        #expect(items(a).compactMap { $0["text"] as? String } == ["查记录", "改导出", "截图"])
        #expect(states(a) == ["done", "doing", "later"])
        #expect(items(a).allSatisfy { $0["actions"] == nil }, "Claude 的清单是它自己的，刘海上不给复选框")
        let labels = (a["chain"] as? [String: Any])?["labels"] as? [String: String]
        #expect(labels?["later"] == "待做", "还没开始的步骤叫待做，不叫以后")
    }

    @Test("几项同时在做、先做后面的：照工具自己的说法")
    func outOfOrder() throws {
        let a = try activity { r in
            r.call("update_plan", ["items": steps([("一", "in_progress"), ("二", "pending"), ("三", "pending"), ("四", "pending")]), "scope": "first_task"],
                   result: "Plan shown (4 steps).")
            r.call("update_plan", ["done": [2], "start": 4], result: "Plan updated: steps 1, 4 of 4 are in progress; keep one.")
        }
        #expect(states(a) == ["doing", "done", "later", "doing"])
    }

    @Test("下一步框：在做那项显示成做完，问题进「等你」，按钮写在注里")
    func wrapUp() throws {
        let a = try activity { r in
            r.call("update_plan", ["items": steps([("查", "completed"), ("改", "in_progress")]), "scope": "continuation"],
                   result: "Plan shown (2 steps).")
            r.call("wrap_up", ["recap": "改好了。", "ask": "要不要提交？", "actions": [["label": "提交"], ["label": "先不"]]],
                   result: "Shown in the next-step box.")
        }
        #expect(states(a) == ["done", "done", "you"])
        let q = try #require(items(a).last)
        #expect(q["text"] as? String == "要不要提交？")
        #expect((q["note"] as? String)?.contains("提交") == true && (q["note"] as? String)?.contains("先不") == true)
        let standing = [a["label"], a["labelSeen"]].compactMap { ($0 as? [String: Any])?["text"] as? String }
        #expect(standing.contains("等你"), "有问题在等你：右翼常驻「等你」，\(standing)")
    }

    @Test("你回了话，「等你」就撤掉")
    func answered() throws {
        let a = try activity { r in
            r.call("update_plan", ["items": steps([("改", "in_progress")]), "scope": "continuation"], result: "Plan shown (1 steps).")
            r.call("wrap_up", ["recap": "好了。", "ask": "提交吗？", "actions": [["label": "提交"]]], result: "Shown in the next-step box.")
            r.say("提交")
        }
        #expect(!states(a).contains("you"))
    }

    @Test("被拒的调用不算：少了 scope 的整份清单，工具拒收")
    func rejected() throws {
        let a = try activity { r in
            r.call("update_plan", ["items": steps([("一", "in_progress")])], result: "items also needs \"scope\": \"first_task\", \"continuation\" or \"new_task\".")
        }
        #expect(a["chain"] == nil)
    }

    @Test("起点不在这份记录里（只有 advance）：不显示，不瞎猜")
    func unknownStart() throws {
        let a = try activity { r in r.call("update_plan", ["advance": true], result: "Plan updated: step 3 of 4 is in progress.") }
        #expect(a["chain"] == nil)
    }

    @Test("对照：终端会话和关掉的桌面会话不读这份记录")
    func notRead() throws {
        let build: (Rows) -> Void = { r in
            r.call("update_plan", ["items": steps([("一", "in_progress")]), "scope": "first_task"], result: "Plan shown (1 steps).")
        }
        #expect(try activity(entrypoint: "cli", build)["chain"] == nil, "终端会话的清单是许愿柳自己的那份")
        #expect(try activity(ended: true, build)["chain"] == nil, "关掉的会话不读记录（〈十五〉）")
        #expect(try activity(build)["chain"] != nil)
    }
}
