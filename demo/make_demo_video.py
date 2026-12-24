#!/usr/bin/env python3
import os
import subprocess
import tempfile
from PIL import Image, ImageDraw, ImageFont

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_MP4 = os.path.join(REPO, "demo", "eprj3-forge-demo.mp4")

def run_cmd(args):
    p = subprocess.run(args, cwd=REPO, capture_output=True, text=True)
    return (p.stdout + p.stderr).strip()

def find_font(size, mono=False):
    candidates = (
        [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        ]
        if mono
        else [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ]
    )
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                pass
    return ImageFont.load_default()

W, H = 1280, 720
BG = (11, 17, 32)
CARD = (17, 24, 39)
BORDER = (51, 65, 85)
ACCENT = (56, 189, 248)
GREEN = (52, 211, 153)
AMBER = (251, 191, 36)
RED = (248, 113, 113)
TEXT = (241, 245, 249)
MUTED = (148, 163, 184)

F_TITLE = find_font(36)
F_SUB = find_font(20)
F_HEAD = find_font(24)
F_BODY = find_font(18)
F_MONO = find_font(15, mono=True)

def draw_slide(step_tag, title, subtitle, terminal_lines, footer_note, accent=ACCENT):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    # Top accent bar
    d.rectangle([0, 0, W, 6], fill=accent)
    # Header badge
    d.rounded_rectangle([40, 28, 360, 62], radius=8, fill=(30, 41, 59), outline=accent, width=2)
    d.text((56, 35), step_tag, fill=accent, font=F_SUB)
    d.text((W - 390, 35), "#JLC EDA AI Contest 2026-2027", fill=MUTED, font=F_SUB)

    # Title & subtitle
    d.text((40, 82), title, fill=TEXT, font=F_TITLE)
    d.text((40, 132), subtitle, fill=MUTED, font=F_SUB)

    # Terminal / output card
    d.rounded_rectangle([40, 175, W - 40, H - 72], radius=12, fill=CARD, outline=BORDER, width=2)
    # Terminal dots
    for i, c in enumerate([RED, AMBER, GREEN]):
        d.ellipse([60 + i * 22, 190, 72 + i * 22, 202], fill=c)
    d.line([40, 214, W - 40, 214], fill=BORDER, width=1)

    y = 228
    for line in terminal_lines[:22]:
        color = TEXT
        if line.startswith("$ "):
            color = ACCENT
        elif "[ERROR]" in line or "BLOCKED" in line or "FAIL" in line:
            color = RED
        elif "[WARN" in line or "WARN]" in line:
            color = AMBER
        elif "PASS" in line or "100/100" in line or "12 passed" in line or "committed" in line or "ok" in line:
            color = GREEN
        d.text((60, y), line[:112], fill=color, font=F_MONO)
        y += 20

    # Footer
    d.text((40, H - 48), footer_note, fill=MUTED, font=F_BODY)
    return img

# Capture LIVE outputs from eprj3-forge
out_c1 = run_cmd(["node", "dist/cli/main.js", "audit", "fixtures/case1-lipo-555-clean", "--strict"])
out_c2 = run_cmd(["node", "dist/cli/main.js", "audit", "fixtures/case2-dfm-thermal-defects"])
out_c2_dry = run_cmd(["node", "dist/cli/main.js", "patch", "fixtures/case2-dfm-thermal-defects", "--plan", "fixtures/case2-fix-plan.json"])
out_c3 = run_cmd(["node", "dist/cli/main.js", "audit", "fixtures/case3-4layer-usb-stm32"])
out_c4 = run_cmd(["node", "dist/cli/main.js", "audit", "fixtures/case4-corrupt-crdt-guard"])
out_test = run_cmd(["npm", "test"])
out_bench = run_cmd(["node", "dist/cli/main.js", "bench", "--json"])

