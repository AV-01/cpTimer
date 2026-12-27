#include "Analysis.hpp"

#include <algorithm>
#include <array>
#include <iterator>
#include <stdexcept>
#include <unordered_set>

namespace cfop {
namespace {

using namespace cube;
using Moves = std::vector<Move>;

struct Search {
  const Options& options;
  Result result;

  bool spend() {
    if (result.stop != Stop::Finished) return false;
    if (options.cancelled && options.cancelled()) result.stop = Stop::Cancelled;
    else if (result.work == options.workLimit) result.stop = Stop::WorkLimit;
    if (result.stop != Stop::Finished) return false;
    ++result.work;
    return true;
  }
};

bool validMove(Move move) {
  return static_cast<unsigned>(move.family) < 18 &&
         (move.amount == 1 || move.amount == 2 || move.amount == -1);
}

template <typename Piece>
int parity(int size, Piece piece) {
  int value = 0;
  for (int i = 0; i < size; ++i)
    for (int j = i + 1; j < size; ++j) value ^= piece(i) > piece(j);
  return value;
}

Moves parse(std::string_view notation) {
  Moves result;
  if (!parseAlg(notation, result)) throw std::logic_error("invalid built-in algorithm");
  return result;
}

std::string key(const CubieState& state) {
  return {reinterpret_cast<const char*>(state.data), sizeof(state.data)};
}

constexpr const char* SLOT_NAMES[] = {"FR", "FL", "BL", "BR"};

struct Node {
  CubieState state;
  Line line;
};

Node advance(const Node& node, const Moves& moves, const CubieState& state, std::string phase) {
  Node next{state, node.line};
  next.line.moves.insert(next.line.moves.end(), moves.begin(), moves.end());
  next.line.steps.push_back({std::move(phase), next.line.moves.size()});
  const auto added = count(moves);
  next.line.counts.turns += added.turns;
  next.line.counts.rotations += added.rotations;
  next.line.counts.frontTurns += added.frontTurns;
  next.line.counts.backTurns += added.backTurns;
  return next;
}

Node crossDown(Node start, int color) {
  if (start.state.ct(3) == color) return start;
  const RotationEntry* best = nullptr;
  for (const auto& rotation : engineTables().rotations) {
    if (start.state.ct(rotation.state.ct(3)) != color) continue;
    if (!best || rotation.moves.size() < best->moves.size()) best = &rotation;
  }
  return advance(start, best->moves, multiplyCubie(start.state, best->state), "setup");
}

std::string firstChoice(const Line& line) {
  if (line.steps.empty()) return {};
  const auto step = std::find_if(line.steps.begin(), line.steps.end(),
                                [](const Step& s) { return s.phase != "setup"; });
  if (step == line.steps.end()) return {};
  return formatAlg(Moves(line.moves.begin(), line.moves.begin() + step->end));
}

bool cheaper(const Line& a, const Line& b) {
  if (a.counts.heuristic() != b.counts.heuristic())
    return a.counts.heuristic() < b.counts.heuristic();
  if (a.counts.turns != b.counts.turns) return a.counts.turns < b.counts.turns;
  return formatAlg(a.moves) < formatAlg(b.moves);
}

void retain(std::vector<Node>& beam, Node node, std::size_t width, bool diversify = false) {
  auto same = std::find_if(beam.begin(), beam.end(), [&](const Node& entry) {
    return entry.state == node.state && firstChoice(entry.line) == firstChoice(node.line);
  });
  if (same != beam.end()) {
    if (!cheaper(node.line, same->line)) return;
    beam.erase(same);
  }
  if (diversify && beam.size() == width) {
    const auto incoming = firstChoice(node.line);
    std::vector<std::string> choices;
    choices.reserve(beam.size());
    for (const auto& entry : beam) choices.push_back(firstChoice(entry.line));
    if (std::find(choices.begin(), choices.end(), incoming) == choices.end()) {
      // Keep room for another first choice when the beam has redundant entries.
      for (std::size_t i = choices.size(); i-- > 0;) {
        if (std::find(choices.begin(), choices.begin() + i, choices[i]) == choices.begin() + i)
          continue;
        beam.erase(beam.begin() + i);
        break;
      }
    }
  }
  auto position = std::lower_bound(beam.begin(), beam.end(), node,
      [](const Node& a, const Node& b) { return cheaper(a.line, b.line); });
  if (beam.size() < width || position != beam.end()) {
    beam.insert(position, std::move(node));
    if (beam.size() > width) beam.pop_back();
  }
}

// Tracks the location and orientation of each of the four labeled cross edges.
constexpr int CROSS_COORDINATES = 24 * 24 * 24 * 24;
using CrossEdges = std::array<int, 4>;

CrossEdges crossEdges(const CubieState& state) {
  CrossEdges edges{};
  for (int i = 0; i < 12; ++i) {
    const int piece = state.ep(i) - 4;
    if (piece >= 0 && piece < 4) edges[piece] = 2 * i + state.eo(i);
  }
  return edges;
}

int encode(const CrossEdges& edges) {
  int code = 0;
  for (int edge : edges) code = code * 24 + edge;
  return code;
}

struct CrossTable {
  std::array<std::array<int, 24>, 18> transition{};
  std::vector<int8_t> distance = std::vector<int8_t>(CROSS_COORDINATES, -1);

