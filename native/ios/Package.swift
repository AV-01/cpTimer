// swift-tools-version: 5.9
import PackageDescription

// Compile production Foundation-only tracking and timing logic directly.
// Camera, Core ML, WebKit and UI remain covered by the iOS Xcode target.
let package = Package(
    name: "CubeVisionFlowChecks",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "CubeVision", path: "App",
            exclude: ["CVModel.h", "CVModel.m", "CubePipeline.swift",
                      "CubeVisionApp.swift", "DeviceVision.swift", "SolveCamera.swift",
                      "HandPoseDetector.swift", "TimerInputCoordinator.swift", "SolveHistoryView.swift", "LastLayerTrainerView.swift"],
            sources: ["SparseOpticalFlow.swift", "TableHandsTrigger.swift", "SolveTiming.swift", "SolveHistory.swift", "LastLayerTrainer.swift"]),
        .testTarget(name: "FlowChecks", dependencies: ["CubeVision"], path: "Tests",
            exclude: ["NativeCoreTests.swift", "CubeVisionTests.swift", "NativeModelParityTests.swift",
                      "SimulatorReplayTests.swift", "TimerInputCoordinatorTests.swift"],
            sources: ["SparseOpticalFlowTests.swift", "TableHandsTests.swift", "SolveTimingTests.swift", "SolveHistoryTests.swift", "LastLayerTrainerTests.swift"]),
    ]
)
