import Testing
import Foundation
@testable import WishingWillow

/// 桌面端的对话刘海上不显示清单（作者 2026-11-28：许愿柳在桌面端只留开头四行，清单和下一步交给桌面端）。
/// 插件在状态里记 `entrypoint`（CLAUDE_CODE_ENTRYPOINT）；桌面端是 claude-desktop。新钩子在桌面端不写清单，
/// 但改动以前记下的清单还在文件里：照读就是一份不再更新的旧清单一直挂在刘海上。
/// 同一份清单，终端会话照旧导出，作对照。只用 JSON 写状态，不调新加的属性，改之前的代码上照样编译、能验红。
@MainActor
@Suite("导出：桌面端的对话不带清单")
struct DesktopListTests {
    init() { Lang.current = .zh }

    private let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

    /// 一个开着的会话，这一轮（t9）的清单快照比上一份多出一项「等你」：会弹卡、会有「等你」标签、会导出 chain。
    private func activity(entrypoint: String?) throws -> [String: Any] {
        let d = FileManager.default.temporaryDirectory.appendingPathComponent("willow-desktop-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: d) }
        var obj: [String: Any] = ["schema": 20, "sessionId": "s", "pid": Int(ProcessInfo.processInfo.processIdentifier),
                                  "cwd": "/x/w", "turnId": "t9", "turnIndex": 9,
                                  "updatedAt": iso.format(Date()), "prompt": "一句够长的请求", "promptField": "prompt",
                                  "origin": "user", "reminded": true, "decode": NSNull(), "tag": NSNull(), "turnEndedAt": NSNull()]
        if let entrypoint { obj["entrypoint"] = entrypoint }
        try JSONSerialization.data(withJSONObject: obj).write(to: d.appendingPathComponent("s.json"))
        func item(_ id: String, _ text: String, _ status: String) -> [String: Any] {
            ["id": id, "text": text, "status": status, "wait": NSNull(), "basis": "预测", "sourceTurn": "t8", "since": 8, "touched": 9]
        }
        let before: [String: Any] = ["turnIndex": 8, "turnId": "t8", "items": [item("L1", "合成事项甲", "在做")], "changes": [], "problems": []]
        let after: [String: Any] = ["turnIndex": 9, "turnId": "t9", "at": iso.format(Date()),
                                    "items": [item("L1", "合成事项甲", "在做"), item("L2", "合成事项乙要不要做", "等你")],
                                    "changes": ["新增 L2"], "problems": []]
        let text = try [before, after].map { String(data: try JSONSerialization.data(withJSONObject: $0), encoding: .utf8)! }.joined(separator: "\n") + "\n"
        try text.write(to: d.appendingPathComponent("s.list.jsonl"), atomically: true, encoding: .utf8)
        let s = WillowStore(directory: d)
        s.reload()
        return try #require(ActivityExport.activities(s)["s"])
    }

    private func listEvents(_ a: [String: Any]) -> Int {
        (a["events"] as? [[String: Any]] ?? []).filter { $0["type"] as? String == "list" }.count
    }

    @Test("对照：终端会话（cli、旧状态没有这个键）照旧导出清单、弹卡")
    func terminal() throws {
        for e in ["cli", nil] as [String?] {
            let a = try activity(entrypoint: e)
            #expect(a["chain"] != nil, "\(e ?? "无键")：该有 chain")
            #expect(listEvents(a) == 1, "\(e ?? "无键")：新出现的等你该弹一次")
        }
    }

    /// 「等你 N」常驻标签和计划卡进度都在 chain 那一支里算，chain 不导出它们也就没有。
    @Test("桌面端：不导出 chain，不因清单弹卡")
    func desktop() throws {
        let a = try activity(entrypoint: "claude-desktop")
        #expect(a["chain"] == nil)
        #expect(listEvents(a) == 0)
        let popup = (a["popup"] as? [[String: Any]] ?? []).compactMap { $0["text"] as? String }
        #expect(!popup.contains("合成事项乙要不要做"))
    }
}
