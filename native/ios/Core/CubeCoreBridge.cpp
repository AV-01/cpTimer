#include "CubeCoreBridge.h"

#include "CubeCoach.hpp"
#include "CubeDecoder.hpp"
#include "CubeEngine.hpp"
#include "CubeVisionFit.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <sstream>
#include <string>
#include <vector>

struct CubeCoreHandle {
  cube::ModelObservationTracker tracker;
  std::vector<cube::FrameObservation> observations;
  std::atomic<bool> cancelled{false};
  bool hasLastAttempt = false;
  cube::ReconstructionResult lastAttempt{};
  double lastSearchMs = 0.0;
};

namespace {

char* dupString(const std::string& s) {
  char* out = static_cast<char*>(std::malloc(s.size() + 1));
  if (out) std::memcpy(out, s.c_str(), s.size() + 1);
  return out;
}

constexpr int GUIDED_EDGE = 192;
constexpr double MODEL_CROP_SIDE = 288.0;

bool obsHasUsableStickers(const cube::FrameObservation& obs) {
  if (!obs.cubeFound) return false;
  int usable = 0;
  for (int si = 0; si < 6; ++si) {
    if (!obs.sides[si].present) continue;
    int sideCount = 0;
    for (int i = 0; i < 9; ++i) {
      const auto& st = obs.sides[si].stickers[i];
      if (st.color >= 0 && st.confidence >= 0.5f) ++sideCount;
    }
    if (sideCount >= 4) return true;
    usable += sideCount;
  }
  return usable >= 4;
}

}  // namespace

