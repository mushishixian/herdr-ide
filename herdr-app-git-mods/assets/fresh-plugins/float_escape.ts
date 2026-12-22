/**
 * Esc closes the floating Fresh editor window.
 *
 * The floating editor is a herdr "window" overlay holding a Fresh terminal, so
 * herdr sends Esc to the terminal program. A custom normal-mode binding in
 * config.json runs `herdr_float_escape`: if this editor's attached herdr
 * terminal carries the `ide.float-session` label (set by openFloatingFresh),
 * ask the floating header mod to close the overlay. Other Fresh windows
 * (docked editor, prompts, popups) keep their default Esc behavior.
 */
const editor = getEditor();

/** Daemon name: FRESH_IDE_DAEMON, else --session-name from our cmdline. */
function deriveKey(): string {
  try {
    const fromEnv = editor.getEnv("FRESH_IDE_DAEMON");
    if (fromEnv) return fromEnv;
  } catch {}
  try {
    const raw = editor.readFile("/proc/self/cmdline") ?? "";
    const parts = raw.split("\u0000");
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === "--session-name" && parts[i + 1]) return parts[i + 1];
      if (parts[i].startsWith("--session-name=")) {
        const name = parts[i].slice("--session-name=".length);
        if (name) return name;
      }
    }
  } catch {}
  return "default";
}

const daemonKey = deriveKey();
let clientCache: { pid: string; terminal: string } | null = null;

function argvOf(pid: string): string[] | null {
  try {
    const raw = editor.readFile(`/proc/${pid}/cmdline`);
    if (!raw) return null;
    return raw.split("\u0000").filter((s) => s.length > 0);
  } catch {
    return null;
  }
}

/** A Fresh client attached to our daemon (`fresh ... -a <daemonKey> file`), not a server. */
function isAttachedClient(argv: string[] | null): boolean {
  if (!argv || argv.length === 0) return false;
  if ((argv[0].split("/").pop() ?? "") !== "fresh") return false;
  if (argv.includes("--server")) return false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--attach=${daemonKey}`) return true;
    if ((argv[i] === "-a" || argv[i] === "--attach") && argv[i + 1] === daemonKey) return true;
  }
  return false;
}

function terminalOf(pid: string): string | null {
  try {
    const raw = editor.readFile(`/proc/${pid}/environ`);
    if (!raw) return null;
    for (const kv of raw.split("\u0000")) {
      if (kv.startsWith("HC_TERMINAL_ID=")) {
        const id = kv.slice("HC_TERMINAL_ID=".length);
        return id || null;
      }
    }
  } catch {}
  return null;
}

/**
 * The herdr terminal this editor is shown in. The server's own HC_TERMINAL_ID
 * can be stale (the server outlives the pane it was started from), so prefer
 * the attached client's. Newest matching client wins when several exist.
 */
function attachedClientTerminal(): string | null {
  if (clientCache) {
    if (isAttachedClient(argvOf(clientCache.pid))) return clientCache.terminal;
    clientCache = null;
  }
  let pids: string[] = [];
  try {
    pids = editor
      .readDir("/proc")
      .map((e) => e.name)
      .filter((n) => /^\d+$/.test(n))
      .sort((a, b) => Number(b) - Number(a));
  } catch {
    return null;
  }
  for (const pid of pids) {
    if (!isAttachedClient(argvOf(pid))) continue;
    const terminal = terminalOf(pid);
    if (terminal) {
      clientCache = { pid, terminal };
      return terminal;
    }
  }
  return null;
}

function terminalId(): string | null {
  const fromClient = attachedClientTerminal();
  if (fromClient) return fromClient;
  try {
    return editor.getEnv("HC_TERMINAL_ID") || null;
  } catch {
    return null;
  }
}

function hcPath(): string {
  try {
    const home = editor.getEnv("HOME");
    if (home) return `${home}/.local/bin/hc`;
  } catch {}
  return "hc";
}

/** True while this editor's terminal is the floating editor window overlay. */
async function isFloatingEditor(): Promise<boolean> {
  const terminal = terminalId();
  if (!terminal) return false;
  try {
    const res = await editor.spawnProcess(hcPath(), ["get", terminal, "--json"]).result;
    if (res.exit_code !== 0) return false;
    const info = JSON.parse(res.stdout);
    return Boolean(info?.labels?.["ide.float-session"]);
  } catch {
    return false;
  }
}

registerHandler("herdr_float_escape", async function () {
  try {
    if (await isFloatingEditor()) {
      const cwd = editor.getCwd?.() || "/";
      const res = await editor.spawnProcess("herdr-app.exe", ["do", "ide-floating-header.close"], cwd).result;
      if (res.exit_code === 0) return;
    }
  } catch {}
  // Not floating, or the window is already gone: Fresh's default normal-mode Esc.
  editor.executeAction("remove_secondary_cursors");
});

editor.registerCommand(
  "Herdr: Close Floating Editor",
  "Close the floating Fresh editor window (Esc)",
  "herdr_float_escape",
  null,
);
