#include "CubeVisionFit.hpp"
#include "CubeEngine.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace cube {

namespace {

constexpr int MODEL_CROP_SIDE = 288;

// YOLO pose model channels 7..12 order: ['W','Y','O','R','B','G']
// Mapped to WCA_COLORS order:           ['W','R','G','Y','O','B'] -> {0, 3, 4, 1, 5, 2}
constexpr int MODEL_TO_WCA[6] = {0, 3, 4, 1, 5, 2};

struct Candidate {
  double x, y, w, h;
  double score;
  int label;
  int ordinal;
  double px, py;
  bool hasProbs;
  std::array<float, 6> probs;
};

std::vector<Candidate> nms(std::vector<Candidate>& rows, double threshold, int limit) {
  std::sort(rows.begin(), rows.end(), [](const Candidate& a, const Candidate& b) {
    if (a.score != b.score) return a.score > b.score;
    return a.ordinal < b.ordinal;
  });
  if (static_cast<int>(rows.size()) > limit) rows.resize(limit);
  std::vector<Candidate> keep;
  keep.reserve(rows.size());
  for (const auto& row : rows) {
    bool suppressed = false;
    for (const auto& k : keep) {
      if (k.label != row.label) continue;
      double ix = std::max(0.0, std::min(row.x + row.w, k.x + k.w) - std::max(row.x, k.x));
      double iy = std::max(0.0, std::min(row.y + row.h, k.y + k.h) - std::max(row.y, k.y));
      double inter = ix * iy;
      double uni = row.w * row.h + k.w * k.h - inter;
      if (uni > 0 && inter / uni > threshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) keep.push_back(row);
  }
  return keep;
}

using Vec3 = std::array<double, 3>;
using Mat3 = std::array<double, 9>;
using Pt = std::array<double, 2>;
using Homography = std::array<double, 9>;

Vec3 mulVec(const Mat3& m, const Vec3& v) {
  return {
      m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
      m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
      m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  };
}

Mat3 mulMat(const Mat3& a, const Mat3& b) {
  Mat3 r{};
  for (int row = 0; row < 3; ++row) {
    for (int col = 0; col < 3; ++col) {
      r[row * 3 + col] = a[row * 3 + 0] * b[col] + a[row * 3 + 1] * b[3 + col] + a[row * 3 + 2] * b[6 + col];
    }
  }
  return r;
}

Mat3 axisRotation(int axis, double angle) {
  double c = std::cos(angle), s = std::sin(angle);
  if (axis == 0) return {1, 0, 0, 0, c, -s, 0, s, c};
  if (axis == 1) return {c, 0, s, 0, 1, 0, -s, 0, c};
  return {c, -s, 0, s, c, 0, 0, 0, 1};
}

Mat3 rotVec(const Vec3& w) {
  double th = std::sqrt(w[0] * w[0] + w[1] * w[1] + w[2] * w[2]);
  if (th < 1e-12) return {1, 0, 0, 0, 1, 0, 0, 0, 1};
  double x = w[0] / th, y = w[1] / th, z = w[2] / th;
  double c = std::cos(th), s = std::sin(th), C = 1.0 - c;
  return {
      c + x * x * C, x * y * C - z * s, x * z * C + y * s,
      y * x * C + z * s, c + y * y * C, y * z * C - x * s,
      z * x * C - y * s, z * y * C + x * s, c + z * z * C,
  };
}

double rotDistance(const Mat3& a, const Mat3& b) {
  double tr = 0;
  for (int i = 0; i < 9; ++i) tr += a[i] * b[i];
  return std::acos(std::max(-1.0, std::min(1.0, (tr - 1.0) / 2.0)));
}

// Homography helpers (lattice.ts)
std::pair<double, double> applyH(const Homography& H, double u, double v) {
  double w = H[6] * u + H[7] * v + H[8];
  return {(H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w};
}

Homography invertH(const Homography& H) {
  double a = H[0], b = H[1], c = H[2];
  double d = H[3], e = H[4], f = H[5];
  double g = H[6], h = H[7], i = H[8];
  double A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  double det = a * A + b * B + c * C;
  return {
      A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
      B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
      C / det, -(a * h - b * g) / det, (a * e - b * d) / det,
  };
}

bool solveLinear(std::vector<std::vector<double>>& A, std::vector<double>& b, std::vector<double>& out) {
  int n = static_cast<int>(b.size());
  for (int i = 0; i < n; ++i) A[i].push_back(b[i]);
  for (int c = 0; c < n; ++c) {
    int p = c;
    for (int r = c + 1; r < n; ++r) {
      if (std::abs(A[r][c]) > std::abs(A[p][c])) p = r;
    }
    if (std::abs(A[p][c]) < 1e-12) return false;
    std::swap(A[c], A[p]);
    for (int r = 0; r < n; ++r) {
      if (r == c) continue;
      double k = A[r][c] / A[c][c];
      for (int j = c; j <= n; ++j) A[r][j] -= k * A[c][j];
    }
  }
  out.resize(n);
  for (int i = 0; i < n; ++i) out[i] = A[i][n] / A[i][i];
  return true;
}

bool leastSquares(const std::vector<std::vector<double>>& rows, const std::vector<double>& rhs,
                  std::vector<double>& out) {
  int m = static_cast<int>(rows[0].size());
  std::vector<std::vector<double>> AtA(m, std::vector<double>(m, 0.0));
  std::vector<double> Atb(m, 0.0);
  for (size_t k = 0; k < rows.size(); ++k) {
    for (int i = 0; i < m; ++i) {
      Atb[i] += rows[k][i] * rhs[k];
      for (int j = 0; j < m; ++j) AtA[i][j] += rows[k][i] * rows[k][j];
    }
  }
  return solveLinear(AtA, Atb, out);
}

struct Hit { int u, v; double x, y, err; int kind; };

bool fitHomography(const std::vector<Hit>& pts, bool affineOnly, Homography& out) {
  if (pts.size() < 3) return false;
  uint8_t uMask = 0, vMask = 0;
  for (const auto& p : pts) {
    uMask |= (1 << p.u);
    vMask |= (1 << p.v);
  }
  int distinct = std::min(__builtin_popcount(uMask), __builtin_popcount(vMask));
  if (affineOnly || pts.size() == 3 || distinct < 2) {
    std::vector<std::vector<double>> rows;
    std::vector<double> rhs;
    rows.reserve(pts.size() * 2);
    rhs.reserve(pts.size() * 2);
    for (const auto& p : pts) {
      rows.push_back({static_cast<double>(p.u), static_cast<double>(p.v), 1, 0, 0, 0});
      rhs.push_back(p.x);
      rows.push_back({0, 0, 0, static_cast<double>(p.u), static_cast<double>(p.v), 1});
      rhs.push_back(p.y);
    }
    std::vector<double> s;
    if (!leastSquares(rows, rhs, s)) return false;
    out = {s[0], s[1], s[2], s[3], s[4], s[5], 0, 0, 1};
    return true;
  }
  std::vector<std::vector<double>> rows;
  std::vector<double> rhs;
  rows.reserve(pts.size() * 2);
  rhs.reserve(pts.size() * 2);
  for (const auto& p : pts) {
    double u = p.u, v = p.v;
    rows.push_back({u, v, 1, 0, 0, 0, -u * p.x, -v * p.x});
    rhs.push_back(p.x);
    rows.push_back({0, 0, 0, u, v, 1, -u * p.y, -v * p.y});
    rhs.push_back(p.y);
  }
  std::vector<double> s;
  if (!leastSquares(rows, rhs, s)) return false;
  out = {s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], 1};
  return true;
}

// Landmark grid (landmark-grid.ts)
struct Seed { int u, v, a, b; };
struct LandmarkTables {
  std::array<std::vector<Seed>, 27> byKinds;
  LandmarkTables() {
    auto kindOf = [](int u, int v) {
      int eu = (u == 0 || u == 3) ? 1 : 0;
      int ev = (v == 0 || v == 3) ? 1 : 0;
      return 2 - eu - ev;
    };
    for (int i = 0; i < 16; ++i) {
      int u = i % 4, v = i >> 2;
      for (int a : {1, 2}) {
        for (int b : {1, 2}) {
          if (u + a > 3 || v + b > 3) continue;
          int key = kindOf(u, v) * 9 + kindOf(u + a, v) * 3 + kindOf(u, v + b);
          byKinds[key].push_back({u, v, a, b});
        }
      }
    }
  }
};

const LandmarkTables& landmarkTables() {
  static const LandmarkTables* t = new LandmarkTables();
  return *t;
}

bool validFeature(double x, double y, double conf) {
  return std::isfinite(x) && std::isfinite(y) && std::isfinite(conf) && conf >= 0.5 && conf <= 1.0;
}

bool fitLandmarkFace(const std::vector<GridLandmark>& landmarks, const std::vector<StickerPoint>& stickers,
                     double scale, Homography& outH) {
  std::vector<GridLandmark> points;
  for (const auto& l : landmarks) if (validFeature(l.x, l.y, l.confidence)) points.push_back(l);
  std::stable_sort(points.begin(), points.end(), [](const auto& a, const auto& b) {
    return a.confidence > b.confidence;
  });
  if (points.size() > 30) points.resize(30);

  std::vector<StickerPoint> seen;
  for (const auto& s : stickers) if (validFeature(s.x, s.y, s.confidence)) seen.push_back(s);
  if (seen.size() > 40) seen.resize(40);
  if (points.size() < 5 || seen.size() < 3) return false;

  auto kindOf = [](int u, int v) { return 2 - ((u == 0 || u == 3) ? 1 : 0) - ((v == 0 || v == 3) ? 1 : 0); };

  auto collect = [&](const Homography& inv, double tol) {
    std::array<Hit, 16> slots{};
    std::array<bool, 16> used{};
    double error = 0;
    for (const auto& p : points) {
      auto [x, y] = applyH(inv, p.x / scale, p.y / scale);
      int u = static_cast<int>(std::llround(x));
      int v = static_cast<int>(std::llround(y));
      double err = std::hypot(u - x, v - y);
      if (u < 0 || v < 0 || u > 3 || v > 3 || !(err <= tol) || kindOf(u, v) != p.kind) continue;
      int id = v * 4 + u;
      if (!used[id] || slots[id].err > err) {
        error += err - (used[id] ? slots[id].err : 0.0);
        slots[id] = {u, v, p.x / scale, p.y / scale, err, p.kind};
        used[id] = true;
      }
    }
    std::vector<Hit> hits;
    for (int id = 0; id < 16; ++id) if (used[id]) hits.push_back(slots[id]);
    return std::pair<std::vector<Hit>, double>{std::move(hits), error};
  };

  auto stickerSupport = [&](const Homography& inv) {
    uint16_t cells = 0;
    for (const auto& p : seen) {
      auto [x, y] = applyH(inv, p.x / scale, p.y / scale);
      int u = static_cast<int>(std::floor(x));
      int v = static_cast<int>(std::floor(y));
      if (u >= 0 && u < 3 && v >= 0 && v < 3 && std::hypot(x - u - 0.5, y - v - 0.5) < 0.31) {
        cells |= (1 << (3 * v + u));
      }
    }
    return __builtin_popcount(cells);
  };

  const auto& byKinds = landmarkTables().byKinds;
  Homography best{};
  bool hasBest = false;
  double bestScore = -std::numeric_limits<double>::infinity();
  std::set<std::string> tried;

  for (size_t pi = 0; pi < points.size(); ++pi) {
    const auto& p = points[pi];
    std::vector<const GridLandmark*> near;
    near.reserve(points.size() - 1);
    for (size_t qi = 0; qi < points.size(); ++qi) {
      if (qi != pi) near.push_back(&points[qi]);
    }
    std::sort(near.begin(), near.end(), [&](const GridLandmark* a, const GridLandmark* b) {
      return std::hypot(a->x - p.x, a->y - p.y) < std::hypot(b->x - p.x, b->y - p.y);
    });
    if (near.size() > 12) near.resize(12);

    for (const auto* q : near) {
      for (const auto* r : near) {
        if (q == r) continue;
        const auto& compatible = byKinds[p.kind * 9 + q->kind * 3 + r->kind];
        for (const auto& sd : compatible) {
          double ax = (q->x - p.x) / (sd.a * scale), ay = (q->y - p.y) / (sd.a * scale);
          double bx = (r->x - p.x) / (sd.b * scale), by = (r->y - p.y) / (sd.b * scale);
          double ua = std::hypot(ax, ay), vb = std::hypot(bx, by), det = ax * by - ay * bx;
          if (det < 0.32 * ua * vb || std::min(ua, vb) < 3.0 || std::max(ua, vb) > 3.2 * std::min(ua, vb)) continue;
          double ox = p.x / scale - sd.u * ax - sd.v * bx;
          double oy = p.y / scale - sd.u * ay - sd.v * by;
          Homography inv = {by / det, -bx / det, (bx * oy - by * ox) / det,
                            -ay / det, ax / det, (ay * ox - ax * oy) / det, 0, 0, 1};
          auto rough = collect(inv, 0.30);
          if (rough.first.size() < 5) continue;
          bool has2 = false, hasNon2 = false;
          for (const auto& h : rough.first) { if (h.kind == 2) has2 = true; else hasNon2 = true; }
          if (!has2 || !hasNon2 || stickerSupport(inv) < 3) continue;
          std::vector<Hit> sortedHits = rough.first;
          std::sort(sortedHits.begin(), sortedHits.end(), [](const Hit& a, const Hit& b) {
            return (a.v * 4 + a.u) < (b.v * 4 + b.u);
          });
          std::string key;
          for (const auto& h : sortedHits) {
            key += std::to_string(h.v * 4 + h.u) + ":" + std::to_string(h.x) + "," + std::to_string(h.y) + ";";
          }
          if (!tried.insert(key).second) continue;
          for (bool affine : {true, false}) {
            Homography h{};
            if (!fitHomography(rough.first, affine, h)) continue;
            bool badW = false;
            for (int v = 0; v < 4 && !badW; ++v) {
              for (int u = 0; u < 4; ++u) {
                double w = h[6] * u + h[7] * v + h[8];
                if (w < 0.55 || w > 1.65) { badW = true; break; }
              }
            }
            if (badW) continue;
            Homography hi = invertH(h);
            auto refined = collect(hi, 0.24);
            int sup = stickerSupport(hi);
            bool rHas2 = false;
            for (const auto& x : refined.first) if (x.kind == 2) { rHas2 = true; break; }
            if (refined.first.size() < 5 || sup < 3 || !rHas2) continue;
            double sc = static_cast<double>(refined.first.size()) + 0.7 * sup - 1.6 * refined.second - (affine ? 0.0 : 0.15);
            if (sc > bestScore) { bestScore = sc; best = h; hasBest = true; }
          }
        }
      }
    }
  }
  if (!hasBest) return false;
  for (int i = 0; i < 9; i += 3) best[i + 2] += (best[i] + best[i + 1]) * 0.5;
  outH = best;
  return true;
}

// Cube geometry & fitting (cubeFit.ts + articulated-fit.ts + sides.ts)
constexpr std::array<Vec3, 6> FACE_NORMALS = {{
    {1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1},
}};

std::pair<Vec3, Vec3> faceAxes(const Vec3& n) {
  Vec3 a = (n[0] == 0) ? Vec3{n[2], n[0], n[1]} : Vec3{0, 0, -n[0]};
  Vec3 b = {n[1] * a[2] - n[2] * a[1], n[2] * a[0] - n[0] * a[2], n[0] * a[1] - n[1] * a[0]};
  return {a, b};
}

Pt project(const CubePose& pose, const Vec3& p, int w, int h) {
  Vec3 c = mulVec(pose.R, p);
  double z = -(c[2] + pose.t[2]);
  double cx = pose.hasPrincipal ? pose.px : w * 0.5;
  double cy = pose.hasPrincipal ? pose.py : h * 0.5;
  return {cx + (pose.f * (c[0] + pose.t[0])) / z, cy - (pose.f * (c[1] + pose.t[1])) / z};
}

double facing(const CubePose& pose, const Vec3& n) {
  Vec3 nc = mulVec(pose.R, n);
  Vec3 centre = mulVec(pose.R, {1.5 * n[0], 1.5 * n[1], 1.5 * n[2]});
  Vec3 ray = {-(centre[0] + pose.t[0]), -(centre[1] + pose.t[1]), -(centre[2] + pose.t[2])};
  double len = std::sqrt(ray[0] * ray[0] + ray[1] * ray[1] + ray[2] * ray[2]);
  return (nc[0] * ray[0] + nc[1] * ray[1] + nc[2] * ray[2]) / len;
}

std::array<Pt, 4> faceQuad(const CubePose& pose, const Vec3& n, int w, int h) {
  auto [a, b] = faceAxes(n);
  constexpr double uv[4][2] = {{-1.5, -1.5}, {1.5, -1.5}, {1.5, 1.5}, {-1.5, 1.5}};
  std::array<Pt, 4> out{};
  for (int i = 0; i < 4; ++i) {
    out[i] = project(pose, {
        1.5 * n[0] + uv[i][0] * a[0] + uv[i][1] * b[0],
        1.5 * n[1] + uv[i][0] * a[1] + uv[i][1] * b[1],
        1.5 * n[2] + uv[i][0] * a[2] + uv[i][1] * b[2],
    }, w, h);
  }
  return out;
}

CubePose stepPose(const CubePose& p, const double d[8]) {
  CubePose out = p;
  if (d[0] != 0 || d[1] != 0 || d[2] != 0) out.R = mulMat(rotVec({d[0], d[1], d[2]}), p.R);
  double z = -p.t[2];
  double tx = p.t[0] + (d[3] * z) / p.f;
  double ty = p.t[1] - (d[4] * z) / p.f;
  double kf = std::exp(d[6]);
  double k = std::exp(-d[5]) * kf;
  out.t = {tx * k, ty * k, p.t[2] * k};
  out.f = p.f * kf;
  if (p.hasTurn && d[7] != 0) out.turn.angle = p.turn.angle + d[7];
  return out;
}

template <typename ScoreFn>
std::pair<CubePose, double> descend(const CubePose& start, ScoreFn&& scoreFn, const double steps[8],
                                    double minFrac, int maxEvals) {
  CubePose pose = start;
  double best = scoreFn(start);
  int evals = 1;
  double frac = 1.0;
  while (frac >= minFrac && evals < maxEvals) {
    bool improved = false;
    for (int i = 0; i < 8; ++i) {
      if (steps[i] == 0) continue;
      for (double sgn : {1.0, -1.0}) {
        double d[8] = {0, 0, 0, 0, 0, 0, 0, 0};
        d[i] = sgn * steps[i] * frac;
        CubePose cand = stepPose(pose, d);
        double s = scoreFn(cand);
        ++evals;
        if (s > best) { best = s; pose = cand; improved = true; break; }
      }
    }
    if (!improved) frac *= 0.5;
  }
  return {pose, best};
}

double quadError(const CubePose& pose, const std::array<Pt, 4>& quad, int w, int h) {
  auto m = faceQuad(pose, {0, 1, 0}, w, h);
  double best = std::numeric_limits<double>::infinity();
  for (bool rev : {false, true}) {
    std::array<Pt, 4> q = quad;
    if (rev) std::reverse(q.begin(), q.end());
    for (int s = 0; s < 4; ++s) {
      double e = 0;
      for (int k = 0; k < 4; ++k) {
        const auto& a = m[k];
        const auto& b = q[(k + s) % 4];
        e += (a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]);
      }
      best = std::min(best, e);
    }
  }
  return best;
}

std::vector<CubePose> poseFromQuad(const std::array<Pt, 4>& quad, int w, int h, double f) {
  double cx = 0, cy = 0, sideSum = 0;
  for (int i = 0; i < 4; ++i) {
    cx += quad[i][0];
    cy += quad[i][1];
    sideSum += std::hypot(quad[(i + 1) % 4][0] - quad[i][0], quad[(i + 1) % 4][1] - quad[i][1]);
  }
  cx *= 0.25; cy *= 0.25;
  double side = sideSum * 0.25;
  double z = (f * 3.0) / std::max(4.0, side);
  Vec3 tc = {((cx - w * 0.5) * z) / f, (-(cy - h * 0.5) * z) / f, -z};
  struct Cand { CubePose pose; double err; };
  std::vector<Cand> out;
  double spin = std::atan2(quad[1][1] - quad[0][1], quad[1][0] - quad[0][0]);
  const double steps[8] = {0.3, 0.3, 0.3, side / 4.0, side / 4.0, 0.2, 0, 0};
  constexpr double PI = 3.14159265358979323846;
  for (double tiltAxis : {0.0, PI / 2.0, PI, 3.0 * PI / 2.0}) {
    for (double tilt : {0.5, 1.1}) {
      Mat3 R = axisRotation(0, PI / 2.0 - tilt);
      R = mulMat(axisRotation(2, -spin + tiltAxis), R);
      Vec3 fcn = mulVec(R, {0, 1.5, 0});
      CubePose start{};
      start.R = R;
      start.t = {tc[0] - fcn[0], tc[1] - fcn[1], tc[2] - fcn[2]};
      start.f = f;
      auto [pose, score] = descend(start, [&](const CubePose& p) { return -quadError(p, quad, w, h); },
                                   steps, 1.0 / 256.0, 4000);
      out.push_back({pose, -score});
    }
  }
  std::sort(out.begin(), out.end(), [](const Cand& a, const Cand& b) { return a.err < b.err; });
  std::vector<CubePose> distinct;
  for (const auto& o : out) {
    bool close = false;
    for (const auto& d : distinct) {
      if (rotDistance(d.R, o.pose.R) < 0.15) { close = true; break; }
    }
    if (close) continue;
    distinct.push_back(o.pose);
    if (distinct.size() == 3) break;
  }
  return distinct;
}

struct TileDef {
  int f;
  int cell;
  Vec3 n;
  Vec3 centre;
  std::array<Vec3, 4> q;
};

struct VertexDef {
  Vec3 v;
  int kind;
  int normals;
  int moving;
};

struct SlabDef {
  SlabTurn slab;
  std::vector<VertexDef> verts;
};

struct ArticulatedTables {
  std::vector<TileDef> tiles;
  std::vector<VertexDef> rigidVerts;
  std::vector<SlabDef> slabs;
  std::vector<Mat3> cubeRotations;