extern "C" {

CubeCoreHandle* cube_core_create(void) {
  (void)cube::engineTables();
  return new CubeCoreHandle();
}

void cube_core_destroy(CubeCoreHandle* handle) {
  delete handle;
}

void cube_core_reset(CubeCoreHandle* handle) {
  if (!handle) return;
  handle->tracker.reset();
  handle->observations.clear();
  handle->cancelled.store(false, std::memory_order_release);
  handle->hasLastAttempt = false;
  handle->lastAttempt = cube::ReconstructionResult{};
  handle->lastSearchMs = 0.0;
}

void cube_core_cancel(CubeCoreHandle* handle) {
  if (!handle) return;
  handle->cancelled.store(true, std::memory_order_release);
}

void cube_core_clear_cancel(CubeCoreHandle* handle) {
  if (!handle) return;
  handle->cancelled.store(false, std::memory_order_release);
}

char* cube_core_scramble(CubeCoreHandle* /*handle*/) {
  return dupString(cube::generateRandomScramble(25));
}

char* cube_core_preview(const char* scramble) {
  if (!scramble) return dupString("");
  std::vector<cube::Move> moves;
  if (!cube::parseAlg(scramble, moves)) return dupString("");
  auto f = cube::applyMovesFacelets(cube::solvedFaceletsArray(), moves);
  return dupString(cube::faceletsToString(f));
}

bool cube_core_observe_neural_cropped(CubeCoreHandle* handle,
                                      const float* rawOutput,
                                      int32_t anchors,
                                      int32_t frame,
                                      double tMs,
                                      double cropX,
                                      double cropY,
                                      double cropScale,
                                      double padX,
                                      double padY,
                                      CubeTrackedBoxC* outBox) {
  if (outBox) *outBox = CubeTrackedBoxC{false, 0, 0, 0, 0, 0};
  if (!handle || !rawOutput || anchors <= 0 || !(cropScale > 0.0)) return false;
  std::vector<cube::StickerPoint> points;
  std::vector<cube::GridLandmark> landmarks;
  cube::readPoseOutput(rawOutput, anchors, GUIDED_EDGE, GUIDED_EDGE, points, landmarks);
  const double s288 = MODEL_CROP_SIDE / GUIDED_EDGE;
  for (auto& p : points) { p.x *= s288; p.y *= s288; }
  for (auto& l : landmarks) { l.x *= s288; l.y *= s288; }
  cube::FrameObservation obs{};
  handle->tracker.process(
      frame, tMs, true, points, landmarks,
      {cropX, cropY, cropScale * s288, padX * s288, padY * s288}, obs);

  if (outBox) {
    outBox->featureCount = static_cast<int32_t>(points.size() + landmarks.size());
    auto toSourceX = [&](double v288) { return (v288 / s288 - padX) / cropScale + cropX; };
    auto toSourceY = [&](double v288) { return (v288 / s288 - padY) / cropScale + cropY; };
    if (obs.cubeFound && obs.hasBox) {
      outBox->valid = true;
      outBox->minX = toSourceX(obs.boxMinX);
      outBox->minY = toSourceY(obs.boxMinY);
      outBox->maxX = toSourceX(obs.boxMaxX);
      outBox->maxY = toSourceY(obs.boxMaxY);
    } else if (outBox->featureCount >= 4) {
      double minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
      for (const auto& p : points) {
        double sx = toSourceX(p.x), sy = toSourceY(p.y);
        minX = std::min(minX, sx); minY = std::min(minY, sy);
        maxX = std::max(maxX, sx); maxY = std::max(maxY, sy);
      }
      for (const auto& l : landmarks) {
        double sx = toSourceX(l.x), sy = toSourceY(l.y);
        minX = std::min(minX, sx); minY = std::min(minY, sy);
        maxX = std::max(maxX, sx); maxY = std::max(maxY, sy);
      }
      outBox->valid = true;
      outBox->minX = minX;
      outBox->minY = minY;
      outBox->maxX = maxX;
      outBox->maxY = maxY;
    }
  }

  if (!handle->observations.empty() && handle->observations.back().tMs == tMs) {
    handle->observations.back() = std::move(obs);
  } else {
    handle->observations.push_back(std::move(obs));
  }
  return obsHasUsableStickers(handle->observations.back());
}

bool cube_core_observe_neural(CubeCoreHandle* handle,
                              const float* rawOutput,
                              int32_t anchors,
                              int32_t frame,
                              double tMs) {
  return cube_core_observe_neural_cropped(handle, rawOutput, anchors, frame, tMs, 0.0, 0.0, 1.0, 0.0, 0.0, nullptr);
}

bool cube_core_observe_flow(CubeCoreHandle* handle,
                            const CubeFlowFeatureC* features,
                            int32_t featureCount,
                            int32_t frame,
                            double tMs) {
  if (!handle || featureCount < 0) return false;
  const double scale = MODEL_CROP_SIDE / GUIDED_EDGE;
  std::vector<cube::StickerPoint> points;
  std::vector<cube::GridLandmark> landmarks;
  for (int32_t i = 0; i < featureCount; ++i) {
    const auto& f = features[i];
    if (!std::isfinite(f.x) || !std::isfinite(f.y) || f.x < 0 || f.y < 0 ||
        f.x >= GUIDED_EDGE || f.y >= GUIDED_EDGE || !std::isfinite(f.confidence) ||
        f.confidence < 0 || f.confidence > 1) {
      return false;
    }
    if (f.color >= 0 && f.color < 6 && f.kind < 0) {
      points.push_back({f.x * scale, f.y * scale, static_cast<int8_t>(f.color), f.confidence, false, {}});
    } else if (f.color < 0 && f.kind >= 0 && f.kind <= 2) {
      landmarks.push_back({f.x * scale, f.y * scale, f.kind, f.confidence});
    } else {
      return false;
    }
  }
  cube::FrameObservation obs{};
  handle->tracker.process(frame, tMs, true, points, landmarks, {0, 0, scale, 0, 0}, obs);
  if (!handle->observations.empty() && handle->observations.back().tMs == tMs) {
    handle->observations.back() = std::move(obs);
  } else {
    handle->observations.push_back(std::move(obs));
  }
  return obsHasUsableStickers(handle->observations.back());
}

void cube_core_begin_repair(CubeCoreHandle* handle) {
  if (handle) handle->tracker.reset();
}

void cube_core_end_repair(CubeCoreHandle* handle) {
  if (!handle) return;
  auto& obs = handle->observations;
  std::sort(obs.begin(), obs.end(), [](const auto& a, const auto& b) { return a.tMs < b.tMs; });
  obs.erase(std::unique(obs.begin(), obs.end(), [](const auto& a, const auto& b) { return a.tMs == b.tMs; }),
            obs.end());
  handle->tracker.reset();
}

int32_t cube_core_count(const CubeCoreHandle* handle) {
  return handle ? static_cast<int32_t>(handle->observations.size()) : 0;
}

double cube_core_last_t_ms(const CubeCoreHandle* handle) {
  if (!handle || handle->observations.empty()) return -1.0;
  return handle->observations.back().tMs;
}

char* cube_core_missing_ranges_json(const CubeCoreHandle* handle, double stopMs) {
  if (!handle) return dupString("[]");
  auto ranges = cube::computeMissingRanges(handle->observations, stopMs);
  std::ostringstream os;
  os << '[';
  for (size_t i = 0; i < ranges.size(); ++i) {
    if (i > 0) os << ',';
    os << '[' << ranges[i].first << ',' << ranges[i].second << ']';
  }
  os << ']';
  return dupString(os.str());
}

char* cube_core_snapshot_json(const CubeCoreHandle* handle) {
  if (!handle) return dupString("[]");
  return dupString(cube::observationSnapshotToJson(handle->observations));
}

char* cube_core_diagnostics_json(const CubeCoreHandle* handle,
                                 double stopMs,
                                 const char* profile,
                                 int32_t poseCalls,
                                 int32_t flowCalls,
                                 double fitMeanMs,
                                 double fitMaxMs) {
  if (!handle) return dupString("{}");
  return dupString(cube::diagnosticsToJson(
      handle->observations, stopMs, profile, poseCalls, flowCalls, fitMeanMs, fitMaxMs,
      handle->lastSearchMs, handle->hasLastAttempt ? &handle->lastAttempt : nullptr));
}

char* cube_core_solve_json(CubeCoreHandle* handle,
                           const char* scramble,
                           double stopMs,
                           const char* topFace,
                           const char* frontFace,
                           bool standardMode,
                           int32_t beam) {
  if (!handle || !scramble) return dupString("null");
  auto t0 = std::chrono::steady_clock::now();
  auto rec = cube::reconstructSolve(
      handle->observations, scramble, stopMs,
      topFace ? topFace : "U", frontFace ? frontFace : "F",
      standardMode, beam > 0 ? beam : 80, &handle->cancelled);
  auto t1 = std::chrono::steady_clock::now();
  handle->lastSearchMs = std::chrono::duration<double, std::milli>(t1 - t0).count();
  handle->hasLastAttempt = true;
  handle->lastAttempt = rec;
  if (!rec.ok) return dupString("null");
  auto report = cube::summarizeSolve(scramble, stopMs, rec, &handle->cancelled);
  return dupString(cube::coreReportToJson(report));
}

const char* cube_core_last_reason(const CubeCoreHandle* handle) {
  if (!handle || !handle->hasLastAttempt) return "";
  return handle->lastAttempt.reason.c_str();
}

double cube_core_last_search_ms(const CubeCoreHandle* handle) {
  return handle ? handle->lastSearchMs : 0.0;
}

bool cube_core_review_uses_suspect_move(size_t firstSuspectMove, size_t evidenceEnd) {
  // Replay starts at the scramble, so every state uses the prefix through its endpoint.
  return firstSuspectMove != 0 && firstSuspectMove <= evidenceEnd;
}

void cube_core_free_string(char* ptr) {
  std::free(ptr);
}

}  // extern "C"
