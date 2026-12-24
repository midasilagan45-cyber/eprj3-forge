import readline from "node:readline";
import { runFullAudit } from "../audit/auditEngine.js";
import type { PatchPlan } from "../dsl/patchDsl.js";
import { buildSemanticGraph } from "../graph/semanticGraph.js";
import { sliceByComponent, sliceByNet, sliceByRegion, slicePowerTree } from "../graph/slicer.js";
import { loadEprj3Project } from "../parser/projectLoader.js";
import { applyHardwarePatch, rollbackTransaction } from "../tx/transactionManager.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const MCP_TOOLS = [
  {
    name: "eprj3_inspect",
    description: "Inspect an EasyEDA Pro (.eprj3) project: returns manifest, stackup, CRDT log health, component count, net count, board dimensions, and token savings metrics.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string", description: "Path to .eprj3 project directory or .eprj3 manifest file" },
      },
      required: ["projectPath"],
    },
  },
  {
    name: "eprj3_audit",
    description: "Run full JLCPCB DFM, Schematic-PCB equivalence, BOM/LCSC readiness, conservative IPC-2221/IPC-2152-curve thermal ampacity, and Hammerstad-Jensen microstrip impedance (Z0) verification on an .eprj3 project.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
        profileId: {
          type: "string",
          enum: ["jlc-2layer-1oz", "jlc-2layer-2oz", "jlc-4layer-1oz", "jlc-6layer-1oz"],
        },
      },
      required: ["projectPath"],
    },
  },
  {
    name: "eprj3_slice_net",
    description: "Extract a token-efficient semantic subgraph for a net name or regex pattern, avoiding LLM context overflow on large PCBs.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
        net: { type: "string", description: "Exact net name or regex pattern (e.g. 'VCC' or 'USB_.*')" },
      },
      required: ["projectPath", "net"],
    },
  },
  {
    name: "eprj3_slice_region",
    description: "Query a 2D PCB bounding box (in mil) via O(1) spatial grid index to inspect local components, tracks, vias, and nets.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
        minX: { type: "number" },
        minY: { type: "number" },
        maxX: { type: "number" },
        maxY: { type: "number" },
      },
      required: ["projectPath", "minX", "minY", "maxX", "maxY"],
    },
  },
  {
    name: "eprj3_slice_component",
    description: "Inspect 1-hop electrical nets and spatial neighbor components around a PCB designator (e.g. U1, C1).",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
        designator: { type: "string" },
        radiusMil: { type: "number", default: 300 },
      },
      required: ["projectPath", "designator"],
    },
  },
  {
    name: "eprj3_slice_power_tree",
    description: "Extract the full power and ground distribution network slice (rails, components, trace widths, lengths).",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
      },
      required: ["projectPath"],
    },
  },
  {
    name: "eprj3_apply_patch",
    description: "Apply a declarative hardware ECO patch plan with monotonic CRDT tickets, optional dry-run preview, atomic snapshot, and automatic regression rollback.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
        plan: { type: "object", description: "PatchPlan with description and ops[]" },
        dryRun: { type: "boolean", default: true },
        autoRollbackOnRegression: { type: "boolean", default: true },
        profileId: { type: "string" },
      },
      required: ["projectPath", "plan"],
    },
  },
  {
    name: "eprj3_rollback",
    description: "Roll back a previously committed eprj3-forge transaction using its SHA-256 verified snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
        txId: { type: "string" },
      },
      required: ["projectPath", "txId"],
    },
  },
] as const;

/**
 * Pure request dispatcher — exported so tests and embedded hosts can invoke MCP directly without spawning stdio.
 */
export function handleMcpRequest(req: JsonRpcRequest): JsonRpcResponse | null {
  const id = req.id ?? null;

  if (req.method === "notifications/initialized") {
    return null;
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "eprj3-forge", version: "1.0.0" },
      },
    };
  }

  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const toolName = String(params["name"] ?? "");
    const args = (params["arguments"] as Record<string, unknown> | undefined) ?? {};

    try {
      const data = dispatchTool(toolName, args);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Error in ${toolName}: ${(err as Error).message}` }],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

function dispatchTool(name: string, args: Record<string, unknown>): unknown {
  const projectPath = String(args["projectPath"] ?? "");
  if (!projectPath) throw new Error("Missing required argument 'projectPath'");

  switch (name) {
    case "eprj3_inspect": {
      const project = loadEprj3Project(projectPath);
      const { graph } = buildSemanticGraph(project);
      return {
        projectName: graph.projectName,
        copperLayerCount: graph.copperLayerCount,
        boardOutline: graph.boardOutline,
        designRules: graph.designRules,
        parserStats: project.stats,
        graphStats: graph.stats,
        nets: Array.from(graph.nets.keys()),
      };
    }
    case "eprj3_audit": {
      const project = loadEprj3Project(projectPath);
      const { graph, spatialIndex } = buildSemanticGraph(project);
      return runFullAudit(project, graph, spatialIndex, {
        profileId: typeof args["profileId"] === "string" ? args["profileId"] : undefined,
      });
    }
    case "eprj3_slice_net": {
      const project = loadEprj3Project(projectPath);
      const { graph } = buildSemanticGraph(project);
      return sliceByNet(graph, String(args["net"] ?? ""));
    }
    case "eprj3_slice_region": {
      const project = loadEprj3Project(projectPath);
      const { graph, spatialIndex } = buildSemanticGraph(project);
      return sliceByRegion(graph, spatialIndex, {
        minX: Number(args["minX"]),
        minY: Number(args["minY"]),
        maxX: Number(args["maxX"]),
        maxY: Number(args["maxY"]),
      });
    }
    case "eprj3_slice_component": {
      const project = loadEprj3Project(projectPath);
      const { graph, spatialIndex } = buildSemanticGraph(project);
      return sliceByComponent(
        graph,
        spatialIndex,
        String(args["designator"] ?? ""),
        typeof args["radiusMil"] === "number" ? args["radiusMil"] : 300
      );
    }
    case "eprj3_slice_power_tree": {
      const project = loadEprj3Project(projectPath);
      const { graph } = buildSemanticGraph(project);
      return slicePowerTree(graph);
    }
    case "eprj3_apply_patch": {
      return applyHardwarePatch(projectPath, args["plan"] as PatchPlan, {
        dryRun: args["dryRun"] !== false,
        autoRollbackOnRegression: args["autoRollbackOnRegression"] !== false,
        profileId: typeof args["profileId"] === "string" ? args["profileId"] : undefined,
      });
    }
    case "eprj3_rollback": {
      return rollbackTransaction(projectPath, String(args["txId"] ?? ""));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Start the MCP server over stdio (newline-delimited JSON-RPC 2.0).
 */
export function startMcpStdioServer(): void {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = handleMcpRequest(req);
      if (resp) {
        process.stdout.write(JSON.stringify(resp) + "\n");
      }
    } catch (err) {
      const errResp: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${(err as Error).message}` },
      };
      process.stdout.write(JSON.stringify(errResp) + "\n");
    }
  });
}