  ArticulatedTables() {
    for (int f = 0; f < 6; ++f) {
      const Vec3& n = FACE_NORMALS[f];
      auto axes = faceAxes(n);
      const Vec3& a = axes.first;
      const Vec3& b = axes.second;
      auto at = [&](double u, double v) -> Vec3 {
        return {n[0] * 1.5 + u * a[0] + v * b[0],
                n[1] * 1.5 + u * a[1] + v * b[1],
                n[2] * 1.5 + u * a[2] + v * b[2]};
      };
      for (int cell = 0; cell < 9; ++cell) {
        double u = (cell % 3) - 1;
        double v = (cell / 3) - 1;
        tiles.push_back({f, cell, n, at(u, v), {at(u - 0.5, v - 0.5), at(u + 0.5, v - 0.5),
                                                at(u + 0.5, v + 0.5), at(u - 0.5, v + 0.5)}});
      }
    }
    auto inSlab = [](const Vec3& p, const SlabTurn& t) {
      double l = std::min(1.0, std::max(-1.0, p[t.axis]));
      return l > t.lo && l < t.hi;
    };
    auto buildTopology = [&](const SlabTurn* turn) {
      std::map<std::string, VertexDef> vs;
      for (const auto& t : tiles) {
        int moving = (turn && inSlab(t.centre, *turn)) ? 1 : 0;
        for (const auto& v : t.q) {
          std::string key = std::to_string(v[0]) + "," + std::to_string(v[1]) + "," +
                            std::to_string(v[2]) + ":" + std::to_string(moving);
          auto it = vs.find(key);
          if (it != vs.end()) {
            it->second.normals |= (1 << t.f);
          } else {
            int k = 3 - ((std::abs(v[0]) == 1.5 ? 1 : 0) + (std::abs(v[1]) == 1.5 ? 1 : 0) +
                         (std::abs(v[2]) == 1.5 ? 1 : 0));
            vs.emplace(key, VertexDef{v, k, 1 << t.f, moving});
          }
        }
      }
      std::vector<VertexDef> out;
      out.reserve(vs.size());
      for (auto& kv : vs) out.push_back(kv.second);
      return out;
    };
    rigidVerts = buildTopology(nullptr);
    constexpr double intervals[5][2] = {{-1.5, -0.5}, {-0.5, 0.5}, {0.5, 1.5}, {-1.5, 0.5}, {-0.5, 1.5}};
    for (int axis = 0; axis < 3; ++axis) {
      for (auto [lo, hi] : intervals) {
        SlabTurn sl{axis, lo, hi, 0.0};
        slabs.push_back({sl, buildTopology(&sl)});
      }
    }
    for (int a = 0; a < 3; ++a) {
      for (int b = 0; b < 3; ++b) {
        if (a == b) continue;
        int c = 3 - a - b;
        int parity = ((b - a + 3) % 3 == 1) ? 1 : -1;
        for (int s : {-1, 1}) {
          for (int t : {-1, 1}) {
            Mat3 r{};
            r[a] = s;
            r[3 + b] = t;
            r[6 + c] = s * t * parity;
            cubeRotations.push_back(r);
          }
        }
      }
    }
  }
};

const ArticulatedTables& artTables() {
  static const ArticulatedTables* t = new ArticulatedTables();
  return *t;
}

const std::vector<VertexDef>& vertsForTurn(const CubePose& p) {
  const auto& T = artTables();
  if (!p.hasTurn) return T.rigidVerts;
  for (const auto& s : T.slabs) {
    if (s.slab.axis == p.turn.axis && s.slab.lo == p.turn.lo && s.slab.hi == p.turn.hi) return s.verts;
  }
  return T.rigidVerts;
}

bool inSlabCenter(const Vec3& p, const SlabTurn& t) {
  double l = std::min(1.0, std::max(-1.0, p[t.axis]));
  return l > t.lo && l < t.hi;
}

CubePose rotatedPose(const CubePose& p) {
  if (!p.hasTurn) return p;
  CubePose r = p;
  r.R = mulMat(p.R, axisRotation(p.turn.axis, p.turn.angle));
  return r;
}

CubePose steadyPose(CubePose p) {
  p.hasTurn = false;
  return p;
}

CubePose rebasePose(const CubePose& p, const CropTransform& from, const CropTransform& to, int w, int h) {
  double k = to.scale / from.scale;
  double originX = (from.x - to.x) * to.scale + to.padX - from.padX * k;
  double originY = (from.y - to.y) * to.scale + to.padY - from.padY * k;
  double f = p.f * k;
  double px = p.hasPrincipal ? p.px : w * 0.5;
  double py = p.hasPrincipal ? p.py : h * 0.5;
  CubePose out = steadyPose(p);
  out.f = f;
  out.px = k * px + originX;
  out.py = k * py + originY;
  out.hasPrincipal = true;
  return out;
}

Mat3 nearestOrientation(const Mat3& r) {
  const auto& rots = artTables().cubeRotations;
  int best = 0;
  double bestScore = -std::numeric_limits<double>::infinity();
  for (int i = 0; i < static_cast<int>(rots.size()); ++i) {
    double s = 0;
    for (int k = 0; k < 9; ++k) s += r[k] * rots[i][k];
    if (s > bestScore) { bestScore = s; best = i; }
  }
  return rots[best];
}

Vec3 rotationVector(const Mat3& r) {
  double theta = std::acos(std::max(-1.0, std::min(1.0, (r[0] + r[4] + r[8] - 1.0) * 0.5)));
  if (theta < 1e-6) return {(r[7] - r[5]) * 0.5, (r[2] - r[6]) * 0.5, (r[3] - r[1]) * 0.5};
  double k = theta / (2.0 * std::sin(theta));
  return {(r[7] - r[5]) * k, (r[2] - r[6]) * k, (r[3] - r[1]) * k};
}

int sideOfNormal(const Vec3& n) {
  // 0=up(0,1,0), 1=right(1,0,0), 2=front(0,0,1), 3=down(0,-1,0), 4=left(-1,0,0), 5=back(0,0,-1)
  static constexpr Vec3 DIRS[6] = {{0, 1, 0}, {1, 0, 0}, {0, 0, 1}, {0, -1, 0}, {-1, 0, 0}, {0, 0, -1}};
  int best = 0;
  double bestDot = -std::numeric_limits<double>::infinity();
  for (int i = 0; i < 6; ++i) {
    double d = DIRS[i][0] * n[0] + DIRS[i][1] * n[1] + DIRS[i][2] * n[2];
    if (d > bestDot) { bestDot = d; best = i; }
  }
  return best;
}

int cellOfSide(int side, const Vec3& q) {
  int x = static_cast<int>(std::llround(q[0]));
  int y = static_cast<int>(std::llround(q[1]));
  int z = static_cast<int>(std::llround(q[2]));
  int r = 0, c = 0;
  switch (side) {
    case 0: r = z + 1; c = x + 1; break;      // up
    case 3: r = 1 - z; c = x + 1; break;      // down
    case 2: r = 1 - y; c = x + 1; break;      // front
    case 5: r = 1 - y; c = 1 - x; break;      // back
    case 1: r = 1 - y; c = 1 - z; break;      // right
    default: r = 1 - y; c = z + 1; break;     // left
  }
  r = std::max(0, std::min(2, r));
  c = std::max(0, std::min(2, c));
  return r * 3 + c;
}

struct ProjectedSticker {
  int face;
  int cell;
  Vec3 bodyCentre;
  Vec3 bodyNormal;
  std::array<Pt, 4> quad;
  Pt centre;
  bool visible;
  bool moving;
  double depth;
};

double triangleDepth(const Pt& at, const std::array<Pt, 4>& q, const double depths[4], int a, int b, int c) {
  double x = q[a][0], y = q[a][1], u = q[b][0], v = q[b][1], s = q[c][0], t = q[c][1];
  double det = (u - x) * (t - y) - (v - y) * (s - x);
  if (std::abs(det) < 1e-8) return std::numeric_limits<double>::infinity();
  double r = ((at[0] - x) * (t - y) - (at[1] - y) * (s - x)) / det;
  double z = ((u - x) * (at[1] - y) - (v - y) * (at[0] - x)) / det;
  if (r < -0.001 || z < -0.001 || r + z > 1.001) return std::numeric_limits<double>::infinity();
  return 1.0 / ((1.0 - r - z) / depths[a] + r / depths[b] + z / depths[c]);
}

std::vector<ProjectedSticker> projectWireframe(const CubePose& pose, int w, int h) {
  const auto& T = artTables();
  CubePose spin = rotatedPose(pose);
  struct Exp {
    ProjectedSticker ps;
    double depths[4];
  };
  std::vector<Exp> expanded;
  expanded.reserve(54);
  for (const auto& t : T.tiles) {
    bool moving = pose.hasTurn && inSlabCenter(t.centre, pose.turn);
    const CubePose& p = moving ? spin : pose;
    auto depthAt = [&](const Vec3& q) {
      return -(p.R[6] * q[0] + p.R[7] * q[1] + p.R[8] * q[2] + p.t[2]);
    };
    Exp ex{};
    ex.ps.face = t.f;
    ex.ps.cell = t.cell;
    ex.ps.bodyCentre = t.centre;
    ex.ps.bodyNormal = t.n;
    ex.ps.moving = moving;
    ex.ps.depth = depthAt(t.centre);
    ex.ps.centre = project(p, t.centre, w, h);
    ex.ps.visible = facing(p, t.n) > 0.12;
    for (int k = 0; k < 4; ++k) {
      ex.ps.quad[k] = project(p, t.q[k], w, h);
      ex.depths[k] = depthAt(t.q[k]);
    }
    expanded.push_back(ex);
  }
  std::vector<ProjectedSticker> out;
  out.reserve(54);
  for (size_t i = 0; i < expanded.size(); ++i) {
    ProjectedSticker ps = expanded[i].ps;
    if (ps.visible && ps.depth > 0) {
      bool occluded = false;
      for (size_t j = 0; j < expanded.size(); ++j) {
        if (i == j || !expanded[j].ps.visible) continue;
        double d0 = triangleDepth(ps.centre, expanded[j].ps.quad, expanded[j].depths, 0, 1, 2);
        double d1 = triangleDepth(ps.centre, expanded[j].ps.quad, expanded[j].depths, 0, 2, 3);
        if (std::min(d0, d1) < ps.depth - 0.035) { occluded = true; break; }
      }
      ps.visible = !occluded;
    } else {
      ps.visible = false;
    }
    out.push_back(ps);
  }
  return out;
}

std::vector<StickerReading> assignStickerPoints(const std::vector<std::array<Pt, 4>>& quads,
                                                const std::vector<StickerPoint>& points) {
  struct Match { int8_t color; double score; float confidence; bool hasProbs; std::array<float, 6> probs; };
  std::vector<std::vector<Match>> matches(quads.size());
  for (const auto& p : points) {
    if (!validFeature(p.x, p.y, p.confidence) || p.color < 0) continue;
    struct CellCand { int cell; double interior; };
    std::vector<CellCand> cands;
    for (int cell = 0; cell < static_cast<int>(quads.size()); ++cell) {
      const auto& q = quads[cell];
      double cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) * 0.25;
      double cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) * 0.25;
      double minD = std::numeric_limits<double>::infinity();
      for (int i = 0; i < 4; ++i) {
        double x = q[i][0], y = q[i][1], u = q[(i + 1) % 4][0], v = q[(i + 1) % 4][1];
        double edge = std::hypot(u - x, v - y);
        if (!(edge > 0)) { minD = -std::numeric_limits<double>::infinity(); break; }
        auto cross = [&](double a, double b) { return ((u - x) * (b - y) - (v - y) * (a - x)) / edge; };
        double half = cross(cx, cy);
        double d = std::abs(half) >= 1.0 ? cross(p.x, p.y) / half : -std::numeric_limits<double>::infinity();
        minD = std::min(minD, d);
      }
      if (minD >= 0.0) cands.push_back({cell, minD});
    }
    if (cands.empty()) continue;
    std::sort(cands.begin(), cands.end(), [](const CellCand& a, const CellCand& b) {
      return a.interior > b.interior;
    });
    if (cands.size() >= 2 && cands[0].interior - cands[1].interior < 0.20) continue;
    double score = p.confidence * (0.65 + 0.35 * cands[0].interior);
    matches[cands[0].cell].push_back({p.color, score, static_cast<float>(p.confidence), p.hasProbs, p.probs});
  }
  std::vector<StickerReading> out(quads.size());
  for (size_t i = 0; i < matches.size(); ++i) {
    auto& list = matches[i];
    if (list.empty()) continue;
    std::sort(list.begin(), list.end(), [](const Match& a, const Match& b) { return a.score > b.score; });
    const auto& best = list[0];
    const Match* rival = nullptr;
    for (size_t j = 1; j < list.size(); ++j) {
      if (list[j].color != best.color) { rival = &list[j]; break; }
    }
    if (!rival || best.score - rival->score >= 0.08) {
      out[i] = {best.color, best.confidence, best.hasProbs, best.probs};
    }
  }
  return out;
}

