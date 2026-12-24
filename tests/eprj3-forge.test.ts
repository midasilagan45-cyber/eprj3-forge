import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyHardwarePatch,
  buildSemanticGraph,
  compactProjectLogs,
  detectEasyEdaCli,
  generateHtmlAuditReport,
  handleMcpRequest,
  ipcTraceMaxCurrentA,
  ipcTraceTempRiseC,
  listTransactions,
  loadEprj3Project,
  microstripImpedanceOhm,
  parseCrdtLogFile,
  rollbackTransaction,
  runFullAudit,
  segmentToSegmentDistance,
  sliceByComponent,
  sliceByNet,
  sliceByRegion,
  slicePowerTree,
  toSarif,
  validatePatchPlan,
} from "../src/index.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures");

function copyFixtureToTemp(name: string): string {
  const src = path.join(FIXTURES, name);
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), `eprj3-test-${name}-`));
  fs.cpSync(src, dst, { recursive: true });
  return dst;
}

describe("1. CRDT Log Parser & Compactor", () => {
  it("resolves higher tickets, tie-breaks client, and honors tombstones", () => {
    const content = [
      '{"type":"DOCHEAD"}||{"docType":"PCB","client":"bbb","uuid":"u1"}|',
      '{"type":"LINE","ticket":5,"id":"l1"}||{"width":4,"netName":"VCC"}|',
      '{"type":"LINE","ticket":12,"id":"l1"}||{"width":20,"netName":"VCC"}|',
      '{"type":"LINE","ticket":8,"id":"l1"}||{"width":3,"netName":"VCC"}|',
      '{"type":"LINE","ticket":9,"id":"l2"}||{"width":2,"netName":"GND"}|',
      '{"type":"LINE","ticket":15,"id":"l2"}|||',
    ].join("\n");
    const parsed = parseCrdtLogFile(content, "pcb/test.epcb2", "/tmp/test.epcb2", ".epcb2");
    expect(parsed.parseErrors).toHaveLength(0);
    expect(parsed.documents).toHaveLength(1);
    const doc = parsed.documents[0]!;
    expect(doc.records.size).toBe(1);
    expect(doc.records.get("LINE::l1")?.data["width"]).toBe(20);
    expect(doc.records.has("LINE::l2")).toBe(false);
    expect(doc.shadowedCount).toBe(3);
    expect(doc.tombstoneCount).toBe(1);
    expect(doc.maxTicket).toBe(15);
  });

  it("handles malformed lines gracefully without crashing (Case 4)", () => {
    const project = loadEprj3Project(path.join(FIXTURES, "case4-corrupt-crdt-guard"));
    expect(project.parseErrors.length).toBe(1);
    const { graph, spatialIndex } = buildSemanticGraph(project);
    // trk_crdt_win resolved to ticket 20 (width 12 mil), trk_deleted was tombstoned
    expect(graph.tracks).toHaveLength(1);
    expect(graph.tracks[0]!.widthMil).toBe(12);
    const audit = runFullAudit(project, graph, spatialIndex);
    expect(audit.findings.some((f) => f.ruleId === "CRDT-001")).toBe(true);
    expect(audit.findings.some((f) => f.ruleId === "DFM-001")).toBe(false);
  });
});

describe("2. Case 1 — Clean 2-Layer Type-C LiPo 555 Board", () => {
  it("achieves 100/100 Grade A+ PASS with full SCH-PCB equivalence", () => {
    const project = loadEprj3Project(path.join(FIXTURES, "case1-lipo-555-clean"));
    const { graph, spatialIndex } = buildSemanticGraph(project);
    const audit = runFullAudit(project, graph, spatialIndex);

    expect(audit.passed).toBe(true);
    expect(audit.score).toBe(100);
    expect(audit.grade).toBe("A+");
    expect(audit.summary.errors).toBe(0);
    expect(audit.equivalence.matchedCount).toBe(6);
    expect(audit.equivalence.missingOnPcb).toHaveLength(0);
    expect(audit.powerPhysics.length).toBe(2);
    expect(audit.powerPhysics.every((p) => p.status === "PASS")).toBe(true);
  });

  it("generates valid SARIF 2.1.0 and interactive HTML/SVG audit report", () => {
    const project = loadEprj3Project(path.join(FIXTURES, "case1-lipo-555-clean"));
    const { graph, spatialIndex } = buildSemanticGraph(project);
    const audit = runFullAudit(project, graph, spatialIndex);
    const sarif = toSarif(audit) as { version: string; runs: unknown[] };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs).toHaveLength(1);

    const html = generateHtmlAuditReport(graph, audit);
    expect(html).toContain("<svg");
    expect(html).toContain("lipo-555-clean");
    expect(html).toContain("IPC-2152");
  });
});

