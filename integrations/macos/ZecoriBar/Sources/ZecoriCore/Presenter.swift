import Foundation

/// Display rules shared with the Omarchy widget (integrations/omarchy/befeast.zecori/Panel.qml).
/// Each function mirrors the QML helper of the same name; keep them in step.
public struct Presenter {
    public var payload: WidgetPayload?
    public var errorText: String
    public var fetchedAt: Date?
    public var now: Date
    public var timeZone: TimeZone

    public init(payload: WidgetPayload?, errorText: String = "", fetchedAt: Date? = nil, now: Date = Date(), timeZone: TimeZone = .current) {
        self.payload = payload
        self.errorText = errorText
        self.fetchedAt = fetchedAt
        self.now = now
        self.timeZone = timeZone
    }

    public var accounts: [Account] { payload?.accounts ?? [] }
    public var models: [WidgetModel] { payload?.models ?? [] }

    /// The server's headline (tightest account-wide window), or the hero's limiting window from an older server.
    public static func headlineOf(_ account: Account?) -> LimitWindow? {
        guard let account else { return nil }
        if account.provider == "antigravity" {
            return account.headline.flatMap { $0.label.hasPrefix("Gemini ") ? $0 : nil }
                ?? account.windows.filter { $0.label == "Gemini 5h" || $0.label == "Gemini weekly" }
                    .min { ($0.remainingPercent ?? 101) < ($1.remainingPercent ?? 101) }
        }
        return account.headline ?? account.limiting
    }

    /// Equal-weight account averages, separately per provider. Unknown limits do not count as zero.
    public var providers: [ProviderSummary] {
        let summaries = Dictionary(grouping: accounts, by: \.provider).map { provider, entries in
            let values = entries.compactMap { account -> Double? in
                guard let left = Self.headlineOf(account)?.remainingPercent, left.isFinite else { return nil }
                return min(100, max(0, left))
            }
            return ProviderSummary(provider: provider, count: values.count, total: entries.count,
                                   remainingPercent: values.isEmpty ? nil : values.reduce(0, +) / Double(values.count))
        }.sorted { $0.provider < $1.provider }
        guard let selection = payload?.bar?.providers else { return Array(summaries.prefix(8)) }
        var seen = Set<String>()
        return selection.filter { seen.insert($0).inserted }.prefix(8).map { provider in
            summaries.first { $0.provider == provider } ?? ProviderSummary(provider: provider, count: 0, total: 0, remainingPercent: nil)
        }
    }

    public var barAttention: Bool { !errorText.isEmpty || stale }

    public var stale: Bool { payload?.snapshot?.stale == true }

    public var alarming: Bool {
        !errorText.isEmpty || stale || providers.contains { ($0.remainingPercent ?? 100) < 10 }
    }

    public var barLabel: String {
        if !errorText.isEmpty && payload == nil { return "!" }
        if payload == nil { return "…" }
        return providers.isEmpty ? "–" : providers.map { "\($0.label) \($0.value)" }.joined(separator: " · ")
    }

    public var barTooltip: String {
        if !errorText.isEmpty { return "Zecori: \(errorText)" }
        if payload == nil { return "Zecori: loading" }
        if providers.isEmpty { return accounts.isEmpty ? "Zecori: no limit windows observed" : "Zecori: no providers selected · click for account details" }
        return "Zecori: average remaining per provider (equal weight per account) · " + providers.map {
            "\($0.label) \($0.value) (\($0.count)/\($0.total) accounts known)"
        }.joined(separator: " · ") + modelsTooltip
    }

    /// The pool's answer per model, after the provider averages: which account still has the model, or none.
    public var modelsTooltip: String {
        let parts = models.map { model -> String in
            if model.usable == true, let best = model.best, let left = best.remainingPercent { return "\(model.model) \(Int(left.rounded()))% (\(best.label))" }
            return "\(model.model) none"
        }
        return parts.isEmpty ? "" : " · " + parts.joined(separator: " · ")
    }

    // MARK: formatting

    public static func formatDuration(_ seconds: Double) -> String {
        guard seconds > 0 else { return "now" }
        let minutes = Int(floor(seconds / 60)), hours = minutes / 60, days = hours / 24
        if days > 0 { return "\(days)d \(hours % 24)h" }
        if hours > 0 { return "\(hours)h \(minutes % 60)m" }
        return "\(max(1, minutes))m"
    }

