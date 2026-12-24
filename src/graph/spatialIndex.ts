import type { BBox } from "./types.js";

export interface SpatialEntry<T> {
  id: string;
  kind: "COMPONENT" | "TRACK" | "VIA" | "PAD" | "POUR";
  bbox: BBox;
  item: T;
}

/**
 * Uniform 2D spatial hash grid for fast O(1) region and proximity queries
 * on large PCB layouts (thousands of tracks, vias, pads, and components).
 */
export class SpatialGridIndex<T = unknown> {
  private readonly cellSize: number;
  private readonly cells = new Map<string, SpatialEntry<T>[]>();
  private readonly entries = new Map<string, SpatialEntry<T>>();

  constructor(cellSizeMil = 100) {
    this.cellSize = Math.max(10, cellSizeMil);
  }

  private cellKey(cx: number, cy: number): string {
    return `${cx},${cy}`;
  }

  private rangeFor(bbox: BBox): [number, number, number, number] {
    return [
      Math.floor(bbox.minX / this.cellSize),
      Math.floor(bbox.minY / this.cellSize),
      Math.floor(bbox.maxX / this.cellSize),
      Math.floor(bbox.maxY / this.cellSize),
    ];
  }

  insert(entry: SpatialEntry<T>): void {
    this.entries.set(`${entry.kind}:${entry.id}`, entry);
    const [x0, y0, x1, y1] = this.rangeFor(entry.bbox);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = this.cellKey(cx, cy);
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(entry);
      }
    }
  }

  queryBBox(query: BBox, kind?: SpatialEntry<T>["kind"]): SpatialEntry<T>[] {
    const [x0, y0, x1, y1] = this.rangeFor(query);
    const seen = new Set<string>();
    const results: SpatialEntry<T>[] = [];

    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const bucket = this.cells.get(this.cellKey(cx, cy));
        if (!bucket) continue;
        for (const entry of bucket) {
          if (kind && entry.kind !== kind) continue;
          const uid = `${entry.kind}:${entry.id}`;
          if (seen.has(uid)) continue;
          if (bboxIntersects(entry.bbox, query)) {
            seen.add(uid);
            results.push(entry);
          }
        }
      }
    }
    return results;
  }

  queryRadius(x: number, y: number, radiusMil: number, kind?: SpatialEntry<T>["kind"]): SpatialEntry<T>[] {
    return this.queryBBox(
      { minX: x - radiusMil, minY: y - radiusMil, maxX: x + radiusMil, maxY: y + radiusMil },
      kind
    );
  }

  get size(): number {
    return this.entries.size;
  }

  get cellCount(): number {
    return this.cells.size;
  }
}

export function bboxIntersects(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export function expandBBox(b: BBox, margin: number): BBox {
  return {
    minX: b.minX - margin,
    minY: b.minY - margin,
    maxX: b.maxX + margin,
    maxY: b.maxY + margin,
  };
}

/**
 * Exact minimum Euclidean distance between two 2D line segments (in mil).
 */
export function segmentToSegmentDistance(
  ax1: number, ay1: number, ax2: number, ay2: number,
  bx1: number, by1: number, bx2: number, by2: number
): number {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) return 0;
  return Math.min(
    pointToSegmentDistance(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDistance(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDistance(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDistance(bx2, by2, ax1, ay1, ax2, ay2)
  );
}

export function pointToSegmentDistance(
  px: number, py: number, x1: number, y1: number, x2: number, y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(
  ax1: number, ay1: number, ax2: number, ay2: number,
  bx1: number, by1: number, bx2: number, by2: number
): boolean {
  const o1 = orient(ax1, ay1, ax2, ay2, bx1, by1);
  const o2 = orient(ax1, ay1, ax2, ay2, bx2, by2);
  const o3 = orient(bx1, by1, bx2, by2, ax1, ay1);
  const o4 = orient(bx1, by1, bx2, by2, ax2, ay2);
  if (o1 * o2 < 0 && o3 * o4 < 0) return true;
  return false;
}