bool fitArticulated(const std::vector<GridLandmark>& landmarks, const std::vector<StickerPoint>& stickers,
                    int frame, const CropTransform& transform, const PosePrior& prior,
                    int w, int h, CubePose& outPose) {
  std::vector<GridLandmark> ls;
  for (const auto& l : landmarks) if (validFeature(l.x, l.y, l.confidence)) ls.push_back(l);
  std::stable_sort(ls.begin(), ls.end(), [](const auto& a, const auto& b) {
    return a.confidence > b.confidence;
  });
  if (ls.size() > 42) ls.resize(42);

  std::vector<StickerPoint> ss;
  for (const auto& s : stickers) if (validFeature(s.x, s.y, s.confidence)) ss.push_back(s);
  if (ss.size() > 32) ss.resize(32);
  if (ls.size() < 5 || ss.size() < 3) return false;

  bool hasNear = prior.valid && frame > prior.frame && frame - prior.frame <= 2;
  CubePose near{};
  if (hasNear) near = rebasePose(prior.pose, prior.transform, transform, w, h);

  const auto& T = artTables();
  auto evaluate = [&](const CubePose& p, int* outMatched, int* outReads) -> double {
    if (p.t[2] > -2.8 || p.t[2] < -150.0 || p.f < 80.0 || p.f > 3500.0 ||
        (p.hasTurn && std::abs(p.turn.angle) > 0.82)) {
      return -1.0;
    }
    CubePose rs[2] = {p, rotatedPose(p)};
    int visible[2] = {0, 0};
    for (int m = 0; m < 2; ++m) {
      for (int i = 0; i < 6; ++i) {
        if (facing(rs[m], FACE_NORMALS[i]) > 0.13) visible[m] |= (1 << i);
      }
    }
    std::array<std::vector<Pt>, 4> groups;
    for (const auto& v : vertsForTurn(p)) {
      if (visible[v.moving] & v.normals) groups[v.kind].push_back(project(rs[v.moving], v.v, w, h));
    }
    for (const auto& tile : T.tiles) {
      int m = (p.hasTurn && inSlabCenter(tile.centre, p.turn)) ? 1 : 0;
      if (visible[m] & (1 << tile.f)) groups[3].push_back(project(rs[m], tile.centre, w, h));
    }
    double pitch = p.f / -p.t[2];
    auto tally = [&](const auto& ps, auto kindFn, bool isSticker) -> std::pair<double, int> {
      double d2Limit = (pitch * (isSticker ? 0.55 : 0.45));
      d2Limit *= d2Limit;
      std::array<std::vector<double>, 4> used;
      for (int k = 0; k < 4; ++k) used[k].assign(groups[k].size(), -1.0);
      for (const auto& d : ps) {
        int k = kindFn(d);
        const auto& cands = groups[k];
        int best = -1;
        double d2 = d2Limit;
        for (int i = 0; i < static_cast<int>(cands.size()); ++i) {
          double dx = cands[i][0] - d.x, dy = cands[i][1] - d.y;
          double e = dx * dx + dy * dy;
          if (e < d2) { d2 = e; best = i; }
        }
        if (best >= 0) {
          double v = (1.0 - d2 / d2Limit) * d.confidence;
          if (v > used[k][best]) used[k][best] = v;
        }
      }
      double sum = 0;
      int cnt = 0;
      for (int k = 0; k < 4; ++k) {
        for (double v : used[k]) {
          if (v >= 0.0) { sum += v; if (v > 0.48) ++cnt; }
        }
      }
      return {sum / static_cast<double>(ps.size()), cnt};
    };
    auto l = tally(ls, [](const GridLandmark& x) { return x.kind; }, false);
    auto s = tally(ss, [](const StickerPoint&) { return 3; }, true);
    if (outMatched) *outMatched = l.second;
    if (outReads) *outReads = s.second;
    double base = 0.76 * l.first + 0.24 * s.first;
    double cont = hasNear ? 0.012 * std::min(1.0, rotDistance(near.R, p.R)) : 0.0;
    return base - cont;
  };

  auto evalOnly = [&](const CubePose& p) { return evaluate(p, nullptr, nullptr); };
  auto finalize = [&](const CubePose& p, double sc) -> bool {
    int matched = 0, reads = 0;
    evaluate(p, &matched, &reads);
    if (sc < 0.28 || matched < 5 || reads < 3) return false;
    outPose = p;
    return true;
  };

  if (hasNear) {
    int nearMatched = 0, nearReads = 0;
    double nearScore = evaluate(near, &nearMatched, &nearReads);
    double pitch = near.f / -near.t[2];
    if (nearScore >= 0.86 && nearMatched >= 8 && nearReads >= 8) {
      const double steps[8] = {0.08, 0.08, 0.08, pitch * 0.12, pitch * 0.12, 0.05, 0, 0};
      auto [rp, rs] = descend(near, evalOnly, steps, 0.5, 18);
      if (finalize(rp, rs)) return true;
    }
    std::vector<CubePose> starts = {near};
    bool weak = nearScore < 0.38;
    if (weak) {
      Homography H{};
      if (fitLandmarkFace(ls, ss, 1.0, H)) {
        constexpr double uv[4][2] = {{-0.5, -0.5}, {2.5, -0.5}, {2.5, 2.5}, {-0.5, 2.5}};
        std::array<Pt, 4> quad{};
        for (int i = 0; i < 4; ++i) {
          auto [qx, qy] = applyH(H, uv[i][0], uv[i][1]);
          quad[i] = {qx, qy};
        }
        auto extra = poseFromQuad(quad, w, h, near.f);
        starts.insert(starts.end(), extra.begin(), extra.end());
      }
    }
    const double startSteps[8] = {0.12, 0.12, 0.12, pitch * 0.2, pitch * 0.2, 0.09, 0, 0};
    struct Scored { CubePose pose; double score; };
    std::vector<Scored> refinedStarts;
    for (const auto& st : starts) {
      auto [rp, rs] = descend(st, evalOnly, startSteps, 0.5, weak ? 55 : 70);
      refinedStarts.push_back({rp, rs});
    }
    std::sort(refinedStarts.begin(), refinedStarts.end(), [](const Scored& a, const Scored& b) {
      return a.score > b.score;
    });
    const auto& best = refinedStarts[0];
    constexpr double angles[6] = {-0.70, -0.47, -0.25, 0.25, 0.47, 0.70};
    std::array<Scored, 30> coarseBest{};
    std::array<bool, 30> coarseInit{};
    for (size_t si = 0; si < std::min<size_t>(2, refinedStarts.size()); ++si) {
      for (int sli = 0; sli < static_cast<int>(T.slabs.size()); ++sli) {
        for (double ang : angles) {
          CubePose p = refinedStarts[si].pose;
          p.hasTurn = true;
          p.turn = T.slabs[sli].slab;
          p.turn.angle = ang;
          double sc = evalOnly(p);
          int key = sli * 2 + (ang > 0 ? 1 : 0);
          if (!coarseInit[key] || sc > coarseBest[key].score) {
            coarseBest[key] = {p, sc};
            coarseInit[key] = true;
          }
        }
      }
    }
    std::vector<Scored> shortlist;
    for (int k = 0; k < 30; ++k) if (coarseInit[k]) shortlist.push_back(coarseBest[k]);
    std::sort(shortlist.begin(), shortlist.end(), [](const Scored& a, const Scored& b) {
      return a.score > b.score;
    });
    const double turnSteps[8] = {0.074, 0.074, 0.074, pitch * 0.12, pitch * 0.12, 0.06, 0.10, 0.13};
    std::vector<Scored> refinedTurns;
    for (size_t i = 0; i < std::min<size_t>(2, shortlist.size()); ++i) {
      auto [rp, rs] = descend(shortlist[i].pose, evalOnly, turnSteps, 0.5, 60);
      refinedTurns.push_back({rp, rs});
    }
    std::sort(refinedTurns.begin(), refinedTurns.end(), [](const Scored& a, const Scored& b) {
      return a.score > b.score;
    });
    if (!refinedTurns.empty()) {
      double gain = refinedTurns[0].score - best.score;
      if (gain > 0.041 && std::abs(refinedTurns[0].pose.turn.angle) > 0.15) {
        if (finalize(refinedTurns[0].pose, refinedTurns[0].score)) return true;
      }
    }
    if (finalize(best.pose, best.score)) return true;
  }

  // Full search
  std::vector<CubePose> starts;
  if (hasNear) starts.push_back(near);
  Homography H{};
  if (fitLandmarkFace(ls, ss, 1.0, H)) {
    constexpr double uv[4][2] = {{-0.5, -0.5}, {2.5, -0.5}, {2.5, 2.5}, {-0.5, 2.5}};
    std::array<Pt, 4> quad{};
    for (int i = 0; i < 4; ++i) {
      auto [qx, qy] = applyH(H, uv[i][0], uv[i][1]);
      quad[i] = {qx, qy};
    }
    auto extra = poseFromQuad(quad, w, h, hasNear ? near.f : w * 1.6);
    starts.insert(starts.end(), extra.begin(), extra.end());
  }
  if (starts.empty()) return false;
  double pitch = starts[0].f / -starts[0].t[2];
  const double fullSteps[8] = {0.12, 0.12, 0.12, pitch * 0.20, pitch * 0.20, 0.09, 0.13, 0};
  struct Scored { CubePose pose; double score; int key; };
  std::vector<Scored> refined;
  for (const auto& st : starts) {
    auto [rp, rs] = descend(st, evalOnly, fullSteps, 1.0 / 8.0, 230);
    refined.push_back({rp, rs, 0});
  }
  std::sort(refined.begin(), refined.end(), [](const Scored& a, const Scored& b) { return a.score > b.score; });
  const auto& best = refined[0];

  std::vector<CubePose> startsTurn;
  for (size_t i = 0; i < std::min<size_t>(2, refined.size()); ++i) startsTurn.push_back(refined[i].pose);
  if (hasNear) startsTurn.push_back(near);

  constexpr double angles[6] = {-0.70, -0.47, -0.25, 0.25, 0.47, 0.70};
  std::vector<Scored> tested;
  tested.reserve(startsTurn.size() * T.slabs.size() * 6);
  for (const auto& st : startsTurn) {
    for (int sli = 0; sli < static_cast<int>(T.slabs.size()); ++sli) {
      for (double ang : angles) {
        CubePose p = st;
        p.hasTurn = true;
        p.turn = T.slabs[sli].slab;
        p.turn.angle = ang;
        tested.push_back({p, evalOnly(p), sli * 2 + (ang > 0 ? 1 : 0)});
      }
    }
  }
  std::sort(tested.begin(), tested.end(), [](const Scored& a, const Scored& b) { return a.score > b.score; });
  uint32_t seenMask = 0;
  std::vector<Scored> top5;
  for (const auto& x : tested) {
    if (seenMask & (1u << x.key)) continue;
    seenMask |= (1u << x.key);
    top5.push_back(x);
    if (top5.size() == 5) break;
  }
  const double turnSteps[8] = {0.074, 0.074, 0.074, pitch * 0.12, pitch * 0.12, 0.06, 0.10, 0.13};
  Scored turnBest{{}, -std::numeric_limits<double>::infinity(), 0};
  for (const auto& x : top5) {
    auto [rp, rs] = descend(x.pose, evalOnly, turnSteps, 1.0 / 10.0, 280);
    if (rs > turnBest.score) turnBest = {rp, rs, 0};
  }
  double gain = (std::isfinite(turnBest.score) ? turnBest.score : best.score) - best.score;
  if (std::isfinite(turnBest.score) && gain > 0.041 && std::abs(turnBest.pose.turn.angle) > 0.15) {
    return finalize(turnBest.pose, turnBest.score);
  }
  return finalize(best.pose, best.score);
}

}  // namespace

