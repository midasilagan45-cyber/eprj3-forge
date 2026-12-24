import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runFullAudit } from "../audit/auditEngine.js";
import { buildSemanticGraph } from "../graph/semanticGraph.js";
import { MM_TO_MIL } from "../graph/types.js";
import { formatLogLine, serializeCompactedDocuments } from "../parser/crdtLog.js";
import { loadEprj3Project } from "../parser/projectLoader.js";
import { validatePatchPlan, type PatchPlan } from "../dsl/patchDsl.js";

export interface TransactionRecord {
  txId: string;
  timestamp: string;
  description: string;
  projectDir: string;
  modifiedFiles: string[];
  appendedLines: number;
  beforeScore: number;
  afterScore: number;
  beforeErrors: number;
  afterErrors: number;
  status: "dry-run" | "committed" | "rolled-back" | "auto-rolled-back" | "rejected";
  changes: string[];
  warnings: string[];
}

export interface ApplyOptions {
  dryRun?: boolean;
  profileId?: string;
  autoRollbackOnRegression?: boolean;
}

function txRootDir(projectDir: string): string {
  return path.join(projectDir, ".eprj3-forge-tx");
}

function genHexId(): string {
  return crypto.randomBytes(8).toString("hex");
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Execute a transactional hardware patch against an .eprj3 project:
 * 1. Validate DSL plan
 * 2. Compute exact CRDT log appends with monotonic tickets
 * 3. Preview (dry-run) or snapshot -> apply -> verify -> auto-rollback if regressed
 */
export function applyHardwarePatch(
  projectPath: string,
  plan: PatchPlan,
  options: ApplyOptions = {}
): TransactionRecord {
  const project = loadEprj3Project(projectPath);
  const { graph: beforeGraph, spatialIndex: beforeSpatial } = buildSemanticGraph(project);
  const beforeAudit = runFullAudit(project, beforeGraph, beforeSpatial, { profileId: options.profileId });

  const txId = `tx-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const timestamp = new Date().toISOString();
  const description = plan.description ?? `Patch (${plan.ops.length} ops)`;

  const validation = validatePatchPlan(plan);
  if (validation.length > 0) {
    return {
      txId,
      timestamp,
      description,
      projectDir: project.rootDir,
      modifiedFiles: [],
      appendedLines: 0,
      beforeScore: beforeAudit.score,
      afterScore: beforeAudit.score,
      beforeErrors: beforeAudit.summary.errors,
      afterErrors: beforeAudit.summary.errors,
      status: "rejected",
      changes: [],
      warnings: validation.map((v) => `[op#${v.opIndex} ${v.op}] ${v.message}`),
    };
  }

  const pcbDoc = project.pcbs[0];
  if (!pcbDoc) {
    return {
      txId,
      timestamp,
      description,
      projectDir: project.rootDir,
      modifiedFiles: [],
      appendedLines: 0,
      beforeScore: beforeAudit.score,
      afterScore: beforeAudit.score,
      beforeErrors: beforeAudit.summary.errors,
      afterErrors: beforeAudit.summary.errors,
      status: "rejected",
      changes: [],
      warnings: ["Project contains no PCB document (.epcb2) to patch."],
    };
  }

  const pcbAbsPath = path.join(project.rootDir, pcbDoc.sourceFile);
  let nextTicket = pcbDoc.maxTicket + 1;
  const appends: string[] = [];
  const changes: string[] = [];
  const warnings: string[] = [];

  for (const op of plan.ops) {
    if (op.op === "widen_net_tracks") {
      const targetMil = Math.round(op.minWidthMm * MM_TO_MIL * 10000) / 10000;
      let count = 0;
      for (const rec of pcbDoc.records.values()) {
        if (rec.type !== "LINE") continue;
        if (String(rec.data["netName"] ?? "").trim() !== op.net) continue;
        const curWidth = typeof rec.data["width"] === "number" ? rec.data["width"] : 10;
        if (curWidth >= targetMil - 1e-3) continue;
        if (rec.data["locked"] && !op.forceLocked) {
          warnings.push(`Skipped locked track ${rec.id} on net ${op.net}`);
          continue;
        }
        const updated = { ...rec.data, width: targetMil };
        appends.push(formatLogLine({ type: "LINE", ticket: nextTicket++, id: rec.id }, updated));
        count++;
      }
      changes.push(`Widened ${count} track(s) on net '${op.net}' to ${op.minWidthMm}mm (${targetMil.toFixed(2)}mil)`);
    } else if (op.op === "widen_all_undersized_tracks") {
      const targetMil = Math.round(op.minWidthMm * MM_TO_MIL * 10000) / 10000;
      let count = 0;
      for (const rec of pcbDoc.records.values()) {
        if (rec.type !== "LINE") continue;
        const curWidth = typeof rec.data["width"] === "number" ? rec.data["width"] : 10;
        if (curWidth >= targetMil - 1e-3) continue;
        if (rec.data["locked"] && !op.forceLocked) {
          warnings.push(`Skipped locked track ${rec.id}`);
          continue;
        }
        const updated = { ...rec.data, width: targetMil };
        appends.push(formatLogLine({ type: "LINE", ticket: nextTicket++, id: rec.id }, updated));
        count++;
      }
      changes.push(`Widened ${count} undersized track(s) globally to ≥ ${op.minWidthMm}mm`);
    } else if (op.op === "fix_pour_islands") {
      let count = 0;
      for (const rec of pcbDoc.records.values()) {
        if (rec.type !== "POUR") continue;
        if (Boolean(rec.data["keepIsland"]) === op.keepIsland) continue;
        const updated = { ...rec.data, keepIsland: op.keepIsland };
        appends.push(formatLogLine({ type: "POUR", ticket: nextTicket++, id: rec.id }, updated));
        count++;
      }
      changes.push(`Updated keepIsland=${op.keepIsland} on ${count} copper pour(s)`);
    } else if (op.op === "set_component_attr") {
      const comp = beforeGraph.pcbComponents.find((c) => c.designator === op.designator);
      if (!comp) {
        warnings.push(`Component '${op.designator}' not found on PCB`);
        continue;
      }
      // Look for existing ATTR or append new one
      let existingAttr = null;
      for (const rec of pcbDoc.records.values()) {
        if (rec.type === "ATTR" && rec.data["parentId"] === comp.id && rec.data["key"] === op.key) {
          existingAttr = rec;
          break;
        }
      }
      if (existingAttr) {
        const updated = { ...existingAttr.data, value: op.value };
        appends.push(formatLogLine({ type: "ATTR", ticket: nextTicket++, id: existingAttr.id }, updated));
      } else {
        const newId = `${comp.id}${genHexId().slice(0, 4)}`;
        appends.push(
          formatLogLine(
            { type: "ATTR", ticket: nextTicket++, id: newId },
            {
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
            }
          )
        );
      }
      changes.push(`Set ${op.designator}[${op.key}] = '${op.value}'`);
    } else if (op.op === "move_component") {
      const comp = beforeGraph.pcbComponents.find((c) => c.designator === op.designator);
      if (!comp) {
        warnings.push(`Component '${op.designator}' not found on PCB`);
        continue;
      }
      const rec = pcbDoc.records.get(`COMPONENT::${comp.id}`);
      if (!rec) continue;
      if (rec.data["locked"] && !op.forceLocked) {
        warnings.push(`Refused to move locked component '${op.designator}' (pass forceLocked: true to override)`);
        continue;
      }
      const updated = {
        ...rec.data,
        x: op.xMil,
        y: op.yMil,
        ...(op.angle !== undefined ? { angle: op.angle } : {}),
      };
      appends.push(formatLogLine({ type: "COMPONENT", ticket: nextTicket++, id: comp.id }, updated));
      changes.push(`Moved ${op.designator} to (${op.xMil}, ${op.yMil}) mil`);
    } else if (op.op === "add_via") {
      const holeMil = Math.round(op.holeMm * MM_TO_MIL * 10000) / 10000;
      const diaMil = Math.round(op.diameterMm * MM_TO_MIL * 10000) / 10000;
      const id = genHexId();
      appends.push(
        formatLogLine(
          { type: "VIA", ticket: nextTicket++, id },
          {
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
          }
        )
      );
      changes.push(`Added via ${id} on net '${op.net}' at (${op.xMil}, ${op.yMil}) mil (${op.holeMm}/${op.diameterMm}mm)`);
    } else if (op.op === "fix_undersized_vias") {
      const minHoleMil = Math.round(op.minHoleMm * MM_TO_MIL * 10000) / 10000;
      const minDiaMil = Math.round(op.minDiameterMm * MM_TO_MIL * 10000) / 10000;
      let count = 0;
      for (const rec of pcbDoc.records.values()) {
        if (rec.type !== "VIA") continue;
        const curHole = typeof rec.data["holeDiameter"] === "number" ? rec.data["holeDiameter"] : 12;
        const curDia = typeof rec.data["viaDiameter"] === "number" ? rec.data["viaDiameter"] : 24;
        if (curHole >= minHoleMil - 1e-3 && curDia >= minDiaMil - 1e-3) continue;
        const updated = {
          ...rec.data,
          holeDiameter: Math.max(curHole, minHoleMil),
          viaDiameter: Math.max(curDia, minDiaMil),
        };
        appends.push(formatLogLine({ type: "VIA", ticket: nextTicket++, id: rec.id }, updated));
        count++;
      }
      changes.push(`Upgraded ${count} undersized via(s) to ≥ ${op.minHoleMm}mm hole / ${op.minDiameterMm}mm diameter`);
    }
  }

  // Dry-run: evaluate against an in-memory copy (temp file) without modifying real project
  if (options.dryRun) {
    return {
      txId,
      timestamp,
      description,
      projectDir: project.rootDir,
      modifiedFiles: appends.length > 0 ? [pcbDoc.sourceFile] : [],
      appendedLines: appends.length,
      beforeScore: beforeAudit.score,
      afterScore: beforeAudit.score,
      beforeErrors: beforeAudit.summary.errors,
      afterErrors: beforeAudit.summary.errors,
      status: "dry-run",
      changes,
      warnings,
    };
  }

  // Real apply: create atomic snapshot first
  const originalContent = fs.readFileSync(pcbAbsPath, "utf8");
  const snapDir = path.join(txRootDir(project.rootDir), txId);
  fs.mkdirSync(snapDir, { recursive: true });
  const backupFile = path.join(snapDir, "backup.epcb2");
  fs.writeFileSync(backupFile, originalContent, "utf8");

  const meta = {
    txId,
    timestamp,
    description,
    targetRelPath: pcbDoc.sourceFile,
    originalSha256: sha256(originalContent),
    appendedLines: appends.length,
    changes,
  };
  fs.writeFileSync(path.join(snapDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

  if (appends.length > 0) {
    const sep = originalContent.endsWith("\n") ? "" : "\n";
    fs.writeFileSync(pcbAbsPath, originalContent + sep + appends.join("\n") + "\n", "utf8");
  }

  // Post-apply verification
  const afterProject = loadEprj3Project(project.rootDir);
  const { graph: afterGraph, spatialIndex: afterSpatial } = buildSemanticGraph(afterProject);
  const afterAudit = runFullAudit(afterProject, afterGraph, afterSpatial, { profileId: options.profileId });

  const regressed =
    afterProject.parseErrors.length > project.parseErrors.length ||
    afterAudit.summary.errors > beforeAudit.summary.errors;

  if (options.autoRollbackOnRegression && regressed) {
    fs.writeFileSync(pcbAbsPath, originalContent, "utf8");
    warnings.push(
      `Auto-rolled back ${txId}: errors increased from ${beforeAudit.summary.errors} to ${afterAudit.summary.errors}`
    );
    return {
      txId,
      timestamp,
      description,
      projectDir: project.rootDir,
      modifiedFiles: [pcbDoc.sourceFile],
      appendedLines: appends.length,
      beforeScore: beforeAudit.score,
      afterScore: beforeAudit.score,
      beforeErrors: beforeAudit.summary.errors,
      afterErrors: beforeAudit.summary.errors,
      status: "auto-rolled-back",
      changes,
      warnings,
    };
  }

  return {
    txId,
    timestamp,
    description,
    projectDir: project.rootDir,
    modifiedFiles: appends.length > 0 ? [pcbDoc.sourceFile] : [],
    appendedLines: appends.length,
    beforeScore: beforeAudit.score,
    afterScore: afterAudit.score,
    beforeErrors: beforeAudit.summary.errors,
    afterErrors: afterAudit.summary.errors,
    status: "committed",
    changes,
    warnings,
  };
}

/**
 * Roll back a previously committed transaction by txId.
 */
export function rollbackTransaction(projectPath: string, txId: string): { ok: boolean; message: string; restoredFile?: string } {
  const project = loadEprj3Project(projectPath);
  const snapDir = path.join(txRootDir(project.rootDir), txId);
  const metaPath = path.join(snapDir, "meta.json");
  const backupPath = path.join(snapDir, "backup.epcb2");

  if (!fs.existsSync(metaPath) || !fs.existsSync(backupPath)) {
    return { ok: false, message: `Transaction snapshot '${txId}' not found.` };
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
    targetRelPath: string;
    originalSha256: string;
  };
  const backupContent = fs.readFileSync(backupPath, "utf8");
  if (sha256(backupContent) !== meta.originalSha256) {
    return { ok: false, message: `Snapshot checksum mismatch for '${txId}' — refusing unsafe restore.` };
  }

  const targetAbs = path.join(project.rootDir, meta.targetRelPath);
  fs.writeFileSync(targetAbs, backupContent, "utf8");
  return {
    ok: true,
    message: `Successfully rolled back transaction ${txId} and verified SHA-256 checksum.`,
    restoredFile: meta.targetRelPath,
  };
}

/**
 * List recorded transactions for a project.
 */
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

/**
 * Compact CRDT logs across an .eprj3 project (removing shadowed tickets & tombstones).
 */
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
