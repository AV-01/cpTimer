#include "Analysis.hpp"
#include "../../../native/ios/Core/CubeCoach.hpp"
#include "../../../native/ios/Core/CubeCoreBridge.h"

#include <cstdlib>
#include <iostream>
#include <stdexcept>

namespace {

void check(bool condition, const char* message) {
  if (!condition) throw std::runtime_error(message);
}

std::vector<cube::Move> parse(std::string_view notation) {
  std::vector<cube::Move> moves;
  check(cube::parseAlg(notation, moves), "fixture parse");
  return moves;
}

cube::FaceletArray before(const std::vector<cube::Move>& solve) {
  return cube::applyMovesFacelets(cube::solvedFaceletsArray(), cube::invertAlg(solve));
}

void validateLines(const cube::FaceletArray& start, const cfop::Result& result) {
  check(!result.lines.empty(), "expected a complete line");
  for (const auto& line : result.lines) {
    const auto end = cube::applyMovesFacelets(start, line.moves);
    check(cube::isSolvedFacelets(end) && end == line.finalState, "line replay");
    const auto exact = cfop::count(line.moves);
    check(line.counts.turns == exact.turns && line.counts.rotations == exact.rotations &&
          line.counts.frontTurns == exact.frontTurns && line.counts.backTurns == exact.backTurns,
          "incremental scores agree with replayed notation");
    std::size_t cursor = 0;
    auto state = start;
    for (const auto& step : line.steps) {
      check(step.end > cursor && step.end <= line.moves.size(), "valid step range");
      const auto before = step.phase == "f2l" ? cfop::validate(state) : cube::CubieState{};
      while (cursor < step.end) state = cube::applyMoveFacelets(state, line.moves[cursor++]);
      const auto after = cfop::validate(state);
      auto view = cube::recolourCubie(after);
      if (step.phase == "f2l") {
        cube::CubieState sameFrame{};
        check(cube::reframeCubie(after, -1, before.ct(2), before.ct(3), -1, sameFrame),
              "F2L endpoint can be compared in the original frame");
        const auto oldSlots = cube::solvedSlotMask(cube::recolourCubie(before));
        const auto newSlots = cube::solvedSlotMask(sameFrame);
        check(newSlots != oldSlots && (newSlots & oldSlots) == oldSlots,
              "F2L preserves the identities of solved slots after a yaw");
      }
      if (step.phase == "cross" || step.phase == "f2l") check(cube::crossDone(view), "cross retained");
      if (step.phase == "oll" || step.phase == "ocll") check(cube::f2lDone(view) && cube::ollDone(view), "OLL goal");
      if (step.phase == "pll" || step.phase == "epll") check(cube::pllDone(view), "PLL goal");
    }
    check(cursor == line.moves.size(), "steps cover all moves");
  }
}

}  // namespace

