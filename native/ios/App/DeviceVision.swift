import Accelerate
import CoreVideo
import Foundation
import JavaScriptCore

/// Matches the 70%-width guide in the square, centered aspect-fill preview.
struct GuidedRegion: Equatable {
    static let fraction = 0.70
    static let modelEdge = 192
    let x: Int
    let y: Int
    let side: Int

    init(width: Int, height: Int) {
        // Exact integer arithmetic avoids 0.7 * 720 becoming 503.999... on
        // Intel and cropping one less pixel than the guide contract.
        side = max(1, min(width, height) * 7 / 10)
        x = (width - side) / 2
        y = (height - side) / 2
    }
}

final class DeviceVision {
    private unowned let context: JSContext
    private let core: JSValue
    private let model: CVCubeModel
    let backend: String
    private let initializationDetails: String
    private var timings: [Int: Timing] = [:]

    private struct Timing {
        var count = 0
        var totalMs = 0.0
        var peakMs = 0.0
    }

    var diagnostics: String {
        let predictions = [GuidedRegion.modelEdge].compactMap { edge -> String? in
            guard let timing = timings[edge], timing.count > 0 else { return nil }
            return String(format: "%dpx: %d predictions, mean %.2fms, max %.2fms",
                edge, timing.count, timing.totalMs / Double(timing.count), timing.peakMs)
        }.joined(separator: "\n")
        return initializationDetails + "\n" + predictions
    }

    private var packed = NSMutableData()
    private var scaled = NSMutableData()
    private var pixels: JSValue?

    init(context: JSContext, models directory: URL) throws {
        guard let core = context.objectForKeyedSubscript("CubeCore"), core.isObject else {
            throw Self.error("The reconstruction core was not loaded.")
        }
        self.context = context
        self.core = core
        let edge = GuidedRegion.modelEdge
        model = try CVCubeModel(path: directory.appendingPathComponent("cube-pose-\(edge).mlmodelc").path, edge: edge)
        backend = "Guided square · \(edge)px pose · detector off · \(model.backendDescription)"
        initializationDetails = "ROI: centered 70% of the short frame dimension, resized to \(edge)×\(edge); no detector model.\n\(model.diagnostics)"
        let predict: @convention(block) (JSValue, Int32) -> JSValue? = { [weak self] input, edge in
            guard let self else { return nil }
            do { return try self.run(input, edge: Int(edge)) }
            catch {
                self.context.exception = JSValue(newErrorFromMessage: error.localizedDescription, in: self.context)
                return nil
            }
        }
        context.setObject(predict, forKeyedSubscript: "__runCubeModel" as NSString)
    }

    func observe(_ pixelBuffer: CVPixelBuffer, frame: Int, tMs: Double) throws {
        guard CVPixelBufferGetPixelFormatType(pixelBuffer) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly) == kCVReturnSuccess else {
            throw Self.error("The camera did not produce a readable BGRA frame.")
        }
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { throw Self.error("Missing camera pixels.") }
        let region = GuidedRegion(width: CVPixelBufferGetWidth(pixelBuffer), height: CVPixelBufferGetHeight(pixelBuffer))
        let width = GuidedRegion.modelEdge, height = GuidedRegion.modelEdge
        let length = width * height * 4
        if packed.length != length {
            packed = NSMutableData(length: length)!
            let owner = Unmanaged.passRetained(packed).toOpaque()
            let object = JSObjectMakeTypedArrayWithBytesNoCopy(context.jsGlobalContextRef, kJSTypedArrayTypeUint8ClampedArray,
                packed.mutableBytes, length, { _, owner in
                    if let owner { Unmanaged<NSMutableData>.fromOpaque(owner).release() }
                }, owner, nil)
            guard let object, let view = JSValue(jsValueRef: object, in: context) else {
                throw Self.error("JavaScriptCore could not map the camera buffer.")
            }
            pixels = view
        }
        let stride = CVPixelBufferGetBytesPerRow(pixelBuffer)
        var source = vImage_Buffer(data: base.advanced(by: region.y * stride + region.x * 4),
            height: vImagePixelCount(region.side), width: vImagePixelCount(region.side), rowBytes: stride)
        var rgb = vImage_Buffer(data: packed.mutableBytes, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: width * 4)
        if width != region.side {
            if scaled.length != length { scaled.length = length }
            var destination = vImage_Buffer(data: scaled.mutableBytes, height: rgb.height, width: rgb.width, rowBytes: rgb.rowBytes)
            guard vImageScale_ARGB8888(&source, &destination, nil, vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
                throw Self.error("Could not resize the camera frame.")
            }
            source = destination
        }
        guard vImagePermuteChannels_ARGB8888(&source, &rgb, [2, 1, 0, 3], vImage_Flags(kvImageNoFlags)) == kvImageNoError,
              let pixels else { throw Self.error("Could not convert the camera frame to RGBA.") }
        context.exception = nil
        _ = core.invokeMethod("observe", withArguments: [pixels, width, height, frame, tMs])
        if let exception = context.exception { throw Self.error(exception.toString() ?? "Cube pose fitting failed.") }
    }

    private func run(_ input: JSValue, edge: Int) throws -> JSValue {
        let js = context.jsGlobalContextRef
        guard edge == GuidedRegion.modelEdge, let object = input.jsValueRef,
              JSValueGetTypedArrayType(js, object, nil) == kJSTypedArrayTypeFloat32Array else {
            throw Self.error("Invalid cube model input.")
        }
        let byteCount = JSObjectGetTypedArrayByteLength(js, object, nil)
        guard let bytes = JSObjectGetTypedArrayBytesPtr(js, object, nil) else { throw Self.error("Missing model input bytes.") }
        let started = ProcessInfo.processInfo.systemUptime
        let result = try model.run(bytes: bytes, count: UInt(byteCount))
        let elapsedMs = (ProcessInfo.processInfo.systemUptime - started) * 1_000
        var timing = timings[edge] ?? Timing()
        timing.count += 1
        timing.totalMs += elapsedMs
        timing.peakMs = max(timing.peakMs, elapsedMs)
        timings[edge] = timing
        let length = result.data.count
        guard length.isMultiple(of: MemoryLayout<Float>.size),
              let array = JSObjectMakeTypedArray(js, kJSTypedArrayTypeFloat32Array, length / MemoryLayout<Float>.size, nil),
              let destination = JSObjectGetTypedArrayBytesPtr(js, array, nil) else { throw Self.error("Invalid model output.") }
        result.data.copyBytes(to: destination.assumingMemoryBound(to: UInt8.self), count: length)
        guard let value = JSValue(jsValueRef: array, in: context),
              let output = JSValue(newObjectIn: context) else { throw Self.error("Could not map the model output.") }
        output.setObject(value, forKeyedSubscript: "data" as NSString)
        output.setObject(result.dims, forKeyedSubscript: "dims" as NSString)
        return output
    }

    private static func error(_ message: String) -> NSError {
        NSError(domain: "CubeVision.Vision", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
