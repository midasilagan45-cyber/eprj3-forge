import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFullAudit } from "../audit/auditEngine.js";
import { buildSemanticGraph } from "../graph/semanticGraph.js";
import { sliceByNet, sliceByRegion } from "../graph/slicer.js";
import { segmentToSegmentDistance } from "../graph/spatialIndex.js";
import { formatLogLine } from "../parser/crdtLog.js";
import { loadEprj3Project } from "../parser/projectLoader.js";

export interface BenchmarkRow {
  scale: string;
  tracks: number;
  vias: number;
  components: number;
  rawLines: number;
  parseMs: number;
  graphMs: number;
  spatialAuditMs: number;
  bruteForceClrMs: number;
  spatialSpeedupX: number;
  netSliceTokenReductionPct: number;
  regionSliceTokenReductionPct: number;
}

function generateSyntheticBoard(dir: string, numTracks: number, numComps: number, numVias: number): void {
  fs.mkdirSync(path.join(dir, "pcb"), { recursive: true });
  fs.mkdirSync(path.join(dir, "sch", "Main"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "bench.eprj3"),
    JSON.stringify({ name: `Bench-${numTracks}T`, format: "folder", profile: {} }, null, 2)
  );

  const pcbLines: string[] = [
    formatLogLine(
      { type: "DOCHEAD" },
      { docType: "PCB", client: "bench0001", uuid: "pcb00001", editVersion: "2.3.0", user: {} }
    ),
    formatLogLine({ type: "META", ticket: 1, id: "META" }, { title: "BenchPCB" }),
    formatLogLine({ type: "LAYER", ticket: 2, id: '["LAYER",1]' }, { layerId: 1, layerType: "TOP", layerName: "Top Layer", use: true }),
    formatLogLine({ type: "LAYER", ticket: 3, id: '["LAYER",2]' }, { layerId: 2, layerType: "BOTTOM", layerName: "Bottom Layer", use: true }),
    formatLogLine({ type: "POLY", ticket: 4, id: "outline1" }, { layerId: 11, width: 10, polyType: "BOARD_OUTLINE", path: ["R", 0, 4000, 4000, 4000, 0, 0] }),
  ];

  let ticket = 10;
  const nets = ["VCC_3V3", "VBUS_5V", "GND", "USB_DP", "USB_DM", "SPI_CLK", "SPI_MOSI", "I2C_SDA", "I2C_SCL", "UART_TX"];

  for (let i = 0; i < numComps; i++) {
    const id = `c${i.toString(16).padStart(15, "0")}`;
    const x = 100 + (i % 25) * 150;
    const y = 100 + Math.floor(i / 25) * 150;
    pcbLines.push(
      formatLogLine(
        { type: "COMPONENT", ticket: ticket++, id },
        { layerId: 1, x, y, angle: 0, locked: false, attrs: { "Unique ID": `u${i}`, DeviceName: JSON.stringify({ name: "RES-0603", uuid: "dev1" }) } }
      )
    );
    pcbLines.push(
      formatLogLine(
        { type: "ATTR", ticket: ticket++, id: `${id}a1` },
        { parentId: id, key: "Designator", value: i % 10 === 0 ? `U${i / 10 + 1}` : `R${i + 1}` }
      )
    );
    pcbLines.push(
      formatLogLine(
        { type: "ATTR", ticket: ticket++, id: `${id}a2` },
        { parentId: id, key: "LCSC Part", value: "C25804" }
      )
    );
  }

  for (let i = 0; i < numTracks; i++) {
    const id = `t${i.toString(16).padStart(15, "0")}`;
    const row = Math.floor(i / 50);
    const col = i % 50;
    const x1 = 100 + col * 75;
    const y1 = 100 + row * 75;
    const net = nets[i % nets.length]!;
    pcbLines.push(
      formatLogLine(
        { type: "LINE", ticket: ticket++, id },
        {
          netName: net,
          layerId: (i % 2) + 1,
          startX: x1,
          startY: y1,
          endX: x1 + 60,
          endY: y1 + 10,
          width: net.startsWith("V") ? 20 : 8,
          locked: false,
        }
      )
    );
  }

  for (let i = 0; i < numVias; i++) {
    const id = `v${i.toString(16).padStart(15, "0")}`;
    pcbLines.push(
      formatLogLine(
        { type: "VIA", ticket: ticket++, id },
        {
          netName: nets[i % nets.length]!,
          centerX: 120 + (i % 40) * 90,
          centerY: 120 + Math.floor(i / 40) * 90,
          holeDiameter: 12,
          viaDiameter: 24,
          locked: false,
        }
      )
    );
  }

  fs.writeFileSync(path.join(dir, "pcb", "BenchPCB.epcb2"), pcbLines.join("\n") + "\n", "utf8");
}

/**
 * Run reproducible performance & scaling benchmark comparing our 2D SpatialGridIndex
 * against naive O(N^2) clearance checking and measuring AI context token reduction.
 */
export function runBenchmarkSuite(): BenchmarkRow[] {
  const configs = [
    { scale: "Small (200 tracks)", tracks: 200, comps: 40, vias: 40 },
    { scale: "Medium (1,000 tracks)", tracks: 1000, comps: 150, vias: 200 },
    { scale: "Large (3,000 tracks)", tracks: 3000, comps: 400, vias: 600 },
  ];

  const rows: BenchmarkRow[] = [];
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "eprj3-forge-bench-"));

  try {
    for (const cfg of configs) {
      const dir = path.join(tmpBase, `b-${cfg.tracks}`);
      generateSyntheticBoard(dir, cfg.tracks, cfg.comps, cfg.vias);

      const project = loadEprj3Project(dir);
      const { graph, spatialIndex } = buildSemanticGraph(project);
      const audit = runFullAudit(project, graph, spatialIndex);

      // Measure naive O(N^2) pairwise clearance baseline on same-layer different-net tracks
      const t0 = performance.now();
      let pairs = 0;
      const trks = graph.tracks;
      for (let i = 0; i < trks.length; i++) {
        const a = trks[i]!;
        for (let j = i + 1; j < trks.length; j++) {
          const b = trks[j]!;
          if (a.layerId !== b.layerId || a.netName === b.netName) continue;
          segmentToSegmentDistance(a.startX, a.startY, a.endX, a.endY, b.startX, b.startY, b.endX, b.endY);
          pairs++;
        }
      }
      const bruteForceClrMs = Math.round((performance.now() - t0) * 100) / 100;
      void pairs;

      const netSlice = sliceByNet(graph, "USB_DP");
      const regionSlice = sliceByRegion(graph, spatialIndex, { minX: 100, minY: 100, maxX: 500, maxY: 500 });

      rows.push({
        scale: cfg.scale,
        tracks: cfg.tracks,
        vias: cfg.vias,
        components: cfg.comps,
        rawLines: project.stats.totalRawLines,
        parseMs: project.stats.parseDurationMs,
        graphMs: graph.stats.buildDurationMs,
        spatialAuditMs: audit.durationMs,
        bruteForceClrMs,
        spatialSpeedupX: Math.round((bruteForceClrMs / Math.max(0.1, audit.durationMs)) * 10) / 10,
        netSliceTokenReductionPct: netSlice.tokenMetrics.reductionPercent,
        regionSliceTokenReductionPct: regionSlice.tokenMetrics.reductionPercent,
      });
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  return rows;
}
