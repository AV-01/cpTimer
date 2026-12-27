#pragma once

#include "../../../native/ios/Core/CubeEngine.hpp"

#include <cstddef>
#include <functional>
#include <optional>

namespace cfop {

enum class Repertoire { Reference, TwoLook };
enum class Stop { Finished, WorkLimit, Cancelled };

struct Options {
  int crossColor = 3;  // Cube core color index. D is yellow on the WCA scheme.
  Repertoire repertoire = Repertoire::Reference;
  std::size_t workLimit = 600000;
  std::size_t beamWidth = 8;
  std::size_t lines = 3;
  std::function<bool()> cancelled;
};

struct Counts {
  std::size_t turns = 0;
  std::size_t rotations = 0;
  std::size_t frontTurns = 0;
  std::size_t backTurns = 0;
  std::size_t baseline() const { return turns + 2 * rotations; }
  std::size_t heuristic() const { return baseline() + frontTurns + 2 * backTurns; }
};

struct Step {
  std::string phase;
  std::size_t end = 0;  // Exclusive index in the candidate's move list.
};

struct Line {
  std::vector<cube::Move> moves;
  std::vector<Step> steps;
  Counts counts;
  cube::FaceletArray finalState{};
};

struct Result {
  std::vector<Line> lines;
  Stop stop = Stop::Finished;
  std::size_t work = 0;
  std::optional<int> outerHtmCrossMinimum;
};

enum class Grade { Unclear, Good, Great, Inaccuracy, Blunder };

struct Assessment {
  Grade grade = Grade::Unclear;
  std::string_view reason = "search-incomplete";
  std::optional<long long> loss;
  std::vector<cube::Move> alternative;
};

struct SamePair {
  std::string slot;
  std::vector<std::string> solvedSlots;
  Counts played;
  Line alternative;
};

struct PairOrder {
  std::size_t end;  // Exclusive end of the played F2L continuation.
  std::string playedFirst;
  std::string alternativeFirst;
  Line played;
  Line alternative;
};

struct LastSlotSkip {
  std::string result;  // "oll-skip" or "eo-oriented"
  Counts played;
  bool playedEoDone = false;
  Line alternative;
};

struct Decision {
  std::size_t start = 0;
  std::string phase;
  cube::FaceletArray startState{};
  Counts actualSuffix;
  Result alternatives;
  std::size_t end = 0;  // Exclusive end of the actual decision.
  Assessment assessment;
  std::optional<SamePair> samePair;
  std::optional<PairOrder> pairOrder;
  std::optional<LastSlotSkip> lastSlotSkip;
};

std::string_view gradeName(Grade grade);
Counts count(const std::vector<cube::Move>& moves);
cube::CubieState validate(const cube::FaceletArray& facelets);
Result explore(const cube::FaceletArray& start, const Options& options = {});
std::vector<Decision> review(const cube::FaceletArray& start,
                             const std::vector<cube::Move>& actual,
                             const Options& options = {});

}  // namespace cfop
