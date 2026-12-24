/**
 * Declarative Hardware ECO / Patch DSL for EasyEDA Pro (.eprj3) projects.
 * Provides safe, typed, schema-validated mutations that compile into canonical CRDT log appends.
 */

export type HardwarePatchOp =
  | {
      op: "widen_net_tracks";
      net: string;
      minWidthMm: number;
      forceLocked?: boolean;
    }
  | {
      op: "widen_all_undersized_tracks";
      minWidthMm: number;
      forceLocked?: boolean;
    }
  | {
      op: "fix_pour_islands";
      keepIsland: boolean;
    }
  | {
      op: "set_component_attr";
      designator: string;
      key: string;
      value: string;
    }
  | {
      op: "move_component";
      designator: string;
      xMil: number;
      yMil: number;
      angle?: number;
      forceLocked?: boolean;
    }
  | {
      op: "add_via";
      net: string;
      xMil: number;
      yMil: number;
      holeMm: number;
      diameterMm: number;
    }
  | {
      op: "fix_undersized_vias";
      minHoleMm: number;
      minDiameterMm: number;
    };

export interface PatchPlan {
  description?: string;
  ops: HardwarePatchOp[];
}

export interface ValidationIssue {
  opIndex: number;
  op: string;
  message: string;
}

/**
 * Validate a declarative patch plan before touching any project state.
 */
export function validatePatchPlan(plan: PatchPlan): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!plan || !Array.isArray(plan.ops) || plan.ops.length === 0) {
    issues.push({ opIndex: -1, op: "plan", message: "Patch plan must contain at least one operation." });
    return issues;
  }

  plan.ops.forEach((item, idx) => {
    switch (item.op) {
      case "widen_net_tracks":
        if (!item.net?.trim()) issues.push({ opIndex: idx, op: item.op, message: "net must be non-empty" });
        if (!(item.minWidthMm >= 0.08 && item.minWidthMm <= 20)) {
          issues.push({ opIndex: idx, op: item.op, message: `minWidthMm (${item.minWidthMm}) must be within [0.08, 20] mm` });
        }
        break;
      case "widen_all_undersized_tracks":
        if (!(item.minWidthMm >= 0.08 && item.minWidthMm <= 20)) {
          issues.push({ opIndex: idx, op: item.op, message: `minWidthMm (${item.minWidthMm}) must be within [0.08, 20] mm` });
        }
        break;
      case "fix_pour_islands":
        if (typeof item.keepIsland !== "boolean") {
          issues.push({ opIndex: idx, op: item.op, message: "keepIsland must be boolean" });
        }
        break;
      case "set_component_attr":
        if (!item.designator?.trim() || !item.key?.trim()) {
          issues.push({ opIndex: idx, op: item.op, message: "designator and key must be non-empty" });
        }
        break;
      case "move_component":
        if (!item.designator?.trim()) issues.push({ opIndex: idx, op: item.op, message: "designator must be non-empty" });
        if (!Number.isFinite(item.xMil) || !Number.isFinite(item.yMil)) {
          issues.push({ opIndex: idx, op: item.op, message: "xMil and yMil must be finite numbers" });
        }
        break;
      case "add_via":
        if (!(item.holeMm >= 0.15 && item.holeMm <= 6)) {
          issues.push({ opIndex: idx, op: item.op, message: `holeMm (${item.holeMm}) out of physical range [0.15, 6] mm` });
        }
        if (!(item.diameterMm >= item.holeMm + 0.15)) {
          issues.push({ opIndex: idx, op: item.op, message: `diameterMm (${item.diameterMm}) must exceed holeMm (${item.holeMm}) by at least 0.15mm` });
        }
        break;
      case "fix_undersized_vias":
        if (!(item.minHoleMm >= 0.15 && item.minDiameterMm >= item.minHoleMm + 0.15)) {
          issues.push({ opIndex: idx, op: item.op, message: "Invalid via target dimensions" });
        }
        break;
      default:
        issues.push({ opIndex: idx, op: String((item as { op?: string }).op), message: "Unsupported patch op" });
    }
  });

  return issues;
}
