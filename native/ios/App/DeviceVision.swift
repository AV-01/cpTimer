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

private struct CropSpec: Equatable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let scale: Double
    let fittedWidth: Int
    let fittedHeight: Int
    let padX: Int
    let padY: Int

    init(x: Int, y: Int, width: Int, height: Int, edge: Int = GuidedRegion.modelEdge) {
        self.x = x
        self.y = y
        self.width = max(1, width)
        self.height = max(1, height)
        let s = min(Double(edge) / Double(self.width), Double(edge) / Double(self.height))
        scale = s
        fittedWidth = max(1, Int((Double(self.width) * s).rounded()))
        fittedHeight = max(1, Int((Double(self.height) * s).rounded()))
        padX = (edge - fittedWidth) / 2
        padY = (edge - fittedHeight) / 2
    }
}

private func visionError(_ message: String) -> NSError {
    NSError(domain: "CubeVision.Vision", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

/// Pure native vision processor: dynamic cube-tracked Accelerate vImage crop/normalize
/// straight into Core ML's reusable tensor, ANE-eligible mixed-fp16 inference, and direct C++ pose fit.
final class DeviceVision: @unchecked Sendable {
    private let core: OpaquePointer
    private let model: CVCubeModel
    let backend: String
    private let initializationDetails: String

    private struct Timing { var count = 0; var total = 0.0; var peak = 0.0 }
    private var timings: [String: Timing] = [:]
    private(set) var poseCalls = 0
    private(set) var wideFrames = 0
    private(set) var tightFrames = 0
    private(set) var fitTotalMs = 0.0
    private(set) var fitMaxMs = 0.0

    private let edge = GuidedRegion.modelEdge
    private var bgraScratch: [UInt8]
    private var planeB: [UInt8]
    private var planeG: [UInt8]
    private var planeR: [UInt8]
    private var planeA: [UInt8]
    private var lastPadSpec: (Int, Int, Int, Int)?
    private var trackedROI: CGRect?
    private var consecutiveMisses = 0

    var diagnostics: String {
        let stages = ["crop", "ML + tensor", "C++ fit"].map { name -> String in
            let t = timings[name] ?? Timing()
            let mean: Double = t.count == 0 ? 0 : t.total / Double(t.count)
            return "\(name): \(t.count), " + String(format: "mean %.2fms, max %.2fms", mean, t.peak)
        }.joined(separator: "\n")
        return initializationDetails + "\n" + stages + "\nwideFrames: \(wideFrames), tightFrames: \(tightFrames)"
    }

    init(core: OpaquePointer, models directory: URL) throws {
        self.core = core
        model = try CVCubeModel(path: directory.appendingPathComponent("cube-pose-192.mlmodelc").path, edge: 192)
        backend = "Native ANE/C++ 192 · \(model.backendDescription)"
        initializationDetails = "Lower-half acquisition + dynamic pose-tracked tight 192×192 crop; direct Accelerate -> Core ML -> C++17 fit.\n\(model.diagnostics)"
        let pixels = edge * edge
        bgraScratch = [UInt8](repeating: 0, count: pixels * 4)
        planeB = [UInt8](repeating: 0, count: pixels)
        planeG = [UInt8](repeating: 0, count: pixels)
        planeR = [UInt8](repeating: 0, count: pixels)
        planeA = [UInt8](repeating: 0, count: pixels)
    }

    func reset() {
        trackedROI = nil
        consecutiveMisses = 0
        lastPadSpec = nil
    }

    func startSolve() {
        reset()
        timings.removeAll(keepingCapacity: true)
        poseCalls = 0
        wideFrames = 0
        tightFrames = 0
        fitTotalMs = 0
        fitMaxMs = 0
    }

    func observe(_ pixelBuffer: CVPixelBuffer, frame: Int, tMs: Double) throws {
        guard CVPixelBufferGetPixelFormatType(pixelBuffer) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly) == kCVReturnSuccess else {
            throw visionError("The camera did not produce a readable BGRA frame.")
        }
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else {
            throw visionError("Missing camera pixels.")
        }
        let frameW = CVPixelBufferGetWidth(pixelBuffer)
        let frameH = CVPixelBufferGetHeight(pixelBuffer)
        let stride = CVPixelBufferGetBytesPerRow(pixelBuffer)

        let wasWide = (trackedROI == nil)
        let crop1 = activeCrop(width: frameW, height: frameH)
        let (usable1, box1) = try inferLocked(base: base, stride: stride, crop: crop1, frame: frame, tMs: tMs)
        let nextROI = updateTracking(box: box1, usable: usable1, wasWide: wasWide, frameW: frameW, frameH: frameH)

        // If the wide lower-half acquisition localized >= 4 cube features but was too
        // zoomed out for a full fit, immediately re-run once tightly cropped around it.
        if wasWide && !usable1, let nextROI {
            let crop2 = CropSpec(
                x: Int(nextROI.origin.x), y: Int(nextROI.origin.y),
                width: Int(nextROI.size.width), height: Int(nextROI.size.height), edge: edge)
            let (usable2, box2) = try inferLocked(base: base, stride: stride, crop: crop2, frame: frame, tMs: tMs)
            _ = updateTracking(box: box2, usable: usable2, wasWide: false, frameW: frameW, frameH: frameH)
        }
    }

    private func activeCrop(width: Int, height: Int) -> CropSpec {
        if let roi = trackedROI {
            let x = max(0, min(width - 1, Int(roi.origin.x)))
            let y = max(0, min(height - 1, Int(roi.origin.y)))
            let w = max(1, min(width - x, Int(roi.size.width)))
            let h = max(1, min(height - y, Int(roi.size.height)))
            return CropSpec(x: x, y: y, width: w, height: h, edge: edge)
        }
        let guide = GuidedRegion(width: width, height: height)
        return CropSpec(x: guide.x, y: guide.y, width: guide.width, height: guide.height, edge: edge)
    }

    private func inferLocked(base: UnsafeMutableRawPointer, stride: Int, crop: CropSpec,
                             frame: Int, tMs: Double) throws -> (Bool, CubeTrackedBoxC) {
        if trackedROI == nil { wideFrames += 1 } else { tightFrames += 1 }

        let cropStart = ProcessInfo.processInfo.systemUptime
        try prepareBGRA(base: base, stride: stride, crop: crop)
        let cropMs = (ProcessInfo.processInfo.systemUptime - cropStart) * 1000
        record("crop", cropMs)

        let mlStart = ProcessInfo.processInfo.systemUptime
        try packPlanarRGB()
        let tensor = try model.predictWithCurrentInput()
        let mlMs = (ProcessInfo.processInfo.systemUptime - mlStart) * 1000
        record("ML + tensor", mlMs)
        poseCalls += 1

        guard tensor.dims.count == 3, tensor.dims[0].intValue == 1, tensor.dims[1].intValue == 16 else {
            throw visionError("Unexpected pose model output shape.")
        }
        let anchors = tensor.dims[2].int32Value
        let fitStart = ProcessInfo.processInfo.systemUptime
        var box = CubeTrackedBoxC(valid: false, minX: 0, minY: 0, maxX: 0, maxY: 0, featureCount: 0)
        let usable = cube_core_observe_neural_cropped(
            core, tensor.floatBytes, anchors, Int32(frame), tMs,
            Double(crop.x), Double(crop.y), crop.scale, Double(crop.padX), Double(crop.padY), &box)
        let fitMs = (ProcessInfo.processInfo.systemUptime - fitStart) * 1000
        record("C++ fit", fitMs)
        fitTotalMs += fitMs
        fitMaxMs = max(fitMaxMs, fitMs)
        return (usable, box)
    }

    private func updateTracking(box: CubeTrackedBoxC, usable: Bool, wasWide: Bool,
                                frameW: Int, frameH: Int) -> CGRect? {
        guard box.valid else {
            consecutiveMisses += 1
            if !wasWide && consecutiveMisses >= 2 {
                trackedROI = nil
                consecutiveMisses = 0
            }
            return nil
        }
        consecutiveMisses = 0
        let bw = max(16.0, box.maxX - box.minX)
        let bh = max(16.0, box.maxY - box.minY)
        let margin = usable ? 1.65 : 2.05
        let minSide = max(220.0, Double(min(frameW, frameH)) * 0.34)
        let maxSide = Double(min(frameW, frameH))
        let side = Int(min(maxSide, max(minSide, max(bw, bh) * margin)).rounded())
        let cx = (box.minX + box.maxX) * 0.5
        let cy = (box.minY + box.maxY) * 0.5
        let rx = Int(max(0.0, min(Double(frameW - side), (cx - Double(side) * 0.5).rounded())))
        let ry = Int(max(0.0, min(Double(frameH - side), (cy - Double(side) * 0.5).rounded())))
        let roi = CGRect(x: rx, y: ry, width: side, height: side)
        trackedROI = roi
        return roi
    }

    private func prepareBGRA(base: UnsafeMutableRawPointer, stride: Int, crop: CropSpec) throws {
        let padTuple = (crop.padX, crop.padY, crop.fittedWidth, crop.fittedHeight)
        let samePad = lastPadSpec.map { $0 == padTuple } ?? false
        if !samePad {
            bgraScratch.withUnsafeMutableBytes { ptr in
                memset(ptr.baseAddress!, 0, ptr.count)
            }
            lastPadSpec = padTuple
        }
        var source = vImage_Buffer(
            data: base.advanced(by: crop.y * stride + crop.x * 4),
            height: vImagePixelCount(crop.height),
            width: vImagePixelCount(crop.width),
            rowBytes: stride
        )
        let status: vImage_Error = bgraScratch.withUnsafeMutableBytes { dstBytes in
            var dest = vImage_Buffer(
                data: dstBytes.baseAddress!.advanced(by: (crop.padY * edge + crop.padX) * 4),
                height: vImagePixelCount(crop.fittedHeight),
                width: vImagePixelCount(crop.fittedWidth),
                rowBytes: edge * 4
            )
            return vImageScale_ARGB8888(&source, &dest, nil, vImage_Flags(kvImageNoFlags))
        }
        guard status == kvImageNoError else {
            throw visionError("Could not resize the camera frame.")
        }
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
