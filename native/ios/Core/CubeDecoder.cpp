#include "CubeDecoder.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <limits>
#include <map>
#include <numeric>
#include <set>
#include <unordered_map>
#include <unordered_set>

namespace cube {

namespace {

// ------------------------------------------------------------------ quaternions & orientation track

struct Quat { double x, y, z, w; };
struct V3 { double x, y, z; };

Quat mulQuat(const Quat& a, const Quat& b) {
  return {
      a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
      a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

Quat invQuat(const Quat& q) {
  double n = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w;
  if (n < 1e-18) return {0, 0, 0, 1};
  return {-q.x / n, -q.y / n, -q.z / n, q.w / n};
}

Quat slerpQuat(const Quat& a, Quat b, double t) {
  double dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  if (dot < 0) { b = {-b.x, -b.y, -b.z, -b.w}; dot = -dot; }
  if (dot > 0.9995) {
    Quat r{a.x + t * (b.x - a.x), a.y + t * (b.y - a.y), a.z + t * (b.z - a.z), a.w + t * (b.w - a.w)};
    double n = std::sqrt(r.x * r.x + r.y * r.y + r.z * r.z + r.w * r.w);
    return {r.x / n, r.y / n, r.z / n, r.w / n};
  }
  double th0 = std::acos(std::min(1.0, dot));
  double th = th0 * t;
  double s0 = std::cos(th) - dot * std::sin(th) / std::sin(th0);
  double s1 = std::sin(th) / std::sin(th0);
  return {s0 * a.x + s1 * b.x, s0 * a.y + s1 * b.y, s0 * a.z + s1 * b.z, s0 * a.w + s1 * b.w};
}

Quat quatFromBasis(const V3& x, const V3& y, const V3& z) {
  double a = x.x, d = x.y, g = x.z;
  double b = y.x, e = y.y, h = y.z;
  double c = z.x, f = z.y, i = z.z;
  double trace = a + e + i;
  if (trace > 0) {
    double s = 2.0 * std::sqrt(trace + 1.0);
    return {(h - f) / s, (c - g) / s, (d - b) / s, s * 0.25};
  }
  if (a > e && a > i) {
    double s = 2.0 * std::sqrt(1.0 + a - e - i);
    return {s * 0.25, (b + d) / s, (c + g) / s, (h - f) / s};
  }
  if (e > i) {
    double s = 2.0 * std::sqrt(1.0 + e - a - i);
    return {(b + d) / s, s * 0.25, (f + h) / s, (c - g) / s};
  }
  double s = 2.0 * std::sqrt(1.0 + i - a - e);
  return {(c + g) / s, (f + h) / s, s * 0.25, (d - b) / s};
}

double angleDegrees(const Quat& a, const Quat& b) {
  double d = std::min(1.0, std::abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w));
  return 2.0 * std::acos(d) * 180.0 / 3.14159265358979323846;
}

double angleRadians(const Quat& a, const Quat& b) {
  double d = std::min(1.0, std::abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w));
  return 2.0 * std::acos(d);
}

struct GripQuatTables {
  std::array<Quat, 24> grips;
  Quat fromCv{1, 0, 0, 0};
  Quat toBody{std::sqrt(0.5), 0, 0, std::sqrt(0.5)};
  Quat defaultStart{};

  GripQuatTables() {
    static constexpr V3 NORMAL[6] = {
        {0, 1, 0}, {1, 0, 0}, {0, 0, 1}, {0, -1, 0}, {-1, 0, 0}, {0, 0, -1}
    };
    const auto& T = engineTables();
    const FaceletArray solved = solvedFaceletsArray();
    for (int c = 0; c < 24; ++c) {
      FaceletArray f = applyMovesFacelets(solved, T.rotations[c].moves);
      auto axisOf = [&](int face) -> V3 {
        for (int i = 0; i < 6; ++i) {
          if (f[i * 9 + 4] == face) return NORMAL[i];
        }
        return NORMAL[0];
      };
      grips[c] = quatFromBasis(axisOf(1), axisOf(0), axisOf(2));
    }
    // viewPose({yaw:0, pitch:-25}) * GRIPS[D=top, B=front]
    double half = 25.0 * 3.14159265358979323846 / 360.0;
    Quat vp{std::sin(half), 0, 0, std::cos(half)};
    for (int c = 0; c < 24; ++c) {
      if (T.gripFaces[c][0] == 3 && T.gripFaces[c][1] == 5) {
        defaultStart = mulQuat(vp, grips[c]);
        break;
      }
    }
  }
};

const GripQuatTables& gripQuatTables() {
  static const GripQuatTables* t = new GripQuatTables();
  return *t;
}

bool validPose(const FrameObservation& o) {
  return o.hasRvec && std::isfinite(o.poseRvec[0]) && std::isfinite(o.poseRvec[1]) && std::isfinite(o.poseRvec[2]);
}

// ------------------------------------------------------------------ facelets/decoder helpers

constexpr int CENTRES[6] = {4, 13, 22, 31, 40, 49};

struct CentreRead { int j; uint8_t letter; double w; };

std::vector<CentreRead> centreReads(const FrameObservation& o) {
  if (!o.cubeFound) return {};
  std::vector<CentreRead> out;
  for (int si = 0; si < 6; ++si) {
    if (!o.sides[si].present) continue;
    const auto& st = o.sides[si].stickers[4];
    if (st.color < 0 || !(st.confidence > 0.58f)) continue;
    double view = std::isfinite(o.sides[si].view) && o.sides[si].view > 0 ? o.sides[si].view : 0.6;
    double w = st.confidence * std::max(0.18, view) * (o.midTurn ? 0.68 : 1.0);
    out.push_back({CENTRES[si], static_cast<uint8_t>(st.color), w});
  }
  return out;
}

bool cameraGrips(const FrameObservation& o, std::array<Quat, 24>& out) {
  if (!validPose(o)) return false;
  const auto& GT = gripQuatTables();
  double vx = o.poseRvec[0], vy = o.poseRvec[1], vz = o.poseRvec[2];
  double len = std::sqrt(vx * vx + vy * vy + vz * vz);
  double sc = len > 0 ? std::sin(len * 0.5) / len : 0.0;
  Quat q{vx * sc, vy * sc, vz * sc, std::cos(len * 0.5)};
  Quat body = mulQuat(mulQuat(GT.fromCv, q), GT.toBody);
  for (int c = 0; c < 24; ++c) out[c] = mulQuat(body, GT.grips[c]);
  return true;
}

// Camera slab helper (decode.ts)
struct SlabTable {
  std::array<uint64_t, 9> slabMask{};  // bitmask of facelets (0..53) moved by slab k
  SlabTable() {
    static constexpr MoveFamily SLAB_FAM[9] = {
        MoveFamily::L, MoveFamily::M, MoveFamily::R,
        MoveFamily::D, MoveFamily::E, MoveFamily::U,
        MoveFamily::B, MoveFamily::S, MoveFamily::F,
    };
    const auto& T = engineTables();
    for (int k = 0; k < 9; ++k) {
      const auto& perm = T.moveFaceletPerm[moveIndex({SLAB_FAM[k], 1})];
      uint64_t mask = 0;
      for (int i = 0; i < 54; ++i) if (perm[i] != i) mask |= (1ULL << i);
      slabMask[k] = mask;
    }
  }
};

const SlabTable& slabTable() {
  static const SlabTable* st = new SlabTable();
  return *st;
}

std::array<double, 18> slabProbs(const MotionCue& c) {
  std::array<double, 18> q{};
  for (int l = 0; l < 3; ++l) {
    if (!(c.layerMask & (1 << l))) continue;
    int k = c.axis * 3 + l;
    int j = 2 * k + (c.direction > 0 ? 0 : 1);
    q[j] = std::max(q[j], c.confidence);
  }
  return q;
}

Move cameraMove(const Move& m, int rot) {
  static constexpr int FAM_TO_FACE[6] = {0, 3, 1, 4, 2, 5};  // U,D,R,L,F,B -> U,R,F,D,L,B
  static constexpr MoveFamily FACE_TO_FAM[6] = {
      MoveFamily::U, MoveFamily::R, MoveFamily::F,
      MoveFamily::D, MoveFamily::L, MoveFamily::B,
  };
  int fi = static_cast<int>(m.family);
  if (fi < 0 || fi >= 6) return m;
  int centre = FAM_TO_FACE[fi] * 9 + 4;
  const auto& cam = engineTables().rotations[rot].cam;
  for (int j = 0; j < 54; ++j) {
    if (cam[j] == centre) return {FACE_TO_FAM[j / 9], m.amount};
  }
  return m;
}

std::pair<int, int> cameraSlab(const Move& m) {
  int axis = 0, sign = 1;
  switch (m.family) {
    case MoveFamily::R: axis = 0; sign = 1; break;
    case MoveFamily::L: axis = 0; sign = -1; break;
    case MoveFamily::U: axis = 1; sign = 1; break;
    case MoveFamily::D: axis = 1; sign = -1; break;
    case MoveFamily::F: axis = 2; sign = 1; break;
    case MoveFamily::B: axis = 2; sign = -1; break;
    default: break;
  }
  int dir = (m.amount == 2) ? 0 : -sign * m.amount;
  return {axis * 3 + (sign + 1), dir};
}

// ------------------------------------------------------------------ last layer routes & macros

bool f2lSolvedF(const FaceletArray& f) {
  uint8_t D = f[31];
  for (int i = 27; i < 36; ++i) if (f[i] != D) return false;
  for (int base : {9, 18, 36, 45}) {
    uint8_t c = f[base + 4];
    for (int i = 3; i < 9; ++i) if (f[base + i] != c) return false;
  }
  return true;
}

bool llOrientedF(const FaceletArray& f) {
  for (int i = 0; i < 9; ++i) if (f[i] != f[4]) return false;
  return true;
}

std::vector<Move> uMoves(int k) {
  if (k == 0) return {};
  return {{MoveFamily::U, static_cast<int8_t>(k == 1 ? 1 : (k == 2 ? 2 : -1))}};
}

bool solvedUpToAufF(const FaceletArray& f) {
  for (int k = 0; k < 4; ++k) {
    FaceletArray g = applyMovesFacelets(f, uMoves(k));
    if (f2lSolvedF(g) && llOrientedF(g)) {
      bool topRowOk = true;
      for (int b : {9, 18, 36, 45}) {
        if (g[b] != g[b + 4] || g[b + 1] != g[b + 4] || g[b + 2] != g[b + 4]) {
          topRowOk = false;
          break;
        }
      }
      if (topRowOk) return true;
    }
  }
  return false;
}

std::vector<std::vector<Move>> algSteps(const std::vector<Move>& moves) {
  const auto& T = engineTables();
  std::vector<Move> expanded;
  std::vector<int> sizes;
  for (const auto& m : moves) {
    if (isRotation(m)) { expanded.push_back(m); continue; }
    if (isOuter(m.family)) {
      expanded.push_back(m);
      sizes.push_back(1);
    } else {
      const auto& parts = T.splitWideOrSlice[moveIndex(m)];
      int cnt = 0;
      for (const auto& p : parts) {
        expanded.push_back(p);
        if (!isRotation(p)) ++cnt;
      }
      sizes.push_back(cnt);
    }
  }
  auto faces = stripRotations(expanded);
  std::vector<std::vector<Move>> steps;
  size_t i = 0;
  for (int n : sizes) {
    if (n > 0 && i + n <= faces.size()) {
      steps.emplace_back(faces.begin() + i, faces.begin() + i + n);
    }
    i += n;
  }
  return steps;
}

struct Macro {
  std::vector<Move> moves;
  std::vector<Move> shown;
  FaceletArray facelets;
  std::string name;
  int steps = 1;
  bool direct = true;
};

struct LastLayerRefTables {
  struct AlgEntry { std::string name; std::vector<Move> alg; bool variant; };
  std::vector<AlgEntry> oll;
  std::vector<AlgEntry> pll;
  std::vector<AlgEntry> ollBase;
  std::vector<AlgEntry> pllBase;

