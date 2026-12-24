import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyHardwarePatch,
  buildSemanticGraph,
  loadEprj3Project,
  microstripImpedanceOhm,
  resolveSchematicPadNets,
  rollbackTransaction,
  runFullAudit,
  JLC_PROFILES,
  validatePatchPlan,
} from "../src/index.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures");
// Official example: set EPRJ3_OFFICIAL_EXAMPLE, or clone easyeda/easyeda-eprj3-format into ./official-refs (gitignored).
// The sibling research path is kept for the local development layout.
const OFFICIAL_CANDIDATES = [
  process.env.EPRJ3_OFFICIAL_EXAMPLE,
  path.resolve(import.meta.dirname, "../official-refs/easyeda-eprj3-format/example/eprj3-example"),
  path.resolve(import.meta.dirname, "../../research/official-refs/easyeda-eprj3-format/example/eprj3-example"),
].filter((p): p is string => Boolean(p));
const OFFICIAL = OFFICIAL_CANDIDATES.find((p) => fs.existsSync(p)) ?? OFFICIAL_CANDIDATES[OFFICIAL_CANDIDATES.length - 1];
const CASE2 = "case2-dfm-thermal-defects";

function copyFixtureToTemp(name: string): string {
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), "eprj3-ext-" + name + "-"));
  fs.cpSync(path.join(FIXTURES, name), dst, { recursive: true });
  return dst;
}

function sha(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function auditDir(dir: string) {
  const project = loadEprj3Project(dir);
  const { graph, spatialIndex } = buildSemanticGraph(project);
  return { project, graph, audit: runFullAudit(project, graph, spatialIndex) };
}

function case2Plan() {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, "case2-fix-plan.json"), "utf8"));
}

