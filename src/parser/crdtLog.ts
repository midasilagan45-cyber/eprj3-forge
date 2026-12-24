import type {
  DocHeadPayload,
  OuterRecord,
  ParsedDocument,
  ParsedLogFile,
  ParseError,
  RawLogRecord,
  ResolvedRecord,
} from "./types.js";

/**
 * Parse a single EasyEDA Pro V3 CRDT log line:
 *   {"type":"LINE","ticket":1741,"id":"..."}||{"netName":"GND",...}|
 * Tombstone deletions appear as:
 *   {"type":"LINE","ticket":1535,"id":"..."}|||
 *   {"type":"LINE","ticket":1535,"id":"..."}||""|
 */
export function parseLogLine(rawLine: string, lineNumber: number, file: string): RawLogRecord | ParseError {
  const trimmed = rawLine.trim();
  const sepIdx = trimmed.indexOf("||");
  if (sepIdx < 0) {
    return {
      file,
      lineNumber,
      message: "Missing '||' record delimiter",
      rawSnippet: trimmed.slice(0, 120),
    };
  }

  const outerStr = trimmed.slice(0, sepIdx);
  let innerStr = trimmed.slice(sepIdx + 2);
  if (innerStr.endsWith("|")) {
    innerStr = innerStr.slice(0, -1);
  }

  let outer: OuterRecord;
  try {
    outer = JSON.parse(outerStr) as OuterRecord;
  } catch (err) {
    return {
      file,
      lineNumber,
      message: `Invalid outer JSON: ${(err as Error).message}`,
      rawSnippet: outerStr.slice(0, 120),
    };
  }

  if (!outer || typeof outer.type !== "string") {
    return {
      file,
      lineNumber,
      message: "Outer record missing string 'type'",
      rawSnippet: outerStr.slice(0, 120),
    };
  }

  const innerTrimmed = innerStr.trim();
  if (innerTrimmed === "" || innerTrimmed === '""') {
    return {
      lineNumber,
      outer,
      inner: null,
      isTombstone: true,
      rawLine,
    };
  }

  try {
    const parsed = JSON.parse(innerTrimmed);
    if (parsed === "" || parsed === null) {
      return { lineNumber, outer, inner: null, isTombstone: true, rawLine };
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        file,
        lineNumber,
        message: "Inner payload must be a JSON object or empty tombstone",
        rawSnippet: innerTrimmed.slice(0, 120),
      };
    }
    return {
      lineNumber,
      outer,
      inner: parsed as Record<string, unknown>,
      isTombstone: false,
      rawLine,
    };
  } catch (err) {
    return {
      file,
      lineNumber,
      message: `Invalid inner JSON: ${(err as Error).message}`,
      rawSnippet: innerTrimmed.slice(0, 120),
    };
  }
}

/**
 * Format a single CRDT log line in canonical EasyEDA Pro V3 format.
 */
export function formatLogLine(outer: OuterRecord, inner: Record<string, unknown> | null): string {
  const outerJson = JSON.stringify(outer);
  if (inner === null) {
    return `${outerJson}||||`.replace("||||", "|||");
  }
  return `${outerJson}||${JSON.stringify(inner)}|`;
}

/**
 * CRDT precedence comparator per EasyEDA Pro V3 specification:
 * 1. Larger ticket wins.
 * 2. On equal ticket, lexicographically smaller client wins.
 * 3. On equal ticket and client, later line number wins.
 */
export function winsCrdt(
  candidateTicket: number,
  candidateClient: string,
  candidateLine: number,
  existingTicket: number,
  existingClient: string,
  existingLine: number
): boolean {
  if (candidateTicket !== existingTicket) {
    return candidateTicket > existingTicket;
  }
  if (candidateClient !== existingClient) {
    return candidateClient < existingClient;
  }
  return candidateLine >= existingLine;
}

interface InternalCandidate {
  ticket: number;
  client: string;
  lineNumber: number;
  isTombstone: boolean;
  record?: ResolvedRecord;
}

/**
 * Parse a complete .esch2 / .epcb2 / .ecfg / .evar / .epan2 log file,
 * resolving CRDT tickets and tombstones for every embedded document.
 */
