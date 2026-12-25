import Foundation

struct FlowFeature: Codable, Sendable {
    var x: Double
    var y: Double
    var confidence: Double
    var color: String?
    var kind: Int?
}

struct FlowTrack: Sendable {
    let features: [FlowFeature]
    let accepted: Bool
    let trackedFraction: Double
    let meanError: Double
}

/// Coordinates are pixels in the square RGBA input, not normalized coordinates.
final class SparseOpticalFlow {
    private struct Image {
        let width: Int
        let pixels: [Float]

        func sample(_ x: Float, _ y: Float) -> Float {
            let ix = Int(x), iy = Int(y)
            let dx = x - Float(ix), dy = y - Float(iy)
            let i = iy * width + ix
            let a = pixels[i] + dx * (pixels[i + 1] - pixels[i])
            let b = pixels[i + width] + dx * (pixels[i + width + 1] - pixels[i + width])
            return a + dy * (b - a)
        }

        func contains(_ x: Float, _ y: Float, margin: Float) -> Bool {
            x >= margin && y >= margin && x < Float(width - 1) - margin && y < Float(width - 1) - margin
        }
    }

    private struct Point {
        var feature: FlowFeature
        var anchorX: Float
        var anchorY: Float
        let seedColor: SIMD3<Float>
        var previousColor: SIMD3<Float>
    }

    private let edge: Int
    private var previous: [Image] = []
    private var points: [Point] = []
    private var seedCount = 0
    private let maxFeatures = 150
    private let minimumGradientVariance: Float = 4
    private var sampleScratch = [(Float, Float, Float)](repeating: (0, 0, 0), count: 49)

    init(edge: Int = 192) {
        self.edge = edge
    }

    func reset() {
        previous = []
        points = []
        seedCount = 0
    }

    func seed(rgba: Data, features: [FlowFeature]) {
        reset()
        guard let pyramid = makePyramid(rgba) else { return }
        previous = pyramid
        seedCount = min(features.count, maxFeatures)
        for feature in features.prefix(maxFeatures) {
            guard feature.x.isFinite, feature.y.isFinite, feature.confidence.isFinite,
                  feature.x >= 0, feature.y >= 0, feature.x < Double(edge), feature.y < Double(edge) else { continue }
            let x = Float(feature.x), y = Float(feature.y)
            guard let anchor = findAnchor(pyramid[0], x, y),
                  let color = colorPatch(rgba, x, y) else { continue }
            points.append(Point(feature: feature, anchorX: anchor.0, anchorY: anchor.1,
                                seedColor: color, previousColor: color))
        }
    }

    func track(rgba: Data) -> FlowTrack {
        guard !previous.isEmpty, let current = makePyramid(rgba) else {
            reset()
            return FlowTrack(features: [], accepted: false, trackedFraction: 0, meanError: 0)
        }
        let count = points.count
        var next: [Point] = []
        next.reserveCapacity(count)
        var totalError: Double = 0
        for var point in points {
            guard let forward = follow(previous, current, point.anchorX, point.anchorY),
                  let backward = follow(current, previous, forward.x, forward.y),
                  hypot(backward.x - point.anchorX, backward.y - point.anchorY) <= 1.5 else { continue }
            let x = Float(point.feature.x) + forward.x - point.anchorX
            let y = Float(point.feature.y) + forward.y - point.anchorY
            guard let color = colorPatch(rgba, x, y),
                  colorDistance(color, point.seedColor) <= 45,
                  colorDistance(color, point.previousColor) <= 35 else { continue }
            point.feature.confidence *= Double(max(0.9, 1 - forward.error / 255))
            point.feature.x = Double(x)
            point.feature.y = Double(y)
            point.anchorX = forward.x
            point.anchorY = forward.y
            point.previousColor = color
            totalError += Double(forward.error)
            next.append(point)
        }
        previous = current
        points = next
        let fraction = seedCount == 0 ? 0 : Double(next.count) / Double(seedCount)
        let error = next.isEmpty ? 0 : totalError / Double(next.count)
        return FlowTrack(features: next.map { $0.feature },
                         accepted: !next.isEmpty && fraction >= 0.65 && error <= 20,
                         trackedFraction: fraction, meanError: error)
    }