void readPoseOutput(const float* raw, int n, int width, int height,
                    std::vector<StickerPoint>& outPoints,
                    std::vector<GridLandmark>& outLandmarks) {
  outPoints.clear();
  outLandmarks.clear();
  if (!raw || n <= 0) return;

  std::vector<Candidate> pointHits;
  std::vector<Candidate> landmarkHits;
  pointHits.reserve(150);
  landmarkHits.reserve(100);

  for (int i = 0; i < n; ++i) {
    float x = raw[i];
    float y = raw[n + i];
    float w = raw[2 * n + i];
    float h = raw[3 * n + i];
    if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(w) || !std::isfinite(h) || w <= 0 || h <= 0) {
      continue;
    }
    bool finite = true;
    for (int c = 4; c < 16; ++c) {
      if (!std::isfinite(raw[c * n + i])) { finite = false; break; }
    }
    if (!finite) continue;
    int label = 0;
    float score = raw[4 * n + i];
    for (int k = 1; k < 9; ++k) {
      float cand = raw[(4 + k) * n + i];
      if (cand > score) { score = cand; label = k; }
    }
    float presence = raw[15 * n + i];
    if (score < 0.5f || presence < 0.55f) continue;
    float px = raw[13 * n + i];
    float py = raw[14 * n + i];
    if (px < 0 || py < 0 || px >= width || py >= height) continue;

    Candidate c{};
    c.x = x - w * 0.5;
    c.y = y - h * 0.5;
    c.w = w;
    c.h = h;
    c.score = score;
    c.label = label;
    c.ordinal = i;
    c.px = px;
    c.py = py;

    if (label >= 3) {
      float sum = 0.0f;
      std::array<float, 6> p{};
      for (int k = 0; k < 6; ++k) {
        float v = std::max(0.0f, raw[(7 + k) * n + i]);
        p[MODEL_TO_WCA[k]] = v;
        sum += v;
      }
      if (sum > 1e-6f) {
        for (int k = 0; k < 6; ++k) p[k] /= sum;
        c.hasProbs = true;
        c.probs = p;
      }
      pointHits.push_back(c);
    } else {
      landmarkHits.push_back(c);
    }
  }

  for (const auto& c : nms(pointHits, 0.42, 150)) {
    outPoints.push_back({c.px, c.py, static_cast<int8_t>(MODEL_TO_WCA[c.label - 3]),
                         c.score, c.hasProbs, c.probs});
  }
  for (const auto& c : nms(landmarkHits, 0.42, 100)) {
    outLandmarks.push_back({c.px, c.py, c.label, c.score});
  }
}

