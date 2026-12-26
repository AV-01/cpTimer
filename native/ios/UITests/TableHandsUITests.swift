import XCTest

final class TableHandsUITests: XCTestCase {
    func testHandsFreeToggleKeepsManualModeAndExposesZoneControls() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-tableHands.enabled", "NO"]
        app.launch()
        let details = app.buttons["timer.details"]
        XCTAssertTrue(details.waitForExistence(timeout: 60))
        details.tap()
        let toggle = app.switches["timer.tableHandsToggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: toggle)
        waitForExpectations(timeout: 30)
        for _ in 0..<4 {
            if toggle.isHittable && toggle.frame.maxY < app.frame.maxY - 80 { break }
            app.swipeUp()
        }
        let before = XCTAttachment(screenshot: app.screenshot())
        before.name = "TableHands-before-toggle"
        before.lifetime = .keepAlways
        add(before)
        XCTAssertEqual(toggle.value as? String, "0")
        XCTAssertFalse(app.sliders["timer.zoneHeight"].exists)
        // SwiftUI exposes both the identified row and its native UISwitch.
        // The row includes noninteractive padding; operate the native control.
        let control = app.switches.matching(NSPredicate(format: "identifier != %@", "timer.tableHandsToggle")).firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 5))
        control.tap()
        expectation(for: NSPredicate(format: "value == '1'"), evaluatedWith: toggle)
        waitForExpectations(timeout: 5)
        XCTAssertEqual(toggle.value as? String, "1")
        // Form lazily creates rows below the viewport.
        for _ in 0..<4 where !app.sliders["timer.zoneWidth"].exists { app.swipeUp() }
        XCTAssertTrue(app.sliders["timer.zoneHeight"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.sliders["timer.zoneWidth"].exists)
        let enabled = XCTAttachment(screenshot: app.screenshot())
        enabled.name = "TableHands-enabled-settings"
        enabled.lifetime = .keepAlways
        add(enabled)
        control.tap()
        expectation(for: NSPredicate(format: "value == '0'"), evaluatedWith: toggle)
        waitForExpectations(timeout: 5)
        XCTAssertEqual(toggle.value as? String, "0")
        XCTAssertFalse(app.sliders["timer.zoneHeight"].exists)
        let disabled = XCTAttachment(screenshot: app.screenshot())
        disabled.name = "TableHands-disabled-settings"
        disabled.lifetime = .keepAlways
        add(disabled)
    }
}
