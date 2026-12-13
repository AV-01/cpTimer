export interface CubeBox { x: number; y: number; w: number; h: number }
export interface LiveCubeBox extends CubeBox { seenAt: number }

const BASE = { zoom: 1, x: 0, y: 0 };
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Use freshness to accept new detections, never to expire the current framing. */
export function nextFollowBox(current: LiveCubeBox | undefined, candidate: LiveCubeBox | undefined, now: number): LiveCubeBox | undefined {
  if (!candidate || !Number.isFinite(candidate.seenAt) || now - candidate.seenAt >= 700 ||
    (current && candidate.seenAt <= current.seenAt) || !validBox(candidate)) return current;
  return candidate;
}

function validBox(box: CubeBox): boolean {
  return [box.x, box.y, box.w, box.h].every(Number.isFinite) && box.w > 0 && box.h > 0;
}

/** Work in displayed pixels, after object-fit: contain and the preview's horizontal mirror. */
export function frameCube(box: CubeBox | undefined, videoW: number, videoH: number, panelW: number, panelH: number) {
  if (!box || !validBox(box) || ![videoW, videoH, panelW, panelH].every((v) => Number.isFinite(v) && v > 0)) return BASE;
  const scale = Math.min(panelW / videoW, panelH / videoH);
  const w = videoW * scale, h = videoH * scale;
  // Leave most of the view for fingers and movement; digital zoom cannot recover lost detail.
  const zoom = clamp(.37 / Math.max(box.w * w / panelW, box.h * h / panelH), 1, 2.8);
  const edgeX = Math.max(0, (w * zoom - panelW) / 2), edgeY = Math.max(0, (h * zoom - panelH) / 2);
  return {
    zoom,
    x: clamp((box.x + box.w / 2 - .5) * w * zoom, -edgeX, edgeX),
    y: clamp((.5 - box.y - box.h / 2) * h * zoom, -edgeY, edgeY),
  };
}

/** The same detected box projected over the mirrored, zoomed source video. */
export function overlayCube(box: CubeBox | undefined, videoW: number, videoH: number, panelW: number, panelH: number) {
  if (!box || !validBox(box) || ![videoW, videoH, panelW, panelH].every((v) => Number.isFinite(v) && v > 0)) return null;
  const crop = frameCube(box, videoW, videoH, panelW, panelH);
  const scale = Math.min(panelW / videoW, panelH / videoH);
  const w = videoW * scale, h = videoH * scale;
  const width = box.w * w * crop.zoom;
  const height = box.h * h * crop.zoom;
  const centerX = panelW / 2 + crop.x - (box.x + box.w / 2 - 0.5) * w * crop.zoom;
  const centerY = panelH / 2 + crop.y + (box.y + box.h / 2 - 0.5) * h * crop.zoom;
  return { left: centerX - width / 2, top: centerY - height / 2, width, height };
}
