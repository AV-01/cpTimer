import XCTest
@testable import CubeVision

@MainActor
final class TimerInputCoordinatorTests: XCTestCase {
    func testTogglePersistsAndRestoresManualModeBetweenLaunches() async throws {
        let suite = "TableHandsTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let input = TimerInputCoordinator(camera: SolveCamera(), defaults: defaults)
        XCTAssertFalse(input.enabled)
        input.setEnabled(true)
        XCTAssertTrue(input.enabled)
        XCTAssertTrue(defaults.bool(forKey: "tableHands.enabled"))
        let reopened = TimerInputCoordinator(camera: SolveCamera(), defaults: defaults)
        XCTAssertTrue(reopened.enabled)
        reopened.setEnabled(false)
        XCTAssertFalse(reopened.enabled)
        XCTAssertFalse(TimerInputCoordinator(camera: SolveCamera(), defaults: defaults).enabled)
    }

    func testZoneSettingsPersistWithinSupportedCameraBounds() async throws {
        let suite = "TableHandsTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let input = TimerInputCoordinator(camera: SolveCamera(), defaults: defaults)
        input.setLayout(center: 0.72, width: 0.32)
        let reopened = TimerInputCoordinator(camera: SolveCamera(), defaults: defaults)
        XCTAssertEqual(reopened.configuration, input.configuration)
        input.setLayout(center: 1.2, width: 0.8)
        XCTAssertLessThanOrEqual(input.configuration.leftZone.y + input.configuration.leftZone.height, 1)
        XCTAssertLessThan(input.configuration.leftZone.x + input.configuration.leftZone.width,
                          input.configuration.rightZone.x)
    }
}
