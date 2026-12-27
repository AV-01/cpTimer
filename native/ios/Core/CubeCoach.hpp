#pragma once

#include "CubeDecoder.hpp"
#include "CubeEngine.hpp"

#include <optional>
#include <string>
#include <vector>

namespace cube {

struct CoachTip {
  std::string title;
  std::string detail;
};

struct ReportPhase {
  std::string label;
  std::string caseName;
  bool hasCaseName = false;
  double durationMs = 0;
  int moveCount = 0;
  std::string algorithm;
};

struct ReportMove {
  std::string move;
  double startMs = 0;
  double endMs = 0;
};

struct ReportSamePair {
  std::string slot;
  std::vector<std::string> solvedSlots;
  std::size_t playedTurns;
  std::size_t playedRotations;
  std::size_t alternativeTurns;
  std::size_t alternativeRotations;
  std::vector<std::string> moves;
  std::vector<std::string> states;
};

struct ReportOrderLine {
  std::string first;
  std::size_t turns;
  std::size_t rotations;
  std::size_t score;
};

struct ReportPairOrder {
  std::size_t end;
  ReportOrderLine played;
  ReportOrderLine alternative;
  std::vector<std::string> moves;
  std::vector<std::string> states;
};

struct ReportDecision {
  std::size_t start;
  std::size_t end;
  std::string phase;
  std::string grade;
  std::string basis;
  std::optional<long long> loss;
  std::vector<std::string> alternativeMoves;
  std::vector<std::string> alternativeStates;
  std::optional<ReportSamePair> samePair;
  std::optional<ReportPairOrder> pairOrder;
};

struct CoreReportData {
  bool valid = false;
  std::vector<std::string> states;
  std::vector<ReportMove> moves;
  std::vector<ReportPhase> phases;
  std::vector<CoachTip> tips;
  std::vector<ReportDecision> decisions;
  double totalMs = 0;
  std::string penalty;  // empty if null
};

CoreReportData summarizeSolve(const std::string& scramble, double totalMs,
                              const ReconstructionResult& result,
                              const std::atomic<bool>* cancel = nullptr);

std::string coreReportToJson(const CoreReportData& report);
std::string diagnosticsToJson(const std::vector<FrameObservation>& observations,
                              double stopMs,
                              const char* profile,
                              int poseCalls,
                              int flowCalls,
                              double fitMeanMs,
                              double fitMaxMs,
                              double lastSearchMs,
                              const ReconstructionResult* attempt);
std::string observationSnapshotToJson(const std::vector<FrameObservation>& observations);

}  // namespace cube
