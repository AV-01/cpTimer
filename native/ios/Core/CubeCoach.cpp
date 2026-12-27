#include "CubeCoach.hpp"
#include "../../../packages/cfop/src/Analysis.hpp"

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <sstream>

namespace cube {

namespace {

struct ExtendedStep : public StepSplit {
  std::vector<std::string> slots;
  std::vector<int> pairNumbers;
};

int extendedIndex(const std::string& step) {
  if (step == "cross") return 0;
  if (step == "xcross") return 1;
  if (step == "xxcross") return 2;
  if (step == "xxxcross") return 3;
  return -1;
}

bool isCrossStep(const std::string& step) { return extendedIndex(step) >= 0; }

int pairNumberOf(const std::string& step) {
  if (step.size() == 5 && step.rfind("f2l-", 0) == 0 && step[4] >= '1' && step[4] <= '9') {
    return step[4] - '0';
  }
  return -1;
}

bool isPairStep(const std::string& step) { return pairNumberOf(step) > 0; }

bool isLLStep(const std::string& step) {
  return step == "oll" || step == "pll" || step == "ocll" || step == "epll" ||
         step == "cpll" || step == "eoll" || step == "ll";
}

std::string crossColour(const std::string& caseName) {
  if (caseName.size() != 1) return "";
  switch (caseName[0]) {
    case 'U': return "white";
    case 'Y': case 'D': return "yellow";
    case 'F': return "green";
    case 'B': return "blue";
    case 'R': return "red";
    case 'L': return "orange";
    default: return "";
  }
}

std::string stepLabel(const ExtendedStep& s) {
  int pn = pairNumberOf(s.step);
  if (pn > 0) {
    static constexpr const char* ORDS[5] = {"", "1st", "2nd", "3rd", "4th"};
    std::vector<int> nums = s.pairNumbers.empty() ? std::vector<int>{pn} : s.pairNumbers;
    std::string out;
    for (size_t i = 0; i < nums.size(); ++i) {
      if (i > 0) out += " + ";
      int n = nums[i];
      out += (n >= 1 && n <= 4) ? ORDS[n] : (std::to_string(n) + "th");
    }
    return out + " pair";
  }
  if (s.step == "cross") return "Cross";
  if (s.step == "xcross") return "XCross";
  if (s.step == "xxcross") return "XXCross";
  if (s.step == "xxxcross") return "XXXCross";
  if (s.step == "oll") return "OLL";
  if (s.step == "pll") return "PLL";
  if (s.step == "eoll") return "EOLL";
  if (s.step == "ocll") return "OCLL";
  if (s.step == "cpll") return "CPLL";
  if (s.step == "epll") return "EPLL";
  if (s.step == "auf") return "AUF";
  return s.step;
}

std::string stepCase(const ExtendedStep& s) {
  if (isCrossStep(s.step)) return crossColour(s.caseName);
  if (s.step.rfind("f2l-", 0) == 0) {
    if (!s.slots.empty()) {
      std::string out;
      for (size_t i = 0; i < s.slots.size(); ++i) {
        if (i > 0) out += " + ";
        out += s.slots[i];
      }
      return out;
    }
    return s.caseName;
  }
  if (s.step == "oll") {
    if (s.caseName.rfind("OLL ", 0) == 0) return s.caseName.substr(4);
    if (s.caseName == "OLL") return "";
    return s.caseName;
  }
  if (s.step == "pll") {
    std::string c = s.caseName;
    if (c.rfind("PLL ", 0) == 0) c = c.substr(4);
    if (c.size() > 5 && c.substr(c.size() - 5) == "-perm") c.resize(c.size() - 5);
    return c;
  }
  return s.caseName;
}

std::vector<ExtendedStep> mergeFree(const std::vector<StepSplit>& splits) {
  static constexpr const char* EXT_IDS[4] = {"cross", "xcross", "xxcross", "xxxcross"};
  std::vector<ExtendedStep> out;
  for (const auto& s : splits) {
    int pn = pairNumberOf(s.step);
    if (pn > 0 && s.moveCount == 0 && !out.empty()) {
      auto& prev = out.back();
      int k = extendedIndex(prev.step);
      if (k >= 0 && k < 3) {
        prev.step = EXT_IDS[k + 1];
        if (!s.caseName.empty()) prev.slots.push_back(s.caseName);
        continue;
      }
      if (prev.step.rfind("f2l-", 0) == 0) {
        if (!s.caseName.empty()) prev.slots.push_back(s.caseName);
        prev.pairNumbers.push_back(pn);
        continue;
      }
    }
    ExtendedStep es;
    static_cast<StepSplit&>(es) = s;
    if (pn > 0) {
      if (!s.caseName.empty()) es.slots.push_back(s.caseName);
      es.pairNumbers.push_back(pn);
    }
    out.push_back(std::move(es));
  }
  return out;
}

std::string fmtSec1(double ms) {
  std::ostringstream os;
  os << std::fixed << std::setprecision(ms < 10000.0 ? 2 : 1) << (ms / 1000.0);
  return os.str();
}

std::string fmtSecDiag(double ms) {
  std::ostringstream os;
  os << std::fixed << std::setprecision(ms < 10000.0 ? 1 : 0) << (ms / 1000.0);
  return os.str();
}

std::string lowerLabel(const std::string& s) {
  if (s.size() >= 2 && std::isupper(static_cast<unsigned char>(s[0])) &&
      std::isupper(static_cast<unsigned char>(s[1]))) {
    return s;
  }
  if (s.empty()) return s;
  std::string out = s;
  out[0] = static_cast<char>(std::tolower(static_cast<unsigned char>(out[0])));
  return out;
}

std::string articleFor(int n) {
  if (n == 8 || n == 11 || n == 18 || (n >= 80 && n < 90)) return "an";
  return "a";
}

std::string jsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += static_cast<char>(c);
        }
        break;
    }
  }
  return out;
}

}  // namespace