describe("3. Case 2 — Defect Detection & Transactional Auto-Remediation + Rollback", () => {
  it("detects DFM-001, DFM-002, DFM-003, DFM-004, DFM-006, EQV-001, PHY-001, BOM-001", () => {
    const project = loadEprj3Project(path.join(FIXTURES, "case2-dfm-thermal-defects"));
    const { graph, spatialIndex } = buildSemanticGraph(project);
    const audit = runFullAudit(project, graph, spatialIndex);

    const rules = new Set(audit.findings.map((f) => f.ruleId));
    expect(audit.passed).toBe(false);
    expect(rules.has("DFM-001")).toBe(true);
    expect(rules.has("DFM-002")).toBe(true);
    expect(rules.has("DFM-003")).toBe(true);
    expect(rules.has("DFM-004")).toBe(true);
    expect(rules.has("DFM-006")).toBe(true);
    expect(rules.has("EQV-001")).toBe(true);
    expect(rules.has("PHY-001")).toBe(true);
    expect(rules.has("BOM-001")).toBe(true);
  });

  it("supports dry-run preview, atomic commit with score jump, and SHA-256 verified rollback", () => {
    const tmpDir = copyFixtureToTemp("case2-dfm-thermal-defects");
    try {
      const plan = JSON.parse(fs.readFileSync(path.join(FIXTURES, "case2-fix-plan.json"), "utf8"));
      const pcbPath = path.join(tmpDir, "pcb", "PCB1.epcb2");
      const originalBytes = fs.readFileSync(pcbPath, "utf8");

      // 1. Dry-run touches nothing
      const dry = applyHardwarePatch(tmpDir, plan, { dryRun: true });
      expect(dry.status).toBe("dry-run");
      expect(dry.appendedLines).toBeGreaterThanOrEqual(5);
      expect(fs.readFileSync(pcbPath, "utf8")).toBe(originalBytes);

      // 2. Real apply reduces errors dramatically and improves score
      const applied = applyHardwarePatch(tmpDir, plan, { dryRun: false, autoRollbackOnRegression: true });
      expect(applied.status).toBe("committed");
      expect(applied.afterErrors).toBeLessThan(applied.beforeErrors);
      expect(applied.afterScore).toBeGreaterThan(applied.beforeScore);
      expect(listTransactions(tmpDir).some((t) => t.txId === applied.txId)).toBe(true);

      // 3. Rollback restores byte-for-byte identical original file
      const rb = rollbackTransaction(tmpDir, applied.txId);
      expect(rb.ok).toBe(true);
      expect(fs.readFileSync(pcbPath, "utf8")).toBe(originalBytes);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses to move locked component without forceLocked and rejects invalid DSL", () => {
    const invalid = validatePatchPlan({
      ops: [{ op: "widen_net_tracks", net: "VBUS", minWidthMm: 0.01 }],
    });
    expect(invalid.length).toBeGreaterThan(0);

    const tmpDir = copyFixtureToTemp("case4-corrupt-crdt-guard");
    try {
      const res = applyHardwarePatch(tmpDir, {
        ops: [{ op: "move_component", designator: "U1", xMil: 200, yMil: 200 }],
      }, { dryRun: true });
      expect(res.warnings.some((w) => w.includes("locked"))).toBe(true);
      expect(res.appendedLines).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("4. Case 3 — 4-Layer High-Speed STM32/USB-C Stackup, Impedance Z0 & Slicing", () => {
  it("auto-selects 4-layer JLC stackup and detects SPI_CLK impedance mismatch", () => {
    const project = loadEprj3Project(path.join(FIXTURES, "case3-4layer-usb-stm32"));
    const { graph, spatialIndex } = buildSemanticGraph(project);
    expect(graph.copperLayerCount).toBe(4);

    const audit = runFullAudit(project, graph, spatialIndex);
    expect(audit.profileId).toBe("jlc-4layer-1oz");
    expect(audit.impedanceAnalysis.length).toBe(3); // USB_DP, USB_DM, SPI_CLK
    const spi = audit.impedanceAnalysis.find((z) => z.netName === "SPI_CLK");
    expect(spi?.status).toBe("WARN");
    const usb = audit.impedanceAnalysis.find((z) => z.netName === "USB_DP");
    expect(usb?.status).toBe("PASS");

    // Context slicing checks
    const netSlice = sliceByNet(graph, "USB_.*");
    expect(netSlice.nets.length).toBe(2);
    expect(netSlice.tokenMetrics.reductionPercent).toBeGreaterThan(0);

    const compSlice = sliceByComponent(graph, spatialIndex, "U1", 300);
    expect(compSlice.components.some((c) => c.designator === "C1")).toBe(true);

    const regSlice = sliceByRegion(graph, spatialIndex, { minX: 1000, minY: 700, maxX: 1300, maxY: 950 });
    expect(regSlice.components.some((c) => c.designator === "U1")).toBe(true);

    const pwrSlice = slicePowerTree(graph);
    expect(pwrSlice.nets.some((n) => n.name === "VCC_3V3")).toBe(true);
  });
});

describe("5. Physics Solvers, Spatial Geometry & CRDT Compaction", () => {
  it("computes conservative curve-fit ampacity and Hammerstad-Jensen microstrip Z0", () => {
    // Conservative curve (k = 0.024): half of the legacy external curve (k = 0.048)
    const i10 = ipcTraceMaxCurrentA(0.5, 1, 10, true);
    expect(i10).toBeGreaterThan(0.6);
    expect(i10).toBeLessThan(0.9);
    expect(ipcTraceMaxCurrentA(0.5, 1, 10, false)).toBeCloseTo(i10 * 2, 6);

    const dt = ipcTraceTempRiseC(i10, 0.5, 1, true);
    expect(dt).toBeCloseTo(10, 1);

    // JLC04161H-7628: H=0.2104mm, Er=4.6, W=0.35mm -> ~50 Ohm
    const { z0 } = microstripImpedanceOhm(0.35, 0.2104, 1, 4.6);
    expect(z0).toBeGreaterThan(45);
    expect(z0).toBeLessThan(56);

    // Segment distance
    expect(segmentToSegmentDistance(0, 0, 10, 0, 0, 5, 10, 5)).toBeCloseTo(5, 5);
    expect(segmentToSegmentDistance(0, 0, 10, 10, 0, 10, 10, 0)).toBe(0);
  });

  it("compacts CRDT logs cleanly", () => {
    const tmpDir = copyFixtureToTemp("case4-corrupt-crdt-guard");
    try {
      const res = compactProjectLogs(tmpDir, false);
      expect(res.linesAfter).toBeLessThan(res.linesBefore);
      expect(res.savedPercent).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("6. MCP JSON-RPC 2.0 Server & EasyEDA CLI Bridge", () => {
  it("responds to initialize, tools/list, and tools/call for eprj3_inspect and eprj3_audit", () => {
    const init = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect((init?.result as { protocolVersion: string }).protocolVersion).toBe("2024-11-05");

    const list = handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.length).toBe(8);

    const call = handleMcpRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "eprj3_audit",
        arguments: { projectPath: path.join(FIXTURES, "case1-lipo-555-clean") },
      },
    });
    const text = (call?.result as { content: Array<{ text: string }> }).content[0]!.text;
    const parsed = JSON.parse(text) as { score: number; passed: boolean };
    expect(parsed.score).toBe(100);
    expect(parsed.passed).toBe(true);
  });

  it("reports bridge status cleanly even without desktop GUI installed", () => {
    const status = detectEasyEdaCli();
    expect(["desktop-bridge", "offline-eprj3"]).toContain(status.mode);
  });
});
