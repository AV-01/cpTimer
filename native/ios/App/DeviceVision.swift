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

/// Pure native vision processor: Accelerate vImage crop/normalize straight into
/// Core ML's reusable tensor, ANE-eligible mixed-fp16 inference, and direct C++ pose fit.
final class DeviceVision: @unchecked Sendable {
    private let core: OpaquePointer
    private let model: CVCubeModel
    let backend: String
    private let initializationDetails: String

    private struct Timing { var count = 0; var total = 0.0; var peak = 0.0 }
    private var timings: [String: Timing] = [:]
    private(set) var poseCalls = 0
    private(set) var gatedFrames = 0
    private(set) var fitTotalMs = 0.0
    private(set) var fitMaxMs = 0.0

    private let edge = GuidedRegion.modelEdge
    private var bgraScratch: [UInt8]
    private var gateReference: [UInt8]
    private var planeB: [UInt8]
    private var planeG: [UInt8]
    private var planeR: [UInt8]
    private var planeA: [UInt8]
    private var lastRegion: GuidedRegion?
    private var lastNeuralMs = -Double.infinity
    private var lastUsable = false

    var diagnostics: String {
        let stages = ["crop", "ML + tensor", "C++ fit"].map { name -> String in
            let t = timings[name] ?? Timing()
            let mean: Double = t.count == 0 ? 0 : t.total / Double(t.count)
            return "\(name): \(t.count), " + String(format: "mean %.2fms, max %.2fms", mean, t.peak)
        }.joined(separator: "\n")
        return initializationDetails + "\n" + stages + "\ngatedFrames: \(gatedFrames)"
    }

    init(core: OpaquePointer, models directory: URL) throws {
        self.core = core
        model = try CVCubeModel(path: directory.appendingPathComponent("cube-pose-192.mlmodelc").path, edge: 192)
        backend = "Native ANE/C++ 192 · \(model.backendDescription)"
        initializationDetails = "Lower-half ROI, aspect-fitted with black padding to 192×192; direct Accelerate -> Core ML -> C++17 fit.\n\(model.diagnostics)"
        let pixels = edge * edge
        bgraScratch = [UInt8](repeating: 0, count: pixels * 4)
        gateReference = [UInt8](repeating: 0, count: pixels * 4)
        planeB = [UInt8](repeating: 0, count: pixels)
        planeG = [UInt8](repeating: 0, count: pixels)
        planeR = [UInt8](repeating: 0, count: pixels)
        planeA = [UInt8](repeating: 0, count: pixels)
    }

    func reset() {
        lastNeuralMs = -Double.infinity
        lastUsable = false
        lastRegion = nil
    }

    func startSolve() {
        reset()
        timings.removeAll(keepingCapacity: true)
        poseCalls = 0
        gatedFrames = 0
        fitTotalMs = 0
        fitMaxMs = 0
    }

    func observe(_ pixelBuffer: CVPixelBuffer, frame: Int, tMs: Double) throws {
        let cropStart = ProcessInfo.processInfo.systemUptime
        let region = try prepareBGRA(pixelBuffer)
        let cropMs = (ProcessInfo.processInfo.systemUptime - cropStart) * 1000
        record("crop", cropMs)

        if lastUsable && tMs >= lastNeuralMs && (tMs - lastNeuralMs) < 200.0 && !frameChanged(region) {
            gatedFrames += 1
            return
        }

        let mlStart = ProcessInfo.processInfo.systemUptime
        try packPlanarRGB()
        let tensor = try model.predictWithCurrentInput()
        let mlMs = (ProcessInfo.processInfo.systemUptime - mlStart) * 1000
        record("ML + tensor", mlMs)
        poseCalls += 1
        lastNeuralMs = tMs
        bgraScratch.withUnsafeBytes { src in
            gateReference.withUnsafeMutableBytes { dst in
                _ = memcpy(dst.baseAddress!, src.baseAddress!, src.count)
            }
        }

        guard tensor.dims.count == 3, tensor.dims[0].intValue == 1, tensor.dims[1].intValue == 16 else {
            throw visionError("Unexpected pose model output shape.")
        }
        let anchors = tensor.dims[2].int32Value
        let fitStart = ProcessInfo.processInfo.systemUptime
        let usable = cube_core_observe_neural(core, tensor.floatBytes, anchors, Int32(frame), tMs)
        let fitMs = (ProcessInfo.processInfo.systemUptime - fitStart) * 1000
        record("C++ fit", fitMs)
        fitTotalMs += fitMs
        fitMaxMs = max(fitMaxMs, fitMs)
        lastUsable = usable
    }