CoreReportData summarizeSolve(const std::string& scramble, double totalMs,
                              const ReconstructionResult& result, const std::atomic<bool>* cancel) {
  CoreReportData out{};
  if (!result.ok || result.moves.empty()) return out;
  std::vector<Move> scrambleMoves;
  if (!parseAlg(scramble, scrambleMoves)) return out;
  FaceletArray startState = applyMovesFacelets(solvedFaceletsArray(), scrambleMoves);

  std::vector<TimedMove> timed;
  timed.reserve(result.moves.size());
  for (const auto& m : result.moves) {
    double endMs = (m.rotation && m.tMs < 0) ? -1.0 : std::max(0.0, std::round(m.tMs));
    double startMs = m.rotation ? endMs : std::max(0.0, endMs - 80.0);
    timed.push_back({m.move, startMs, endMs, 0.9});
  }

  FaceletArray checkState = startState;
  for (const auto& tm : timed) checkState = applyMoveFacelets(checkState, tm.move);
  if (!isSolvedFacelets(checkState)) return out;

  auto splits = mergeFree(segmentCFOP(startState, timed, 0.0));
  int turnCount = 0;
  for (const auto& tm : timed) if (!isRotation(tm.move)) ++turnCount;
  int rotCount = static_cast<int>(timed.size()) - turnCount;
  double recognitionMs = 0;
  for (const auto& s : splits) recognitionMs += s.recognitionMs;
  double executionMs = std::max(1.0, totalMs - recognitionMs);
  double tps = totalMs > 0 ? turnCount / (totalMs / 1000.0) : 0.0;
  double execTps = turnCount / (executionMs / 1000.0);

  struct Pause { double atMs; double durationMs; std::string step; };
  std::vector<Pause> pauses;
  for (size_t i = 1; i < timed.size(); ++i) {
    double gap = timed[i].startMs - timed[i - 1].endMs;
    if (gap < 400.0) continue;
    double at = timed[i].startMs;
    std::string st = splits.empty() ? "solve" : splits.back().step;
    for (const auto& s : splits) {
      if (at > s.startMs && at <= s.endMs) { st = s.step; break; }
    }
    pauses.push_back({timed[i - 1].endMs, gap, st});
  }

  // Insights (analyse.ts)
  for (const auto& s : splits) {
    if (!isCrossStep(s.step)) continue;
    std::string colour = crossColour(s.caseName);
    int extra = std::max(0, extendedIndex(s.step));
    if (s.moveCount > 8 + 4 * extra) {
      out.tips.push_back({
          stepLabel(s) + " took " + std::to_string(s.moveCount) + " moves",
          extra > 0
              ? "Plan the whole " + (colour.empty() ? "" : colour + " ") + lowerLabel(stepLabel(s)) + " during inspection, before you start."
              : "Almost every cross can be solved in 8 moves or fewer. Plan the whole " + (colour.empty() ? "" : colour + " ") + "cross during inspection, before you start.",
      });
    } else if (s.recognitionMs < 150.0 && s.executionMs < 2000.0) {
      out.tips.push_back({
          "Clean " + (colour.empty() ? "" : colour + " ") + lowerLabel(stepLabel(s)),
          std::to_string(s.moveCount) + " moves in " + fmtSec1(s.endMs - s.startMs) + " s, executed straight from inspection.",
      });
    }
    break;
  }

  std::vector<const ExtendedStep*> pairs;
  for (const auto& s : splits) if (isPairStep(s.step)) pairs.push_back(&s);
  if (!pairs.empty()) {
    double recog = 0, pTotal = 0;
    const ExtendedStep* slowest = pairs[0];
    for (const auto* p : pairs) {
      recog += p->recognitionMs;
      pTotal += p->endMs - p->startMs;
      if (p->recognitionMs > slowest->recognitionMs) slowest = p;
    }
    double share = pTotal > 0 ? recog / pTotal : 0.0;
    if (share > 0.3) {
      out.tips.push_back({
          std::to_string(static_cast<int>(std::llround(share * 100.0))) + "% of F2L was spent looking",
          fmtSec1(recog) + " s of your " + fmtSec1(pTotal) + " s F2L went on finding the next pair. The longest search was before " +
              lowerLabel(stepLabel(*slowest)) + " (" + fmtSec1(slowest->recognitionMs) +
              " s). Slow down your turning slightly so your eyes can track the next pair while you insert this one.",
      });
    } else if (share < 0.15 && pTotal > 0) {
      out.tips.push_back({
          "Smooth F2L",
          "Only " + std::to_string(static_cast<int>(std::llround(share * 100.0))) +
              "% of F2L was spent pausing: you were finding pairs while turning.",
      });
    }
  }

  for (const char* stName : {"oll", "pll", "ocll", "epll"}) {
    for (const auto& s : splits) {
      if (s.step != stName) continue;
      if (s.moveCount == 0) {
        out.tips.push_back({stepLabel(s) + " skip", "Nothing to do: enjoy it."});
      } else if (s.recognitionMs > 1000.0) {
        std::string sc = stepCase(s);
        out.tips.push_back({
            fmtSec1(s.recognitionMs) + " s pause before " + stepLabel(s) + (sc.empty() ? "" : " " + sc),
            "The pause before a last-layer case should be under half a second. Drill this case until you know it from two sides.",
        });
      }
      break;
    }
  }

  double pauseTotal = 0;
  const Pause* longestPause = nullptr;
  for (const auto& p : pauses) {
    pauseTotal += p.durationMs;
    if (!longestPause || p.durationMs > longestPause->durationMs) longestPause = &p;
  }
  if (totalMs > 0 && pauseTotal / totalMs > 0.2 && longestPause) {
    ExtendedStep tmp; tmp.step = longestPause->step;
    std::ostringstream oss;
    oss << "You turn at " << std::fixed << std::setprecision(1) << execTps << " TPS when moving but average "
        << std::fixed << std::setprecision(1) << tps << ". The longest pause was " << fmtSec1(longestPause->durationMs)
        << " s, in " << lowerLabel(stepLabel(tmp)) << ".";
    out.tips.push_back({"Pauses cost " + fmtSec1(pauseTotal) + " s", oss.str()});
  }

  if (rotCount >= 4) {
    out.tips.push_back({
        std::to_string(rotCount) + " cube rotations",
        "Each rotation costs time and breaks look-ahead. Try solving back pairs with d or U moves instead of y.",
    });
  }

  // Diagnosis findings (diagnose.ts)
  struct Finding { std::string id; std::string kind; std::string shortTxt; std::string msg; int costMs; double fromMs; };
  std::vector<Finding> findings;
  double perMove = execTps > 0 ? 1000.0 / execTps : 150.0;

  for (const auto& s : splits) {
    double allowance = isCrossStep(s.step) ? 500.0 : (isLLStep(s.step) ? 400.0 : 300.0);
    double cost = s.recognitionMs - allowance;
    if (s.moveCount > 0 && cost >= 250.0) {
      std::string where = "the " + lowerLabel(stepLabel(s));
      std::string msg = isLLStep(s.step)
          ? "You stopped for " + fmtSecDiag(s.recognitionMs) + " s before " + where + ", recognising the case. Drill it until you know it from every angle."
          : isCrossStep(s.step)
              ? "You waited " + fmtSecDiag(s.recognitionMs) + " s before your first turn. Plan the cross during inspection so you can start moving at once."
              : "You stopped for " + fmtSecDiag(s.recognitionMs) + " s before " + where + ". Look for the next pair while you insert the current one.";
      findings.push_back({
          "pause-before-step:" + s.step + "@" + std::to_string(static_cast<long long>(std::llround(s.startMs))),
          "pause-before-step",
          "a " + fmtSecDiag(s.recognitionMs) + " s pause before " + where,
          msg,
          static_cast<int>(std::llround(cost)),
          s.startMs,
      });
    }
  }

  for (size_t i = 1; i < timed.size(); ++i) {
    double gap = timed[i].startMs - timed[i - 1].endMs;
    double prevEnd = timed[i - 1].endMs;
    if (gap < std::max(500.0, 3.0 * perMove)) continue;
    bool atStepStart = false;
    for (const auto& s : splits) if (std::abs(s.startMs - prevEnd) <= 1.0) { atStepStart = true; break; }
    if (atStepStart) continue;
    double cost = gap - perMove;
    if (cost < 250.0) continue;
    std::string where = "the middle of the solve";
    std::string stepFallback = "a step";
    for (const auto& s : splits) {
      if (timed[i].startMs > s.startMs && timed[i].startMs <= s.endMs) {
        where = "the " + lowerLabel(stepLabel(s));
        stepFallback = where;
        break;
      }
    }
    findings.push_back({
        "pause-mid-step:" + std::to_string(static_cast<long long>(std::llround(prevEnd))),
        "pause-mid-step",
        "a " + fmtSecDiag(gap) + " s pause in " + where,
        "You stopped for " + fmtSecDiag(gap) + " s in the middle of " + stepFallback +
            ". A stall like this is usually a missed next move or a hunt for a piece.",
        static_cast<int>(std::llround(cost)),
        prevEnd,
    });
  }

  for (const auto& s : splits) {
    if (isCrossStep(s.step)) {
      int extra = std::max(0, extendedIndex(s.step));
      int limit = 8 + 4 * extra;
      if (s.moveCount > limit) {
        findings.push_back({
            "long-cross:" + s.step,
            "long-cross",
            articleFor(s.moveCount) + " " + std::to_string(s.moveCount) + "-move " + lowerLabel(stepLabel(s)),
            "Your " + lowerLabel(stepLabel(s)) + " took " + std::to_string(s.moveCount) +
                " moves; a good one is " + std::to_string(limit) + " or fewer. Plan it fully in inspection.",
            static_cast<int>(std::llround((s.moveCount - limit) * perMove)),
            s.startMs,
        });
      }
    } else if (isPairStep(s.step)) {
      int slots = std::max(1, static_cast<int>(s.pairNumbers.size()));
      int limit = 8 * slots;
      if (s.moveCount > limit + 2) {
        findings.push_back({
            "long-pair:" + s.step + "@" + std::to_string(static_cast<long long>(std::llround(s.startMs))),
            "long-pair",
            articleFor(s.moveCount) + " " + std::to_string(s.moveCount) + "-move " + lowerLabel(stepLabel(s)),
            "The " + lowerLabel(stepLabel(s)) + " took " + std::to_string(s.moveCount) +
                " moves; most pairs go in within " + std::to_string(limit) + ". Look for a shorter, more direct insertion.",
            static_cast<int>(std::llround((s.moveCount - limit) * perMove)),
            s.startMs,
        });
      }
    }
  }

  std::sort(findings.begin(), findings.end(), [](const Finding& a, const Finding& b) {
    if (a.costMs != b.costMs) return a.costMs > b.costMs;
    if (a.fromMs != b.fromMs) return a.fromMs < b.fromMs;
    return a.id < b.id;
  });
  if (findings.size() > 5) findings.resize(5);
  for (const auto& f : findings) out.tips.push_back({f.shortTxt, f.msg});

  if (result.reason == "verified" && result.finish.confirmed && !splits.empty() &&
      isCrossStep(splits.front().step) && splits.front().caseName.size() == 1) {
    cfop::Options options;
    options.crossColor = faceIndex(splits.front().caseName[0]);
    options.cancelled = [cancel] { return cancel && cancel->load(std::memory_order_relaxed); };
    if (std::any_of(splits.begin(), splits.end(), [](const ExtendedStep& step) {
          return step.step == "eoll" || step.step == "cpll";
        })) options.repertoire = cfop::Repertoire::TwoLook;
    if (options.crossColor >= 0) {
      std::vector<Move> played;
      played.reserve(timed.size());
      for (const auto& move : timed) played.push_back(move.move);
      const auto decisions = cfop::review(startState, played, options);
      if (!options.cancelled()) {
        for (const auto& decision : decisions) {
          if (decision.start == decision.end) continue;
          const auto& mark = decision.assessment;
          ReportDecision row{decision.start, decision.end, decision.phase,
                             std::string(cfop::gradeName(mark.grade)), std::string(mark.reason),
                             mark.loss, {}, {}, std::nullopt, std::nullopt};
          const auto replay = [&](const std::vector<Move>& line, std::vector<std::string>& moves,
                                  std::vector<std::string>& states) {
            auto state = decision.startState;
            states.push_back(faceletsToString(state));
            for (const auto move : line) {
              moves.push_back(formatMove(move));
              state = applyMoveFacelets(state, move);
              states.push_back(faceletsToString(state));
            }
          };
          if (mark.loss) replay(mark.alternative, row.alternativeMoves, row.alternativeStates);
          if (decision.samePair) {
            const auto& pair = *decision.samePair;
            row.samePair = ReportSamePair{pair.slot, pair.solvedSlots, pair.played.turns,
                pair.played.rotations, pair.alternative.counts.turns,
                pair.alternative.counts.rotations, {}, {}};
            replay(pair.alternative.moves, row.samePair->moves, row.samePair->states);
          }
          if (decision.pairOrder) {
            const auto& order = *decision.pairOrder;
            const auto summarize = [](const std::string& first, const cfop::Line& line) {
              const auto& c = line.counts;
              return ReportOrderLine{first, c.turns, c.rotations, c.heuristic()};
            };
            row.pairOrder = ReportPairOrder{order.end, summarize(order.playedFirst, order.played),
                summarize(order.alternativeFirst, order.alternative), {}, {}};
            replay(order.alternative.moves, row.pairOrder->moves, row.pairOrder->states);
          }
          out.decisions.push_back(std::move(row));
        }
      }
    }
  }

  // Group moves into phases
  std::vector<std::vector<std::string>> groups(splits.size());
  size_t phaseIdx = 0;
  for (const auto& tm : timed) {
    while (phaseIdx + 1 < groups.size() && tm.endMs > splits[phaseIdx].endMs) ++phaseIdx;
    if (phaseIdx < groups.size()) groups[phaseIdx].push_back(formatMove(tm.move));
  }

  out.states.reserve(timed.size() + 1);
  FaceletArray st = startState;
  out.states.push_back(faceletsToString(st));
  for (const auto& tm : timed) {
    st = applyMoveFacelets(st, tm.move);
    out.states.push_back(faceletsToString(st));
    out.moves.push_back({formatMove(tm.move), tm.startMs, tm.endMs});
  }

  for (size_t i = 0; i < splits.size(); ++i) {
    const auto& s = splits[i];
    std::string cn = stepCase(s);
    std::string alg;
    for (size_t j = 0; j < groups[i].size(); ++j) {
      if (j > 0) alg += ' ';
      alg += groups[i][j];
    }
    out.phases.push_back({stepLabel(s), cn, !cn.empty(), s.endMs - s.startMs, s.moveCount, alg});
  }

  out.totalMs = totalMs;
  out.penalty = result.finishPenalty;
  out.valid = true;
  return out;
}

