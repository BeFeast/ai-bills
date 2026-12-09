import XCTest
@testable import ZecoriCore

final class PresenterTests: XCTestCase {
    private func fixture() throws -> WidgetPayload {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "widget-payload", withExtension: "json", subdirectory: "Fixtures"))
        return try PayloadDecoder.decode(Data(contentsOf: url))
    }
    private let now = Presenter.parseDate("2026-09-24T14:00:00.000Z")!
    private let utc = TimeZone(identifier: "UTC")!

    func testBarShowsSeparateProviderAverages() throws {
        let p = Presenter(payload: try fixture(), now: now, timeZone: utc)
        XCTAssertEqual(p.barLabel, "Claude 27% · Codex 81% · Cursor – · Kimi –")
        XCTAssertEqual(p.barTooltip, "Zecori: average remaining per provider (equal weight per account) · Claude 27% (2/2 accounts known) · Codex 81% (2/2 accounts known) · Cursor – (0/1 accounts known) · Kimi – (0/1 accounts known) · Fable 25% (Claude · two@example.test)")
        XCTAssertFalse(p.alarming, "warn is not urgent; a 0 % Fable weekly must not turn the bar red")
    }

    func testSharedProviderAverageCases() throws {
        struct Case: Decodable {
            let name: String
            let payload: WidgetPayload
            let label: String
            let alarming: Bool
        }
        let url = try XCTUnwrap(Bundle.module.url(forResource: "provider-averages", withExtension: "json", subdirectory: "Fixtures"))
        let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: url))
        for entry in cases {
            let p = Presenter(payload: entry.payload)
            XCTAssertEqual(p.barLabel, entry.label, entry.name)
            XCTAssertEqual(p.alarming, entry.alarming, entry.name)
        }
    }

    func testAccountLinesMatchTheOmarchyPanel() throws {
        let p = Presenter(payload: try fixture(), now: now, timeZone: utc)
        let personal = p.accounts[0]
        XCTAssertEqual(Presenter.valueText(personal), "19% left")
        XCTAssertEqual(p.headlineLine(personal), "Weekly all models · resets in 3h 0m")
        XCTAssertEqual(p.otherWindowsText(personal), "Session 88% left (resets in 2h 30m) · Fable weekly 0% left (resets in 3h 0m, as of 13:52)")
        XCTAssertEqual(Presenter.meterRatio(personal), 0.19)
        XCTAssertTrue(Presenter.accountWarning(personal))
        let codex = p.accounts[2]
        XCTAssertEqual(p.headlineLine(codex), "Weekly · resets in 2d 1h")
        XCTAssertEqual(p.otherWindowsText(codex), "")
        let kimi = p.accounts[4]
        XCTAssertEqual(Presenter.valueText(kimi), "—")
        XCTAssertEqual(p.headlineLine(kimi), "invalid user token: token is expired")
        XCTAssertTrue(Presenter.stateIsUrgent(kimi))
        let cursor = p.accounts[5]
        XCTAssertEqual(Presenter.valueText(cursor), "…")
        XCTAssertEqual(p.headlineLine(cursor), "Waiting for the first observation")
        XCTAssertFalse(Presenter.stateIsUrgent(cursor))
    }

    func testAntigravityKeepsIndependentQuotaFamilies() throws {
        let json = """
        {"accounts":[{"key":"ag","provider":"antigravity","state":"fresh",
          "headline":{"label":"Claude/GPT weekly","remainingPercent":0,"exhausted":true},
          "windows":[{"label":"Gemini 5h","remainingPercent":72},{"label":"Gemini weekly","remainingPercent":93}],
          "quotaFamilies":[{"key":"gemini","label":"Gemini","fiveHour":{"remainingPercent":72},"weekly":{"remainingPercent":93}},
          {"key":"claude_gpt","label":"Claude/GPT","fiveHour":{"remainingPercent":100},
           "weekly":{"remainingPercent":0,"resetsAt":"2026-09-27T10:00:00Z"}}]}]}
        """
        let payload = try PayloadDecoder.decode(Data(json.utf8))
        let account = try XCTUnwrap(payload.accounts.first)
        let presenter = Presenter(payload: payload, now: now, timeZone: utc)

        XCTAssertEqual(presenter.barLabel, "Antigravity Gemini 72%")
        XCTAssertFalse(Presenter.accountAlarming(account))
        XCTAssertEqual(account.quotaFamilies.map(\.label), ["Gemini", "Claude/GPT"])
        XCTAssertEqual(account.quotaFamilies.map { $0.fiveHour?.valueText }, ["72%", "100%"])
        XCTAssertEqual(account.quotaFamilies.map { $0.weekly?.valueText }, ["93%", "0%"])
        XCTAssertEqual(account.quotaFamilies.map { $0.weekly?.exhausted }, [false, true])
        XCTAssertEqual(presenter.resetIn(at: account.quotaFamilies.last?.weekly?.resetsAt), "resets in 2d 20h")
        let claudeWeekly = try XCTUnwrap(account.quotaFamilies.last?.weekly)
        let pace = try XCTUnwrap(presenter.pace(remainingPercent: claudeWeekly.remainingPercent, resetsAt: claudeWeekly.resetsAt, windowSeconds: 7 * 86_400))
        XCTAssertEqual(pace.status, "above")
        XCTAssertEqual(Presenter.paceText(pace), "▲ +41%")
        XCTAssertEqual(Presenter.paceDetail(pace), "100% used vs 60% expected (14.3%/d linear) · above pace")
    }

    func testModelRowsMatchTheOmarchyPanel() throws {
        let p = Presenter(payload: try fixture(), now: now, timeZone: utc)
        let fable = try XCTUnwrap(p.models.first)
        XCTAssertEqual(fable.id, "claude/Fable weekly")
        XCTAssertEqual(Presenter.modelValueText(fable), "25% left")
        XCTAssertEqual(Presenter.modelMeterRatio(fable), 0.25)
        XCTAssertFalse(Presenter.modelAlarming(fable)); XCTAssertFalse(Presenter.modelWarning(fable))
        XCTAssertEqual(fable.accounts.map(p.chipText), ["Claude · two@example.test 25%", "Claude · one@example.test 0% (resets in 3h 0m, as of 13:52)"])
        XCTAssertEqual(p.modelLine(fable), "Fable via Claude · two@example.test")
        // Both accounts out: the row is urgent and says when the pool may answer again.
        let out = try PayloadDecoder.decode(Data(#"{"accounts":[],"models":[{"provider":"claude","label":"Fable weekly","model":"Fable","usable":false,"tone":"bad","nextResetAt":"2026-09-24T17:00:00Z","best":{"key":"a","label":"A","remainingPercent":0,"tone":"bad","exhausted":true},"accounts":[{"key":"a","label":"A","remainingPercent":0,"tone":"bad","exhausted":true,"resetsAt":"2026-09-24T17:00:00Z"},{"key":"b","label":"B","remainingPercent":null,"tone":null}]}]}"#.utf8))
        let none = Presenter(payload: out, now: now, timeZone: utc)
        let model = try XCTUnwrap(none.models.first)
        XCTAssertTrue(Presenter.modelAlarming(model))
        XCTAssertEqual(Presenter.modelValueText(model), "none left")
        XCTAssertEqual(Presenter.modelMeterRatio(model), 0)
        XCTAssertEqual(none.modelLine(model), "Fable: none left · resets in 3h 0m")
        XCTAssertEqual(model.accounts.map(none.chipText), ["A 0% (resets in 3h 0m)", "B —"])
        XCTAssertEqual(none.modelsTooltip, " · Fable none")
        // A low best account is a warning, not urgent; a carried best says when it was seen.
        let low = try PayloadDecoder.decode(Data(#"{"accounts":[],"models":[{"provider":"claude","label":"Fable weekly","model":"Fable","usable":true,"tone":"warn","best":{"key":"a","label":"A","remainingPercent":10,"tone":"warn","observedAt":"2026-09-24T13:40:00Z"},"accounts":[]}]}"#.utf8))
        let warn = Presenter(payload: low, now: now, timeZone: utc)
        XCTAssertTrue(Presenter.modelWarning(warn.models[0])); XCTAssertFalse(Presenter.modelAlarming(warn.models[0]))
        XCTAssertEqual(warn.modelLine(warn.models[0]), "Fable via A · as of 13:40")
        XCTAssertEqual(warn.modelsTooltip, " · Fable 10% (A)")
    }

    func testHeroBannerAndErrorStates() throws {
        let fetched = now.addingTimeInterval(-40)
        var p = Presenter(payload: try fixture(), fetchedAt: fetched, now: now, timeZone: utc)
        XCTAssertEqual(p.heroMeta, "snapshot 13:57 · read just now")
        XCTAssertEqual(p.bannerText, "")
        p.errorText = "The device token was not accepted; issue a new one"
        XCTAssertTrue(p.alarming)
        XCTAssertEqual(p.bannerText, p.errorText)
        let none = Presenter(payload: nil, errorText: "boom", now: now)
        XCTAssertEqual(none.barLabel, "!")
        XCTAssertEqual(none.heroMeta, "not reachable")
        XCTAssertEqual(Presenter(payload: nil, now: now).barLabel, "…")
    }

    func testStaleSnapshotIsUrgentAndOlderServersFallBackToLimiting() throws {
        var payload = try fixture()
        payload.snapshot?.stale = true
        payload.snapshot?.reason = "snapshot-age"
        payload.snapshot?.ageSeconds = 1200
        let p = Presenter(payload: payload, now: now, timeZone: utc)
        XCTAssertTrue(p.alarming)
        XCTAssertEqual(p.bannerText, "The collector snapshot is 20m old; limits may have moved since.")
        payload.snapshot?.stale = false
        for i in payload.accounts.indices { payload.accounts[i].headline = nil }
        XCTAssertEqual(Presenter(payload: payload, now: now).barLabel, "Claude 13% · Codex 81% · Cursor – · Kimi –")
    }

    func testFormattingAndFailureWording() {
        XCTAssertEqual(Presenter.formatDuration(0), "now")
        XCTAssertEqual(Presenter.formatDuration(30), "1m")
        XCTAssertEqual(Presenter.formatDuration(3 * 3600 + 5 * 60), "3h 5m")
        XCTAssertEqual(Presenter.formatDuration(2 * 86400 + 3600), "2d 1h")
        XCTAssertEqual(FetchFailure.message(status: 401, body: nil), "The device token was not accepted; issue a new one")
        XCTAssertEqual(FetchFailure.message(status: 503, body: Data(#"{"error":"Widget data unavailable"}"#.utf8)), "Zecori answered HTTP 503: Widget data unavailable")
    }

    func testUnknownFieldsAndMissingOptionalsDecode() throws {
        let json = #"{"accounts":[{"key":"x","state":"fresh","future":1,"windows":[{"label":"W","remainingPercent":50,"new":true}]}],"extra":{}}"#
        let payload = try PayloadDecoder.decode(Data(json.utf8))
        XCTAssertEqual(payload.accounts.first?.label, "x")
        XCTAssertEqual(payload.models, [], "an older server sends no models: no section, no tooltip tail")
        XCTAssertEqual(Presenter(payload: payload, now: now).barLabel, "Other –")
        XCTAssertEqual(Presenter(payload: payload, now: now).modelsTooltip, "")
    }
}
