import Accelerate
import CoreVideo
import Foundation

struct GuidedRegion: Equatable {
    static let modelEdge = 192
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let fittedWidth: Int
    let fittedHeight: Int
    let padX: Int
    let padY: Int

    init(width: Int, height: Int) {
        x = 0
        y = height / 2
        self.width = width
        self.height = height - y
        let scale = min(Double(Self.modelEdge) / Double(width), Double(Self.modelEdge) / Double(self.height))
        fittedWidth = max(1, Int((Double(width) * scale).rounded()))
        fittedHeight = max(1, Int((Double(self.height) * scale).rounded()))
        padX = (Self.modelEdge - fittedWidth) / 2
        padY = (Self.modelEdge - fittedHeight) / 2
    }
}

private func visionError(_ message: String) -> NSError {
    NSError(domain: "CubeVision.Vision", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

// All pixel conversion, Core ML and optical flow work runs on this serial queue.
private final class VisionWorker: @unchecked Sendable {
    let queue = DispatchQueue(label: "CubeVision.native-vision", qos: .userInitiated)
    let model: CVCubeModel
    let flow = SparseOpticalFlow()
    var lastNeural = -Double.infinity
    var lastFrame = -Double.infinity
    var seeded = false
    private var input = [Float](repeating: 0, count: 3 * GuidedRegion.modelEdge * GuidedRegion.modelEdge)

    init(model: CVCubeModel) { self.model = model }

    struct Result {
        let rgba: Data
        let tensor: CVCubeTensor?
        let features: [FlowFeature]?
        let cropMs: Double
        let flowMs: Double?
        let mlMs: Double?
        let fraction: Double?
        let error: Double?
        var canReacquire = true
    }

    func reset() {
        queue.sync { flow.reset(); lastNeural = -.infinity; lastFrame = -.infinity; seeded = false }
    }

    func process(_ buffer: CVPixelBuffer, tMs: Double) throws -> Result {
        try queue.sync {
            let elapsed = tMs - lastFrame
            let cropStart = ProcessInfo.processInfo.systemUptime
            let rgba = try crop(buffer)
            let cropMs = (ProcessInfo.processInfo.systemUptime - cropStart) * 1000
            lastFrame = tMs
            var flowMs: Double?, fraction: Double?, error: Double?
            if seeded && elapsed > 0 && elapsed <= 120 && tMs >= lastNeural && tMs - lastNeural < 500 {
                let start = ProcessInfo.processInfo.systemUptime
                let tracked = flow.track(rgba: rgba)
                flowMs = (ProcessInfo.processInfo.systemUptime - start) * 1000
                fraction = tracked.trackedFraction; error = tracked.meanError
                if tracked.accepted && tracked.features.reduce(0, { $0 + ($1.color == nil ? 0 : 1) }) >= 6 {
                    return Result(rgba: rgba, tensor: nil, features: tracked.features, cropMs: cropMs,
                                  flowMs: flowMs, mlMs: nil, fraction: fraction, error: error,
                                  canReacquire: tMs - lastNeural >= 98)
                }
                seeded = false
            }
            // Failed tracking must not double the old 10 Hz neural load. An
            // unobserved frame is emitted as unknown, never as a copied state.
            if tMs >= lastNeural && tMs - lastNeural < 98 {
                return Result(rgba: rgba, tensor: nil, features: [], cropMs: cropMs,
                              flowMs: flowMs, mlMs: nil, fraction: fraction, error: error, canReacquire: false)
            }
            let start = ProcessInfo.processInfo.systemUptime
            let tensor = try infer(rgba, tMs: tMs)
            let mlMs = (ProcessInfo.processInfo.systemUptime - start) * 1000
            return Result(rgba: rgba, tensor: tensor, features: nil, cropMs: cropMs,
                          flowMs: flowMs, mlMs: mlMs, fraction: fraction, error: error)
        }
    }

    func seed(_ rgba: Data, features: [FlowFeature]) {
        queue.sync { flow.seed(rgba: rgba, features: features); seeded = !features.isEmpty }
    }

    func invalidate() { queue.sync { seeded = false } }

    func reacquire(_ rgba: Data, tMs: Double) throws -> CVCubeTensor {
        try queue.sync { try infer(rgba, tMs: tMs) }
    }

    private func infer(_ rgba: Data, tMs: Double) throws -> CVCubeTensor {
        let size = GuidedRegion.modelEdge * GuidedRegion.modelEdge
        rgba.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for i in 0..<size {
                input[i] = Float(bytes[4 * i]) / 255
                input[size + i] = Float(bytes[4 * i + 1]) / 255
                input[2 * size + i] = Float(bytes[4 * i + 2]) / 255
            }
        }
        seeded = false
        lastNeural = tMs
        return try input.withUnsafeBytes { try model.run(bytes: $0.baseAddress!, count: UInt($0.count)) }
    }

    private func crop(_ buffer: CVPixelBuffer) throws -> Data {
        guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else {
            throw visionError("The camera did not produce a readable BGRA frame.")
        }
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw visionError("Missing camera pixels.") }
        let region = GuidedRegion(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
        let edge = GuidedRegion.modelEdge, stride = CVPixelBufferGetBytesPerRow(buffer)
        var source = vImage_Buffer(data: base.advanced(by: region.y * stride + region.x * 4),
            height: vImagePixelCount(region.height), width: vImagePixelCount(region.width), rowBytes: stride)
        var scaled = Data(count: region.fittedWidth * region.fittedHeight * 4)
        var rgba = Data(count: edge * edge * 4)
        let status: vImage_Error = scaled.withUnsafeMutableBytes { (s: UnsafeMutableRawBufferPointer) in
            rgba.withUnsafeMutableBytes { (d: UnsafeMutableRawBufferPointer) in
                var resized = vImage_Buffer(data: s.baseAddress!, height: vImagePixelCount(region.fittedHeight),
                    width: vImagePixelCount(region.fittedWidth), rowBytes: region.fittedWidth * 4)
                let scaleStatus = vImageScale_ARGB8888(&source, &resized, nil, vImage_Flags(kvImageNoFlags))
                guard scaleStatus == kvImageNoError else { return scaleStatus }
                var destination = vImage_Buffer(data: d.baseAddress!.advanced(by: (region.padY * edge + region.padX) * 4),
                    height: resized.height, width: resized.width, rowBytes: edge * 4)
                return vImagePermuteChannels_ARGB8888(&resized, &destination, [2, 1, 0, 3], vImage_Flags(kvImageNoFlags))
            }
        }
        guard status == kvImageNoError else { throw visionError("Could not resize and convert the camera frame.") }
        return rgba
    }
}

final class DeviceVision {
    private let core: CoreRuntime
    private let worker: VisionWorker
    let backend: String
    private let initializationDetails: String
    private struct Timing { var count = 0; var total = 0.0; var peak = 0.0 }
    private var timings: [String: Timing] = [:]
    private var lastFlow = ""

    var diagnostics: String {
        let stages = ["crop", "ML + tensor", "flow", "JS + bridge"].map { name -> String in
            let t = timings[name] ?? Timing()
            let mean: Double = t.count == 0 ? 0 : t.total / Double(t.count)
            return "\(name): \(t.count), " + String(format: "mean %.2fms, max %.2fms", mean, t.peak)
        }.joined(separator: "\n")
        return initializationDetails + "\n" + stages + "\n" + lastFlow
    }

    init(core: CoreRuntime, models directory: URL) throws {
        self.core = core
        let model = try CVCubeModel(path: directory.appendingPathComponent("cube-pose-192.mlmodelc").path, edge: 192)
        worker = VisionWorker(model: model)
        backend = "Optical flow / neural 192 / WebKit worker · \(model.backendDescription)"
        initializationDetails = "Lower-half ROI, aspect-fitted with black padding to 192×192; Core ML compute policy (not measured GPU use).\n\(model.diagnostics)"
    }

    func reset() { worker.reset() }

    func startSolve() {
        worker.reset()
        timings.removeAll(keepingCapacity: true)
        lastFlow = ""
    }

    func observe(_ pixelBuffer: CVPixelBuffer, frame: Int, tMs: Double) async throws {
        let worker = self.worker
        let result = try await Task.detached(priority: .userInitiated, operation: {
            try worker.process(pixelBuffer, tMs: tMs)
        }).value
        record("crop", result.cropMs)
        if let ms = result.flowMs { record("flow", ms) }
        if let ms = result.mlMs { record("ML + tensor", ms) }
        if let fraction = result.fraction, let error = result.error {
            lastFlow = String(format: "Last flow: %.1f%% tracked, mean error %.2f", fraction * 100, error)
        }
        if let tensor = result.tensor {
            try await fitNeural(tensor, rgba: result.rgba, frame: frame, tMs: tMs)
        } else if let features = result.features {
            let start = ProcessInfo.processInfo.systemUptime
            let data = try JSONEncoder().encode(features)
            let objects = try JSONSerialization.jsonObject(with: data)
            let usable = try await core.call("observeFlow", [objects, frame, tMs])
            record("JS + bridge", (ProcessInfo.processInfo.systemUptime - start) * 1000)
            if usable != "true" { worker.invalidate() }
            if usable != "true" && result.canReacquire {
                // Good local patches can still violate the cube's geometry, e.g.
                // an anchor and its sticker center rotate by different amounts.
                let start = ProcessInfo.processInfo.systemUptime
                let tensor = try await Task.detached(priority: .userInitiated) {
                    try worker.reacquire(result.rgba, tMs: tMs)
                }.value
                record("ML + tensor", (ProcessInfo.processInfo.systemUptime - start) * 1000)
                try await fitNeural(tensor, rgba: result.rgba, frame: frame, tMs: tMs)
            }
        }
    }

    private func fitNeural(_ tensor: CVCubeTensor, rgba: Data, frame: Int, tMs: Double) async throws {
        let start = ProcessInfo.processInfo.systemUptime
        let text = try await core.call("observeNeural", [tensor.data.base64EncodedString(), tensor.dims, frame, tMs])
        record("JS + bridge", (ProcessInfo.processInfo.systemUptime - start) * 1000)
        let features = try JSONDecoder().decode([FlowFeature].self, from: Data(text.utf8))
        let worker = self.worker
        await Task.detached(priority: .userInitiated) { worker.seed(rgba, features: features) }.value
    }

    private func record(_ name: String, _ ms: Double) {
        var t = timings[name] ?? Timing()
        t.count += 1; t.total += ms; t.peak = max(t.peak, ms)
        timings[name] = t
    }
}