std::string coreReportToJson(const CoreReportData& r) {
  if (!r.valid) return "null";
  std::ostringstream os;
  os << std::setprecision(15);
  os << "{\"states\":[";
  for (size_t i = 0; i < r.states.size(); ++i) {
    if (i > 0) os << ',';
    os << '"' << jsonEscape(r.states[i]) << '"';
  }
  os << "],\"moves\":[";
  for (size_t i = 0; i < r.moves.size(); ++i) {
    if (i > 0) os << ',';
    os << "{\"move\":\"" << jsonEscape(r.moves[i].move) << "\",\"startMs\":" << r.moves[i].startMs
       << ",\"endMs\":" << r.moves[i].endMs << '}';
  }
  os << "],\"phases\":[";
  for (size_t i = 0; i < r.phases.size(); ++i) {
    if (i > 0) os << ',';
    os << "{\"label\":\"" << jsonEscape(r.phases[i].label) << '"';
    if (r.phases[i].hasCaseName) os << ",\"caseName\":\"" << jsonEscape(r.phases[i].caseName) << '"';
    os << ",\"durationMs\":" << r.phases[i].durationMs
       << ",\"moveCount\":" << r.phases[i].moveCount
       << ",\"algorithm\":\"" << jsonEscape(r.phases[i].algorithm) << "\"}";
  }
  os << "],\"tips\":[";
  for (size_t i = 0; i < r.tips.size(); ++i) {
    if (i > 0) os << ',';
    os << "{\"title\":\"" << jsonEscape(r.tips[i].title)
       << "\",\"detail\":\"" << jsonEscape(r.tips[i].detail) << "\"}";
  }
  const auto strings = [&](const std::vector<std::string>& values) {
    os << '[';
    for (std::size_t i = 0; i < values.size(); ++i) {
      if (i) os << ',';
      os << '"' << jsonEscape(values[i]) << '"';
    }
    os << ']';
  };
  os << "],\"decisions\":[";
  for (std::size_t i = 0; i < r.decisions.size(); ++i) {
    const auto& d = r.decisions[i];
    if (i) os << ',';
    os << "{\"start\":" << d.start << ",\"end\":" << d.end
       << ",\"phase\":\"" << jsonEscape(d.phase)
       << "\",\"grade\":\"" << jsonEscape(d.grade)
       << "\",\"basis\":\"" << jsonEscape(d.basis) << '"';
    if (d.loss) os << ",\"loss\":" << *d.loss;
    os << ",\"alternativeMoves\":";
    strings(d.alternativeMoves);
    os << ",\"alternativeStates\":";
    strings(d.alternativeStates);
    if (d.samePair) {
      const auto& pair = *d.samePair;
      os << ",\"samePair\":{\"slot\":\"" << jsonEscape(pair.slot)
         << "\",\"playedTurns\":" << pair.playedTurns
         << ",\"playedRotations\":" << pair.playedRotations
         << ",\"alternativeTurns\":" << pair.alternativeTurns
         << ",\"alternativeRotations\":" << pair.alternativeRotations
         << ",\"solvedSlots\":";
      strings(pair.solvedSlots);
      os << ",\"moves\":";
      strings(pair.moves);
      os << ",\"states\":";
      strings(pair.states);
      os << '}';
    }
    if (d.pairOrder) {
      const auto& order = *d.pairOrder;
      os << ",\"pairOrder\":{\"end\":" << order.end;
      const auto summary = [&](const char* name, const ReportOrderLine& line) {
        os << ",\"" << name << "\":{\"first\":\"" << jsonEscape(line.first)
           << "\",\"turns\":" << line.turns << ",\"rotations\":" << line.rotations
           << ",\"score\":" << line.score << '}';
      };
      summary("played", order.played);
      summary("alternative", order.alternative);
      os << ",\"moves\":";
      strings(order.moves);
      os << ",\"states\":";
      strings(order.states);
      os << '}';
    }
    os << '}';
  }
  os << "],\"totalMs\":" << r.totalMs;
  if (!r.penalty.empty()) os << ",\"penalty\":\"" << jsonEscape(r.penalty) << '"';
  os << '}';
  return os.str();
}

