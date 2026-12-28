#include "CubeCoach.hpp"
#include "CubeDecoder.hpp"
#include "CubeEngine.hpp"
#include "CubeVisionFit.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace {

constexpr int POSE_EDGE = 256;
constexpr double MODEL_CROP_SIDE = 288.0;

template <typename T>
bool readExact(std::istream& in, T& value) {
  return static_cast<bool>(in.read(reinterpret_cast<char*>(&value), sizeof(T)));
}

std::string jsonEscape(const std::string& input) {
  std::ostringstream os;
  for (unsigned char ch : input) {
    switch (ch) {
      case '\\': os << "\\\\"; break;
      case '"': os << "\\\""; break;
      case '\n': os << "\\n"; break;
      case '\r': os << "\\r"; break;
      case '\t': os << "\\t"; break;
      default:
        if (ch < 0x20) os << ' ';
        else os << static_cast<char>(ch);
    }
  }
  return os.str();
}

void printError(const std::string& message) {
  std::cout << "{\"ok\":false,\"solved\":false,\"reason\":\"" << jsonEscape(message) << "\"}\n";
}

}  // namespace

// Binary stdin format (little-endian):
//   uint32_t frameCount
//   Repeat frameCount times:
//     int32_t  frame
//     double   tMs
//     int32_t  anchors   (0 => cube not found on this frame)
//     double   cropX, cropY, cropScale, padX, padY
//     float[16 * anchors] raw pose output (layout [1, 16, anchors])
//
// CLI args:
//   cptimer_cloud <scramble> <stopMs> <topFace> <frontFace> [beam]
int main(int argc, char** argv) {
  if (argc < 5) {
    printError("Usage: cptimer_cloud <scramble> <stopMs> <topFace> <frontFace> [beam]");
    return 2;
  }

  const std::string scramble = argv[1];
  const double stopMs = std::stod(argv[2]);
  const std::string topFace = argv[3];
  const std::string frontFace = argv[4];
  const int beam = argc >= 6 ? std::max(20, std::stoi(argv[5])) : 80;

  (void)cube::engineTables();

  uint32_t frameCount = 0;
  if (!readExact(std::cin, frameCount) || frameCount > 20000) {
    printError("Invalid frame count header.");
    return 2;
  }

  auto fitStart = std::chrono::steady_clock::now();
  cube::ModelObservationTracker tracker;
  std::vector<cube::FrameObservation> observations;
  observations.reserve(frameCount);

  int fittedFrames = 0;
  const double s288 = MODEL_CROP_SIDE / static_cast<double>(POSE_EDGE);
  std::vector<float> raw;

  for (uint32_t i = 0; i < frameCount; ++i) {
    int32_t frame = 0;
    double tMs = 0.0;
    int32_t anchors = 0;
    double cropX = 0.0, cropY = 0.0, cropScale = 1.0, padX = 0.0, padY = 0.0;
    if (!readExact(std::cin, frame) || !readExact(std::cin, tMs) ||
        !readExact(std::cin, anchors) || !readExact(std::cin, cropX) ||
        !readExact(std::cin, cropY) || !readExact(std::cin, cropScale) ||
        !readExact(std::cin, padX) || !readExact(std::cin, padY)) {
      printError("Truncated observation header.");
      return 2;
    }

    cube::FrameObservation obs{};
    obs.frame = frame;
    obs.tMs = tMs;

    if (anchors <= 0 || !(cropScale > 0.0)) {
      tracker.reset();
      observations.push_back(std::move(obs));
      continue;
    }
    if (anchors > 10000) {
      printError("Anchor count exceeds limit.");
      return 2;
    }

    raw.resize(static_cast<std::size_t>(16) * static_cast<std::size_t>(anchors));
    if (!std::cin.read(reinterpret_cast<char*>(raw.data()),
                       static_cast<std::streamsize>(raw.size() * sizeof(float)))) {
      printError("Truncated pose tensor payload.");
      return 2;
    }

    std::vector<cube::StickerPoint> points;
    std::vector<cube::GridLandmark> landmarks;
    cube::readPoseOutput(raw.data(), anchors, POSE_EDGE, POSE_EDGE, points, landmarks);
    for (auto& p : points) { p.x *= s288; p.y *= s288; }
    for (auto& l : landmarks) { l.x *= s288; l.y *= s288; }

    tracker.process(
        frame, tMs, true, points, landmarks,
        {cropX, cropY, cropScale * s288, padX * s288, padY * s288}, obs);
    if (obs.cubeFound) ++fittedFrames;
    observations.push_back(std::move(obs));
  }
  auto fitEnd = std::chrono::steady_clock::now();
  const double fitMs = std::chrono::duration<double, std::milli>(fitEnd - fitStart).count();

  auto searchStart = std::chrono::steady_clock::now();
  bool usedStandard = false;
  auto rec = cube::reconstructSolve(
      observations, scramble, stopMs, topFace, frontFace, /*standardMode=*/false, beam, nullptr);
  if (!rec.ok) {
    usedStandard = true;
    rec = cube::reconstructSolve(
        observations, scramble, stopMs, topFace, frontFace, /*standardMode=*/true, beam, nullptr);
  }
  auto searchEnd = std::chrono::steady_clock::now();
  const double searchMs = std::chrono::duration<double, std::milli>(searchEnd - searchStart).count();

  std::cout << "{\"ok\":true,\"solved\":" << (rec.ok ? "true" : "false")
            << ",\"standardMode\":" << (usedStandard ? "true" : "false")
            << ",\"reason\":\"" << jsonEscape(rec.reason) << "\""
            << ",\"fittedFrames\":" << fittedFrames
            << ",\"totalFrames\":" << frameCount
            << ",\"decodedMoves\":" << rec.decodedMoves
            << ",\"score\":" << rec.score
            << ",\"fitMs\":" << fitMs
            << ",\"searchMs\":" << searchMs
            << ",\"log\":[";
  const size_t logStart = rec.log.size() > 12 ? rec.log.size() - 12 : 0;
  for (size_t i = logStart; i < rec.log.size(); ++i) {
    if (i > logStart) std::cout << ',';
    std::cout << '"' << jsonEscape(rec.log[i]) << '"';
  }
  std::cout << "],\"report\":";
  if (rec.ok) {
    auto report = cube::summarizeSolve(scramble, stopMs, rec, nullptr);
    std::cout << cube::coreReportToJson(report);
  } else {
    std::cout << "null";
  }
  std::cout << "}\n";
  return 0;
}