bool ModelObservationTracker::process(int frame, double tMs, bool hasBox,
                                      const std::vector<StickerPoint>& points,
                                      const std::vector<GridLandmark>& landmarks,
                                      const CropTransform& transform,
                                      FrameObservation& outObs) {
  outObs = FrameObservation{};
  outObs.frame = frame;
  outObs.tMs = tMs;
  if (!hasBox) {
    reset();
    return false;
  }

  CubePose pose{};
  if (!fitArticulated(landmarks, points, frame, transform, prior_, MODEL_CROP_SIDE, MODEL_CROP_SIDE, pose)) {
    return false;
  }

  prior_ = {pose, frame, transform, true};
  auto grid = projectWireframe(pose, MODEL_CROP_SIDE, MODEL_CROP_SIDE);
  Mat3 orient = nearestOrientation(pose.R);
  // residual = pose.R * orient^T
  Mat3 orientT = {orient[0], orient[3], orient[6], orient[1], orient[4], orient[7], orient[2], orient[5], orient[8]};
  outObs.poseRvec = rotationVector(mulMat(pose.R, orientT));
  outObs.hasRvec = true;

  std::vector<ProjectedSticker> live;
  live.reserve(grid.size());
  for (const auto& s : grid) {
    if (s.visible && s.centre[0] >= 0 && s.centre[0] < MODEL_CROP_SIDE &&
        s.centre[1] >= 0 && s.centre[1] < MODEL_CROP_SIDE) {
      live.push_back(s);
    }
  }
  std::vector<std::array<Pt, 4>> liveQuads;
  liveQuads.reserve(live.size());
  std::array<double, 6> areas{};
  double bMinX = std::numeric_limits<double>::infinity();
  double bMinY = std::numeric_limits<double>::infinity();
  double bMaxX = -std::numeric_limits<double>::infinity();
  double bMaxY = -std::numeric_limits<double>::infinity();
  for (const auto& s : live) {
    liveQuads.push_back(s.quad);
    for (int k = 0; k < 4; ++k) {
      bMinX = std::min(bMinX, s.quad[k][0]);
      bMinY = std::min(bMinY, s.quad[k][1]);
      bMaxX = std::max(bMaxX, s.quad[k][0]);
      bMaxY = std::max(bMaxY, s.quad[k][1]);
    }
    int side = sideOfNormal(mulVec(orient, s.bodyNormal));
    double area = 0;
    for (int i = 0; i < 4; ++i) {
      int j = (i + 1) % 4;
      area += s.quad[i][0] * s.quad[j][1] - s.quad[j][0] * s.quad[i][1];
    }
    areas[side] += std::abs(area) * 0.5;
  }
  if (!live.empty() && std::isfinite(bMinX) && std::isfinite(bMaxX)) {
    outObs.hasBox = true;
    outObs.boxMinX = bMinX;
    outObs.boxMinY = bMinY;
    outObs.boxMaxX = bMaxX;
    outObs.boxMaxY = bMaxY;
  }
  double maxArea = *std::max_element(areas.begin(), areas.end());
  auto reads = assignStickerPoints(liveQuads, points);

  for (size_t i = 0; i < live.size(); ++i) {
    const auto& s = live[i];
    if (s.moving) continue;
    int side = sideOfNormal(mulVec(orient, s.bodyNormal));
    if (!outObs.sides[side].present) {
      outObs.sides[side].present = true;
      outObs.sides[side].view = maxArea > 0 ? areas[side] / maxArea : 0.0;
    }
    Vec3 clamped = {
        std::min(1.0, std::max(-1.0, s.bodyCentre[0])),
        std::min(1.0, std::max(-1.0, s.bodyCentre[1])),
        std::min(1.0, std::max(-1.0, s.bodyCentre[2])),
    };
    int cell = cellOfSide(side, mulVec(orient, clamped));
    outObs.sides[side].stickers[cell] = reads[i];
  }
  outObs.cubeFound = !live.empty();
  outObs.midTurn = pose.hasTurn;

  if (pose.hasTurn) {
    double angleDeg = pose.turn.angle * 180.0 / 3.14159265358979323846;
    double conf = std::max(0.0, std::min(1.0, (std::abs(angleDeg) - 6.0) / 14.0));
    if (conf > 0.0) {
      Vec3 bodyAxis = {0, 0, 0};
      bodyAxis[pose.turn.axis] = 1.0;
      Vec3 camAxis = mulVec(orient, bodyAxis);
      int idx = 0;
      for (int i = 1; i < 3; ++i) {
        if (std::abs(camAxis[i]) > std::abs(camAxis[idx])) idx = i;
      }
      double sign = camAxis[idx] >= 0 ? 1.0 : -1.0;
      uint8_t mask = 0;
      for (int layer : {-1, 0, 1}) {
        if (layer > pose.turn.lo && layer < pose.turn.hi) {
          double v = layer * sign;
          if (v < -0.5) mask |= 1;
          else if (v > 0.5) mask |= 4;
          else mask |= 2;
        }
      }
      if (mask != 0) {
        outObs.hasMotion = true;
        outObs.motion = {static_cast<uint8_t>(idx), mask,
                         static_cast<int8_t>(angleDeg * sign > 0 ? 1 : -1),
                         angleDeg * sign, conf};
      }
    }
  }
  return outObs.cubeFound;
}

}  // namespace cube
