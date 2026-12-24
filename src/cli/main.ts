#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { runFullAudit, toSarif } from "../audit/auditEngine.js";
import { detectEasyEdaCli } from "../bridge/easyedaCliBridge.js";
import type { PatchPlan } from "../dsl/patchDsl.js";
import { buildSemanticGraph } from "../graph/semanticGraph.js";
import { sliceByComponent, sliceByNet, sliceByRegion, slicePowerTree } from "../graph/slicer.js";
import { startMcpStdioServer } from "../mcp/mcpServer.js";
import { loadEprj3Project } from "../parser/projectLoader.js";
import { generateHtmlAuditReport } from "../report/htmlReport.js";
import { applyHardwarePatch, compactProjectLogs, listTransactions, rollbackTransaction } from "../tx/transactionManager.js";
import { runBenchmarkSuite } from "./bench.js";

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function printHelp(): void {
  console.log(`eprj3-forge v1.0.0 — 嘉立创 EDA (.eprj3) 语义图底座、事务级 AI/MCP 工具链与板级 DFM/物理场核验引擎

用法:
  eprj3-forge inspect <projectDir> [--json]
  eprj3-forge audit <projectDir> [--profile <id>] [--format text|json|sarif|html] [--out <file>] [--strict]
  eprj3-forge slice <projectDir> (--net <pattern> | --component <des> | --region <minX,minY,maxX,maxY> | --power-tree)
  eprj3-forge patch <projectDir> --plan <patch.json> [--apply] [--profile <id>] [--no-auto-rollback]
  eprj3-forge tx list <projectDir>
  eprj3-forge tx rollback <projectDir> --tx <txId>
  eprj3-forge compact <projectDir> [--apply]
  eprj3-forge bridge status
  eprj3-forge mcp
  eprj3-forge bench [--json]

可选工艺配置 (--profile):
  jlc-2layer-1oz | jlc-2layer-2oz | jlc-4layer-1oz | jlc-6layer-1oz
`);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    printHelp();
    return;
  }

  const cmd = args[0]!;
  const { positional, flags } = parseFlags(args.slice(1));

  switch (cmd) {
    case "inspect": {
      const target = positional[0];
      if (!target) throw new Error("Missing <projectDir>");
      const project = loadEprj3Project(target);
      const { graph } = buildSemanticGraph(project);
      const payload = {
        projectName: graph.projectName,
        rootDir: graph.rootDir,
        copperLayerCount: graph.copperLayerCount,
        boardOutline: graph.boardOutline,
        designRules: graph.designRules,
        parserStats: project.stats,
        graphStats: graph.stats,
        nets: Array.from(graph.nets.keys()),
      };
      if (flags["json"]) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`[eprj3-forge] 工程概览: ${graph.projectName}`);
        console.log(`  文件数: ${project.stats.fileCount} | 文档数: ${project.stats.documentCount} | 原始日志行: ${project.stats.totalRawLines} (有效 ${project.stats.activeRecords}, 覆盖 ${project.stats.shadowedRecords}, 墓碑 ${project.stats.tombstoneRecords})`);
        console.log(`  板框尺寸: ${graph.boardOutline.found ? `${graph.boardOutline.widthMm} × ${graph.boardOutline.heightMm} mm (${graph.boardOutline.areaCm2} cm²)` : "未定义"} | 铜层: ${graph.copperLayerCount} 层 (${graph.designRules.copperThicknessOz}oz)`);
        console.log(`  器件: 原理图 ${graph.stats.schComponentCount} / PCB ${graph.stats.pcbComponentCount} | 网络: ${graph.stats.netCount} | 走线: ${graph.stats.trackCount} (总长 ${graph.stats.totalTrackLengthMm}mm) | 过孔: ${graph.stats.viaCount} | 铺铜: ${graph.stats.pourCount}`);
        console.log(`  解析耗时: ${project.stats.parseDurationMs}ms | 建图耗时: ${graph.stats.buildDurationMs}ms | 原始日志预估 Token: ~${graph.stats.estimatedRawTokens}`);
      }
      break;
    }

    case "audit": {
      const target = positional[0];
      if (!target) throw new Error("Missing <projectDir>");
      const project = loadEprj3Project(target);
      const { graph, spatialIndex } = buildSemanticGraph(project);
      const profileId = typeof flags["profile"] === "string" ? flags["profile"] : undefined;
      const report = runFullAudit(project, graph, spatialIndex, { profileId });

      const fmt = typeof flags["format"] === "string" ? flags["format"] : "text";
      let output = "";
      if (fmt === "json") {
        output = JSON.stringify(report, null, 2);
      } else if (fmt === "sarif") {
        output = JSON.stringify(toSarif(report), null, 2);
      } else if (fmt === "html") {
        output = generateHtmlAuditReport(graph, report);
      } else {
        const lines: string[] = [
          `[eprj3-forge] 核验报告: ${report.projectName} (${report.profileLabel})`,
          `  综合得分: ${report.score}/100 (评级 ${report.grade}) | 状态: ${report.passed ? "PASS" : "BLOCKED"} | 耗时: ${report.durationMs}ms`,
          `  问题汇总: 错误 ${report.summary.errors} · 警告 ${report.summary.warnings} · 提示 ${report.summary.infos}`,
        ];
        if (report.findings.length > 0) {
          lines.push("  --- 审查发现 ---");
          for (const f of report.findings) {
            lines.push(`  [${f.severity.toUpperCase()}][${f.ruleId}] ${f.title}: ${f.message}`);
          }
        }
        if (report.powerPhysics.length > 0) {
          lines.push("  --- 电源走线载流温升分析（IPC-2221 曲线拟合，按 IPC-2152 保守内层曲线 k=0.024）---");
          for (const p of report.powerPhysics) {
            lines.push(`  ${p.netName}: W=${p.minWidthMm}mm, I=${p.assumedCurrentA}A -> dT=${p.estimatedTempRiseC}°C, IR=${p.voltageDropMv}mV [${p.status}]`);
          }
        }
        if (report.impedanceAnalysis.length > 0) {
          lines.push("  --- 高速网络微带线阻抗 (Z0) ---");
          for (const z of report.impedanceAnalysis) {
            lines.push(`  ${z.netName} (L${z.layerId}): W=${z.traceWidthMm}mm -> Z0=${z.z0Ohm}Ω (目标 ${z.targetOhm}Ω, 偏差 ${z.deviationPercent}%) [${z.status}]`);
          }
        }
        output = lines.join("\n");
      }

      if (typeof flags["out"] === "string") {
        const outPath = path.resolve(flags["out"]);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, output, "utf8");
        console.log(`[eprj3-forge] 已写入报告: ${outPath} (得分 ${report.score}/100, 错误 ${report.summary.errors})`);
      } else {
        console.log(output);
      }

      if (flags["strict"] && !report.passed) {
        process.exitCode = 1;
      }
      break;
    }

    case "slice": {
      const target = positional[0];
      if (!target) throw new Error("Missing <projectDir>");
      const project = loadEprj3Project(target);
      const { graph, spatialIndex } = buildSemanticGraph(project);

      if (typeof flags["net"] === "string") {
        console.log(JSON.stringify(sliceByNet(graph, flags["net"]), null, 2));
      } else if (typeof flags["component"] === "string") {
        const rad = typeof flags["radius"] === "string" ? Number(flags["radius"]) : 300;
        console.log(JSON.stringify(sliceByComponent(graph, spatialIndex, flags["component"], rad), null, 2));
      } else if (typeof flags["region"] === "string") {
        const parts = flags["region"].split(",").map(Number);
        if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
          throw new Error("--region requires 'minX,minY,maxX,maxY' in mil");
        }
        console.log(
          JSON.stringify(
            sliceByRegion(graph, spatialIndex, { minX: parts[0]!, minY: parts[1]!, maxX: parts[2]!, maxY: parts[3]! }),
            null,
            2
          )
        );
      } else if (flags["power-tree"]) {
        console.log(JSON.stringify(slicePowerTree(graph), null, 2));
      } else {
        throw new Error("Specify one of --net, --component, --region, or --power-tree");
      }
      break;
    }

    case "patch": {
      const target = positional[0];
      const planPath = typeof flags["plan"] === "string" ? flags["plan"] : "";
      if (!target || !planPath) throw new Error("Usage: eprj3-forge patch <projectDir> --plan <patch.json> [--apply]");
      const plan = JSON.parse(fs.readFileSync(planPath, "utf8")) as PatchPlan;
      const result = applyHardwarePatch(target, plan, {
        dryRun: !flags["apply"],
        profileId: typeof flags["profile"] === "string" ? flags["profile"] : undefined,
        autoRollbackOnRegression: !flags["no-auto-rollback"],
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === "rejected" || result.status === "auto-rolled-back") {
        process.exitCode = 1;
      }
      break;
    }

    case "tx": {
      const sub = positional[0];
      const target = positional[1];
      if (!sub || !target) throw new Error("Usage: eprj3-forge tx (list|rollback) <projectDir> [--tx <txId>]");
      if (sub === "list") {
        console.log(JSON.stringify(listTransactions(target), null, 2));
      } else if (sub === "rollback") {
        const txId = typeof flags["tx"] === "string" ? flags["tx"] : "";
        if (!txId) throw new Error("Missing --tx <txId>");
        const res = rollbackTransaction(target, txId);
        console.log(JSON.stringify(res, null, 2));
        if (!res.ok) process.exitCode = 1;
      } else {
        throw new Error(`Unknown tx subcommand: ${sub}`);
      }
      break;
    }

    case "compact": {
      const target = positional[0];
      if (!target) throw new Error("Missing <projectDir>");
      console.log(JSON.stringify(compactProjectLogs(target, !flags["apply"]), null, 2));
      break;
    }

    case "bridge": {
      console.log(JSON.stringify(detectEasyEdaCli(), null, 2));
      break;
    }

    case "mcp": {
      startMcpStdioServer();
      break;
    }

    case "bench": {
      const rows = runBenchmarkSuite();
      if (flags["json"]) {
        console.log(JSON.stringify(rows, null, 2));
      } else {
        console.log("[eprj3-forge] 空间索引加速与 AI 上下文切片压缩基准测试:");
        console.table(rows);
      }
      break;
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run 'eprj3-forge --help'.`);
  }
}

try {
  main();
} catch (err) {
  console.error(`[eprj3-forge] ERROR: ${(err as Error).message}`);
  process.exitCode = 1;
}