std::string diagnosticsToJson(const std::vector<FrameObservation>& observations,
                              double stopMs,
                              const char* profile,
                              int poseCalls,
                              int flowCalls,
                              double fitMeanMs,
                              double fitMaxMs,
                              double lastSearchMs,
                              const ReconstructionResult* attempt) {
  int found = 0, stickerFrames = 0;
  double maxGapMs = 0;
  bool hasFirst = false, hasLast = false;
  double firstMs = 0, lastMs = 0;
  for (const auto& f : observations) {
    if (!std::isfinite(f.tMs)) continue;
    if (!hasFirst) { firstMs = f.tMs; hasFirst = true; }
    if (hasLast) maxGapMs = std::max(maxGapMs, f.tMs - lastMs);
    lastMs = f.tMs; hasLast = true;
    if (f.cubeFound) ++found;
    bool hasSticker = false;
    for (int si = 0; si < 6 && !hasSticker; ++si) {
      if (!f.sides[si].present) continue;
      for (int i = 0; i < 9; ++i) {
        if (i != 4 && f.sides[si].stickers[i].color >= 0 && f.sides[si].stickers[i].confidence >= 0.65f) {
          hasSticker = true;
          break;
        }
      }
    }
    if (hasSticker) ++stickerFrames;
  }
  auto fin = checkFinishEvidence(observations, stopMs);

  std::ostringstream os;
  os << std::setprecision(15);
  os << "{\"frames\":" << observations.size()
     << ",\"cubeFoundFrames\":" << found
     << ",\"stickerFrames\":" << stickerFrames;
  if (hasFirst) os << ",\"firstMs\":" << firstMs; else os << ",\"firstMs\":null";
  if (hasLast) os << ",\"lastMs\":" << lastMs; else os << ",\"lastMs\":null";
  os << ",\"maxGapMs\":" << maxGapMs
     << ",\"stopMs\":" << stopMs
     << ",\"finish\":{\"confirmed\":" << (fin.confirmed ? "true" : "false")
     << ",\"confirmations\":" << fin.confirmations
     << ",\"contradictions\":" << fin.contradictions;
  if (fin.hasFirstMs) os << ",\"firstMs\":" << fin.firstMs; else os << ",\"firstMs\":null";
  if (fin.hasLastMs) os << ",\"lastMs\":" << fin.lastMs; else os << ",\"lastMs\":null";
  os << "},\"profile\":\"" << jsonEscape(profile ? profile : "native-ane-192") << '"'
     << ",\"detectorCalls\":0,\"poseCalls\":" << poseCalls << ",\"flowCalls\":" << flowCalls
     << ",\"fitting\":{\"calls\":" << (poseCalls + flowCalls) << ",\"meanMs\":" << fitMeanMs
     << ",\"maxMs\":" << fitMaxMs << "},\"lastSearchMs\":" << lastSearchMs;
  if (attempt) {
    os << ",\"attempt\":{\"reason\":\"" << jsonEscape(attempt->reason) << "\"";
    if (!attempt->error.empty()) os << ",\"error\":\"" << jsonEscape(attempt->error) << "\"";
    os << ",\"decodedMoves\":" << attempt->decodedMoves
       << ",\"rotations\":" << attempt->rotations;
    if (std::isfinite(attempt->score)) os << ",\"score\":" << attempt->score;
    os << '}';
  } else {
    os << ",\"attempt\":null";
  }
  os << '}';
  return os.str();
}

