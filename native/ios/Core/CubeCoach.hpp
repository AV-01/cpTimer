#pragma once

#include "CubeDecoder.hpp"
#include "CubeEngine.hpp"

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

struct CoreReportData {
  bool valid = false;
  std::vector<std::string> states;
  std::vector<ReportMove> moves;
  std::vector<ReportPhase> phases;
  std::vector<CoachTip> tips;
  double totalMs = 0;
  std::string penalty;  // empty if null
};

CoreReportData summarizeSolve(const std::string& scramble, double totalMs,
                              const ReconstructionResult& result);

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
