import type { LoadedEprj3Project } from "../parser/types.js";
import { expandBBox, pointToSegmentDistance, segmentToSegmentDistance, type SpatialGridIndex } from "../graph/spatialIndex.js";
import { MIL_TO_MM, MM_TO_MIL, type PadNode, type SemanticHardwareGraph, type TrackSegment, type ViaNode } from "../graph/types.js";
import { selectJlcProfile } from "./jlcCapabilities.js";
import {
  inferHighSpeedTargetOhm,
  inferPowerNetCurrentA,
  ipcTraceMaxCurrentA,
  ipcTraceTempRiseC,
  microstripImpedanceOhm,
  traceDcResistanceOhm,
} from "./physics.js";
import type {
  AuditCategory,
  AuditFinding,
  AuditReport,
  ImpedanceReport,
  PowerNetPhysicsReport,
} from "./types.js";

export interface AuditOptions {
  profileId?: string;
  /** Optional custom net currents in Amps, e.g. { "VBUS": 3.0 } */
  netCurrentsA?: Record<string, number>;
  /** Max clearance violation findings to emit so huge boards stay readable */
  maxClearanceFindings?: number;
}

/**
 * Run the full multi-domain verification suite on a loaded .eprj3 project & semantic graph:
 * - JLCPCB DFM capability checks (trace width, track/via/pad/pour clearance, vias, board edge, outline, copper islands)
 * - Schematic <-> PCB equivalence & net connectivity
 * - BOM / LCSC PCBA readiness
 * - conservative IPC-2221 curve-fit thermal ampacity & IR-drop physics
 * - Microstrip characteristic impedance (Z0) & high-speed checks
 * - Decoupling capacitor proximity
 * - CRDT log integrity & compaction health
 */
