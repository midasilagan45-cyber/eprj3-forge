import type { SpatialGridIndex } from "./spatialIndex.js";
import type { BBox, ComponentNode, NetNode, SemanticHardwareGraph, TrackSegment, ViaNode } from "./types.js";

export interface ContextSliceResult {
  mode: "net" | "region" | "component" | "power-tree";
  query: string;
  summary: Record<string, unknown>;
  components: Array<{ designator: string; value: string; deviceName: string; x: number; y: number; layerId: number; lcscPart: string }>;
  nets: Array<{ name: string; isPower: boolean; isGround: boolean; pinCount: number; trackCount: number; totalTrackLengthMm: number; minTrackWidthMm: number }>;
  tracks: Array<{ id: string; netName: string; layerId: number; widthMm: number; lengthMm: number }>;
  vias: Array<{ id: string; netName: string; x: number; y: number; holeDiameterMil: number; diameterMil: number }>;
  tokenMetrics: {
    rawProjectTokens: number;
    sliceTokens: number;
    reductionPercent: number;
  };
}

function compactComp(c: ComponentNode) {
  return {
    designator: c.designator,
    value: c.value,
    deviceName: c.deviceName,
    x: Math.round(c.x * 100) / 100,
    y: Math.round(c.y * 100) / 100,
    layerId: c.layerId,
    lcscPart: c.lcscPart,
  };
}

function compactNet(n: NetNode) {
  return {
    name: n.name,
    isPower: n.isPower,
    isGround: n.isGround,
    pinCount: n.componentPins.length,
    trackCount: n.trackIds.length,
    totalTrackLengthMm: Math.round(n.totalTrackLengthMm * 100) / 100,
    minTrackWidthMm: Math.round(n.minTrackWidthMm * 1000) / 1000,
  };
}

function finalizeSlice(
  mode: ContextSliceResult["mode"],
  query: string,
  summary: Record<string, unknown>,
  components: ReturnType<typeof compactComp>[],
  nets: ReturnType<typeof compactNet>[],
  tracks: ContextSliceResult["tracks"],
  vias: ContextSliceResult["vias"],
  rawProjectTokens: number
): ContextSliceResult {
  const payload = { mode, query, summary, components, nets, tracks, vias };
  const sliceTokens = Math.max(1, Math.round(JSON.stringify(payload).length / 4));
  const reductionPercent = Math.round(Math.max(0, (1 - sliceTokens / Math.max(1, rawProjectTokens)) * 10000)) / 100;
  return {
    ...payload,
    tokenMetrics: {
      rawProjectTokens,
      sliceTokens,
      reductionPercent,
    },
  };
}

/**
 * Slice the hardware graph around a single net (or regex pattern of nets) for LLM consumption.
 */
export function sliceByNet(graph: SemanticHardwareGraph, netQuery: string): ContextSliceResult {
  const re = new RegExp(netQuery, "i");
  const matchedNets = Array.from(graph.nets.values()).filter((n) => n.name === netQuery || re.test(n.name));
  const netNames = new Set(matchedNets.map((n) => n.name));
  const compIds = new Set(matchedNets.flatMap((n) => n.componentPins.map((p) => p.componentId)));

  const comps = graph.pcbComponents.filter((c) => compIds.has(c.id)).map(compactComp);
  const trks = graph.tracks
    .filter((t) => netNames.has(t.netName))
    .map((t) => ({ id: t.id, netName: t.netName, layerId: t.layerId, widthMm: Math.round(t.widthMm * 1000) / 1000, lengthMm: Math.round(t.lengthMm * 100) / 100 }));
  const vs = graph.vias
    .filter((v) => netNames.has(v.netName))
    .map((v) => ({ id: v.id, netName: v.netName, x: v.x, y: v.y, holeDiameterMil: v.holeDiameterMil, diameterMil: v.diameterMil }));

  return finalizeSlice(
    "net",
    netQuery,
    { matchedNetCount: matchedNets.length, componentCount: comps.length, trackCount: trks.length, viaCount: vs.length },
    comps,
    matchedNets.map(compactNet),
    trks,
    vs,
    graph.stats.estimatedRawTokens
  );
}

/**
 * Slice the hardware graph by 2D PCB bounding box (in mil) using the O(1) SpatialGridIndex.
 */