    private func makePyramid(_ rgba: Data) -> [Image]? {
        guard edge >= 32, edge <= 4096, rgba.count == edge * edge * 4 else { return nil }
        var gray = [Float](repeating: 0, count: edge * edge)
        rgba.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for i in 0..<gray.count {
                let j = i * 4
                gray[i] = 0.299 * Float(bytes[j]) + 0.587 * Float(bytes[j + 1]) + 0.114 * Float(bytes[j + 2])
            }
        }
        var result = [Image(width: edge, pixels: gray)]
        for _ in 1..<3 {
            let source = result[result.count - 1]
            let width = source.width / 2
            var down = [Float](repeating: 0, count: width * width)
            for y in 0..<width {
                for x in 0..<width {
                    let i = 2 * y * source.width + 2 * x
                    down[y * width + x] = (source.pixels[i] + source.pixels[i + 1] + source.pixels[i + source.width] + source.pixels[i + source.width + 1]) * 0.25
                }
            }
            result.append(Image(width: width, pixels: down))
        }
        return result
    }

    // Choose a well-conditioned corner near the sticker center; retain its offset.
    private func findAnchor(_ image: Image, _ x: Float, _ y: Float) -> (Float, Float)? {
        // The smallest eigenvalue lies between det/trace and twice that value.
        // Match the LK conditioning floor instead of discarding smooth corners.
        var best = 2 * minimumGradientVariance
        var result: (Float, Float)?
        for dy in stride(from: -12, through: 12, by: 3) {
            for dx in stride(from: -12, through: 12, by: 3) {
                let px = x + Float(dx), py = y + Float(dy)
                guard image.contains(px, py, margin: 20) else { continue }
                var xx: Float = 0, xy: Float = 0, yy: Float = 0
                for j in -3...3 {
                    for i in -3...3 {
                        let sx = px + Float(i), sy = py + Float(j)
                        let gx = (image.sample(sx + 1, sy) - image.sample(sx - 1, sy)) * 0.5
                        let gy = (image.sample(sx, sy + 1) - image.sample(sx, sy - 1)) * 0.5
                        xx += gx * gx; xy += gx * gy; yy += gy * gy
                    }
                }
                let eigen = (xx + yy - sqrt((xx - yy) * (xx - yy) + 4 * xy * xy)) / 98
                // Prefer a nearby anchor when texture strength is comparable.
                let score = eigen / (1 + Float(dx * dx + dy * dy) / 144)
                if score > best { best = score; result = (px, py) }
            }
        }
        return result
    }

    private func follow(_ from: [Image], _ to: [Image], _ x: Float, _ y: Float) -> (x: Float, y: Float, error: Float)? {
        var u: Float = 0, v: Float = 0
        var finalError: Float = 0
        for level in (0..<3).reversed() {
            if level < 2 { u *= 2; v *= 2 }
            let scale = Float(1 << level)
            let px = x / scale, py = y / scale
            let a = from[level], b = to[level]
            guard a.contains(px, py, margin: 4) else { return nil }
            var xx: Float = 0, xy: Float = 0, yy: Float = 0
            var sampleIndex = 0
            for j in -3...3 {
                for i in -3...3 {
                    let sx = px + Float(i), sy = py + Float(j)
                    let value = a.sample(sx, sy)
                    let gx = (a.sample(sx + 1, sy) - a.sample(sx - 1, sy)) * 0.5
                    let gy = (a.sample(sx, sy + 1) - a.sample(sx, sy - 1)) * 0.5
                    sampleScratch[sampleIndex] = (value, gx, gy)
                    sampleIndex += 1
                    xx += gx * gx; xy += gx * gy; yy += gy * gy
                }
            }
            let determinant = xx * yy - xy * xy
            guard determinant > 1, (xx + yy) > 0,
                  determinant / (xx + yy) >= 49 * minimumGradientVariance else { return nil }
            for _ in 0..<10 {
                guard b.contains(px + u, py + v, margin: 4) else { return nil }
                var bx: Float = 0, by: Float = 0, error: Float = 0
                var index = 0
                for j in -3...3 {
                    for i in -3...3 {
                        let s = sampleScratch[index]; index += 1
                        let difference = s.0 - b.sample(px + u + Float(i), py + v + Float(j))
                        bx += s.1 * difference; by += s.2 * difference
                        error += abs(difference)
                    }
                }
                let du = (yy * bx - xy * by) / determinant
                let dv = (xx * by - xy * bx) / determinant
                guard du.isFinite, dv.isFinite, abs(du) <= 4, abs(dv) <= 4 else { return nil }
                u += du; v += dv
                finalError = error / 49
                if du * du + dv * dv < 0.0009 { break }
            }
        }
        guard finalError <= 25 else { return nil }
        return (x + u, y + v, finalError)
    }

    private func colorPatch(_ rgba: Data, _ x: Float, _ y: Float) -> SIMD3<Float>? {
        guard x.isFinite, y.isFinite, x >= 2, y >= 2,
              x < Float(edge - 2), y < Float(edge - 2) else { return nil }
        let cx = Int(x.rounded()), cy = Int(y.rounded())
        guard cx >= 2, cy >= 2, cx + 2 < edge, cy + 2 < edge else { return nil }
        var sum = SIMD3<Float>.zero
        rgba.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for j in -2...2 {
                for i in -2...2 {
                    let index = ((cy + j) * edge + cx + i) * 4
                    for c in 0..<3 { sum[c] += Float(bytes[index + c]) }
                }
            }
        }
        return sum / 25
    }

    private func colorDistance(_ a: SIMD3<Float>, _ b: SIMD3<Float>) -> Float {
        let r = a[0] - b[0], g = a[1] - b[1], blue = a[2] - b[2]
        return sqrt((r * r + g * g + blue * blue) / 3)
    }
}