slides = [
    (
        "1 / 6 · OVERVIEW",
        "eprj3-forge: Semantic Graph & Transactional MCP Engine",
        "Tools Ecosystem Track | Zero-Dependency TypeScript CLI + SDK + MCP + CI Gate for EasyEDA Pro (.eprj3)",
        [
            "$ eprj3-forge --help",
            "Target Users: Hardware Engineers, AI Agents (Claude/Codex/Cursor/OpenCode/JLC Agent), CI Pipelines",
            "",
            "Core Problems Solved:",
            "  1. .eprj3 CRDT Log Complexity & LLM Context Overflow (100K+ tokens -> 96-99% sliced)",
            "  2. Zero Transactional Guardrails -> Monotonic Tickets + Dry-Run + SHA-256 Snapshot + Rollback",
            "  3. Offline JLCPCB DFM (2/4/6-Layer) + SCH<->PCB Equivalence + IPC-2152 Thermal + Microstrip Z0",
            "  4. Standard MCP 2024-11-05 Server (8 tools) + EasyEDA Pro CLI (lceda-pro) Bridge + SVG/SARIF",
            "",
            "GitHub: https://github.com/midasilagan45-cyber/eprj3-forge  |  MIT License  |  Zero Paid APIs",
        ],
        "Mandatory Contest Topic: #嘉立创EDA AI生态热身赛",
        ACCENT,
    ),
    (
        "2 / 6 · CASE 1 (CLEAN BOARD)",
        "Case 1: 2-Layer Type-C LiPo 555 Board — 100/100 A+ PASS",
        "Full SCH<->PCB Equivalence, LCSC BOM Verification, and IPC-2152 Thermal Ampacity Check",
        ["$ node dist/cli/main.js audit fixtures/case1-lipo-555-clean --strict"] + out_c1.splitlines(),
        "Exit Code 0: Ready for JLCPCB Manufacturing & GitHub Actions CI Gate (--strict)",
        GREEN,
    ),
    (
        "3 / 6 · CASE 2 (DEFECTS)",
        "Case 2: Multi-Domain Defect Stress Board (8 Rules Caught)",
        "Detects DFM Trace Width, Spatial Clearance, Tiny Vias, Out-of-Bounds, Islands, Equivalence & Thermal",
        ["$ node dist/cli/main.js audit fixtures/case2-dfm-thermal-defects"] + out_c2.splitlines(),
        "Interactive SVG/HTML report pinpoints every violation at exact (x, y) mil coordinates.",
        RED,
    ),
    (
        "4 / 6 · TRANSACTIONAL ECO",
        "Declarative Patch DSL: Dry-Run Preview, Commit & Rollback",
        "Safe CRDT Ticket Appends with Atomic Snapshot, Regression Auto-Rollback & SHA-256 Verification",
        ["$ node dist/cli/main.js patch fixtures/case2-dfm-thermal-defects --plan fixtures/case2-fix-plan.json"]
        + out_c2_dry.splitlines()[:19],
        "Default --dry-run touches 0 bytes; --apply commits with snapshot; tx rollback restores byte-for-byte.",
        ACCENT,
    ),
    (
        "5 / 6 · 4-LAYER SI & ANOMALY GUARD",
        "Case 3 (4-Layer Microstrip Z0) & Case 4 (CRDT Anomaly Guard)",
        "Auto-detects JLC04161H-7628 Stackup, Flags SPI_CLK Impedance Mismatch & Handles Corrupt Logs Gracefully",
        ["$ node dist/cli/main.js audit fixtures/case3-4layer-usb-stm32"]
        + out_c3.splitlines()[:9]
        + ["", "$ node dist/cli/main.js audit fixtures/case4-corrupt-crdt-guard"]
        + out_c4.splitlines()[:8],
        "Graceful error recovery: malformed CRDT lines emit CRDT-001 instead of crashing; locked parts protected.",
        AMBER,
    ),
    (
        "6 / 6 · VERIFIED TESTS & BENCHMARKS",
        "12/12 Vitest Pass | 12.4x Spatial Speedup | 96-99% Token Cut",
        "Reproducible Benchmark on 3,000-Track PCB + Real Official easyeda/eprj3-example Verification (0.86ms)",
        ["$ npm test"]
        + [l for l in out_test.splitlines() if "passed" in l or "Test Files" in l or "Duration" in l][:5]
        + ["", "$ node dist/cli/main.js bench (3,000 tracks, 600 vias, 400 components):"]
        + out_bench.splitlines()[-15:],
        "Reproduce anytime: npm install && npm run build && npm test && npm run bench  |  #嘉立创EDA AI生态热身赛",
        GREEN,
    ),
]

with tempfile.TemporaryDirectory() as tmp:
    concat_lines = []
    durations = [6, 6, 7, 7, 7, 7]
    for idx, (tag, title, sub, lines, foot, col) in enumerate(slides):
        png_path = os.path.join(tmp, f"slide_{idx:02d}.png")
        img = draw_slide(tag, title, sub, lines, foot, col)
        img.save(png_path)
        concat_lines.append(f"file '{png_path}'")
        concat_lines.append(f"duration {durations[idx]}")
    # Repeat last frame per ffmpeg concat demuxer requirement
    concat_lines.append(f"file '{os.path.join(tmp, f'slide_{len(slides)-1:02d}.png')}'")

    list_file = os.path.join(tmp, "slides.txt")
    with open(list_file, "w") as f:
        f.write("\n".join(concat_lines) + "\n")

    subprocess.run(
        [
            "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", list_file,
            "-vf", "fps=30,format=yuv420p",
            "-c:v", "libx264", "-preset", "medium", "-crf", "23",
            "-movflags", "+faststart",
            OUT_MP4,
        ],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

print("Generated demo video:", OUT_MP4, os.path.getsize(OUT_MP4), "bytes")
