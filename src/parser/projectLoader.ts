import fs from "node:fs";
import path from "node:path";
import { parseCrdtLogFile } from "./crdtLog.js";
import type {
  Eprj3ProjectManifest,
  LoadedEprj3Project,
  ParsedDocument,
  ParsedLogFile,
  ParseError,
} from "./types.js";

const LOG_EXTENSIONS = new Set([".esch2", ".epcb2", ".ecfg", ".evar", ".epan2"]);

function walkFiles(dir: string, rootDir: string, out: string[] = []): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Load an entire EasyEDA Pro .eprj3 folder-based project from disk.
 * Accepts either the project directory path or the path to the .eprj3 manifest file.
 */
export function loadEprj3Project(inputPath: string): LoadedEprj3Project {
  const start = performance.now();
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Project path does not exist: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  let rootDir: string;
  let manifestPath: string;

  if (stat.isFile() && resolved.endsWith(".eprj3")) {
    manifestPath = resolved;
    rootDir = path.dirname(resolved);
  } else if (stat.isDirectory()) {
    rootDir = resolved;
    const topFiles = fs.readdirSync(rootDir).filter((f) => f.endsWith(".eprj3"));
    if (topFiles.length === 0) {
      throw new Error(`No .eprj3 manifest file found in directory: ${rootDir}`);
    }
    manifestPath = path.join(rootDir, topFiles[0]!);
  } else {
    throw new Error(`Expected an .eprj3 directory or .eprj3 manifest file, got: ${resolved}`);
  }

  const manifestRaw = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestRaw) as Eprj3ProjectManifest;

  const allFiles = walkFiles(rootDir, rootDir).sort();
  const parsedFiles: ParsedLogFile[] = [];
  const parseErrors: ParseError[] = [];
  const documentsByKey = new Map<string, ParsedDocument>();

  let totalRawLines = 0;
  let activeRecords = 0;
  let shadowedRecords = 0;
  let tombstoneRecords = 0;

  for (const absPath of allFiles) {
    const ext = path.extname(absPath).toLowerCase();
    if (!LOG_EXTENSIONS.has(ext)) continue;

    const relPath = path.relative(rootDir, absPath).split(path.sep).join("/");
    const content = fs.readFileSync(absPath, "utf8");
    const parsedFile = parseCrdtLogFile(content, relPath, absPath, ext);
    parsedFiles.push(parsedFile);
    totalRawLines += parsedFile.totalLines;
    parseErrors.push(...parsedFile.parseErrors);

    for (const doc of parsedFile.documents) {
      activeRecords += doc.records.size;
      shadowedRecords += doc.shadowedCount;
      tombstoneRecords += doc.tombstoneCount;

      const existing = documentsByKey.get(doc.docKey);
      if (!existing) {
        documentsByKey.set(doc.docKey, doc);
      } else {
        // Merge if same embedded symbol/footprint/device appears across multiple sheets
        for (const [k, rec] of doc.records.entries()) {
          const prev = existing.records.get(k);
          if (!prev || rec.ticket > prev.ticket) {
            existing.records.set(k, rec);
          }
        }
        if (doc.maxTicket > existing.maxTicket) {
          existing.maxTicket = doc.maxTicket;
        }
      }
    }
  }

  const schPages: ParsedDocument[] = [];
  const pcbs: ParsedDocument[] = [];
  const symbols: ParsedDocument[] = [];
  const footprints: ParsedDocument[] = [];
  const devices: ParsedDocument[] = [];
  const configs: ParsedDocument[] = [];
  const variants: ParsedDocument[] = [];
  const panels: ParsedDocument[] = [];

  for (const doc of documentsByKey.values()) {
    switch (doc.head.docType) {
      case "SCH_PAGE":
        schPages.push(doc);
        break;
      case "PCB":
        pcbs.push(doc);
        break;
      case "SYMBOL":
        symbols.push(doc);
        break;
      case "FOOTPRINT":
        footprints.push(doc);
        break;
      case "DEVICE":
        devices.push(doc);
        break;
      case "SCH":
      case "SIMULATION_SCH":
        configs.push(doc);
        break;
      case "VARIANT":
      case "COMPONENT_GROUP":
      case "COMPONENT_GROUP_DATA":
        variants.push(doc);
        break;
      case "PANEL":
        panels.push(doc);
        break;
    }
  }

  return {
    rootDir,
    manifestPath,
    manifest,
    files: parsedFiles,
    documentsByKey,
    schPages,
    pcbs,
    symbols,
    footprints,
    devices,
    configs,
    variants,
    panels,
    parseErrors,
    stats: {
      fileCount: parsedFiles.length,
      documentCount: documentsByKey.size,
      totalRawLines,
      activeRecords,
      shadowedRecords,
      tombstoneRecords,
      parseDurationMs: Math.round((performance.now() - start) * 100) / 100,
    },
  };
}
