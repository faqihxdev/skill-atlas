import type { Point } from "./organicLayout.ts";

const NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;
const CURVE_STEPS = 16;

/**
 * Flattens an absolute SVG path, as d3 and Mermaid write them, into a polyline: lines stay as
 * they are and each cubic or quadratic curve becomes `CURVE_STEPS` short lines. Any other command
 * keeps only its end point.
 */
export function flattenPath(d: string): Point[] {
  const points: Point[] = [];
  let start: Point | null = null;
  for (const segment of d.match(/[a-df-z][^a-df-z]*/gi) ?? []) {
    const command = segment[0]?.toUpperCase();
    const values = (segment.slice(1).match(NUMBER) ?? []).map(Number);
    const from = points.at(-1);
    if (command === "C" && from) {
      for (let i = 0; i + 5 < values.length; i += 6) {
        const origin = points.at(-1) ?? from;
        const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = values.slice(i, i + 6);
        for (let step = 1; step <= CURVE_STEPS; step += 1) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          points.push({
            x: u * u * u * origin.x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
            y: u * u * u * origin.y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
          });
        }
      }
    } else if (command === "Q" && from) {
      for (let i = 0; i + 3 < values.length; i += 4) {
        const origin = points.at(-1) ?? from;
        const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = values.slice(i, i + 4);
        for (let step = 1; step <= CURVE_STEPS; step += 1) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          points.push({
            x: u * u * origin.x + 2 * u * t * x1 + t * t * x2,
            y: u * u * origin.y + 2 * u * t * y1 + t * t * y2,
          });
        }
      }
    } else if (command === "H" && from) {
      for (const x of values) points.push({ x, y: points.at(-1)?.y ?? from.y });
    } else if (command === "V" && from) {
      for (const y of values) points.push({ x: points.at(-1)?.x ?? from.x, y });
    } else if (command === "Z") {
      if (start) points.push({ ...start });
    } else if (command === "M" || command === "L") {
      const first = points.length;
      for (let i = 0; i + 1 < values.length; i += 2) {
        points.push({ x: values[i] ?? 0, y: values[i + 1] ?? 0 });
      }
      if (command === "M") start = points[first] ?? start;
    } else if (values.length >= 2) {
      points.push({ x: values.at(-2) ?? 0, y: values.at(-1) ?? 0 });
    }
  }
  return points;
}