    private func prepareBGRA(_ buffer: CVPixelBuffer) throws -> GuidedRegion {
        guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else {
            throw visionError("The camera did not produce a readable BGRA frame.")
        }
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw visionError("Missing camera pixels.") }
        let region = GuidedRegion(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
        if lastRegion != region {
            bgraScratch.withUnsafeMutableBytes { ptr in
                memset(ptr.baseAddress!, 0, ptr.count)
            }
            lastRegion = region
        }
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        var source = vImage_Buffer(
            data: base.advanced(by: region.y * stride + region.x * 4),
            height: vImagePixelCount(region.height),
            width: vImagePixelCount(region.width),
            rowBytes: stride
        )
        let status: vImage_Error = bgraScratch.withUnsafeMutableBytes { dstBytes in
            var dest = vImage_Buffer(
                data: dstBytes.baseAddress!.advanced(by: (region.padY * edge + region.padX) * 4),
                height: vImagePixelCount(region.fittedHeight),
                width: vImagePixelCount(region.fittedWidth),
                rowBytes: edge * 4
            )
            return vImageScale_ARGB8888(&source, &dest, nil, vImage_Flags(kvImageNoFlags))
        }
        guard status == kvImageNoError else {
            throw visionError("Could not resize the camera frame.")
        }
        return region
    }

    private func packPlanarRGB() throws {
        let pixels = edge * edge
        let inputPtr = model.inputFloatPointer
        let err: vImage_Error = bgraScratch.withUnsafeMutableBytes { bgraBytes in
            planeB.withUnsafeMutableBytes { bBytes in
                planeG.withUnsafeMutableBytes { gBytes in
                    planeR.withUnsafeMutableBytes { rBytes in
                        planeA.withUnsafeMutableBytes { aBytes in
                            var src = vImage_Buffer(data: bgraBytes.baseAddress!,
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge * 4)
                            var vB = vImage_Buffer(data: bBytes.baseAddress!,
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge)
                            var vG = vImage_Buffer(data: gBytes.baseAddress!,
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge)
                            var vR = vImage_Buffer(data: rBytes.baseAddress!,
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge)
                            var vA = vImage_Buffer(data: aBytes.baseAddress!,
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge)
                            // BGRA bytes [B, G, R, A] map into (A->B, R->G, G->R, B->A).
                            let s1 = vImageConvert_ARGB8888toPlanar8(&src, &vB, &vG, &vR, &vA, vImage_Flags(kvImageNoFlags))
                            guard s1 == kvImageNoError else { return s1 }
                            var fR = vImage_Buffer(data: inputPtr,
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge * MemoryLayout<Float>.size)
                            var fG = vImage_Buffer(data: inputPtr.advanced(by: pixels),
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge * MemoryLayout<Float>.size)
                            var fB = vImage_Buffer(data: inputPtr.advanced(by: 2 * pixels),
                                height: vImagePixelCount(edge), width: vImagePixelCount(edge), rowBytes: edge * MemoryLayout<Float>.size)
                            let sR = vImageConvert_Planar8toPlanarF(&vR, &fR, 1.0, 0.0, vImage_Flags(kvImageNoFlags))
                            guard sR == kvImageNoError else { return sR }
                            let sG = vImageConvert_Planar8toPlanarF(&vG, &fG, 1.0, 0.0, vImage_Flags(kvImageNoFlags))
                            guard sG == kvImageNoError else { return sG }
                            return vImageConvert_Planar8toPlanarF(&vB, &fB, 1.0, 0.0, vImage_Flags(kvImageNoFlags))
                        }
                    }
                }
            }
        }
        guard err == kvImageNoError else {
            throw visionError("Could not normalize planar RGB model input.")
        }
    }

    private func frameChanged(_ region: GuidedRegion) -> Bool {
        var total = 0
        let xStart = max(1, region.padX)
        let xEnd = min(edge, region.padX + region.fittedWidth)
        let yStart = max(1, region.padY)
        let yEnd = min(edge, region.padY + region.fittedHeight)
        for y in stride(from: yStart, to: yEnd, by: 3) {
            for x in stride(from: xStart, to: xEnd, by: 3) {
                let p = 4 * (y * edge + x)
                for c in 0..<3 {
                    let delta = abs(Int(bgraScratch[p + c]) - Int(gateReference[p + c]))
                    if delta > 4 { return true }
                    total += delta
                }
            }
        }
        return Double(total) > 64.0 * 64.0 * 3.0 * 0.75
    }

    private func record(_ name: String, _ ms: Double) {
        var t = timings[name] ?? Timing()
        t.count += 1; t.total += ms; t.peak = max(t.peak, ms)
        timings[name] = t
    }
}