std::string observationSnapshotToJson(const std::vector<FrameObservation>& observations) {
  static constexpr const char* SIDE_NAMES[6] = {"up", "right", "front", "down", "left", "back"};
  std::ostringstream os;
  os << std::setprecision(6);
  os << '[';
  for (size_t idx = 0; idx < observations.size(); ++idx) {
    const auto& o = observations[idx];
    if (idx > 0) os << ',';
    os << "{\"frame\":" << o.frame << ",\"tMs\":" << o.tMs
       << ",\"cubeFound\":" << (o.cubeFound ? "true" : "false")
       << ",\"midTurn\":" << (o.midTurn ? "true" : "false")
       << ",\"sides\":[";
    bool firstSide = true;
    for (int si = 0; si < 6; ++si) {
      if (!o.sides[si].present) continue;
      if (!firstSide) os << ',';
      firstSide = false;
      os << "{\"side\":\"" << SIDE_NAMES[si] << "\",\"view\":" << o.sides[si].view << ",\"stickers\":[";
      for (int k = 0; k < 9; ++k) {
        if (k > 0) os << ',';
        const auto& st = o.sides[si].stickers[k];
        if (st.color >= 0) {
          os << "{\"color\":\"" << WCA_COLORS[st.color] << "\",\"confidence\":" << st.confidence << '}';
        } else {
          os << "{\"color\":null,\"confidence\":0}";
        }
      }
      os << "]}";
    }
    os << "]}";
  }
  os << ']';
  return os.str();
}

}  // namespace cube
