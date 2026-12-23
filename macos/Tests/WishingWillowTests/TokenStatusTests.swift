import Testing
import Foundation
@testable import WishingWillow

/// Claude Code 状态图标（仿 iPhone Duo 的合一状态图标：外圈弧 / 中心扇形 / 底部四个点）。
///
/// 数据来自聊天记录 assistant 行的 message.usage。本机实测：同一条消息流式写成 2–5 行，
/// 每行的 usage 完全相同——不按 message.id 去重，输出 token 会被算成 2–5 倍。
/// 上下文占用的公式取自 Claude Code 自己的实现：input + cache_creation + cache_read。
@MainActor
@Suite("token 状态")
struct TokenStatusTests {
    init() { Lang.current = .zh }

    private func row(_ id: String, input: Int, write: Int, read: Int, output: Int, model: String = "claude-opus-5") -> [String: Any] {
        ["type": "assistant", "timestamp": "2026-09-12T10:00:00.000Z",
         "message": ["id": id, "model": model,
                     "usage": ["input_tokens": input, "cache_creation_input_tokens": write,
                               "cache_read_input_tokens": read, "output_tokens": output],
                     "content": [["type": "text", "text": "x"]]]]
    }

    @Test("同一条消息重复写的行只算一次；上下文取最后一次请求；缓存命中 = 读 / 上下文；子代理里的不算")
    func usageDedupe() {
        var p = TurnProgress()
        let a = row("msg_a", input: 2, write: 1000, read: 99000, output: 300)
        p.ingest(a); p.ingest(a); p.ingest(a)
        p.ingest(row("msg_b", input: 5, write: 2495, read: 547500, output: 1200))
        var side = row("msg_side", input: 1, write: 1, read: 1, output: 99999)
        side["isSidechain"] = true
        p.ingest(side)

        #expect(p.requestCount == 2)
        #expect(p.outputTokens == 1500)
        #expect(p.lastUsage?.context == 550_000)
        #expect(abs((p.lastUsage?.cacheHit ?? 0) - 547_500.0 / 550_000.0) < 1e-9)
        #expect(p.model == "claude-opus-5")
    }

    @Test("离压缩还有多远：窗口按聊天记录里的模型定；设置里给这个模型写了数值就用它，没写按 40 万", arguments: [
        // 现在的模型：窗口 1M，自动压缩默认在 40 万
        ("claude-opus-5-6", nil, 170_000, 400_000),
        ("claude-opus-5-6", nil, 330_000, 400_000),
        ("claude-haiku-5-5", nil, 10_000, 400_000),
        ("claude-opus-4-7", nil, 10_000, 400_000),
        (nil, nil, 10_000, 400_000),
        // 老模型：窗口只有 20 万；带 [1m] 开的看不出来，用过 20 万才知道
        ("claude-haiku-4-5-20251001", nil, 10_000, 200_000),
        ("claude-opus-4-6", nil, 150_000, 200_000),
        ("claude-opus-4-6", nil, 250_000, 400_000),
        ("claude-opus-4-20250514", nil, 10_000, 200_000),
        ("claude-3-5-haiku-20241022", nil, 10_000, 200_000),
        // 设置里写了数值：用它，但大不过模型的窗口
        ("claude-opus-5-6", 600_000, 170_000, 600_000),
        ("claude-opus-5-6", 150_000, 100_000, 150_000),
        ("claude-haiku-4-5", 600_000, 10_000, 200_000),
        // 已经过了那条线还没压缩：这场会话不在那里压缩，按模型的窗口算，不报「剩 0%」
        ("claude-opus-5-6", nil, 475_000, 1_000_000),
    ] as [(String?, Int?, Int, Int)])
    func contextWindow(model: String?, compactWindow: Int?, observed: Int, expected: Int) {
        #expect(ContextWindow.size(model: model, compactWindow: compactWindow, observed: observed) == expected)
    }

    @Test("每个模型的自动压缩窗口从设置里读：只认数值，auto 和没写都当没设；设置改了就重读")
    func compactWindows() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("willow-\(UUID().uuidString)")
        let dir = home.appendingPathComponent(".claude")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        #expect(ContextWindow.compactWindows(home: home) == [:])

        let file = dir.appendingPathComponent("settings.json")
        try #"{"model":"opus","modelSettings":{"claude-opus-5-6":{"autoCompactWindow":600000},"claude-fable-5-2":{"autoCompactWindow":"auto"},"claude-sonnet-5-5":{"effortLevel":"high"}}}"#
            .write(to: file, atomically: true, encoding: .utf8)
        #expect(ContextWindow.compactWindows(home: home) == ["claude-opus-5-6": 600_000])

        try #"{"modelSettings":{"claude-opus-5-6":{"autoCompactWindow":"auto"}}}"#.write(to: file, atomically: true, encoding: .utf8)
        #expect(ContextWindow.compactWindows(home: home) == [:])
    }

    @Test("状态图标按这一轮实际用的模型算剩余")
    func snapshotUsesTurnModel() {
        var p = TurnProgress()
        p.ingest(row("msg_a", input: 0, write: 0, read: 170_000, output: 1, model: "claude-opus-5-6"))
        #expect(ClaudeStatus.snapshot(p, compactWindows: [:])?.window == 400_000)
        #expect(ClaudeStatus.snapshot(p, compactWindows: ["claude-opus-5-6": 850_000])?.usedFraction == 0.2)
        #expect(ClaudeStatus.snapshot(p, compactWindows: ["claude-opus-5-5": 850_000])?.window == 400_000)
    }

    @Test("图标刻度：缓存命中 → 四个点亮几个；距最近一次写入 → 扇形亮几格；剩余上下文 → 外圈颜色")
    func glyphScales() {
        #expect(ClaudeStatus.dots(cacheHit: 0.98) == 4)
        #expect(ClaudeStatus.dots(cacheHit: 0.75) == 3)
        #expect(ClaudeStatus.dots(cacheHit: 0.5) == 2)
        #expect(ClaudeStatus.dots(cacheHit: 0.1) == 1)
        #expect(ClaudeStatus.dots(cacheHit: 0) == 0)

        #expect(ClaudeStatus.liveness(secondsSinceLastWrite: 3) == 1)
        #expect(ClaudeStatus.liveness(secondsSinceLastWrite: 40) == 2.0 / 3.0)
        #expect(ClaudeStatus.liveness(secondsSinceLastWrite: 200) == 1.0 / 3.0)
        #expect(ClaudeStatus.liveness(secondsSinceLastWrite: 900) == 0)

        #expect(ClaudeStatus.level(remaining: 0.45) == .normal)
        #expect(ClaudeStatus.level(remaining: 0.15) == .low)
        #expect(ClaudeStatus.level(remaining: 0.05) == .critical)
    }
}
