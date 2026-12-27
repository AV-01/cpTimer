#pragma once

#include <array>
#include <cstdint>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace cube {

inline constexpr char FACES[6] = {'U', 'R', 'F', 'D', 'L', 'B'};
// WCA scheme indexed by face index (0=U,1=R,2=F,3=D,4=L,5=B)
inline constexpr char WCA_COLORS[6] = {'W', 'R', 'G', 'Y', 'O', 'B'};

inline int faceIndex(char c) {
  switch (c) {
    case 'U': return 0;
    case 'R': return 1;
    case 'F': return 2;
    case 'D': return 3;
    case 'L': return 4;
    case 'B': return 5;
    default: return -1;
  }
}

inline int colorCharToFace(char c) {
  switch (c) {
    case 'W': return 0;
    case 'R': return 1;
    case 'G': return 2;
    case 'Y': return 3;
    case 'O': return 4;
    case 'B': return 5;
    default: return -1;
  }
}

// Family order matches cubie.ts FAMILIES:
// U, D, R, L, F, B, u, d, r, l, f, b, M, E, S, x, y, z
enum class MoveFamily : uint8_t {
  U = 0, D, R, L, F, B,
  u, d, r, l, f, b,
  M, E, S, x, y, z
};

struct Move {
  MoveFamily family = MoveFamily::U;
  int8_t amount = 1;  // 1, 2, -1

  bool operator==(const Move& o) const { return family == o.family && amount == o.amount; }
  bool operator!=(const Move& o) const { return !(*this == o); }
};

inline bool isOuter(MoveFamily f) { return static_cast<uint8_t>(f) < 6; }
inline bool isRotation(MoveFamily f) {
  return f == MoveFamily::x || f == MoveFamily::y || f == MoveFamily::z;
}
inline bool isRotation(const Move& m) { return isRotation(m.family); }

inline int moveAxis(MoveFamily f) {
  switch (f) {
    case MoveFamily::R: case MoveFamily::L: case MoveFamily::M:
    case MoveFamily::r: case MoveFamily::l: case MoveFamily::x: return 0;
    case MoveFamily::U: case MoveFamily::D: case MoveFamily::E:
    case MoveFamily::u: case MoveFamily::d: case MoveFamily::y: return 1;
    default: return 2;
  }
}

inline int moveSide(MoveFamily f) {
  // 0 for + (U, R, F), 1 for - (D, L, B)
  switch (f) {
    case MoveFamily::U: case MoveFamily::R: case MoveFamily::F: return 0;
    default: return 1;
  }
}

inline int moveIndex(const Move& m) {
  int a = (m.amount == 1) ? 0 : (m.amount == 2) ? 1 : 2;
  return static_cast<int>(m.family) * 3 + a;
}

// 54-byte facelet array where each entry is 0..5 ('U','R','F','D','L','B')
using FaceletArray = std::array<uint8_t, 54>;

inline FaceletArray solvedFaceletsArray() {
  FaceletArray f{};
  for (int i = 0; i < 54; ++i) f[i] = static_cast<uint8_t>(i / 9);
  return f;
}

std::string faceletsToString(const FaceletArray& f);
bool stringToFacelets(std::string_view s, FaceletArray& out);
bool isSolvedFacelets(const FaceletArray& f);

struct CubieState {
  // [0..8) cp, [8..16) co, [16..28) ep, [28..40) eo, [40..46) ct
  uint8_t data[46]{};

  uint8_t& cp(int i) { return data[i]; }
  uint8_t cp(int i) const { return data[i]; }
  uint8_t& co(int i) { return data[8 + i]; }
  uint8_t co(int i) const { return data[8 + i]; }
  uint8_t& ep(int i) { return data[16 + i]; }
  uint8_t ep(int i) const { return data[16 + i]; }
  uint8_t& eo(int i) { return data[28 + i]; }
  uint8_t eo(int i) const { return data[28 + i]; }
  uint8_t& ct(int i) { return data[40 + i]; }
  uint8_t ct(int i) const { return data[40 + i]; }

  bool operator==(const CubieState& o) const;
};

struct RotationEntry {
  std::vector<Move> moves;
  CubieState state;
  std::array<uint8_t, 54> cam;  // CAM[c][j]
};

struct EngineTables {
  std::array<CubieState, 54> moveCubie;
  std::array<std::array<uint8_t, 54>, 54> moveFaceletPerm;  // dst[j] = src[perm[j]]
  std::array<RotationEntry, 24> rotations;
  std::array<std::array<uint8_t, 2>, 24> gripFaces;  // [up_face, front_face]
  std::vector<Move> rotBetween[24][24];
  std::array<std::vector<Move>, 54> splitWideOrSlice;
};

const EngineTables& engineTables();

CubieState solvedCubie();
CubieState multiplyCubie(const CubieState& a, const CubieState& b);
CubieState invertCubie(const CubieState& a);
CubieState applyMoveCubie(const CubieState& s, const Move& m);
CubieState applyMovesCubie(const CubieState& s, const std::vector<Move>& moves);
FaceletArray applyMoveFacelets(const FaceletArray& f, const Move& m);
FaceletArray applyMovesFacelets(const FaceletArray& f, const std::vector<Move>& moves);
FaceletArray cubieToFacelets(const CubieState& s);
bool faceletsToCubie(const FaceletArray& f, CubieState& out);
CubieState recolourCubie(const CubieState& s);
bool reframeCubie(const CubieState& s, int wantUp, int wantFront, int wantDown, int wantLeft, CubieState& out);
bool isSolvedCubie(const CubieState& s);

bool parseAlg(std::string_view alg, std::vector<Move>& out, std::string* err = nullptr);
std::string formatMove(const Move& m);
std::string formatAlg(const std::vector<Move>& moves);
Move invertMove(const Move& m);
std::vector<Move> invertAlg(const std::vector<Move>& moves);
std::vector<Move> simplifyAlg(const std::vector<Move>& moves);
std::vector<Move> stripRotations(const std::vector<Move>& moves);
std::string generateRandomScramble(int count = 25);

// CFOP goals in a center-normalized frame with the chosen cross on D.
bool crossDone(const CubieState& s);
int solvedSlotMask(const CubieState& s);
bool f2lDone(const CubieState& s);
bool eoDone(const CubieState& s);
bool ollDone(const CubieState& s);
bool cornersPermuted(const CubieState& s);
bool pllDone(const CubieState& s);

// OLL / PLL tables & segmentation
struct StepSplit {
  std::string step;
  double startMs = 0;
  double endMs = 0;
  double recognitionMs = 0;
  double executionMs = 0;
  int moveCount = 0;
  std::string caseName;
};

struct TimedMove {
  Move move;
  double startMs = 0;
  double endMs = 0;
  double confidence = 0.9;
};

const std::array<std::string, 57>& ollAlgs();
const std::vector<std::pair<std::string, std::string>>& pllAlgs();
int classifyOll(const CubieState& n);  // -1 unknown, 0 oriented, 1..57
std::string classifyPll(const CubieState& n);  // "", "solved", or name
std::vector<StepSplit> segmentCFOP(const FaceletArray& startState, const std::vector<TimedMove>& moves,
                                   double timerStartMs);

}  // namespace cube
