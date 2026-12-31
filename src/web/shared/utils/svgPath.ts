import type { Point } from "./organicLayout.ts";

const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;
const ARC_NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/iy;
const CURVE_STEPS = 16;

function readArcTuples(raw: string): [number, number, number, number, number, number, number][] {
  const out: [number, number, number, number, number, number, number][] = [];
  let i = 0;
  const skipSep = () => {
    while (i < raw.length && /[\s,]/.test(raw[i] ?? "")) i += 1;
  };
  const readNum = (): number | null => {
    skipSep();
    ARC_NUMBER.lastIndex = i;
    const match = ARC_NUMBER.exec(raw);
    if (!match) return null;
    i = ARC_NUMBER.lastIndex;
    return Number(match[0]);
  };
  const readFlag = (): number | null => {
    skipSep();
    const ch = raw[i];
    if (ch !== "0" && ch !== "1") return null;
    i += 1;
    return ch === "1" ? 1 : 0;
  };
  while (i < raw.length) {
    const rx = readNum();
    const ry = readNum();
    const rot = readNum();
    const large = readFlag();
    const sweep = readFlag();
    const x = readNum();
    const y = readNum();
    if (
      rx === null ||
      ry === null ||
      rot === null ||
      large === null ||
      sweep === null ||
      x === null ||
      y === null
    ) {
      break;
    }
    out.push([rx, ry, rot, large, sweep, x, y]);
  }
  return out;
}

function vectorAngle(ux: number, uy: number, vx: number, vy: number): number {
  const dot = ux * vx + uy * vy;
  const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
  const rad = Math.acos(Math.max(-1, Math.min(1, len === 0 ? 1 : dot / len)));
  return ux * vy - uy * vx < 0 ? -rad : rad;
}

/** Samples an SVG elliptical arc per W3C SVG 1.1 Appendix F.6.5 endpoint-to-center conversion. */
function sampleArc(
  points: Point[],
  from: Point,
  rawRx: number,
  rawRy: number,
  phiDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  to: Point,
): void {
  if (from.x === to.x && from.y === to.y) return;
  let rx = Math.abs(rawRx);
  let ry = Math.abs(rawRy);
  if (rx === 0 || ry === 0) {
    points.push({ ...to });
    return;
  }
  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx2 = (from.x - to.x) / 2;
  const dy2 = (from.y - to.y) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = rx2 * y1p2 + ry2 * x1p2;
  const factor = (largeArcFlag === sweepFlag ? -1 : 1) * (den === 0 ? 0 : Math.sqrt(num / den));
  const cxp = factor * ((rx * y1p) / ry);
  const cyp = factor * (-(ry * x1p) / rx);
  const cx = cosPhi * cxp - sinPhi * cyp + (from.x + to.x) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (from.y + to.y) / 2;
  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;
  const theta1 = vectorAngle(1, 0, ux, uy);
  let dtheta = vectorAngle(ux, uy, vx, vy);
  if (sweepFlag === 0 && dtheta > 0) dtheta -= 2 * Math.PI;
  if (sweepFlag === 1 && dtheta < 0) dtheta += 2 * Math.PI;
  for (let step = 1; step <= CURVE_STEPS; step += 1) {
    if (step === CURVE_STEPS) {
      points.push({ ...to });
      continue;
    }
    const theta = theta1 + (dtheta * step) / CURVE_STEPS;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    points.push({
      x: cx + cosPhi * rx * cosT - sinPhi * ry * sinT,
      y: cy + sinPhi * rx * cosT + cosPhi * ry * sinT,
    });
  }
}

/**
 * Flattens an SVG path (absolute or relative commands, including curves and elliptical arcs) into
 * a polyline: straight segments stay as they are and curves or arcs become `CURVE_STEPS` short
 * segments.
 */
