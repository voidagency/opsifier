export interface Point {
  /** When, in milliseconds. */
  at: number;
  /** Null where nothing was measured: the line stops there. */
  value: number | null;
}

/** The lines of a chart as an SVG path, one stroke for each stretch without a hole. */
export function pathOf(
  points: readonly Point[],
  box: { width: number; height: number; from: number; to: number; max: number },
): string {
  const span = Math.max(1, box.to - box.from);
  const max = box.max <= 0 ? 1 : box.max;
  let path = "";
  let drawing = false;
  for (const point of points) {
    if (point.value === null || !Number.isFinite(point.value)) {
      drawing = false;
      continue;
    }
    const x = ((point.at - box.from) / span) * box.width;
    const y = box.height - (Math.max(0, Math.min(point.value, max)) / max) * box.height;
    path += `${drawing ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
    drawing = true;
  }
  return path;
}

/** The top of a scale a person reads: 1, 2 or 5 times a power of ten, at or over what was measured. */
export function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 1;
  }
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 5, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

/** Fewer points than a phone has pixels: each stretch keeps its highest, so that no peak is lost. */
export function thin(points: readonly Point[], most: number): Point[] {
  if (points.length <= most || most < 1) {
    return [...points];
  }
  const size = points.length / most;
  return Array.from({ length: most }, (_, index) => {
    const part = points.slice(Math.floor(index * size), Math.max(Math.floor((index + 1) * size), 1));
    return part.reduce((best, point) => ((point.value ?? -1) > (best.value ?? -1) ? point : best));
  });
}
