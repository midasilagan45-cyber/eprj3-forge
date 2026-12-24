/**
 * Core data types for EasyEDA Pro (.eprj3) folder-based CRDT log format.
 * Compatible with EasyEDA Pro V3+ unpacked project files (.eprj3, .esch2, .epcb2, .ecfg, .evar, .epan2).
 */

export interface Eprj3ProjectManifest {
  name: string;
  format?: string;
  owner_uuid?: string;
  creator_uuid?: string;
  created_at?: string;
  updated_at?: string;
  ticket?: number;
  g_ticket?: number;
  profile?: {
    boards?: Record<string, { uuid: string; title: string; zIndex?: number | null }>;
    schematics?: Record<string, { uuid: string; name: string; board?: string; version?: string; updateTime?: number }>;
    sheets?: Record<string, { uuid: string; title: string; schematic_uuid: string; zIndex?: number }>;
    pcbs?: Record<string, { uuid: string; title: string; board?: string; parent_uuid?: string; version?: string; updateTime?: number }>;
    panels?: Record<string, { uuid: string; title: string; zIndex?: number | null }>;
    simSchematics?: Record<string, { uuid: string; title: string }>;
    simulations?: Record<string, { uuid: string; title: string; simSchematic?: string; docType?: number }>;
  };
  [key: string]: unknown;
}

export interface OuterRecord {
  type: string;
  id?: string;
  ticket?: number;
}

export interface RawLogRecord {
  lineNumber: number;
  outer: OuterRecord;
  inner: Record<string, unknown> | null;
  isTombstone: boolean;
  rawLine: string;
}

export interface DocHeadPayload {
  docType: string;
  client: string;
  uuid: string;
  updateTime?: number;
  version?: string;
  editVersion?: string;
  user?: Record<string, unknown>;
}

export interface ParsedDocument {
  /** Composite key: `${docType}:${uuid}` */
  docKey: string;
  head: DocHeadPayload;
  /** Source file path relative to project root */
  sourceFile: string;
  /** Total raw log lines belonging to this document (excluding DOCHEAD) */
  rawRecordCount: number;
  /** Number of shadowed (superseded) records dropped during CRDT resolution */
  shadowedCount: number;
  /** Number of tombstones (deleted objects) resolved */
  tombstoneCount: number;
  /** Highest logical ticket seen in this document */
  maxTicket: number;
  /** Active (non-deleted) records keyed by `${type}::${id}` */
  records: Map<string, ResolvedRecord>;
}

export interface ResolvedRecord {
  type: string;
  id: string;
  ticket: number;
  client: string;
  data: Record<string, unknown>;
  lineNumber: number;
}

export interface ParsedLogFile {
  relativePath: string;
  absolutePath: string;
  extension: string;
  documents: ParsedDocument[];
  parseErrors: ParseError[];
  totalLines: number;
}

export interface ParseError {
  file: string;
  lineNumber: number;
  message: string;
  rawSnippet: string;
}

export interface LoadedEprj3Project {
  rootDir: string;
  manifestPath: string;
  manifest: Eprj3ProjectManifest;
  files: ParsedLogFile[];
  /** All documents across all files, merged by docKey using CRDT rules */
  documentsByKey: Map<string, ParsedDocument>;
  /** Convenience lists by docType */
  schPages: ParsedDocument[];
  pcbs: ParsedDocument[];
  symbols: ParsedDocument[];
  footprints: ParsedDocument[];
  devices: ParsedDocument[];
  configs: ParsedDocument[];
  variants: ParsedDocument[];
  panels: ParsedDocument[];
  parseErrors: ParseError[];
  stats: {
    fileCount: number;
    documentCount: number;
    totalRawLines: number;
    activeRecords: number;
    shadowedRecords: number;
    tombstoneRecords: number;
    parseDurationMs: number;
  };
}