int main() {
  try {
    cube::FrameObservation visible{};
    visible.tMs = 200;
    visible.cubeFound = true;
    visible.sides[2].present = true;
    visible.sides[2].stickers[4].color = 2;
    visible.sides[2].stickers[4].confidence = 0.99f;
    for (std::string_view example : {"x L r", "x' R l", "x2 L2 r2", "y D u", "y' U d", "z B f", "z' F b"}) {
      const auto moves = parse(example);
      const auto wide = cube::observedWideTurn(moves[0], moves[1], 160, 200, {visible});
      check(wide && *wide == moves[2], "coincident regrip and outer turn fold to the exact wide move");
      const auto solved = cube::solvedFaceletsArray();
      check(cube::applyMovesFacelets(solved, {moves[0], moves[1]}) == cube::applyMoveFacelets(solved, *wide),
            "wide notation preserves the replay including centre orientation");
      auto intermediate = visible;
      intermediate.tMs = 175;
      check(!cube::observedWideTurn(moves[0], moves[1], 160, 200, {intermediate, visible}) &&
            !cube::observedWideTurn(moves[0], moves[1], 60, 200, {visible}) &&
            !cube::observedWideTurn(moves[0], moves[1], 160, 200, {}),
            "separate or unsupported rotations remain visible");
    }

    auto invalid = cube::solvedFaceletsArray();
    std::swap(invalid[7], invalid[19]);
    bool rejected = false;
    try { cfop::validate(invalid); } catch (const std::invalid_argument&) { rejected = true; }
    check(rejected, "single flipped edge should be rejected");

    const auto solve = parse("D' R' F' L2 U R U' R' L' U' L U L U' L' R' U R "
                             "U R U R' U R U2 R' U2 R U R' U' R' F R2 U' R' U' R U R' F' U'");
    const auto start = before(solve);
    const auto decisions = cfop::review(start, solve);
    check(decisions.size() >= 6 && decisions.front().start == 0, "review checkpoints");
    check(decisions.front().actualSuffix.turns == solve.size(), "exact actual count");
    for (const auto& decision : decisions) {
      const std::vector<cube::Move> prefix(solve.begin(), solve.begin() + decision.start);
      validateLines(cube::applyMovesFacelets(start, prefix), decision.alternatives);
    }
    const auto& firstF2l = decisions[1];
    check(firstF2l.start == 4 && firstF2l.pairOrder.has_value(), "first F2L choice has a comparison");
    const auto& order = *firstF2l.pairOrder;
    check(order.end == 18 && order.playedFirst == "FR" && order.alternativeFirst != order.playedFirst,
          "pair-order comparison stops before OLL and changes the first pair");
    const std::vector<cube::Move> recordedF2l(solve.begin() + firstF2l.start, solve.begin() + order.end);
    check(order.played.moves == recordedF2l, "comparison preserves the played F2L moves");
    for (const auto* route : {&order.played, &order.alternative}) {
      const auto state = cube::applyMovesFacelets(firstF2l.startState, route->moves);
      check(state == route->finalState && cube::f2lDone(cube::recolourCubie(cfop::validate(state))) &&
            route->counts.heuristic() == cfop::count(route->moves).heuristic(),
            "pair-order routes share a replay-verified F2L goal with exact counts");
    }

    const auto suspect = firstF2l.end + 1;
    check(!cube_core_review_uses_suspect_move(suspect, firstF2l.end) &&
          cube_core_review_uses_suspect_move(suspect, order.end),
          "a later flag keeps the decision grade but invalidates its longer pair-order comparison");
    check(cube_core_review_uses_suspect_move(firstF2l.end, firstF2l.end),
          "the flagged move itself is included in the evidence");
    const auto repeat = cfop::explore(start);
    check(repeat.work == decisions.front().alternatives.work &&
          repeat.lines.front().moves == decisions.front().alternatives.lines.front().moves,
          "fixed budget must be deterministic");

    const auto loop = parse("U U' U U' U U' R2");
    const auto loopStart = before(loop);
    const auto graded = cfop::review(loopStart, loop);
    check(graded.size() == 1 && graded.front().end == loop.size(), "decision range");
    const auto& mark = graded.front().assessment;
    check(mark.grade == cfop::Grade::Blunder && mark.reason == "same-state-replacement" &&
          mark.loss == 6, "verified six-turn loop grade");
    check(cube::applyMovesFacelets(loopStart, mark.alternative) ==
          cube::applyMovesFacelets(loopStart, loop), "blunder evidence reproduces the endpoint");
    check(cfop::review(loopStart, parse("R2")).front().assessment.grade == cfop::Grade::Good,
          "direct solve grades as good");

    const auto suspectRotations = parse("x x' x x' R2");
    const auto rotationReview = cfop::review(before(suspectRotations), suspectRotations);
    const auto& rotationGrade = rotationReview.front();
    check(rotationGrade.assessment.grade == cfop::Grade::Blunder &&
          cube_core_review_uses_suspect_move(1, rotationGrade.end) &&
          !cube_core_review_uses_suspect_move(0, rotationGrade.end),
          "flagging a suspect rotation withholds a would-be Blunder and clearing restores it");

    cube::ReconstructionResult reconstructed;
    reconstructed.ok = true;
    reconstructed.reason = "verified";
    for (std::size_t i = 0; i < loop.size(); ++i)
      reconstructed.moves.push_back({loop[i], 200.0 * (i + 1), false});
    auto report = cube::summarizeSolve("R2", 1500, reconstructed);
    const auto hasBlunder = [](const cube::CoreReportData& result) {
      return cube::coreReportToJson(result).find("\"grade\":\"Blunder\"") != std::string::npos;
    };
    check(report.valid && !hasBlunder(report), "unconfirmed reconstruction gets no grade");
    reconstructed.finish.confirmed = true;
    report = cube::summarizeSolve("R2", 1500, reconstructed);
    check(report.valid && hasBlunder(report) && report.moves.size() == loop.size(),
          "accepted reconstruction serializes grades and preserves moves");
    const auto& replay = report.decisions.front();
    check(replay.start < replay.end && replay.end <= report.moves.size() &&
          replay.alternativeStates.size() == replay.alternativeMoves.size() + 1 &&
          replay.alternativeStates.front() == report.states[replay.start] &&
          replay.alternativeStates.back() == report.states[replay.end],
          "native alternative starts at the selected replay state and reproduces the endpoint");
    std::atomic<bool> cancel{true};
    check(!hasBlunder(cube::summarizeSolve("R2", 1500, reconstructed, &cancel)),
          "cancelled reconstruction review omits grades");

    const auto backs = parse("B U B'");
    const auto backStart = before(backs);
    const auto backReview = cfop::review(backStart, backs);
    const auto& alternatives = backReview.front().alternatives;
    validateLines(backStart, alternatives);
    check(alternatives.lines.front().counts.heuristic() == 5 &&
          alternatives.lines.front().counts.rotations == 1 &&
          alternatives.lines.front().counts.backTurns == 0 &&
          alternatives.lines.front().counts.turns == backs.size(),
          "a single yaw can outrank repeated back turns without changing turn count");
    check(backReview.front().assessment.grade == cfop::Grade::Good &&
          backReview.front().assessment.loss == 2, "soft penalty alone stays within Good tolerance");
    const auto& samePair = backReview.front().samePair;
    check(samePair && samePair->slot == "BR" && samePair->solvedSlots.size() == 4,
          "same-pair target uses the original slot identity after a yaw");
    check(samePair->played.turns == 3 && samePair->played.rotations == 0 &&
          samePair->alternative.counts.turns == 3 && samePair->alternative.counts.rotations == 1 &&
          samePair->alternative.counts.heuristic() < samePair->played.heuristic(),
          "same-pair comparison reports both exact counts");
    check(cube::applyMovesFacelets(backStart, samePair->alternative.moves) ==
          samePair->alternative.finalState && cube::isSolvedFacelets(samePair->alternative.finalState),
          "same-pair alternative replays from the original start");

    reconstructed.moves.clear();
    for (std::size_t i = 0; i < solve.size(); ++i)
      reconstructed.moves.push_back({solve[i], 200.0 * (i + 1), false});
    const auto fullReport = cube::summarizeSolve(cube::formatAlg(cube::invertAlg(solve)), 10000, reconstructed);
    bool hasSamePair = false;
    bool hasPairOrder = false;
    for (const auto& decision : fullReport.decisions) {
      if (decision.pairOrder) {
        hasPairOrder = true;
        const auto& pairOrder = *decision.pairOrder;
        check(pairOrder.end <= fullReport.moves.size() &&
              pairOrder.states.size() == pairOrder.moves.size() + 1 &&
              pairOrder.states.front() == fullReport.states[decision.start],
              "pair-order report contains aligned alternative replay frames");
      }
      if (!decision.samePair) continue;
      const auto& pair = *decision.samePair;
      hasSamePair = true;
      check(pair.states.size() == pair.moves.size() + 1 &&
            pair.states.front() == fullReport.states[decision.start], "same-pair replay frames");
    }
    const auto fullJson = cube::coreReportToJson(fullReport);
    check(hasSamePair && fullJson.find("\"samePair\"") != std::string::npos,
          "same-pair evidence reaches the reconstruction report");
    check(hasPairOrder && fullJson.find("\"pairOrder\"") != std::string::npos,
          "pair-order evidence reaches the reconstruction report");

    const auto fronts = parse("F U F'");
    const auto frontResult = cfop::explore(before(fronts));
    validateLines(before(fronts), frontResult);
    check(frontResult.lines.front().counts.rotations == 0 &&
          frontResult.lines.front().counts.frontTurns == 2,
          "a yaw does not outrank an equally scored direct front insertion");

    const auto awkward = cube::applyMovesFacelets(cube::solvedFaceletsArray(),
        parse("U F' U' B2 R2 U' D' R2 U' B F B' L F2 R' F B' R2 L' B2 D L'"));
    cfop::Options options;
    for (auto repertoire : {cfop::Repertoire::Reference, cfop::Repertoire::TwoLook}) {
      options.repertoire = repertoire;
      validateLines(awkward, cfop::explore(awkward, options));
      for (const auto& alg : cube::ollAlgs()) {
        const auto position = before(parse(alg));
        validateLines(position, cfop::explore(position, options));
      }
      for (const auto& entry : cube::pllAlgs()) {
        const auto position = before(parse("U " + entry.second + " U2"));
        validateLines(position, cfop::explore(position, options));
      }
    }
    const auto turned = before(parse("x2 R U' R' U2"));
    options.crossColor = 0;
    validateLines(turned, cfop::explore(turned, options));
    check(cfop::explore(before(parse("R")), options).outerHtmCrossMinimum == 1, "one-turn cross");
    options.workLimit = 1;
    const auto limitedReview = cfop::review(start, solve, options);
    check(limitedReview.front().assessment.grade == cfop::Grade::Unclear,
          "budget-limited comparison is unclear");
    check(!cfop::review(backStart, backs, options).front().samePair,
          "same-pair search respects the checkpoint budget");
    const auto limited = cfop::explore(start, options);
    check(limited.stop == cfop::Stop::WorkLimit && limited.work == 1, "work limit");
    options.cancelled = [] { return true; };
    check(cfop::explore(start, options).stop == cfop::Stop::Cancelled, "cancellation");

    // Missed OLL skip on last slot (verified pair-preserving alternative):
    // Setup = inverse("R U' R'") = "R U R'".
    // Playing "U' R' F R F'" leaves F2L solved with unoriented edges and unsolved OLL,
    // while "R U' R'" solves F2L AND hits a direct OLL skip!
    {
      cfop::Options skipOptions;
      skipOptions.crossColor = 3;
      skipOptions.workLimit = 600000;
      const auto stateSkip = cube::applyMovesFacelets(cube::solvedFaceletsArray(), parse("R U R'"));
      const auto missedActual = parse("U' R' F R F' F R' F' R U R U' R'");
      const auto missedDecisions = cfop::review(stateSkip, missedActual, skipOptions);
      check(!missedDecisions.empty() && missedDecisions.front().lastSlotSkip.has_value(),
            "missed OLL skip detected on last slot");
      const auto& skip = *missedDecisions.front().lastSlotSkip;
      check(skip.result == "oll-skip" && !skip.playedEoDone,
            "detected missed OLL skip with playedEoDone == false");
      const auto replayed = cube::applyMovesFacelets(stateSkip, skip.alternative.moves);
      cube::CubieState rv{};
      check(cube::reframeCubie(cfop::validate(replayed), -1, -1, 3, -1, rv) &&
                cube::f2lDone(rv) && cube::ollDone(rv),
            "last-slot OLL skip alternative replays to f2lDone && ollDone");

      // When the solver hits the OLL skip, do not report a missed skip warning.
      const auto hitSkip = cfop::review(stateSkip, parse("R U' R'"), skipOptions);
      check(!hitSkip.empty() && !hitSkip.front().lastSlotSkip.has_value(),
            "no missed skip warning when OLL skip was hit");
    }
    return EXIT_SUCCESS;
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return EXIT_FAILURE;
  }
}
