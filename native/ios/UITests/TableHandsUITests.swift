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
        for _ in 0..<4 where !toggle.isHittable { app.swipeUp() }
        XCTAssertEqual(toggle.value as? String, "0")
        XCTAssertFalse(app.sliders["timer.zoneHeight"].exists)
        toggle.tap()
        XCTAssertEqual(toggle.value as? String, "1")
        XCTAssertTrue(app.sliders["timer.zoneHeight"].exists)
        XCTAssertTrue(app.sliders["timer.zoneWidth"].exists)
        app.swipeUp()
        let enabled = XCTAttachment(screenshot: app.screenshot())
        enabled.name = "TableHands-enabled-settings"
        enabled.lifetime = .keepAlways
        add(enabled)
        toggle.tap()
        XCTAssertEqual(toggle.value as? String, "0")
        XCTAssertFalse(app.sliders["timer.zoneHeight"].exists)
        let disabled = XCTAttachment(screenshot: app.screenshot())
        disabled.name = "TableHands-disabled-settings"
        disabled.lifetime = .keepAlways
        add(disabled)
    }
}
