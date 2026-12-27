#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct CubeCoreHandle CubeCoreHandle;

typedef struct CubeFlowFeatureC {
  double x;
  double y;
  double confidence;
  int32_t color;  // -1 if landmark, else 0..5 ('W','R','G','Y','O','B')
  int32_t kind;   // -1 if sticker point, else 0..2
} CubeFlowFeatureC;

typedef struct CubeTrackedBoxC {
  bool valid;
  double minX;
  double minY;
  double maxX;
  double maxY;
  int32_t featureCount;
} CubeTrackedBoxC;

CubeCoreHandle* cube_core_create(void);
void cube_core_destroy(CubeCoreHandle* handle);

void cube_core_reset(CubeCoreHandle* handle);
void cube_core_cancel(CubeCoreHandle* handle);
void cube_core_clear_cancel(CubeCoreHandle* handle);

char* cube_core_scramble(CubeCoreHandle* handle);
char* cube_core_preview(const char* scramble);

bool cube_core_observe_neural(CubeCoreHandle* handle,
                              const float* rawOutput,
                              int32_t anchors,
                              int32_t frame,
                              double tMs);

bool cube_core_observe_neural_cropped(CubeCoreHandle* handle,
                                      const float* rawOutput,
                                      int32_t anchors,
                                      int32_t frame,
                                      double tMs,
                                      double cropX,
                                      double cropY,
                                      double cropScale,
                                      double padX,
                                      double padY,
                                      CubeTrackedBoxC* outBox);

bool cube_core_observe_flow(CubeCoreHandle* handle,
                            const CubeFlowFeatureC* features,
                            int32_t featureCount,
                            int32_t frame,
                            double tMs);

void cube_core_begin_repair(CubeCoreHandle* handle);
void cube_core_end_repair(CubeCoreHandle* handle);

int32_t cube_core_count(const CubeCoreHandle* handle);
double cube_core_last_t_ms(const CubeCoreHandle* handle);
char* cube_core_missing_ranges_json(const CubeCoreHandle* handle, double stopMs);
char* cube_core_snapshot_json(const CubeCoreHandle* handle);
char* cube_core_diagnostics_json(const CubeCoreHandle* handle,
                                 double stopMs,
                                 const char* profile,
                                 int32_t poseCalls,
                                 int32_t flowCalls,
                                 double fitMeanMs,
                                 double fitMaxMs);

// Returns JSON for CoreReportData, or "null" if unsolved/rejected.
// outAttemptReason receives one of: "verified", "finish-not-observed",
// "unsolved-state-not-observed", "replay-not-solved", "last-turn-not-observed",
// "decoder-error", "cancelled".
char* cube_core_solve_json(CubeCoreHandle* handle,
                           const char* scramble,
                           double stopMs,
                           const char* topFace,
                           const char* frontFace,
                           bool standardMode,
                           int32_t beam);

const char* cube_core_last_reason(const CubeCoreHandle* handle);
double cube_core_last_search_ms(const CubeCoreHandle* handle);

// Move numbers are one-based. Zero means no flagged move.
bool cube_core_review_uses_suspect_move(size_t firstSuspectMove, size_t evidenceEnd);

void cube_core_free_string(char* ptr);

#ifdef __cplusplus
}
#endif