export function flattenPath(d: string): Point[] {
  const points: Point[] = [];
  let start: Point | null = null;
  let cur: Point = { x: 0, y: 0 };
  let lastCubicCtrl: Point | null = null;
  let lastQuadCtrl: Point | null = null;

  for (const segment of d.match(/[a-df-z][^a-df-z]*/gi) ?? []) {
    const rawCmd = segment[0] ?? "";
    const command = rawCmd.toUpperCase();
    const rel = rawCmd !== command;
    const body = segment.slice(1);

    if (command === "A") {
      for (const [rx, ry, rot, large, sweep, rawX, rawY] of readArcTuples(body)) {
        const to = rel ? { x: cur.x + rawX, y: cur.y + rawY } : { x: rawX, y: rawY };
        sampleArc(points, cur, rx, ry, rot, large, sweep, to);
        cur = to;
      }
      lastCubicCtrl = null;
      lastQuadCtrl = null;
      continue;
    }

    const values = (body.match(NUMBER) ?? []).map(Number);
    if (command === "C") {
      for (let i = 0; i + 5 < values.length; i += 6) {
        const ox = cur.x;
        const oy = cur.y;
        const x1 = (rel ? ox : 0) + (values[i] ?? 0);
        const y1 = (rel ? oy : 0) + (values[i + 1] ?? 0);
        const x2 = (rel ? ox : 0) + (values[i + 2] ?? 0);
        const y2 = (rel ? oy : 0) + (values[i + 3] ?? 0);
        const x3 = (rel ? ox : 0) + (values[i + 4] ?? 0);
        const y3 = (rel ? oy : 0) + (values[i + 5] ?? 0);
        for (let step = 1; step <= CURVE_STEPS; step += 1) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          points.push({
            x: u * u * u * ox + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
            y: u * u * u * oy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
          });
        }
        cur = { x: x3, y: y3 };
        lastCubicCtrl = { x: x2, y: y2 };
      }
      lastQuadCtrl = null;
    } else if (command === "S") {
      for (let i = 0; i + 3 < values.length; i += 4) {
        const ox = cur.x;
        const oy = cur.y;
        const x1: number = lastCubicCtrl ? 2 * ox - lastCubicCtrl.x : ox;
        const y1: number = lastCubicCtrl ? 2 * oy - lastCubicCtrl.y : oy;
        const x2 = (rel ? ox : 0) + (values[i] ?? 0);
        const y2 = (rel ? oy : 0) + (values[i + 1] ?? 0);
        const x3 = (rel ? ox : 0) + (values[i + 2] ?? 0);
        const y3 = (rel ? oy : 0) + (values[i + 3] ?? 0);
        for (let step = 1; step <= CURVE_STEPS; step += 1) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          points.push({
            x: u * u * u * ox + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
            y: u * u * u * oy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
          });
        }
        cur = { x: x3, y: y3 };
        lastCubicCtrl = { x: x2, y: y2 };
      }
      lastQuadCtrl = null;
    } else if (command === "Q") {
      for (let i = 0; i + 3 < values.length; i += 4) {
        const ox = cur.x;
        const oy = cur.y;
        const x1 = (rel ? ox : 0) + (values[i] ?? 0);
        const y1 = (rel ? oy : 0) + (values[i + 1] ?? 0);
        const x2 = (rel ? ox : 0) + (values[i + 2] ?? 0);
        const y2 = (rel ? oy : 0) + (values[i + 3] ?? 0);
        for (let step = 1; step <= CURVE_STEPS; step += 1) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          points.push({
            x: u * u * ox + 2 * u * t * x1 + t * t * x2,
            y: u * u * oy + 2 * u * t * y1 + t * t * y2,
          });
        }
        cur = { x: x2, y: y2 };
        lastQuadCtrl = { x: x1, y: y1 };
      }
      lastCubicCtrl = null;
    } else if (command === "T") {
      for (let i = 0; i + 1 < values.length; i += 2) {
        const ox = cur.x;
        const oy = cur.y;
        const x1: number = lastQuadCtrl ? 2 * ox - lastQuadCtrl.x : ox;
        const y1: number = lastQuadCtrl ? 2 * oy - lastQuadCtrl.y : oy;
        const x2 = (rel ? ox : 0) + (values[i] ?? 0);
        const y2 = (rel ? oy : 0) + (values[i + 1] ?? 0);
        for (let step = 1; step <= CURVE_STEPS; step += 1) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          points.push({
            x: u * u * ox + 2 * u * t * x1 + t * t * x2,
            y: u * u * oy + 2 * u * t * y1 + t * t * y2,
          });
        }
        cur = { x: x2, y: y2 };
        lastQuadCtrl = { x: x1, y: y1 };
      }
      lastCubicCtrl = null;
    } else if (command === "H") {
      for (const value of values) {
        cur = { x: (rel ? cur.x : 0) + value, y: cur.y };
        points.push({ ...cur });
      }
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    } else if (command === "V") {
      for (const value of values) {
        cur = { x: cur.x, y: (rel ? cur.y : 0) + value };
        points.push({ ...cur });
      }
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    } else if (command === "Z") {
      if (start) {
        cur = { ...start };
        points.push({ ...start });
      }
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    } else if (command === "M" || command === "L") {
      for (let i = 0; i + 1 < values.length; i += 2) {
        const useRel = rel && (command !== "M" || i > 0 || points.length > 0);
        cur = {
          x: (useRel ? cur.x : 0) + (values[i] ?? 0),
          y: (useRel ? cur.y : 0) + (values[i + 1] ?? 0),
        };
        points.push({ ...cur });
        if (command === "M" && i === 0) start = { ...cur };
      }
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    } else if (values.length >= 2) {
      cur = {
        x: (rel ? cur.x : 0) + (values.at(-2) ?? 0),
        y: (rel ? cur.y : 0) + (values.at(-1) ?? 0),
      };
      points.push({ ...cur });
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    }
  }
  return points;
}
