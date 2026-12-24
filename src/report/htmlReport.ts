import type { AuditReport } from "../audit/types.js";
import type { SemanticHardwareGraph } from "../graph/types.js";

function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Generate a self-contained interactive HTML + SVG visual board & audit report.
 * Renders real PCB outline, copper pours, top/bottom tracks, vias, pads, components,
 * and clickable DFM/thermal/SI violation markers with zero external dependencies.
 */
export function generateHtmlAuditReport(graph: SemanticHardwareGraph, report: AuditReport): string {
  // Compute viewport bounding box across outline + all PCB geometry
  let minX = graph.boardOutline.found ? graph.boardOutline.bboxMil.minX : Infinity;
  let minY = graph.boardOutline.found ? graph.boardOutline.bboxMil.minY : Infinity;
  let maxX = graph.boardOutline.found ? graph.boardOutline.bboxMil.maxX : -Infinity;
  let maxY = graph.boardOutline.found ? graph.boardOutline.bboxMil.maxY : -Infinity;

  const includePt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };

  for (const c of graph.pcbComponents) includePt(c.x, c.y);
  for (const t of graph.tracks) {
    includePt(t.startX, t.startY);
    includePt(t.endX, t.endY);
  }
  for (const v of graph.vias) includePt(v.x, v.y);
  for (const p of graph.pads) includePt(p.x, p.y);

  if (!Number.isFinite(minX)) {
    minX = 0; minY = 0; maxX = 1000; maxY = 1000;
  }

  const padMargin = Math.max(60, (maxX - minX) * 0.08);
  const vx = minX - padMargin;
  const vy = minY - padMargin;
  const vw = Math.max(200, maxX - minX + padMargin * 2);
  const vh = Math.max(200, maxY - minY + padMargin * 2);

  // Flip Y for SVG (PCB Y grows upward, SVG Y grows downward)
  const fy = (y: number) => maxY + minY - y;

  const svgOutline = graph.boardOutline.found
    ? `<rect x="${graph.boardOutline.bboxMil.minX}" y="${fy(graph.boardOutline.bboxMil.maxY)}" width="${graph.boardOutline.bboxMil.maxX - graph.boardOutline.bboxMil.minX}" height="${graph.boardOutline.bboxMil.maxY - graph.boardOutline.bboxMil.minY}" fill="#0f291e" stroke="#facc15" stroke-width="${Math.max(4, vw * 0.004)}" rx="8" />`
    : "";

  const svgPours = graph.pours
    .map((p) => {
      const color = p.layerId === 1 ? "rgba(239,68,68,0.12)" : "rgba(59,130,246,0.12)";
      const stroke = p.layerId === 1 ? "#ef4444" : "#3b82f6";
      const cls = p.layerId === 1 ? "layer-top" : "layer-bot";
      return `<rect class="${cls}" x="${p.bbox.minX}" y="${fy(p.bbox.maxY)}" width="${Math.max(1, p.bbox.maxX - p.bbox.minX)}" height="${Math.max(1, p.bbox.maxY - p.bbox.minY)}" fill="${color}" stroke="${stroke}" stroke-dasharray="12 8" stroke-width="2" />`;
    })
    .join("\n");

  const svgTracks = graph.tracks
    .map((t) => {
      const color = t.layerId === 1 ? "#ef4444" : t.layerId === 2 ? "#3b82f6" : "#a855f7";
      const cls = t.layerId === 1 ? "layer-top" : t.layerId === 2 ? "layer-bot" : "layer-inner";
      return `<line class="${cls}" x1="${t.startX}" y1="${fy(t.startY)}" x2="${t.endX}" y2="${fy(t.endY)}" stroke="${color}" stroke-width="${Math.max(3, t.widthMil)}" stroke-linecap="round"><title>${esc(t.netName || "NoNet")} | L${t.layerId} | ${t.widthMm.toFixed(3)}mm</title></line>`;
    })
    .join("\n");

  const svgVias = graph.vias
    .map(
      (v) =>
        `<g class="layer-via"><circle cx="${v.x}" cy="${fy(v.y)}" r="${Math.max(6, v.diameterMil / 2)}" fill="#eab308" stroke="#fef08a" stroke-width="1.5" /><circle cx="${v.x}" cy="${fy(v.y)}" r="${Math.max(3, v.holeDiameterMil / 2)}" fill="#0b1120" /><title>Via ${esc(v.netName)} (${(v.holeDiameterMil * 0.0254).toFixed(2)}/${(v.diameterMil * 0.0254).toFixed(2)}mm)</title></g>`
    )
    .join("\n");

  const svgPads = graph.pads
    .map(
      (p) =>
        `<circle class="layer-pad" cx="${p.x}" cy="${fy(p.y)}" r="${Math.max(8, p.widthMil / 2)}" fill="#22c55e" fill-opacity="0.7" stroke="#86efac" stroke-width="1.5"><title>Pad ${esc(p.num)} (${esc(p.netName)})</title></circle>`
    )
    .join("\n");

  const fontSize = Math.max(18, Math.round(vw * 0.018));
  const svgComps = graph.pcbComponents
    .map(
      (c) =>
        `<g class="layer-comp"><rect x="${c.x - 24}" y="${fy(c.y) - 18}" width="48" height="36" rx="4" fill="#1e293b" stroke="#94a3b8" stroke-width="2" /><text x="${c.x}" y="${fy(c.y) + fontSize * 0.35}" text-anchor="middle" fill="#f8fafc" font-size="${fontSize}" font-family="monospace">${esc(c.designator)}</text><title>${esc(c.designator)} | ${esc(c.value || c.deviceName)} | LCSC: ${esc(c.lcscPart || "N/A")}</title></g>`
    )
    .join("\n");

  const svgMarkers = report.findings
    .filter((f) => f.locationMil)
    .map((f, idx) => {
      const loc = f.locationMil!;
      const col = f.severity === "error" ? "#f43f5e" : "#f59e0b";
      const r = Math.max(18, vw * 0.018);
      return `<g class="layer-issue"><circle cx="${loc.x}" cy="${fy(loc.y)}" r="${r}" fill="${col}" fill-opacity="0.28" stroke="${col}" stroke-width="3" /><text x="${loc.x}" y="${fy(loc.y) + fontSize * 0.3}" text-anchor="middle" fill="#fff" font-size="${Math.round(fontSize * 0.85)}" font-weight="bold">!${idx + 1}</text><title>[${esc(f.ruleId)}] ${esc(f.title)}: ${esc(f.message)}</title></g>`;
    })
    .join("\n");

  const badgeColor = report.score >= 85 ? "#10b981" : report.score >= 60 ? "#f59e0b" : "#ef4444";

  const findingRows = report.findings
    .map(
      (f, i) => `<tr>
        <td><span class="sev sev-${f.severity}">${f.severity.toUpperCase()}</span></td>
        <td><code>${esc(f.ruleId)}</code></td>
        <td>${esc(f.category)}</td>
        <td><strong>#${i + 1} ${esc(f.title)}</strong><div class="msg">${esc(f.message)}</div><div class="sug">建议：${esc(f.suggestion)}</div></td>
        <td>${f.measuredValue !== undefined ? `${f.measuredValue}${f.unit ?? ""}` : "-"}</td>
      </tr>`
    )
    .join("\n");

  const powerRows = report.powerPhysics
    .map(
      (p) => `<tr>
        <td><code>${esc(p.netName)}</code></td>
        <td>${p.minWidthMm} mm</td>
        <td>${p.totalLengthMm} mm</td>
        <td>${p.assumedCurrentA} A</td>
        <td>${p.maxCurrentAt10C_A} A</td>
        <td>${p.estimatedTempRiseC} °C</td>
        <td>${p.voltageDropMv} mV</td>
        <td><span class="sev sev-${p.status === "PASS" ? "info" : p.status === "WARN" ? "warning" : "error"}">${p.status}</span></td>
      </tr>`
    )
    .join("\n");

  const impRows = report.impedanceAnalysis
    .map(
      (z) => `<tr>
        <td><code>${esc(z.netName)}</code></td>
        <td>L${z.layerId}</td>
        <td>${z.traceWidthMm} mm</td>
        <td>${z.z0Ohm} Ω</td>
        <td>${z.targetOhm} Ω</td>
        <td>${z.deviationPercent}%</td>
        <td><span class="sev sev-${z.status === "PASS" ? "info" : "warning"}">${z.status}</span></td>
      </tr>`
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>eprj3-forge 硬件工程核验报告 — ${esc(report.projectName)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1120; color: #e2e8f0; }
  header { padding: 20px 28px; background: #111827; border-bottom: 1px solid #1f2937; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 16px; }
  h1 { margin: 0; font-size: 20px; }
  .sub { color: #94a3b8; font-size: 13px; margin-top: 4px; }
  .score-box { display: flex; align-items: center; gap: 14px; background: #0f172a; padding: 10px 18px; border-radius: 10px; border: 1px solid #334155; }
  .score-num { font-size: 32px; font-weight: 800; color: ${badgeColor}; }
  main { max-width: 1360px; margin: 0 auto; padding: 24px; display: grid; gap: 22px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; }
  .kpi { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 14px 16px; }
  .kpi-label { font-size: 12px; color: #94a3b8; }
  .kpi-val { font-size: 22px; font-weight: 700; margin-top: 4px; }
  .card { background: #111827; border: 1px solid #1f2937; border-radius: 12px; padding: 18px; }
  .card h2 { margin: 0 0 12px 0; font-size: 16px; color: #f8fafc; }
  .controls { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; font-size: 13px; }
  .controls label { cursor: pointer; background: #1e293b; padding: 4px 10px; border-radius: 6px; }
  svg { width: 100%; height: 460px; background: #060a14; border-radius: 8px; border: 1px solid #1f2937; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 10px; border-bottom: 1px solid #1f2937; vertical-align: top; }
  th { color: #94a3b8; font-weight: 600; }
  .sev { padding: 2px 8px; border-radius: 99px; font-size: 11px; font-weight: 700; }
  .sev-error { background: rgba(239,68,68,0.2); color: #fca5a5; }
  .sev-warning { background: rgba(245,158,11,0.2); color: #fcd34d; }
  .sev-info { background: rgba(16,185,129,0.2); color: #6ee7b7; }
  .msg { color: #cbd5e1; margin-top: 4px; }
  .sug { color: #93c5fd; margin-top: 3px; font-size: 12px; }
  code { background: #1e293b; padding: 2px 6px; border-radius: 4px; font-family: ui-monospace, monospace; }
</style>
</head>
<body>
<header>
  <div>
    <h1>eprj3-forge 硬件工程核验报告 · ${esc(report.projectName)}</h1>
    <div class="sub">工艺规范：${esc(report.profileLabel)} | 生成时间：${esc(report.timestamp)} | 耗时：${report.durationMs} ms</div>
  </div>
  <div class="score-box">
    <div class="score-num">${report.score}</div>
    <div>
      <div style="font-weight:700;font-size:15px;">评级 ${report.grade} (${report.passed ? "PASS" : "BLOCKED"})</div>
      <div style="font-size:12px;color:#94a3b8;">错误 ${report.summary.errors} · 警告 ${report.summary.warnings} · 提示 ${report.summary.infos}</div>
    </div>
  </div>
</header>
<main>
  <div class="kpi-grid">
    <div class="kpi"><div class="kpi-label">板框尺寸</div><div class="kpi-val">${graph.boardOutline.found ? `${graph.boardOutline.widthMm} × ${graph.boardOutline.heightMm} mm` : "未定义"}</div></div>
    <div class="kpi"><div class="kpi-label">铜层数 / 规则</div><div class="kpi-val">${graph.copperLayerCount} 层 · ${graph.designRules.copperThicknessOz}oz</div></div>
    <div class="kpi"><div class="kpi-label">器件 (SCH / PCB)</div><div class="kpi-val">${graph.stats.schComponentCount} / ${graph.stats.pcbComponentCount}</div></div>
    <div class="kpi"><div class="kpi-label">网络 / 走线 / 过孔</div><div class="kpi-val">${graph.stats.netCount} / ${graph.stats.trackCount} / ${graph.stats.viaCount}</div></div>
    <div class="kpi"><div class="kpi-label">总布线长度</div><div class="kpi-val">${graph.stats.totalTrackLengthMm} mm</div></div>
  </div>

  <div class="card">
    <h2>PCB 版图与缺陷空间定位视图 (SVG)</h2>
    <div class="controls">
      <label><input type="checkbox" checked onchange="toggleCls('layer-top', this.checked)"> Top 铜层 (红)</label>
      <label><input type="checkbox" checked onchange="toggleCls('layer-bot', this.checked)"> Bottom 铜层 (蓝)</label>
      <label><input type="checkbox" checked onchange="toggleCls('layer-via', this.checked)"> 过孔 (黄)</label>
      <label><input type="checkbox" checked onchange="toggleCls('layer-comp', this.checked)"> 器件位号</label>
      <label><input type="checkbox" checked onchange="toggleCls('layer-issue', this.checked)"> 缺陷标记 (!)</label>
    </div>
    <svg viewBox="${vx} ${vy} ${vw} ${vh}" preserveAspectRatio="xMidYMid meet">
      ${svgOutline}
      ${svgPours}
      ${svgTracks}
      ${svgPads}
      ${svgVias}
      ${svgComps}
      ${svgMarkers}
    </svg>
  </div>

  <div class="card">
    <h2>审查发现清单 (${report.findings.length})</h2>
    ${report.findings.length === 0 ? "<p style='color:#6ee7b7;'>未发现任何 DFM / 等效性 / 电热风险，工程已就绪！</p>" : `<table><thead><tr><th>级别</th><th>规则</th><th>维度</th><th>详情与修复建议</th><th>实测值</th></tr></thead><tbody>${findingRows}</tbody></table>`}
  </div>

  ${report.powerPhysics.length > 0 ? `<div class="card"><h2>电源网络载流温升与直流压降分析（IPC-2221 曲线拟合，采用 IPC-2152 保留的保守内层曲线 k=0.024）</h2><table><thead><tr><th>网络</th><th>最窄线宽</th><th>总长</th><th>估算电流</th><th>10°C载流</th><th>预估温升</th><th>IR 压降</th><th>状态</th></tr></thead><tbody>${powerRows}</tbody></table></div>` : ""}

  ${report.impedanceAnalysis.length > 0 ? `<div class="card"><h2>高速网络微带线特性阻抗 (Z0) 分析</h2><table><thead><tr><th>网络</th><th>层</th><th>线宽</th><th>计算 Z0</th><th>目标 Z0</th><th>偏差</th><th>状态</th></tr></thead><tbody>${impRows}</tbody></table></div>` : ""}
</main>
<script>
function toggleCls(cls, show) {
  document.querySelectorAll('.' + cls).forEach(el => { el.style.display = show ? '' : 'none'; });
}
</script>
</body>
</html>`;
}