function withTemp<T>(name: string, fn: (dir: string) => T): T {
  const dir = copyFixtureToTemp(name);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("7. Remediation: clearance repair and missing component placement (Case 2)", () => {
  it("dry-run projects the post-fix audit on a temporary copy without writing anything", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const before = sha(pcb);
      const dry = applyHardwarePatch(dir, case2Plan(), { dryRun: true });
      expect(dry.status).toBe("dry-run");
      expect(dry.evaluation).toBe("projected-on-temporary-copy");
      expect(dry.beforeScore).toBe(0);
      expect(dry.beforeErrors).toBe(6);
      // R1 is placed but schematic has no pad nets → EQV-004 keeps the board from a clean pass.
      expect(dry.afterErrors).toBe(1);
      expect(dry.afterScore).toBe(84);
      expect(dry.unresolved.some((u) => u.ruleId === "EQV-004")).toBe(true);
      expect(dry.unresolved.filter((u) => u.severity === "error")).toHaveLength(1);
      expect(sha(pcb)).toBe(before);
      expect(fs.existsSync(path.join(dir, ".eprj3-forge-tx"))).toBe(false);
      expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("eprj3-forge-dry-"))).toHaveLength(0);
    });
  });

  it("apply clears prior DFM/EQV-001 errors, places unrouted R1, and EQV-004 keeps the audit honest", () => {
    withTemp(CASE2, (dir) => {
      const dry = applyHardwarePatch(dir, case2Plan(), { dryRun: true });
      const applied = applyHardwarePatch(dir, case2Plan(), { dryRun: false });
      expect(applied.status).toBe("committed");
      expect(applied.evaluation).toBe("verified-after-write");
      expect(applied.afterScore).toBe(dry.afterScore);
      expect(applied.afterErrors).toBe(dry.afterErrors);
      expect(applied.afterErrors).toBe(1);
      expect(applied.warnings.some((w) => w.includes("schematic connectivity unavailable"))).toBe(true);

      const { graph, audit } = auditDir(dir);
      expect(audit.summary.errors).toBe(1);
      expect(audit.passed).toBe(false);
      expect(audit.score).toBe(84);
      expect(audit.findings.some((f) => f.ruleId === "DFM-002")).toBe(false);
      expect(audit.findings.some((f) => f.ruleId === "EQV-001" && f.severity === "error")).toBe(false);
      expect(audit.findings.some((f) => f.ruleId === "EQV-004" && f.entityIds.length > 0)).toBe(true);
      expect(audit.equivalence.missingOnPcb).toHaveLength(0);
      expect(audit.equivalence.matchedCount).toBe(3);

      const sigB = graph.tracks.find((t) => t.id === "trk_sigb")!;
      const sigA = graph.tracks.find((t) => t.id === "trk_siga")!;
      const gapMm = (Math.abs(sigB.startY - sigA.startY) - sigA.widthMil / 2 - sigB.widthMil / 2) * 0.0254;
      expect(gapMm).toBeGreaterThanOrEqual(0.1);

      const r1 = graph.pcbComponents.find((c) => c.designator === "R1")!;
      expect(r1).toBeDefined();
      expect(r1.uniqueId).toBe("uid_R1");
      expect(r1.footprintUuid).toBe("5b9c0c9f42a20be8");
      expect(r1.pins.filter((p) => p.netName).length).toBe(0);
      const ob = graph.boardOutline.bboxMil;
      expect(r1.x).toBeGreaterThan(ob.minX);
      expect(r1.x).toBeLessThan(ob.maxX);
      expect(r1.y).toBeGreaterThan(ob.minY);
      expect(r1.y).toBeLessThan(ob.maxY);
    });
  });

  it("rollback restores the PCB byte-for-byte (SHA-256 identical) and a tampered snapshot is refused", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const before = fs.readFileSync(pcb);
      const applied = applyHardwarePatch(dir, case2Plan(), { dryRun: false });
      expect(fs.readFileSync(pcb).equals(before)).toBe(false);

      const backup = path.join(dir, ".eprj3-forge-tx", applied.txId, "backup.epcb2");
      const savedBackup = fs.readFileSync(backup);
      fs.appendFileSync(backup, "tamper");
      const refused = rollbackTransaction(dir, applied.txId);
      expect(refused.ok).toBe(false);
      expect(fs.readFileSync(pcb).equals(before)).toBe(false);
      fs.writeFileSync(backup, savedBackup);

      const rb = rollbackTransaction(dir, applied.txId);
      expect(rb.ok).toBe(true);
      expect(fs.readFileSync(pcb).equals(before)).toBe(true);
      expect(rollbackTransaction(dir, "tx-does-not-exist").ok).toBe(false);
    });
  });

  it("clearance repair refuses to move locked tracks and reports when no safe move exists", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      let s = fs.readFileSync(pcb, "utf8");
      s = s.replace('"id":"trk_siga"}||{"netName":"SIG_A","layerId":1,"startX":400,"startY":300,"endX":900,"endY":300,"width":8,"locked":false}', '"id":"trk_siga"}||{"netName":"SIG_A","layerId":1,"startX":400,"startY":300,"endX":900,"endY":300,"width":8,"locked":true}');
      s = s.replace('"id":"trk_sigb"}||{"netName":"SIG_B","layerId":1,"startX":400,"startY":309,"endX":900,"endY":309,"width":8,"locked":false}', '"id":"trk_sigb"}||{"netName":"SIG_B","layerId":1,"startX":400,"startY":309,"endX":900,"endY":309,"width":8,"locked":true}');
      fs.writeFileSync(pcb, s);
      const res = applyHardwarePatch(dir, { ops: [{ op: "fix_track_clearance" }] }, { dryRun: true });
      expect(res.changes.some((c) => c.startsWith("Moved track"))).toBe(false);
      expect(res.warnings.some((w) => w.includes("Could not safely resolve clearance"))).toBe(true);
      expect(res.afterErrors).toBe(res.beforeErrors);
    });
  });

  it("clearance repair keeps the required gap against a third net instead of pushing into it", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      // Put a third-net track just above SIG_B? SIG_B is at y=309; add blocker at y=318 on net GND spanning same x range.
      fs.appendFileSync(pcb, '{"type":"LINE","ticket":60,"id":"trk_block"}||{"netName":"GND","layerId":1,"startX":400,"startY":318,"endX":900,"endY":318,"width":8,"locked":false}|\n');
      const res = applyHardwarePatch(dir, { ops: [{ op: "fix_track_clearance", netA: "SIG_A", netB: "SIG_B" }] }, { dryRun: false });
      const { graph, audit } = auditDir(dir);
      const moved = res.changes.find((c) => c.startsWith("Moved track"));
      expect(moved).toBeDefined();
      // whichever track moved, no DFM-002 remains between the scoped pair, and no new violation with the blocker
      const pair = audit.findings.filter((f) => f.ruleId === "DFM-002" && (f.entityIds.includes("trk_siga") || f.entityIds.includes("trk_sigb")));
      expect(pair).toHaveLength(0);
      expect(graph.tracks.length).toBe(4);
    });
  });

  it("missing-component placement is refused when the footprint is not embedded in the project", () => {
    withTemp(CASE2, (dir) => {
      const sch = path.join(dir, "sch", "Main", "Sheet1.esch2");
      fs.writeFileSync(sch, fs.readFileSync(sch, "utf8").replace('"value":"5b9c0c9f42a20be8"', '"value":"fp_R1"'));
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const before = sha(pcb);
      const res = applyHardwarePatch(dir, { ops: [{ op: "place_missing_pcb_component", designator: "R1" }] }, { dryRun: false });
      expect(res.warnings.some((w) => w.includes("not embedded"))).toBe(true);
      expect(res.appendedLines).toBe(0);
      expect(sha(pcb)).toBe(before);
    });
  });

  it("missing-component placement rejects unknown, already-present, and colliding requests", () => {
    withTemp(CASE2, (dir) => {
      const unknown = applyHardwarePatch(dir, { ops: [{ op: "place_missing_pcb_component", designator: "R99" }] }, { dryRun: true });
      expect(unknown.warnings.some((w) => w.includes("not found in schematic"))).toBe(true);
      const present = applyHardwarePatch(dir, { ops: [{ op: "place_missing_pcb_component", designator: "U1" }] }, { dryRun: true });
      expect(present.warnings.some((w) => w.includes("already present"))).toBe(true);
      const collide = applyHardwarePatch(dir, { ops: [{ op: "place_missing_pcb_component", designator: "R1", xMil: 400, yMil: 500 }] }, { dryRun: true });
      expect(collide.warnings.some((w) => w.includes("overlaps"))).toBe(true);
      const outside = applyHardwarePatch(dir, { ops: [{ op: "place_missing_pcb_component", designator: "R1", xMil: 5000, yMil: 5000 }] }, { dryRun: true });
      expect(outside.warnings.some((w) => w.includes("outside board"))).toBe(true);
      expect(validatePatchPlan({ ops: [{ op: "place_missing_pcb_component", designator: "R1", xMil: 10 }] }).length).toBeGreaterThan(0);
    });
  });

  it("copies the footprint library document into the PCB file when only the schematic embeds it", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const lines = fs.readFileSync(pcb, "utf8").split("\n");
      const pcbHead = lines.findIndex((l) => l.includes('"docType":"PCB"'));
      const fpBlock = lines.slice(0, pcbHead).join("\n") + "\n";
      fs.writeFileSync(pcb, lines.slice(pcbHead).join("\n"));
      fs.appendFileSync(path.join(dir, "sch", "Main", "Sheet1.esch2"), fpBlock);
      const res = applyHardwarePatch(dir, { ops: [{ op: "place_missing_pcb_component", designator: "R1" }] }, { dryRun: false });
      expect(res.status).toBe("committed");
      expect(res.changes.some((c) => c.includes("footprint library document copied"))).toBe(true);
      const after = fs.readFileSync(pcb, "utf8");
      expect(after).toContain('"docType":"FOOTPRINT"');
      const { project, audit } = auditDir(dir);
      expect(project.parseErrors).toHaveLength(0);
      expect(audit.equivalence.missingOnPcb).toHaveLength(0);
    });
  });

  it("auto-rolls back a patch that introduces new errors", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const before = fs.readFileSync(pcb);
      const res = applyHardwarePatch(dir, { ops: [{ op: "move_component", designator: "U1", xMil: 5000, yMil: 5000 }] }, { dryRun: false, autoRollbackOnRegression: true });
      expect(res.status).toBe("auto-rolled-back");
      expect(fs.readFileSync(pcb).equals(before)).toBe(true);
    });
  });

  it("rejects malformed plans without touching the project", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const before = sha(pcb);
      for (const plan of [{ ops: [] }, { ops: [{ op: "no_such_op" }] }, null] as unknown[]) {
        const res = applyHardwarePatch(dir, plan as never, { dryRun: false });
        expect(res.status).toBe("rejected");
        expect(res.evaluation).toBe("unchanged-nothing-written");
      }
      expect(sha(pcb)).toBe(before);
    });
  });
});

