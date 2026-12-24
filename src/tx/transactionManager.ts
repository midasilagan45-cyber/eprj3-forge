import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFullAudit } from "../audit/auditEngine.js";
import { selectJlcProfile } from "../audit/jlcCapabilities.js";
import { buildSemanticGraph } from "../graph/semanticGraph.js";
import { resolveSchematicPadNets } from "../graph/schPadNets.js";
import { pointToSegmentDistance, segmentToSegmentDistance } from "../graph/spatialIndex.js";
import { MIL_TO_MM, MM_TO_MIL } from "../graph/types.js";
import { formatLogLine, serializeCompactedDocuments } from "../parser/crdtLog.js";
import { loadEprj3Project } from "../parser/projectLoader.js";
import { validatePatchPlan, type PatchPlan } from "../dsl/patchDsl.js";
import type { LoadedEprj3Project, ParsedDocument, ResolvedRecord } from "../parser/types.js";

export interface UnresolvedFinding {
  ruleId: string;
  severity: string;
  message: string;
  suggestion: string;
}

export interface TransactionRecord {
  txId: string;
  timestamp: string;
  description: string;
  projectDir: string;
  modifiedFiles: string[];
  appendedLines: number;
  beforeScore: number;
  /** Dry-run: projected score of the patched project evaluated on a temporary copy. Apply: verified score re-audited from disk. */
  afterScore: number;
  beforeErrors: number;
  afterErrors: number;
  beforeWarnings: number;
  afterWarnings: number;
  /** Explains what afterScore/afterErrors mean for this status. */
  evaluation: "projected-on-temporary-copy" | "verified-after-write" | "unchanged-nothing-written";
  status: "dry-run" | "committed" | "rolled-back" | "auto-rolled-back" | "rejected";
  changes: string[];
  warnings: string[];
  /** Error/warning findings that remain after the (projected or verified) patch, with the audit's remediation suggestion. */
  unresolved: UnresolvedFinding[];
}

export interface ApplyOptions {
  dryRun?: boolean;
  profileId?: string;
  autoRollbackOnRegression?: boolean;
}

function txRootDir(projectDir: string): string {
  return path.join(projectDir, ".eprj3-forge-tx");
}

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function numOf(v: unknown, d = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}

interface WorkTrack {
  id: string;
  net: string;
  layerId: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  locked: boolean;
  data: Record<string, unknown>;
}

interface WorkVia {
  id: string;
  net: string;
  x: number;
  y: number;
  dia: number;
}

interface WorkComp {
  id: string;
  designator: string;
  x: number;
  y: number;
  layerId: number;
}

/** Mutable view of the PCB document that reflects appends planned earlier in the same patch. */
class PcbWorkState {
  records = new Map<string, ResolvedRecord>();
  appendedDocs: string[] = [];
  constructor(readonly doc: ParsedDocument) {
    for (const [k, r] of doc.records) this.records.set(k, { ...r, data: { ...r.data } });
  }
  set(type: string, id: string, data: Record<string, unknown>): void {
    const key = type + "::" + id;
    const prev = this.records.get(key);
    this.records.set(key, {
      type,
      id,
      ticket: prev?.ticket ?? 0,
      client: prev?.client ?? "",
      data,
      lineNumber: prev?.lineNumber ?? Number.MAX_SAFE_INTEGER,
    });
  }
  tracks(): WorkTrack[] {
    const out: WorkTrack[] = [];
    for (const r of this.records.values()) {
      if (r.type !== "LINE") continue;
      out.push({
        id: r.id,
        net: String(r.data["netName"] ?? "").trim(),
        layerId: numOf(r.data["layerId"], 1),
        x1: numOf(r.data["startX"]),
        y1: numOf(r.data["startY"]),
        x2: numOf(r.data["endX"]),
        y2: numOf(r.data["endY"]),
        width: numOf(r.data["width"], 10),
        locked: Boolean(r.data["locked"]),
        data: r.data,
      });
    }
    return out;
  }
  vias(): WorkVia[] {
    const out: WorkVia[] = [];
    for (const r of this.records.values()) {
      if (r.type !== "VIA") continue;
      out.push({
        id: r.id,
        net: String(r.data["netName"] ?? "").trim(),
        x: numOf(r.data["centerX"] ?? r.data["x"]),
        y: numOf(r.data["centerY"] ?? r.data["y"]),
        dia: numOf(r.data["viaDiameter"] ?? r.data["diameter"], 24),
      });
    }
    return out;
  }
}

function attrsByParent(records: Iterable<ResolvedRecord>): Map<string, Record<string, string>> {
  const m = new Map<string, Record<string, string>>();
  for (const r of records) {
    if (r.type !== "ATTR") continue;
    const p = r.data["parentId"];
    const k = r.data["key"];
    if (typeof p !== "string" || typeof k !== "string") continue;
    const v = r.data["value"];
    if (!m.has(p)) m.set(p, {});
    if (v !== null && v !== undefined) m.get(p)![k] = String(v);
  }
  return m;
}

/** Raw text of one embedded document (DOCHEAD line through the line before the next DOCHEAD), verbatim. */
function extractRawDocument(absFile: string, docType: string, uuid: string): string | null {
  const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const isHead = l.startsWith('{"type":"DOCHEAD"}');
    if (start < 0) {
      if (isHead && l.includes('"docType":"' + docType + '"') && l.includes('"uuid":"' + uuid + '"')) start = i;
      continue;
    }
    if (isHead) return lines.slice(start, i).join("\n") + "\n";
  }
  return start >= 0 ? lines.slice(start).join("\n").replace(/\n*$/, "\n") : null;
}

