#include "Analysis.hpp"

#include <charconv>
#include <iostream>
#include <stdexcept>

namespace {

std::size_t number(std::string_view text) {
  std::size_t value = 0;
  const auto parsed = std::from_chars(text.data(), text.data() + text.size(), value);
  if (parsed.ec != std::errc{} || parsed.ptr != text.data() + text.size())
    throw std::invalid_argument("expected a nonnegative integer");
  return value;
}

std::vector<cube::Move> moves(std::string_view text) {
  std::vector<cube::Move> result;
  std::string error;
  if (!cube::parseAlg(text, result, &error)) throw std::invalid_argument(error);
  return result;
}

void counts(const cfop::Counts& c) {
  std::cout << "{\"turns\":" << c.turns << ",\"rotations\":" << c.rotations
            << ",\"frontTurns\":" << c.frontTurns << ",\"backTurns\":" << c.backTurns
            << ",\"heuristic\":" << c.heuristic() << '}';
}

void output(const cfop::Result& result, const cfop::Counts* actual = nullptr) {
  const char* stop = "finished-budgeted-generators";
  if (result.stop == cfop::Stop::WorkLimit) stop = "work-limit";
  if (result.stop == cfop::Stop::Cancelled) stop = "cancelled";
  std::cout << "{\"stop\":\"" << stop << "\",\"work\":" << result.work;
  if (result.outerHtmCrossMinimum)
    std::cout << ",\"outerHtmCrossMinimum\":" << *result.outerHtmCrossMinimum;
  std::cout << ",\"lines\":[";
  bool separator = false;
  for (const auto& line : result.lines) {
    if (separator) std::cout << ',';
    separator = true;
    std::cout << "{\"moves\":\"" << cube::formatAlg(line.moves) << "\",\"counts\":";
    counts(line.counts);
    if (actual) {
      const auto delta = static_cast<long long>(line.counts.heuristic()) -
                         static_cast<long long>(actual->heuristic());
      std::cout << ",\"heuristicDeltaFromActual\":" << delta;
    }
    std::cout << ",\"finalState\":\"" << cube::faceletsToString(line.finalState) << "\""
              << ",\"steps\":[";
    for (std::size_t i = 0; i < line.steps.size(); ++i) {
      if (i) std::cout << ',';
      std::cout << "{\"phase\":\"" << line.steps[i].phase
                << "\",\"end\":" << line.steps[i].end << '}';
    }
    std::cout << "]}";
  }
  std::cout << "]}";
}

constexpr const char* USAGE =
    "Usage: cfop (--scramble ALG | --state FACELETS) [--actual ALG] "
    "[--cross URFDLB-letter] [--two-look] [--work N] [--beam N] [--lines N]\n";

}  // namespace

