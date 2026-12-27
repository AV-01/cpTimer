#include "CubeEngine.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstring>
#include <limits>
#include <map>
#include <random>
#include <set>
#include <stdexcept>

namespace cube {

namespace {

constexpr std::array<std::array<int, 3>, 6> NORMALS = {{
    {0, 1, 0},   // U
    {1, 0, 0},   // R
    {0, 0, 1},   // F
    {0, -1, 0},  // D
    {-1, 0, 0},  // L
    {0, 0, -1},  // B
}};

constexpr std::array<std::array<int, 3>, 8> CORNER_FACELETS = {{
    {8, 9, 20},   // URF
    {6, 18, 38},  // UFL
    {0, 36, 47},  // ULB
    {2, 45, 11},  // UBR
    {29, 26, 15}, // DFR
    {27, 44, 24}, // DLF
    {33, 53, 42}, // DBL
    {35, 17, 51}, // DRB
}};

constexpr std::array<std::array<int, 2>, 12> EDGE_FACELETS = {{
    {5, 10},  // UR
    {7, 19},  // UF
    {3, 37},  // UL
    {1, 46},  // UB
    {32, 16}, // DR
    {28, 25}, // DF
    {30, 43}, // DL
    {34, 52}, // DB
    {23, 12}, // FR
    {21, 41}, // FL
    {50, 39}, // BL
    {48, 14}, // BR
}};

std::array<int, 3> faceletPosition(int face, int r, int c) {
  switch (face) {
    case 0: return {c - 1, 1, r - 1};     // U
    case 3: return {c - 1, -1, 1 - r};    // D
    case 2: return {c - 1, 1 - r, 1};     // F
    case 5: return {1 - c, 1 - r, -1};    // B
    case 1: return {1, 1 - r, 1 - c};     // R
    default: return {-1, 1 - r, c - 1};   // L
  }
}

std::array<int, 3> rotateCw(const std::array<int, 3>& v, int axis) {
  if (axis == 0) return {v[0], v[2], -v[1]};
  if (axis == 1) return {-v[2], v[1], v[0]};
  return {v[1], -v[0], v[2]};
}

struct FamilySpec {
  int axis;
  int layers[3];
  int layerCount;
  int dir;
};

constexpr FamilySpec FAMILY_SPECS[18] = {
    {1, {1, 0, 0}, 1, 1},      // U
    {1, {-1, 0, 0}, 1, -1},    // D
    {0, {1, 0, 0}, 1, 1},      // R
    {0, {-1, 0, 0}, 1, -1},    // L
    {2, {1, 0, 0}, 1, 1},      // F
    {2, {-1, 0, 0}, 1, -1},    // B
    {1, {0, 1, 0}, 2, 1},      // u
    {1, {-1, 0, 0}, 2, -1},    // d
    {0, {0, 1, 0}, 2, 1},      // r
    {0, {-1, 0, 0}, 2, -1},    // l
    {2, {0, 1, 0}, 2, 1},      // f
    {2, {-1, 0, 0}, 2, -1},    // b
    {0, {0, 0, 0}, 1, -1},     // M
    {1, {0, 0, 0}, 1, -1},     // E
    {2, {0, 0, 0}, 1, 1},      // S
    {0, {-1, 0, 1}, 3, 1},     // x
    {1, {-1, 0, 1}, 3, 1},     // y
    {2, {-1, 0, 1}, 3, 1},     // z
};

std::array<uint8_t, 54> computeFaceletPerm(MoveFamily family, int quarters) {
  const auto& spec = FAMILY_SPECS[static_cast<int>(family)];
  int turns = (((spec.dir * quarters) % 4) + 4) % 4;
  struct FL { std::array<int, 3> p, n; };
  std::array<FL, 54> all{};
  for (int f = 0; f < 6; ++f) {
    for (int i = 0; i < 9; ++i) {
      all[f * 9 + i] = {faceletPosition(f, i / 3, i % 3), NORMALS[f]};
    }
  }
  auto findIdx = [&](const std::array<int, 3>& p, const std::array<int, 3>& n) -> uint8_t {
    for (int i = 0; i < 54; ++i) {
      if (all[i].p == p && all[i].n == n) return static_cast<uint8_t>(i);
    }
    return 0;
  };
  std::array<uint8_t, 54> src{};
  for (int i = 0; i < 54; ++i) src[i] = static_cast<uint8_t>(i);
  for (int i = 0; i < 54; ++i) {
    int coord = all[i].p[spec.axis];
    bool hit = false;
    for (int k = 0; k < spec.layerCount; ++k) {
      if (spec.layers[k] == coord) { hit = true; break; }
    }
    if (!hit) continue;
    auto p = all[i].p;
    auto n = all[i].n;
    for (int t = 0; t < turns; ++t) {
      p = rotateCw(p, spec.axis);
      n = rotateCw(n, spec.axis);
    }
    src[findIdx(p, n)] = static_cast<uint8_t>(i);
  }
  return src;
}

CubieState stateFromPerm(const std::array<uint8_t, 54>& src) {
  std::array<std::pair<int, int>, 54> stickerCorner{};
  std::array<std::pair<int, int>, 54> stickerEdge{};
  for (int p = 0; p < 8; ++p)
    for (int k = 0; k < 3; ++k) stickerCorner[CORNER_FACELETS[p][k]] = {p, k};
  for (int p = 0; p < 12; ++p)
    for (int k = 0; k < 2; ++k) stickerEdge[EDGE_FACELETS[p][k]] = {p, k};

  CubieState s{};
  for (int i = 0; i < 8; ++i) {
    auto [p, k] = stickerCorner[src[CORNER_FACELETS[i][0]]];
    s.cp(i) = static_cast<uint8_t>(p);
    s.co(i) = static_cast<uint8_t>((3 - k) % 3);
  }
  for (int i = 0; i < 12; ++i) {
    auto [p, k] = stickerEdge[src[EDGE_FACELETS[i][0]]];
    s.ep(i) = static_cast<uint8_t>(p);
    s.eo(i) = static_cast<uint8_t>(k);
  }
  for (int f = 0; f < 6; ++f) {
    s.ct(f) = static_cast<uint8_t>(src[f * 9 + 4] / 9);
  }
  return s;
}

std::array<uint8_t, 54> composePerm(const std::array<uint8_t, 54>& a, const std::array<uint8_t, 54>& b) {
  std::array<uint8_t, 54> r{};
  for (int i = 0; i < 54; ++i) r[i] = a[b[i]];
  return r;
}

EngineTables buildEngineTables() {
  EngineTables t;
  for (int f = 0; f < 18; ++f) {
    auto fam = static_cast<MoveFamily>(f);
    auto p1 = computeFaceletPerm(fam, 1);
    auto p2 = composePerm(p1, p1);
    auto p3 = composePerm(p2, p1);
    t.moveFaceletPerm[f * 3 + 0] = p1;
    t.moveFaceletPerm[f * 3 + 1] = p2;
    t.moveFaceletPerm[f * 3 + 2] = p3;
    auto c1 = stateFromPerm(p1);
    auto c2 = multiplyCubie(c1, c1);
    auto c3 = multiplyCubie(c2, c1);
    t.moveCubie[f * 3 + 0] = c1;
    t.moveCubie[f * 3 + 1] = c2;
    t.moveCubie[f * 3 + 2] = c3;
  }

  const std::vector<std::vector<Move>> pre = {
      {},
      {{MoveFamily::x, 1}},
      {{MoveFamily::x, -1}},
      {{MoveFamily::x, 2}},
      {{MoveFamily::z, 1}},
      {{MoveFamily::z, -1}},
  };
  const std::vector<std::vector<Move>> post = {
      {},
      {{MoveFamily::y, 1}},
      {{MoveFamily::y, -1}},
      {{MoveFamily::y, 2}},
  };
  std::vector<std::vector<Move>> rotMoves;
  for (const auto& pr : pre) {
    for (const auto& po : post) {
      std::vector<Move> seq = pr;
      seq.insert(seq.end(), po.begin(), po.end());
      rotMoves.push_back(std::move(seq));
    }
  }
  std::stable_sort(rotMoves.begin(), rotMoves.end(),
                   [](const auto& a, const auto& b) { return a.size() < b.size(); });

  for (int c = 0; c < 24; ++c) {
    t.rotations[c].moves = rotMoves[c];
    CubieState st = solvedCubie();
    std::array<uint8_t, 54> cam{};
    for (int i = 0; i < 54; ++i) cam[i] = static_cast<uint8_t>(i);
    for (const auto& m : rotMoves[c]) {
      int idx = moveIndex(m);
      st = multiplyCubie(st, t.moveCubie[idx]);
      const auto& perm = t.moveFaceletPerm[idx];
      std::array<uint8_t, 54> next{};
      for (int i = 0; i < 54; ++i) next[i] = cam[perm[i]];
      cam = next;
    }
    t.rotations[c].state = st;
    t.rotations[c].cam = cam;
    t.gripFaces[c] = {static_cast<uint8_t>(cam[4] / 9), static_cast<uint8_t>(cam[22] / 9)};
  }

  for (int a = 0; a < 24; ++a) {
    for (int b = 0; b < 24; ++b) {
      const auto& target = t.rotations[b].state;
      for (int c = 0; c < 24; ++c) {
        if (multiplyCubie(t.rotations[a].state, t.rotations[c].state) == target) {
          t.rotBetween[a][b] = t.rotations[c].moves;
          break;
        }
      }
    }
  }

  // Precompute wide/slice -> outer face turns + rotation (algTrack.ts split)
  std::vector<std::vector<Move>> singles;
  singles.push_back({});
  for (int f = 0; f < 6; ++f) {
    for (int8_t amt : {1, -1, 2}) {
      singles.push_back({{static_cast<MoveFamily>(f), amt}});
    }
  }
  for (int f = 0; f < 18; ++f) {
    for (int ai = 0; ai < 3; ++ai) {
      const int idx = f * 3 + ai;
      const auto& target = t.moveCubie[idx];
      bool found = false;
      for (const auto& a : singles) {
        if (found) break;
        for (const auto& b : singles) {
          if (found) break;
          for (int r = 0; r < 24; ++r) {
            CubieState s = solvedCubie();
            for (const auto& x : a) s = multiplyCubie(s, t.moveCubie[moveIndex(x)]);
            for (const auto& x : b) s = multiplyCubie(s, t.moveCubie[moveIndex(x)]);
            s = multiplyCubie(s, t.rotations[r].state);
            if (s == target) {
              std::vector<Move> seq = a;
              seq.insert(seq.end(), b.begin(), b.end());
              seq.insert(seq.end(), t.rotations[r].moves.begin(), t.rotations[r].moves.end());
              t.splitWideOrSlice[idx] = std::move(seq);
              found = true;
              break;
            }
          }
        }
      }
    }
  }
  return t;
}

}  // namespace

const EngineTables& engineTables() {
  static const EngineTables* tables = new EngineTables(buildEngineTables());
  return *tables;
}

bool CubieState::operator==(const CubieState& o) const {
  return std::memcmp(data, o.data, 46) == 0;
}

CubieState solvedCubie() {
  CubieState s{};
  for (int i = 0; i < 8; ++i) s.cp(i) = static_cast<uint8_t>(i);
  for (int i = 0; i < 12; ++i) s.ep(i) = static_cast<uint8_t>(i);
  for (int i = 0; i < 6; ++i) s.ct(i) = static_cast<uint8_t>(i);
  return s;
}

CubieState multiplyCubie(const CubieState& a, const CubieState& b) {
  CubieState r{};
  for (int i = 0; i < 8; ++i) {
    uint8_t p = b.cp(i);
    r.cp(i) = a.cp(p);
    r.co(i) = static_cast<uint8_t>((a.co(p) + b.co(i)) % 3);
  }
  for (int i = 0; i < 12; ++i) {
    uint8_t p = b.ep(i);
    r.ep(i) = a.ep(p);
    r.eo(i) = static_cast<uint8_t>(a.eo(p) ^ b.eo(i));
  }
  for (int i = 0; i < 6; ++i) {
    r.ct(i) = a.ct(b.ct(i));
  }
  return r;
}

CubieState invertCubie(const CubieState& a) {
  CubieState r{};
  for (int i = 0; i < 8; ++i) {
    uint8_t p = a.cp(i);
    r.cp(p) = static_cast<uint8_t>(i);
    r.co(p) = static_cast<uint8_t>((3 - a.co(i)) % 3);
  }
  for (int i = 0; i < 12; ++i) {
    uint8_t p = a.ep(i);
    r.ep(p) = static_cast<uint8_t>(i);
    r.eo(p) = a.eo(i);
  }
  for (int i = 0; i < 6; ++i) {
    r.ct(a.ct(i)) = static_cast<uint8_t>(i);
  }
  return r;
}

CubieState applyMoveCubie(const CubieState& s, const Move& m) {
  return multiplyCubie(s, engineTables().moveCubie[moveIndex(m)]);
}

CubieState applyMovesCubie(const CubieState& s, const std::vector<Move>& moves) {
  CubieState cur = s;
  const auto& mt = engineTables().moveCubie;
  for (const auto& m : moves) cur = multiplyCubie(cur, mt[moveIndex(m)]);
  return cur;
}

FaceletArray applyMoveFacelets(const FaceletArray& f, const Move& m) {
  const auto& perm = engineTables().moveFaceletPerm[moveIndex(m)];
  FaceletArray out{};
  for (int i = 0; i < 54; ++i) out[i] = f[perm[i]];
  return out;
}

FaceletArray applyMovesFacelets(const FaceletArray& f, const std::vector<Move>& moves) {
  FaceletArray cur = f;
  for (const auto& m : moves) cur = applyMoveFacelets(cur, m);
  return cur;
}

std::string faceletsToString(const FaceletArray& f) {
  std::string s(54, 'U');
  for (int i = 0; i < 54; ++i) s[i] = FACES[f[i]];
  return s;
}

bool stringToFacelets(std::string_view s, FaceletArray& out) {
  if (s.size() != 54) return false;
  for (int i = 0; i < 54; ++i) {
    int f = faceIndex(s[i]);
    if (f < 0) return false;
    out[i] = static_cast<uint8_t>(f);
  }
  return true;
}

bool isSolvedFacelets(const FaceletArray& f) {
  for (int face = 0; face < 6; ++face) {
    uint8_t c = f[face * 9 + 4];
    for (int i = 0; i < 9; ++i) {
      if (f[face * 9 + i] != c) return false;
    }
  }
  return true;
}

FaceletArray cubieToFacelets(const CubieState& s) {
  FaceletArray out{};
  for (int f = 0; f < 6; ++f) out[9 * f + 4] = s.ct(f);
  for (int i = 0; i < 8; ++i) {
    const auto& places = CORNER_FACELETS[i];
    const auto& cols = CORNER_FACELETS[s.cp(i)];
    int o = s.co(i);
    out[places[o]] = static_cast<uint8_t>(cols[0] / 9);
    out[places[o == 2 ? 0 : o + 1]] = static_cast<uint8_t>(cols[1] / 9);
    out[places[o == 0 ? 2 : o - 1]] = static_cast<uint8_t>(cols[2] / 9);
  }
  for (int i = 0; i < 12; ++i) {
    const auto& places = EDGE_FACELETS[i];
    const auto& cols = EDGE_FACELETS[s.ep(i)];
    int o = s.eo(i);
    out[places[o]] = static_cast<uint8_t>(cols[0] / 9);
    out[places[1 - o]] = static_cast<uint8_t>(cols[1] / 9);
  }
  return out;
}

bool faceletsToCubie(const FaceletArray& col, CubieState& out) {
  for (int f = 0; f < 6; ++f) out.ct(f) = col[f * 9 + 4];
  bool validCentres = false;
  for (const auto& r : engineTables().rotations) {
    if (std::memcmp(r.state.data + 40, out.data + 40, 6) == 0) {
      validCentres = true;
      break;
    }
  }
  if (!validCentres) return false;

  uint16_t seenC = 0;
  for (int i = 0; i < 8; ++i) {
    std::array<uint8_t, 3> c = {col[CORNER_FACELETS[i][0]], col[CORNER_FACELETS[i][1]], col[CORNER_FACELETS[i][2]]};
    std::array<uint8_t, 3> sc = c;
    std::sort(sc.begin(), sc.end());
    int found = -1;
    for (int p = 0; p < 8; ++p) {
      std::array<uint8_t, 3> hc = {
          static_cast<uint8_t>(CORNER_FACELETS[p][0] / 9),
          static_cast<uint8_t>(CORNER_FACELETS[p][1] / 9),
          static_cast<uint8_t>(CORNER_FACELETS[p][2] / 9),
      };
      std::array<uint8_t, 3> shc = hc;
      std::sort(shc.begin(), shc.end());
      if (sc == shc) { found = p; break; }
    }
    if (found < 0 || (seenC & (1 << found))) return false;
    seenC |= (1 << found);
    uint8_t h0 = static_cast<uint8_t>(CORNER_FACELETS[found][0] / 9);
    uint8_t h1 = static_cast<uint8_t>(CORNER_FACELETS[found][1] / 9);
    int o = -1;
    for (int k = 0; k < 3; ++k) if (c[k] == h0) { o = k; break; }
    if (o < 0 || c[(1 + o) % 3] != h1) return false;
    out.cp(i) = static_cast<uint8_t>(found);
    out.co(i) = static_cast<uint8_t>(o);
  }

  uint16_t seenE = 0;
  for (int i = 0; i < 12; ++i) {
    uint8_t c0 = col[EDGE_FACELETS[i][0]], c1 = col[EDGE_FACELETS[i][1]];
    uint8_t lo = std::min(c0, c1), hi = std::max(c0, c1);
    int found = -1;
    for (int p = 0; p < 12; ++p) {
      uint8_t h0 = static_cast<uint8_t>(EDGE_FACELETS[p][0] / 9);
      uint8_t h1 = static_cast<uint8_t>(EDGE_FACELETS[p][1] / 9);
      if (std::min(h0, h1) == lo && std::max(h0, h1) == hi) { found = p; break; }
    }
    if (found < 0 || (seenE & (1 << found))) return false;
    seenE |= (1 << found);
    out.ep(i) = static_cast<uint8_t>(found);
    out.eo(i) = (c0 == static_cast<uint8_t>(EDGE_FACELETS[found][0] / 9)) ? 0 : 1;
  }
  return true;
}

CubieState recolourCubie(const CubieState& s) {
  for (const auto& r : engineTables().rotations) {
    if (std::memcmp(r.state.data + 40, s.data + 40, 6) == 0) {
      return multiplyCubie(invertCubie(r.state), s);
    }
  }
  return s;
}

bool reframeCubie(const CubieState& s, int wantUp, int wantFront, int wantDown, int wantLeft, CubieState& out) {
  for (const auto& r : engineTables().rotations) {
    CubieState t = multiplyCubie(s, r.state);
    if ((wantUp < 0 || t.ct(0) == wantUp) &&
        (wantFront < 0 || t.ct(2) == wantFront) &&
        (wantDown < 0 || t.ct(3) == wantDown) &&
        (wantLeft < 0 || t.ct(4) == wantLeft)) {
      out = recolourCubie(t);
      return true;
    }
  }
  return false;
}

bool isSolvedCubie(const CubieState& s) {
  CubieState r = recolourCubie(s);
  for (int i = 0; i < 8; ++i) if (r.cp(i) != i || r.co(i) != 0) return false;
  for (int i = 0; i < 12; ++i) if (r.ep(i) != i || r.eo(i) != 0) return false;
  return true;
}

namespace {

int parseFamilyChar(char ch, bool wideSuffix) {
  if (wideSuffix) {
    switch (ch) {
      case 'U': return static_cast<int>(MoveFamily::u);
      case 'D': return static_cast<int>(MoveFamily::d);
      case 'R': return static_cast<int>(MoveFamily::r);
      case 'L': return static_cast<int>(MoveFamily::l);
      case 'F': return static_cast<int>(MoveFamily::f);
      case 'B': return static_cast<int>(MoveFamily::b);
      default: return -1;
    }
  }
  switch (ch) {
    case 'U': return 0; case 'D': return 1; case 'R': return 2;
    case 'L': return 3; case 'F': return 4; case 'B': return 5;
    case 'u': return 6; case 'd': return 7; case 'r': return 8;
    case 'l': return 9; case 'f': return 10; case 'b': return 11;
    case 'M': return 12; case 'E': return 13; case 'S': return 14;
    case 'x': return 15; case 'y': return 16; case 'z': return 17;
    default: return -1;
  }
}

}  // namespace

bool parseAlg(std::string_view alg, std::vector<Move>& out, std::string* err) {
  out.clear();
  size_t i = 0;
  auto fail = [&](std::string msg) {
    if (err) *err = msg;
    return false;
  };
  while (i < alg.size()) {
    unsigned char ch = static_cast<unsigned char>(alg[i]);
    if (std::isspace(ch) || ch == '(' || ch == ')') {
      ++i;
      continue;
    }
    if (std::isdigit(ch)) return fail("parseAlg: layer prefix not supported");
    bool isOuterLetter = (ch == 'U' || ch == 'D' || ch == 'R' || ch == 'L' || ch == 'F' || ch == 'B');
    bool hasW = (i + 1 < alg.size() && alg[i + 1] == 'w');
    int fam = -1;
    if (isOuterLetter && hasW) {
      fam = parseFamilyChar(static_cast<char>(ch), true);
      i += 2;
    } else {
      fam = parseFamilyChar(static_cast<char>(ch), false);
      if (fam < 0) return fail(std::string("parseAlg: unexpected character '") + static_cast<char>(ch) + "'");
      if (hasW) return fail("parseAlg: 'w' cannot follow wide/slice/rotation");
      ++i;
    }
    int8_t amount = 1;
    if (i < alg.size() && alg[i] == '2') {
      amount = 2;
      ++i;
      if (i < alg.size() && alg[i] == '\'') ++i;
      else if (i + 2 < alg.size() && alg.substr(i, 3) == "\xE2\x80\x99") i += 3;
    } else if (i < alg.size() && alg[i] == '\'') {
      amount = -1;
      ++i;
    } else if (i + 2 < alg.size() && alg.substr(i, 3) == "\xE2\x80\x99") {
      amount = -1;
      i += 3;
    }
    if (i < alg.size() && std::isdigit(static_cast<unsigned char>(alg[i]))) {
      return fail("parseAlg: unsupported turn amount");
    }
    out.push_back({static_cast<MoveFamily>(fam), amount});
  }
  return true;
}

std::string formatMove(const Move& m) {
  static constexpr const char* NAMES[18] = {
      "U", "D", "R", "L", "F", "B",
      "Uw", "Dw", "Rw", "Lw", "Fw", "Bw",
      "M", "E", "S", "x", "y", "z",
  };
  std::string s = NAMES[static_cast<int>(m.family)];
  if (m.amount == 2) s += '2';
  else if (m.amount == -1) s += '\'';
  return s;
}

std::string formatAlg(const std::vector<Move>& moves) {
  std::string s;
  for (size_t i = 0; i < moves.size(); ++i) {
    if (i > 0) s += ' ';
    s += formatMove(moves[i]);
  }
  return s;
}

Move invertMove(const Move& m) {
  return {m.family, m.amount == 2 ? static_cast<int8_t>(2) : static_cast<int8_t>(-m.amount)};
}

std::vector<Move> invertAlg(const std::vector<Move>& moves) {
  std::vector<Move> out;
  out.reserve(moves.size());
  for (auto it = moves.rbegin(); it != moves.rend(); ++it) out.push_back(invertMove(*it));
  return out;
}

std::vector<Move> simplifyAlg(const std::vector<Move>& moves) {
  struct Group {
    int axis;
    std::vector<std::pair<MoveFamily, int>> turns;
  };
  std::vector<Group> groups;
  auto qOf = [](int8_t a) { return a == -1 ? 3 : static_cast<int>(a); };
  auto toAmt = [](int q) -> int8_t { return q == 1 ? 1 : (q == 2 ? 2 : -1); };
  for (const auto& m : moves) {
    int axis = moveAxis(m.family);
    if (groups.empty() || groups.back().axis != axis) groups.push_back({axis, {}});
    auto& g = groups.back();
    int idx = -1;
    for (int i = 0; i < static_cast<int>(g.turns.size()); ++i) {
      if (g.turns[i].first == m.family) { idx = i; break; }
    }
    int q = ((idx >= 0 ? g.turns[idx].second : 0) + qOf(m.amount)) % 4;
    if (q == 0) {
      if (idx >= 0) g.turns.erase(g.turns.begin() + idx);
    } else {
      if (idx >= 0) g.turns[idx].second = q;
      else g.turns.emplace_back(m.family, q);
    }
    if (g.turns.empty()) groups.pop_back();
  }
  std::vector<Move> out;
  for (const auto& g : groups) {
    for (const auto& [fam, q] : g.turns) out.push_back({fam, toAmt(q)});
  }
  return out;
}

std::vector<Move> stripRotations(const std::vector<Move>& moves) {
  std::vector<Move> out;
  CubieState rot = solvedCubie();
  const auto& T = engineTables();
  for (const auto& m : moves) {
    if (isRotation(m)) {
      rot = multiplyCubie(rot, T.moveCubie[moveIndex(m)]);
      continue;
    }
    CubieState target = multiplyCubie(multiplyCubie(rot, T.moveCubie[moveIndex(m)]), invertCubie(rot));
    for (int f = 0; f < 18; ++f) {
      bool matched = false;
      for (int8_t amt : {1, 2, -1}) {
        Move cand{static_cast<MoveFamily>(f), amt};
        if (T.moveCubie[moveIndex(cand)] == target) {
          out.push_back(cand);
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }
  return out;
}

std::string generateRandomScramble(int count) {
  static thread_local std::mt19937 rng(std::random_device{}());
  static constexpr const char* FAM[6] = {"U", "D", "L", "R", "F", "B"};
  static constexpr const char* MOD[3] = {"", "'", "2"};
  std::uniform_int_distribution<int> famDist(0, 5);
  std::uniform_int_distribution<int> modDist(0, 2);
  std::string out;
  int prev = -1;
  for (int i = 0; i < count; ++i) {
    int f;
    do { f = famDist(rng); } while (f == prev);
    prev = f;
    if (i > 0) out += ' ';
    out += FAM[f];
    out += MOD[modDist(rng)];
  }
  return out;
}

const std::array<std::string, 57>& ollAlgs() {
  static const std::array<std::string, 57> algs = {
      "R U2 R2 F R F' U2 R' F R F'",
      "F R U R' U' F' f R U R' U' f'",
      "f R U R' U' f' U' F R U R' U' F'",
      "f R U R' U' f' U F R U R' U' F'",
      "r' U2 R U R' U r",
      "r U2 R' U' R U' r'",
      "r U R' U R U2 r'",
      "l' U' L U' L' U2 l",
      "R U R' U' R' F R2 U R' U' F'",
      "R U R' U R' F R F' R U2 R'",
      "r U R' U R' F R F' R U2 r'",
      "M' R' U' R U' R' U2 R U' R r'",
      "F U R U' R2 F' R U R U' R'",
      "R' F R U R' F' R F U' F'",
      "l' U' l L' U' L U l' U l",
      "r U r' R U R' U' r U' r'",
      "F R' F' R2 r' U R U' R' U' M'",
      "r U R' U R U2 r2 U' R U' R' U2 r",
      "r' R U R U R' U' M' R' F R F'",
      "r U R' U' M2 U R U' R' U' M'",
      "R U2 R' U' R U R' U' R U' R'",
      "R U2 R2 U' R2 U' R2 U2 R",
      "R2 D' R U2 R' D R U2 R",
      "r U R' U' r' F R F'",
      "F' r U R' U' r' F R",
      "R U2 R' U' R U' R'",
      "R U R' U R U2 R'",
      "r U R' U' r' R U R U' R'",
      "R U R' U' R U' R' F' U' F R U R'",
      "F R' F R2 U' R' U' R U R' F2",
      "R' U' F U R U' R' F' R",
      "L U F' U' L' U L F L'",
      "R U R' U' R' F R F'",
      "R U R2 U' R' F R U R U' F'",
      "R U2 R2 F R F' R U2 R'",
      "L' U' L U' L' U L U L F' L' F",
      "F R' F' R U R U' R'",
      "R U R' U R U' R' U' R' F R F'",
      "L F' L' U' L U F U' L'",
      "R' F R U R' U' F' U R",
      "R U R' U R U2 R' F R U R' U' F'",
      "R' U' R U' R' U2 R F R U R' U' F'",
      "F' U' L' U L F",
      "F U R U' R' F'",
      "F R U R' U' F'",
      "R' U' R' F R F' U R",
      "R' U' R' F R F' R' F R F' U R",
      "F R U R' U' R U R' U' F'",
      "r U' r2 U r2 U r2 U' r",
      "r' U r2 U' r2 U' r2 U r'",
      "F U R U' R' U R U' R' F'",
      "R U R' U R U' B U' B' R'",
      "l' U2 L U L' U' L U L' U l",
      "r U2 R' U' R U R' U' R U' r'",
      "R' F R U R U' R2 F' R2 U' R' U R U R'",
      "r' U' r U' R' U R U' R' U R r' U r",
      "R U R' U' M' U R U' r'",
  };
  return algs;
}

const std::vector<std::pair<std::string, std::string>>& pllAlgs() {
  static const std::vector<std::pair<std::string, std::string>> algs = {
      {"Aa", "x R' U R' D2 R U' R' D2 R2 x'"},
      {"Ab", "x R2 D2 R U R' D2 R U' R x'"},
      {"E", "x' R U' R' D R U R' D' R U R' D R U' R' D' x"},
      {"F", "R' U' F' R U R' U' R' F R2 U' R' U' R U R' U R"},
      {"Ga", "R2 U R' U R' U' R U' R2 U' D R' U R D'"},
      {"Gb", "R' U' R U D' R2 U R' U R U' R U' R2 D"},
      {"Gc", "R2 U' R U' R U R' U R2 U D' R U' R' D"},
      {"Gd", "R U R' U' D R2 U' R U' R' U R' U R2 D'"},
      {"H", "M2 U M2 U2 M2 U M2"},
      {"Ja", "x R2 F R F' R U2 r' U r U2 x'"},
      {"Jb", "R U R' F' R U R' U' R' F R2 U' R'"},
      {"Na", "R U R' U R U R' F' R U R' U' R' F R2 U' R' U2 R U' R'"},
      {"Nb", "R' U R U' R' F' U' F R U R' F R' F' R U' R"},
      {"Ra", "R U' R' U' R U R D R' U' R D' R' U2 R'"},
      {"Rb", "R2 F R U R U' R' F' R U2 R' U2 R"},
      {"T", "R U R' U' R' F R2 U' R' U' R U R' F'"},
      {"Ua", "M2 U M U2 M' U M2"},
      {"Ub", "M2 U' M U2 M' U' M2"},
      {"V", "R' U R' U' y R' F' R2 U' R' U R' F R F"},
      {"Y", "F R U' R' U' R U R' F' R U R' U' R' F R F'"},
      {"Z", "M' U M2 U M2 U M' U2 M2"},
  };
  return algs;
}

namespace {

std::string ollKey(const CubieState& n) {
  std::string best;
  CubieState s = n;
  CubieState U = engineTables().moveCubie[moveIndex({MoveFamily::U, 1})];
  for (int a = 0; a < 4; ++a) {
    std::string k(8, '0');
    for (int i = 0; i < 4; ++i) k[i] = static_cast<char>('0' + s.co(i));
    for (int i = 0; i < 4; ++i) k[4 + i] = static_cast<char>('0' + s.eo(i));
    if (a == 0 || k < best) best = k;
    s = multiplyCubie(s, U);
  }
  return best;
}

std::string llPermKey(const CubieState& n, bool corners, bool edges) {
  std::array<CubieState, 4> uStates;
  uStates[0] = solvedCubie();
  CubieState U = engineTables().moveCubie[moveIndex({MoveFamily::U, 1})];
  for (int k = 1; k < 4; ++k) uStates[k] = multiplyCubie(uStates[k - 1], U);
  std::string best;
  for (int a = 0; a < 4; ++a) {
    CubieState right = multiplyCubie(n, uStates[a]);
    for (int c = 0; c < 4; ++c) {
      CubieState s = multiplyCubie(uStates[c], right);
      std::string k;
      if (corners) for (int i = 0; i < 4; ++i) k += static_cast<char>('0' + s.cp(i));
      if (edges) for (int i = 0; i < 4; ++i) k += static_cast<char>('0' + s.ep(i));
      if (best.empty() || k < best) best = k;
    }
  }
  return best;
}

CubieState caseOf(const std::string& alg) {
  std::vector<Move> m;
  parseAlg(alg, m);
  CubieState s = applyMovesCubie(solvedCubie(), invertAlg(m));
  CubieState out{};
  reframeCubie(s, -1, -1, 3, -1, out);
  return out;
}

struct CaseTables {
  std::map<std::string, int> oll;
  std::map<std::string, std::string> pll;
  std::string solvedOll;
  std::string solvedPll;
  std::string solvedCorner;
  std::string adjCorner;
  std::string diagCorner;

  CaseTables() {
    solvedOll = ollKey(solvedCubie());
    solvedPll = llPermKey(solvedCubie(), true, true);
    solvedCorner = llPermKey(solvedCubie(), true, false);
    const auto& oAlgs = ollAlgs();
    for (int i = 0; i < 57; ++i) oll[ollKey(caseOf(oAlgs[i]))] = i + 1;
    for (const auto& [name, alg] : pllAlgs()) {
      auto c = caseOf(alg);
      pll[llPermKey(c, true, true)] = name;
      if (name == "T") adjCorner = llPermKey(c, true, false);
      if (name == "Y") diagCorner = llPermKey(c, true, false);
    }
  }
};

const CaseTables& caseTables() {
  static const CaseTables* ct = new CaseTables();
  return *ct;
}

bool cornerOk(const CubieState& s, int i) { return s.cp(i) == i && s.co(i) == 0; }
bool edgeOk(const CubieState& s, int i) { return s.ep(i) == i && s.eo(i) == 0; }
}  // namespace

bool crossDone(const CubieState& s) {
  return edgeOk(s, 4) && edgeOk(s, 5) && edgeOk(s, 6) && edgeOk(s, 7);
}
struct SlotSpec { const char* name; int corner; int edge; };
constexpr SlotSpec F2L_SLOTS[4] = {{"FR", 4, 8}, {"FL", 5, 9}, {"BL", 6, 10}, {"BR", 7, 11}};

int solvedSlotMask(const CubieState& s) {
  int m = 0;
  for (int i = 0; i < 4; ++i) {
    if (cornerOk(s, F2L_SLOTS[i].corner) && edgeOk(s, F2L_SLOTS[i].edge)) m |= (1 << i);
  }
  return m;
}
int popcount4(int m) { return (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1); }
bool f2lDone(const CubieState& s) { return crossDone(s) && solvedSlotMask(s) == 0xF; }
bool eoDone(const CubieState& s) {
  for (int i = 0; i < 4; ++i) if (s.eo(i) != 0) return false;
  return true;
}
bool ollDone(const CubieState& s) {
  if (!eoDone(s)) return false;
  for (int i = 0; i < 4; ++i) if (s.co(i) != 0) return false;
  return true;
}
int llOffset(const CubieState& s, int base) {
  int d = (s.data[base] - 0 + 4) % 4;
  for (int i = 1; i < 4; ++i) if ((s.data[base + i] - i + 4) % 4 != d) return -1;
  return d;
}
bool cornersPermuted(const CubieState& s) { return llOffset(s, 0) >= 0; }
bool pllDone(const CubieState& s) {
  int d = llOffset(s, 0);
  return d >= 0 && d == llOffset(s, 16);
}

namespace {

bool isUAdjust(const CubieState& before, const CubieState& after) {
  for (int a : {1, 2, -1}) {
    if (applyMoveCubie(before, {MoveFamily::U, static_cast<int8_t>(a)}) == after) return true;
  }
  return false;
}

CubieState turnDown(const CubieState& s, int c) {
  for (const auto& r : engineTables().rotations) {
    CubieState t = multiplyCubie(s, r.state);
    if (t.ct(3) == c) return t;
  }
  return s;
}

std::string classifyEdgeOrientation(const CubieState& n) {
  std::vector<int> good;
  for (int i = 0; i < 4; ++i) if (n.eo(i) == 0) good.push_back(i);
  if (good.size() == 4) return "oriented";
  if (good.empty()) return "dot";
  if (good.size() == 2) return (good[1] - good[0] == 2) ? "line" : "L";
  return "unknown";
}

std::string classifyCornerPerm(const CubieState& n) {
  const auto& ct = caseTables();
  std::string k = llPermKey(n, true, false);
  if (k == ct.solvedCorner) return "solved";
  if (k == ct.adjCorner) return "adjacent swap";
  if (k == ct.diagCorner) return "diagonal swap";
  return "unknown";
}

}  // namespace

int classifyOll(const CubieState& n) {
  const auto& ct = caseTables();
  std::string k = ollKey(n);
  if (k == ct.solvedOll) return 0;
  auto it = ct.oll.find(k);
  return it != ct.oll.end() ? it->second : -1;
}

std::string classifyPll(const CubieState& n) {
  const auto& ct = caseTables();
  std::string k = llPermKey(n, true, true);
  if (k == ct.solvedPll) return "solved";
  auto it = ct.pll.find(k);
  return it != ct.pll.end() ? it->second : "";
}

std::vector<StepSplit> segmentCFOP(const FaceletArray& startState, const std::vector<TimedMove>& moves,
                                   double timerStartMs) {
  CubieState s0{};
  if (!faceletsToCubie(startState, s0)) return {};
  std::vector<CubieState> states;
  states.reserve(moves.size() + 1);
  states.push_back(s0);
  for (const auto& tm : moves) states.push_back(applyMoveCubie(states.back(), tm.move));
  const int n = static_cast<int>(states.size());

  const int order[6] = {3, 0, 1, 2, 4, 5};  // D, U, R, F, L, B
  int bestCross = std::numeric_limits<int>::max();
  int bestF2l = std::numeric_limits<int>::max();
  int bestCand = 3;
  std::vector<CubieState> bestTurned, bestViews;

  for (int c : order) {
    std::vector<CubieState> turned(n), views(n);
    int cross = -1, f2l = -1;
    for (int i = 0; i < n; ++i) {
      turned[i] = turnDown(states[i], c);
      views[i] = recolourCubie(turned[i]);
      if (cross < 0 && crossDone(views[i])) cross = i;
      if (cross >= 0 && f2l < 0 && f2lDone(views[i])) f2l = i;
    }
    int rc = cross < 0 ? std::numeric_limits<int>::max() : cross;
    int rf = f2l < 0 ? std::numeric_limits<int>::max() : f2l;
    if (bestTurned.empty() || rc < bestCross || (rc == bestCross && rf < bestF2l)) {
      bestCross = rc;
      bestF2l = rf;
      bestCand = c;
      bestTurned = std::move(turned);
      bestViews = std::move(views);
    }
  }

  struct Milestone { std::string step; int at; std::string caseName; bool ll; };
  std::vector<Milestone> ms;
  if (bestCross == std::numeric_limits<int>::max()) return {};
  ms.push_back({"cross", bestCross, std::string(1, FACES[bestCand]), false});

  int at = bestCross;
  uint8_t creditedMask = 0;
  for (int k = 1; k <= 4; ++k) {
    int t = -1;
    for (int i = at; i < n; ++i) {
      if (crossDone(bestViews[i]) && popcount4(solvedSlotMask(bestViews[i])) >= k) { t = i; break; }
    }
    if (t < 0) break;
    int mask = solvedSlotMask(bestViews[t]);
    const char* slotName = "";
    for (int si = 0; si < 4; ++si) {
      if (!(mask & (1 << si))) continue;
      uint8_t cid = bestTurned[t].cp(F2L_SLOTS[si].corner);
      if (!(creditedMask & (1 << cid))) {
        creditedMask |= (1 << cid);
        slotName = F2L_SLOTS[si].name;
        break;
      }
    }
    ms.push_back({"f2l-" + std::to_string(k), t, slotName, false});
    at = t;
  }

  if (ms.size() == 5) {
    int tF2l = at;
    int tOll = -1, tEo = -1;
    for (int i = tF2l; i < n; ++i) {
      if (f2lDone(bestViews[i])) {
        if (tEo < 0 && eoDone(bestViews[i])) tEo = i;
        if (tOll < 0 && ollDone(bestViews[i])) { tOll = i; break; }
      }
    }
    auto ollName = [](const CubieState& st) -> std::string {
      int c = classifyOll(st);
      if (c == 0) return "OLL skip";
      if (c < 0) return "OLL ?";
      return "OLL " + std::to_string(c);
    };
    auto pllName = [](const CubieState& st) -> std::string {
      std::string c = classifyPll(st);
      if (c == "solved") return "PLL skip";
      if (c.empty()) return "PLL ?";
      return c + "-perm";
    };
    if (tOll < 0) {
      if (tEo > tF2l) ms.push_back({"eoll", tEo, classifyEdgeOrientation(bestViews[tF2l]), true});
    } else {
      if (tEo > tF2l && tEo < tOll) {
        ms.push_back({"eoll", tEo, classifyEdgeOrientation(bestViews[tF2l]), true});
        ms.push_back({"ocll", tOll, ollName(bestViews[tEo]), true});
      } else {
        ms.push_back({"oll", tOll, ollName(bestViews[tF2l]), true});
      }
      int tPll = -1, tCp = -1;
      for (int i = tOll; i < n; ++i) {
        if (f2lDone(bestViews[i]) && ollDone(bestViews[i])) {
          if (tCp < 0 && cornersPermuted(bestViews[i])) tCp = i;
          if (tPll < 0 && pllDone(bestViews[i])) { tPll = i; break; }
        }
      }
      if (tPll < 0) {
        if (tCp > tOll) ms.push_back({"cpll", tCp, classifyCornerPerm(bestViews[tOll]), true});
      } else {
        if (tCp > tOll && tCp < tPll) {
          ms.push_back({"cpll", tCp, classifyCornerPerm(bestViews[tOll]), true});
          ms.push_back({"epll", tPll, pllName(bestViews[tCp]), true});
        } else {
          ms.push_back({"pll", tPll, pllName(bestViews[tOll]), true});
        }
        int tSolved = -1;
        for (int i = tPll; i < n; ++i) {
          if (isSolvedCubie(states[i])) { tSolved = i; break; }
        }
        if (tSolved > tPll) {
          static constexpr const char* AUF_NAMES[4] = {"", "U", "U2", "U'"};
          int d = llOffset(bestViews[tPll], 0);
          ms.push_back({"auf", tSolved, d >= 0 ? AUF_NAMES[d] : "", false});
        }
      }
    }
  }

  std::vector<StepSplit> splits;
  double prevEnd = timerStartMs;
  int prevAt = 0;
  for (const auto& m : ms) {
    double startMs = prevEnd;
    double endMs = m.at > prevAt ? moves[m.at - 1].endMs : startMs;
    int progress = -1;
    int moveCount = 0;
    for (int i = prevAt; i < m.at; ++i) {
      if (isRotation(moves[i].move)) continue;
      ++moveCount;
      if (progress < 0 && !(m.ll && isUAdjust(bestViews[i], bestViews[i + 1]))) progress = i;
    }
    double recognitionMs = progress < 0 ? (endMs - startMs) : std::max(0.0, moves[progress].startMs - startMs);
    splits.push_back({m.step, startMs, endMs, recognitionMs, endMs - startMs - recognitionMs, moveCount, m.caseName});
    prevAt = m.at;
    prevEnd = endMs;
  }
  return splits;
}

}  // namespace cube
