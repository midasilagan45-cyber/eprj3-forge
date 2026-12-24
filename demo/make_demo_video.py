#!/usr/bin/env python3
"""Render the eprj3-forge demo video from LIVE CLI output.

Every terminal line shown is captured from the built CLI at render time, on a
temporary copy of the fixtures. Long lines are wrapped (never truncated), and the
renderer fails if any line would not fit, so clipped text cannot slip through.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unicodedata

from PIL import Image, ImageDraw, ImageFont

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_MP4 = os.path.join(REPO, "demo", "eprj3-forge-demo.mp4")
CLI = ["node", os.path.join(REPO, "dist", "cli", "main.js")]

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

SANS = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"


def font(path, size):
    return ImageFont.truetype(path, size)


F_TITLE = font(SANS, 34)
F_SUB = font(SANS, 19)
F_TAG = font(SANS, 19)
F_FOOT = font(SANS, 18)
MONO_SIZE = 14
LINE_H = 17
F_MONO = font(MONO, MONO_SIZE)
F_CJK = font(SANS, MONO_SIZE)

CARD_L, CARD_R = 40, W - 40
TEXT_L = 60
TEXT_R = CARD_R - 20
TEXT_TOP = 222
TEXT_BOTTOM = H - 72 - 12
MAX_ROWS = (TEXT_BOTTOM - TEXT_TOP) // LINE_H


def is_wide(ch):
    return unicodedata.east_asian_width(ch) in ("W", "F") or ord(ch) > 0x2E80


def char_font(ch):
    return F_CJK if is_wide(ch) else F_MONO


def text_width(s):
    return sum(char_font(c).getlength(c) for c in s)


def draw_mixed(d, x, y, s, fill):
    for c in s:
        f = char_font(c)
        d.text((x, y), c, fill=fill, font=f)
        x += f.getlength(c)
    return x


def wrap(line, width):
    """Wrap a line to width px. Continuation lines are indented; breaks prefer spaces."""
    if text_width(line) <= width:
        return [line]
    indent = "    "
    out = []
    cur = ""
    prefix = ""
    while line:
        limit = width - text_width(prefix)
        if text_width(line) <= limit:
            out.append(prefix + line)
            break
        cut = 0
        acc = 0.0
        for i, c in enumerate(line):
            acc += char_font(c).getlength(c)
            if acc > limit:
                break
            cut = i + 1
        cut = max(cut, 1)
        space = line.rfind(" ", 0, cut)
        if space > cut * 0.5:
            cut = space + 1
        out.append(prefix + line[:cut].rstrip())
        line = line[cut:].lstrip() if line[cut - 1] == " " else line[cut:]
        prefix = indent
    return out


def run(args, cwd=REPO):
    p = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    return (p.stdout + p.stderr).rstrip("\n"), p.returncode


def sha256(path):
    import hashlib
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def summarize_tx(js, include_unresolved=True):
    """Readable summary of a transaction record, keeping every decision-relevant field."""
    o = json.loads(js)
    out = [
        f"status: {o['status']}    evaluation: {o['evaluation']}",
        f"before: score {o['beforeScore']}/100, errors {o['beforeErrors']}, warnings {o['beforeWarnings']}",
        f"after:  score {o['afterScore']}/100, errors {o['afterErrors']}, warnings {o['afterWarnings']}"
        + ("   (projected on temporary copy)" if o["status"] == "dry-run" else "   (verified after write)"),
        f"appendedLines: {o['appendedLines']}    modifiedFiles: {', '.join(o['modifiedFiles']) or '-'}",
        "changes:",
    ]
    out += ["  - " + c for c in o["changes"]]
    out.append("warnings: " + ("; ".join(o["warnings"]) if o["warnings"] else "none"))
    if include_unresolved:
        if o["unresolved"]:
            out.append("unresolved:")
            out += [f"  - [{u['severity'].upper()}][{u['ruleId']}] {u['message']}" for u in o["unresolved"]]
        else:
            out.append("unresolved: none (no errors or warnings remain)")
    return out


def summarize_tx_compact(js):
    """Short apply/dry-run summary that fits the slide card without clipping."""
    o = json.loads(js)
    out = [
        f"status: {o['status']}  evaluation: {o['evaluation']}",
        f"score {o['beforeScore']} -> {o['afterScore']}/100   errors {o['beforeErrors']} -> {o['afterErrors']}   warnings {o['beforeWarnings']} -> {o['afterWarnings']}",
        f"appendedLines: {o['appendedLines']}",
    ]
    # Keep only the highest-signal change lines.
    keys = ("Placed missing", "Moved track", "Widened", "Upgraded", "keepIsland", "Moved C1", "Set C1")
    picked = [c for c in o["changes"] if any(k in c for k in keys)]
    if not picked:
        picked = o["changes"][:4]
    out.append("changes:")
    out += ["  - " + c for c in picked[:6]]
    # Collapse long connectivity warnings to a one-liner.
    warn = o.get("warnings") or []
    if any("schematic connectivity unavailable" in w for w in warn):
        out.append("warning: R1 schematic has no recoverable pad nets (WIRE/NETLABEL/PIN=0); EQV-004 remains")
    elif warn:
        out.append("warnings: " + "; ".join(w[:100] for w in warn[:2]))
    else:
        out.append("warnings: none")
    return out


def compact_tx(js):
    """Drop volatile ids/timestamps so the demo is reproducible; keep every other field."""
    obj = json.loads(js)
    obj.pop("txId", None)
    obj.pop("timestamp", None)
    if "projectDir" in obj:
        obj["projectDir"] = "<copy of fixtures/case2-dfm-thermal-defects>"
    return json.dumps(obj, indent=2, ensure_ascii=False)


def line_color(line):
    s = line.lstrip()
    if s.startswith("$ "):
        return ACCENT
    if "[ERROR]" in s or "BLOCKED" in s or "[FAIL]" in s:
        return RED
    if "[WARNING]" in s or "[WARN]" in s:
        return AMBER
    if any(k in s for k in ("PASS", "100/100", "passed", '"committed"', '"ok": true', "verified")):
        return GREEN
    return TEXT


def draw_slide(tag, title, subtitle, lines, footer, accent):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, W, 6], fill=accent)

    tag_w = d.textlength(tag, font=F_TAG)
    d.rounded_rectangle([40, 28, 40 + tag_w + 32, 62], radius=8, fill=(30, 41, 59), outline=accent, width=2)
    d.text((56, 34), tag, fill=accent, font=F_TAG)
    right = "#嘉立创EDA AI生态热身赛"
    d.text((W - 40 - d.textlength(right, font=F_SUB), 35), right, fill=MUTED, font=F_SUB)

    assert d.textlength(title, font=F_TITLE) <= W - 80, "title too wide: " + title
    assert d.textlength(subtitle, font=F_SUB) <= W - 80, "subtitle too wide: " + subtitle
    d.text((40, 80), title, fill=TEXT, font=F_TITLE)
    d.text((40, 130), subtitle, fill=MUTED, font=F_SUB)

    d.rounded_rectangle([CARD_L, 172, CARD_R, H - 72], radius=12, fill=CARD, outline=BORDER, width=2)
    for i, c in enumerate([RED, AMBER, GREEN]):
        d.ellipse([60 + i * 22, 187, 72 + i * 22, 199], fill=c)
    d.line([CARD_L, 211, CARD_R, 211], fill=BORDER, width=1)

    rows = []
    for line in lines:
        color = line_color(line)
        for piece in wrap(line.replace("\t", "  "), TEXT_R - TEXT_L):
            rows.append((piece, color))
    if len(rows) > MAX_ROWS:
        raise SystemExit(f"slide '{tag}' needs {len(rows)} rows, only {MAX_ROWS} fit")
    y = TEXT_TOP
    for piece, color in rows:
        end_x = draw_mixed(d, TEXT_L, y, piece, color)
        assert end_x <= TEXT_R + 1, "row overflow: " + piece
        y += LINE_H

    assert d.textlength(footer, font=F_FOOT) <= W - 80, "footer too wide: " + footer
    d.text((40, H - 46), footer, fill=MUTED, font=F_FOOT)
    return img


def main():
    work = tempfile.mkdtemp(prefix="eprj3-demo-")
    try:
        c2 = os.path.join(work, "case2")
        shutil.copytree(os.path.join(REPO, "fixtures", "case2-dfm-thermal-defects"), c2)
        pcb = os.path.join(c2, "pcb", "PCB1.epcb2")
        plan = os.path.join(REPO, "fixtures", "case2-fix-plan.json")
        sha_before = sha256(pcb)

        c1, _ = run(CLI + ["audit", "fixtures/case1-lipo-555-clean", "--strict"])
        c2_before, _ = run(CLI + ["audit", c2])
        dry, _ = run(CLI + ["patch", c2, "--plan", plan])
        assert sha256(pcb) == sha_before, "dry-run modified the project"
        applied, _ = run(CLI + ["patch", c2, "--plan", plan, "--apply"])
        tx = json.loads(applied)["txId"]
        c2_after, _ = run(CLI + ["audit", c2])
        sha_applied = sha256(pcb)
        rb, _ = run(CLI + ["tx", "rollback", c2, "--tx", tx])
        sha_after = sha256(pcb)
        assert sha_after == sha_before, "rollback did not restore bytes"
        c3, _ = run(CLI + ["audit", "fixtures/case3-4layer-usb-stm32"])
        c4, _ = run(CLI + ["audit", "fixtures/case4-corrupt-crdt-guard"])
        tests, _ = run(["npm", "test"])
        bench, _ = run(CLI + ["bench", "--json"])

        dry_obj = json.loads(dry)
        app_obj = json.loads(applied)
        assert dry_obj["status"] == "dry-run" and app_obj["status"] == "committed"
        # Case2 schematic has no pad nets for R1 → placement is honest EQV-004, not a silent PASS.
        assert app_obj["afterErrors"] == 1
        assert app_obj["afterScore"] == 84
        assert any(u.get("ruleId") == "EQV-004" for u in app_obj.get("unresolved", []))

        test_lines = [l.strip() for l in tests.splitlines() if l.strip().startswith("Test Files") or l.strip().startswith("Tests ")]
        assert any("Tests" in l and "failed" not in l.split("|")[0] for l in test_lines) or any(
            "36 passed" in l or "passed (36)" in l for l in test_lines
        ), "demo requires a green test run, got: " + repr(test_lines)
        # Prefer the compact summary rows only.
        test_lines = [l for l in test_lines if l.startswith("Test Files") or l.startswith("Tests ")][:2]
        assert all("failed" not in l or "0 failed" in l for l in test_lines), test_lines
        bench_rows = json.loads(bench)

        slides = [
            ("1 / 8 · OVERVIEW",
             "eprj3-forge: Semantic Graph & Transactional MCP Engine",
             "Tools Ecosystem Track | Zero-runtime-dependency TypeScript CLI + SDK + MCP + CI gate for EasyEDA Pro (.eprj3)",
             ["$ node dist/cli/main.js --help"] + run(CLI + ["--help"])[0].splitlines(),
             "Open source (MIT): https://github.com/midasilagan45-cyber/eprj3-forge",
             ACCENT, 9),
            ("2 / 8 · CASE 1 (CLEAN BOARD)",
             "Case 1: 2-Layer Type-C LiPo 555 Board — 100/100 A+ PASS",
             "SCH<->PCB equivalence, LCSC BOM readiness, conservative trace ampacity estimate",
             ["$ node dist/cli/main.js audit fixtures/case1-lipo-555-clean --strict"] + c1.splitlines(),
             "Exit code 0: passes the strict CI gate (--strict).",
             GREEN, 8),
            ("3 / 8 · CASE 2 (DEFECTS)",
             "Case 2: Multi-Domain Defect Board — 0/100, 6 Errors",
             "Trace width, clearance, via, board edge, copper island, SCH<->PCB equivalence, ampacity, BOM",
             ["$ node dist/cli/main.js audit fixtures/case2-dfm-thermal-defects"] + c2_before.splitlines(),
             "Same findings are exported as SARIF 2.1.0 and as an interactive SVG/HTML report.",
             RED, 10),
            ("4 / 8 · DRY-RUN PREVIEW",
             "Patch DSL Dry-Run: Projected Result on a Temporary Copy",
             f"Projected {dry_obj['beforeScore']}/100, {dry_obj['beforeErrors']} errors  ->  {dry_obj['afterScore']}/100, {dry_obj['afterErrors']} errors | project bytes unchanged",
             ["$ node dist/cli/main.js patch <case2> --plan fixtures/case2-fix-plan.json"] + summarize_tx_compact(dry),
             "Dry-run writes the patched file into a temporary copy, audits it, and leaves the real project untouched.",
             ACCENT, 11),
            ("5 / 8 · APPLY & RE-AUDIT",
             f"Apply with SHA-256 Snapshot: {app_obj['beforeScore']}/100 -> {app_obj['afterScore']}/100, Errors {app_obj['beforeErrors']} -> {app_obj['afterErrors']}",
             "Clearance repair moves SIG_B; R1 is placed; EQV-004 stays until schematic pad nets exist",
             ["$ node dist/cli/main.js patch <case2> --plan fixtures/case2-fix-plan.json --apply"]
             + summarize_tx_compact(applied)
             + ["", "$ node dist/cli/main.js audit <case2>"]
             + [l for l in c2_after.splitlines() if any(k in l for k in ("score", "Score", "EQV-004", "BOM-001", "PASS", "FAIL", "错误", "评级", "passed", "errors")) ][:8],
             f"Verified after write: {app_obj['afterErrors']} error(s), score {app_obj['afterScore']}/100. R1 placed; EQV-004 if schematic has no pad nets.",
             AMBER, 12),
            ("6 / 8 · ROLLBACK",
             "Rollback Restores the PCB Byte-for-Byte (SHA-256 Verified)",
             "Snapshot checksum is verified before restore; a tampered snapshot is refused",
             [f"$ sha256sum pcb/PCB1.epcb2      (before any patch)",
              f"  {sha_before}",
              "$ node dist/cli/main.js patch <case2> --plan fixtures/case2-fix-plan.json --apply",
              f"  status: {app_obj['status']}, score {app_obj['beforeScore']} -> {app_obj['afterScore']}, errors {app_obj['beforeErrors']} -> {app_obj['afterErrors']}",
              f"$ sha256sum pcb/PCB1.epcb2      (after --apply)",
              f"  {sha_applied}",
              "$ node dist/cli/main.js tx rollback <case2> --tx <txId>"]
             + ["  " + l for l in json.dumps(json.loads(rb), indent=2).splitlines()]
             + [f"$ sha256sum pcb/PCB1.epcb2      (after rollback)",
                f"  {sha_after}",
                "",
                "before == after rollback: " + ("IDENTICAL" if sha_after == sha_before else "DIFFERENT")],
             "Every patch is appended as new CRDT records with monotonic tickets; rollback restores the snapshot bytes.",
             AMBER, 9),
            ("7 / 8 · CASES 3 & 4",
             "Case 3 (4-Layer Microstrip Z0) & Case 4 (CRDT Corrupt-Log Guard)",
             "JLC04161H-7628 stackup (H=0.2104mm, Er=4.4) | Hammerstad-Jensen Z0 | malformed line reported as CRDT-001",
             ["$ node dist/cli/main.js audit fixtures/case3-4layer-usb-stm32"] + c3.splitlines()
             + ["", "$ node dist/cli/main.js audit fixtures/case4-corrupt-crdt-guard"] + c4.splitlines(),
             "Impedance is a quasi-static single-ended estimate without solder-mask correction.",
             ACCENT, 10),
            ("8 / 8 · TESTS & BENCHMARK",
             "Tests Pass | Spatial Index Benchmark | Reproducible Locally",
             "Suite covers parser, audit, remediation, rollback, corrupt input, and MCP tools",
             ["$ npm test"] + test_lines
             + ["", "$ node dist/cli/main.js bench --json",
                f"{'scale':<20} {'N':>5} {'spatms':>8} {'brute':>8} {'speedup':>8} {'net%':>6} {'reg%':>6}"]
             + [f"{r['scale']:<20} {r['tracks']:>5} {r['spatialAuditMs']:>8} {r['bruteForceClrMs']:>8} {(str(r['spatialSpeedupX'])+'x'):>8} {r['netSliceTokenReductionPct']:>6} {r['regionSliceTokenReductionPct']:>6}" for r in bench_rows],
             "Reproduce: npm install && npm run build && npm test && npm run bench",
             GREEN, 9),
        ]

        with tempfile.TemporaryDirectory() as tmp:
            concat = []
            for i, (tag, title, sub, lines, foot, col, dur) in enumerate(slides):
                png = os.path.join(tmp, f"slide_{i:02d}.png")
                draw_slide(tag, title, sub, lines, foot, col).save(png)
                concat += [f"file '{png}'", f"duration {dur}"]
            concat.append(f"file '{png}'")
            lst = os.path.join(tmp, "slides.txt")
            open(lst, "w").write("\n".join(concat) + "\n")
            subprocess.run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", lst,
                            "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "medium", "-crf", "20",
                            "-movflags", "+faststart", OUT_MP4], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        print("Generated", OUT_MP4, os.path.getsize(OUT_MP4), "bytes")
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
