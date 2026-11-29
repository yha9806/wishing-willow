import Testing
import Foundation
@testable import WishingWillow

/// lintel 的清单最多 500 项（LintelCore Validation.Limit.list）。超了整份活动被拒收，菜单栏一直挂着「有拒收」：
/// 2026-11-29 实见两场长对话的卡，清单 830 项、798 项，会话早关了，每天零点照样重写、照样被拒。
/// 导出时截到上限以内：开着的项全留，省掉最早做完的，problems 里写明省了几项。
/// 只用 JSON 写状态和清单，不调新加的名字，改之前的代码上照样编译、能验红。
@MainActor
@Suite("导出：清单不超过 lintel 的 500 项")
struct ChainCapTests {
    init() { Lang.current = .zh }

    private let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

    /// 一个终端会话，清单快照里先是 done 项做完，再是 open 项开着（等你、在做、以后轮着来）。
    private func chain(done: Int, open: Int) throws -> [String: Any] {
        let d = FileManager.default.temporaryDirectory.appendingPathComponent("willow-cap-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: d) }
        let obj: [String: Any] = ["schema": 20, "sessionId": "s", "pid": Int(ProcessInfo.processInfo.processIdentifier),
                                  "cwd": "/x/w", "turnId": "t9", "turnIndex": 9, "entrypoint": "cli",
                                  "updatedAt": iso.format(Date()), "prompt": "一句够长的请求", "promptField": "prompt",
                                  "origin": "user", "reminded": true, "decode": NSNull(), "tag": NSNull(), "turnEndedAt": NSNull()]
        try JSONSerialization.data(withJSONObject: obj).write(to: d.appendingPathComponent("s.json"))
        var items: [[String: Any]] = []
        for i in 0..<(done + open) {
            let status = i < done ? "做完" : ["等你", "在做", "以后"][i % 3]
            items.append(["id": "L\(i + 1)", "text": "合成事项 \(i + 1)", "status": status, "wait": NSNull(),
                          "basis": "预测", "sourceTurn": "t8", "since": 8, "touched": 9])
        }
        let snap: [String: Any] = ["turnIndex": 9, "turnId": "t9", "at": iso.format(Date()), "items": items, "changes": [], "problems": []]
        let line = String(data: try JSONSerialization.data(withJSONObject: snap), encoding: .utf8)! + "\n"
        try line.write(to: d.appendingPathComponent("s.list.jsonl"), atomically: true, encoding: .utf8)
        let s = WillowStore(directory: d)
        s.reload()
        let a = try #require(ActivityExport.activities(s)["s"])
        return try #require(a["chain"] as? [String: Any])
    }

    private func ids(_ c: [String: Any]) -> [String] { (c["items"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String } }

    @Test("830 项：截到 500 以内，开着的 30 项全留，省掉最早做完的，并写明")
    func capped() throws {
        let c = try chain(done: 800, open: 30)
        let kept = ids(c)
        #expect(kept.count <= 500, "导出了 \(kept.count) 项，lintel 会整份拒收")
        for i in 801...830 { #expect(kept.contains("L\(i)"), "开着的 L\(i) 被截掉了") }
        #expect(kept.contains("L800"), "最新做完的该留下")
        #expect(!kept.contains("L1"), "最早做完的该省掉")
        let problems = c["problems"] as? [String] ?? []
        #expect(problems.contains { $0.contains("省") && $0.contains("\(830 - kept.count)") }, "该写明省了几项：\(problems)")
    }

    @Test("对照：10 项原样导出，一项不省、不写省略")
    func small() throws {
        let c = try chain(done: 7, open: 3)
        #expect(ids(c).count == 10)
        #expect(!(c["problems"] as? [String] ?? []).contains { $0.contains("省") })
    }
}
