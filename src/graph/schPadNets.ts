/**
 * Recover per-pad net names for a schematic component when the SCH page actually
 * records them. EasyEDA Pro often keeps connectivity only as live WIRE/NETLABEL
 * topology that is not fully reconstructable from compacted CRDT logs; this helper
 * only returns nets that are explicitly present in the files.
 *
 * Accepted explicit forms (never invented):
 * - ATTR on the schematic COMPONENT: key "PadNet.<n>" or "Pad Net <n>" → net name
 * - PIN records whose parentId/partId is the component id and whose data carries
 *   netName / net / padNet, with pin number from num / pinNumber / name
 */

import type { LoadedEprj3Project, ParsedDocument } from "../parser/types.js";

export interface SchPadNet {
  padNum: string;
  netName: string;
}

export interface SchPadNetResolution {
  designator: string;
  padNets: SchPadNet[];
  /** Human-readable explanation when padNets is empty. */
  unavailableReason: string | null;
  evidence: string[];
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function attrsByParent(doc: ParsedDocument): Map<string, Record<string, string>> {
  const map = new Map<string, Record<string, string>>();
  for (const rec of doc.records.values()) {
    if (rec.type !== "ATTR") continue;
    const parentId = str(rec.data["parentId"]);
    const key = str(rec.data["key"]);
    if (!parentId || !key) continue;
    let bag = map.get(parentId);
    if (!bag) {
      bag = {};
      map.set(parentId, bag);
    }
    bag[key] = rec.data["value"] != null ? String(rec.data["value"]) : "";
  }
  return map;
}

const PAD_NET_ATTR = /^(?:Pad\s*Net\.?|PadNet\.?)(\d+)$/i;

/**
 * Resolve schematic pad→net bindings for one designator from project files only.
 */
export function resolveSchematicPadNets(
  project: LoadedEprj3Project,
  designator: string
): SchPadNetResolution {
  const evidence: string[] = [];
  const byPad = new Map<string, string>();

  let schCompId: string | null = null;
  let schDoc: ParsedDocument | null = null;
  let foundComponent = false;

  for (const doc of project.schPages) {
    const child = attrsByParent(doc);
    for (const rec of doc.records.values()) {
      if (rec.type !== "COMPONENT") continue;
      const des = child.get(rec.id)?.["Designator"] ?? str((rec.data["attrs"] as Record<string, unknown> | undefined)?.["Designator"]);
      if (des !== designator) continue;
      foundComponent = true;
      schCompId = rec.id;
      schDoc = doc;
      evidence.push(`schematic COMPONENT ${rec.id} in ${doc.sourceFile}`);

      const bag = child.get(rec.id) ?? {};
      for (const [k, v] of Object.entries(bag)) {
        const m = PAD_NET_ATTR.exec(k.trim());
        if (!m || !v.trim()) continue;
        byPad.set(m[1]!, v.trim());
        evidence.push(`ATTR ${k}=${v.trim()}`);
      }
    }
  }

  if (!foundComponent) {
    return {
      designator,
      padNets: [],
      unavailableReason: `designator '${designator}' not found in any schematic page`,
      evidence,
    };
  }

  if (schDoc && schCompId) {
    for (const rec of schDoc.records.values()) {
      if (rec.type !== "PIN") continue;
      const parent = str(rec.data["parentId"]) || str(rec.data["partId"]);
      if (parent !== schCompId) continue;
      const padNum =
        str(rec.data["num"]) ||
        str(rec.data["pinNumber"]) ||
        str(rec.data["name"]) ||
        str(rec.data["padNum"]);
      const netName =
        str(rec.data["netName"]).trim() ||
        str(rec.data["net"]).trim() ||
        str(rec.data["padNet"]).trim();
      if (!padNum || !netName) continue;
      byPad.set(padNum, netName);
      evidence.push(`PIN ${rec.id} pad ${padNum} -> ${netName}`);
    }
  }

  // Count whether the SCH page has any connectivity primitives at all (for the reason string).
  let wireCount = 0;
  let netLabelCount = 0;
  let pinCount = 0;
  if (schDoc) {
    for (const rec of schDoc.records.values()) {
      if (rec.type === "WIRE") wireCount++;
      else if (rec.type === "NETLABEL" || rec.type === "NET_LABEL") netLabelCount++;
      else if (rec.type === "PIN") pinCount++;
    }
  }

  const padNets = Array.from(byPad.entries())
    .map(([padNum, netName]) => ({ padNum, netName }))
    .sort((a, b) => a.padNum.localeCompare(b.padNum, undefined, { numeric: true }));

  if (padNets.length > 0) {
    return { designator, padNets, unavailableReason: null, evidence };
  }

  const parts: string[] = [];
  parts.push(
    `schematic component '${designator}' has no explicit pad-net bindings (no PadNet.<n> ATTR and no PIN.netName)`
  );
  parts.push(
    `SCH page connectivity primitives: WIRE=${wireCount}, NETLABEL=${netLabelCount}, PIN=${pinCount}`
  );
  if (wireCount === 0 && netLabelCount === 0) {
    parts.push("files contain no WIRE/NETLABEL records to recover connectivity from");
  } else {
    parts.push(
      "WIRE/NETLABEL topology is present but not fully reconstructable from compacted CRDT logs without inventing nets; refusing to guess"
    );
  }

  return {
    designator,
    padNets: [],
    unavailableReason: parts.join("; "),
    evidence,
  };
}
