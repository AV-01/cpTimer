#pragma once

#include "CubeEngine.hpp"
#include "CubeVisionFit.hpp"

#include <atomic>
#include <optional>
#include <string>
#include <vector>

namespace cube {

struct DecodedMove {
  Move move;
  double tMs = 0;
  int rot = 0;
  bool hasShown = false;
  bool hideShown = false;  // shown === null in TS
  Move shown{};
};

struct LastLayerFitInfo {
  int from = 0;
  int view = 0;
  std::string oll;
  std::string pll;
  std::vector<Move> shown;
  std::vector<double> shownTimes;
};

struct DecodeOutput {
  std::vector<DecodedMove> moves;
  std::vector<FaceletArray> states;
  bool solved = false;
  std::vector<std::string> log;
  double score = 0;
  bool hasLastLayer = false;
  LastLayerFitInfo lastLayer{};
};

struct DecodeOptions {
  int beam = 600;
  double moveCost = 1.5;
  double reorientCost = 3.0;
  int stride = 1;
  bool soft = false;
  double faceFloor = 1e9;
  bool macros = true;
  int reorientTop = -1;  // -1 -> beam
  double motionWeight = 0.0;
  double motionFloor = 0.02;
  double motionPrior = 0.2;
  int motionWindow = 2;
  double motionDrop = 0.5;
  double indirectCost = 0.25;
  double sameFaceGapMs = 0.0;
  double minTurnGapMs = 0.0;
  bool poseOrientations = false;
  double wasteCost = 0.0;
  double runWindowMs = 1000.0;
};

struct RealVideoOptions : DecodeOptions {
  RealVideoOptions() {
    sameFaceGapMs = 250.0;
    minTurnGapMs = 60.0;
    wasteCost = 1.5;
    macros = false;
    reorientCost = 1.0;
    motionWeight = 1.5;
  }
  int em = 2;
  bool hasEm = false;
  bool lastLayer = true;
  bool hasStartMs = false;
  double startMs = 0;
  bool hasStopMs = false;
  double stopMs = 0;
};

struct TimelineMove {
  Move move;
  double tMs = 0;
  bool rotation = false;
};

// Converts a simultaneous inferred regrip and outer turn to one wide turn
// when their exact composition and the intervening observations permit it.
std::optional<Move> observedWideTurn(Move rotation, Move face, double rotationMs, double turnMs,
                                     const std::vector<FrameObservation>& observations,
                                     bool povOnlyGap = false);

struct FinishEvidenceResult {
  bool confirmed = false;
  int confirmations = 0;
  bool hasFirstMs = false;
  double firstMs = 0;
  bool hasLastMs = false;
  double lastMs = 0;
  int contradictions = 0;
};

struct ReconstructionResult {
  bool ok = false;
  std::string reason;  // verified, finish-not-observed, unsolved-state-not-observed, replay-not-solved, last-turn-not-observed, decoder-error
  std::string error;
  std::vector<TimelineMove> moves;
  std::vector<FaceletArray> states;
  std::string finishPenalty;  // "", "OK", "+2", "DNF"
  FinishEvidenceResult finish{};
  int decodedMoves = 0;
  int rotations = 0;
  double score = 0;
  std::vector<std::string> log;
};

std::vector<FrameObservation> withOrientationTrack(const std::vector<FrameObservation>& observations);

DecodeOutput decodeObservations(const std::vector<FrameObservation>& observations,
                                const std::string& scramble,
                                const DecodeOptions& opts,
                                const std::atomic<bool>* cancel = nullptr);

DecodeOutput decodeFastVideo(const std::vector<FrameObservation>& observations,
                             const std::string& scramble,
                             const RealVideoOptions& opts,
                             const std::atomic<bool>* cancel = nullptr);

DecodeOutput decodeRealVideo(const std::vector<FrameObservation>& observations,
                             const std::string& scramble,
                             const RealVideoOptions& opts,
                             const std::atomic<bool>* cancel = nullptr);

FinishEvidenceResult checkFinishEvidence(const std::vector<FrameObservation>& observations,
                                         double stopMs,
                                         const FaceletArray* previousState = nullptr,
                                         double lastTurnMs = 0.0);

std::vector<std::pair<double, double>> computeMissingRanges(const std::vector<FrameObservation>& observations,
                                                            double stopMs);

ReconstructionResult reconstructSolve(const std::vector<FrameObservation>& observations,
                                      const std::string& scramble,
                                      double stopMs,
                                      const std::string& topFace,
                                      const std::string& frontFace,
                                      bool standardMode,
                                      int beam = 80,
                                      const std::atomic<bool>* cancel = nullptr);

}  // namespace cube
