import Foundation

/// The answer of GET /api/widget (src/lib/widget.ts). Every field is optional or defaulted so an
/// older or newer server never breaks the client: an unknown field is ignored, a missing one reads as absent.
public struct WidgetPayload: Decodable, Equatable {
    public var bar: BarPreferences?
    public var now: String?
    public var snapshot: SnapshotInfo?
    public var usage: UsageInfo?
    public var accounts: [Account]
    /// Model-scoped allowances across the pool; an older server sends none.
    public var models: [WidgetModel]
    public var today: Today?

    enum CodingKeys: String, CodingKey { case now, snapshot, usage, accounts, models, today, bar }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        bar = try c.decodeIfPresent(BarPreferences.self, forKey: .bar)
        now = try c.decodeIfPresent(String.self, forKey: .now)
        snapshot = try c.decodeIfPresent(SnapshotInfo.self, forKey: .snapshot)
        usage = try c.decodeIfPresent(UsageInfo.self, forKey: .usage)
        accounts = try c.decode([Account].self, forKey: .accounts)
        models = try c.decodeIfPresent([WidgetModel].self, forKey: .models) ?? []
        today = try c.decodeIfPresent(Today.self, forKey: .today)
    }
}

/// One model-scoped allowance across every account of a provider (widget.ts WidgetModel): the pool fails over
/// between the accounts, so `best` is the account with the most left and `usable` says whether it has anything.
public struct WidgetModel: Decodable, Equatable, Identifiable {
    public var provider: String
    public var label: String
    public var model: String
    public var best: ModelAccount?
    public var usable: Bool?
    public var tone: String?
    public var nextResetAt: String?
    public var accounts: [ModelAccount]
    public var id: String { "\(provider)/\(label)" }

    enum CodingKeys: String, CodingKey { case provider, label, model, best, usable, tone, nextResetAt, accounts }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? ""
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
        model = try c.decodeIfPresent(String.self, forKey: .model) ?? label
        best = try c.decodeIfPresent(ModelAccount.self, forKey: .best)
        usable = try c.decodeIfPresent(Bool.self, forKey: .usable)
        tone = try c.decodeIfPresent(String.self, forKey: .tone)
        nextResetAt = try c.decodeIfPresent(String.self, forKey: .nextResetAt)
        accounts = try c.decodeIfPresent([ModelAccount].self, forKey: .accounts) ?? []
    }
}

/// One account's share of a model-scoped allowance; `remainingPercent` is nil when the account reports no such window.
public struct ModelAccount: Decodable, Equatable, Identifiable {
    public var key: String
    public var label: String
    public var state: String?
    public var remainingPercent: Double?
    public var tone: String?
    public var exhausted: Bool?
    public var resetsAt: String?
    public var observedAt: String?
    public var id: String { key }

    enum CodingKeys: String, CodingKey { case key, label, state, remainingPercent, tone, exhausted, resetsAt, observedAt }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? key
        state = try c.decodeIfPresent(String.self, forKey: .state)
        remainingPercent = try c.decodeIfPresent(Double.self, forKey: .remainingPercent)
        tone = try c.decodeIfPresent(String.self, forKey: .tone)
        exhausted = try c.decodeIfPresent(Bool.self, forKey: .exhausted)
        resetsAt = try c.decodeIfPresent(String.self, forKey: .resetsAt)
        observedAt = try c.decodeIfPresent(String.self, forKey: .observedAt)
    }
}

public struct SnapshotInfo: Decodable, Equatable {
    public var generatedAt: String?
    public var receivedAt: String?
    public var ageSeconds: Double?
    public var stale: Bool?
    public var reason: String?
}

public struct UsageInfo: Decodable, Equatable {
    public var refreshedAt: String?
    public var refreshing: Bool?
    public var timezone: String?
}

public struct Account: Decodable, Equatable, Identifiable {
    public var key: String
    public var provider: String
    public var label: String
    public var email: String?
    public var plan: String?
    public var state: String
    public var message: String?
    public var observedAt: String?
    public var limiting: LimitWindow?
    public var headline: LimitWindow?
    public var windows: [LimitWindow]
    public var statusLabel: String?
    public var sublines: [String]
    public var quotaFamilies: [QuotaFamily]
    public var id: String { key }

    enum CodingKeys: String, CodingKey { case key, provider, label, email, plan, state, message, observedAt, limiting, headline, windows, statusLabel, sublines, quotaFamilies }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? ""
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? key
        email = try c.decodeIfPresent(String.self, forKey: .email)
        plan = try c.decodeIfPresent(String.self, forKey: .plan)
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "unknown"
        message = try c.decodeIfPresent(String.self, forKey: .message)
        observedAt = try c.decodeIfPresent(String.self, forKey: .observedAt)
        limiting = try c.decodeIfPresent(LimitWindow.self, forKey: .limiting)
        headline = try c.decodeIfPresent(LimitWindow.self, forKey: .headline)
        windows = try c.decodeIfPresent([LimitWindow].self, forKey: .windows) ?? []
        statusLabel = try c.decodeIfPresent(String.self, forKey: .statusLabel)
        sublines = try c.decodeIfPresent([String].self, forKey: .sublines) ?? []
        quotaFamilies = try c.decodeIfPresent([QuotaFamily].self, forKey: .quotaFamilies) ?? []
    }
}

public struct QuotaFamily: Decodable, Equatable, Identifiable {
    public var key: String
    public var label: String
    public var fiveHour: QuotaWindow?
    public var weekly: QuotaWindow?
    public var other: QuotaWindow?
    public var id: String { key }
}

public struct QuotaPace: Decodable, Equatable {
    public var status: String
    public var deltaPercent: Double
    public var actualUsedPercent: Double
    public var expectedUsedPercent: Double
    public var linearRatePercent: Double
    public var linearRateUnit: String
    public var windowSeconds: Double
    public var elapsedFraction: Double
}

public struct QuotaWindow: Decodable, Equatable {
    public var remainingPercent: Double?
    public var resetsAt: String?
    public var windowSeconds: Double?
    public var pace: QuotaPace?
    public var exhausted: Bool { remainingPercent == 0 }

    public var valueText: String {
        guard let remainingPercent else { return "—" }
        return "\(Int(remainingPercent.rounded()))%"
    }
}

public struct LimitWindow: Decodable, Equatable {
    public var label: String
    public var remaining: Double?
    public var remainingPercent: Double?
    public var unit: String?
    public var resetsAt: String?
    public var windowSeconds: Double?
    public var pace: QuotaPace?
    public var limiting: Bool?
    public var exhausted: Bool?
    public var tone: String?
    public var scoped: Bool?
    public var observedAt: String?
}

public struct Today: Decodable, Equatable {
    public var date: String
    public var byClient: [Client]
}

public struct Client: Decodable, Equatable {
    public var name: String
    public var tokens: Double?
    public var requests: Double?
    public var apiEquivalentUsd: Double?
    public var pricedApiEquivalentUsd: Double?
}

public enum PayloadDecoder {
    public static func decode(_ data: Data) throws -> WidgetPayload {
        try JSONDecoder().decode(WidgetPayload.self, from: data)
    }
}

public struct BarPreferences: Decodable, Equatable {
    public var providers: [String]
}
