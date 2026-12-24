import type { LoadedEprj3Project, ParsedDocument } from "../parser/types.js";
import { SpatialGridIndex } from "./spatialIndex.js";
import {
  MIL_TO_MM,
  type BBox,
  type BoardOutline,
  type ComponentNode,
  type DesignRuleSummary,
  type LayerInfo,
  type NetNode,
  type PadNode,
  type PourZone,
  type SemanticHardwareGraph,
  type TrackSegment,
  type ViaNode,
} from "./types.js";

const POWER_NET_RE = /^(\+?\d+(\.\d+)?V|VCC|VDD|VBUS|VBAT|VIN|VOUT|VSYS|PWR|3V3|5V|12V|24V|AVDD|DVDD|VREG)/i;
const GROUND_NET_RE = /^(GND|AGND|DGND|PGND|VSS|SGND|EARTH|COM|0V)/i;

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function parseDeviceNameAttr(raw: unknown): { name: string; uuid: string } {
  if (typeof raw !== "string" || !raw) return { name: "", uuid: "" };
  try {
    const parsed = JSON.parse(raw) as { name?: string; uuid?: string };
    return { name: parsed.name ?? "", uuid: parsed.uuid ?? "" };
  } catch {
    return { name: raw, uuid: "" };
  }
}

function parseRectOrPolyBBox(pathData: unknown): BBox | null {
  if (!Array.isArray(pathData) || pathData.length === 0) return null;
  // EasyEDA Pro path can be ["R", x, y, w, h, ...] or nested [["R", x, y, w, h, ...]]
  const flat = Array.isArray(pathData[0]) ? pathData[0] : pathData;
  if (!Array.isArray(flat) || flat.length < 5) return null;
  if (flat[0] === "R") {
    const x = num(flat[1]);
    const y = num(flat[2]);
    const w = num(flat[3]);
    const h = num(flat[4]);
    // In EasyEDA PCB coords, rectangle top-left is (x, y) with width w and height h downward or upward
    return {
      minX: Math.min(x, x + w),
      maxX: Math.max(x, x + w),
      minY: Math.min(y, y - h),
      maxY: Math.max(y, y - h),
    };
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < flat.length - 1; i++) {
    const a = flat[i];
    const b = flat[i + 1];
    if (typeof a === "number" && typeof b === "number") {
      minX = Math.min(minX, a);
      maxX = Math.max(maxX, a);
      minY = Math.min(minY, b);
      maxY = Math.max(maxY, b);
      i++;
    }
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

function extractAttrsByParent(doc: ParsedDocument): Map<string, Record<string, string>> {
  const map = new Map<string, Record<string, string>>();
  for (const rec of doc.records.values()) {
    if (rec.type !== "ATTR") continue;
    const parentId = str(rec.data["parentId"]);
    const key = str(rec.data["key"]);
    const value = rec.data["value"] != null ? String(rec.data["value"]) : "";
    if (!parentId || !key) continue;
    let bag = map.get(parentId);
    if (!bag) {
      bag = {};
      map.set(parentId, bag);
    }
    bag[key] = value;
  }
  return map;
}

function extractDeviceCatalog(project: LoadedEprj3Project): Map<string, Record<string, string>> {
  const catalog = new Map<string, Record<string, string>>();
  for (const devDoc of project.devices) {
    const bag: Record<string, string> = {};
    for (const rec of devDoc.records.values()) {
      if (rec.type === "META") {
        if (typeof rec.data["title"] === "string") bag["Title"] = rec.data["title"];
      } else if (rec.type === "ATTR") {
        const k = str(rec.data["key"]);
        if (k) bag[k] = rec.data["value"] != null ? String(rec.data["value"]) : "";
      }
    }
    catalog.set(devDoc.head.uuid, bag);
  }
  return catalog;
}

function isDrawingFrameOrNonBom(designator: string, deviceName: string, footprintUuid: string): boolean {
  if (/Drawing-Symbol|TitleBlock|Frame|^Power-|^Ground-|^GND|^VCC|^NetFlag|^NetPort/i.test(deviceName)) return true;
  // Schematic-only symbols (net flags, power ports, simulation probes) have neither designator nor footprint
  if (!designator && !footprintUuid) return true;
  return false;
}

export interface GraphBuildResult {
  graph: SemanticHardwareGraph;
  spatialIndex: SpatialGridIndex;
}

/**
 * Build a complete SemanticHardwareGraph and 2D SpatialGridIndex from a loaded .eprj3 project.
 */
export function buildSemanticGraph(project: LoadedEprj3Project): GraphBuildResult {
  const start = performance.now();
  const deviceCatalog = extractDeviceCatalog(project);
  const spatialIndex = new SpatialGridIndex(100);

  const schComponents: ComponentNode[] = [];
  const pcbComponents: ComponentNode[] = [];
  const tracks: TrackSegment[] = [];
  const vias: ViaNode[] = [];
  const pads: PadNode[] = [];
  const pours: PourZone[] = [];
  const layers: LayerInfo[] = [];
  const nets = new Map<string, NetNode>();

  const ensureNet = (name: string): NetNode => {
    const clean = name.trim();
    let node = nets.get(clean);
    if (!node) {
      node = {
        name: clean,
        isPower: POWER_NET_RE.test(clean),
        isGround: GROUND_NET_RE.test(clean),
        isDifferential: false,
        differentialName: null,
        equalLengthGroup: null,
        componentPins: [],
        trackIds: [],
        viaIds: [],
        padIds: [],
        pourIds: [],
        totalTrackLengthMm: 0,
        minTrackWidthMm: Infinity,
        maxTrackWidthMm: 0,
      };
      nets.set(clean, node);
    }
    return node;
  };

  // 1. Extract Schematic components
  for (const schDoc of project.schPages) {
    const attrsByParent = extractAttrsByParent(schDoc);
    for (const rec of schDoc.records.values()) {
      if (rec.type !== "COMPONENT") continue;
      const compAttrs = (rec.data["attrs"] as Record<string, unknown> | undefined) ?? {};
      const childAttrs = attrsByParent.get(rec.id) ?? {};
      const devInfo = parseDeviceNameAttr(compAttrs["DeviceName"]);
      const devCat = devInfo.uuid ? (deviceCatalog.get(devInfo.uuid) ?? {}) : {};
      const designator = childAttrs["Designator"] ?? str(compAttrs["Designator"]);
      const fpUuid = childAttrs["Footprint"] ?? devCat["Footprint"] ?? "";
      if (isDrawingFrameOrNonBom(designator, devInfo.name, fpUuid)) continue;

      schComponents.push({
        id: rec.id,
        designator: designator || `SCH_${rec.id.slice(0, 6)}`,
        uniqueId: str(compAttrs["Unique ID"]) || childAttrs["Unique ID"] || rec.id,
        deviceName: devInfo.name || devCat["Title"] || "",
        deviceUuid: devInfo.uuid,
        footprintUuid: childAttrs["Footprint"] ?? devCat["Footprint"] ?? "",
        value: childAttrs["Value"] ?? devCat["Value"] ?? devInfo.name ?? "",
        lcscPart: childAttrs["Supplier Part"] ?? childAttrs["LCSC Part"] ?? devCat["Supplier Part"] ?? devCat["LCSC Part"] ?? "",
        manufacturer: childAttrs["Manufacturer"] ?? devCat["Manufacturer"] ?? "",
        mpn: childAttrs["Manufacturer Part"] ?? devCat["Manufacturer Part"] ?? devInfo.name ?? "",
        x: num(rec.data["x"]),
        y: num(rec.data["y"]),
        angle: num(rec.data["rotation"]),
        layerId: 0,
        locked: Boolean(rec.data["locked"]),
        domain: "SCH",
        sourceDoc: schDoc.sourceFile,
        attrs: { ...devCat, ...childAttrs },
        pins: [],
      });
    }
  }

  // 2. Extract PCB layers, rules, components, nets, tracks, vias, pads, pours, outline
  let outlineBBox: BBox | null = null;
  let templateName = "JLCPCB Standard";
  let copperThicknessOz = 1;
  let minTrackWidthMm = 0.127; // 5 mil default for JLC 2-layer 1oz
  let minClearanceMm = 0.127;
  let minViaHoleMm = 0.3;
  let minViaDiameterMm = 0.5;

  const layerPhysById = new Map<number, { thicknessMm?: number; material?: string | null; permittivity?: number | null }>();

  for (const pcbDoc of project.pcbs) {
    const attrsByParent = extractAttrsByParent(pcbDoc);

    // First pass: layer physics, layers, rules, nets
    for (const rec of pcbDoc.records.values()) {
      if (rec.type === "LAYER_PHYS") {
        try {
          const parsedId = JSON.parse(rec.id) as [string, number];
          const lid = parsedId[1];
          if (typeof lid === "number") {
            layerPhysById.set(lid, {
              thicknessMm: typeof rec.data["thickness"] === "number" ? rec.data["thickness"] : undefined,
              material: (rec.data["material"] as string | null | undefined) ?? null,
              permittivity: typeof rec.data["permittivity"] === "number" ? rec.data["permittivity"] : null,
            });
          }
        } catch { /* ignore malformed id */ }
      } else if (rec.type === "RULE_TEMPLATE") {
        templateName = str(rec.data["name"], templateName);
      } else if (rec.type === "RULE") {
        const state = str(rec.data["ruleState"]);
        if (state === "DEFAULT") {
          if (rec.id.includes("2oz")) copperThicknessOz = 2;
          const ctx = rec.data["ruleContext"] as Record<string, unknown> | undefined;
          if (ctx && typeof ctx === "object") {
            const track = ctx["track"] as { content?: Array<{ stroMin?: number }> } | undefined;
            if (track?.content?.[0]?.stroMin) {
              minTrackWidthMm = track.content[0].stroMin;
            }
            const via = ctx["via"] as { content?: Array<{ holeMin?: number; diaMin?: number }> } | undefined;
            if (via?.content?.[0]?.holeMin) minViaHoleMm = via.content[0].holeMin;
            if (via?.content?.[0]?.diaMin) minViaDiameterMm = via.content[0].diaMin;
          }
        }
      } else if (rec.type === "NET") {
        try {
          const parsedId = JSON.parse(rec.id) as [string, string];
          const netName = parsedId[1];
          if (netName) {
            const node = ensureNet(netName);
            if (typeof rec.data["differentialName"] === "string" && rec.data["differentialName"]) {
              node.isDifferential = true;
              node.differentialName = rec.data["differentialName"];
            }
            if (typeof rec.data["equalLengthGroupName"] === "string" && rec.data["equalLengthGroupName"]) {
              node.equalLengthGroup = rec.data["equalLengthGroupName"];
            }
          }
        } catch { /* ignore */ }
      }
    }

    for (const rec of pcbDoc.records.values()) {
      if (rec.type === "LAYER") {
        const lid = num(rec.data["layerId"], -1);
        if (lid >= 0 && !layers.some((l) => l.layerId === lid)) {
          const phys = layerPhysById.get(lid);
          layers.push({
            layerId: lid,
            layerType: str(rec.data["layerType"]),
            layerName: str(rec.data["layerName"]),
            use: Boolean(rec.data["use"]),
            thicknessMm: phys?.thicknessMm,
            material: phys?.material,
            permittivity: phys?.permittivity,
          });
        }
      }
    }

    // Extract PCB components
    const pcbCompById = new Map<string, ComponentNode>();
    for (const rec of pcbDoc.records.values()) {
      if (rec.type !== "COMPONENT") continue;
      const compAttrs = (rec.data["attrs"] as Record<string, unknown> | undefined) ?? {};
      const childAttrs = attrsByParent.get(rec.id) ?? {};
      const devInfo = parseDeviceNameAttr(compAttrs["DeviceName"]);
      const devCat = devInfo.uuid ? (deviceCatalog.get(devInfo.uuid) ?? {}) : {};
      const designator = childAttrs["Designator"] ?? str(compAttrs["Designator"]) ?? `U_${rec.id.slice(0, 6)}`;
      const x = num(rec.data["x"]);
      const y = num(rec.data["y"]);

      const node: ComponentNode = {
        id: rec.id,
        designator,
        uniqueId: str(compAttrs["Unique ID"]) || childAttrs["Unique ID"] || rec.id,
        deviceName: devInfo.name || devCat["Title"] || "",
        deviceUuid: devInfo.uuid,
        footprintUuid: childAttrs["Footprint"] ?? devCat["Footprint"] ?? "",
        value: childAttrs["Value"] ?? devCat["Value"] ?? devInfo.name ?? "",
        lcscPart: childAttrs["Supplier Part"] ?? childAttrs["LCSC Part"] ?? devCat["Supplier Part"] ?? devCat["LCSC Part"] ?? "",
        manufacturer: childAttrs["Manufacturer"] ?? devCat["Manufacturer"] ?? "",
        mpn: childAttrs["Manufacturer Part"] ?? devCat["Manufacturer Part"] ?? devInfo.name ?? "",
        x,
        y,
        angle: num(rec.data["angle"]),
        layerId: num(rec.data["layerId"], 1),
        locked: Boolean(rec.data["locked"]),
        domain: "PCB",
        sourceDoc: pcbDoc.sourceFile,
        attrs: { ...devCat, ...childAttrs },
        pins: [],
      };
      pcbComponents.push(node);
      pcbCompById.set(rec.id, node);
      spatialIndex.insert({
        id: rec.id,
        kind: "COMPONENT",
        bbox: { minX: x - 40, minY: y - 40, maxX: x + 40, maxY: y + 40 },
        item: node,
      });
    }

    // Bind PAD_NET to components and nets
    for (const rec of pcbDoc.records.values()) {
      if (rec.type !== "PAD_NET") continue;
      try {
        const parsedId = JSON.parse(rec.id) as [string, string, string, string];
        const compId = parsedId[1];
        const padNum = parsedId[2];
        const padEleId = parsedId[3] ?? "";
        const netName = str(rec.data["padNet"]).trim();
        const comp = pcbCompById.get(compId);
        if (comp) {
          comp.pins.push({ padNum, padEleId, netName, x: comp.x, y: comp.y });
          if (netName) {
            const net = ensureNet(netName);
            net.componentPins.push({ designator: comp.designator, componentId: comp.id, padNum });
          }
        }
      } catch { /* ignore */ }
    }

    // Extract LINE (copper tracks), VIA, PAD, POLY (board outline), POUR
    for (const rec of pcbDoc.records.values()) {
      if (rec.type === "LINE") {
        const layerId = num(rec.data["layerId"], 1);
        const startX = num(rec.data["startX"]);
        const startY = num(rec.data["startY"]);
        const endX = num(rec.data["endX"]);
        const endY = num(rec.data["endY"]);
        const widthMil = num(rec.data["width"], 10);
        const lengthMil = Math.hypot(endX - startX, endY - startY);
        const netName = str(rec.data["netName"]).trim();
        const seg: TrackSegment = {
          id: rec.id,
          netName,
          layerId,
          startX,
          startY,
          endX,
          endY,
          widthMil,
          widthMm: widthMil * MIL_TO_MM,
          lengthMil,
          lengthMm: lengthMil * MIL_TO_MM,
          locked: Boolean(rec.data["locked"]),
          sourceDoc: pcbDoc.sourceFile,
        };
        tracks.push(seg);
        const halfW = widthMil / 2;
        spatialIndex.insert({
          id: rec.id,
          kind: "TRACK",
          bbox: {
            minX: Math.min(startX, endX) - halfW,
            minY: Math.min(startY, endY) - halfW,
            maxX: Math.max(startX, endX) + halfW,
            maxY: Math.max(startY, endY) + halfW,
          },
          item: seg,
        });
        if (netName) {
          const net = ensureNet(netName);
          net.trackIds.push(rec.id);
          net.totalTrackLengthMm += seg.lengthMm;
          net.minTrackWidthMm = Math.min(net.minTrackWidthMm, seg.widthMm);
          net.maxTrackWidthMm = Math.max(net.maxTrackWidthMm, seg.widthMm);
        }
      } else if (rec.type === "VIA") {
        const x = num(rec.data["centerX"] ?? rec.data["x"]);
        const y = num(rec.data["centerY"] ?? rec.data["y"]);
        const diameterMil = num(rec.data["diameter"] ?? rec.data["viaDiameter"], 24);
        const holeDiameterMil = num(rec.data["holeDiameter"] ?? rec.data["innerDiameter"], 12);
        const netName = str(rec.data["netName"]).trim();
        const via: ViaNode = {
          id: rec.id,
          netName,
          x,
          y,
          diameterMil,
          holeDiameterMil,
          annularRingMil: (diameterMil - holeDiameterMil) / 2,
          startLayerId: num(rec.data["startLayerId"], 1),
          endLayerId: num(rec.data["endLayerId"], 2),
          locked: Boolean(rec.data["locked"]),
          sourceDoc: pcbDoc.sourceFile,
        };
        vias.push(via);
        const r = diameterMil / 2;
        spatialIndex.insert({
          id: rec.id,
          kind: "VIA",
          bbox: { minX: x - r, minY: y - r, maxX: x + r, maxY: y + r },
          item: via,
        });
        if (netName) {
          ensureNet(netName).viaIds.push(rec.id);
        }
      } else if (rec.type === "PAD") {
        const x = num(rec.data["centerX"]);
        const y = num(rec.data["centerY"]);
        const defPad = (rec.data["defaultPad"] as Record<string, unknown> | undefined) ?? {};
        const hole = (rec.data["hole"] as Record<string, unknown> | null | undefined) ?? null;
        const widthMil = num(defPad["width"], 40);
        const heightMil = num(defPad["height"], 40);
        const holeDiameterMil = hole ? num(hole["width"], 0) : 0;
        const netName = str(rec.data["netName"]).trim();
        const pad: PadNode = {
          id: rec.id,
          netName,
          layerId: num(rec.data["layerId"], 1),
          num: str(rec.data["num"]),
          x,
          y,
          widthMil,
          heightMil,
          holeDiameterMil,
          plated: rec.data["plated"] !== false,
          padType: str(rec.data["padType"], "NORMAL"),
          sourceDoc: pcbDoc.sourceFile,
        };
        pads.push(pad);
        spatialIndex.insert({
          id: rec.id,
          kind: "PAD",
          bbox: {
            minX: x - widthMil / 2,
            minY: y - heightMil / 2,
            maxX: x + widthMil / 2,
            maxY: y + heightMil / 2,
          },
          item: pad,
        });
        if (netName) {
          ensureNet(netName).padIds.push(rec.id);
        }
      } else if (rec.type === "POLY") {
        const polyType = str(rec.data["polyType"]);
        const layerId = num(rec.data["layerId"], 0);
        if (polyType === "BOARD_OUTLINE" || layerId === 11) {
          const b = parseRectOrPolyBBox(rec.data["path"]);
          if (b) {
            outlineBBox = outlineBBox
              ? {
                  minX: Math.min(outlineBBox.minX, b.minX),
                  minY: Math.min(outlineBBox.minY, b.minY),
                  maxX: Math.max(outlineBBox.maxX, b.maxX),
                  maxY: Math.max(outlineBBox.maxY, b.maxY),
                }
              : b;
          }
        }
      } else if (rec.type === "POUR") {
        const b = parseRectOrPolyBBox(rec.data["path"]) ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
        const netName = str(rec.data["netName"]).trim();
        const pour: PourZone = {
          id: rec.id,
          name: str(rec.data["name"], rec.id),
          netName,
          layerId: num(rec.data["layerId"], 1),
          bbox: b,
          keepIsland: Boolean(rec.data["keepIsland"]),
          sourceDoc: pcbDoc.sourceFile,
        };
        pours.push(pour);
        spatialIndex.insert({ id: rec.id, kind: "POUR", bbox: b, item: pour });
        if (netName) {
          ensureNet(netName).pourIds.push(rec.id);
        }
      }
    }
  }

  for (const net of nets.values()) {
    if (!Number.isFinite(net.minTrackWidthMm)) net.minTrackWidthMm = 0;
  }

  const copperLayers = layers.filter(
    (l) => l.use && (l.layerType === "TOP" || l.layerType === "BOTTOM" || l.layerType.startsWith("INNER"))
  );
  const copperLayerCount = Math.max(2, copperLayers.length);

  const boardOutline: BoardOutline = outlineBBox
    ? {
        bboxMil: outlineBBox,
        widthMm: Math.round((outlineBBox.maxX - outlineBBox.minX) * MIL_TO_MM * 100) / 100,
        heightMm: Math.round((outlineBBox.maxY - outlineBBox.minY) * MIL_TO_MM * 100) / 100,
        areaCm2:
          Math.round(
            ((outlineBBox.maxX - outlineBBox.minX) * MIL_TO_MM * (outlineBBox.maxY - outlineBBox.minY) * MIL_TO_MM) /
              100 *
              100
          ) / 100,
        found: true,
      }
    : {
        bboxMil: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
        widthMm: 0,
        heightMm: 0,
        areaCm2: 0,
        found: false,
      };

  const designRules: DesignRuleSummary = {
    templateName,
    copperThicknessOz,
    minTrackWidthMm,
    minClearanceMm,
    minViaHoleMm,
    minViaDiameterMm,
  };

  const totalTrackLengthMm = Math.round(tracks.reduce((acc, t) => acc + t.lengthMm, 0) * 100) / 100;
  // Rough token estimate for raw .eprj3 files (~180 chars/line, ~4 chars/token)
  const estimatedRawTokens = Math.max(1, Math.round((project.stats.totalRawLines * 180) / 4));

  const graph: SemanticHardwareGraph = {
    projectName: project.manifest.name || "Untitled",
    rootDir: project.rootDir,
    schComponents,
    pcbComponents,
    tracks,
    vias,
    pads,
    pours,
    layers: layers.sort((a, b) => a.layerId - b.layerId),
    copperLayerCount,
    nets,
    boardOutline,
    designRules,
    stats: {
      schComponentCount: schComponents.length,
      pcbComponentCount: pcbComponents.length,
      netCount: nets.size,
      trackCount: tracks.length,
      viaCount: vias.length,
      padCount: pads.length,
      pourCount: pours.length,
      totalTrackLengthMm,
      estimatedRawTokens,
      buildDurationMs: Math.round((performance.now() - start) * 100) / 100,
    },
  };

  return { graph, spatialIndex };
}