int main(int argc, char** argv) {
  try {
    cfop::Options options;
    std::optional<cube::FaceletArray> start;
    std::optional<std::vector<cube::Move>> actual;
    for (int i = 1; i < argc; ++i) {
      const std::string_view option = argv[i];
      if (option == "--help") { std::cout << USAGE; return 0; }
      if (option == "--two-look") { options.repertoire = cfop::Repertoire::TwoLook; continue; }
      if (i + 1 == argc) throw std::invalid_argument("option requires a value");
      const std::string_view value = argv[++i];
      if (option == "--scramble" || option == "--state") {
        if (start) throw std::invalid_argument("provide one starting position");
        if (option == "--scramble")
          start = cube::applyMovesFacelets(cube::solvedFaceletsArray(), moves(value));
        else {
          start.emplace();
          if (!cube::stringToFacelets(value, *start)) throw std::invalid_argument("invalid facelet string");
        }
      } else if (option == "--actual") actual = moves(value);
      else if (option == "--cross" && value.size() == 1) options.crossColor = cube::faceIndex(value[0]);
      else if (option == "--work") options.workLimit = number(value);
      else if (option == "--beam") options.beamWidth = number(value);
      else if (option == "--lines") options.lines = number(value);
      else throw std::invalid_argument("unknown option or malformed value: " + std::string(option));
    }
    if (!start) throw std::invalid_argument("provide --scramble or --state");
    const auto decisions = actual ? cfop::review(*start, *actual, options) : std::vector<cfop::Decision>{};
    const auto result = actual ? cfop::Result{} : cfop::explore(*start, options);
    std::cout << "{\"version\":1,\"scoring\":\"turns-rotation-front-back-v1\",\"cross\":\""
              << cube::FACES[options.crossColor] << "\",\"repertoire\":\""
              << (options.repertoire == cfop::Repertoire::TwoLook ? "two-look" : "reference")
              << "\",\"workLimit\":" << options.workLimit << ",\"beamWidth\":" << options.beamWidth;
    if (actual) {
      std::cout << ",\"actual\":\"" << cube::formatAlg(*actual) << "\",\"decisions\":[";
      for (std::size_t i = 0; i < decisions.size(); ++i) {
        if (i) std::cout << ',';
        const auto& decision = decisions[i];
        std::cout << "{\"start\":" << decision.start << ",\"phase\":\"" << decision.phase
                  << "\",\"startState\":\"" << cube::faceletsToString(decision.startState)
                  << "\",\"actualSuffix\":";
        counts(decision.actualSuffix);
        const auto& assessment = decision.assessment;
        std::cout << ",\"end\":" << decision.end << ",\"grade\":\""
                  << cfop::gradeName(assessment.grade) << "\",\"gradeBasis\":\""
                  << assessment.reason << "\"";
        if (assessment.loss) {
          std::cout << ",\"choiceLoss\":" << *assessment.loss
                    << ",\"gradeAlternative\":\"" << cube::formatAlg(assessment.alternative) << "\"";
        }
        std::cout << ",\"analysis\":";
        output(decision.alternatives, &decision.actualSuffix);
        if (decision.samePair) {
          const auto& pair = *decision.samePair;
          std::cout << ",\"samePair\":{\"slot\":\"" << pair.slot << "\",\"solvedSlots\":[";
          for (std::size_t j = 0; j < pair.solvedSlots.size(); ++j) {
            if (j) std::cout << ',';
            std::cout << '"' << pair.solvedSlots[j] << '"';
          }
          std::cout << "],\"played\":";
          counts(pair.played);
          std::cout << ",\"alternative\":\"" << cube::formatAlg(pair.alternative.moves)
                    << "\",\"finalState\":\"" << cube::faceletsToString(pair.alternative.finalState)
                    << "\",\"alternativeCounts\":";
          counts(pair.alternative.counts);
          std::cout << '}';
        }
        if (decision.pairOrder) {
          const auto& order = *decision.pairOrder;
          std::cout << ",\"pairOrder\":{\"end\":" << order.end
                    << ",\"playedFirst\":\"" << order.playedFirst
                    << "\",\"alternativeFirst\":\"" << order.alternativeFirst << '"';
          const auto line = [](const char* name, const cfop::Line& route) {
            std::cout << ",\"" << name << "\":{\"moves\":\"" << cube::formatAlg(route.moves)
                      << "\",\"finalState\":\"" << cube::faceletsToString(route.finalState)
                      << "\",\"counts\":";
            counts(route.counts);
            std::cout << '}';
          };
          line("played", order.played);
          line("alternative", order.alternative);
          std::cout << '}';
        }
        if (decision.lastSlotSkip) {
          const auto& skip = *decision.lastSlotSkip;
          std::cout << ",\"lastSlotSkip\":{\"result\":\"" << skip.result
                    << "\",\"playedEoDone\":" << (skip.playedEoDone ? "true" : "false")
                    << ",\"played\":";
          counts(skip.played);
          std::cout << ",\"alternative\":\"" << cube::formatAlg(skip.alternative.moves)
                    << "\",\"finalState\":\"" << cube::faceletsToString(skip.alternative.finalState)
                    << "\",\"alternativeCounts\":";
          counts(skip.alternative.counts);
          std::cout << '}';
        }
        std::cout << '}';
      }
      std::cout << ']';
    } else {
      std::cout << ",\"analysis\":";
      output(result);
    }
    std::cout << "}\n";
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n' << USAGE;
    return 2;
  }
}