  CrossTable() {
    for (int m = 0; m < 18; ++m) {
      const auto& move = engineTables().moveCubie[m];
      for (int i = 0; i < 12; ++i) {
        for (int flip = 0; flip < 2; ++flip)
          transition[m][2 * move.ep(i) + flip] = 2 * i + (flip ^ move.eo(i));
      }
    }
    std::vector<CrossEdges> queue{crossEdges(solvedCubie())};
    distance[encode(queue.front())] = 0;
    for (std::size_t i = 0; i < queue.size(); ++i) {
      const auto edges = queue[i];
      const auto nextDistance = distance[encode(edges)] + 1;
      for (int m = 0; m < 18; ++m) {
        const auto next = moved(edges, m);
        auto& seen = distance[encode(next)];
        if (seen >= 0) continue;
        seen = nextDistance;
        queue.push_back(next);
      }
    }
  }

  CrossEdges moved(CrossEdges edges, int move) const {
    for (int& edge : edges) edge = transition[move][edge];
    return edges;
  }
};

int slots(const CubieState& state) {
  return solvedSlotMask(recolourCubie(state));
}

int slotCount(int mask) {
  return (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1) + ((mask >> 3) & 1);
}

void crossVisit(const Node& start, const CrossTable& table, CrossEdges edges, int remaining,
                Moves& path, std::array<std::vector<Node>, 5>& beams, Search& search) {
  if (!search.spend()) return;
  const int distance = table.distance[encode(edges)];
  if (distance == 0) {
    if (remaining == 0) {
      const auto state = applyMovesCubie(start.state, path);
      const int n = slotCount(slots(state));
      retain(beams[n], advance(start, path, state, "cross"), search.options.beamWidth);
    }
    return;
  }
  if (distance > remaining) return;
  for (int m = 0; m < 18 && search.result.stop == Stop::Finished; ++m) {
    const auto family = static_cast<MoveFamily>(m / 3);
    if (!path.empty() && family == path.back().family) continue;
    path.push_back({family, static_cast<int8_t>(m % 3 == 2 ? -1 : m % 3 + 1)});
    crossVisit(start, table, table.moved(edges, m), remaining - 1, path, beams, search);
    path.pop_back();
  }
}

struct Action {
  Moves moves;
  CubieState effect;
  std::size_t score;
};

Action action(Moves moves) {
  auto effect = applyMovesCubie(solvedCubie(), moves);
  const auto score = count(moves).heuristic();
  return {std::move(moves), effect, score};
}

const std::vector<Action>& f2lActions() {
  static const auto actions = [] {
    std::vector<Action> out;
    for (int8_t u : {1, -1, 2}) out.push_back(action({{MoveFamily::U, u}}));
    for (auto face : {MoveFamily::R, MoveFamily::L, MoveFamily::F, MoveFamily::B})
      for (int8_t side : {1, -1})
        for (int8_t u : {1, -1, 2})
          out.push_back(action({{face, side}, {MoveFamily::U, u}, {face, static_cast<int8_t>(-side)}}));
    return out;
  }();
  return actions;
}

// Distances in a projection containing only the target pair. Used to order
// the local frontier; an actual insertion still has to preserve solved work.
int pairCoordinate(const CubieState& state, int corner, int edge) {
  int c = 0, e = 0;
  for (int i = 0; i < 8; ++i) if (state.cp(i) == corner) c = 3 * i + state.co(i);
  for (int i = 0; i < 12; ++i) if (state.ep(i) == edge) e = 2 * i + state.eo(i);
  return 24 * c + e;
}

using PairDistances = std::array<std::array<int, 576>, 4>;

const PairDistances& pairDistances() {
  static const auto distances = [] {
    PairDistances table{};
    for (int slot = 0; slot < 4; ++slot) {
      auto& row = table[slot];
      row.fill(99);
      std::vector<CubieState> queue{solvedCubie()};
      row[pairCoordinate(queue.front(), 4 + slot, 8 + slot)] = 0;
      for (std::size_t i = 0; i < queue.size(); ++i) {
        const auto state = queue[i];
        const int distance = row[pairCoordinate(state, 4 + slot, 8 + slot)];
        for (const auto& a : f2lActions()) {
          const auto next = multiplyCubie(state, a.effect);
          auto& stored = row[pairCoordinate(next, 4 + slot, 8 + slot)];
          if (stored != 99) continue;
          stored = distance + 1;
          queue.push_back(next);
        }
      }
    }
    return table;
  }();
  return distances;
}

int pairPriority(const CubieState& state, int mask, int newMask, int targets) {
  int best = 99;
  const auto& distances = pairDistances();
  for (int slot = 0; slot < 4; ++slot) {
    if (targets & (1 << slot))
      best = std::min(best, distances[slot][pairCoordinate(state, 4 + slot, 8 + slot)]);
  }
  return best + slotCount(mask & ~newMask);
}

struct Yaw {
  Move move;
  CubieState effect;
  std::array<MoveFamily, 6> faces{};
};

const std::array<Yaw, 3>& f2lYaws() {
  static const auto variants = [] {
    std::array<Yaw, 3> out{};
    const auto& table = engineTables().moveCubie;
    const int8_t amounts[] = {1, -1, 2};
    for (std::size_t i = 0; i < out.size(); ++i) {
      auto& yaw = out[i];
      yaw.move = {MoveFamily::y, amounts[i]};
      yaw.effect = table[moveIndex(yaw.move)];
      const auto inverse = invertCubie(yaw.effect);
      for (int face = 0; face < 6; ++face) {
        const auto mapped = multiplyCubie(multiplyCubie(inverse, table[face * 3]), yaw.effect);
        int candidate = 0;
        while (candidate < 6 && !(table[candidate * 3] == mapped)) ++candidate;
        if (candidate == 6) throw std::logic_error("cannot map F2L face through yaw");
        yaw.faces[face] = static_cast<MoveFamily>(candidate);
      }
    }
    return out;
  }();
  return variants;
}

void retainF2l(const Node& start, const Moves& path, const CubieState& state,
               std::vector<Node>& beam, Search& search) {
  const auto width = search.options.beamWidth;
  retain(beam, advance(start, path, state, "f2l"), width, true);
  const auto direct = count(path);
  if (direct.frontTurns + 2 * direct.backTurns <= 2) return;

  // The yaw is a physical move. Relabel the insert so it solves the same
  // pieces, then carry the new orientation forward into the next decision.
  for (const auto& yaw : f2lYaws()) {
    if (!search.spend()) return;
    Moves rotated{yaw.move};
    for (auto move : path) {
      move.family = yaw.faces[static_cast<unsigned>(move.family)];
      rotated.push_back(move);
    }
    if (count(rotated).heuristic() >= direct.heuristic()) continue;
    retain(beam, advance(start, rotated, multiplyCubie(state, yaw.effect), "f2l"), width, true);
  }
}

void f2l(const Node& start, std::array<std::vector<Node>, 5>& beams, Search& search,
         std::optional<int> target = std::nullopt) {
  struct Partial { CubieState state; Moves path; int priority; std::size_t score; };
  const int mask = slots(start.state);
  const int targets = target.value_or(15) & ~mask;
  std::vector<Partial> level{{start.state, {}, 0, 0}};
  std::unordered_set<std::string> visited{key(start.state)};
  bool found = false;
  for (int depth = 1; depth <= 5 && !level.empty(); ++depth) {
    std::vector<Partial> next;
    for (const auto& node : level) {
      for (const auto& candidate : f2lActions()) {
        if (!search.spend()) return;
        const auto state = multiplyCubie(node.state, candidate.effect);
        const auto view = recolourCubie(state);
        const int newMask = solvedSlotMask(view);
        const bool progress = newMask != mask && (newMask & mask) == mask &&
                              (!target || newMask == *target) && crossDone(view);
        if (!progress && (depth == 5 || visited.count(key(state)))) continue;
        auto path = node.path;
        path.insert(path.end(), candidate.moves.begin(), candidate.moves.end());
        if (progress) {
          found = true;
          retainF2l(start, path, state, beams[slotCount(newMask)], search);
        } else {
          next.push_back({state, std::move(path), pairPriority(view, mask, newMask, targets),
                          node.score + candidate.score});
        }
      }
    }
    if (depth >= 3 && found) break;
    std::stable_sort(next.begin(), next.end(), [](const Partial& a, const Partial& b) {
      if (a.priority != b.priority) return a.priority < b.priority;
      return a.score < b.score;
    });
    level.clear();
    for (auto& candidate : next) {
      if (!visited.insert(key(candidate.state)).second) continue;
      level.push_back(std::move(candidate));
      if (level.size() == 128) break;
    }
  }
}

enum class Look { EdgeOrientation, Orientation, CornerPermutation, Permutation, Auf };

struct LookStage {
  Look goal;
  const char* name;
  const std::vector<Action>* actions;
  int attempts = 1;
};

Moves setup(MoveFamily family, int amount) {
  if (amount == 0) return {};
  return {{family, static_cast<int8_t>(amount == 3 ? -1 : amount)}};
}

void addSetups(std::vector<Action>& actions, std::string_view alg) {
  const auto base = parse(alg);
  for (int y = 0; y < 4; ++y) {
    for (int u = 0; u < 4; ++u) {
      // Conjugate the notation frame, retaining rotations in the base algorithm.
      Moves moves = setup(MoveFamily::U, u);
      const auto& table = engineTables().moveCubie;
      const auto yaw = y == 0 ? solvedCubie() : table[moveIndex(setup(MoveFamily::y, y).front())];
      const auto inverse = invertCubie(yaw);
      for (auto move : base) {
        const auto target = multiplyCubie(multiplyCubie(yaw, table[moveIndex(move)]), inverse);
        const auto mapped = std::find(table.begin(), table.end(), target);
        if (mapped == table.end()) throw std::logic_error("cannot rotate algorithm notation");
        const int i = static_cast<int>(mapped - table.begin());
        moves.push_back({static_cast<MoveFamily>(i / 3), static_cast<int8_t>(i % 3 == 2 ? -1 : i % 3 + 1)});
      }
      actions.push_back(action(std::move(moves)));
    }
  }
}

struct Catalogue {
  std::vector<Action> eo, oll, co, cp, pll, ep, auf;

