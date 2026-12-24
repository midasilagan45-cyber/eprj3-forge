export type Severity = "error" | "warning" | "info";
export type AuditCategory = "DFM" | "EQUIVALENCE" | "BOM" | "THERMAL" | "SI" | "CRDT";

export interface AuditFinding {
  ruleId: string;
  category: AuditCategory;
  severity: Severity;
  title: string;
  message: string;
  suggestion: string;
  entityIds: string[];
  netName?: string;
  layerId?: number;
  locationMil?: { x: number; y: number };
  measuredValue?: number;
  limitValue?: number;
  unit?: string;
}

export interface PowerNetPhysicsReport {
  netName: string;
  minWidthMm: number;
  totalLengthMm: number;
  assumedCurrentA: number;
  maxCurrentAt10C_A: number;
  maxCurrentAt20C_A: number;
  estimatedTempRiseC: number;
  dcResistanceOhm: number;
  voltageDropMv: number;
  powerLossMw: number;
  status: "PASS" | "WARN" | "FAIL";
}

export interface ImpedanceReport {
  netName: string;
  layerId: number;
  traceWidthMm: number;
  dielectricHeightMm: number;
  er: number;
  z0Ohm: number;
  targetOhm: number;
  deviationPercent: number;
  status: "PASS" | "WARN";
}

export interface AuditReport {
  projectName: string;
  profileId: string;
  profileLabel: string;
  timestamp: string;
  score: number;
  grade: "A+" | "A" | "B" | "C" | "D" | "F";
  passed: boolean;
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    totalFindings: number;
    byCategory: Record<AuditCategory, number>;
  };
  findings: AuditFinding[];
  powerPhysics: PowerNetPhysicsReport[];
  impedanceAnalysis: ImpedanceReport[];
  equivalence: {
    schCount: number;
    pcbCount: number;
    matchedCount: number;
    missingOnPcb: string[];
    orphanOnPcb: string[];
    valueMismatches: Array<{ designator: string; schValue: string; pcbValue: string }>;
  };
  durationMs: number;
}
