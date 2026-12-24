import { execFileSync } from "node:child_process";

export interface EasyEdaCliStatus {
  available: boolean;
  executable: string | null;
  versionLine: string | null;
  commandsDiscovered: string[];
  mode: "desktop-bridge" | "offline-eprj3";
  note: string;
}

export interface EasyEdaCliResponse<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
}

/**
 * Auto-discover the official EasyEDA Pro CLI executable ('lceda-pro' or 'easyeda-pro')
 * following the runtime discovery contract in easyeda/easyeda-client-cli/cli-for-ai.md.
 */
export function detectEasyEdaCli(): EasyEdaCliStatus {
  const candidates = [
    process.env["EASYEDA_CLI_PATH"],
    "lceda-pro",
    "easyeda-pro",
  ].filter((x): x is string => Boolean(x && x.trim()));

  for (const bin of candidates) {
    try {
      const stdout = execFileSync(bin, ["--help"], {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const versionLine = lines[0] ?? "EasyEDA Pro CLI";
      const commandsDiscovered = lines
        .filter((l) => /^[a-z][a-z0-9-]*\s{2,}/.test(l))
        .map((l) => l.split(/\s+/)[0]!)
        .slice(0, 30);

      return {
        available: true,
        executable: bin,
        versionLine,
        commandsDiscovered,
        mode: "desktop-bridge",
        note: "Desktop EasyEDA Pro CLI bridge is ready for live session/export commands.",
      };
    } catch {
      // Try next candidate
    }
  }

  return {
    available: false,
    executable: null,
    versionLine: null,
    commandsDiscovered: [],
    mode: "offline-eprj3",
    note: "EasyEDA Pro desktop client not detected in PATH; running in zero-dependency offline .eprj3 mode (all parser, graph, audit, physics, tx, and MCP features work natively).",
  };
}

/**
 * Execute an EasyEDA Pro CLI command and parse its uniform JSON envelope.
 */
export function runEasyEdaCliCommand<T = unknown>(args: string[]): EasyEdaCliResponse<T> {
  const status = detectEasyEdaCli();
  if (!status.available || !status.executable) {
    return {
      ok: false,
      error: "EasyEDA Pro desktop CLI ('lceda-pro' / 'easyeda-pro') is not installed on this machine. Use offline .eprj3 commands or set EASYEDA_CLI_PATH.",
    };
  }
  try {
    const out = execFileSync(status.executable, args, {
      encoding: "utf8",
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out) as EasyEdaCliResponse<T>;
  } catch (err) {
    return {
      ok: false,
      error: (err as Error).message,
    };
  }
}