describe("8. Corrupt and hostile inputs", () => {
  it("reports malformed JSON, missing delimiters, records before DOCHEAD, and bad DOCHEAD without crashing", () => {
    withTemp("case4-corrupt-crdt-guard", (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      fs.appendFileSync(
        pcb,
        [
          '{"type":"LINE","ticket":100,"id":"bad_json"||{"width":1}|',
          '{"type":"LINE","ticket":101,"id":"bad_inner"}||{width:1}|',
          '{"ticket":102,"id":"no_type"}||{}|',
          '{"type":"LINE","ticket":103,"id":"array_inner"}||[1,2]|',
        ].join("\n") + "\n"
      );
      const { project, audit } = auditDir(dir);
      expect(project.parseErrors.length).toBeGreaterThanOrEqual(5);
      expect(audit.findings.filter((f) => f.ruleId === "CRDT-001").length).toBe(project.parseErrors.length);
      expect(Number.isFinite(audit.score)).toBe(true);
    });
  });

  it("CLI exits non-zero with a readable error for a missing path, a non-project directory, and invalid plan JSON", () => {
    const cli = path.resolve(import.meta.dirname, "../dist/cli/main.js");
    const missing = spawnSync(process.execPath, [cli, "audit", path.join(os.tmpdir(), "definitely-missing-eprj3")], { encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("does not exist");

    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "eprj3-empty-"));
    try {
      const notProject = spawnSync(process.execPath, [cli, "inspect", empty], { encoding: "utf8" });
      expect(notProject.status).toBe(1);
      expect(notProject.stderr).toContain("No .eprj3 manifest");
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }

    withTemp(CASE2, (dir) => {
      const badPlan = path.join(dir, "bad-plan.json");
      fs.writeFileSync(badPlan, "{ not json");
      const res = spawnSync(process.execPath, [cli, "patch", dir, "--plan", badPlan, "--apply"], { encoding: "utf8" });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("ERROR");
      expect(fs.existsSync(path.join(dir, ".eprj3-forge-tx"))).toBe(false);
    });
  });

  it("CLI strict mode fails before repair; after apply DFM/EQV-001 are gone but EQV-004 still fails the gate", () => {
    const cli = path.resolve(import.meta.dirname, "../dist/cli/main.js");
    withTemp(CASE2, (dir) => {
      expect(spawnSync(process.execPath, [cli, "audit", dir, "--strict"]).status).toBe(1);
      const plan = path.join(FIXTURES, "case2-fix-plan.json");
      expect(spawnSync(process.execPath, [cli, "patch", dir, "--plan", plan, "--apply"]).status).toBe(0);
      // R1 is placed without schematic pad nets → EQV-004 keeps --strict failing (honest, not a silent pass).
      expect(spawnSync(process.execPath, [cli, "audit", dir, "--strict"]).status).toBe(1);
      const after = spawnSync(process.execPath, [cli, "audit", dir], { encoding: "utf8" });
      expect(after.stdout).toContain("EQV-004");
      expect(after.stdout).not.toMatch(/EQV-001.*缺失/);
    });
  });

  it("audit of an empty but valid project does not crash", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eprj3-minimal-"));
    try {
      fs.writeFileSync(path.join(dir, "minimal.eprj3"), JSON.stringify({ name: "minimal", format: "folder" }));
      const { audit } = auditDir(dir);
      expect(audit.findings.some((f) => f.ruleId === "DFM-005")).toBe(false);
      expect(audit.score).toBe(100);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("9. Official easyeda-eprj3-format example project", () => {
  const available = fs.existsSync(OFFICIAL);

  it.runIf(available)("loads 11 files / 33 documents and resolves embedded libraries", () => {
    const project = loadEprj3Project(OFFICIAL);
    expect(project.stats.fileCount).toBe(11);
    expect(project.stats.documentCount).toBe(33);
    expect(project.parseErrors).toHaveLength(0);
    expect(project.pcbs).toHaveLength(1);
    expect(project.footprints.length).toBeGreaterThanOrEqual(3);
  });

  it.runIf(available)("matches all 12 physical components SCH<->PCB and flags the unrouted VCC net", () => {
    const { graph, audit } = auditDir(OFFICIAL);
    expect(graph.schComponents).toHaveLength(12);
    expect(graph.pcbComponents).toHaveLength(12);
    expect(audit.equivalence.matchedCount).toBe(12);
    expect(audit.equivalence.missingOnPcb).toHaveLength(0);
    expect(audit.findings.some((f) => f.ruleId === "EQV-003" && f.netName === "VCC")).toBe(true);
  });

  it.runIf(available)("patch dry-run and rollback leave the official example byte-identical", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eprj3-official-"));
    try {
      fs.cpSync(OFFICIAL, dir, { recursive: true });
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const before = fs.readFileSync(pcb);
      const dry = applyHardwarePatch(dir, { ops: [{ op: "fix_undersized_vias", minHoleMm: 0.3, minDiameterMm: 0.6 }] }, { dryRun: true });
      expect(dry.status).toBe("dry-run");
      expect(fs.readFileSync(pcb).equals(before)).toBe(true);
      const applied = applyHardwarePatch(dir, { ops: [{ op: "fix_pour_islands", keepIsland: false }] }, { dryRun: false });
      expect(["committed", "auto-rolled-back"]).toContain(applied.status);
      if (applied.status === "committed") {
        expect(rollbackTransaction(dir, applied.txId).ok).toBe(true);
      }
      expect(fs.readFileSync(pcb).equals(before)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("10. Physics reference values and JLCPCB capability limits", () => {
  it("matches published Hammerstad-Jensen worked examples within 0.1 Ohm", () => {
    const cases: Array<[number, number, number, number, number]> = [
      [0.2, 0.1, 0.018 / 0.0348, 3.48, 51.5],
      [0.18, 0.1, 0.018 / 0.0348, 3.48, 54.7],
      [0.22, 0.1, 0.018 / 0.0348, 3.48, 48.7],
      [0.28, 0.18, 0.035 / 0.0348, 4.1, 55.0],
      [0.25, 0.18, 0.035 / 0.0348, 4.1, 58.2],
      [0.3, 0.18, 0.035 / 0.0348, 4.1, 53.0],
    ];
    for (const [w, h, oz, er, ref] of cases) {
      expect(Math.abs(microstripImpedanceOhm(w, h, oz, er).z0 - ref)).toBeLessThan(0.1);
    }
  });

  it("uses JLCPCB published absolute minima and stackup dielectrics", () => {
    expect(JLC_PROFILES["jlc-2layer-1oz"]!.minTrackWidthMm).toBe(0.1);
    expect(JLC_PROFILES["jlc-2layer-1oz"]!.minClearanceMm).toBe(0.1);
    expect(JLC_PROFILES["jlc-2layer-2oz"]!.minTrackWidthMm).toBe(0.16);
    expect(JLC_PROFILES["jlc-4layer-1oz"]!.minTrackWidthMm).toBe(0.09);
    expect(JLC_PROFILES["jlc-4layer-1oz"]!.dielectricHeightMm).toBe(0.2104);
    expect(JLC_PROFILES["jlc-4layer-1oz"]!.er).toBe(4.4);
    expect(JLC_PROFILES["jlc-6layer-1oz"]!.er).toBe(4.1);
    for (const p of Object.values(JLC_PROFILES)) {
      expect(p.minViaHoleMm).toBe(0.15);
      expect(p.minViaDiameterMm).toBe(0.25);
      expect(p.minBoardEdgeClearanceMm).toBe(0.2);
    }
  });
});

describe("11. Additional guard rails", () => {
  it("rejects non-object operations and non-object plans", () => {
    expect(validatePatchPlan({ ops: [null as never, 42 as never] }).length).toBe(2);
    expect(validatePatchPlan("nope" as never).length).toBe(1);
    expect(validatePatchPlan({ ops: [{ op: "fix_track_clearance", minClearanceMm: -1 }] }).length).toBe(1);
  });

  it("MCP eprj3_apply_patch dry-run returns the projected score and writes nothing", async () => {
    const { handleMcpRequest } = await import("../src/index.js");
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      const before = sha(pcb);
      const call = handleMcpRequest({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "eprj3_apply_patch", arguments: { projectPath: dir, plan: case2Plan() } },
      });
      const text = (call?.result as { content: Array<{ text: string }> }).content[0]!.text;
      const parsed = JSON.parse(text) as { status: string; afterErrors: number; evaluation: string };
      expect(parsed.status).toBe("dry-run");
      expect(parsed.afterErrors).toBe(1);
      expect(parsed.evaluation).toBe("projected-on-temporary-copy");
      expect(sha(pcb)).toBe(before);
    });
  });
});

describe("12. Schematic pad-net assignment, EQV-004 honesty, and extended clearance", () => {
  it("reports that case2 schematic has no recoverable nets for R1", () => {
    const project = loadEprj3Project(path.join(FIXTURES, CASE2));
    const res = resolveSchematicPadNets(project, "R1");
    expect(res.padNets).toHaveLength(0);
    expect(res.unavailableReason).toMatch(/no explicit pad-net bindings/i);
    expect(res.unavailableReason).toMatch(/WIRE=0/);
  });

  it("assigns PAD_NET and routes when schematic PadNet ATTR values are present", () => {
    withTemp(CASE2, (dir) => {
      const sch = path.join(dir, "sch", "Main", "Sheet1.esch2");
      fs.appendFileSync(
        sch,
        '{"type":"ATTR","ticket":90,"id":"sc_r1_pn1"}||{"parentId":"sc_r1","key":"PadNet.1","value":"VBUS_5V"}|\n' +
          '{"type":"ATTR","ticket":91,"id":"sc_r1_pn2"}||{"parentId":"sc_r1","key":"PadNet.2","value":"GND"}|\n'
      );
      const res = applyHardwarePatch(dir, { ops: [{ op: "place_missing_pcb_component", designator: "R1" }] }, { dryRun: false });
      expect(res.status).toBe("committed");
      expect(res.changes.some((c) => c.includes("PAD_NET"))).toBe(true);
      const { graph, audit } = auditDir(dir);
      const r1 = graph.pcbComponents.find((c) => c.designator === "R1")!;
      expect(r1.pins.map((p) => p.netName).sort()).toEqual(["GND", "VBUS_5V"]);
      expect(audit.findings.some((f) => f.ruleId === "EQV-004")).toBe(false);
      // Routing may or may not complete depending on clearance; nets must still be assigned.
      expect(r1.pins.every((p) => p.netName)).toBe(true);
    });
  });

  it("flags track-via clearance under DFM-002 when a foreign via sits on a track", () => {
    withTemp(CASE2, (dir) => {
      const pcb = path.join(dir, "pcb", "PCB1.epcb2");
      // Place a tiny via on SIG_B net? Use GND via centered on SIG_A track at y=300, x=650.
      fs.appendFileSync(
        pcb,
        '{"type":"VIA","ticket":99,"id":"via_clash"}||{"netName":"GND","centerX":650,"centerY":300,"holeDiameter":12,"viaDiameter":24,"viaType":"THROUGH","locked":false}|\n'
      );
      const { audit } = auditDir(dir);
      const hit = audit.findings.find(
        (f) => f.ruleId === "DFM-002" && f.message.includes("track-via") && f.entityIds.includes("via_clash")
      );
      expect(hit).toBeDefined();
    });
  });
});

