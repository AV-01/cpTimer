#pragma once

#include <array>
#include <cstdint>
#include <optional>
#include <vector>

namespace cube {

struct StickerPoint {
  double x = 0;
  double y = 0;
  int8_t color = -1;  // 0..5 in FACES/WCA order ('W','R','G','Y','O','B')
  double confidence = 0;
  bool hasProbs = false;
  std::array<float, 6> probs{};  // probabilities in FACES/WCA order
};

struct GridLandmark {
  double x = 0;
  double y = 0;
  int kind = 0;  // 0, 1, 2
  double confidence = 0;
};

struct StickerReading {
  int8_t color = -1;  // -1 = null, 0..5 = W,R,G,Y,O,B
  float confidence = 0;
  bool hasProbs = false;
  std::array<float, 6> probs{};
};

// Side order matches contracts: 0=up, 1=right, 2=front, 3=down, 4=left, 5=back
struct SideReading {
  bool present = false;
  double view = 0;
  std::array<StickerReading, 9> stickers{};
};

struct MotionCue {
  uint8_t axis = 0;        // 0=x, 1=y, 2=z
  uint8_t layerMask = 0;   // bit 0=neg, bit 1=mid, bit 2=pos
  int8_t direction = 1;    // +1 or -1
  double angleDeg = 0;
  double confidence = 0;
};

struct FrameObservation {
  int frame = 0;
  double tMs = 0;
  bool cubeFound = false;
  bool midTurn = false;
  std::array<SideReading, 6> sides{};
  bool hasMotion = false;
  MotionCue motion{};
  bool hasRvec = false;
  std::array<double, 3> poseRvec{};
  bool hasPoseTrack = false;
  int poseTrackIdx = 0;
  std::array<double, 24> poseTrackCost{};
  bool hasBox = false;
  double boxMinX = 0;
  double boxMinY = 0;
  double boxMaxX = 0;
  double boxMaxY = 0;
};

struct SlabTurn {
  int axis = 0;
  double lo = 0;
  double hi = 0;
  double angle = 0;
};

struct CubePose {
  std::array<double, 9> R{};
  std::array<double, 3> t{};
  double f = 0;
  double px = 0;
  double py = 0;
  bool hasPrincipal = false;
  bool hasTurn = false;
  SlabTurn turn{};
};

struct CropTransform {
  double x = 0;
  double y = 0;
  double scale = 1;
  double padX = 0;
  double padY = 0;
};

struct PosePrior {
  CubePose pose{};
  int frame = 0;
  CropTransform transform{};
  bool valid = false;
};

void readPoseOutput(const float* raw, int anchors, int width, int height,
                    std::vector<StickerPoint>& outPoints,
                    std::vector<GridLandmark>& outLandmarks);

class ModelObservationTracker {
 public:
  void reset() { prior_.valid = false; }

  // Processes model output features (already scaled to MODEL_CROP_SIDE = 288)
  // and emits a FrameObservation. Returns true if a cube was fitted.
  bool process(int frame, double tMs, bool hasBox,
               const std::vector<StickerPoint>& points,
               const std::vector<GridLandmark>& landmarks,
               const CropTransform& transform,
               FrameObservation& outObs);

 private:
  PosePrior prior_{};
};

}  // namespace cube