export function parseCrdtLogFile(
  content: string,
  relativePath: string,
  absolutePath: string,
  extension: string
): ParsedLogFile {
  const lines = content.split(/\r?\n/);
  const parseErrors: ParseError[] = [];
  const documents: ParsedDocument[] = [];

  let currentDoc: ParsedDocument | null = null;
  let currentCandidates = new Map<string, InternalCandidate>();
  let currentClient = "";

  const finalizeCurrent = () => {
    if (!currentDoc) return;
    for (const [key, cand] of currentCandidates.entries()) {
      if (cand.isTombstone) {
        currentDoc.tombstoneCount++;
      } else if (cand.record) {
        currentDoc.records.set(key, cand.record);
      }
    }
    documents.push(currentDoc);
    currentDoc = null;
    currentCandidates = new Map();
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.trim().length === 0) continue;

    const lineNumber = i + 1;
    const parsed = parseLogLine(rawLine, lineNumber, relativePath);
    if ("message" in parsed) {
      parseErrors.push(parsed);
      continue;
    }

    if (parsed.outer.type === "DOCHEAD") {
      finalizeCurrent();
      if (!parsed.inner || typeof parsed.inner["docType"] !== "string") {
        parseErrors.push({
          file: relativePath,
          lineNumber,
          message: "DOCHEAD record missing docType",
          rawSnippet: rawLine.slice(0, 120),
        });
        continue;
      }
      const head: DocHeadPayload = {
        docType: String(parsed.inner["docType"]),
        client: String(parsed.inner["client"] ?? ""),
        uuid: String(parsed.inner["uuid"] ?? `anon-${lineNumber}`),
        updateTime: typeof parsed.inner["updateTime"] === "number" ? parsed.inner["updateTime"] : undefined,
        version: typeof parsed.inner["version"] === "string" ? parsed.inner["version"] : undefined,
        editVersion: typeof parsed.inner["editVersion"] === "string" ? parsed.inner["editVersion"] : undefined,
        user: typeof parsed.inner["user"] === "object" && parsed.inner["user"] !== null
          ? (parsed.inner["user"] as Record<string, unknown>)
          : undefined,
      };
      currentClient = head.client;
      currentDoc = {
        docKey: `${head.docType}:${head.uuid}`,
        head,
        sourceFile: relativePath,
        rawRecordCount: 0,
        shadowedCount: 0,
        tombstoneCount: 0,
        maxTicket: 0,
        records: new Map(),
      };
      continue;
    }

    if (!currentDoc) {
      parseErrors.push({
        file: relativePath,
        lineNumber,
        message: `Record '${parsed.outer.type}' appeared before any DOCHEAD`,
        rawSnippet: rawLine.slice(0, 120),
      });
      continue;
    }

    if (parsed.outer.type === "DELETE_DOC") {
      // Whole-document deletion marker
      currentCandidates.clear();
      currentDoc.tombstoneCount++;
      continue;
    }

    const id = parsed.outer.id ?? parsed.outer.type;
    const ticket = typeof parsed.outer.ticket === "number" ? parsed.outer.ticket : 0;
    const key = `${parsed.outer.type}::${id}`;

    currentDoc.rawRecordCount++;
    if (ticket > currentDoc.maxTicket) {
      currentDoc.maxTicket = ticket;
    }

    const existing = currentCandidates.get(key);
    if (!existing) {
      currentCandidates.set(key, {
        ticket,
        client: currentClient,
        lineNumber,
        isTombstone: parsed.isTombstone,
        record: parsed.isTombstone
          ? undefined
          : {
              type: parsed.outer.type,
              id,
              ticket,
              client: currentClient,
              data: parsed.inner!,
              lineNumber,
            },
      });
    } else {
      currentDoc.shadowedCount++;
      if (winsCrdt(ticket, currentClient, lineNumber, existing.ticket, existing.client, existing.lineNumber)) {
        currentCandidates.set(key, {
          ticket,
          client: currentClient,
          lineNumber,
          isTombstone: parsed.isTombstone,
          record: parsed.isTombstone
            ? undefined
            : {
                type: parsed.outer.type,
                id,
                ticket,
                client: currentClient,
                data: parsed.inner!,
                lineNumber,
              },
        });
      }
    }
  }

  finalizeCurrent();

  return {
    relativePath,
    absolutePath,
    extension,
    documents,
    parseErrors,
    totalLines: lines.filter((l) => l.trim().length > 0).length,
  };
}

/**
 * Serialize a list of ParsedDocuments into a compacted canonical CRDT log file
 * (removes shadowed history and tombstones while preserving ticket ordering).
 */
export function serializeCompactedDocuments(documents: ParsedDocument[]): string {
  const out: string[] = [];
  for (const doc of documents) {
    out.push(
      formatLogLine(
        { type: "DOCHEAD" },
        {
          docType: doc.head.docType,
          client: doc.head.client,
          uuid: doc.head.uuid,
          ...(doc.head.updateTime !== undefined ? { updateTime: doc.head.updateTime } : {}),
          ...(doc.head.version !== undefined ? { version: doc.head.version } : {}),
          ...(doc.head.editVersion !== undefined ? { editVersion: doc.head.editVersion } : {}),
          user: doc.head.user ?? {},
        }
      )
    );
    const sorted = Array.from(doc.records.values()).sort((a, b) => a.ticket - b.ticket || a.lineNumber - b.lineNumber);
    for (const rec of sorted) {
      out.push(formatLogLine({ type: rec.type, ticket: rec.ticket, id: rec.id }, rec.data));
    }
  }
  return out.join("\n") + "\n";
}