export function sliceByRegion(
  graph: SemanticHardwareGraph,
  spatialIndex: SpatialGridIndex,
  bbox: BBox
): ContextSliceResult {
  const hits = spatialIndex.queryBBox(bbox);
  const comps: ComponentNode[] = [];
  const trks: TrackSegment[] = [];
  const vs: ViaNode[] = [];
  const netNames = new Set<string>();

  for (const h of hits) {
    if (h.kind === "COMPONENT") {
      const c = h.item as ComponentNode;
      comps.push(c);
      for (const p of c.pins) if (p.netName) netNames.add(p.netName);
    } else if (h.kind === "TRACK") {
      const t = h.item as TrackSegment;
      trks.push(t);
      if (t.netName) netNames.add(t.netName);
    } else if (h.kind === "VIA") {
      const v = h.item as ViaNode;
      vs.push(v);
      if (v.netName) netNames.add(v.netName);
    }
  }

  const matchedNets = Array.from(netNames)
    .map((n) => graph.nets.get(n))
    .filter((n): n is NetNode => Boolean(n))
    .map(compactNet);

  return finalizeSlice(
    "region",
    `[${bbox.minX},${bbox.minY},${bbox.maxX},${bbox.maxY}]`,
    { bboxMil: bbox, hitCount: hits.length },
    comps.map(compactComp),
    matchedNets,
    trks.map((t) => ({ id: t.id, netName: t.netName, layerId: t.layerId, widthMm: Math.round(t.widthMm * 1000) / 1000, lengthMm: Math.round(t.lengthMm * 100) / 100 })),
    vs.map((v) => ({ id: v.id, netName: v.netName, x: v.x, y: v.y, holeDiameterMil: v.holeDiameterMil, diameterMil: v.diameterMil })),
    graph.stats.estimatedRawTokens
  );
}

/**
 * Slice the 1-hop electrical + spatial neighborhood around a specific component designator.
 */
export function sliceByComponent(
  graph: SemanticHardwareGraph,
  spatialIndex: SpatialGridIndex,
  designator: string,
  radiusMil = 300
): ContextSliceResult {
  const target = graph.pcbComponents.find((c) => c.designator.toLowerCase() === designator.toLowerCase());
  if (!target) {
    return finalizeSlice("component", designator, { found: false }, [], [], [], [], graph.stats.estimatedRawTokens);
  }
  const nearby = spatialIndex.queryRadius(target.x, target.y, radiusMil, "COMPONENT").map((e) => e.item as ComponentNode);
  const netNames = new Set(target.pins.map((p) => p.netName).filter(Boolean));
  const matchedNets = Array.from(netNames)
    .map((n) => graph.nets.get(n))
    .filter((n): n is NetNode => Boolean(n));

  return finalizeSlice(
    "component",
    designator,
    { found: true, center: { x: target.x, y: target.y }, radiusMil, neighborCount: nearby.length },
    nearby.map(compactComp),
    matchedNets.map(compactNet),
    graph.tracks
      .filter((t) => netNames.has(t.netName))
      .slice(0, 80)
      .map((t) => ({ id: t.id, netName: t.netName, layerId: t.layerId, widthMm: Math.round(t.widthMm * 1000) / 1000, lengthMm: Math.round(t.lengthMm * 100) / 100 })),
    graph.vias
      .filter((v) => netNames.has(v.netName))
      .slice(0, 40)
      .map((v) => ({ id: v.id, netName: v.netName, x: v.x, y: v.y, holeDiameterMil: v.holeDiameterMil, diameterMil: v.diameterMil })),
    graph.stats.estimatedRawTokens
  );
}

/**
 * Extract the power & ground distribution tree slice.
 */
export function slicePowerTree(graph: SemanticHardwareGraph): ContextSliceResult {
  const pwrNets = Array.from(graph.nets.values()).filter((n) => n.isPower || n.isGround);
  const netSet = new Set(pwrNets.map((n) => n.name));
  const compIds = new Set(pwrNets.flatMap((n) => n.componentPins.map((p) => p.componentId)));

  return finalizeSlice(
    "power-tree",
    "POWER+GND",
    {
      powerNets: pwrNets.filter((n) => n.isPower).map((n) => n.name),
      groundNets: pwrNets.filter((n) => n.isGround).map((n) => n.name),
    },
    graph.pcbComponents.filter((c) => compIds.has(c.id)).map(compactComp),
    pwrNets.map(compactNet),
    graph.tracks
      .filter((t) => netSet.has(t.netName))
      .map((t) => ({ id: t.id, netName: t.netName, layerId: t.layerId, widthMm: Math.round(t.widthMm * 1000) / 1000, lengthMm: Math.round(t.lengthMm * 100) / 100 })),
    graph.vias
      .filter((v) => netSet.has(v.netName))
      .map((v) => ({ id: v.id, netName: v.netName, x: v.x, y: v.y, holeDiameterMil: v.holeDiameterMil, diameterMil: v.diameterMil })),
    graph.stats.estimatedRawTokens
  );
}
