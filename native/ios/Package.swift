// swift-tools-version: 5.9
import PackageDescription

// Compile the production Foundation-only tracker directly for fast feedback.
// Camera, Core ML, WebKit and UI remain covered by the iOS Xcode target.
let package = Package(
    name: "CubeVisionFlowChecks",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "CubeVision", path: "App",
            exclude: ["CoreRuntime.swift", "CVModel.h", "CVModel.m", "CubePipeline.swift",
                      "CubeVisionApp.swift", "DeviceVision.swift", "SolveCamera.swift"],
            sources: ["SparseOpticalFlow.swift"]),
        .testTarget(name: "FlowChecks", dependencies: ["CubeVision"], path: "Tests",
            exclude: ["CoreRuntimeTests.swift", "CubeVisionTests.swift", "NativeModelParityTests.swift",
                      "SimulatorReplayTests.swift"],
            sources: ["SparseOpticalFlowTests.swift"]),
    ]
)