  static std::vector<Move> mirrorAlg(const std::vector<Move>& alg) {
    std::vector<Move> out;
    out.reserve(alg.size());
    for (auto m : alg) {
      MoveFamily f = m.family;
      if (f == MoveFamily::R) f = MoveFamily::L;
      else if (f == MoveFamily::L) f = MoveFamily::R;
      else if (f == MoveFamily::r) f = MoveFamily::l;
      else if (f == MoveFamily::l) f = MoveFamily::r;
      int8_t amt = (m.family == MoveFamily::M || m.family == MoveFamily::x)
          ? m.amount : (m.amount == 2 ? static_cast<int8_t>(2) : static_cast<int8_t>(-m.amount));
      out.push_back({f, amt});
    }
    return out;
  }

  LastLayerRefTables() {
    const auto& oAlgs = ollAlgs();
    for (int i = 0; i < 57; ++i) {
      std::vector<Move> m;
      parseAlg(oAlgs[i], m);
      ollBase.push_back({"OLL " + std::to_string(i + 1), std::move(m), false});
    }
    for (const auto& [name, algStr] : pllAlgs()) {
      std::vector<Move> m;
      parseAlg(algStr, m);
      pllBase.push_back({name + "-perm", std::move(m), false});
    }
    const FaceletArray solved = solvedFaceletsArray();
    auto expand = [&](const std::vector<AlgEntry>& table, auto doneFn) {
      std::vector<AlgEntry> out;
      for (const auto& t : table) {
        auto inv = invertAlg(t.alg);
        std::array<std::vector<Move>, 4> vars = {t.alg, mirrorAlg(t.alg), inv, mirrorAlg(inv)};
        for (int vi = 0; vi < 4; ++vi) {
          FaceletArray caseState = applyMovesFacelets(solved, invertAlg(vars[vi]));
          std::string matchedName = t.name;
          for (const auto& r : table) {
            bool hit = false;
            for (int a = 0; a < 4; ++a) {
              FaceletArray st = applyMovesFacelets(caseState, uMoves(a));
              st = applyMovesFacelets(st, r.alg);
              if (doneFn(st)) { hit = true; break; }
            }
            if (hit) { matchedName = r.name; break; }
          }
          out.push_back({matchedName, std::move(vars[vi]), vi > 0});
        }
      }
      return out;
    };
    oll = expand(ollBase, [](const FaceletArray& f) { return f2lSolvedF(f) && llOrientedF(f); });
    pll = expand(pllBase, solvedUpToAufF);
  }
};

const LastLayerRefTables& llRefTables() {
  static const LastLayerRefTables* t = new LastLayerRefTables();
  return *t;
}

std::vector<Macro> lastLayerMacros(const FaceletArray& facelets) {
  const auto& T = engineTables();
  const auto& ref = llRefTables();
  std::vector<Macro> out;
  std::set<std::string> seen;
  for (int vi = 0; vi < 24; ++vi) {
    const auto& to = T.rotations[vi].moves;
    FaceletArray view = applyMovesFacelets(facelets, to);
    if (!f2lSolvedF(view) || solvedUpToAufF(view)) continue;
    auto back = invertAlg(to);
    auto add = [&](const std::vector<Move>& shown, const std::string& name, bool direct,
                   const std::string& via) {
      std::vector<Move> moves = to;
      moves.insert(moves.end(), shown.begin(), shown.end());
      moves.insert(moves.end(), back.begin(), back.end());
      FaceletArray fixed = applyMovesFacelets(facelets, moves);
      for (int c : CENTRES) if (fixed[c] != facelets[c]) return;
      std::string key = faceletsToString(fixed) + via;
      if (!seen.insert(key).second) return;
      out.push_back({std::move(moves), shown, fixed, name, 1, direct});
    };
    if (llOrientedF(view)) {
      for (const auto& p : ref.pllBase) {
        for (int k = 0; k < 4; ++k) {
          std::vector<Move> shown = uMoves(k);
          shown.insert(shown.end(), p.alg.begin(), p.alg.end());
          FaceletArray after = applyMovesFacelets(view, shown);
          if (f2lSolvedF(after) && solvedUpToAufF(after)) add(shown, p.name, true, "");
        }
      }
      continue;
    }
    std::vector<Move> baseShown;
    std::string baseName;
    bool hasBase = false;
    for (const auto& o : ref.ollBase) {
      for (int k = 0; k < 4 && !hasBase; ++k) {
        std::vector<Move> shown = uMoves(k);
        shown.insert(shown.end(), o.alg.begin(), o.alg.end());
        FaceletArray after = applyMovesFacelets(view, shown);
        if (f2lSolvedF(after) && llOrientedF(after)) {
          baseShown = std::move(shown);
          baseName = o.name;
          hasBase = true;
        }
      }
      if (hasBase) break;
    }
    if (!hasBase) continue;
    for (int b = 0; b < 4; ++b) {
      std::vector<Move> shown = baseShown;
      auto ub = uMoves(b);
      shown.insert(shown.end(), ub.begin(), ub.end());
      add(shown, baseName, true, "");
    }
    std::string baseVia = faceletsToString(applyMovesFacelets(view, baseShown));
    for (const auto& p : ref.pllBase) {
      for (int a = 0; a < 4; ++a) {
        for (int b = 0; b < 4; ++b) {
          std::vector<Move> shown = baseShown;
          auto ua = uMoves(a);
          auto ub = uMoves(b);
          shown.insert(shown.end(), ua.begin(), ua.end());
          shown.insert(shown.end(), p.alg.begin(), p.alg.end());
          shown.insert(shown.end(), ub.begin(), ub.end());
          FaceletArray after = applyMovesFacelets(view, shown);
          add(shown, baseName, false, solvedUpToAufF(after) ? baseVia : "");
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ beam search arena

struct HypKey {
  FaceletArray facelets;
  uint8_t rot;
  uint8_t done;
  int trackPos;
  int trackId;

  bool operator==(const HypKey& o) const {
    return rot == o.rot && done == o.done && trackPos == o.trackPos &&
           trackId == o.trackId && facelets == o.facelets;
  }
};

struct HypKeyHash {
  size_t operator()(const HypKey& k) const noexcept {
    uint64_t h = 14695981039346656037ULL;
    for (uint8_t b : k.facelets) { h ^= b; h *= 1099511628211ULL; }
    h ^= k.rot; h *= 1099511628211ULL;
    h ^= k.done; h *= 1099511628211ULL;
    h ^= static_cast<uint64_t>(k.trackPos + 1); h *= 1099511628211ULL;
    h ^= static_cast<uint64_t>(k.trackId + 1); h *= 1099511628211ULL;
    return static_cast<size_t>(h);
  }
};

struct RunState {
  bool valid = false;
  int axis = 0;
  double t0 = 0;
  int qt = 0;
  int net[2] = {0, 0};
  int waste = 0;
};

struct HypNode {
  FaceletArray facelets{};
  uint8_t rot = 0;
  double score = 0;
  int32_t parent = -1;
  bool hasMove = false;
  Move move{};
  double tMs = 0;
  bool done = false;
  int32_t macroIdx = -1;
  RunState run{};
};

void topKIndices(std::vector<int>& indices, const std::vector<HypNode>& arena, int k) {
  if (static_cast<int>(indices.size()) > k) {
    std::nth_element(indices.begin(), indices.begin() + (k - 1), indices.end(),
                     [&](int a, int b) { return arena[a].score > arena[b].score; });
    indices.resize(k);
  }
  std::sort(indices.begin(), indices.end(), [&](int a, int b) { return arena[a].score > arena[b].score; });
}

// ------------------------------------------------------------------ last layer fitter (lastLayerFit.ts)

struct LastLayerRoute {
  std::vector<Move> shown;
  std::string oll;
  std::string pll;
  std::vector<std::vector<Move>> steps;
  int ollEnd = 0;
  int pllEnd = 0;
  std::array<bool, 64> restSet{};
  int variants = 0;
  int view = 0;
};

std::vector<LastLayerRoute> buildLastLayerRoutes(const FaceletArray& facelets, int preferView) {
  const auto& T = engineTables();
  int viewIndex = -1;
  if (preferView >= 0 && preferView < 24 &&
      f2lSolvedF(applyMovesFacelets(facelets, T.rotations[preferView].moves))) {
    viewIndex = preferView;
  } else {
    for (int i = 0; i < 24; ++i) {
      if (f2lSolvedF(applyMovesFacelets(facelets, T.rotations[i].moves))) {
        viewIndex = i;
        break;
      }
    }
  }
  if (viewIndex < 0) return {};

  const auto& viewRot = T.rotations[viewIndex];
  FaceletArray v = applyMovesFacelets(facelets, viewRot.moves);
  const auto& ref = llRefTables();

  struct OllRoute { std::vector<Move> shown; std::string name; int auf; int variants; };
  std::vector<OllRoute> ollRoutes;
  if (llOrientedF(v)) {
    ollRoutes.push_back({{}, "OLL skip", 0, 0});
  } else {
    for (const auto& o : ref.oll) {
      for (int a = 0; a < 4; ++a) {
        std::vector<Move> shown = uMoves(a);
        shown.insert(shown.end(), o.alg.begin(), o.alg.end());
        FaceletArray after = applyMovesFacelets(v, shown);
        if (f2lSolvedF(after) && llOrientedF(after)) {
          ollRoutes.push_back({std::move(shown), o.name, a ? 1 : 0, o.variant ? 1 : 0});
        }
      }
    }
  }

  std::vector<LastLayerRoute> out;
  std::unordered_set<std::string> seen;
  for (const auto& o : ollRoutes) {
    FaceletArray afterOll = applyMovesFacelets(v, o.shown);
    // Include PLL skip + ref.pll
    for (int pi = -1; pi < static_cast<int>(ref.pll.size()); ++pi) {
      std::string pName = pi < 0 ? "PLL skip" : ref.pll[pi].name;
      int pVar = (pi >= 0 && ref.pll[pi].variant) ? 1 : 0;
      const std::vector<Move> emptyAlg;
      const auto& pAlg = pi < 0 ? emptyAlg : ref.pll[pi].alg;
      for (int b = 0; b < 4; ++b) {
        if (pAlg.empty() && b > 0) continue;
        std::vector<Move> mid = o.shown;
        auto ub = uMoves(b);
        mid.insert(mid.end(), ub.begin(), ub.end());
        mid.insert(mid.end(), pAlg.begin(), pAlg.end());
        FaceletArray after = applyMovesFacelets(afterOll, ub);
        after = applyMovesFacelets(after, pAlg);
        if (!f2lSolvedF(after) || !solvedUpToAufF(after)) continue;
        int k = 0;
        for (int c = 0; c < 4; ++c) {
          if (isSolvedFacelets(applyMovesFacelets(after, uMoves(c)))) { k = c; break; }
        }
        std::vector<Move> shown = mid;
        auto uk = uMoves(k);
        shown.insert(shown.end(), uk.begin(), uk.end());
        std::string key;
        for (const auto& m : shown) {
          key += static_cast<char>('A' + static_cast<int>(m.family));
          key += static_cast<char>('1' + (m.amount + 1));
        }
        if (!seen.insert(key).second) continue;

        std::vector<Move> fixed = viewRot.moves;
        fixed.insert(fixed.end(), shown.begin(), shown.end());
        auto invView = invertAlg(viewRot.moves);
        fixed.insert(fixed.end(), invView.begin(), invView.end());

        LastLayerRoute route;
        route.shown = std::move(shown);
        route.oll = o.name;
        route.pll = pName;
        route.steps = algSteps(fixed);
        route.ollEnd = static_cast<int>(o.shown.size());
        route.pllEnd = static_cast<int>(mid.size());
        for (int idx : {0, o.auf, route.ollEnd, route.ollEnd + (b ? 1 : 0), route.pllEnd,
                        static_cast<int>(route.shown.size())}) {
          if (idx >= 0 && idx < 64) route.restSet[idx] = true;
        }
        route.variants = o.variants + pVar;
        route.view = viewIndex;
        out.push_back(std::move(route));
      }
    }
  }
  return out;
}

int f2lDoneIndex(const DecodeOutput& out) {
  const auto& T = engineTables();
  for (int i = 0; i < static_cast<int>(out.states.size()); ++i) {
    if (isSolvedFacelets(out.states[i])) return i;
    for (int c = 0; c < 24; ++c) {
      if (f2lSolvedF(applyMovesFacelets(out.states[i], T.rotations[c].moves))) return i;
    }
  }
  return -1;
}

bool fitLastLayer(DecodeOutput& out, const std::vector<FrameObservation>& observations,
                  double stopMs, int preferView, const std::atomic<bool>* cancel) {
  int k = f2lDoneIndex(out);
  if (k < 0) return false;
  const FaceletArray start = out.states[k];
  if (isSolvedFacelets(start)) {
    out.moves.resize(k);
    out.states.resize(k + 1);
    out.solved = true;
    return true;
  }
  auto routes = buildLastLayerRoutes(start, preferView);
  if (routes.empty()) return false;
  double t0 = k > 0 ? out.moves[k - 1].tMs : -std::numeric_limits<double>::infinity();
  int rot0 = k > 0 ? out.moves[k - 1].rot : (out.moves.empty() ? 0 : out.moves[0].rot);

  const auto& T = engineTables();
  struct LLItem { int pos; std::array<double, 6> sc; };
  struct LLFrame { double t; double motion; std::vector<LLItem> items; };
  std::vector<LLFrame> frames;
  for (const auto& o : observations) {
    if (o.tMs <= t0 || o.tMs > stopMs + 300 || !o.cubeFound) continue;
    struct Raw { int j; uint8_t f; double w; std::array<double, 6> sc; };
    std::vector<Raw> raw;
    double wt = o.midTurn ? 0.3 : 1.0;
    for (int si = 0; si < 6; ++si) {
      if (!o.sides[si].present) continue;
      for (int i = 0; i < 9; ++i) {
        const auto& r = o.sides[si].stickers[i];
        if (r.color < 0 || r.confidence <= 0.5f) continue;
        std::array<double, 6> sc{};
        for (int fi = 0; fi < 6; ++fi) {
          if (r.hasProbs) {
            double v = std::max(-3.0, std::min(1.5, std::log(6.0 * r.probs[fi] + 1e-9)));
            sc[fi] = v * wt;
          } else {
            sc[fi] = (fi == r.color ? r.confidence : -r.confidence) * wt;
          }
        }
        raw.push_back({si * 9 + i, static_cast<uint8_t>(r.color), r.confidence, sc});
      }
    }
    if (raw.size() < 4) continue;
    int best = rot0;
    double bs = -std::numeric_limits<double>::infinity();
    for (int c = 0; c < 24; ++c) {
      double sc = 0;
      const auto& cam = T.rotations[c].cam;
      for (const auto& rw : raw) sc += (start[cam[rw.j]] == rw.f) ? rw.w : -rw.w;
      if (sc > bs + (c == rot0 ? -0.5 : 0.0)) { bs = sc; best = c; }
    }
    double motion = o.hasMotion ? o.motion.confidence : 0.0;
    LLFrame fr{o.tMs, motion, {}};
    for (const auto& rw : raw) fr.items.push_back({T.rotations[best].cam[rw.j], rw.sc});
    frames.push_back(std::move(fr));
  }
  const int F = static_cast<int>(frames.size());
  if (F == 0) return false;

  std::vector<double> enterCost(F);
  std::vector<double> restMotion(F);
  for (int i = 0; i < F; ++i) {
    double m = 0;
    for (int d = -3; d <= 3; ++d) {
      if (i + d >= 0 && i + d < F) m = std::max(m, frames[i + d].motion);
    }
    enterCost[i] = 0.3 + (m > 0 ? -0.5 * m : 1.5);
    double rm = frames[i].motion;
    if (i > 0) rm = std::max(rm, frames[i - 1].motion);
    if (i + 1 < F) rm = std::max(rm, frames[i + 1].motion);
    restMotion[i] = rm;
  }

  int bestRouteIdx = -1;
  double bestScore = -std::numeric_limits<double>::infinity();
  std::vector<double> bestTimes;

  for (int ri = 0; ri < static_cast<int>(routes.size()); ++ri) {
    if (cancel && cancel->load(std::memory_order_relaxed)) return false;
    const auto& route = routes[ri];
    std::vector<FaceletArray> states = {start};
    for (const auto& st : route.steps) states.push_back(applyMovesFacelets(states.back(), st));
    const int n = static_cast<int>(states.size());
    std::vector<double> fresh(n, -std::numeric_limits<double>::infinity());
    std::vector<double> held(n, -std::numeric_limits<double>::infinity());
    held[0] = 0.0;
    std::vector<uint8_t> heldFromFresh(n * F, 0);
    std::vector<uint8_t> freshFromFresh(n * F, 0);
    std::vector<double> nf(n), nh(n);

    for (int i = 0; i < F; ++i) {
      std::fill(nf.begin(), nf.end(), -std::numeric_limits<double>::infinity());
      std::fill(nh.begin(), nh.end(), -std::numeric_limits<double>::infinity());
      for (int j = 0; j < n; ++j) {
        double wt = (j < 64 && route.restSet[j]) ? 1.0 : 0.25;
        double sc = 0;
        const auto& f = states[j];
        for (const auto& it : frames[i].items) sc += it.sc[f[it.pos]];
        sc *= wt;
        if (j > 0) {
          bool burst = (fresh[j - 1] - 3.0) > held[j - 1];
          nf[j] = (burst ? (fresh[j - 1] - 3.0) : held[j - 1]) - enterCost[i] + sc;
          freshFromFresh[j * F + i] = burst ? 1 : 0;
        }
        double dwell = (j < 64 && route.restSet[j]) ? (2.0 * restMotion[i]) : 0.4;
        bool fromFresh = fresh[j] > held[j];
        nh[j] = (fromFresh ? fresh[j] : held[j]) - dwell + sc;
        heldFromFresh[j * F + i] = fromFresh ? 1 : 0;
      }
      fresh.swap(nf);
      held.swap(nh);
    }
    bool endFresh = fresh[n - 1] > held[n - 1];
    double total = endFresh ? fresh[n - 1] : held[n - 1];
    if (!std::isfinite(total)) continue;
    if (bestRouteIdx < 0 || total > bestScore) {
      bestScore = total;
      bestRouteIdx = ri;
      bestTimes.assign(n, 0.0);
      int j = n - 1;
      bool isFresh = endFresh;
      for (int i = F - 1; i >= 0 && j > 0; --i) {
        if (isFresh) {
          bestTimes[j] = frames[i].t;
          isFresh = (freshFromFresh[j * F + i] == 1);
          --j;
        } else {
          isFresh = (heldFromFresh[j * F + i] == 1);
        }
      }
    }
  }
  if (bestRouteIdx < 0) return false;
  const auto& chosen = routes[bestRouteIdx];
  out.moves.resize(k);
  out.states.resize(k + 1);
  std::vector<Move> shownFaces;
  for (const auto& m : chosen.shown) if (!isRotation(m)) shownFaces.push_back(m);
  for (size_t j = 0; j < chosen.steps.size(); ++j) {
    const auto& st = chosen.steps[j];
    for (size_t q = 0; q < st.size(); ++q) {
      DecodedMove dm;
      dm.move = st[q];
      dm.tMs = bestTimes[j + 1];
      dm.rot = rot0;
      if (q == st.size() - 1) {
        dm.hasShown = true;
        dm.shown = shownFaces[j];
      } else {
        dm.hideShown = true;
      }
      out.moves.push_back(dm);
      out.states.push_back(applyMoveFacelets(out.states.back(), st[q]));
    }
  }
  std::vector<double> shownTimes;
  int step = 0;
  for (size_t i = 0; i < chosen.shown.size(); ++i) {
    if (!isRotation(chosen.shown[i])) {
      shownTimes.push_back(bestTimes[++step]);
    } else {
      bool hasNext = false;
      for (size_t r = i + 1; r < chosen.shown.size(); ++r) {
        if (!isRotation(chosen.shown[r])) { hasNext = true; break; }
      }
      int idx = hasNext ? (step + 1) : step;
      shownTimes.push_back(idx < static_cast<int>(bestTimes.size()) ? bestTimes[idx] : 0.0);
    }
  }
  out.solved = true;
  out.hasLastLayer = true;
  out.lastLayer = {k, chosen.view, chosen.oll, chosen.pll, chosen.shown, std::move(shownTimes)};
  out.log.push_back("last layer fitted: " + chosen.oll + ", " + chosen.pll);
  return true;
}

// ------------------------------------------------------------------ camera timeline & grips

struct PoseSample { double tMs; Quat q; };

std::vector<PoseSample> cameraPoseTrack(const std::vector<FrameObservation>& observations,
                                        const DecodeOutput* out, double startMs, double stopMs) {
  if (out && out->moves.empty()) return {};
  auto sorted = observations;
  std::sort(sorted.begin(), sorted.end(), [](const auto& a, const auto& b) { return a.tMs < b.tMs; });
  const auto& GT = gripQuatTables();
  const auto& T = engineTables();
  const FaceletArray solved = solvedFaceletsArray();
  constexpr double DEG = 3.14159265358979323846 / 180.0;

  std::vector<PoseSample> samples;
  size_t k = 0;
  for (const auto& o : sorted) {
    if (o.tMs < startMs - 180 || o.tMs > stopMs) continue;
    if (!validPose(o)) continue;
    while (out && k < out->moves.size() && out->moves[k].tMs <= o.tMs) ++k;
    const FaceletArray& state = out ? out->states[k] : solved;
    double vx = o.poseRvec[0], vy = o.poseRvec[1], vz = o.poseRvec[2];
    double len = std::sqrt(vx * vx + vy * vy + vz * vz);
    Quat q = len > 1e-9 ? Quat{vx / len * std::sin(len * 0.5), vy / len * std::sin(len * 0.5),
                               vz / len * std::sin(len * 0.5), std::cos(len * 0.5)}
                        : Quat{0, 0, 0, 1};
    Quat body = mulQuat(mulQuat(GT.fromCv, q), GT.toBody);
    int preferred = out ? out->moves[std::min(k, out->moves.size() - 1)].rot : -1;

    struct Item { int j; uint8_t c; double w; };
    std::vector<Item> items;
    int centreCount = 0;
    for (int si = 0; si < 6; ++si) {
      if (!o.sides[si].present) continue;
      for (int i = 0; i < 9; ++i) {
        const auto& st = o.sides[si].stickers[i];
        if (st.color >= 0 && st.confidence >= 0.55f) {
          items.push_back({si * 9 + i, static_cast<uint8_t>(st.color), st.confidence * (i == 4 ? 3.0 : 1.0)});
          if (i == 4) ++centreCount;
        }
      }
    }
    if (items.size() < 3) continue;
    if (!out && (items.size() < 8 || centreCount < 2)) continue;
    double tMs = o.tMs - startMs;
    double dt = samples.empty() ? std::numeric_limits<double>::infinity() : (tMs - samples.back().tMs);
    if (dt <= 0) continue;
    bool hasPrev = !samples.empty() && dt <= 180.0;
    double minCont = std::cos(std::min(110.0, std::max(36.0, 8.0 + dt * 0.85)) * DEG * 0.5);
    double best = -std::numeric_limits<double>::infinity();
    bool hasRes = false;
    Quat res{};
    for (int i = 0; i < 24; ++i) {
      Quat fixed = mulQuat(body, GT.grips[i]);
      double sc = 0;
      bool allMatch = true;
      for (const auto& it : items) {
        bool eq = state[T.rotations[i].cam[it.j]] == it.c;
        sc += eq ? it.w : -it.w;
        if (!eq) allMatch = false;
      }
      if (sc <= 0 || (!out && !allMatch)) continue;
      double cont = hasPrev ? std::abs(fixed.x * samples.back().q.x + fixed.y * samples.back().q.y +
                                       fixed.z * samples.back().q.z + fixed.w * samples.back().q.w) : 1.0;
      if (cont < minCont) continue;
      double rank = sc + 8.0 * (cont - 1.0) + (i == preferred ? 0.5 : 0.0);
      if (rank > best) { best = rank; res = fixed; hasRes = true; }
    }
    if (hasRes) samples.push_back({tMs, res});
  }
  return samples;
}

bool poseAtTrack(const std::vector<PoseSample>& samples, double tMs, Quat& out) {
  if (samples.empty()) return false;
  auto it = std::lower_bound(samples.begin(), samples.end(), tMs,
                             [](const PoseSample& s, double t) { return s.tMs < t; });
  if (it != samples.end() && it->tMs == tMs) { out = it->q; return true; }
  const PoseSample* a = (it == samples.begin()) ? nullptr : &*(it - 1);
  const PoseSample* b = (it == samples.end()) ? nullptr : &*it;
  if (!a || !b) {
    if (a && tMs - a->tMs <= 70.0) { out = a->q; return true; }
    if (b && b->tMs - tMs <= 70.0) { out = b->q; return true; }
    return false;
  }
  if (b->tMs - a->tMs > 180.0) return false;
  out = slerpQuat(a->q, b->q, (tMs - a->tMs) / (b->tMs - a->tMs));
  return true;
}

int nearestGripQuat(const Quat& q) {
  const auto& GT = gripQuatTables();
  int best = 0;
  double bs = -1.0;
  for (int i = 0; i < 24; ++i) {
    double s = std::abs(q.x * GT.grips[i].x + q.y * GT.grips[i].y + q.z * GT.grips[i].z + q.w * GT.grips[i].w);
    if (s > bs) { bs = s; best = i; }
  }
  return best;
}

int stablePoseGrip(const std::vector<PoseSample>& track, double tMs) {
  Quat a{}, b{};
  if (!poseAtTrack(track, std::max(0.0, tMs - 42.0), a) || !poseAtTrack(track, tMs, b)) return -1;
  int i = nearestGripQuat(a);
  if (i != nearestGripQuat(b)) return -1;
  const auto& g = gripQuatTables().grips[i];
  if (angleRadians(b, g) < 3.14159265358979323846 * 0.25) return i;
  return -1;
}

std::vector<PoseSample> alignTrack(const std::vector<PoseSample>& camera, const Quat& start) {
  Quat anchor{};
  if (!poseAtTrack(camera, 0.0, anchor)) return {};
  Quat offset = mulQuat(start, invQuat(anchor));
  std::vector<PoseSample> out;
  out.push_back({0.0, start});
  for (const auto& s : camera) {
    if (s.tMs > 0) out.push_back({s.tMs, mulQuat(offset, s.q)});
  }
  return out;
}

bool regripTime(const std::vector<PoseSample>& samples, double lo, double hi,
                const Quat& from, const Quat& to, double& outT) {
  bool hasPrev = false;
  double prevT = 0, prevSc = 0;
  bool found = false;
  for (const auto& s : samples) {
    if (s.tMs < lo || s.tMs > hi) continue;
    double da = std::abs(from.x * s.q.x + from.y * s.q.y + from.z * s.q.z + from.w * s.q.w);
    double db = std::abs(to.x * s.q.x + to.y * s.q.y + to.z * s.q.z + to.w * s.q.w);
    double val = db - da;
    if (val < 0) found = false;
    if (hasPrev && prevSc < 0 && val >= 0 && s.tMs - prevT <= 180.0) {
      outT = prevT + (s.tMs - prevT) * (-prevSc / (val - prevSc));
      found = true;
    }
    hasPrev = true;
    prevT = s.tMs;
    prevSc = val;
  }
  return found;
}

int crossFaceOf(const DecodeOutput& out) {
  static constexpr int CROSS_EDGES[6][4][2] = {
      {{1, 46}, {3, 37}, {5, 10}, {7, 19}},   // U
      {{10, 5}, {12, 23}, {14, 48}, {16, 32}},// R
      {{19, 7}, {21, 41}, {23, 12}, {25, 28}},// F
      {{28, 25}, {30, 43}, {32, 16}, {34, 52}},// D
      {{37, 3}, {39, 50}, {41, 21}, {43, 30}},// L
      {{46, 1}, {48, 14}, {50, 39}, {52, 34}},// B
  };
  for (const auto& st : out.states) {
    for (int f = 0; f < 6; ++f) {
      bool ok = true;
      for (int e = 0; e < 4; ++e) {
        int a = CROSS_EDGES[f][e][0], b = CROSS_EDGES[f][e][1];
        if (st[a] != st[a - (a % 9) + 4] || st[b] != st[b - (b % 9) + 4]) { ok = false; break; }
      }
      if (ok) return f;
    }
  }
  return -1;
}

int gripIndexOf(int up, int front) {
  const auto& gf = engineTables().gripFaces;
  for (int i = 0; i < 24; ++i) {
    if (gf[i][0] == up && gf[i][1] == front) return i;
  }
  return -1;
}

int startGripFor(const DecodeOutput& out, int top, int front) {
  static constexpr int OPP[6] = {3, 4, 5, 0, 1, 2};
  int cross = crossFaceOf(out);
  int up = (cross >= 0) ? OPP[cross] : top;
  for (int f : {front, 2, 1, 5, 4, 0, 3}) {
    int g = gripIndexOf(up, f);
    if (g >= 0) return g;
  }
  return -1;
}

std::pair<int, std::vector<int>> gripsFor(const DecodeOutput& out, int startGrip,
                                          const std::vector<PoseSample>& track, double startMs) {
  if (out.hasLastLayer) {
    if (out.lastLayer.from > 0) {
      DecodeOutput head = out;
      head.moves.resize(out.lastLayer.from);
      head.hasLastLayer = false;
      auto res = gripsFor(head, startGrip, track, startMs);
      for (size_t i = out.lastLayer.from; i < out.moves.size(); ++i) res.second.push_back(out.lastLayer.view);
      return res;
    }
    std::vector<int> mvs(out.moves.size(), out.lastLayer.view);
    return {out.lastLayer.view, mvs};
  }
  static constexpr double FAMILY_TURN_COST[6] = {0.0, 0.6, 0.0, 0.3, 1.2, 1.8};
  const auto& T = engineTables();
  auto rotCost = [&](int a, int b) {
    double c = 0;
    for (const auto& r : T.rotBetween[a][b]) {
      c += (r.family == MoveFamily::y ? 2.5 : 4.0) * (r.amount == 2 ? 1.5 : 1.0);
    }
    return c;
  };
  int stepsCount = static_cast<int>(out.moves.size()) + 1;
  std::vector<double> cost(24, 0.0);
  if (startGrip >= 0) {
    for (int g = 0; g < 24; ++g) cost[g] = (g == startGrip) ? 0.0 : 1e6;
  }
  std::vector<std::array<int, 24>> back;
  back.reserve(out.moves.size());
  for (const auto& m : out.moves) {
    int poseG = track.empty() ? -1 : stablePoseGrip(track, m.tMs - startMs);
    std::vector<double> next(24);
    std::array<int, 24> from{};
    for (int g = 0; g < 24; ++g) {
      double best = std::numeric_limits<double>::infinity();
      int arg = 0;
      for (int p = 0; p < 24; ++p) {
        double c = cost[p] + rotCost(p, g);
        if (c < best) { best = c; arg = p; }
      }
      double stepC = (poseG < 0 ? 0.0 : (poseG == g ? 0.0 : 8.0)) +
                     FAMILY_TURN_COST[static_cast<int>(cameraMove(m.move, g).family)];
      next[g] = best + stepC;
      from[g] = arg;
    }
    cost = std::move(next);
    back.push_back(from);
  }
  int g = static_cast<int>(std::min_element(cost.begin(), cost.end()) - cost.begin());
  std::vector<int> path(stepsCount);
  path[stepsCount - 1] = g;
  for (int i = static_cast<int>(back.size()) - 1; i >= 0; --i) {
    g = back[i][g];
    path[i] = g;
  }
  int start = path[0];
  path.erase(path.begin());
  return {start, path};
}

std::vector<TimelineMove> mergeRepeats(const std::vector<TimelineMove>& timeline) {
  std::vector<TimelineMove> out;
  for (const auto& x : timeline) {
    if (!out.empty() && !x.rotation && !out.back().rotation && out.back().move.family == x.move.family) {
      int a1 = out.back().move.amount == -1 ? 3 : out.back().move.amount;
      int a2 = x.move.amount == -1 ? 3 : x.move.amount;
      int q = (a1 + a2) % 4;
      out.pop_back();
      if (q != 0) {
        TimelineMove m = x;
        m.move.amount = static_cast<int8_t>(q == 3 ? -1 : q);
        out.push_back(m);
      }
      continue;
    }
    out.push_back(x);
  }
  return out;
}

std::vector<TimelineMove> buildCameraTimeline(const DecodeOutput& out, double startMs,
                                              const std::pair<int, std::vector<int>>& grips,
                                              const std::vector<PoseSample>& track,
                                              const std::vector<FrameObservation>& observations) {
  std::vector<TimelineMove> res;
  if (out.moves.empty()) return res;
  const auto& T = engineTables();
  const auto& GT = gripQuatTables();
  auto gripAt = [&](int i) {
    if (out.hasLastLayer && i >= out.lastLayer.from) return out.lastLayer.view;
    return grips.second[i];
  };
  int rot = (out.hasLastLayer && out.lastLayer.from == 0) ? out.lastLayer.view : grips.first;
  for (const auto& m : T.rotBetween[0][rot]) res.push_back({m, startMs - 1.0, true});

  double prevT = startMs;
  bool lastLayerEmitted = false;
  for (int i = 0; i < static_cast<int>(out.moves.size()); ++i) {
    const auto& m = out.moves[i];
    int g = gripAt(i);
    const bool fitted = out.hasLastLayer && i >= out.lastLayer.from;
    const bool show = !fitted && !m.hideShown;
    const auto shown = show ? (m.hasShown ? m.shown : cameraMove(m.move, g)) : Move{};
    if (g != rot) {
      double t = std::max(prevT, m.tMs - 120.0);
      double regT = 0;
      const bool measured = !track.empty() && regripTime(track, prevT - startMs, m.tMs - startMs,
                                                         GT.grips[rot], GT.grips[g], regT);
      if (measured) t = startMs + regT;
      const auto& changes = T.rotBetween[rot][g];
      rot = g;
      if (show && !m.hasShown && t >= startMs && changes.size() == 1 && (measured || m.rot == g)) {
        if (const auto wide = observedWideTurn(changes.front(), shown, measured ? t : prevT, m.tMs,
                                               observations, !measured)) {
          res.push_back({*wide, m.tMs, false});
          prevT = m.tMs;
          continue;
        }
      }
      for (const auto& r : changes) res.push_back({r, t, true});
    }
    if (out.hasLastLayer && i >= out.lastLayer.from) {
      if (!lastLayerEmitted) {
        for (size_t j = 0; j < out.lastLayer.shown.size(); ++j) {
          Move mv = out.lastLayer.shown[j];
          res.push_back({mv, out.lastLayer.shownTimes[j], isRotation(mv)});
        }
        lastLayerEmitted = true;
      }
      prevT = m.tMs;
      continue;
    }
    if (show) res.push_back({shown, m.tMs, isRotation(shown)});
    prevT = m.tMs;
  }
  if (out.hasLastLayer && !lastLayerEmitted) {
    for (size_t j = 0; j < out.lastLayer.shown.size(); ++j) {
      Move mv = out.lastLayer.shown[j];
      res.push_back({mv, out.lastLayer.shownTimes[j], isRotation(mv)});
    }
  }
  return mergeRepeats(res);
}

// ------------------------------------------------------------------ finish penalty (finish-penalty.ts)

std::string classifyFinish(const std::vector<FrameObservation>& observations, double stopMs,
                           const std::vector<FaceletArray>& finishStates) {
  constexpr double FINISH_GRACE_MS = 1500.0;
  constexpr double FRAME_GAP_MS = 180.0;
  const double deadline = stopMs + FINISH_GRACE_MS;
  const FaceletArray solved = solvedFaceletsArray();
  std::array<FaceletArray, 18> oneAway{};
  for (int f = 0; f < 6; ++f) {
    for (int ai = 0; ai < 3; ++ai) {
      int8_t amt = ai == 0 ? 1 : (ai == 1 ? 2 : -1);
      oneAway[f * 3 + ai] = applyMoveFacelets(solved, {static_cast<MoveFamily>(f), amt});
    }
  }
  std::vector<FaceletArray> extra;
  for (const auto& s : finishStates) {
    if (isSolvedFacelets(s)) continue;
    bool isOne = false;
    for (const auto& oa : oneAway) if (oa == s) { isOne = true; break; }
    if (isOne) continue;
    bool dup = false;
    for (const auto& e : extra) if (e == s) { dup = true; break; }
    if (!dup) extra.push_back(s);
  }
  bool endsSolved = !finishStates.empty() && isSolvedFacelets(finishStates.back());

  auto sorted = observations;
  std::sort(sorted.begin(), sorted.end(), [](const auto& a, const auto& b) { return a.tMs < b.tMs; });
  const auto& T = engineTables();

  auto frameVerdict = [&](const FrameObservation& o) -> int {
    // 0 = none, 1 = OK, 2 = +2, 3 = DNF
    if (!o.cubeFound || o.midTurn || (o.hasMotion && o.motion.confidence > 0.5)) return 0;
    std::vector<std::pair<int, uint8_t>> items;
    uint8_t centreMask = 0;
    for (int si = 0; si < 6; ++si) {
      if (!o.sides[si].present) continue;
      for (int i = 0; i < 9; ++i) {
        const auto& st = o.sides[si].stickers[i];
        if (st.color < 0 || st.confidence < 0.65f) continue;
        items.push_back({si * 9 + i, static_cast<uint8_t>(st.color)});
        if (i == 4) centreMask |= (1 << si);
      }
    }
    if (__builtin_popcount(centreMask) < 2 || items.size() < 12) return 0;
    auto errors = [&](const FaceletArray& state) -> int {
      int best = 1000;
      for (int c = 0; c < 24; ++c) {
        const auto& cam = T.rotations[c].cam;
        bool centreFail = false;
        int count = 0;
        for (const auto& [idx, f] : items) {
          bool diff = state[cam[idx]] != f;
          if (idx % 9 == 4 && diff) { centreFail = true; break; }
          if (diff) ++count;
        }
        if (!centreFail && count < best) best = count;
      }
      return best;
    };
    int sv = errors(solved);
    bool allExtraPos = true;
    for (const auto& s : extra) if (errors(s) == 0) { allExtraPos = false; break; }
    if (sv == 0 && allExtraPos) return 1;
    int one = 1000;
    for (const auto& oa : oneAway) one = std::min(one, errors(oa));
    int more = 1000;
    for (const auto& s : extra) more = std::min(more, errors(s));
    if (one == 0 && sv >= 2 && more >= 2) return 2;
    if (more == 0 && sv >= 2 && one >= 2) return 3;
    return 0;
  };

  bool hasRun = false;
  int runKind = 0;
  double runFirst = 0, runLast = 0;
  int runCount = 0;
  bool multiSeen = false;
  int verdict = 0;

  for (const auto& o : sorted) {
    if (o.tMs < stopMs + 150.0 || o.tMs > deadline + FRAME_GAP_MS) continue;
    if (hasRun && o.tMs <= runLast) continue;
    int kind = frameVerdict(o);
    if (kind == 0) { hasRun = false; continue; }
    if (!hasRun || runKind != kind || o.tMs - runLast > FRAME_GAP_MS) {
      hasRun = true;
      runKind = kind;
      runFirst = o.tMs;
      runLast = o.tMs;
      runCount = 1;
    } else {
      runLast = o.tMs;
      ++runCount;
    }
    if (runCount < 3 || runLast - runFirst < 60.0) continue;
    if (kind == 1 && runFirst <= deadline && endsSolved) return multiSeen ? "DNF" : "OK";
    if (kind == 3 && runLast <= deadline) multiSeen = true;
    if (kind != 1 && runFirst <= deadline && runLast >= deadline) verdict = kind;
  }
  return verdict == 1 ? "OK" : (verdict == 2 ? "+2" : (verdict == 3 ? "DNF" : ""));
}

// ------------------------------------------------------------------ EM color confusion (realVideo.ts)

using ConfusionMatrix = std::array<std::array<std::array<double, 6>, 6>, 3>;

int viewBinOf(double view) {
  if (!std::isfinite(view)) return 2;
  return (view >= 0.5 ? 1 : 0) + (view >= 0.7 ? 1 : 0);
}

ConfusionMatrix confusionFrom(const std::vector<FrameObservation>& obs, const DecodeOutput& d) {
  ConfusionMatrix M{};
  const double prior = 2.0;
  for (int b = 0; b < 3; ++b)
    for (int t = 0; t < 6; ++t)
      for (int r = 0; r < 6; ++r) M[b][t][r] = (t == r ? 20.0 * prior : prior);

  std::vector<double> times;
  times.reserve(d.moves.size());
  for (const auto& m : d.moves) times.push_back(m.tMs);
  std::vector<FaceletArray> states = {d.states[0]};
  for (const auto& m : d.moves) states.push_back(applyMoveFacelets(states.back(), m.move));

  const auto& T = engineTables();
  size_t k = 0;
  for (const auto& ob : obs) {
    while (k < times.size() && times[k] <= ob.tMs) ++k;
    if (!ob.cubeFound) continue;
    bool nearTurn = false;
    for (double t : times) if (std::abs(t - ob.tMs) < 170.0) { nearTurn = true; break; }
    if (nearTurn || k >= states.size()) continue;
    const auto& st = states[k];
    struct Item { int j; int l; int b; };
    std::vector<Item> items;
    for (int si = 0; si < 6; ++si) {
      if (!ob.sides[si].present) continue;
      int b = std::min(viewBinOf(ob.sides[si].view), 2);
      for (int i = 0; i < 9; ++i) {
        const auto& r = ob.sides[si].stickers[i];
        if (r.color >= 0 && r.confidence > 0.8f) items.push_back({si * 9 + i, r.color, b});
      }
    }
    int best = 0;
    double bs = -1e9;
    for (int c = 0; c < 24; ++c) {
      double sc = 0;
      const auto& cam = T.rotations[c].cam;
      for (const auto& it : items) sc += (st[cam[it.j]] == it.l) ? 1.0 : -1.0;
      if (sc > bs) { bs = sc; best = c; }
    }
    if (bs < 0.6 * items.size()) continue;
    const auto& cam = T.rotations[best].cam;
    for (const auto& it : items) M[it.b][st[cam[it.j]]][it.l] += 1.0;
  }
  for (int b = 0; b < 3; ++b) {
    for (int t = 0; t < 6; ++t) {
      double s = 0;
      for (int r = 0; r < 6; ++r) s += M[b][t][r];
      for (int r = 0; r < 6; ++r) M[b][t][r] /= s;
    }
  }
  return M;
}

std::vector<FrameObservation> withConfusion(const std::vector<FrameObservation>& obs, const ConfusionMatrix& M) {
  auto out = obs;
  for (auto& ob : out) {
    for (int si = 0; si < 6; ++si) {
      if (!ob.sides[si].present) continue;
      int b = std::min(viewBinOf(ob.sides[si].view), 2);
      for (auto& r : ob.sides[si].stickers) {
        if (r.color < 0) continue;
        double lik[6]{}, z = 0;
        for (int t = 0; t < 6; ++t) {
          // If the model already gave soft 6-color probabilities, blend them with confusion likelihood!
          double pModel = r.hasProbs ? r.probs[t] : (t == r.color ? r.confidence : (1.0 - r.confidence) / 5.0);
          lik[t] = M[b][t][r.color] * (r.hasProbs ? (0.4 + 0.6 * pModel) : 1.0);
          z += lik[t];
        }
        r.hasProbs = true;
        for (int t = 0; t < 6; ++t) {
          r.probs[t] = static_cast<float>((r.confidence * lik[t]) / z + (1.0 - r.confidence) / 6.0);
        }
      }
    }
  }
  return out;
}

}  // namespace

std::optional<Move> observedWideTurn(Move rotation, Move face, double rotationMs, double turnMs,
                                     const std::vector<FrameObservation>& observations,
                                     bool povOnlyGap) {
  constexpr double windowMs = 85.0;
  constexpr double povGapMs = 220.0;
  if (!isRotation(rotation) || !isOuter(face.family) ||
      !std::isfinite(rotationMs) || !std::isfinite(turnMs) ||
      rotationMs > turnMs || turnMs - rotationMs > (povOnlyGap ? povGapMs : windowMs))
    return std::nullopt;

  auto isSettled = [](const FrameObservation& frame) {
    return frame.cubeFound && !frame.midTurn &&
      std::any_of(frame.sides.begin(), frame.sides.end(), [](const SideReading& side) {
        return side.present && std::any_of(side.stickers.begin(), side.stickers.end(),
          [](const StickerReading& sticker) { return sticker.color >= 0 && sticker.confidence > 0.5f; });
      });
  };

  bool preSettled = false;
  double lastPreMs = -1e18;
  bool observed = false;
  for (const auto& frame : observations) {
    if (!isSettled(frame)) continue;
    if (povOnlyGap && frame.tMs >= rotationMs - 20.0 && frame.tMs < turnMs) {
      if (turnMs - frame.tMs <= povGapMs) {
        preSettled = true;
        lastPreMs = std::max(lastPreMs, frame.tMs);
      }
      continue;
    }
    if (!povOnlyGap && frame.tMs > rotationMs && frame.tMs < turnMs) return std::nullopt;
    if (frame.tMs >= turnMs && frame.tMs <= turnMs + windowMs) observed = true;
  }
  if (!observed) return std::nullopt;
  if (povOnlyGap) {
    if (!preSettled) return std::nullopt;
    // Wait: a settled frame strictly between rotationMs and turnMs would be separate unless it IS the pre-turn frame.
    // Check if there are multiple settled frames inside [rotationMs - 20, turnMs) that show an intermediate state.
    int settledBefore = 0;
    for (const auto& frame : observations) {
      if (isSettled(frame) && frame.tMs >= rotationMs - 20.0 && frame.tMs < turnMs) ++settledBefore;
    }
    if (settledBefore > 1) return std::nullopt;
  }

  const auto& table = engineTables().moveCubie;
  const auto effect = multiplyCubie(table[moveIndex(rotation)], table[moveIndex(face)]);
  for (int family = static_cast<int>(MoveFamily::u); family <= static_cast<int>(MoveFamily::b); ++family) {
    for (int8_t amount : {1, 2, -1}) {
      const Move wide{static_cast<MoveFamily>(family), amount};
      if (table[moveIndex(wide)] == effect) return wide;
    }
  }
  return std::nullopt;
}

// ------------------------------------------------------------------ public orientation track & decoder

std::vector<FrameObservation> withOrientationTrack(const std::vector<FrameObservation>& observations) {
  bool anyPose = false;
  for (const auto& o : observations) if (o.cubeFound && validPose(o)) { anyPose = true; break; }
  if (observations.empty() || !anyPose) return observations;

  const int count = static_cast<int>(observations.size());
  const auto& T = engineTables();
  const FaceletArray solved = solvedFaceletsArray();

  std::vector<std::array<uint8_t, 24>> back(count);
  std::vector<std::array<double, 24>> forwards(count);
  std::vector<std::array<double, 24>> emissions(count);
  std::vector<std::array<double, 24 * 24>> transitions(count);

  std::array<double, 24> previous{};
  std::array<Quat, 24> prevPose{};
  bool hasPrevPose = false;

  for (int t = 0; t < count; ++t) {
    const auto& ob = observations[t];
    std::array<Quat, 24> pose{};
    bool hasPose = ob.cubeFound && cameraGrips(ob, pose);
    double dt = t > 0 ? std::max(0.0, ob.tMs - observations[t - 1].tMs) : 33.0;
    auto centres = centreReads(ob);
    std::array<double, 24> emission{};
    for (int c = 0; c < 24; ++c) {
      double sc = 0;
      const auto& cam = T.rotations[c].cam;
      for (const auto& cr : centres) {
        sc += (solved[cam[cr.j]] == cr.letter) ? (4.0 * cr.w) : (-3.0 * cr.w);
      }
      emission[c] = sc;
    }
    std::array<double, 24> next{};
    for (int j = 0; j < 24; ++j) {
      double best = -std::numeric_limits<double>::infinity();
      int bestPrev = 0;
      for (int k = 0; k < 24; ++k) {
        double cost = 0;
        if (!hasPose || !hasPrevPose) {
          cost = (k == j) ? 0.0 : ((hasPose || hasPrevPose) ? 0.6 : 1.4);
        } else {
          double ang = angleDegrees(pose[j], prevPose[k]);
          cost = 0.04 * std::max(0.0, ang - dt * 0.52) + 0.09 * std::max(0.0, ang - dt * 1.3 - 12.0);
        }
        transitions[t][j * 24 + k] = cost;
        double cand = previous[k] - cost;
        if (cand > best) { best = cand; bestPrev = k; }
      }
      next[j] = best + emission[j];
      back[t][j] = static_cast<uint8_t>(bestPrev);
    }
    forwards[t] = next;
    emissions[t] = emission;
    previous = next;
    prevPose = pose;
    hasPrevPose = hasPose;
  }

  int ori = static_cast<int>(std::max_element(previous.begin(), previous.end()) - previous.begin());
  std::vector<int> path(count);
  for (int t = count - 1; t >= 0; --t) {
    path[t] = ori;
    ori = back[t][ori];
  }

  std::array<double, 24> after{};
  auto out = observations;
  for (int t = count - 1; t >= 0; --t) {
    std::array<double, 24> scores{};
    double maximum = -std::numeric_limits<double>::infinity();
    for (int k = 0; k < 24; ++k) {
      scores[k] = forwards[t][k] + after[k];
      if (scores[k] > maximum) maximum = scores[k];
    }
    out[t].hasPoseTrack = true;
    out[t].poseTrackIdx = path[t];
    for (int k = 0; k < 24; ++k) {
      out[t].poseTrackCost[k] = std::min(14.0, (maximum - scores[k]) * 0.68);
    }
    std::array<double, 24> nextAfter{};
    for (int k = 0; k < 24; ++k) {
      double m = -std::numeric_limits<double>::infinity();
      for (int j = 0; j < 24; ++j) {
        double v = after[j] + emissions[t][j] - transitions[t][j * 24 + k];
        if (v > m) m = v;
      }
      nextAfter[k] = m;
    }
    after = nextAfter;
  }
  return out;
}

DecodeOutput decodeObservations(const std::vector<FrameObservation>& observations,
                                const std::string& scramble,
                                const DecodeOptions& opts,
                                const std::atomic<bool>* cancel) {
  const int beam = opts.beam;
  const double moveCost = opts.moveCost;
  const double reorientCost = opts.reorientCost;
  const int stride = std::max(1, opts.stride);
  const int reorientTop = opts.reorientTop < 0 ? beam : opts.reorientTop;
  const double faceFloor = opts.faceFloor;
  const double indirectCost = opts.indirectCost;
  const double sameFaceGapMs = opts.sameFaceGapMs;
  const double minTurnGapMs = opts.minTurnGapMs;
  const double wasteCost = opts.wasteCost;
  const double runWindowMs = opts.runWindowMs;
  const double motionWeight = opts.motionWeight;
  const double motionFloor = opts.motionFloor;
  const double motionPrior = opts.motionPrior;
  const int motionWindow = opts.motionWindow;
  const double motionDrop = opts.motionDrop;

  std::vector<Move> scrambleMoves;
  parseAlg(scramble, scrambleMoves);
  const FaceletArray startF = applyMovesFacelets(solvedFaceletsArray(), scrambleMoves);

  const auto& T = engineTables();
  const auto& ST = slabTable();
  static constexpr std::array<Move, 18> FACE_MOVES = {{
      {MoveFamily::U, 1}, {MoveFamily::U, -1}, {MoveFamily::U, 2},
      {MoveFamily::D, 1}, {MoveFamily::D, -1}, {MoveFamily::D, 2},
      {MoveFamily::R, 1}, {MoveFamily::R, -1}, {MoveFamily::R, 2},
      {MoveFamily::L, 1}, {MoveFamily::L, -1}, {MoveFamily::L, 2},
      {MoveFamily::F, 1}, {MoveFamily::F, -1}, {MoveFamily::F, 2},
      {MoveFamily::B, 1}, {MoveFamily::B, -1}, {MoveFamily::B, 2},
  }};

  std::vector<std::array<double, 18>> slabs(observations.size());
  std::vector<bool> hasSlab(observations.size(), false);
  if (motionWeight > 0) {
    for (size_t i = 0; i < observations.size(); ++i) {
      if (observations[i].hasMotion) {
        slabs[i] = slabProbs(observations[i].motion);
        hasSlab[i] = true;
      }
    }
  }

  struct Item { uint8_t j; uint8_t f; double w; bool hasSoft; std::array<double, 6> soft; uint8_t si; };
  struct FrameData {
    double tMs;
    std::vector<Item> items;
    bool hasMotion;
    std::array<double, 18> motion;
    bool hasPose;
    int poseIdx;
    std::array<double, 24> poseCost;
  };
  std::vector<FrameData> frames;
  frames.reserve(observations.size() / stride + 1);

  for (size_t i = 0; i < observations.size(); ++i) {
    if (static_cast<int>(i) % stride != 0) continue;
    const auto& o = observations[i];
    FrameData fd{};
    fd.tMs = o.tMs;
    if (motionWeight > 0) {
      for (int j = static_cast<int>(i) - motionWindow; j <= static_cast<int>(i) + motionWindow; ++j) {
        if (j < 0 || j >= static_cast<int>(observations.size()) || !hasSlab[j]) continue;
        if (!fd.hasMotion) { fd.hasMotion = true; fd.motion = slabs[j]; }
        else for (int k = 0; k < 18; ++k) fd.motion[k] = std::max(fd.motion[k], slabs[j][k]);
      }
    }
    uint64_t movingMask = 0;
    if (hasSlab[i]) {
      for (int k = 0; k < 9; ++k) {
        if (std::max(slabs[i][2 * k], slabs[i][2 * k + 1]) > motionDrop) movingMask |= ST.slabMask[k];
      }
    }
    if (o.cubeFound && (!o.midTurn || movingMask != 0)) {
      for (uint8_t si = 0; si < 6; ++si) {
        if (!o.sides[si].present) continue;
        for (int idx = 0; idx < 9; ++idx) {
          const auto& r = o.sides[si].stickers[idx];
          if (r.color < 0) continue;
          int facelet = si * 9 + idx;
          if (movingMask & (1ULL << facelet)) continue;
          Item it{};
          it.j = static_cast<uint8_t>(facelet);
          it.f = static_cast<uint8_t>(r.color);
          it.w = 0.3 + 0.7 * r.confidence;
          it.si = si;
          if (opts.soft && r.hasProbs) {
            it.hasSoft = true;
            for (int c = 0; c < 6; ++c) {
              it.soft[c] = std::max(-3.0, std::min(1.5, std::log(6.0 * r.probs[c] + 1e-6)));
            }
          }
          fd.items.push_back(it);
        }
      }
    }
    if (opts.poseOrientations && o.hasPoseTrack) {
      fd.hasPose = true;
      fd.poseIdx = o.poseTrackIdx;
      fd.poseCost = o.poseTrackCost;
    }
    frames.push_back(std::move(fd));
  }

  auto minQt = [](int n) {
    static constexpr int T[4] = {0, 1, 2, 1};
    return T[((n % 4) + 4) % 4];
  };
  auto nextRun = [&](const RunState& run, const Move& m, double t) -> std::pair<RunState, double> {
    int axis = moveAxis(m.family);
    int side = moveSide(m.family);
    int amt = m.amount == 2 ? 2 : m.amount;
    int qt = m.amount == 2 ? 2 : 1;
    if (wasteCost == 0.0 || !run.valid || run.axis != axis || t - run.t0 > runWindowMs) {
      RunState nr{true, axis, t, qt, {0, 0}, 0};
      nr.net[side] = amt;
      return {nr, 0.0};
    }
    RunState nr = run;
    nr.net[side] += amt;
    nr.qt += qt;
    nr.waste = nr.qt - minQt(nr.net[0]) - minQt(nr.net[1]);
    return {nr, wasteCost * std::max(0, nr.waste - run.waste)};
  };

  auto turnCost = [&](const Move& m, int rot, const FrameData& fr) -> double {
    if (!fr.hasMotion) return moveCost;
    auto [k, dir] = cameraSlab(cameraMove(m, rot));
    double q = dir == 0 ? std::max(fr.motion[2 * k], fr.motion[2 * k + 1])
                        : fr.motion[2 * k + (dir > 0 ? 0 : 1)];
    return moveCost - motionWeight * std::log((q + motionFloor) / motionPrior);
  };

  std::vector<HypNode> arena;
  arena.reserve(frames.size() * beam + 1024);
  std::vector<std::pair<std::vector<Move>, std::vector<Move>>> macroPool;
  std::vector<int> hyps;
  std::vector<std::string> log;
  std::unordered_map<HypKey, int, HypKeyHash> nextMap;
  nextMap.reserve(beam * 22);

  for (const auto& fr : frames) {
    if (cancel && cancel->load(std::memory_order_relaxed)) {
      return {{}, {}, false, {"cancelled"}, -std::numeric_limits<double>::infinity(), false, {}};
    }
    const double* oriCost = fr.hasPose ? fr.poseCost.data() : nullptr;
    auto scoreAt = [&](const FaceletArray& facelets, int rot) -> double {
      const auto& p = T.rotations[rot].cam;
      double s = 0, side = 0;
      int cur = -1;
      for (const auto& it : fr.items) {
        if (it.si != cur) {
          if (cur >= 0) s += std::max(side, -faceFloor);
          side = 0;
          cur = it.si;
        }
        uint8_t c = facelets[p[it.j]];
        side += it.hasSoft ? it.soft[c] : (c == it.f ? it.w : -it.w);
      }
      if (cur >= 0) s += std::max(side, -faceFloor);
      return s - (oriCost ? oriCost[rot] : 0.0);
    };
    auto bestRot = [&](const FaceletArray& facelets) -> std::pair<int, double> {
      int best = 0;
      double bs = -std::numeric_limits<double>::infinity();
      for (int c = 0; c < 24; ++c) {
        double s = scoreAt(facelets, c);
        if (s > bs) { bs = s; best = c; }
      }
      return {best, bs};
    };

    nextMap.clear();
    auto pushNode = [&](const HypNode& node) {
      HypKey key{node.facelets, node.rot, static_cast<uint8_t>(node.done ? 1 : 0), 0, -1};
      auto it = nextMap.find(key);
      if (it == nextMap.end()) {
        int id = static_cast<int>(arena.size());
        arena.push_back(node);
        nextMap.emplace(key, id);
      } else if (node.score > arena[it->second].score) {
        arena[it->second] = node;
      }
    };

    if (!fr.items.empty()) {
      auto [rot, s] = bestRot(startF);
      HypNode root{};
      root.facelets = startF;
      root.rot = static_cast<uint8_t>(rot);
      root.score = s;
      root.tMs = fr.tMs;
      pushNode(std::move(root));
    }

    for (int hi : hyps) {
      const HypNode h = arena[hi];  // copy out safely since arena may grow
      if (h.done) {
        pushNode(HypNode(h));
        continue;
      }
      int obsRot = fr.hasPose ? fr.poseIdx : static_cast<int>(h.rot);
      int views = (obsRot == h.rot) ? 1 : 2;
      for (int v = 0; v < views; ++v) {
        int rot = v ? obsRot : static_cast<int>(h.rot);
        double switched = v ? reorientCost : 0.0;
        {
          HypNode stay = h;
          stay.rot = static_cast<uint8_t>(rot);
          stay.score = h.score - switched + scoreAt(h.facelets, rot);
          pushNode(std::move(stay));
        }
        for (const auto& m : FACE_MOVES) {
          if (sameFaceGapMs > 0 && h.hasMove && h.move.family == m.family &&
              ((h.move.amount + m.amount) % 4 == 0) && (fr.tMs - h.tMs < sameFaceGapMs)) {
            continue;
          }
          if (minTurnGapMs > 0 && h.hasMove && moveAxis(h.move.family) != moveAxis(m.family) &&
              (fr.tMs - h.tMs < minTurnGapMs)) {
            continue;
          }
          FaceletArray nextF = applyMoveFacelets(h.facelets, m);
          auto [nRun, waste] = nextRun(h.run, m, fr.tMs);
          HypNode child{};
          child.facelets = nextF;
          child.rot = static_cast<uint8_t>(rot);
          child.score = h.score - switched - turnCost(m, rot, fr) - waste + scoreAt(nextF, rot);
          child.parent = hi;
          child.hasMove = true;
          child.move = m;
          child.tMs = fr.tMs;
          child.run = nRun;
          if (isSolvedFacelets(nextF)) {
            HypNode doneNode = child;
            doneNode.done = true;
            pushNode(std::move(doneNode));
          }
          pushNode(std::move(child));
        }
      }
    }

    if (opts.macros) {
      int macroLimit = std::min<int>(50, static_cast<int>(hyps.size()));
      for (int mi = 0; mi < macroLimit; ++mi) {
        int hi = hyps[mi];
        const HypNode h = arena[hi];
        if (h.done) continue;
        for (const auto& mc : lastLayerMacros(h.facelets)) {
          double cost = (2.0 * mc.steps + (mc.direct ? 0.0 : indirectCost)) * moveCost;
          HypNode child{};
          child.facelets = mc.facelets;
          child.rot = h.rot;
          child.score = h.score - cost + scoreAt(mc.facelets, h.rot);
          child.parent = hi;
          child.tMs = fr.tMs;
          child.macroIdx = static_cast<int32_t>(macroPool.size());
          macroPool.emplace_back(mc.moves, mc.shown);
          if (isSolvedFacelets(mc.facelets)) {
            HypNode doneNode = child;
            doneNode.done = true;
            pushNode(doneNode);
          }
          pushNode(child);
        }
      }
    }

    std::vector<int> list;
    list.reserve(nextMap.size());
    for (const auto& kv : nextMap) list.push_back(kv.second);
    topKIndices(list, arena, beam);

    if (!fr.items.empty()) {
      int topR = std::min(reorientTop, static_cast<int>(list.size()));
      std::vector<HypNode> extras;
      for (int i = 0; i < topR; ++i) {
        const auto& h = arena[list[i]];
        auto [rot, s] = bestRot(h.facelets);
        double cur = scoreAt(h.facelets, h.rot);
        if (rot != h.rot && s - cur > reorientCost) {
          HypNode ex = h;
          ex.rot = static_cast<uint8_t>(rot);
          ex.score = h.score - reorientCost + (s - cur);
          extras.push_back(std::move(ex));
        }
      }
      if (!extras.empty()) {
        for (auto& ex : extras) pushNode(std::move(ex));
        list.clear();
        for (const auto& kv : nextMap) list.push_back(kv.second);
        topKIndices(list, arena, beam);
      }
    }
    hyps = std::move(list);
  }

  int endIdx = -1;
  bool anySolved = false;
  for (int hi : hyps) {
    if (arena[hi].done || isSolvedFacelets(arena[hi].facelets)) {
      endIdx = hi;
      anySolved = true;
      break;
    }
  }
  if (endIdx < 0) {
    if (hyps.empty()) {
      log.push_back("no usable sticker observations");
      return {{}, {}, false, log, -std::numeric_limits<double>::infinity(), false, {}};
    }
    endIdx = hyps[0];
    log.push_back("no hypothesis ended solved");
  }

  std::vector<DecodedMove> moves;
  std::vector<FaceletArray> states;
  for (int cur = endIdx; cur >= 0; cur = arena[cur].parent) {
    const auto& h = arena[cur];
    states.push_back(h.facelets);
    if (h.hasMove) {
      moves.push_back({h.move, h.tMs, h.rot, false, false, {}});
    }
    if (h.macroIdx >= 0) {
      const auto& mp = macroPool[h.macroIdx];
      int n = static_cast<int>(mp.first.size());
      int k = static_cast<int>(mp.second.size());
      int pre = (n - k) / 2;
      for (int i = n - 1; i >= 0; --i) {
        bool inShown = (i >= pre && i < pre + k);
        moves.push_back({mp.first[i], h.tMs, h.rot, inShown, !inShown,
                         inShown ? mp.second[i - pre] : Move{}});
      }
    }
  }
  std::reverse(moves.begin(), moves.end());
  std::reverse(states.begin(), states.end());
  std::vector<FaceletArray> dedupStates;
  dedupStates.reserve(states.size());
  for (const auto& s : states) {
    if (dedupStates.empty() || dedupStates.back() != s) dedupStates.push_back(s);
  }
  return {std::move(moves), std::move(dedupStates), anySolved, std::move(log), arena[endIdx].score, false, {}};
}

DecodeOutput decodeFastVideo(const std::vector<FrameObservation>& observations,
                             const std::string& scramble,
                             const RealVideoOptions& opts,
                             const std::atomic<bool>* cancel) {
  std::vector<FrameObservation> frames;
  for (const auto& o : observations) {
    if (!std::isfinite(o.tMs)) continue;
    if (opts.hasStartMs && o.tMs < opts.startMs - 60.0) continue;
    if (opts.hasStopMs && o.tMs > opts.stopMs + 100.0) continue;
    frames.push_back(o);
  }

  bool hasStickerEvidence = false;
  double firstStickerMs = 0;
  bool seenFirst = false;
  for (const auto& o : frames) {
    if (!o.cubeFound) continue;
    bool hasNonCentre = false;
    for (int si = 0; si < 6; ++si) {
      if (!o.sides[si].present) continue;
      for (int i = 0; i < 9; ++i) {
        if (i != 4 && o.sides[si].stickers[i].color >= 0 && o.sides[si].stickers[i].confidence > 0) {
          hasNonCentre = true;
          break;
        }
      }
      if (hasNonCentre) break;
    }
    if (!hasNonCentre) continue;
    if (!seenFirst) { firstStickerMs = o.tMs; seenFirst = true; }
    else if (o.tMs != firstStickerMs) { hasStickerEvidence = true; break; }
  }

  int poseCount = 0;
  std::set<double> poseTimes;
  bool hasDistinctCentres = false;
  for (const auto& o : frames) {
    if (o.cubeFound && validPose(o)) poseTimes.insert(o.tMs);
    if (!o.midTurn && validPose(o)) {
      auto cr = centreReads(o);
      std::set<int> js;
      std::set<uint8_t> ls;
      for (const auto& c : cr) { js.insert(c.j); ls.insert(c.letter); }
      if (js.size() >= 2 && ls.size() >= 2) hasDistinctCentres = true;
    }
  }
  poseCount = static_cast<int>(poseTimes.size());
  bool canGuide = hasStickerEvidence && opts.poseOrientations && poseCount >= 2 && hasDistinctCentres;

  RealVideoOptions fastOpts = opts;
  fastOpts.minTurnGapMs = 20.0;
  fastOpts.motionWeight = 0.65;
  fastOpts.moveCost = 2.5;
  fastOpts.faceFloor = 3.0;
  fastOpts.reorientCost = 2.0;
  fastOpts.lastLayer = false;
  fastOpts.poseOrientations = canGuide;
  fastOpts.sameFaceGapMs = 250.0;
  fastOpts.wasteCost = 1.5;
  fastOpts.macros = false;

  auto guidedFrames = canGuide ? withOrientationTrack(frames) : frames;
  DecodeOutput primary;
  if (!opts.hasEm) {
    RealVideoOptions qOpts = fastOpts;
    qOpts.hasEm = true;
    qOpts.em = 0;
    primary = decodeRealVideo(guidedFrames, scramble, qOpts, cancel);
    if (!primary.solved && !(cancel && cancel->load(std::memory_order_relaxed))) {
      primary = decodeRealVideo(guidedFrames, scramble, fastOpts, cancel);
    }
  } else {
    primary = decodeRealVideo(guidedFrames, scramble, fastOpts, cancel);
  }
  if (primary.solved) {
    primary.log.push_back(canGuide ? "fast footage: pose-guided raw turns" : "fast footage: unassisted raw turns");
    return primary;
  }
  if (cancel && cancel->load(std::memory_order_relaxed)) return primary;

  RealVideoOptions fbOpts = fastOpts;
  fbOpts.moveCost = 1.5;
  fbOpts.poseOrientations = false;
  DecodeOutput fallback = decodeRealVideo(frames, scramble, fbOpts, cancel);
  if (fallback.solved) {
    fallback.log.push_back("fast footage: unassisted raw turns");
    return fallback;
  }
  primary.log.push_back("both fast-footage passes failed to end solved");
  return primary;
}

DecodeOutput decodeRealVideo(const std::vector<FrameObservation>& observations,
                             const std::string& scramble,
                             const RealVideoOptions& opts,
                             const std::atomic<bool>* cancel) {
  DecodeOptions baseOpts = opts;
  baseOpts.macros = false;

  std::vector<FrameObservation> obs;
  for (const auto& o : observations) {
    if (opts.hasStartMs && o.tMs < opts.startMs - 150.0) continue;
    if (opts.hasStopMs && o.tMs > opts.stopMs + 300.0) continue;
    obs.push_back(o);
  }

  DecodeOutput out = decodeObservations(obs, scramble, baseOpts, cancel);
  int em = opts.hasEm ? opts.em : 2;
  for (int i = 0; i < em; ++i) {
    if (cancel && cancel->load(std::memory_order_relaxed)) break;
    DecodeOptions softOpts = baseOpts;
    softOpts.soft = true;
    out = decodeObservations(withConfusion(obs, confusionFrom(obs, out)), scramble, softOpts, cancel);
  }
  if (opts.lastLayer && !(cancel && cancel->load(std::memory_order_relaxed))) {
    int k = f2lDoneIndex(out);
    int grip = -1;
    if (k > 0) {
      DecodeOutput head = out;
      head.moves.resize(k);
      head.hasLastLayer = false;
      auto g = gripsFor(head, -1, {}, opts.hasStartMs ? opts.startMs : 0.0);
      if (!g.second.empty()) grip = g.second.back();
    }
    double stopMs = opts.hasStopMs ? opts.stopMs : std::numeric_limits<double>::infinity();
    fitLastLayer(out, obs, stopMs, grip, cancel);
  }
  return out;
}

// ------------------------------------------------------------------ finish evidence & reconstruct

namespace {

struct FinishReadInfo {
  std::vector<std::pair<int, uint8_t>> items;
  bool uniform = false;
  bool contradiction = false;
};

FinishReadInfo finishRead(const FrameObservation& frame) {
  FinishReadInfo res;
  for (int si = 0; si < 6; ++si) {
    if (!frame.sides[si].present) continue;
    const auto& centre = frame.sides[si].stickers[4];
    int visible = 0;
    for (int i = 0; i < 9; ++i) {
      const auto& st = frame.sides[si].stickers[i];
      if (st.color < 0 || st.confidence < 0.65f) continue;
      res.items.push_back({si * 9 + i, static_cast<uint8_t>(st.color)});
      if (centre.color < 0 || centre.confidence < 0.65f) continue;
      ++visible;
      if (st.color != centre.color) res.contradiction = true;
    }
    if (centre.color >= 0 && centre.confidence >= 0.65f && visible >= 5) res.uniform = true;
  }
  return res;
}

}  // namespace

FinishEvidenceResult checkFinishEvidence(const std::vector<FrameObservation>& observations,
                                         double stopMs,
                                         const FaceletArray* previousState,
                                         double lastTurnMs) {
  FinishEvidenceResult res{};
  double previous = -std::numeric_limits<double>::infinity();
  const auto& T = engineTables();
  const FaceletArray solved = solvedFaceletsArray();

  for (const auto& frame : observations) {
    if (!std::isfinite(frame.tMs) || frame.tMs < 0 || frame.tMs > stopMs + 1000.0 || frame.tMs <= previous) {
      continue;
    }
    previous = frame.tMs;
    if (res.confirmations >= 2 && frame.tMs > stopMs + 100.0) break;
    if (frame.midTurn || (frame.hasMotion && frame.motion.confidence > 0.5)) {
      res.confirmations = 0;
      res.hasFirstMs = res.hasLastMs = false;
      continue;
    }
    if (!frame.cubeFound) continue;
    auto read = finishRead(frame);
    if (read.contradiction) {
      ++res.contradictions;
      res.confirmations = 0;
      res.hasFirstMs = res.hasLastMs = false;
      continue;
    }
    if (!read.uniform || frame.tMs < lastTurnMs) continue;
    if (previousState) {
      std::vector<int> possible;
      for (int c = 0; c < 24; ++c) {
        const auto& cam = T.rotations[c].cam;
        bool ok = true;
        for (const auto& [idx, f] : read.items) {
          if (solved[cam[idx]] != f) { ok = false; break; }
        }
        if (ok) possible.push_back(c);
      }
      if (possible.empty()) continue;
      bool ambiguous = false;
      for (int c : possible) {
        const auto& cam = T.rotations[c].cam;
        int diffs = 0;
        for (const auto& [idx, f] : read.items) {
          if (idx % 9 != 4 && (*previousState)[cam[idx]] != f) ++diffs;
        }
        if (diffs < 2) { ambiguous = true; break; }
      }
      if (ambiguous) continue;
    }
    if (!res.hasFirstMs) { res.hasFirstMs = true; res.firstMs = frame.tMs; }
    res.hasLastMs = true;
    res.lastMs = frame.tMs;
    ++res.confirmations;
  }
  res.confirmed = res.confirmations >= 2;
  return res;
}

std::vector<std::pair<double, double>> computeMissingRanges(const std::vector<FrameObservation>& observations,
                                                            double stopMs) {
  std::vector<double> times;
  times.reserve(observations.size());
  for (const auto& o : observations) {
    if (std::isfinite(o.tMs) && o.tMs >= 0 && o.tMs <= stopMs) times.push_back(o.tMs);
  }
  if (times.empty()) return {{0.0, stopMs}};
  std::sort(times.begin(), times.end());
  std::vector<std::pair<double, double>> ranges;
  double prev = times[0];
  if (prev > 250.0) ranges.emplace_back(0.0, prev - 1.0);
  for (size_t i = 1; i < times.size(); ++i) {
    if (times[i] - prev > 250.0) ranges.emplace_back(prev + 1.0, times[i] - 1.0);
    prev = times[i];
  }
  if (stopMs - prev > 250.0) ranges.emplace_back(prev + 1.0, stopMs);
  return ranges;
}

ReconstructionResult reconstructSolve(const std::vector<FrameObservation>& observations,
                                      const std::string& scramble,
                                      double stopMs,
                                      const std::string& topFace,
                                      const std::string& frontFace,
                                      bool standardMode,
                                      int beam,
                                      const std::atomic<bool>* cancel) {
  ReconstructionResult res{};
  res.finish = checkFinishEvidence(observations, stopMs);
  if (!res.finish.confirmed) {
    res.reason = "finish-not-observed";
    return res;
  }

  const auto& T = engineTables();
  const FaceletArray solved = solvedFaceletsArray();
  bool sawUnsolved = false;
  for (const auto& frame : observations) {
    if (!frame.cubeFound || frame.midTurn || frame.tMs < 0 || frame.tMs > stopMs) continue;
    auto info = finishRead(frame);
    std::vector<int> anchored;
    for (int c = 0; c < 24; ++c) {
      const auto& cam = T.rotations[c].cam;
      bool hasCentre = false, ok = true;
      for (const auto& [idx, f] : info.items) {
        if (idx % 9 == 4) {
          hasCentre = true;
          if (solved[cam[idx]] != f) { ok = false; break; }
        }
      }
      if (hasCentre && ok) anchored.push_back(c);
    }
    if (!anchored.empty()) {
      bool allUnsolved = true;
      for (int c : anchored) {
        const auto& cam = T.rotations[c].cam;
        int diffs = 0;
        for (const auto& [idx, f] : info.items) {
          if (idx % 9 != 4 && solved[cam[idx]] != f) ++diffs;
        }
        if (diffs < 2) { allUnsolved = false; break; }
      }
      if (allUnsolved) { sawUnsolved = true; break; }
    }
  }
  if (!sawUnsolved) {
    res.reason = "unsolved-state-not-observed";
    return res;
  }

  RealVideoOptions opts;
  opts.startMs = 0.0;
  opts.hasStartMs = true;
  opts.stopMs = standardMode ? (stopMs + 1500.0) : stopMs;
  opts.hasStopMs = true;
  opts.poseOrientations = true;
  if (!standardMode) opts.beam = beam;

  std::vector<FrameObservation> searchFrames;
  if (!standardMode) {
    for (const auto& o : observations) {
      if (o.tMs >= -60.0 && o.tMs <= stopMs + 100.0) searchFrames.push_back(o);
    }
  } else {
    searchFrames = observations;
  }

  DecodeOutput out = standardMode
      ? decodeRealVideo(searchFrames, scramble, opts, cancel)
      : decodeFastVideo(searchFrames, scramble, opts, cancel);
  res.decodedMoves = static_cast<int>(out.moves.size());
  res.score = out.score;
  res.log = out.log;

  if (!out.solved) {
    res.reason = "replay-not-solved";
    return res;
  }

  auto cameraPoses = cameraPoseTrack(observations, &out, 0.0, stopMs + 1500.0);
  int topF = topFace.empty() ? 3 : faceIndex(topFace[0]);
  int frontF = frontFace.empty() ? 5 : faceIndex(frontFace[0]);
  if (topF < 0) topF = 3;
  if (frontF < 0) frontF = 5;
  int initial = startGripFor(out, topF, frontF);
  auto track = initial >= 0 ? alignTrack(cameraPoses, gripQuatTables().grips[initial])
                            : alignTrack(cameraPoses, gripQuatTables().defaultStart);
  auto grips = gripsFor(out, initial, track, 0.0);
  auto timeline = buildCameraTimeline(out, 0.0, grips, track, searchFrames);

  std::vector<Move> scrambleMoves;
  if (!parseAlg(scramble, scrambleMoves)) {
    res.reason = "decoder-error";
    res.error = "Invalid scramble";
    return res;
  }
  FaceletArray startF = applyMovesFacelets(solved, scrambleMoves);
  FaceletArray replayF = startF;
  for (const auto& tm : timeline) replayF = applyMoveFacelets(replayF, tm.move);
  if (!isSolvedFacelets(replayF) || timeline.empty()) {
    res.reason = "replay-not-solved";
    return res;
  }

  int lastTurn = -1;
  for (int i = static_cast<int>(timeline.size()) - 1; i >= 0; --i) {
    if (!timeline[i].rotation) { lastTurn = i; break; }
  }
  if (lastTurn < 0) {
    res.reason = "replay-not-solved";
    return res;
  }
  FaceletArray prevF = startF;
  for (int i = 0; i < lastTurn; ++i) prevF = applyMoveFacelets(prevF, timeline[i].move);

  int canonIdx = -1;
  for (int c = 0; c < 24; ++c) {
    const auto& cam = T.rotations[c].cam;
    bool ok = true;
    for (int ci : CENTRES) if (prevF[cam[ci]] != solved[ci]) { ok = false; break; }
    if (ok) { canonIdx = c; break; }
  }
  if (canonIdx < 0) {
    res.reason = "replay-not-solved";
    return res;
  }
  FaceletArray fixedPrev{};
  for (int i = 0; i < 54; ++i) fixedPrev[i] = prevF[T.rotations[canonIdx].cam[i]];
  FinishEvidenceResult finalFinish = checkFinishEvidence(observations, stopMs, &fixedPrev, timeline[lastTurn].tMs);
  res.finish = finalFinish;
  if (!finalFinish.confirmed) {
    res.reason = "last-turn-not-observed";
    return res;
  }

  int beforeFinish = 0;
  for (const auto& m : out.moves) if (m.tMs < stopMs - 300.0) ++beforeFinish;
  std::vector<FaceletArray> tailStates(out.states.begin() + std::min<size_t>(beforeFinish, out.states.size()),
                                       out.states.end());
  res.finishPenalty = classifyFinish(observations, stopMs, tailStates);

  res.states.reserve(timeline.size() + 1);
  res.states.push_back(startF);
  for (const auto& tm : timeline) {
    if (tm.rotation) ++res.rotations;
    res.states.push_back(applyMoveFacelets(res.states.back(), tm.move));
  }
  res.moves = std::move(timeline);
  res.ok = true;
  res.reason = "verified";
  return res;
}

}  // namespace cube