  Catalogue() {
    for (int i = 1; i <= 57; ++i) {
      const auto& alg = ollAlgs()[i - 1];
      addSetups(oll, alg);
      if (i == 44 || i == 45) addSetups(eo, alg);
      if (i >= 21 && i <= 27) addSetups(co, alg);
    }
    for (const auto& [name, alg] : pllAlgs()) {
      addSetups(pll, alg);
      if (name == "T" || name == "Y") addSetups(cp, alg);
      if (name == "Ua" || name == "Ub" || name == "H" || name == "Z") addSetups(ep, alg);
    }
    for (int u = 1; u < 4; ++u) auf.push_back(action(setup(MoveFamily::U, u)));
  }
};

bool reached(const CubieState& state, Look goal, int color) {
  if (state.ct(3) != color) return false;
  const auto view = recolourCubie(state);
  if (!f2lDone(view)) return false;
  if (goal == Look::EdgeOrientation) return eoDone(view);
  if (!ollDone(view)) return false;
  if (goal == Look::Orientation) return true;
  if (goal == Look::CornerPermutation) return cornersPermuted(view);
  if (!pllDone(view)) return false;
  return goal != Look::Auf || isSolvedCubie(view);
}

std::vector<Node> look(const Node& node, const LookStage& stage, Search& search) {
  if (reached(node.state, stage.goal, search.options.crossColor)) return {node};
  std::vector<Node> out;
  for (const auto& candidate : *stage.actions) {
    if (!search.spend()) break;
    const auto state = multiplyCubie(node.state, candidate.effect);
    auto line = advance(node, candidate.moves, state, stage.name);
    if (reached(state, stage.goal, search.options.crossColor)) {
      retain(out, std::move(line), search.options.beamWidth);
    } else if (stage.attempts == 2) {
      auto more = look(line, {stage.goal, stage.name, stage.actions, 1}, search);
      for (auto& match : more) retain(out, std::move(match), search.options.beamWidth);
    }
  }
  return out;
}

void finish(std::vector<Node> nodes, const CubieState& initial, Search& search) {
  static const Catalogue catalogue;
  const auto& c = catalogue;
  const auto stages = search.options.repertoire == Repertoire::TwoLook
      ? std::vector<LookStage>{{Look::EdgeOrientation, "eoll", &c.eo, 2},
          {Look::Orientation, "ocll", &c.co}, {Look::CornerPermutation, "cpll", &c.cp},
          {Look::Permutation, "epll", &c.ep}, {Look::Auf, "auf", &c.auf}}
      : std::vector<LookStage>{{Look::Orientation, "oll", &c.oll},
          {Look::Permutation, "pll", &c.pll}, {Look::Auf, "auf", &c.auf}};
  std::vector<Node> completed;
  for (auto& node : nodes) {
    std::vector<Node> beam{std::move(node)};
    for (const auto& stage : stages) {
      std::vector<Node> next;
      for (const auto& branch : beam) {
        for (auto& candidate : look(branch, stage, search))
          retain(next, std::move(candidate), search.options.beamWidth);
      }
      beam = std::move(next);
    }
    for (auto& candidate : beam) {
      const auto choice = firstChoice(candidate.line);
      auto same = std::find_if(completed.begin(), completed.end(), [&](const Node& entry) {
        return firstChoice(entry.line) == choice;
      });
      if (same == completed.end()) completed.push_back(std::move(candidate));
      else if (cheaper(candidate.line, same->line)) *same = std::move(candidate);
    }
    if (search.result.stop != Stop::Finished) break;
  }
  std::sort(completed.begin(), completed.end(), [](const Node& a, const Node& b) {
    return cheaper(a.line, b.line);
  });
  for (auto& candidate : completed) {
    const auto facelets = applyMovesFacelets(cubieToFacelets(initial), candidate.line.moves);
    if (!isSolvedFacelets(facelets)) throw std::logic_error("candidate failed independent replay");
    candidate.line.finalState = facelets;
    search.result.lines.push_back(std::move(candidate.line));
    if (search.result.lines.size() == search.options.lines) break;
  }
}

void validateOptions(const Options& options) {
  if (options.crossColor < 0 || options.crossColor >= 6 ||
      options.beamWidth < 1 || options.beamWidth > 32 ||
      options.lines < 1 || options.lines > options.beamWidth ||
      options.workLimit > 10000000)
    throw std::invalid_argument("invalid cross color, beam width, line count or work limit");
}

Assessment assess(const Decision& decision, const Moves& played,
                  const FaceletArray& endpoint, const Result* continuation) {
  if (decision.alternatives.stop == Stop::Cancelled) return {};
  const auto mechanical = static_cast<long long>(count(played).baseline());

  // Prefer a same-state replacement when it establishes a large loss.
  // Removing a loop also preserves the exact frame for subsequent moves.
  std::optional<Moves> replacement;
  for (const auto& line : decision.alternatives.lines) {
    auto state = decision.startState;
    for (std::size_t i = 0; i < line.moves.size(); ++i) {
      state = applyMoveFacelets(state, line.moves[i]);
      if (state != endpoint) continue;
      Moves prefix(line.moves.begin(), line.moves.begin() + i + 1);
      if (!replacement || count(prefix).baseline() < count(*replacement).baseline())
        replacement = std::move(prefix);
      break;
    }
  }
  Moves shortened;
  std::vector<FaceletArray> states{decision.startState};
  for (const auto move : played) {
    const auto state = applyMoveFacelets(states.back(), move);
    const auto found = std::find(states.begin(), states.end(), state);
    if (found == states.end()) {
      states.push_back(state);
      shortened.push_back(move);
    } else {
      const auto index = static_cast<std::size_t>(found - states.begin());
      shortened.resize(index);
      states.resize(index + 1);
    }
  }
  if (shortened.size() < played.size() &&
      (!replacement || count(shortened).baseline() < count(*replacement).baseline()))
    replacement = std::move(shortened);

  if (replacement) {
    const auto loss = mechanical - static_cast<long long>(count(*replacement).baseline());
    if (loss >= 6) return {Grade::Blunder, "same-state-replacement", loss, std::move(*replacement)};
    if (loss >= 3) return {Grade::Inaccuracy, "same-state-replacement", loss, std::move(*replacement)};
  }

  if (decision.alternatives.stop != Stop::Finished || decision.alternatives.lines.empty() ||
      (continuation && (continuation->stop != Stop::Finished || continuation->lines.empty())))
    return {};
  const auto& alternative = decision.alternatives.lines.front();
  const auto remaining = continuation ? continuation->lines.front().counts.heuristic() : 0;
  const auto loss = static_cast<long long>(count(played).heuristic()) + static_cast<long long>(remaining) -
                    static_cast<long long>(alternative.counts.heuristic());
  if (loss >= 3) return {Grade::Inaccuracy, "searched-continuations", loss, alternative.moves};
  if (loss <= -2) return {Grade::Great, "searched-continuations", loss, alternative.moves};
  return {Grade::Good, "searched-continuations", loss, alternative.moves};
}

std::optional<SamePair> comparePair(const Decision& decision, const Moves& played,
                                    const FaceletArray& endpoint, const Options& options) {
  if (decision.phase != "f2l" || decision.alternatives.stop != Stop::Finished ||
      decision.alternatives.work >= options.workLimit)
    return std::nullopt;

  const auto initial = validate(decision.startState);
  const auto start = crossDown({initial, {}}, options.crossColor);
  CubieState actualView{};
  if (!reframeCubie(validate(endpoint), -1, start.state.ct(2), options.crossColor, -1, actualView))
    return std::nullopt;
  const int oldMask = slots(start.state);
  const int target = solvedSlotMask(actualView);
  const int added = target & ~oldMask;
  if (!crossDone(actualView) || (target & oldMask) != oldMask || slotCount(added) != 1)
    return std::nullopt;

  auto local = options;
  local.workLimit = std::min<std::size_t>(20000, options.workLimit - decision.alternatives.work);
  Search search{local, {}};
  std::array<std::vector<Node>, 5> beams;
  f2l(start, beams, search, target);
  if (search.result.stop == Stop::Cancelled) return std::nullopt;
  const auto actualCounts = count(played);
  for (auto& candidate : beams[slotCount(target)]) {
    auto& line = candidate.line;
    if (line.moves == played || line.counts.heuristic() > actualCounts.heuristic()) continue;
    line.finalState = applyMovesFacelets(decision.startState, line.moves);
    CubieState view{};
    if (!reframeCubie(validate(line.finalState), -1, start.state.ct(2), options.crossColor, -1, view) ||
        !crossDone(view) || solvedSlotMask(view) != target)
      throw std::logic_error("same-pair line failed independent replay");

    SamePair pair{{}, {}, actualCounts, std::move(line)};
    for (int i = 0; i < 4; ++i) {
      if (added & (1 << i)) pair.slot = SLOT_NAMES[i];
      if (target & (1 << i)) pair.solvedSlots.emplace_back(SLOT_NAMES[i]);
    }
    return pair;
  }
  return std::nullopt;
}

std::string firstPair(const FaceletArray& initial, const Moves& moves, int front, int down,
                      int oldMask) {
  auto state = initial;
  for (const auto move : moves) {
    state = applyMoveFacelets(state, move);
    CubieState view{};
    reframeCubie(validate(state), -1, front, down, -1, view);
    const int mask = solvedSlotMask(view);
    const int added = mask & ~oldMask;
    if (!crossDone(view) || !added) continue;
    if ((mask & oldMask) != oldMask || slotCount(added) != 1) return {};
    for (int i = 0; i < 4; ++i)
      if (added & (1 << i)) return SLOT_NAMES[i];
  }
  return {};
}

std::optional<PairOrder> compareOrder(const Decision& decision, Moves played, std::size_t end,
                                     std::vector<Line>& candidates, int color) {
  if (candidates.empty() || decision.alternatives.stop == Stop::Cancelled) return std::nullopt;
  const auto start = crossDown({validate(decision.startState), {}}, color);
  const int front = start.state.ct(2);
  const int oldMask = slots(start.state);
  const auto playedFirst = firstPair(decision.startState, played, front, color, oldMask);
  if (playedFirst.empty()) return std::nullopt;

  auto playedEnd = applyMovesFacelets(decision.startState, played);
  CubieState view{};
  reframeCubie(validate(playedEnd), -1, front, color, -1, view);
  if (!f2lDone(view)) return std::nullopt;

  // The F2L beam already ranks these lines by their cost to the shared goal.
  for (auto& line : candidates) {
    auto otherFirst = firstPair(decision.startState, line.moves, front, color, oldMask);
    if (otherFirst.empty() || otherFirst == playedFirst) continue;
    line.finalState = applyMovesFacelets(decision.startState, line.moves);
    reframeCubie(validate(line.finalState), -1, front, color, -1, view);
    if (!f2lDone(view)) throw std::logic_error("pair-order line failed independent replay");
    const auto counts = count(played);
    return PairOrder{end, playedFirst, std::move(otherFirst),
                     {std::move(played), {}, counts, playedEnd}, std::move(line)};
  }
  return std::nullopt;
}

std::optional<LastSlotSkip> compareLastSlot(const Decision& decision, const Moves& played,
                                            const FaceletArray& endpoint, const Options& options) {
  if (decision.phase != "f2l") return std::nullopt;
  const auto initial = validate(decision.startState);
  const auto start = crossDown({initial, {}}, options.crossColor);
  if (!crossDone(recolourCubie(start.state)) || slotCount(slots(start.state)) != 3)
    return std::nullopt;

  CubieState actualView{};
  if (!reframeCubie(validate(endpoint), -1, start.state.ct(2), options.crossColor, -1, actualView) ||
      !crossDone(actualView) || !f2lDone(actualView) || ollDone(actualView))
    return std::nullopt;

  const bool playedEo = eoDone(actualView);
  static const std::vector<Action> inserts = [] {
    static constexpr const char* TRIGGERS[] = {
      "R U R'", "R U' R'", "R U2 R'",
      "F' U' F", "F' U F", "F' U2 F",
      "R' U' R", "R' U R", "R' U2 R",
      "L' U' L", "L' U L", "L' U2 L",
      "R' F R F'", "F R' F' R", "L F' L' F", "F' L F L'",
      "R U' R' U2 R U' R'", "R U2 R' U' R U R'",
      "R U' R' F R' F' R", "R' F R U R' F' R",
      "F' U' F U R U' R'", "R U' R' U R U2 R'",
      "R U2 R2 U' R2 U' R'", "R U' R' U' R U' R'",
    };
    std::vector<Action> out;
    for (const char* trig : TRIGGERS) addSetups(out, trig);
    return out;
  }();

  std::optional<Line> bestSkip;
  std::optional<Line> bestEo;
  auto consider = [&](const Moves& candidateMoves, const CubieState& afterState) {
    if (candidateMoves.empty() || candidateMoves == played) return;
    if (afterState.ct(3) != options.crossColor) return;
    const auto view = recolourCubie(afterState);
    if (!crossDone(view) || !f2lDone(view)) return;
    const bool isSkip = ollDone(view);
    const bool isEo = !playedEo && eoDone(view);
    if (!isSkip && !isEo) return;

    Moves fullMoves = start.line.moves;
    fullMoves.insert(fullMoves.end(), candidateMoves.begin(), candidateMoves.end());
    Line line;
    line.moves = std::move(fullMoves);
    line.counts = count(line.moves);
    line.finalState = applyMovesFacelets(decision.startState, line.moves);

    // Independent replay verification.
    CubieState replayView{};
    if (!reframeCubie(validate(line.finalState), -1, start.state.ct(2), options.crossColor, -1, replayView) ||
        !crossDone(replayView) || !f2lDone(replayView) ||
        (isSkip ? !ollDone(replayView) : !eoDone(replayView)))
      return;

    auto& target = isSkip ? bestSkip : bestEo;
    if (!target || cheaper(line, *target)) target = std::move(line);
  };

  for (const auto& candidate : inserts) {
    const auto after = multiplyCubie(start.state, candidate.effect);
    consider(candidate.moves, after);
  }
  if (!bestSkip && !bestEo) return std::nullopt;
  const bool pickedSkip = bestSkip.has_value();
  return LastSlotSkip{pickedSkip ? "oll-skip" : "eo-oriented", count(played), playedEo,
                      std::move(pickedSkip ? *bestSkip : *bestEo)};
}

}  // namespace

std::string_view gradeName(Grade grade) {
  switch (grade) {
    case Grade::Good: return "Good";
    case Grade::Great: return "Great";
    case Grade::Inaccuracy: return "Inaccuracy";
    case Grade::Blunder: return "Blunder";
    case Grade::Unclear: return "Unclear";
  }
  return "Unclear";
}

Counts count(const std::vector<cube::Move>& moves) {
  Counts counts;
  for (auto move : moves) {
    if (cube::isRotation(move)) ++counts.rotations;
    else {
      ++counts.turns;
      if (move.family == MoveFamily::F || move.family == MoveFamily::f) ++counts.frontTurns;
      if (move.family == MoveFamily::B || move.family == MoveFamily::b) ++counts.backTurns;
    }
  }
  return counts;
}

cube::CubieState validate(const cube::FaceletArray& facelets) {
  CubieState state{};
  if (!faceletsToCubie(facelets, state)) throw std::invalid_argument("invalid facelets");
  const auto view = recolourCubie(state);
  int twist = 0, flip = 0;
  for (int i = 0; i < 8; ++i) twist += view.co(i);
  for (int i = 0; i < 12; ++i) flip += view.eo(i);
  if (twist % 3 || flip % 2 ||
      parity(8, [&](int i) { return view.cp(i); }) != parity(12, [&](int i) { return view.ep(i); }))
    throw std::invalid_argument("unreachable 3x3 position");
  return state;
}

static Result explorePosition(const cube::FaceletArray& facelets, const Options& options,
                              std::vector<Line>* f2lLines) {
  validateOptions(options);
  const auto initial = validate(facelets);
  Search search{options, {}};
  if (options.cancelled && options.cancelled()) {
    search.result.stop = Stop::Cancelled;
    return search.result;
  }
  if (isSolvedCubie(initial)) {
    search.result.outerHtmCrossMinimum = 0;
    Line line;
    line.finalState = facelets;
    search.result.lines.push_back(std::move(line));
    return search.result;
  }
  auto start = crossDown({initial, {}}, options.crossColor);

  std::array<std::vector<Node>, 5> beams;
  const auto view = recolourCubie(start.state);
  if (crossDone(view)) {
    search.result.outerHtmCrossMinimum = 0;
    beams[slotCount(slots(start.state))].push_back(std::move(start));
  } else {
    static const CrossTable table;
    auto edges = crossEdges(view);
    const int minimum = table.distance[encode(edges)];
    search.result.outerHtmCrossMinimum = minimum;
    Moves path;
    for (int depth = minimum; depth <= minimum + 1 && search.result.stop == Stop::Finished; ++depth)
      crossVisit(start, table, edges, depth, path, beams, search);
  }
  for (std::size_t i = 0; i < 4 && search.result.stop == Stop::Finished; ++i)
    for (const auto& node : beams[i]) {
      f2l(node, beams, search);
      if (search.result.stop != Stop::Finished) break;
    }
  if (f2lLines)
    for (const auto& node : beams[4]) f2lLines->push_back(node.line);
  finish(std::move(beams[4]), initial, search);
  return search.result;
}

Result explore(const cube::FaceletArray& facelets, const Options& options) {
  return explorePosition(facelets, options, nullptr);
}

std::vector<Decision> review(const cube::FaceletArray& start, const std::vector<cube::Move>& actual,
                             const Options& options) {
  validateOptions(options);
  validate(start);
  if (!std::all_of(actual.begin(), actual.end(), validMove))
    throw std::invalid_argument("invalid actual move");
  if (!isSolvedFacelets(applyMovesFacelets(start, actual)))
    throw std::invalid_argument("actual sequence does not solve the supplied position");
  std::vector<Decision> decisions;
  std::vector<std::vector<Line>> f2lLines;
  std::optional<std::size_t> f2lEnd;
  auto state = start;
  int progress = -1;
  std::size_t terminal = 0;
  for (; terminal < actual.size(); ++terminal) {
    const auto i = terminal;
    CubieState current{};
    faceletsToCubie(state, current);
    if (isSolvedCubie(current)) {
      if (!f2lEnd) f2lEnd = i;
      break;
    }
    CubieState view{};
    reframeCubie(current, -1, -1, options.crossColor, -1, view);
    int next = 0;
    std::string phase = "cross";
    if (crossDone(view)) {
      next = 1 + slotCount(solvedSlotMask(view));
      phase = "f2l";
      if (f2lDone(view)) {
        if (!f2lEnd) f2lEnd = i;
        phase = "oll";
        const bool twoLook = options.repertoire == Repertoire::TwoLook;
        if (twoLook) {
          phase = "eoll";
          if (eoDone(view)) { next = 6; phase = "ocll"; }
        }
        if (ollDone(view)) {
          next = 7;
          phase = twoLook ? "cpll" : "pll";
          if (twoLook && cornersPermuted(view)) { next = 8; phase = "epll"; }
          if (pllDone(view)) { next = 9; phase = "auf"; }
        }
      }
    }
    if (next > progress) {
      progress = next;
      Moves suffix(actual.begin() + i, actual.end());
      auto& lines = f2lLines.emplace_back();
      const bool compareOrders = phase == "f2l" && next < 4;
      decisions.push_back({i, phase, state, count(suffix),
                           explorePosition(state, options, compareOrders ? &lines : nullptr)});
      if (decisions.back().alternatives.stop == Stop::Cancelled) break;
    }
    state = applyMoveFacelets(state, actual[i]);
  }
  if (!f2lEnd && isSolvedFacelets(state)) f2lEnd = terminal;
  for (std::size_t i = 0; i < decisions.size(); ++i) {
    auto& decision = decisions[i];
    const auto* next = i + 1 < decisions.size() ? &decisions[i + 1] : nullptr;
    decision.end = next ? next->start : terminal;
    if (decision.end <= decision.start || (!next && !isSolvedFacelets(state))) continue;
    const Moves played(actual.begin() + decision.start, actual.begin() + decision.end);
    const auto& endpoint = next ? next->startState : state;
    decision.assessment = assess(decision, played, endpoint, next ? &next->alternatives : nullptr);
    decision.samePair = comparePair(decision, played, endpoint, options);
    decision.lastSlotSkip = compareLastSlot(decision, played, endpoint, options);
    if (f2lEnd && *f2lEnd > decision.start && !f2lLines[i].empty()) {
      Moves throughF2l(actual.begin() + decision.start, actual.begin() + *f2lEnd);
      decision.pairOrder = compareOrder(decision, std::move(throughF2l), *f2lEnd,
                                       f2lLines[i], options.crossColor);
    }
  }
  return decisions;
}

}  // namespace cfop