export function runFullAudit(
  project: LoadedEprj3Project,
  graph: SemanticHardwareGraph,
  spatialIndex: SpatialGridIndex,
  options: AuditOptions = {}
): AuditReport {
  const start = performance.now();
  const profile = selectJlcProfile(graph.copperLayerCount, graph.designRules.copperThicknessOz, options.profileId);
  const findings: AuditFinding[] = [];
  const powerPhysics: PowerNetPhysicsReport[] = [];
  const impedanceAnalysis: ImpedanceReport[] = [];

  // --- 1. CRDT Log Integrity ---
  for (const err of project.parseErrors) {
    findings.push({
      ruleId: "CRDT-001",
      category: "CRDT",
      severity: "error",
      title: "CRDT 日志语法错误",
      message: `${err.file}:${err.lineNumber} — ${err.message}`,
      suggestion: "检查该行是否缺少 '||' 分隔符或 JSON 截断，必要时使用 eprj3-forge tx 回滚或修复。",
      entityIds: [`${err.file}:${err.lineNumber}`],
    });
  }
  const deadRecords = project.stats.shadowedRecords + project.stats.tombstoneRecords;
  if (project.stats.totalRawLines > 50 && deadRecords / project.stats.totalRawLines > 0.3) {
    findings.push({
      ruleId: "CRDT-002",
      category: "CRDT",
      severity: "info",
      title: "CRDT 日志存在较高历史冗余",
      message: `共 ${project.stats.totalRawLines} 行日志中，${deadRecords} 行 (${Math.round((deadRecords / project.stats.totalRawLines) * 100)}%) 为被覆盖记录或删除墓碑。`,
      suggestion: "可使用 eprj3-forge compact 压缩日志，减小仓库体积并提升 AI 读取效率。",
      entityIds: [],
      measuredValue: Math.round((deadRecords / project.stats.totalRawLines) * 100),
      limitValue: 30,
      unit: "%",
    });
  }

  // --- 2. JLCPCB DFM: Board Outline ---
  if (!graph.boardOutline.found && project.pcbs.length > 0) {
    findings.push({
      ruleId: "DFM-005",
      category: "DFM",
      severity: "error",
      title: "缺少 PCB 板框 (BOARD_OUTLINE)",
      message: "未在 PCB 文档中检测到层 11 (BoardOutLine) 或 polyType=BOARD_OUTLINE 的闭合板框。",
      suggestion: "在 BoardOutLine 层添加闭合板框，否则板厂无法确定铣边尺寸。",
      entityIds: [],
    });
  }

  // --- 3. JLCPCB DFM: Trace Width ---
  const minTrackMil = profile.minTrackWidthMm * MM_TO_MIL;
  for (const t of graph.tracks) {
    if (t.widthMm < profile.minTrackWidthMm - 1e-4) {
      findings.push({
        ruleId: "DFM-001",
        category: "DFM",
        severity: "error",
        title: "走线线宽低于嘉立创工艺下限",
        message: `网络 ${t.netName || "(无网络)"} 走线 ${t.id} 线宽为 ${t.widthMm.toFixed(3)}mm (${t.widthMil.toFixed(2)}mil)，低于 ${profile.label} 最小要求 ${profile.minTrackWidthMm}mm (${minTrackMil.toFixed(1)}mil)。`,
        suggestion: `将该走线加宽至至少 ${profile.minTrackWidthMm}mm，或切换更高阶工艺规格。`,
        entityIds: [t.id],
        netName: t.netName,
        layerId: t.layerId,
        locationMil: { x: (t.startX + t.endX) / 2, y: (t.startY + t.endY) / 2 },
        measuredValue: Math.round(t.widthMm * 1000) / 1000,
        limitValue: profile.minTrackWidthMm,
        unit: "mm",
      });
    }
  }

  // --- 4. JLCPCB DFM: Spatial-Indexed Track-to-Track Clearance ---
  const minClrMil = profile.minClearanceMm * MM_TO_MIL;
  const maxClrFindings = options.maxClearanceFindings ?? 50;
  const checkedPairs = new Set<string>();
  let clrFindings = 0;

  const sameNet = (a: string, b: string): boolean => Boolean(a && b && a === b);

  const pushClearance = (
    kind: string,
    titleShort: string,
    titleShortCircuit: string,
    idA: string,
    idB: string,
    netA: string,
    netB: string,
    layerId: number,
    edgeGapMil: number,
    loc: { x: number; y: number }
  ) => {
    if (clrFindings >= maxClrFindings) return;
    const pairKey = idA < idB ? `${kind}:${idA}::${idB}` : `${kind}:${idB}::${idA}`;
    if (checkedPairs.has(pairKey)) return;
    checkedPairs.add(pairKey);
    if (edgeGapMil >= minClrMil - 0.05) return;
    const edgeGapMm = Math.max(0, edgeGapMil * MIL_TO_MM);
    findings.push({
      ruleId: "DFM-002",
      category: "DFM",
      severity: "error",
      title: edgeGapMil <= 0 ? titleShortCircuit : titleShort,
      message: `层 ${layerId} 上网络 '${netA || "无"}' (${idA}) 与 '${netB || "无"}' (${idB}) 边缘间距仅 ${edgeGapMm.toFixed(3)}mm，低于最小安全间距 ${profile.minClearanceMm}mm（${kind}）。`,
      suggestion: `调整走线/焊盘/过孔/铺铜，确保不同网络铜皮边缘间距 ≥ ${profile.minClearanceMm}mm。`,
      entityIds: [idA, idB],
      netName: netA || netB,
      layerId,
      locationMil: loc,
      measuredValue: Math.round(edgeGapMm * 1000) / 1000,
      limitValue: profile.minClearanceMm,
      unit: "mm",
    });
    clrFindings++;
  };

  // Track ↔ track
  for (const a of graph.tracks) {
    if (clrFindings >= maxClrFindings) break;
    const halfA = a.widthMil / 2;
    const searchBox = expandBBox(
      {
        minX: Math.min(a.startX, a.endX) - halfA,
        minY: Math.min(a.startY, a.endY) - halfA,
        maxX: Math.max(a.startX, a.endX) + halfA,
        maxY: Math.max(a.startY, a.endY) + halfA,
      },
      minClrMil + 20
    );
    for (const entry of spatialIndex.queryBBox(searchBox, "TRACK")) {
      const b = entry.item as TrackSegment;
      if (b.id === a.id || b.layerId !== a.layerId) continue;
      if (sameNet(a.netName, b.netName)) continue;
      const centerDist = segmentToSegmentDistance(
        a.startX, a.startY, a.endX, a.endY,
        b.startX, b.startY, b.endX, b.endY
      );
      pushClearance(
        "track-track",
        "不同网络走线间距不足",
        "不同网络走线短路/重叠",
        a.id,
        b.id,
        a.netName,
        b.netName,
        a.layerId,
        centerDist - a.widthMil / 2 - b.widthMil / 2,
        { x: (a.startX + a.endX) / 2, y: (a.startY + a.endY) / 2 }
      );
    }
  }

  // Track ↔ via (via spans all copper layers it connects; check against top/bottom/inner copper tracks)
  for (const a of graph.tracks) {
    if (clrFindings >= maxClrFindings) break;
    const halfA = a.widthMil / 2;
    const searchBox = expandBBox(
      {
        minX: Math.min(a.startX, a.endX) - halfA,
        minY: Math.min(a.startY, a.endY) - halfA,
        maxX: Math.max(a.startX, a.endX) + halfA,
        maxY: Math.max(a.startY, a.endY) + halfA,
      },
      minClrMil + 40
    );
    for (const entry of spatialIndex.queryBBox(searchBox, "VIA")) {
      const v = entry.item as ViaNode;
      if (sameNet(a.netName, v.netName)) continue;
      // Through vias interact with every copper layer the track sits on.
      const onViaSpan =
        (v.startLayerId <= a.layerId && a.layerId <= v.endLayerId) ||
        (v.endLayerId <= a.layerId && a.layerId <= v.startLayerId) ||
        (v.startLayerId === 0 && v.endLayerId === 0);
      if (!onViaSpan && v.startLayerId !== a.layerId && v.endLayerId !== a.layerId) {
        // Conservative: still check when layer span metadata is missing/zero.
        if (v.startLayerId !== 0 || v.endLayerId !== 0) continue;
      }
      const centerDist = pointToSegmentDistance(v.x, v.y, a.startX, a.startY, a.endX, a.endY);
      pushClearance(
        "track-via",
        "走线与过孔间距不足",
        "走线与过孔短路/重叠",
        a.id,
        v.id,
        a.netName,
        v.netName,
        a.layerId,
        centerDist - a.widthMil / 2 - v.diameterMil / 2,
        { x: v.x, y: v.y }
      );
    }
  }

  // Track ↔ pad (standalone PAD records in the PCB document)
  for (const a of graph.tracks) {
    if (clrFindings >= maxClrFindings) break;
    const halfA = a.widthMil / 2;
    const searchBox = expandBBox(
      {
        minX: Math.min(a.startX, a.endX) - halfA,
        minY: Math.min(a.startY, a.endY) - halfA,
        maxX: Math.max(a.startX, a.endX) + halfA,
        maxY: Math.max(a.startY, a.endY) + halfA,
      },
      minClrMil + 40
    );
    for (const entry of spatialIndex.queryBBox(searchBox, "PAD")) {
      const p = entry.item as PadNode;
      if (p.layerId !== a.layerId && p.layerId !== 0 && p.layerId !== 12) continue; // 12 = MULTI
      if (sameNet(a.netName, p.netName)) continue;
      const padR = Math.max(p.widthMil, p.heightMil) / 2;
      const centerDist = pointToSegmentDistance(p.x, p.y, a.startX, a.startY, a.endX, a.endY);
      pushClearance(
        "track-pad",
        "走线与焊盘间距不足",
        "走线与焊盘短路/重叠",
        a.id,
        p.id,
        a.netName,
        p.netName,
        a.layerId,
        centerDist - a.widthMil / 2 - padR,
        { x: p.x, y: p.y }
      );
    }
  }

  // Via ↔ via
  for (let i = 0; i < graph.vias.length; i++) {
    if (clrFindings >= maxClrFindings) break;
    const a = graph.vias[i]!;
    for (let j = i + 1; j < graph.vias.length; j++) {
      const b = graph.vias[j]!;
      if (sameNet(a.netName, b.netName)) continue;
      const centerDist = Math.hypot(a.x - b.x, a.y - b.y);
      pushClearance(
        "via-via",
        "过孔间距不足",
        "过孔短路/重叠",
        a.id,
        b.id,
        a.netName,
        b.netName,
        a.startLayerId || 1,
        centerDist - a.diameterMil / 2 - b.diameterMil / 2,
        { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      );
    }
  }

  // Track ↔ pour (axis-aligned bbox approximation of copper pour)
  for (const a of graph.tracks) {
    if (clrFindings >= maxClrFindings) break;
    for (const pour of graph.pours) {
      if (pour.layerId !== a.layerId) continue;
      if (sameNet(a.netName, pour.netName)) continue;
      const bb = pour.bbox;
      const distPointRect = (px: number, py: number): number => {
        const dx = px < bb.minX ? bb.minX - px : px > bb.maxX ? px - bb.maxX : 0;
        const dy = py < bb.minY ? bb.minY - py : py > bb.maxY ? py - bb.maxY : 0;
        if (dx === 0 && dy === 0) return 0;
        return Math.hypot(dx, dy);
      };
      // Lower bound: min distance of the two endpoints (and segment mid) to the pour bbox.
      // If any sample lies inside the rectangle, treat as intersecting (gap 0).
      const samples: Array<[number, number]> = [
        [a.startX, a.startY],
        [a.endX, a.endY],
        [(a.startX + a.endX) / 2, (a.startY + a.endY) / 2],
      ];
      let gapCenter = Infinity;
      for (const [px, py] of samples) gapCenter = Math.min(gapCenter, distPointRect(px, py));
      // Also project rectangle corners onto the track segment.
      const corners: Array<[number, number]> = [
        [bb.minX, bb.minY],
        [bb.minX, bb.maxY],
        [bb.maxX, bb.minY],
        [bb.maxX, bb.maxY],
      ];
      for (const [cx, cy] of corners) {
        gapCenter = Math.min(gapCenter, pointToSegmentDistance(cx, cy, a.startX, a.startY, a.endX, a.endY));
      }
      if (!Number.isFinite(gapCenter)) gapCenter = 0;
      pushClearance(
        "track-pour",
        "走线与铺铜间距不足",
        "走线与铺铜短路/重叠",
        a.id,
        pour.id,
        a.netName,
        pour.netName,
        a.layerId,
        gapCenter - a.widthMil / 2,
        { x: (a.startX + a.endX) / 2, y: (a.startY + a.endY) / 2 }
      );
    }
  }

  // --- 5. JLCPCB DFM: Via Drill, Pad Diameter & Annular Ring ---
  for (const v of graph.vias) {
    const holeMm = v.holeDiameterMil * MIL_TO_MM;
    const diaMm = v.diameterMil * MIL_TO_MM;
    const ringMm = v.annularRingMil * MIL_TO_MM;
    if (holeMm < profile.minViaHoleMm - 1e-3 || diaMm < profile.minViaDiameterMm - 1e-3 || ringMm < profile.minAnnularRingMm - 1e-3) {
      findings.push({
        ruleId: "DFM-003",
        category: "DFM",
        severity: "error",
        title: "过孔孔径/焊环低于嘉立创制板下限",
        message: `过孔 ${v.id} (网络 ${v.netName || "无"}) 钻孔 ${holeMm.toFixed(3)}mm / 外径 ${diaMm.toFixed(3)}mm / 焊环 ${ringMm.toFixed(3)}mm，不满足 ${profile.label} 要求（孔径≥${profile.minViaHoleMm}mm, 外径≥${profile.minViaDiameterMm}mm, 焊环≥${profile.minAnnularRingMm}mm）。`,
        suggestion: `将过孔调整为标准推荐规格（如 0.3mm 孔 / 0.6mm 外径）。`,
        entityIds: [v.id],
        netName: v.netName,
        locationMil: { x: v.x, y: v.y },
        measuredValue: Math.round(ringMm * 1000) / 1000,
        limitValue: profile.minAnnularRingMm,
        unit: "mm",
      });
    }
  }

  // --- 6. JLCPCB DFM: Board Edge Clearance ---
  if (graph.boardOutline.found) {
    const ob = graph.boardOutline.bboxMil;
    const edgeMinMil = profile.minBoardEdgeClearanceMm * MM_TO_MIL;
    for (const c of graph.pcbComponents) {
      const outside = c.x < ob.minX || c.x > ob.maxX || c.y < ob.minY || c.y > ob.maxY;
      const distEdge = Math.min(c.x - ob.minX, ob.maxX - c.x, c.y - ob.minY, ob.maxY - c.y);
      if (outside) {
        findings.push({
          ruleId: "DFM-004",
          category: "DFM",
          severity: "error",
          title: "器件位于板框之外",
          message: `器件 ${c.designator} 坐标 (${c.x.toFixed(1)}, ${c.y.toFixed(1)}) mil 超出 PCB 板框范围。`,
          suggestion: "将器件移回板框内并保持距板边至少 0.3mm（贴片器件建议 ≥ 1.0mm）。",
          entityIds: [c.id],
          layerId: c.layerId,
          locationMil: { x: c.x, y: c.y },
        });
      } else if (distEdge < edgeMinMil) {
        findings.push({
          ruleId: "DFM-004",
          category: "DFM",
          severity: "warning",
          title: "器件距板边过近",
          message: `器件 ${c.designator} 中心距板边仅 ${(distEdge * MIL_TO_MM).toFixed(2)}mm，小于安全边界 ${profile.minBoardEdgeClearanceMm}mm。`,
          suggestion: "V-Cut 或铣边分板易损伤靠近板边的器件，建议内缩至少 1mm。",
          entityIds: [c.id],
          layerId: c.layerId,
          locationMil: { x: c.x, y: c.y },
          measuredValue: Math.round(distEdge * MIL_TO_MM * 100) / 100,
          limitValue: profile.minBoardEdgeClearanceMm,
          unit: "mm",
        });
      }
    }
  }

  // --- 7. JLCPCB DFM: Copper Pour Islands ---
  for (const p of graph.pours) {
    if (p.keepIsland) {
      findings.push({
        ruleId: "DFM-006",
        category: "DFM",
        severity: "warning",
        title: "铺铜保留了孤立死铜 (keepIsland=true)",
        message: `层 ${p.layerId} 铺铜 ${p.name} (网络 ${p.netName}) 开启了 keepIsland，可能形成浮空天线导致 EMI 辐射。`,
        suggestion: "关闭 keepIsland 移除死铜，或打地过孔将孤岛连接至参考平面。",
        entityIds: [p.id],
        netName: p.netName,
        layerId: p.layerId,
      });
    }
  }

  // --- 8. Schematic <-> PCB Equivalence ---
  const schByDes = new Map<string, (typeof graph.schComponents)[number]>();
  const pcbByDes = new Map<string, (typeof graph.pcbComponents)[number]>();
  const seenSch = new Set<string>();
  const seenPcb = new Set<string>();

  for (const c of graph.schComponents) {
    if (seenSch.has(c.designator)) {
      findings.push({
        ruleId: "EQV-002",
        category: "EQUIVALENCE",
        severity: "error",
        title: "原理图存在重复位号",
        message: `原理图位号 ${c.designator} 重复出现，导入 PCB 时会导致网表冲突。`,
        suggestion: "重新编号原理图位号并同步更新 PCB。",
        entityIds: [c.id],
      });
    }
    seenSch.add(c.designator);
    schByDes.set(c.designator, c);
  }
  for (const c of graph.pcbComponents) {
    if (seenPcb.has(c.designator)) {
      findings.push({
        ruleId: "EQV-002",
        category: "EQUIVALENCE",
        severity: "error",
        title: "PCB 存在重复位号",
        message: `PCB 位号 ${c.designator} 重复出现，SMT 贴片坐标表将产生歧义。`,
        suggestion: "修正重复位号并核对原理图。",
        entityIds: [c.id],
        locationMil: { x: c.x, y: c.y },
      });
    }
    seenPcb.add(c.designator);
    pcbByDes.set(c.designator, c);
  }

  const missingOnPcb: string[] = [];
  const orphanOnPcb: string[] = [];
  const valueMismatches: Array<{ designator: string; schValue: string; pcbValue: string }> = [];
  let matchedCount = 0;

  if (graph.schComponents.length > 0 && graph.pcbComponents.length > 0) {
    for (const [des, sc] of schByDes.entries()) {
      const pc = pcbByDes.get(des);
      if (!pc) {
        missingOnPcb.push(des);
        findings.push({
          ruleId: "EQV-001",
          category: "EQUIVALENCE",
          severity: "error",
          title: "原理图器件在 PCB 中缺失",
          message: `原理图器件 ${des} (${sc.value || sc.deviceName}) 未出现在 PCB 中。`,
          suggestion: "执行“更新/转换原理图到 PCB”并完成布局布线。",
          entityIds: [sc.id],
        });
      } else {
        matchedCount++;
        if (sc.value && pc.value && sc.value.toLowerCase() !== pc.value.toLowerCase()) {
          valueMismatches.push({ designator: des, schValue: sc.value, pcbValue: pc.value });
          findings.push({
            ruleId: "EQV-001",
            category: "EQUIVALENCE",
            severity: "warning",
            title: "原理图与 PCB 器件参数不一致",
            message: `器件 ${des} 原理图值为 '${sc.value}'，但 PCB 中为 '${pc.value}'。`,
            suggestion: "同步原理图与 PCB 属性，避免打样贴错料。",
            entityIds: [sc.id, pc.id],
            locationMil: { x: pc.x, y: pc.y },
          });
        }
      }
    }
    for (const [des, pc] of pcbByDes.entries()) {
      if (!schByDes.has(des)) {
        orphanOnPcb.push(des);
        findings.push({
          ruleId: "EQV-001",
          category: "EQUIVALENCE",
          severity: "warning",
          title: "PCB 存在原理图未定义的孤立器件",
          message: `PCB 器件 ${des} (${pc.deviceName || pc.value}) 在原理图中未找到对应记录。`,
          suggestion: "如为机械定位孔/测试点请标注非 BOM；否则请补全原理图保持图板一致。",
          entityIds: [pc.id],
          locationMil: { x: pc.x, y: pc.y },
        });
      }
    }
  }

  // --- 9. Unrouted Multi-Pin Nets ---
  for (const net of graph.nets.values()) {
    if (net.componentPins.length >= 2 && net.trackIds.length === 0 && net.pourIds.length === 0) {
      findings.push({
        ruleId: "EQV-003",
        category: "EQUIVALENCE",
        severity: "error",
        title: "存在未布通的飞线网络",
        message: `网络 '${net.name}' 连接了 ${net.componentPins.length} 个焊盘 (${net.componentPins.slice(0, 4).map((p) => `${p.designator}.${p.padNum}`).join(", ")})，但当前无任何铜线或铺铜连接。`,
        suggestion: "完成该网络的 PCB 布线或铺铜连接。",
        entityIds: net.componentPins.map((p) => p.componentId),
        netName: net.name,
      });
    }
  }

  // --- 9b. Placed PCB components with footprint pads but no pad-net assignment ---
  // A missing-component repair that only drops an unconnected footprint must not look like a clean pass.
  for (const pc of graph.pcbComponents) {
    const fpUuid = pc.footprintUuid;
    if (!fpUuid) continue;
    const fpDoc =
      project.footprints.find((d) => d.head.uuid === fpUuid) ??
      project.footprints.find((d) => {
        const meta = d.records.get("META::META");
        return meta && String(meta.data["title"] ?? "") === fpUuid;
      });
    if (!fpDoc) continue;
    const fpPadCount = Array.from(fpDoc.records.values()).filter((r) => r.type === "PAD").length;
    if (fpPadCount === 0) continue;
    const assigned = pc.pins.filter((p) => Boolean(p.netName && p.netName.trim())).length;
    if (assigned > 0) continue;
    findings.push({
      ruleId: "EQV-004",
      category: "EQUIVALENCE",
      severity: "error",
      title: "PCB 器件已放置但焊盘未分配网络",
      message: `PCB 器件 ${pc.designator} 使用封装 ${fpUuid}（${fpPadCount} 个焊盘），但没有任何 PAD_NET / 非空 padNet 记录，电气上仍未连接。`,
      suggestion:
        "从原理图恢复焊盘网络并写入 PAD_NET，或在嘉立创 EDA 中执行“更新/转换原理图到 PCB”后完成布线；核验不得将未连线放置视为通过。",
      entityIds: [pc.id],
      locationMil: { x: pc.x, y: pc.y },
      measuredValue: assigned,
      limitValue: fpPadCount,
      unit: "assigned-pads",
    });
  }

  // --- 10. BOM / LCSC PCBA Readiness ---
  const missingLcsc = graph.pcbComponents.filter((c) => !/^C\d{4,}$/i.test(c.lcscPart));
  if (missingLcsc.length > 0 && graph.pcbComponents.length > 0) {
    findings.push({
      ruleId: "BOM-001",
      category: "BOM",
      severity: "info",
      title: "部分器件缺少立创商城料号 (LCSC Part)",
      message: `${missingLcsc.length}/${graph.pcbComponents.length} 个 PCB 器件未绑定标准 C 编号（如 ${missingLcsc.slice(0, 5).map((c) => c.designator).join(", ")}），将无法一键导入嘉立创 SMT 贴片。`,
      suggestion: "为 BOM 器件补全立创商城 C 编号（例如 C25804），确保 PCBA 供应链匹配。",
      entityIds: missingLcsc.slice(0, 10).map((c) => c.id),
      measuredValue: missingLcsc.length,
      limitValue: 0,
      unit: "parts",
    });
  }

  // --- 11. Power Trace (IPC-2221 curve fit, conservative k=0.024 as kept by IPC-2152) Thermal & IR-Drop Physics ---
  for (const net of graph.nets.values()) {
    if (!net.isPower || net.trackIds.length === 0 || net.minTrackWidthMm <= 0) continue;
    const currentA = options.netCurrentsA?.[net.name] ?? inferPowerNetCurrentA(net.name);
    const max10C = ipcTraceMaxCurrentA(net.minTrackWidthMm, profile.copperOz, 10, true);
    const max20C = ipcTraceMaxCurrentA(net.minTrackWidthMm, profile.copperOz, 20, true);
    const dT = ipcTraceTempRiseC(currentA, net.minTrackWidthMm, profile.copperOz, true);
    const rOhm = traceDcResistanceOhm(net.totalTrackLengthMm, net.minTrackWidthMm, profile.copperOz, 25 + Math.min(dT, 80));
    const vDropMv = currentA * rOhm * 1000;
    const pLossMw = currentA * currentA * rOhm * 1000;

    const status: PowerNetPhysicsReport["status"] =
      dT > 30 || vDropMv > 150 ? "FAIL" : dT > 15 || vDropMv > 60 ? "WARN" : "PASS";

    powerPhysics.push({
      netName: net.name,
      minWidthMm: Math.round(net.minTrackWidthMm * 1000) / 1000,
      totalLengthMm: Math.round(net.totalTrackLengthMm * 100) / 100,
      assumedCurrentA: currentA,
      maxCurrentAt10C_A: Math.round(max10C * 100) / 100,
      maxCurrentAt20C_A: Math.round(max20C * 100) / 100,
      estimatedTempRiseC: Math.round(dT * 10) / 10,
      dcResistanceOhm: Math.round(rOhm * 10000) / 10000,
      voltageDropMv: Math.round(vDropMv * 10) / 10,
      powerLossMw: Math.round(pLossMw * 10) / 10,
      status,
    });

    if (status !== "PASS") {
      findings.push({
        ruleId: "PHY-001",
        category: "THERMAL",
        severity: status === "FAIL" ? "error" : "warning",
        title: "电源网络走线载流温升或压降超标（保守载流曲线）",
        message: `电源网络 '${net.name}' 最窄线宽 ${net.minTrackWidthMm.toFixed(3)}mm，在 ${currentA}A 负载下预估温升 ${dT.toFixed(1)}°C，直流压降 ${vDropMv.toFixed(1)}mV（10°C 温升安全载流仅 ${max10C.toFixed(2)}A）。`,
        suggestion: `将 '${net.name}' 主干走线加宽至 ≥ ${Math.max(0.5, Math.ceil(currentA * 0.45 * 10) / 10)}mm，或改用电源铺铜并增加过孔并联。`,
        entityIds: net.trackIds.slice(0, 5),
        netName: net.name,
        measuredValue: Math.round(dT * 10) / 10,
        limitValue: 20,
        unit: "°C",
      });
    }
  }

  // --- 12. High-Speed Microstrip Impedance (Z0) ---
  for (const net of graph.nets.values()) {
    const targetOhm = inferHighSpeedTargetOhm(net.name);
    if (!targetOhm || net.trackIds.length === 0 || net.minTrackWidthMm <= 0) continue;
    const firstTrack = graph.tracks.find((t) => t.id === net.trackIds[0]);
    const layerId = firstTrack?.layerId ?? 1;
    const { z0 } = microstripImpedanceOhm(net.minTrackWidthMm, profile.dielectricHeightMm, profile.copperOz, profile.er);
    const devPct = Math.round((Math.abs(z0 - targetOhm) / targetOhm) * 1000) / 10;
    const status: ImpedanceReport["status"] = devPct > 15 ? "WARN" : "PASS";

    impedanceAnalysis.push({
      netName: net.name,
      layerId,
      traceWidthMm: Math.round(net.minTrackWidthMm * 1000) / 1000,
      dielectricHeightMm: profile.dielectricHeightMm,
      er: profile.er,
      z0Ohm: z0,
      targetOhm,
      deviationPercent: devPct,
      status,
    });

    if (status === "WARN") {
      findings.push({
        ruleId: "PHY-002",
        category: "SI",
        severity: "warning",
        title: "高速网络特性阻抗偏差超过 15%",
        message: `高速网络 '${net.name}' 在 ${profile.label} 叠层下（W=${net.minTrackWidthMm.toFixed(3)}mm, H=${profile.dielectricHeightMm}mm, Er=${profile.er}）计算单端阻抗 Z0=${z0}Ω，偏离目标 ${targetOhm}Ω 达 ${devPct}%。`,
        suggestion: "使用 4 层阻抗叠层（如 JLC04161H-7628）并按目标阻抗重算线宽/差分间距。",
        entityIds: net.trackIds.slice(0, 5),
        netName: net.name,
        layerId,
        measuredValue: z0,
        limitValue: targetOhm,
        unit: "Ω",
      });
    }
  }

  // --- 13. Decoupling Capacitor Proximity to ICs ---
  const ics = graph.pcbComponents.filter((c) => /^U\d+/i.test(c.designator));
  const caps = graph.pcbComponents.filter((c) => /^C\d+/i.test(c.designator));
  if (ics.length > 0 && caps.length > 0) {
    for (const ic of ics) {
      let nearestMm = Infinity;
      let nearestCap = "";
      for (const cap of caps) {
        const dMm = Math.hypot(ic.x - cap.x, ic.y - cap.y) * MIL_TO_MM;
        if (dMm < nearestMm) {
          nearestMm = dMm;
          nearestCap = cap.designator;
        }
      }
      if (nearestMm > 12) {
        findings.push({
          ruleId: "SI-001",
          category: "SI",
          severity: "warning",
          title: "主控/IC 附近缺少就近去耦电容",
          message: `IC ${ic.designator} 距离最近的电容 ${nearestCap} 达 ${nearestMm.toFixed(1)}mm（建议 ≤ 10mm），可能导致电源轨高频纹波与回流阻抗升高。`,
          suggestion: `在 ${ic.designator} 电源引脚 3–5mm 内放置 100nF 贴片去耦电容并就近打地孔。`,
          entityIds: [ic.id],
          locationMil: { x: ic.x, y: ic.y },
          measuredValue: Math.round(nearestMm * 10) / 10,
          limitValue: 10,
          unit: "mm",
        });
      }
    }
  }

  // --- Scoring ---
  const byCategory: Record<AuditCategory, number> = {
    DFM: 0,
    EQUIVALENCE: 0,
    BOM: 0,
    THERMAL: 0,
    SI: 0,
    CRDT: 0,
  };
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const f of findings) {
    byCategory[f.category]++;
    if (f.severity === "error") errors++;
    else if (f.severity === "warning") warnings++;
    else infos++;
  }

  const score = Math.max(0, Math.min(100, 100 - errors * 15 - warnings * 5 - infos * 1));
  const grade: AuditReport["grade"] =
    score >= 95 ? "A+" : score >= 88 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";

  return {
    projectName: graph.projectName,
    profileId: profile.id,
    profileLabel: profile.label,
    timestamp: new Date().toISOString(),
    score,
    grade,
    passed: errors === 0,
    summary: {
      errors,
      warnings,
      infos,
      totalFindings: findings.length,
      byCategory,
    },
    findings,
    powerPhysics,
    impedanceAnalysis,
    equivalence: {
      schCount: graph.schComponents.length,
      pcbCount: graph.pcbComponents.length,
      matchedCount,
      missingOnPcb,
      orphanOnPcb,
      valueMismatches,
    },
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

/**
 * Convert an AuditReport into SARIF 2.1.0 JSON for GitHub Actions / CI code scanning.
 */
export function toSarif(report: AuditReport): Record<string, unknown> {
  const uniqueRules = new Map<string, { id: string; shortDescription: { text: string } }>();
  for (const f of report.findings) {
    if (!uniqueRules.has(f.ruleId)) {
      uniqueRules.set(f.ruleId, { id: f.ruleId, shortDescription: { text: f.title } });
    }
  }
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "eprj3-forge",
            version: "1.0.0",
            informationUri: "https://github.com/midasilagan45-cyber/eprj3-forge",
            rules: Array.from(uniqueRules.values()),
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === "error" ? "error" : f.severity === "warning" ? "warning" : "note",
          message: { text: `${f.message} 建议：${f.suggestion}` },
          properties: {
            category: f.category,
            netName: f.netName,
            layerId: f.layerId,
            entityIds: f.entityIds,
            measuredValue: f.measuredValue,
            limitValue: f.limitValue,
            unit: f.unit,
          },
        })),
      },
    ],
  };
}
