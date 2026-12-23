import Foundation

/// 一次请求的 token 用量，取自聊天记录 assistant 行的 `message.usage`。
///
/// 本机实测：同一条消息流式写成 2–5 行，每行的 usage 完全相同。累计时必须按 message.id 去重，
/// 否则输出 token 会被算成 2–5 倍。
struct TokenUsage: Sendable, Equatable {
    var input = 0
    var cacheWrite = 0
    var cacheRead = 0
    var output = 0

    /// 上下文占用。公式与 Claude Code 自己的实现一致：它的状态栏数据里
    /// `total_input_tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`。
    var context: Int { input + cacheWrite + cacheRead }

    /// 这一次请求里有多少上下文是从缓存读的。
    var cacheHit: Double { context > 0 ? Double(cacheRead) / Double(context) : 0 }

    init(input: Int = 0, cacheWrite: Int = 0, cacheRead: Int = 0, output: Int = 0) {
        self.input = input
        self.cacheWrite = cacheWrite
        self.cacheRead = cacheRead
        self.output = output
    }

    init?(json: [String: Any]?) {
        guard let j = json else { return nil }
        func n(_ k: String) -> Int { (j[k] as? NSNumber)?.intValue ?? 0 }
        self.init(input: n("input_tokens"), cacheWrite: n("cache_creation_input_tokens"),
                  cacheRead: n("cache_read_input_tokens"), output: n("output_tokens"))
    }
}

/// 上下文「满」按多少算：离 Claude Code 自动压缩还有多远，不是模型装得下多少。
///
/// 2026-12-23 核官方文档（model-config）和本机记录：现在的模型窗口都是 1M，自动压缩默认按 40 万，
/// 本机 12 月的自动压缩中位数在 36.8 万。可以在设置里按模型改（modelSettings.<模型>.autoCompactWindow，数值或 "auto"）。
/// 模型取自聊天记录每一轮的 message.model：设置里的 model 只是新会话的默认，而且多半没写。
enum ContextWindow {
    /// 窗口只有 20 万的老模型。只列老的：新模型都是 1M，新出一个不用来改这里。
    /// 它们也能带 [1m] 开，但聊天记录里的模型名不带这个后缀，用过 20 万才知道。
    nonisolated(unsafe) private static let small = /^claude-(3|haiku-4|(opus|sonnet)-4(-[0-6])?(-\d{8})?$)/

    static func size(model: String?, compactWindow: Int?, observed: Int) -> Int {
        let isSmall = model?.firstMatch(of: small) != nil && observed <= 200_000
        let native = isSmall ? 200_000 : 1_000_000
        let limit = min(compactWindow ?? 400_000, native)
        // 过了那条线还没压缩：这场会话不在那里压缩（比如接着跑一场早就超过的），按模型的窗口算，不报「剩 0%」。
        return observed > limit ? native : limit
    }

    /// 设置里给各个模型写的自动压缩窗口。只收数值；没写和 "auto" 一样，都按默认。
    static func compactWindows(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> [String: Int] {
        cache.value(at: home.appendingPathComponent(".claude/settings.json")) { url in
            guard let data = try? Data(contentsOf: url),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let models = obj["modelSettings"] as? [String: Any] else { return [:] }
            return models.compactMapValues { (($0 as? [String: Any])?["autoCompactWindow"] as? NSNumber)?.intValue }
        }
    }
    private static let cache = FileCache<[String: Int]>()
}

/// 状态图标的刻度，仿 iPhone Duo 的合一状态图标：一个小圆里三种不同的形状，各走各的视觉通道——
/// 外圈连续弧 = 上下文还剩多少（像电量）；中心扇形 = 最近一次写入距今多久（像 Wi-Fi）；底部四个点 = 缓存命中（像信号格）。
enum ClaudeStatus {
    enum Level: Sendable, Equatable { case normal, low, critical }

    static func dots(cacheHit: Double) -> Int {
        if cacheHit >= 0.9 { return 4 }
        if cacheHit >= 0.7 { return 3 }
        if cacheHit >= 0.4 { return 2 }
        return cacheHit > 0 ? 1 : 0
    }

    static func liveness(secondsSinceLastWrite s: TimeInterval) -> Double {
        if s <= 10 { return 1 }
        if s <= 60 { return 2.0 / 3.0 }
        if s <= 300 { return 1.0 / 3.0 }
        return 0
    }

    /// 与 iPhone 电量的做法一致：低于 20% 变色，低于 10% 变红。上下文快满时 Claude Code 会自动压缩。
    static func level(remaining: Double) -> Level {
        if remaining <= 0.1 { return .critical }
        if remaining <= 0.2 { return .low }
        return .normal
    }

    struct Snapshot: Sendable, Equatable {
        var contextUsed: Int
        var window: Int
        var cacheHit: Double
        var outputTokens: Int
        var requests: Int
        var lastWrite: Date?

        var usedFraction: Double { window > 0 ? min(1, Double(contextUsed) / Double(window)) : 0 }
        var remaining: Double { 1 - usedFraction }
    }

    static func snapshot(_ p: TurnProgress?, compactWindows: [String: Int]) -> Snapshot? {
        guard let p, let last = p.lastUsage else { return nil }
        return Snapshot(contextUsed: last.context,
                        window: ContextWindow.size(model: p.model, compactWindow: p.model.flatMap { compactWindows[$0] }, observed: last.context),
                        cacheHit: last.cacheHit, outputTokens: p.outputTokens, requests: p.requestCount,
                        lastWrite: p.lastEventAt)
    }

    /// 552K、1M、11.8K、940。
    static func compact(_ n: Int) -> String {
        if n >= 1_000_000 {
            let m = Double(n) / 1_000_000
            return m == m.rounded() ? "\(Int(m))M" : String(format: "%.1fM", m)
        }
        if n >= 10_000 { return "\(n / 1000)K" }
        if n >= 1000 { return String(format: "%.1fK", Double(n) / 1000) }
        return "\(n)"
    }
}