function auditProject(projectPath: string, profileId?: string) {
  const project = loadEprj3Project(projectPath);
  const { graph, spatialIndex } = buildSemanticGraph(project);
  return { project, graph, audit: runFullAudit(project, graph, spatialIndex, { profileId }) };
}

function unresolvedOf(audit: ReturnType<typeof runFullAudit>): UnresolvedFinding[] {
  return audit.findings
    .filter((f) => f.severity !== "info")
    .map((f) => ({ ruleId: f.ruleId, severity: f.severity, message: f.message, suggestion: f.suggestion }));
}

function appendToContent(original: string, lines: string[]): string {
  if (lines.length === 0) return original;
  const sep = original.length === 0 || original.endsWith("\n") ? "" : "\n";
  return original + sep + lines.join("\n") + "\n";
}

/**
 * Execute a transactional hardware patch against an .eprj3 project:
 * 1. Validate DSL plan
 * 2. Compute exact CRDT log appends with monotonic tickets
 * 3. Dry-run: write the patched file into a temporary copy of the project and audit that copy
 *    (the real project is never touched), reporting the projected score.
 *    Apply: snapshot -> write -> re-audit from disk -> auto-rollback if regressed.
 */
export function applyHardwarePatch(projectPath: string, plan: PatchPlan, options: ApplyOptions = {}): TransactionRecord {
  const project = loadEprj3Project(projectPath);
  const { graph: beforeGraph, spatialIndex: beforeSpatial } = buildSemanticGraph(project);
  const beforeAudit = runFullAudit(project, beforeGraph, beforeSpatial, { profileId: options.profileId });

  const txId = "tx-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex");
  const timestamp = new Date().toISOString();
  const description = plan?.description ?? "Patch (" + (plan?.ops?.length ?? 0) + " ops)";

  const base = {
    txId,
    timestamp,
    description,
    projectDir: project.rootDir,
    beforeScore: beforeAudit.score,
    beforeErrors: beforeAudit.summary.errors,
    beforeWarnings: beforeAudit.summary.warnings,
  };

  const reject = (warnings: string[]): TransactionRecord => ({
    ...base,
    modifiedFiles: [],
    appendedLines: 0,
    afterScore: beforeAudit.score,
    afterErrors: beforeAudit.summary.errors,
    afterWarnings: beforeAudit.summary.warnings,
    evaluation: "unchanged-nothing-written",
    status: "rejected",
    changes: [],
    warnings,
    unresolved: unresolvedOf(beforeAudit),
  });

  const validation = validatePatchPlan(plan);
  if (validation.length > 0) {
    return reject(validation.map((v) => "[op#" + v.opIndex + " " + v.op + "] " + v.message));
  }

  const pcbDoc = project.pcbs[0];
  if (!pcbDoc) return reject(["Project contains no PCB document (.epcb2) to patch."]);

  const pcbAbsPath = path.join(project.rootDir, pcbDoc.sourceFile);
  let nextTicket = pcbDoc.maxTicket + 1;
  const appends: string[] = [];
  const changes: string[] = [];
  const warnings: string[] = [];
  const work = new PcbWorkState(pcbDoc);
  const profile = selectJlcProfile(beforeGraph.copperLayerCount, beforeGraph.designRules.copperThicknessOz, options.profileId);

  const emit = (type: string, id: string, data: Record<string, unknown>) => {
    appends.push(formatLogLine({ type, ticket: nextTicket++, id }, data));
    work.set(type, id, data);
  };

  const pcbAttrs = () => attrsByParent(work.records.values());
  const pcbComponents = (): WorkComp[] => {
    const attrs = pcbAttrs();
    const out: WorkComp[] = [];
    for (const r of work.records.values()) {
      if (r.type !== "COMPONENT") continue;
      const compAttrs = (r.data["attrs"] as Record<string, unknown> | undefined) ?? {};
      const designator = attrs.get(r.id)?.["Designator"] ?? String(compAttrs["Designator"] ?? "");
      out.push({ id: r.id, designator, x: numOf(r.data["x"]), y: numOf(r.data["y"]), layerId: numOf(r.data["layerId"], 1) });
    }
    return out;
  };

  for (const op of plan.ops) {
    if (op.op === "widen_net_tracks") {
      const targetMil = round4(op.minWidthMm * MM_TO_MIL);
      let count = 0;
      for (const t of work.tracks()) {
        if (t.net !== op.net) continue;
        if (t.width >= targetMil - 1e-3) continue;
        if (t.locked && !op.forceLocked) {
          warnings.push("Skipped locked track " + t.id + " on net " + op.net);
          continue;
        }
        emit("LINE", t.id, { ...t.data, width: targetMil });
        count++;
      }
      changes.push("Widened " + count + " track(s) on net '" + op.net + "' to " + op.minWidthMm + "mm (" + targetMil.toFixed(2) + "mil)");
    } else if (op.op === "widen_all_undersized_tracks") {
      const targetMil = round4(op.minWidthMm * MM_TO_MIL);
      let count = 0;
      for (const t of work.tracks()) {
        if (t.width >= targetMil - 1e-3) continue;
        if (t.locked && !op.forceLocked) {
          warnings.push("Skipped locked track " + t.id);
          continue;
        }
        emit("LINE", t.id, { ...t.data, width: targetMil });
        count++;
      }
      changes.push("Widened " + count + " undersized track(s) globally to >= " + op.minWidthMm + "mm");
    } else if (op.op === "fix_pour_islands") {
      let count = 0;
      for (const rec of Array.from(work.records.values())) {
        if (rec.type !== "POUR") continue;
        if (Boolean(rec.data["keepIsland"]) === op.keepIsland) continue;
        emit("POUR", rec.id, { ...rec.data, keepIsland: op.keepIsland });
        count++;
      }
      changes.push("Updated keepIsland=" + op.keepIsland + " on " + count + " copper pour(s)");
    } else if (op.op === "set_component_attr") {
      const comp = pcbComponents().find((c) => c.designator === op.designator);
      if (!comp) {
        warnings.push("Component '" + op.designator + "' not found on PCB");
        continue;
      }
      let existingAttr: ResolvedRecord | null = null;
      for (const rec of work.records.values()) {
        if (rec.type === "ATTR" && rec.data["parentId"] === comp.id && rec.data["key"] === op.key) {
          existingAttr = rec;
          break;
        }
      }
      if (existingAttr) {
        emit("ATTR", existingAttr.id, { ...existingAttr.data, value: op.value });
      } else {
        const newId = comp.id + crypto.randomBytes(2).toString("hex");
        emit("ATTR", newId, {
          partitionId: "",
          groupID: 0,
          parentId: comp.id,
          layerId: 3,
          x: null,
          y: null,
          key: op.key,
          value: op.value,
          keyVisible: false,
          valueVisible: false,
          fontFamily: "default",
          fontSize: 45,
          strokeWidth: 6,
          bold: 0,
          italic: 0,
          origin: "LEFT_BOTTOM",
          angle: 0,
          reverse: false,
          expansion: 0,
          mirror: false,
          locked: false,
          zIndex: 20,
        });
      }
      changes.push("Set " + op.designator + "[" + op.key + "] = '" + op.value + "'");
    } else if (op.op === "move_component") {
      const comp = pcbComponents().find((c) => c.designator === op.designator);
      if (!comp) {
        warnings.push("Component '" + op.designator + "' not found on PCB");
        continue;
      }
      const rec = work.records.get("COMPONENT::" + comp.id);
      if (!rec) continue;
      if (rec.data["locked"] && !op.forceLocked) {
        warnings.push("Refused to move locked component '" + op.designator + "' (pass forceLocked: true to override)");
        continue;
      }
      emit("COMPONENT", comp.id, {
        ...rec.data,
        x: op.xMil,
        y: op.yMil,
        ...(op.angle !== undefined ? { angle: op.angle } : {}),
      });
      changes.push("Moved " + op.designator + " to (" + op.xMil + ", " + op.yMil + ") mil");
    } else if (op.op === "add_via") {
      const holeMil = round4(op.holeMm * MM_TO_MIL);
      const diaMil = round4(op.diameterMm * MM_TO_MIL);
      const id = crypto.randomBytes(8).toString("hex");
      emit("VIA", id, {
        partitionId: "",
        groupId: 0,
        netName: op.net,
        centerX: op.xMil,
        centerY: op.yMil,
        holeDiameter: holeMil,
        viaDiameter: diaMil,
        viaType: "THROUGH",
        locked: false,
        zIndex: 0,
      });
      changes.push("Added via " + id + " on net '" + op.net + "' at (" + op.xMil + ", " + op.yMil + ") mil (" + op.holeMm + "/" + op.diameterMm + "mm)");
    } else if (op.op === "fix_undersized_vias") {
      const minHoleMil = round4(op.minHoleMm * MM_TO_MIL);
      const minDiaMil = round4(op.minDiameterMm * MM_TO_MIL);
      let count = 0;
      for (const rec of Array.from(work.records.values())) {
        if (rec.type !== "VIA") continue;
        const curHole = numOf(rec.data["holeDiameter"], 12);
        const curDia = numOf(rec.data["viaDiameter"], 24);
        const ring = (curDia - curHole) / 2;
        const minRingMil = profile.minAnnularRingMm * MM_TO_MIL;
        if (curHole >= minHoleMil - 1e-3 && curDia >= minDiaMil - 1e-3 && ring >= minRingMil - 1e-3) continue;
        const hole = Math.max(curHole, minHoleMil);
        const dia = Math.max(curDia, minDiaMil, hole + 2 * minRingMil);
        emit("VIA", rec.id, { ...rec.data, holeDiameter: hole, viaDiameter: round4(dia) });
        count++;
      }
      changes.push("Upgraded " + count + " undersized via(s) to >= " + op.minHoleMm + "mm hole / " + op.minDiameterMm + "mm diameter");
    } else if (op.op === "fix_track_clearance") {
      const res = fixTrackClearance(work, beforeGraph.boardOutline, profile.minClearanceMm, profile.minBoardEdgeClearanceMm, op);
      changes.push(...res.changes);
      for (const mv of res.moves) emit("LINE", mv.id, mv.data);
      warnings.push(...res.warnings);
    } else if (op.op === "place_missing_pcb_component") {
      const res = placeMissingComponent(project, work, beforeGraph, pcbComponents(), op, profile.minBoardEdgeClearanceMm);
      if (res.libraryDoc) work.appendedDocs.push(res.libraryDoc);
      for (const rec of res.records) emit(rec.type, rec.id, rec.data);
      changes.push(...res.changes);
      warnings.push(...res.warnings);
    }
  }

  const allAppends = [...appends, ...work.appendedDocs.flatMap((d) => d.replace(/\n$/, "").split("\n"))];
  const pcbRel = pcbDoc.sourceFile;

  // Evaluate the patched project on a temporary copy (used for dry-run projection).
  const evaluateOnCopy = (): ReturnType<typeof runFullAudit> => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eprj3-forge-dry-"));
    try {
      const copyRoot = path.join(tmp, "project");
      fs.cpSync(project.rootDir, copyRoot, { recursive: true, filter: (src) => path.basename(src) !== ".eprj3-forge-tx" });
      const target = path.join(copyRoot, pcbRel);
      const orig = fs.readFileSync(target, "utf8");
      fs.writeFileSync(target, appendToContent(orig, allAppends), "utf8");
      return auditProject(copyRoot, options.profileId).audit;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  if (options.dryRun) {
    const projected = evaluateOnCopy();
    return {
      ...base,
      modifiedFiles: allAppends.length > 0 ? [pcbRel] : [],
      appendedLines: allAppends.length,
      afterScore: projected.score,
      afterErrors: projected.summary.errors,
      afterWarnings: projected.summary.warnings,
      evaluation: "projected-on-temporary-copy",
      status: "dry-run",
      changes,
      warnings,
      unresolved: unresolvedOf(projected),
    };
  }

  const originalBytes = fs.readFileSync(pcbAbsPath);
  const snapDir = path.join(txRootDir(project.rootDir), txId);
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, "backup.epcb2"), originalBytes);
  const meta = {
    txId,
    timestamp,
    description,
    targetRelPath: pcbRel,
    originalSha256: sha256(originalBytes),
    appendedLines: allAppends.length,
    changes,
  };
  fs.writeFileSync(path.join(snapDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

  if (allAppends.length > 0) {
    fs.writeFileSync(pcbAbsPath, appendToContent(originalBytes.toString("utf8"), allAppends), "utf8");
  }

  const after = auditProject(project.rootDir, options.profileId);
  const regressed =
    after.project.parseErrors.length > project.parseErrors.length || after.audit.summary.errors > beforeAudit.summary.errors;

  if (options.autoRollbackOnRegression && regressed) {
    fs.writeFileSync(pcbAbsPath, originalBytes);
    warnings.push(
      "Auto-rolled back " + txId + ": errors increased from " + beforeAudit.summary.errors + " to " + after.audit.summary.errors +
        " (or new CRDT parse errors appeared)"
    );
    return {
      ...base,
      modifiedFiles: [pcbRel],
      appendedLines: allAppends.length,
      afterScore: beforeAudit.score,
      afterErrors: beforeAudit.summary.errors,
      afterWarnings: beforeAudit.summary.warnings,
      evaluation: "unchanged-nothing-written",
      status: "auto-rolled-back",
      changes,
      warnings,
      unresolved: unresolvedOf(beforeAudit),
    };
  }

  return {
    ...base,
    modifiedFiles: allAppends.length > 0 ? [pcbRel] : [],
    appendedLines: allAppends.length,
    afterScore: after.audit.score,
    afterErrors: after.audit.summary.errors,
    afterWarnings: after.audit.summary.warnings,
    evaluation: "verified-after-write",
    status: "committed",
    changes,
    warnings,
    unresolved: unresolvedOf(after.audit),
  };
}

interface ClearanceOp {
  netA?: string;
  netB?: string;
  minClearanceMm?: number;
  marginMm?: number;
  forceLocked?: boolean;
}

/**
 * Resolve track-to-track clearance violations by translating one axis-aligned track of each
 * violating pair perpendicular to itself, trying the smallest shift first and both directions.
 * A candidate is accepted only if the moved track keeps the required clearance to every other
 * different-net track and via on its layer (including same-net exclusions as in the audit) and
 * stays inside the board edge clearance. Non-axis-aligned tracks are reported, not moved.
 */
function fixTrackClearance(
  work: PcbWorkState,
  outline: { found: boolean; bboxMil: { minX: number; minY: number; maxX: number; maxY: number } },
  profileClearanceMm: number,
  edgeClearanceMm: number,
  op: ClearanceOp
): { changes: string[]; warnings: string[]; moves: Array<{ id: string; data: Record<string, unknown> }> } {
  const changes: string[] = [];
  const warnings: string[] = [];
  const moves: Array<{ id: string; data: Record<string, unknown> }> = [];
  const reqMm = Math.max(profileClearanceMm, op.minClearanceMm ?? 0);
  const reqMil = reqMm * MM_TO_MIL;
  const marginMil = (op.marginMm ?? 0.025) * MM_TO_MIL;
  const edgeMil = edgeClearanceMm * MM_TO_MIL;
  const tol = 0.05;

  const gapMil = (a: WorkTrack, b: WorkTrack) =>
    segmentToSegmentDistance(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - a.width / 2 - b.width / 2;

  const inScope = (a: WorkTrack, b: WorkTrack) => {
    if (!op.netA && !op.netB) return true;
    const pair = new Set([a.net, b.net]);
    if (op.netA && op.netB) return pair.has(op.netA) && pair.has(op.netB);
    return pair.has((op.netA ?? op.netB)!);
  };

  const violatesOthers = (cand: WorkTrack): string | null => {
    for (const o of work.tracks()) {
      if (o.id === cand.id || o.layerId !== cand.layerId) continue;
      if (cand.net && o.net && cand.net === o.net) continue;
      if (gapMil(cand, o) < reqMil - tol) return "track " + o.id + " (" + (o.net || "no net") + ")";
    }
    for (const v of work.vias()) {
      if (cand.net && v.net && cand.net === v.net) continue;
      const d = segmentToSegmentDistance(cand.x1, cand.y1, cand.x2, cand.y2, v.x, v.y, v.x, v.y) - cand.width / 2 - v.dia / 2;
      if (d < reqMil - tol) return "via " + v.id + " (" + (v.net || "no net") + ")";
    }
    if (outline.found) {
      const bb = outline.bboxMil;
      const half = cand.width / 2;
      const minX = Math.min(cand.x1, cand.x2) - half;
      const maxX = Math.max(cand.x1, cand.x2) + half;
      const minY = Math.min(cand.y1, cand.y2) - half;
      const maxY = Math.max(cand.y1, cand.y2) + half;
      if (minX < bb.minX + edgeMil || maxX > bb.maxX - edgeMil || minY < bb.minY + edgeMil || maxY > bb.maxY - edgeMil) {
        return "board edge clearance";
      }
    }
    return null;
  };

  let fixed = 0;
  for (let iter = 0; iter < 50; iter++) {
    const tracks = work.tracks();
    let pair: [WorkTrack, WorkTrack] | null = null;
    for (let i = 0; i < tracks.length && !pair; i++) {
      for (let j = i + 1; j < tracks.length; j++) {
        const a = tracks[i]!;
        const b = tracks[j]!;
        if (a.layerId !== b.layerId) continue;
        if (a.net && b.net && a.net === b.net) continue;
        if (!inScope(a, b)) continue;
        if (gapMil(a, b) < reqMil - tol) {
          pair = [a, b];
          break;
        }
      }
    }
    if (!pair) break;
    const [a, b] = pair;
    const before = gapMil(a, b);
    const candidates = [b, a].filter((t) => !t.locked || op.forceLocked);
    let done = false;
    for (const t of candidates) {
      const horizontal = Math.abs(t.y1 - t.y2) < 1e-6;
      const vertical = Math.abs(t.x1 - t.x2) < 1e-6;
      if (!horizontal && !vertical) continue;
      const other = t === a ? b : a;
      const need = reqMil + marginMil - before;
      const step = 0.5; // mil search granularity
      for (let shift = Math.ceil(need / step) * step; shift <= Math.ceil(need / step) * step + 400 && !done; shift += step) {
        // Prefer moving away from the other track first.
        const away = horizontal ? (t.y1 >= other.y1 ? 1 : -1) : t.x1 >= other.x1 ? 1 : -1;
        for (const dir of [away, -away]) {
          const cand: WorkTrack = horizontal
            ? { ...t, y1: t.y1 + dir * shift, y2: t.y2 + dir * shift }
            : { ...t, x1: t.x1 + dir * shift, x2: t.x2 + dir * shift };
          const conflict = violatesOthers(cand);
          if (conflict) continue;
          const data = horizontal
            ? { ...t.data, startY: round4(cand.y1), endY: round4(cand.y2) }
            : { ...t.data, startX: round4(cand.x1), endX: round4(cand.x2) };
          work.set("LINE", t.id, data);
          moves.push({ id: t.id, data });
          const after = gapMil(cand, other);
          changes.push(
            "Moved track " + t.id + " (" + (t.net || "no net") + ") by " + (dir * shift).toFixed(1) + " mil along " +
              (horizontal ? "Y" : "X") + " to clear " + other.id + " (" + (other.net || "no net") + "): gap " +
              (before * MIL_TO_MM).toFixed(3) + "mm -> " + (after * MIL_TO_MM).toFixed(3) + "mm (required " + reqMm + "mm)"
          );
          fixed++;
          done = true;
          break;
        }
      }
      if (done) break;
    }
    if (!done) {
      warnings.push(
        "Could not safely resolve clearance between " + a.id + " (" + (a.net || "no net") + ") and " + b.id + " (" +
          (b.net || "no net") + "): gap " + (before * MIL_TO_MM).toFixed(3) + "mm < " + reqMm +
          "mm and no collision-free axis-aligned shift exists. Reroute manually in EasyEDA Pro."
      );
      break;
    }
  }
  if (fixed === 0 && warnings.length === 0) changes.push("No track clearance violations found for the requested scope");
  return { changes, warnings, moves };
}

interface PlaceOp {
  designator: string;
  xMil?: number;
  yMil?: number;
  angle?: number;
}

/**
 * Place a schematic component that is missing on the PCB, but only when this can be done
 * validly in the .eprj3 format:
 * - the designator exists exactly once in the schematic and not on the PCB;
 * - the schematic component carries a Unique ID (the SCH<->PCB linkage key);
 * - its footprint resolves to a FOOTPRINT library document embedded in the project, which is
 *   copied verbatim into the PCB file when the PCB file does not already embed it.
 * The new instance reuses the Unique ID, device and footprint of the schematic component.
 * When schematic pad nets are explicitly present, PAD_NET records are written and a DRC-safe
 * stub route to existing same-net copper is attempted. Otherwise the part is placed unrouted
 * and the audit reports EQV-004 (not a silent PASS).
 */
function placeMissingComponent(
  project: LoadedEprj3Project,
  work: PcbWorkState,
  graph: ReturnType<typeof buildSemanticGraph>["graph"],
  pcbComps: WorkComp[],
  op: PlaceOp,
  edgeClearanceMm: number
): { records: Array<{ type: string; id: string; data: Record<string, unknown> }>; libraryDoc: string | null; changes: string[]; warnings: string[] } {
  const records: Array<{ type: string; id: string; data: Record<string, unknown> }> = [];
  const changes: string[] = [];
  const warnings: string[] = [];
  const fail = (msg: string) => {
    warnings.push("place_missing_pcb_component " + op.designator + ": " + msg);
    return { records, libraryDoc: null, changes, warnings };
  };

  const schMatches = graph.schComponents.filter((c) => c.designator === op.designator);
  if (schMatches.length === 0) return fail("designator not found in schematic");
  if (schMatches.length > 1) return fail("designator is duplicated in schematic; fix EQV-002 first");
  if (pcbComps.some((c) => c.designator === op.designator)) return fail("already present on PCB; nothing to place");
  const sch = schMatches[0]!;

  const schDoc = project.schPages.find((d) => d.sourceFile === sch.sourceDoc && d.records.has("COMPONENT::" + sch.id));
  if (!schDoc) return fail("schematic document not found");
  const schChild = attrsByParent(schDoc.records.values()).get(sch.id) ?? {};
  const schRec = schDoc.records.get("COMPONENT::" + sch.id)!;
  const schCompAttrs = (schRec.data["attrs"] as Record<string, unknown> | undefined) ?? {};
  const uniqueId = (typeof schCompAttrs["Unique ID"] === "string" && schCompAttrs["Unique ID"]) || schChild["Unique ID"] || "";
  if (!uniqueId) return fail("schematic component has no Unique ID, so the PCB instance could not be linked to it");

  let fpRef = sch.footprintUuid || schChild["Footprint"] || "";
  const devUuid = sch.deviceUuid || schChild["Device"] || "";
  if (!fpRef && devUuid) {
    const dev = project.devices.find((d) => d.head.uuid === devUuid);
    const meta = dev?.records.get("META::META");
    const a = meta?.data["attributes"] as Record<string, unknown> | undefined;
    if (a && typeof a["Footprint"] === "string") fpRef = a["Footprint"];
  }
  if (!fpRef) return fail("schematic component has no footprint assigned");

  const fpDoc =
    project.footprints.find((d) => d.head.uuid === fpRef) ??
    project.footprints.find((d) => {
      const meta = d.records.get("META::META");
      return meta && String(meta.data["title"] ?? "") === fpRef;
    });
  if (!fpDoc) {
    return fail(
      "footprint '" + fpRef + "' is not embedded in the project, so a valid PCB instance with pads cannot be created; " +
        "use EasyEDA Pro 'Update/Convert Schematic to PCB' instead"
    );
  }
  const fpPads = Array.from(fpDoc.records.values()).filter((r) => r.type === "PAD");
  if (fpPads.length === 0) return fail("embedded footprint '" + fpRef + "' has no pads");

  let libraryDoc: string | null = null;
  const pcbFile = project.files.find((f) => f.relativePath === work.doc.sourceFile);
  const embeddedInPcb = pcbFile?.documents.some((d) => d.head.docType === "FOOTPRINT" && d.head.uuid === fpDoc.head.uuid) ?? false;
  if (!embeddedInPcb) {
    const raw = extractRawDocument(path.join(project.rootDir, fpDoc.sourceFile), "FOOTPRINT", fpDoc.head.uuid);
    if (!raw) return fail("could not read embedded footprint source");
    libraryDoc = raw;
  }

  // Footprint courtyard/extent from pad geometry.
  let ext = 0;
  for (const p of fpPads) {
    const dp = (p.data["defaultPad"] as Record<string, unknown> | undefined) ?? {};
    const r = Math.hypot(numOf(p.data["centerX"]), numOf(p.data["centerY"])) + Math.max(numOf(dp["width"], 40), numOf(dp["height"], 40)) / 2;
    ext = Math.max(ext, r);
  }
  ext = Math.max(ext, 20);

  const outline = graph.boardOutline;
  const edgeMil = edgeClearanceMm * MM_TO_MIL;
  const tracks = work.tracks();
  const vias = work.vias();
  const clearanceMil = 8; // 0.2mm placement spacing to foreign copper / other parts

  const conflictAt = (x: number, y: number): string | null => {
    if (outline.found) {
      const bb = outline.bboxMil;
      if (x - ext < bb.minX + edgeMil || x + ext > bb.maxX - edgeMil || y - ext < bb.minY + edgeMil || y + ext > bb.maxY - edgeMil) {
        return "outside board edge clearance";
      }
    }
    for (const c of pcbComps) {
      if (Math.hypot(c.x - x, c.y - y) < ext + 40 + clearanceMil) return "overlaps component " + c.designator;
    }
    for (const t of tracks) {
      const d = segmentToSegmentDistance(t.x1, t.y1, t.x2, t.y2, x, y, x, y) - t.width / 2;
      if (d < ext + clearanceMil) return "overlaps track " + t.id;
    }
    for (const v of vias) {
      if (Math.hypot(v.x - x, v.y - y) - v.dia / 2 < ext + clearanceMil) return "overlaps via " + v.id;
    }
    return null;
  };

  let pos: { x: number; y: number } | null = null;
  if (op.xMil !== undefined && op.yMil !== undefined) {
    const c = conflictAt(op.xMil, op.yMil);
    if (c) return fail("requested position (" + op.xMil + ", " + op.yMil + ") mil " + c);
    pos = { x: op.xMil, y: op.yMil };
  } else if (outline.found) {
    const bb = outline.bboxMil;
    outer: for (let y = bb.maxY - ext - edgeMil - 20; y >= bb.minY + ext + edgeMil; y -= 25) {
      for (let x = bb.minX + ext + edgeMil + 20; x <= bb.maxX - ext - edgeMil; x += 25) {
        if (!conflictAt(x, y)) {
          pos = { x: round4(x), y: round4(y) };
          break outer;
        }
      }
    }
    if (!pos) return fail("no free placement area found inside the board outline");
  } else {
    return fail("board outline missing; specify xMil/yMil explicitly");
  }

  const schNets = resolveSchematicPadNets(project, op.designator);
  if (schNets.padNets.length === 0) {
    warnings.push(
      "place_missing_pcb_component " + op.designator + ": schematic connectivity unavailable — " +
        (schNets.unavailableReason ?? "no pad nets") +
        "; placing unrouted. Audit will report EQV-004 until PAD_NET records exist."
    );
  }

  const compId = crypto.randomBytes(8).toString("hex");
  const layerId = 1;
  const angle = op.angle ?? 0;
  const deviceName = typeof schCompAttrs["DeviceName"] === "string" ? schCompAttrs["DeviceName"] : JSON.stringify({ name: sch.deviceName, source: "", uuid: devUuid });
  records.push({
    type: "COMPONENT",
    id: compId,
    data: {
      partitionId: "",
      groupId: 0,
      layerId,
      x: pos.x,
      y: pos.y,
      angle,
      attrs: { "Reuse Block": "", "Group ID": "", "Channel ID": "", "Unique ID": uniqueId, DeviceName: deviceName },
      locked: false,
      zIndex: -1,
      pinSwap: false,
      pinSwapInfo: {},
      footprintPrimitives: true,
    },
  });
  const attrBase = {
    partitionId: "",
    groupID: 0,
    parentId: compId,
    layerId: 3,
    keyVisible: false,
    fontFamily: "default",
    fontSize: 45,
    strokeWidth: 6,
    bold: 0,
    italic: 0,
    origin: "LEFT_BOTTOM",
    angle,
    reverse: false,
    expansion: 0,
    mirror: false,
    locked: false,
    specialColor: null,
  };
  const attrsToCopy = ["Value", "LCSC Part", "Supplier Part", "Manufacturer", "Manufacturer Part", "Name"];
  records.push({ type: "ATTR", id: compId + "e17", data: { ...attrBase, x: null, y: null, key: "Footprint", value: fpDoc.head.uuid, valueVisible: false, zIndex: 17 } });
  records.push({
    type: "ATTR",
    id: compId + "e18",
    data: { ...attrBase, x: round4(pos.x - ext), y: round4(pos.y - ext - 20), key: "Designator", value: op.designator, valueVisible: true, zIndex: 18 },
  });
  if (devUuid) records.push({ type: "ATTR", id: compId + "e0", data: { ...attrBase, x: null, y: null, key: "Device", value: devUuid, valueVisible: false, zIndex: -1 } });
  let zi = 19;
  for (const k of attrsToCopy) {
    const v = schChild[k] ?? sch.attrs[k];
    if (v === undefined || v === "") continue;
    records.push({ type: "ATTR", id: compId + "a" + zi, data: { ...attrBase, x: null, y: null, key: k, value: v, valueVisible: false, zIndex: zi } });
    zi++;
  }

  // Map footprint pad number → pad element id for PAD_NET ids.
  const padEleByNum = new Map<string, string>();
  for (const p of fpPads) {
    const num = String(p.data["num"] ?? "").trim();
    if (num) padEleByNum.set(num, p.id);
  }

  const rad = (angle * Math.PI) / 180;
  const rot = (x: number, y: number) => ({
    x: pos!.x + x * Math.cos(rad) - y * Math.sin(rad),
    y: pos!.y + x * Math.sin(rad) + y * Math.cos(rad),
  });

  const minTrackClrMil = 8;
  const trackWidthMil = 10;
  const foreignCopperClear = (x1: number, y1: number, x2: number, y2: number, net: string): boolean => {
    for (const t of [...tracks, ...records.filter((r) => r.type === "LINE").map((r) => ({
      id: r.id,
      net: String(r.data["netName"] ?? ""),
      x1: numOf(r.data["startX"]),
      y1: numOf(r.data["startY"]),
      x2: numOf(r.data["endX"]),
      y2: numOf(r.data["endY"]),
      width: numOf(r.data["width"], trackWidthMil),
      layerId: numOf(r.data["layerId"], 1),
    }))]) {
      if (t.net && t.net === net) continue;
      const d = segmentToSegmentDistance(x1, y1, x2, y2, t.x1, t.y1, t.x2, t.y2) - t.width / 2 - trackWidthMil / 2;
      if (d < minTrackClrMil) return false;
    }
    for (const v of vias) {
      if (v.net && v.net === net) continue;
      const d = Math.min(
        pointToSegmentDistance(v.x, v.y, x1, y1, x2, y2),
      ) - v.dia / 2 - trackWidthMil / 2;
      if (d < minTrackClrMil) return false;
    }
    return true;
  };

  const findAnchor = (net: string, fromX: number, fromY: number): { x: number; y: number } | null => {
    let bestX = 0;
    let bestY = 0;
    let bestD = Infinity;
    const consider = (x: number, y: number) => {
      const d = Math.hypot(x - fromX, y - fromY);
      if (d < bestD) {
        bestD = d;
        bestX = x;
        bestY = y;
      }
    };
    for (const t of tracks) {
      if (t.net !== net) continue;
      consider(t.x1, t.y1);
      consider(t.x2, t.y2);
    }
    for (const v of vias) {
      if (v.net !== net) continue;
      consider(v.x, v.y);
    }
    // Existing component pins on this net (approximate at component origin).
    for (const c of graph.pcbComponents) {
      for (const pin of c.pins) {
        if (pin.netName === net) consider(c.x, c.y);
      }
    }
    return Number.isFinite(bestD) ? { x: bestX, y: bestY } : null;
  };

  let assignedNets = 0;
  let routedPads = 0;
  for (const pn of schNets.padNets) {
    const padEleId = padEleByNum.get(pn.padNum);
    if (!padEleId) {
      warnings.push(
        "place_missing_pcb_component " + op.designator + ": schematic pad " + pn.padNum +
          " has net '" + pn.netName + "' but footprint has no matching pad number; skipped"
      );
      continue;
    }
    const padNetId = JSON.stringify(["PAD_NET", compId, pn.padNum, padEleId]);
    records.push({
      type: "PAD_NET",
      id: padNetId,
      data: { partitionId: "", padNet: pn.netName, padLen: null, propagationDelay: null, attrsMap: {} },
    });
    assignedNets++;

    const fpPad = fpPads.find((p) => p.id === padEleId)!;
    const local = rot(numOf(fpPad.data["centerX"]), numOf(fpPad.data["centerY"]));
    const anchor = findAnchor(pn.netName, local.x, local.y);
    if (!anchor) {
      warnings.push(
        "place_missing_pcb_component " + op.designator + ": pad " + pn.padNum + " assigned to '" +
          pn.netName + "' but no existing copper on that net to route to"
      );
      continue;
    }
    // Prefer a single axis-aligned stub: horizontal then vertical, or vertical then horizontal.
    const candidates: Array<Array<{ x1: number; y1: number; x2: number; y2: number }>> = [
      [
        { x1: local.x, y1: local.y, x2: anchor.x, y2: local.y },
        { x1: anchor.x, y1: local.y, x2: anchor.x, y2: anchor.y },
      ],
      [
        { x1: local.x, y1: local.y, x2: local.x, y2: anchor.y },
        { x1: local.x, y1: anchor.y, x2: anchor.x, y2: anchor.y },
      ],
    ];
    // Degenerate: direct if already aligned.
    if (Math.abs(local.x - anchor.x) < 1e-6 || Math.abs(local.y - anchor.y) < 1e-6) {
      candidates.unshift([{ x1: local.x, y1: local.y, x2: anchor.x, y2: anchor.y }]);
    }

    let routed = false;
    for (const segs of candidates) {
      const usable = segs.filter((s) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 0.5);
      if (usable.length === 0) {
        routed = true; // already coincident
        break;
      }
      if (!usable.every((s) => foreignCopperClear(s.x1, s.y1, s.x2, s.y2, pn.netName))) continue;
      for (const s of usable) {
        const id = "trk_" + crypto.randomBytes(4).toString("hex");
        records.push({
          type: "LINE",
          id,
          data: {
            netName: pn.netName,
            layerId: 1,
            startX: round4(s.x1),
            startY: round4(s.y1),
            endX: round4(s.x2),
            endY: round4(s.y2),
            width: trackWidthMil,
            locked: false,
          },
        });
      }
      routed = true;
      routedPads++;
      break;
    }
    if (!routed) {
      warnings.push(
        "place_missing_pcb_component " + op.designator + ": pad " + pn.padNum + " net '" + pn.netName +
          "' assigned but no DRC-safe route to existing copper; left as PAD_NET only (EQV-003 may still apply)"
      );
    }
  }

  const netSummary =
    assignedNets > 0
      ? assignedNets + " PAD_NET(s) from schematic" + (routedPads ? ", routed " + routedPads + " pad(s)" : ", routing incomplete")
      : "unrouted (schematic has no recoverable pad nets)";

  changes.push(
    "Placed missing schematic component " + op.designator + " on PCB at (" + pos.x + ", " + pos.y + ") mil with footprint " +
      fpDoc.head.uuid + " (Unique ID " + uniqueId + ", " + fpPads.length + " pads, " + netSummary + ")" +
      (libraryDoc ? "; embedded footprint library document copied into " + work.doc.sourceFile : "")
  );
  return { records, libraryDoc, changes, warnings };
}

/**
 * Roll back a previously committed transaction by txId. Restores the exact snapshot bytes
 * after verifying the snapshot SHA-256.
 */
export function rollbackTransaction(projectPath: string, txId: string): { ok: boolean; message: string; restoredFile?: string; sha256?: string } {
  const project = loadEprj3Project(projectPath);
  const snapDir = path.join(txRootDir(project.rootDir), txId);
  const metaPath = path.join(snapDir, "meta.json");
  const backupPath = path.join(snapDir, "backup.epcb2");

  if (!fs.existsSync(metaPath) || !fs.existsSync(backupPath)) {
    return { ok: false, message: "Transaction snapshot '" + txId + "' not found." };
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { targetRelPath: string; originalSha256: string };
  const backupBytes = fs.readFileSync(backupPath);
  if (sha256(backupBytes) !== meta.originalSha256) {
    return { ok: false, message: "Snapshot checksum mismatch for '" + txId + "' — refusing unsafe restore." };
  }

  const targetAbs = path.join(project.rootDir, meta.targetRelPath);
  fs.writeFileSync(targetAbs, backupBytes);
  const restored = sha256(fs.readFileSync(targetAbs));
  if (restored !== meta.originalSha256) {
    return { ok: false, message: "Restored file checksum mismatch for '" + txId + "'." };
  }
  return {
    ok: true,
    message: "Successfully rolled back transaction " + txId + " and verified SHA-256 checksum.",
    restoredFile: meta.targetRelPath,
    sha256: restored,
  };
}

export function listTransactions(projectPath: string): Array<{ txId: string; timestamp: string; description: string; appendedLines: number }> {
  const project = loadEprj3Project(projectPath);
  const root = txRootDir(project.rootDir);
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  const out: Array<{ txId: string; timestamp: string; description: string; appendedLines: number }> = [];
  for (const e of entries) {
    const metaPath = path.join(root, e.name, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    const m = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      txId: string;
      timestamp: string;
      description: string;
      appendedLines: number;
    };
    out.push(m);
  }
  return out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

export function compactProjectLogs(projectPath: string, dryRun = true): {
  filesProcessed: number;
  linesBefore: number;
  linesAfter: number;
  savedPercent: number;
  dryRun: boolean;
} {
  const project = loadEprj3Project(projectPath);
  let linesBefore = 0;
  let linesAfter = 0;
  for (const file of project.files) {
    linesBefore += file.totalLines;
    const compacted = serializeCompactedDocuments(file.documents);
    const afterCount = compacted.split("\n").filter((l) => l.trim().length > 0).length;
    linesAfter += afterCount;
    if (!dryRun) {
      fs.writeFileSync(file.absolutePath, compacted, "utf8");
    }
  }
  const savedPercent =
    linesBefore > 0 ? Math.round(((linesBefore - linesAfter) / linesBefore) * 10000) / 100 : 0;
  return {
    filesProcessed: project.files.length,
    linesBefore,
    linesAfter,
    savedPercent,
    dryRun,
  };
}