    public static func parseDate(_ text: String?) -> Date? {
        guard let text, !text.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: text) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: text)
    }

    public func resetIn(_ window: LimitWindow?) -> String { resetIn(at: window?.resetsAt) }

    public func resetIn(at text: String?) -> String {
        guard let at = Self.parseDate(text) else { return "" }
        let left = at.timeIntervalSince(now)
        return left > 0 ? "resets in \(Self.formatDuration(left))" : "reset due"
    }

    public func pace(remainingPercent: Double?, resetsAt: String?, windowSeconds: Double?, serverPace: QuotaPace? = nil) -> QuotaPace? {
        let winSec = windowSeconds ?? serverPace?.windowSeconds
        if let remainingPercent, remainingPercent.isFinite, let winSec, winSec > 0, let at = Self.parseDate(resetsAt) {
            let remainingSec = at.timeIntervalSince(now)
            if remainingSec > 0, remainingSec < winSec {
                let elapsedFraction = (winSec - remainingSec) / winSec
                let actualUsed = max(0, min(100, 100 - remainingPercent))
                let expectedUsed = elapsedFraction * 100
                let delta = ((actualUsed - expectedUsed) * 10).rounded() / 10
                let status = delta > 2 ? "above" : (delta < -2 ? "below" : "on_pace")
                let unit = winSec >= 86_400 ? "day" : "hour"
                let periods = unit == "day" ? winSec / 86_400 : winSec / 3_600
                let rate = ((100 / periods) * 10).rounded() / 10
                return QuotaPace(
                    status: status,
                    deltaPercent: delta,
                    actualUsedPercent: (actualUsed * 10).rounded() / 10,
                    expectedUsedPercent: (expectedUsed * 10).rounded() / 10,
                    linearRatePercent: rate,
                    linearRateUnit: unit,
                    windowSeconds: winSec,
                    elapsedFraction: (elapsedFraction * 1000).rounded() / 1000
                )
            }
            return nil
        }
        return serverPace
    }

    public static func paceText(_ pace: QuotaPace?) -> String {
        guard let pace else { return "" }
        let rounded = Int(pace.deltaPercent.rounded())
        let sign = rounded > 0 ? "+" : ""
        switch pace.status {
        case "above": return "▲ \(sign)\(rounded)%"
        case "below": return "▼ \(rounded)%"
        default: return "• \(sign)\(rounded)%"
        }
    }

    public static func paceDetail(_ pace: QuotaPace?) -> String {
        guard let pace else { return "" }
        let unit = pace.linearRateUnit == "day" ? "d" : "h"
        let state = pace.status == "above" ? "above pace" : (pace.status == "below" ? "under pace" : "on pace")
        return "\(Int(pace.actualUsedPercent.rounded()))% used vs \(Int(pace.expectedUsedPercent.rounded()))% expected (\(String(format: "%.1f", pace.linearRatePercent))%/\(unit) linear) · \(state)"
    }

    public func agoText(_ date: Date?) -> String {
        guard let date else { return "" }
        let diff = now.timeIntervalSince(date)
        if diff < 90 { return "just now" }
        return "\(Self.formatDuration(diff)) ago"
    }

    public func clock(_ text: String?) -> String {
        guard let date = Self.parseDate(text) else { return "" }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }

    public static func remainingText(_ window: LimitWindow?) -> String {
        guard let window else { return "—" }
        if window.unit == "requests", let remaining = window.remaining { return "\(Int(remaining.rounded())) left" }
        guard let left = window.remainingPercent else { return "—" }
        return "\(Int(left.rounded()))% left"
    }

    /// Everything but the headline, in the server's order: account-wide windows, then the model-scoped ones.
    /// When the server provides structured `sublines`, scoped windows are rendered as dedicated sublines instead.
    public func otherWindowsText(_ account: Account) -> String {
        let head = Self.headlineOf(account)
        let hasSublines = !account.sublines.isEmpty
        var parts: [String] = []
        for window in account.windows {
            if let head, window.label == head.label { continue }
            if hasSublines, window.scoped == true { continue }
            var notes: [String] = []
            if window.resetsAt != nil {
                let reset = resetIn(window)
                if !reset.isEmpty { notes.append(reset) }
            }
            if let windowPace = pace(remainingPercent: window.remainingPercent, resetsAt: window.resetsAt, windowSeconds: window.windowSeconds, serverPace: window.pace) {
                notes.append(Self.paceText(windowPace))
            }
            if window.observedAt != nil { notes.append("as of \(clock(window.observedAt))") }
            parts.append("\(window.label) \(Self.remainingText(window))" + (notes.isEmpty ? "" : " (\(notes.joined(separator: ", ")))"))
        }
        return parts.joined(separator: " · ")
    }

    // MARK: models (the pool view)

    /// The best account's remaining, or "none left" when no account answers for the model.
    public static func modelValueText(_ model: WidgetModel) -> String {
        if model.usable != true { return model.best == nil ? "—" : "none left" }
        guard let left = model.best?.remainingPercent else { return "—" }
        return "\(Int(left.rounded()))% left"
    }

    /// One account's chip: its label and what it has left, the reset when low, the observation time when carried.
    public func chipText(_ entry: ModelAccount) -> String {
        let value = entry.remainingPercent.map { "\(Int($0.rounded()))%" } ?? "—"
        var notes: [String] = []
        if entry.resetsAt != nil, entry.tone == "bad" || entry.tone == "warn" { notes.append(resetIn(at: entry.resetsAt)) }
        if entry.observedAt != nil { notes.append("as of \(clock(entry.observedAt))") }
        return "\(entry.label) \(value)" + (notes.isEmpty ? "" : " (\(notes.joined(separator: ", ")))")
    }

    /// Under the chips: which account answers for the model, or when the pool may answer again.
    public func modelLine(_ model: WidgetModel) -> String {
        if model.usable != true {
            let when = model.nextResetAt == nil ? "" : resetIn(at: model.nextResetAt)
            return "\(model.model): none left" + (when.isEmpty ? "" : " · \(when)")
        }
        guard let best = model.best else { return "" }
        var parts = ["\(model.model) via \(best.label)"]
        if best.observedAt != nil { parts.append("as of \(clock(best.observedAt))") }
        return parts.joined(separator: " · ")
    }

    public static func modelAlarming(_ model: WidgetModel) -> Bool { model.usable != true }

    public static func modelWarning(_ model: WidgetModel) -> Bool { model.usable == true && model.tone == "warn" }

    public static func modelMeterRatio(_ model: WidgetModel) -> Double? {
        guard let left = model.best?.remainingPercent else { return nil }
        return min(1, max(0, left / 100))
    }

    public static func stateText(_ account: Account) -> String {
        if account.state == "pending" { return "Waiting for the first observation" }
        if account.state == "fresh" { return "" }
        return account.message ?? account.state
    }

    /// The line under an account's meter: headline window, reset, carried time, state.
    public func headlineLine(_ account: Account) -> String {
        guard let head = Self.headlineOf(account) else {
            let st = Self.stateText(account)
            if !st.isEmpty { return st }
            return account.plan ?? ""
        }
        var parts = [head.label]
        let reset = resetIn(head)
        if !reset.isEmpty { parts.append(reset) }
        if let headPace = pace(remainingPercent: head.remainingPercent, resetsAt: head.resetsAt, windowSeconds: head.windowSeconds, serverPace: head.pace) {
            parts.append(Self.paceText(headPace))
        }
        if head.observedAt != nil { parts.append("as of \(clock(head.observedAt))") }
        let state = Self.stateText(account)
        if !state.isEmpty { parts.append(state) }
        return parts.joined(separator: " · ")
    }

    public static func valueText(_ account: Account) -> String {
        if let head = headlineOf(account) { return remainingText(head) }
        if let status = account.statusLabel, !status.isEmpty { return status }
        return account.state == "pending" ? "…" : "—"
    }

    /// Remaining fraction for the meter, or nil when the window has no percentage.
    public static func meterRatio(_ account: Account) -> Double? {
        guard let left = headlineOf(account)?.remainingPercent else { return nil }
        return min(1, max(0, left / 100))
    }

    public static func accountAlarming(_ account: Account) -> Bool {
        guard let head = headlineOf(account) else { return false }
        return head.tone == "bad" || head.exhausted == true
    }

    public static func accountWarning(_ account: Account) -> Bool { headlineOf(account)?.tone == "warn" }

    public static func stateIsUrgent(_ account: Account) -> Bool { account.state != "fresh" && account.state != "pending" }

    public var heroMeta: String {
        guard let payload else { return errorText.isEmpty ? "loading" : "not reachable" }
        var parts: [String] = []
        if let generated = payload.snapshot?.generatedAt { parts.append("snapshot \(clock(generated))") }
        if stale { parts.append(payload.snapshot?.reason == "no-snapshot" ? "no snapshot yet" : "stale") }
        if fetchedAt != nil { parts.append("read \(agoText(fetchedAt))") }
        return parts.joined(separator: " · ")
    }

    public var bannerText: String {
        if !errorText.isEmpty { return errorText }
        guard stale, let snapshot = payload?.snapshot else { return "" }
        if snapshot.reason == "no-snapshot" { return "Zecori has not received a snapshot for this tenant yet." }
        return "The collector snapshot is \(Self.formatDuration(snapshot.ageSeconds ?? 0)) old; limits may have moved since."
    }

    public var emptyText: String? {
        payload != nil && accounts.isEmpty ? "No accounts observed for this tenant yet." : nil
    }
}

/// The same failure wording as the Omarchy helper (zecori-fetch), so both systems say the same thing.
public enum FetchFailure {
    public static func message(status: Int, body: Data?) -> String {
        switch status {
        case 401: return "The device token was not accepted; issue a new one"
        case 403: return "This token may not read the widget; issue a device token, not an ingest token"
        default:
            var detail = ""
            if let body, let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let error = object["error"] as? String { detail = ": \(error)" }
            return "Zecori answered HTTP \(status)\(detail)"
        }
    }
    public static let missingCredential = "No device token yet: open Settings and paste the token for this Mac"
    public static let unexpected = "Unexpected answer from /api/widget"
    public static func unreachable(_ base: String, _ reason: String) -> String { "Could not reach \(base): \(reason)" }
}

/// A percentage average describes accounts, not pooled tokens or money across different plans.
public struct ProviderSummary {
    public var provider: String
    public var count: Int
    public var total: Int
    public var remainingPercent: Double?

    public var label: String {
        switch provider {
        case "antigravity": return "Antigravity Gemini"
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "cursor": return "Cursor"
        case "kimi": return "Kimi"
        case "meta": return "Meta Muse"
        case "xai": return "xAI"
        case "": return "Other"
        default: return provider
        }
    }
    public var value: String { remainingPercent.map { "\(Int($0.rounded()))%" } ?? "–" }
}
