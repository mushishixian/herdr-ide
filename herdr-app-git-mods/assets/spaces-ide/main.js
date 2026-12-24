// Workspace spaces grouped by folder: folder name represents the space,
// with each running CLI/IDE agent listed underneath in a tree (icon, concise title, status).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  spaces,
  agents,
  terminals,
  machines,
  panes,
  focused,
  run,
  openOverlay,
  exec,
  hc,
  theme,
  shared,
  setShared,
  watchFolder,
  window,
  layout,
  playSound,
  notify,
  settings,
  checking,
} from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

const RAIL_CELL = 32;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const normPath = (p) => String(p || "").replace(/[\\/]+$/, "");
const base = (p) => normPath(p).split(/[\\/]/).pop() || "";
const gitKey = (on, cwd) => JSON.stringify([on ?? null, normPath(cwd || "")]);
const where = (s, ps) => gitKey(s.machine ?? null, place(s, ps));
const rowKey = (s, p, ps, tcwd) => gitKey(s.machine ?? null, p.cwd || tcwd || place(s, ps) || s.folder || "");
const EDITOR_RE = /\b(fresh|nvim|vim|emacs|helix|hx|zed|code)\b/i;

// A pane with no recognised agent is still a session when it is a real terminal.
function isTerminalPane(p, tm, editorPane) {
  if (!p.terminal || p.mod) return false;
  if (editorPane && p.pane === editorPane) return false;
  const labels = tm?.labels ?? {};
  if (labels["ide.bottom-space"] || labels["ide.bottom-for"]) return false;
  if (labels["ide.editor"] === "1") return false;
  if (labels["ide.fresh-ctx"] === "1" && !labels["ide.agent"] && !labels["ide.agent_session"]) return false;
  if (/ — fresh$/i.test(p.title || "")) return false;
  if (EDITOR_RE.test(`${p.program?.key || ""} ${p.program?.name || ""} ${tm?.foreground?.name || ""}`)) return false;
  return p.program?.shell === true || p.program?.key === "program" || !p.program;
}

function terminalTitle(p, w) {
  const tab = (w.tabs ?? []).find((t) => t.id === p.tab);
  let osc = cleanPrefix(p.title || "").trim();
  // Drop titles that are only noise: a path, user@host:path, a bare shell name, an .exe path,
  // or the terminal's own address ("wsl/t33", "t10"), which is what a shell shows by default.
  if (
    /^[~/]|^[A-Za-z]:\\/.test(osc) ||
    /^[^\s@]+@[^\s:]+:/.test(osc) ||
    SHELL_RE.test(osc) ||
    /\.exe$/i.test(osc) ||
    osc === p.terminal ||
    /^(?:[\w.-]+\/)?t\d[0-9a-z]*$/i.test(osc)
  ) osc = "";
  const named = tab?.named && tab.panes === 1 && tab.name && !/^\d+$/.test(String(tab.name)) ? String(tab.name) : "";
  const prog = p.program?.name && !SHELL_RE.test(String(p.program.name).trim()) ? String(p.program.name).trim() : "";
  return p.name || osc || named || prog || "Terminal";
}

const FALLBACK = 60000;
const AT_ONCE = 6;

async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

const AGENT_META = {
  claude: { label: "Claude Code", icon: "icons/claude.svg", tint: false },
  codex: { label: "Codex", icon: "icons/codex.svg", tint: false },
  agy: { label: "Antigravity", icon: "icons/antigravity.svg", tint: false },
  gemini: { label: "Gemini", icon: "icons/gemini.svg", tint: true, color: "#60a5fa" },
  cmdc: { label: "Command Code", icon: "icons/command-code.svg", tint: true },
  codebuddy: { label: "CodeBuddy", icon: "icons/claude.svg", tint: true, color: "#10b981" },
  opencode: { label: "OpenCode", icon: "icons/opencode.svg", tint: true },
  cursor: { label: "Cursor", icon: "icons/cursor.svg", tint: true },
  copilot: { label: "Copilot", icon: "icons/copilot.svg", tint: true },
  pi: { label: "Pi", icon: "icons/pi.svg", tint: false },
  omp: { label: "OMP", icon: "icons/omp.svg", tint: false },
  goose: { label: "Goose", icon: "icons/goose.svg", tint: false },
  dsh: { label: "DSH", icon: "icons/dsh-tui.svg", tint: false },
  aider: { label: "Aider", icon: "icons/agent.svg", tint: true },
};

function agentKind(prog, title) {
  const s = String(prog || "").toLowerCase();
  const ti = String(title || "").toLowerCase();
  if (s.includes("fresh") || s.includes("nvim") || ti.includes("— fresh") || ti.includes(" - fresh")) return null;
  if (/antigravity|\bagy\b/.test(s)) return "agy";
  if (/cmdc|command[- ]?code/.test(s) || /command code|^⌘\s/.test(ti)) return "cmdc";
  if (/codebuddy|\bcbc\b/.test(s) || ti.includes("codebuddy")) return "codebuddy";
  if (s.includes("claude") || ti.includes("claude")) return "claude";
  if (s.includes("codex") || ti.includes("codex")) return "codex";
  if (s.includes("gemini") || ti.includes("gemini")) return "gemini";
  if (s.includes("opencode") || ti.includes("opencode")) return "opencode";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("copilot")) return "copilot";
  if (s.includes("goose")) return "goose";
  if (/\bdsh\b/.test(s)) return "dsh";
  if (/\baider\b/.test(s)) return "aider";
  if (/\bpi\b|pi-coding/.test(s)) return "pi";
  if (/\bomp\b|oh-my-pi/.test(s)) return "omp";
  return null;
}

const SPIN_CHARS = "\u2800-\u28FF\u25D0-\u25D3◐◓◑◒✢✣✤✥✦✧✩✪✫✬✭✮✯✰✱✲✳✴✵✶✷✸✹✺✻✼✽✾✿❀❁❂❃❇❈❉❊❋";
const SPIN_TITLE = new RegExp(`^\\s*[${SPIN_CHARS}]`, "u");
const SHELL_RE = /^(zsh|bash|sh|fish|dash|pwsh|powershell|cmd)$/i;

function isKnownCliAgent(p, tm) {
  const fgName = String(tm?.foreground?.name || "");
  if (p.program?.shell && (!fgName || SHELL_RE.test(fgName)) && !SPIN_TITLE.test(p.title || "")) return false;
  const prog = `${p.program?.key || ""} ${p.program?.id || ""} ${p.program?.name || ""} ${fgName} ${tm?.foreground?.argv?.[0] || ""}`;
  return Boolean(agentKind(prog, p.title)) || p.program?.agent === true || SPIN_TITLE.test(p.title || "");
}

function detectKind(p, tm, agInfo) {
  const fgName = String(tm?.foreground?.name || "");
  if (p.program?.shell && (!fgName || SHELL_RE.test(fgName)) && !agInfo && !SPIN_TITLE.test(p.title || "")) return null;
  const candidates = [
    agInfo?.app,
    p.app,
    p.program?.key,
    p.program?.id,
    p.program?.name,
    fgName,
    String(tm?.foreground?.argv?.[0] || "").split(/[\\/]/).pop(),
  ];
  for (const c of candidates) {
    const k = agentKind(c, p.title);
    if (k) return k;
  }
  if (p.program?.agent || agInfo || SPIN_TITLE.test(p.title || "")) {
    return agentKind("", p.title) || p.program?.key || "agent";
  }
  return null;
}

// Strip status prefixes ("✦ Working", "[ ! ] ", "⌘ ") so agent titles read cleanly.
const cleanPrefix = (s) =>
  String(s ?? "")
    .replace(/^(?:\[ [!.] \] |⌘\s*|[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();

function cleanAgentTitle(rawTitle, kind, folderName) {
  const raw = String(rawTitle || "").trim();
  if (!raw) return "";
  if (/^[~/]|^[A-Za-z]:\\/.test(raw) || /^[^\s@]+@[^\s:]+:/.test(raw)) return "";
  if (/^(?:[\w.-]+\/)?t\d[0-9a-z]*$/i.test(raw)) return "";
  if (kind === "agy" && /^agy(?:\s|$)/i.test(raw)) return "";

  let t = cleanPrefix(raw);
  if (!t) return "";

  if (kind === "cmdc" || raw.startsWith("⌘")) {
    const parts = t.split(/\s+·\s+/).map((x) => x.trim()).filter(Boolean);
    // Drop trailing model badge (e.g. "glm-5.3-flash", "claude-sonnet-...", "gpt-...")
    if (parts.length >= 2 && /^(?:glm|claude|gpt|deepseek|qwen|kimi|gemini|minimax|doubao|step|o[134]|sonnet|opus|haiku|flash|pro|auto|default)/i.test(parts[parts.length - 1])) {
      parts.pop();
    }
    if (parts.length >= 2 && parts[0].toLowerCase() === "command code" && folderName && parts[1].toLowerCase() === folderName.toLowerCase()) {
      parts.splice(1, 1);
    }
    t = parts.join(" · ");
  }

  if (/^(?:zsh|bash|sh|fish)$/i.test(t)) return "";
  return t;
}

function formatAge(ms) {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return "now";
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const SPIN_LINE = new RegExp(`^\\s*[${SPIN_CHARS}]\\s*\\S.{0,31}?(?:…|\\.\\.\\.)`, "u");
const WORKING_TEXT = /\(\s*\d+s\s*·|\b\d+s\s*·\s*(?:running|working|thinking|waiting)\b|Task running for a while|\brunning (?:REPL|command|tool|tools|task|tasks)\b|\bProcessing\b/i;

function classifyAgentOutput(raw, prevInfo, now, opts = {}) {
  const lines = (raw || "").split("\n").map((l) => l.replace(/\r$/, "").trim()).filter(Boolean);
  const tail = lines.slice(-14).join("\n");
  const bottom = lines.slice(-6).join("\n");
  const spinTitle = Boolean(opts.spinTitle);

  const hasInterruptHint = /esc to interrupt|ctrl\+c to interrupt|ctrl-c to interrupt|press esc to cancel|esc\s*(?:取消|中断)/i.test(lines.slice(-14).join("\n"));
  const hasWorkingLine = lines.slice(-14).some((l) => SPIN_LINE.test(l) || WORKING_TEXT.test(l));
  const promptLine = /^[❯›>$%]\s*(?:Ask your question|Ask anything|Type (?:a|your) message|Try\s+"[^"]*"|输入.*|.*)?$/i;
  const hasPromptGlyph = lines.slice(-5).some((l) => /^[❯›>](?:\s|$)/.test(l));
  const questionUI = /\bType something\b|^\s*❯\s*\d+\s*[.、)]|^\s*QUESTION\b|\(y\/n\)|\[y\/n\]|\[Y\/n\]|\[y\/N\]/im.test(lines.slice(-10).join("\n"));
  const atPrompt = !questionUI && ((lines.slice(-6).some((l) => promptLine.test(l)) || hasPromptGlyph) && !hasWorkingLine && !hasInterruptHint && !spinTitle);
  const isBlocked =
    questionUI ||
    (!atPrompt &&
      /\b(allow once|allow for this session|do you want to|approve|reject|select an option|press enter to confirm)\b|\(y\/n\)|\[y\/n\]|\[Y\/n\]|\[y\/N\]/i.test(lines.slice(-10).join("\n")));
  const hasWorkingVerb =
    !atPrompt &&
    /^(?:Thinking|Generating|Searching|Running|Executing|Reading|Writing|Editing|Working|Repairing|Tidying|Planning|Calling)\b/im.test(bottom);
  const hasWorkingSignal = spinTitle || hasInterruptHint || hasWorkingLine || hasWorkingVerb;
  const rawStatus = hasWorkingSignal ? "working" : isBlocked ? "blocked" : "idle";
  const workingSince = rawStatus === "working" ? (prevInfo?.rawStatus === "working" ? prevInfo.workingSince : now) : 0;
  const wasWorking = prevInfo?.rawStatus === "working" && (prevInfo.hasStrongWorking || now - (prevInfo.workingSince ?? now) >= 1200);

  let status = "idle";
  if (isBlocked) status = "blocked";
  else if (hasWorkingSignal) status = "working";
  else if (wasWorking && (atPrompt || rawStatus === "idle")) status = "done";
  else if (prevInfo && prevInfo.status === "done") status = "done";

  return {
    status,
    rawStatus,
    hasStrongWorking: spinTitle || hasInterruptHint || hasWorkingLine || Boolean(prevInfo?.rawStatus === "working" && prevInfo?.hasStrongWorking && rawStatus === "working"),
    workingSince,
    tail,
    doneAt: status === "done" ? (prevInfo?.doneAt || now) : 0,
  };
}

// Resolve concise titles for agents that don't expose them via terminal OSC title (agy, codex).
const TITLE_PROBE_PY = `
import glob, json, os, re, sqlite3, sys

def child_pids(root_pid):
    out, q = [str(root_pid)], [str(root_pid)]
    while q:
        p = q.pop(0)
        try:
            with open(f"/proc/{p}/task/{p}/children", "r") as f:
                for c in f.read().split():
                    if c not in out:
                        out.append(c)
                        q.append(c)
        except Exception:
            pass
    return out

def agy_sid_from_proc(pid):
    for p in child_pids(pid):
        for fd in glob.glob(f"/proc/{p}/fd/*"):
            try:
                t = os.readlink(fd)
                m = re.search(r"/\\.gemini/antigravity-cli/presence/([^/]+)\\.lock$", t)
                if m:
                    return m.group(1)
            except Exception:
                pass
    return None

def codex_sid_from_proc(pid):
    for p in child_pids(pid):
        for fd in glob.glob(f"/proc/{p}/fd/*"):
            try:
                t = os.readlink(fd)
                if "/.codex/sessions/" in t and t.endswith(".jsonl"):
                    meta = json.loads(open(t, encoding="utf-8").readline())
                    pl = meta.get("payload") or {}
                    sid = pl.get("id") or pl.get("session_id")
                    if sid:
                        return sid
            except Exception:
                pass
    return None

items = json.loads(sys.argv[1])
agy_conn = None
agy_db = os.path.expanduser("~/.gemini/antigravity-cli/conversation_summaries.db")
if any(it.get("kind") == "agy" for it in items) and os.path.isfile(agy_db):
    try:
        agy_conn = sqlite3.connect(f"file:{agy_db}?mode=ro", uri=True)
    except Exception:
        agy_conn = None

opencode_conn = None
opencode_db = os.path.expanduser("~/.local/share/opencode/opencode.db")
if any(it.get("kind") == "opencode" for it in items) and os.path.isfile(opencode_db):
    try:
        opencode_conn = sqlite3.connect(f"file:{opencode_db}?mode=ro", uri=True)
    except Exception:
        opencode_conn = None

codex_titles = None
def get_codex_titles():
    global codex_titles
    if codex_titles is not None:
        return codex_titles
    codex_titles = {}
    idx = os.path.expanduser("~/.codex/session_index.jsonl")
    if os.path.isfile(idx):
        try:
            with open(idx, encoding="utf-8") as f:
                for line in f:
                    try:
                        d = json.loads(line)
                        if d.get("id") and d.get("thread_name"):
                            codex_titles[d["id"]] = d["thread_name"]
                    except Exception:
                        pass
        except Exception:
            pass
    return codex_titles

res = {}
for it in items:
    addr = it["address"]
    kind = it.get("kind")
    sid = it.get("sessionId") or ""
    pid = it.get("pid")
    if not sid and pid:
        if kind == "agy":
            sid = agy_sid_from_proc(pid) or ""
        elif kind == "codex":
            sid = codex_sid_from_proc(pid) or ""
    title = ""
    if kind == "agy" and sid and agy_conn:
        try:
            row = agy_conn.execute(
                "SELECT title, preview FROM conversation_summaries WHERE conversation_id = ?",
                (sid,),
            ).fetchone()
            title = (row[0] if row else "") or ""
            if not title:
                r2 = agy_conn.execute(
                    "SELECT title FROM conversations_fts WHERE conversation_id = ? AND title != '' LIMIT 1",
                    (sid,),
                ).fetchone()
                title = (r2[0] if r2 else "") or ""
            if not title and row and row[1]:
                txt = re.sub(r"<[^>]+>", " ", row[1]).strip()
                title = txt.splitlines()[0].strip() if txt else ""
        except Exception:
            pass
    elif kind == "codex" and sid:
        title = get_codex_titles().get(sid, "")
    elif kind == "opencode" and sid and opencode_conn:
        for tbl in ("session_v2", "session"):
            try:
                row = opencode_conn.execute(
                    f"SELECT title FROM {tbl} WHERE id = ?",
                    (sid,),
                ).fetchone()
            except Exception:
                row = None
            if row and row[0]:
                title = row[0]
                break
    res[addr] = {"sessionId": sid or None, "title": title or None}

if agy_conn:
    agy_conn.close()
if opencode_conn:
    opencode_conn.close()
print(json.dumps(res))
`;

// Folder drops: dropping a folder (or a file, which opens its parent) opens it as a space.
const DROP_MAX = 5;
const UNC_WSL_RE = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/][^\\/]+(.*)$/i;
const DRIVE_RE = /^([A-Za-z]):(?:[\\/](.*))?$/;
const FILE_LEAF_RE = /\.[A-Za-z0-9]{1,6}$/;
const NODE_STAT_JS =
  "const fs=require('fs');console.log(JSON.stringify(process.argv.slice(1).map(p=>{try{return fs.statSync(p).isDirectory()}catch{return null}})))";

// Path as the machine sees it (Windows path or WSL UNC -> /mnt/x/... or /...). null = cannot open there.
function toMachinePath(p, machine) {
  if (!machine) return p;
  if (!/wsl/i.test(machine)) return null;
  const unc = UNC_WSL_RE.exec(p);
  if (unc) return unc[1].replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (p.startsWith("/")) return p;
  const drive = DRIVE_RE.exec(p);
  if (drive) {
    const rest = (drive[2] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return `/mnt/${drive[1].toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  return null;
}

// External drops: UNC WSL paths belong to the "wsl" machine, drive paths to this PC (null).
const machineOfWinPath = (p) => (/^[\\/]{2}wsl(?:\.localhost|\$)[\\/]/i.test(p) ? "wsl" : null);

// Parent folder of a path (either separator); keeps drive roots intact.
function parentOfPath(p) {
  const s = String(p);
  const up = s.replace(/[\\/]+[^\\/]*$/, "");
  if (/^[A-Za-z]:$/.test(up)) return `${up}\\`;
  return up || (s.startsWith("/") ? "/" : s);
}

// Case-insensitive on this PC (Windows paths), exact on other machines.
const folderKey = (p, machine) => (machine ? normPath(p) : normPath(p).toLowerCase());

// Stat the dropped paths locally: true = folder, false = file, null = unknown.
async function statDirs(paths) {
  try {
    const r = await exec("node", ["-e", NODE_STAT_JS, ...paths], { timeout: 5000 });
    const arr = JSON.parse(r.stdout);
    if (Array.isArray(arr) && arr.length === paths.length) return arr;
  } catch {}
  return paths.map(() => null);
}

// Folder to open for one dropped path (isDir from statDirs, or null to guess from the name).
function folderForDrop(p, isDir) {
  const leaf = String(p).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
  const isFolder = isDir ?? !FILE_LEAF_RE.test(leaf);
  return isFolder ? p : parentOfPath(p);
}

// Switch to the existing space for this folder on this machine, or create one.
function openFolderSpace(folder, machine) {
  const want = folderKey(folder, machine);
  const ps = panes();
  const hit = spaces().find(
    (s) =>
      (s.machine ?? null) === machine && (folderKey(place(s, ps), machine) === want || folderKey(s.folder, machine) === want),
  );
  if (hit) run("space.select", { id: hit.id });
  else run("space.new", { folder, ...(machine ? { machine } : {}) });
}

// targets: [{ folder, machine }] where machine is null for this PC. Dedupes, caps at DROP_MAX.
function openFolderTargets(targets) {
  const warned = new Set();
  const seen = new Set();
  const opens = [];
  for (const tg of targets) {
    const machine = tg.machine ?? null;
    const folder = toMachinePath(tg.folder, machine);
    if (folder == null) {
      if (!warned.has(machine)) {
        warned.add(machine);
        notify({ title: "Can't open here", body: `${machine} can't open folders from this PC`, level: "warning", timeout: 4000 });
      }
      continue;
    }
    const key = JSON.stringify([machine, folderKey(folder, machine)]);
    if (seen.has(key)) continue;
    seen.add(key);
    opens.push({ folder, machine });
  }
  for (const o of opens.slice(0, DROP_MAX)) openFolderSpace(o.folder, o.machine);
}

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {};
    this.checked = {};
    this.unsure = new Set();
    this.pending = new Set();
    this.busy = {};
    this.ready = {};
    this.at = {};
    this.watching = new Map();
    this.termAgent = {}; // terminal -> { status, rawStatus, tail, doneAt }
    this.spaceAgent = {}; // spaceId -> status
    this.agentChanged = {}; // terminal -> { s, at }
    this.titleCache = {}; // terminal -> { sessionId, title, checkedAt }
    this.lastProbeKey = {}; // terminal -> turn|title|focus
    this.lastProbedAt = {}; // terminal -> ms
    this.probingAgents = false;
    this.probingTitles = false;
    this.probeCursor = 0;
    this.lastDirtySeq = shared("ide.git.dirtySeq") ?? 0;
    this.lastRenderSig = "";
    this.lastAgeTick = 0;
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.pressedKey = null;
    this.over = null;
    this.filesDragOver = false; // a Files-pane drag hovers this sidebar
    this.lastFilesDragSeq = -1;
    this.lastDropKey = "";
    this.lastDropAt = 0;
    this.scroll = ScrollHandle.new();
    this.activeAt = -1;
    this.machines = [];
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch {
      this.reconnecting = {};
    }
    try {
      this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    } catch {
      this.folded = new Set();
    }
    try {
      const savedCh = JSON.parse(localStorage.getItem("spaces.agentChanged") ?? "{}");
      if (savedCh && typeof savedCh === "object" && !Array.isArray(savedCh)) this.agentChanged = savedCh;
    } catch {}
    try {
      const savedTitles = JSON.parse(localStorage.getItem("spaces.agentTitles") ?? "{}");
      if (savedTitles && typeof savedTitles === "object" && !Array.isArray(savedTitles)) {
        for (const [k, v] of Object.entries(savedTitles)) {
          if (v && typeof v === "object" && v.title) {
            this.titleCache[k] = { sessionId: v.sessionId ?? null, title: v.title, checkedAt: 0 };
          }
        }
      }
    } catch {}
    // Recent projects: folders of the spaces you switch to, newest first.
    // Stored in localStorage so the list survives app restarts.
    this.recentProjects = [];
    this.recentSeeded = false;
    try {
      const savedRecent = JSON.parse(localStorage.getItem("spaces.recentProjects") ?? "[]");
      if (Array.isArray(savedRecent)) {
        this.recentProjects = savedRecent.filter((e) => e && typeof e.folder === "string" && e.folder);
      }
    } catch {}
    if (checking()) return;
    this.refreshMachines(cx);
    cx.timer.every(15000, (cx2) => this.refreshMachines(cx2));
    cx.timer.every(1000, (cx2) => this.checkNew(cx2));
    cx.timer.every(1200, (cx2) => this.probeCustomAgents(cx2));
    cx.timer.every(5000, (cx2) => this.probeAgentTitles(cx2));
    this.probeAgentTitles(cx);
  }

  probeCustomAgents(cx) {
    if (this.probingAgents) return;
    const sp = spaces();
    const ps = panes();
    const terms = terminals();
    const termByAddr = new Map(terms.map((tm) => [tm.address, tm]));
    const targets = [];
    const tabToSpace = new Map();
    for (const s of sp) {
      for (const t of s.tabs ?? []) tabToSpace.set(t.id, s);
    }
    const now = Date.now();
    const liveTerminals = new Set();
    for (const p of ps) {
      if (!p.terminal || p.status) continue;
      const s = tabToSpace.get(p.tab);
      if (!s) continue;
      const tm = termByAddr.get(p.terminal);
      if (isKnownCliAgent(p, tm)) {
        liveTerminals.add(p.terminal);
        const kind = detectKind(p, tm, null) || "agent";
        const label = AGENT_META[kind]?.label || kind;
        const probeKey = `${tm?.turn ?? ""}|${p.title ?? ""}|${p.focused ? 1 : 0}|${s.active ? 1 : 0}`;
        const prevStatus = this.termAgent[p.terminal]?.status;
        const activeState = prevStatus === "working" || prevStatus === "blocked";
        const keyChanged = this.lastProbeKey[p.terminal] !== probeKey;
        const fallbackDue = tm?.turn == null && now - (this.lastProbedAt[p.terminal] ?? 0) >= 5000;
        const idleRefreshDue = now - (this.lastProbedAt[p.terminal] ?? 0) >= 20000;
        const shouldProbe = !this.termAgent[p.terminal] || activeState || keyChanged || fallbackDue || idleRefreshDue;
        targets.push({
          spaceId: s.id,
          spaceName: base(place(s, ps) || s.folder) || s.name || "Space",
          active: s.active,
          focused: p.focused,
          terminal: p.terminal,
          label,
          spinTitle: SPIN_TITLE.test(p.title || ""),
          probeKey,
          shouldProbe,
        });
      } else {
        delete this.termAgent[p.terminal];
        delete this.lastProbeKey[p.terminal];
        delete this.lastProbedAt[p.terminal];
      }
    }
    for (const k of Object.keys(this.termAgent)) {
      if (!liveTerminals.has(k)) {
        delete this.termAgent[k];
        delete this.lastProbeKey[k];
        delete this.lastProbedAt[k];
      }
    }
    if (!targets.length) {
      if (Object.keys(this.spaceAgent).length) {
        this.spaceAgent = {};
        cx.notify();
      }
      return;
    }

    const dueTargets = targets.filter((t) => t.shouldProbe);
    if (!dueTargets.length) return;

    // Round-robin slices of 12 so even >12 active agents stay fresh without flooding hc.
    const batchSize = 12;
    const start = dueTargets.length <= batchSize ? 0 : this.probeCursor % dueTargets.length;
    const batch = [];
    for (let i = 0; i < Math.min(batchSize, dueTargets.length); i++) {
      batch.push(dueTargets[(start + i) % dueTargets.length]);
    }
    this.probeCursor = (start + batch.length) % Math.max(1, dueTargets.length);

    this.probingAgents = true;
    cx.spawn(async (cx2) => {
      let uiChanged = false;
      try {
        const ts = Date.now();
        const winActive = Boolean(window()?.active);
        const soundsOn = settings()?.sounds?.enabled !== false;
        await Promise.all(
          batch.map(async (tg) => {
            try {
              const r = await hc(["read", tg.terminal, "--lines", "18"]);
              if (r.code !== 0) return;
              this.lastProbeKey[tg.terminal] = tg.probeKey;
              this.lastProbedAt[tg.terminal] = ts;
              const prev = this.termAgent[tg.terminal];
              const info = classifyAgentOutput(r.stdout, prev, ts, { spinTitle: tg.spinTitle });
              const becameDone = prev?.rawStatus === "working" && info.rawStatus === "idle" && info.status === "done";
              const becameBlocked = prev?.rawStatus !== "blocked" && info.rawStatus === "blocked";
              if (tg.active && tg.focused && winActive && info.status === "done") info.status = "idle";
              if (!prev || prev.status !== info.status) uiChanged = true;
              this.termAgent[tg.terminal] = info;
              if (becameDone) {
                if (soundsOn) playSound("done");
                if (!tg.active || !winActive) {
                  notify({ title: `${tg.label} 完成`, body: tg.spaceName, level: "success", timeout: 4000, action: { name: "agent.focus", args: { terminal: tg.terminal } } });
                }
              } else if (becameBlocked) {
                if (soundsOn) playSound("blocked");
                if (!tg.active || !winActive) {
                  notify({ title: `${tg.label} 等待确认`, body: tg.spaceName, level: "warning", timeout: 5000, action: { name: "agent.focus", args: { terminal: tg.terminal } } });
                }
              }
            } catch {}
          }),
        );
        const nextSpace = {};
        const rank = { blocked: 4, working: 3, done: 2, idle: 1 };
        for (const tg of targets) {
          const st = this.termAgent[tg.terminal]?.status;
          if (!st) continue;
          const cur = nextSpace[tg.spaceId];
          if (!cur || (rank[st] ?? 0) > (rank[cur] ?? 0)) nextSpace[tg.spaceId] = st;
        }
        const prevKeys = Object.keys(this.spaceAgent);
        const nextKeys = Object.keys(nextSpace);
        if (prevKeys.length !== nextKeys.length || nextKeys.some((k) => this.spaceAgent[k] !== nextSpace[k])) {
          uiChanged = true;
        }
        this.spaceAgent = nextSpace;
        if (uiChanged) cx2.notify();
      } finally {
        this.probingAgents = false;
      }
    });
  }

  probeAgentTitles(cx) {
    if (this.probingTitles) return;
    const sp = spaces();
    const ps = panes();
    const ag = agents();
    const terms = terminals();
    const agentByPane = new Map(ag.map((a) => [a.pane, a]));
    const termByAddr = new Map(terms.map((tm) => [tm.address, tm]));
    const tabToSpace = new Map();
    for (const s of sp) {
      for (const t of s.tabs ?? []) tabToSpace.set(t.id, s);
    }

    const now = Date.now();
    const byMachine = new Map();
    for (const p of ps) {
      if (!p.terminal) continue;
      const s = tabToSpace.get(p.tab);
      if (!s) continue;
      const tm = termByAddr.get(p.terminal);
      const agInfo = agentByPane.get(p.pane);
      // Bare shells left by a restart have no detectable agent, but their
      // labels still name the last session; probe those too so the greyed
      // row can show the real session title before the pane is opened.
      const kind = detectKind(p, tm, agInfo) || tm?.labels?.["ide.agent"] || null;
      if (kind !== "agy" && kind !== "codex" && kind !== "opencode") continue;
      // Codex usually sets its own OSC title; only look up session_index when it has none.
      if (kind === "codex" && cleanAgentTitle(p.title, kind, base(s.folder || place(s, ps)))) continue;

      const sid = tm?.labels?.["ide.agent_session"] || this.titleCache[p.terminal]?.sessionId || null;
      const turn = tm?.turn ?? null;
      const cached = this.titleCache[p.terminal];
      // Once a title is cached and the terminal hasn't produced new output, avoid re-spawning python3.
      const interval = cached?.title ? (cached.turn !== turn ? 15000 : 120000) : 5000;
      const stale = !cached || (sid && cached.sessionId !== sid) || now - cached.checkedAt >= interval;
      if (!stale) continue;

      const on = s.machine ?? null;
      if (on === null && window()?.platform === "windows") continue;
      const list = byMachine.get(on) ?? [];
      list.push({
        address: p.terminal,
        kind,
        sessionId: sid,
        pid: tm?.foreground?.pid || tm?.pid || null,
        turn,
      });
      byMachine.set(on, list);
    }

    if (!byMachine.size) return;
    this.probingTitles = true;
    cx.spawn(async (cx2) => {
      let updated = false;
      try {
        for (const [on, items] of byMachine.entries()) {
          const r = await exec("python3", ["-c", TITLE_PROBE_PY, JSON.stringify(items)], { on, timeout: 3000 }).catch(() => null);
          let parsed = null;
          if (r?.code === 0 && r.stdout) {
            try {
              parsed = JSON.parse(r.stdout);
            } catch {}
          }
          const ts = Date.now();
          for (const it of items) {
            const hit = parsed?.[it.address];
            const prev = this.titleCache[it.address];
            const nextTitle = hit?.title || prev?.title || null;
            const nextSid = hit?.sessionId || it.sessionId || prev?.sessionId || null;
            if (nextTitle !== prev?.title || nextSid !== prev?.sessionId) updated = true;
            this.titleCache[it.address] = { sessionId: nextSid, title: nextTitle, turn: it.turn, checkedAt: ts };
          }
        }
        if (updated) {
          try {
            const compact = {};
            for (const [k, v] of Object.entries(this.titleCache)) {
              if (v?.title) compact[k] = { sessionId: v.sessionId ?? null, title: v.title };
            }
            localStorage.setItem("spaces.agentTitles", JSON.stringify(compact));
          } catch {}
          cx2.notify();
        }
      } finally {
        this.probingTitles = false;
      }
    });
  }

  checkNew(cx) {
    this.finishPendingSession();
    const now = Date.now();
    const sp = spaces();
    const ps = panes();
    this.recordRecent(sp, ps);
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, ps);
    const dirtySeq = shared("ide.git.dirtySeq") ?? 0;
    if (dirtySeq !== this.lastDirtySeq) {
      this.lastDirtySeq = dirtySeq;
      for (const k of Object.values(this.at)) {
        if (JSON.parse(k)[1]) due.add(k);
      }
    }
    if (due.size) this.refreshGit(due, cx);
    const foc = focused();
    const sig =
      sp.map((s) => `${s.id}:${s.active}:${s.status}:${this.spaceAgent[s.id] ?? ""}`).join(";") +
      "|" +
      ps.map((p) => `${p.pane}:${p.focused}:${p.status}:${p.program?.id ?? ""}:${p.program?.key ?? ""}:${p.cwd ?? ""}:${p.title ?? ""}`).join(";") +
      `|${foc?.terminal ?? ""}:${foc?.pane ?? ""}`;
    const ageBucket = Math.floor(now / 30000);
    const ageTicked = ageBucket !== this.lastAgeTick;
    this.lastAgeTick = ageBucket;
    const changed = sig !== this.lastRenderSig;
    this.lastRenderSig = sig;
    if (changed || ageTicked || sp.some((s) => !this.shown.has(s.id))) cx.notify();
  }

  finishPendingSession() {
    const req = shared("ide.pendingSession");
    if (!req) return;
    const clear = () => setShared("ide.pendingSession", null);
    if (Date.now() - (req.at ?? 0) > 5000) return clear();
    const s = spaces().find((x) => x.id === req.space);
    if (!s) return clear();
    const before = new Set(req.before ?? []);
    const fresh = (s.tabs ?? []).find((t) => !before.has(t.id));
    if (!fresh) return;
    const target = (s.tabs ?? []).find((t) => t.id === req.after);
    if (target && fresh.index !== target.index + 1) run("tab.move", { id: fresh.id, index: target.index + 1 });
    run("tab.select", { id: fresh.id });
    clear();
  }

  due(now, sp, ps) {
    const termCwd = new Map(terminals().map((tm) => [tm.address, tm.cwd]));
    const at = {};
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      at[p.pane] = rowKey(spaceOf[p.tab], p, ps, termCwd.get(p.terminal));
    }
    // Keep each space's representative key: check() uses it for ide.branchBySpace.
    const seen = new Set(Object.values(at));
    for (const s of sp) {
      const k = where(s, ps);
      if (!seen.has(k)) at[`space:${s.id}`] = k;
    }
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) {
      if (!keys.has(k)) {
        delete this.git[k];
        delete this.checked[k];
        this.unsure.delete(k);
      }
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) {
      if (!repos.has(JSON.stringify([null, repo]))) {
        this.watching.delete(repo);
        pending.cancel();
      }
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[p.pane], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  // Keep the newest project first; switching to a space moves its folder to
  // the top. Seeds once from ide.ws.history (written by the IDE sidebar) when
  // nothing is stored yet, so the list is not empty on first use.
  recordRecent(sp, ps) {
    if (!this.recentProjects.length && !this.recentSeeded) {
      const hist = shared("ide.ws.history") ?? {};
      const seeded = Object.values(hist)
        .filter((e) => e && typeof e.cwd === "string" && e.cwd)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, 20)
        .map((e) => ({ machine: e.machine ?? null, folder: normPath(e.cwd), name: e.spaceName || base(e.cwd), at: e.updatedAt ?? 0 }));
      if (seeded.length) {
        this.recentProjects = seeded;
        this.recentSeeded = true;
        this.persistRecent();
        return;
      }
    }
    const active = sp.find((s) => s.active);
    if (!active) return;
    const folder = normPath(place(active, ps) || active.folder || "");
    if (!folder) return;
    const machine = active.machine ?? null;
    const key = `${machine ?? ""}|${folder}`;
    const top = this.recentProjects[0];
    if (top && `${top.machine ?? ""}|${top.folder}` === key && top.name === (base(folder) || active.name || folder)) return;
    const next = [
      { machine, folder, name: base(folder) || active.name || folder, at: Date.now() },
      ...this.recentProjects.filter((e) => `${e.machine ?? ""}|${e.folder}` !== key),
    ].slice(0, 20);
    this.recentProjects = next;
    this.persistRecent();
  }

  persistRecent() {
    try {
      localStorage.setItem("spaces.recentProjects", JSON.stringify(this.recentProjects));
    } catch {}
  }

  openRecent(machine) {
    const m = machine ?? null;
    const items = this.recentProjects.filter((e) => (e.machine ?? null) === m);
    openOverlay({
      mod: "recent-projects",
      kind: "popup",
      width: 560,
      height: Math.min(600, 96 + Math.max(1, Math.min(items.length, 12)) * 30),
      props: { machine: m, items },
    });
  }

  refreshMachines(cx) {
    cx.spawn(async (cx2) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
      } catch {}
      cx2.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = (this.reconnecting[name] ??= { machine, removed: false });
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const ask = async (args) => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try {
              error = JSON.parse(r.stdout || r.stderr).error?.message;
            } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx2);
      cx2.notify();
    });
  }

  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx2) => {
      while (this.pending.size) {
        const batch = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(AT_ONCE, batch.length) }, async () => {
            while (next < batch.length) await this.check(batch[next++], cx2);
          }),
        );
      }
      this.refreshing = false;
      cx2.notify();
    });
  }

  // A space's folder can stop being a git repo (its pane cd'd elsewhere, or
  // the repo was removed): drop the cached branch so the top bar and the
  // auto-renamed first tab don't keep showing the old repo's branch.
  clearBranchBySpace(key) {
    const bySpace = { ...(shared("ide.branchBySpace") ?? {}) };
    const ps = panes();
    let changed = false;
    for (const s of spaces()) {
      if (where(s, ps) === key && s.id in bySpace) {
        delete bySpace[s.id];
        changed = true;
      }
    }
    if (changed) setShared("ide.branchBySpace", bySpace);
  }

  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    const seqAtStart = shared("ide.git.dirtySeq") ?? 0;
    try {
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else {
          this.git[key] = null;
          this.clearBranchBySpace(key);
        }
        return;
      }
      const top = r.stdout.replace(/\n$/, "");
      const repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = {
        name,
        branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)",
        ahead,
        behind,
        repo: JSON.stringify([on, repo]),
        linked: repo !== `${top}/.git`,
      };
      this.git[key] = info;
      if (info.branch !== "(detached)" && (shared("ide.git.dirtySeq") ?? 0) === seqAtStart) {
        const sp = spaces();
        const ps = panes();
        const bySpace = { ...(shared("ide.branchBySpace") ?? {}) };
        let branchChanged = false;
        for (const s of sp) {
          if (where(s, ps) === key && bySpace[s.id] !== info.branch) {
            bySpace[s.id] = info.branch;
            branchChanged = true;
          }
        }
        if (branchChanged) setShared("ide.branchBySpace", bySpace);
      }
      if (!on) this.watch(repo, cx);
    } catch {
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx2) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx2);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menuGitHint(w, item) {
    const key = item?.cwd ? gitKey(w.machine ?? null, item.cwd) : where(w, panes());
    if (!(key in this.git) || this.unsure.has(key)) return undefined;
    const info = this.git[key];
    return info ? (info.linked ? "linked" : "main") : null;
  }

  menu(w, item) {
    const session = item
      ? {
          space: w.id,
          tab: item.tabId,
          pane: item.pane,
          terminal: item.terminal,
          cwd: item.cwd || null,
          machine: w.machine ?? null,
        }
      : null;
    openOverlay({
      mod: "ide-space-menu",
      kind: "popup",
      width: 200,
      height: 260,
      // Git state this sidebar already knows, so the menu shows its worktree items at once
      // (undefined = not checked yet: the menu then asks git itself).
      props: { tab: "space", target: { id: w.id }, session, git: this.menuGitHint(w, item) },
    });
  }

  // Last session hint for an idle terminal: matches a saved agent session by
  // space+cwd (most meaningful), then tab, then terminal address (useful only
  // when herdr-core kept its addresses). Dimmed icon only; never a status.
  cachedAgentFor(p, w, cwd, saved, used, liveTerms) {
    const now = Date.now();
    const cwdN = normPath(cwd || "");
    const fresh = saved.filter(
      (e) =>
        e && typeof e === "object" && e.kind && e.sessionId &&
        typeof e.updatedAt === "number" && now - e.updatedAt <= 30 * 86400000 &&
        !used.has(e) &&
        // A backup whose terminal is alive as a different pane belongs to
        // that pane's row; inheriting it here would show the same session
        // twice in one space (its own backup may have been lost/overwritten).
        (!e.terminal || e.terminal === p.terminal || !liveTerms?.has(e.terminal)),
    );
    if (!fresh.length) return null;
    const pick = (list) =>
      list.find((e) => e.terminal === p.terminal && e.title) ||
      list.find((e) => e.terminal === p.terminal) ||
      list.find((e) => e.title) ||
      list.find((e) => !used.has(e)) ||
      null;
    const hit =
      (cwdN ? pick(fresh.filter((e) => e.spaceId === w.id && normPath(e.cwd || "") === cwdN)) : null) ||
      (cwdN ? pick(fresh.filter((e) => e.tabId === p.tab && normPath(e.cwd || "") === cwdN)) : null) ||
      pick(fresh.filter((e) => e.terminal === p.terminal)) ||
      pick(fresh.filter((e) => e.tabId === p.tab)) ||
      null;
    if (hit) used.add(hit);
    return hit;
  }

  buildFolderGroups(sp, ps, ag, terms, foc) {
    for (const w of sp) {
      if (!this.shown.has(w.id)) {
        const ready = where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
        if (ready) this.shown.add(w.id);
      }
    }
    const visibleSpaces = sp.filter((w) => this.shown.has(w.id));
    const agentByPane = new Map(ag.map((a) => [a.pane, a]));
    const termByAddr = new Map(terms.map((tm) => [tm.address, tm]));
    const winActive = Boolean(window()?.active);
    const now = Date.now();
    const rank = { blocked: 4, working: 3, done: 2, idle: 1 };

    const groups = [];
    const byKey = new Map();
    const terminalTerms = new Set();
    const ensureGroup = (key, machine, folder, space) => {
      let grp = byKey.get(key);
      if (!grp) {
        grp = {
          key,
          machine,
          name: base(folder) || space?.name || "~",
          folderPath: folder,
          branch: null,
          spaces: [],
          primary: space,
          active: false,
          items: [],
        };
        byKey.set(key, grp);
        groups.push(grp);
      }
      if (space && !grp.spaces.includes(space)) grp.spaces.push(space);
      return grp;
    };

    // Pass 1: keep the old space order and give even an empty space a header.
    for (const w of visibleSpaces) {
      const folderRaw = normPath(place(w, ps) || "");
      const key = gitKey(w.machine ?? null, folderRaw || w.id);
      const grp = ensureGroup(key, w.machine ?? null, folderRaw, w);
      const wGit = this.git[where(w, ps)];
      const wBranch = (wGit?.branch && wGit.branch !== "(detached)" ? wGit.branch : null) || w.branch || null;
      if (w.active) {
        grp.active = true;
        grp.primary = w;
        if (wBranch) grp.branch = wBranch;
      } else if (!grp.branch && wBranch) {
        grp.branch = wBranch;
      }
    }

    // Collect one row per terminal: detected agents first, then plain shell sessions.
    const tabToSpace = new Map();
    for (const w of visibleSpaces) for (const t of w.tabs ?? []) if (!tabToSpace.has(t.id)) tabToSpace.set(t.id, w);
    const byTerm = new Map();
    const editorByTab = shared("ide.editor.paneByTab") ?? {};
    // Bottom-dock utility terminals are not sessions, however they were
    // created: match their label and the remembered per-space address.
    const bottomTerms = new Set(
      Object.values(shared("ide.bottomTerm.bySpace") ?? {}).flatMap((a) => [a, String(a).split("/").pop()]),
    );
    for (const p of ps) {
      if (!p.terminal) continue;
      const w = tabToSpace.get(p.tab);
      if (!w) continue;
      const tm = termByAddr.get(p.terminal);
      const labels = tm?.labels ?? {};
      if (labels["ide.bottom-space"] || labels["ide.bottom-for"] || bottomTerms.has(p.terminal)) continue;
      const agInfo = agentByPane.get(p.pane);
      const kind = detectKind(p, tm, agInfo);
      const terminalSession = !kind && isTerminalPane(p, tm, editorByTab[p.tab]);
      if (!kind && !terminalSession) continue;
      const score = (p.focused ? 2 : 0) + (w.active ? 1 : 0);
      const prev = byTerm.get(p.terminal);
      if (prev && prev.score >= score) continue;
      byTerm.set(p.terminal, {
        p,
        w,
        tm,
        agInfo,
        kind,
        terminalSession,
        score,
        cwd: normPath(p.cwd || tm?.cwd || place(w, ps) || w.folder || ""),
      });
    }

    // Pass 2: a row belongs to the group of its own cwd, not its space's first pane.
    const savedSessions = Object.values(shared("ide.agent.sessions") ?? {});
    const sidTitles = new Map();
    for (const v of Object.values(this.titleCache)) {
      if (v?.sessionId && v.title && !sidTitles.has(v.sessionId)) sidTitles.set(v.sessionId, v.title);
    }
    const usedSaved = new Set();
    for (const row of byTerm.values()) {
      const { p, w, tm, agInfo, kind, terminalSession, cwd } = row;
      const key = gitKey(w.machine ?? null, cwd || w.id);
      const grp = ensureGroup(key, w.machine ?? null, cwd, w);
      const g = this.git[key];
      const rowBranch = (g?.branch && g.branch !== "(detached)" ? g.branch : null) || p.branch || w.branch || null;
      if (w.active) {
        grp.active = true;
        grp.primary = w;
        if (rowBranch) grp.branch = rowBranch;
      } else if (!grp.branch && rowBranch) {
        grp.branch = rowBranch;
      }

      const isFocused = Boolean(
        w.active &&
          (p.focused || (foc?.terminal && foc.terminal === p.terminal) || (foc?.agent && foc.agent === p.terminal)),
      );
      let status = "idle";
      let age = "";
      if (!terminalSession) {
        const probed = this.termAgent[p.terminal]?.status;
        const reported = agInfo?.status ?? p.status;
        const spinWorking = !reported && SPIN_TITLE.test(p.title || "");
        status =
          probed && reported
            ? (rank[probed] ?? 0) >= (rank[reported] ?? 0)
              ? probed
              : reported
            : probed || reported || (spinWorking ? "working" : "idle");
        if (w.active && isFocused && winActive && status === "done") status = "idle";

        // Track state transitions for the right-side relative timestamp ("now", "2m", ...).
        const normState = status === "done" ? "idle" : status;
        const prevCh = this.agentChanged[p.terminal];
        if (!prevCh) {
          this.agentChanged[p.terminal] = { s: normState, at: normState === "working" ? now : null };
          this.changedDirty = true;
        } else if (prevCh.s !== normState) {
          this.agentChanged[p.terminal] = { s: normState, at: now };
          this.changedDirty = true;
        }
        const changedAt = this.agentChanged[p.terminal]?.at ?? null;
        age = status === "idle" ? (isFocused ? "now" : changedAt ? formatAge(now - changedAt) : "") : "";
      } else {
        terminalTerms.add(p.terminal);
      }

      const meta = AGENT_META[kind];
      let cachedAgent =
        terminalSession && !this.termAgent[p.terminal] && tm?.labels?.["ide.agent_active"] !== "0"
          ? this.cachedAgentFor(p, w, cwd, savedSessions, usedSaved, byTerm)
          : null;
      // No surviving backup (lost to key collisions, panes sharing a cwd):
      // the core terminal labels still identify this pane's own last session.
      if (!cachedAgent && terminalSession && tm?.labels?.["ide.agent"] && tm?.labels?.["ide.agent_session"]) {
        cachedAgent = {
          kind: tm.labels["ide.agent"],
          sessionId: tm.labels["ide.agent_session"],
          title: null,
          terminal: p.terminal,
        };
      }
      const cachedMeta = cachedAgent ? AGENT_META[cachedAgent.kind] : null;
      const iconSpec = terminalSession
        ? cachedMeta
          ? { icon: cachedMeta.icon, tint: cachedMeta.tint, color: cachedMeta.color ?? null, cached: true }
          : { icon: "mods/workspace-chrome/terminal.svg", tint: true, color: null }
        : meta
          ? { icon: meta.icon, tint: meta.tint, color: meta.color ?? null }
          : p.program?.icon
            ? { icon: p.program.icon, tint: Boolean(p.program.tint), color: null }
            : { icon: "icons/agent.svg", tint: true, color: null };

      const cachedTitle = this.titleCache[p.terminal]?.title;
      const cachedAgentTitle = cachedAgent
        ? cleanAgentTitle(cachedAgent.title, cachedAgent.kind, base(cwd)) ||
          (cachedAgent.sessionId ? sidTitles.get(cachedAgent.sessionId) : null)
        : null;
      const cleanedOsc = cleanAgentTitle(p.title, kind, base(cwd));
      const title = terminalSession
        ? cachedAgentTitle || (cachedAgent ? cachedMeta?.label || cachedAgent.kind : null) || terminalTitle(p, w)
        : (kind === "agy" || kind === "opencode" ? cachedTitle : cleanedOsc || cachedTitle) || meta?.label || p.program?.name || "Agent";

      grp.items.push({
        space: w,
        pane: p.pane,
        terminal: p.terminal,
        tabId: p.tab,
        cwd,
        kind,
        title,
        tip: [
          cachedAgent ? `上次会话 · ${cachedMeta?.label || cachedAgent.kind}` : null,
          cwd,
          title,
          p.terminal,
        ]
          .filter(Boolean)
          .join(" · "),
        status,
        age,
        isFocused,
        iconSpec,
        terminalSession,
      });
    }

    // Several plain shells in one folder would all read "Terminal": number the repeats.
    for (const g of groups) {
      const seen = new Map();
      for (const it of g.items) {
        if (!it.terminalSession) continue;
        const n = (seen.get(it.title) ?? 0) + 1;
        seen.set(it.title, n);
        if (n > 1) {
          it.title = `${it.title} ${n}`;
          it.tip = [it.cwd, it.title, it.terminal].filter(Boolean).join(" · ");
        }
      }
    }

    // A space can span folders: keep only its most relevant header highlighted.
    const activeSpace = sp.find((s) => s.active);
    if (activeSpace) {
      const candidates = groups.filter((g) => g.active && g.spaces.includes(activeSpace));
      if (candidates.length > 1) {
        const keep =
          candidates.find((g) => g.items.some((it) => it.isFocused)) ||
          candidates.find((g) => g.items.length) ||
          candidates[0];
        for (const g of candidates) if (g !== keep) g.active = false;
      }
    }
    // Drop headers that were only pre-created and whose space now has rows elsewhere.
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      if (g.items.length) continue;
      if (g.spaces.every((s) => groups.some((o) => o !== g && o.items.some((it) => it.space === s)))) {
        byKey.delete(g.key);
        groups.splice(i, 1);
      }
    }

    // Prune vanished terminals from change-tracking map and persist if updated.
    const liveTerms = new Set(terms.map((tm) => tm.address));
    for (const k of Object.keys(this.agentChanged)) {
      if (!liveTerms.has(k) || terminalTerms.has(k)) {
        delete this.agentChanged[k];
        this.changedDirty = true;
      }
    }
    if (this.changedDirty) {
      this.changedDirty = false;
      try {
        localStorage.setItem("spaces.agentChanged", JSON.stringify(this.agentChanged));
      } catch {}
    }

    return groups;
  }

  // Drop handling for folders from Explorer or the Files pane.
  openDroppedPaths(paths, machine, cx) {
    const list = (Array.isArray(paths) ? paths : []).map(String).filter(Boolean);
    if (!list.length) return;
    const key = list.join("\n");
    const at = Date.now();
    if (key === this.lastDropKey && at - this.lastDropAt < 400) return;
    this.lastDropKey = key;
    this.lastDropAt = at;
    cx.spawn(async () => {
      const stats = await statDirs(list);
      openFolderTargets(
        list.map((p, i) => ({
          folder: folderForDrop(p, stats[i]),
          machine: machine !== undefined ? machine : machineOfWinPath(p),
        })),
      );
    });
  }

  onFilesDragRelease(e, cx) {
    const d = shared("ide.files.drag");
    if (this.filesDragOver) {
      this.filesDragOver = false;
      cx.notify();
    }
    if (!d?.items?.length || d.seq === this.lastFilesDragSeq) return;
    const lp = e?.local_position;
    const b = e?.bounds;
    if (!lp || !b || lp.x < 0 || lp.y < 0 || lp.x > b.width || lp.y > b.height) return;
    this.lastFilesDragSeq = d.seq;
    const on = d.on ?? null;
    openFolderTargets(d.items.map((it) => ({ folder: it.dir ? it.abs : parentOfPath(it.abs), machine: on })));
  }

  renderFolderGroup(grp, t, sp) {
    const colors = shared("space.colors") ?? {};
    const firstSpace = grp.spaces[0];
    const color = colors[firstSpace.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : MARK[color] ?? t[color];
    const hasFocusedItem = grp.items.some((it) => it.isFocused);
    const headerActive = grp.active && !hasFocusedItem;
    const fromIndex = this.pressed === null ? -1 : sp.findIndex((s) => s.id === this.pressed);
    const targetSpace = grp.primary;
    const anchor = grp.spaces[0] ?? targetSpace;
    const targetIndex = sp.findIndex((s) => s.id === anchor.id);

    const tip = grp.folderPath ? (grp.branch ? `${grp.folderPath} (${grp.branch})` : grp.folderPath) : grp.branch;
    const header = h_flex()
      .relative()
      .id(`space-grp-${grp.key}`)
      .on_drop((e, cx) => {
        cx.stop_propagation();
        this.openDroppedPaths(e?.paths, grp.machine ?? null, cx);
      })
      .h(27)
      .px(6)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(6)
      .cursor_pointer()
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .when(headerActive, (el) => el.bg(t.selected))
      .when(!headerActive, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressedKey === grp.key && this.over !== grp.key, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === grp.key && this.pressedKey !== grp.key && this.pressed !== anchor.id, (el) =>
        el.child(
          div()
            .absolute()
            .left(0)
            .right(0)
            .h(2)
            .bg(t.accent)
            .when(fromIndex < targetIndex, (line) => line.bottom(0))
            .when(fromIndex > targetIndex, (line) => line.top(0)),
        ),
      )
      .on_mouse_down("left", () => {
        this.pressed = targetSpace.id;
        this.pressedKey = grp.key;
        this.over = grp.key;
      })
      .on_mouse_move((e, cx) => {
        if (this.pressed === null) return;
        if (e.pressed_button !== "left") {
          this.pressed = null;
          this.pressedKey = null;
          this.over = null;
          cx.notify();
          return;
        }
        const source = sp.find((s) => s.id === this.pressed);
        const over = source && (source.machine ?? null) === grp.machine ? grp.key : null;
        if (this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const fromKey = this.pressedKey;
        const over = this.over;
        this.pressed = null;
        this.pressedKey = null;
        this.over = null;
        if (from !== null && over === grp.key && fromKey !== grp.key && from !== anchor.id) {
          if (targetIndex !== -1) run("space.move", { id: from, index: targetIndex + 1 });
        } else if (fromKey === grp.key) {
          run("space.select", { id: targetSpace.id });
        }
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.menu(targetSpace);
      })
      .child(
        h_flex()
          .size(16)
          .flex_none()
          .rounded(4)
          .bg(fill)
          .items_center()
          .justify_center()
          .text_size(9.5)
          .font_bold()
          .text_color("#ffffff")
          .child([...grp.name][0]?.toUpperCase() ?? "?"),
      )
      .child(div().flex_shrink(1).min_w(44).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(grp.name))
      .child(div().flex_1().min_w(2))
      .when(Boolean(grp.branch), (el) =>
        el.child(
          h_flex()
            .flex_shrink(2)
            .min_w(26)
            .gap(3)
            .items_center()
            .text_size(11)
            .text_color(t.dim)
            .child(svg("mods/workspace-chrome/branch.svg").size(10).flex_none())
            .child(div().min_w(0).truncate().child(grp.branch)),
        ),
      );

    const rows = grp.items.map((it, idx) => this.renderAgentRow(it, grp, idx === grp.items.length - 1, t));
    return [header, ...rows];
  }

  renderAgentRow(it, grp, isLast, t) {
    const lineColor = t.input;
    const bright = it.isFocused || grp.active || it.status === "blocked";
    const spec = it.iconSpec;
    const iconColor = spec.cached ? t.dim : (spec.color ?? (bright ? t.foreground : t.muted));
    const picInner = spec.tint
      ? svg(spec.icon).size(14).flex_none().text_color(iconColor)
      : image(spec.icon).w(14).h(14).flex_none();
    const pic = spec.cached ? div().flex_none().opacity(0.5).child(picInner) : picInner;

    let tailEl = null;
    if (it.status === "working") {
      tailEl = svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(t.working).spin(900);
    } else if (it.status === "blocked") {
      tailEl = div()
        .size(14)
        .flex_none()
        .rounded(4)
        .bg(t.blocked + "26")
        .text_size(10)
        .font_bold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .justify_center()
        .child("!");
    } else if (it.status === "done") {
      tailEl = svg("mods/workspace-chrome/circle-check.svg").size(13).flex_none().text_color(t.ansi2);
    } else if (it.age) {
      tailEl = div().flex_none().text_size(11).text_color(t.dim).child(it.age);
    }

    return h_flex()
      .id(`sp-ag-${it.pane}`)
      .h(27)
      .px(6)
      .gap(5)
      .flex_none()
      .items_center()
      .rounded(6)
      .cursor_pointer()
      .when(it.isFocused, (el) => el.bg(t.selected))
      .when(!it.isFocused, (el) => el.hover((s) => s.bg(t.hover)))
      .tooltip(it.tip || it.title)
      .on_click(() => run("pane.focus", { pane: it.pane }))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.menu(it.space, it);
      })
      .child(
        div()
          .relative()
          .w(16)
          .h(27)
          .flex_none()
          .child(div().absolute().left(7).top(-1).w(9).h(15).border_l(1).border_b(1).rounded_bl(5).border_color(lineColor))
          .when(!isLast, (el) => el.child(div().absolute().left(7).top(11).bottom(-1).w(1).border_l(1).border_color(lineColor))),
      )
      .child(pic)
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(12)
          .when(bright && !spec.cached, (el) => el.font_medium().text_color(t.foreground))
          .when(!bright && !spec.cached, (el) => el.text_color(t.muted))
          .when(spec.cached, (el) => el.text_color(t.dim))
          .child(it.title),
      )
      .when(Boolean(tailEl), (el) => el.child(tailEl));
  }

  grouped(t, collapsed) {
    const sp = spaces();
    const ps = panes();
    const ag = agents();
    const terms = terminals();
    const foc = focused();

    if (collapsed) {
      const visible = sp.filter((w) => this.shown.has(w.id));
      const rows = visible.map((w, i) => ({ w, i }));
      const draw = (r) => this.compact(r, t);
      this.activeAt = -1;
      let before = 0;
      const remote = [
        ...new Set([...rows.map((r) => r.w.machine).filter(Boolean), ...this.machines.map((m) => m.name), ...Object.keys(this.reconnecting)]),
      ].sort();
      if (!remote.length) {
        this.activeAt = rows.findIndex((r) => r.w.active);
        return rows.map(draw);
      }
      return [null, ...remote].flatMap((m) => {
        const mine = rows.filter((r) => (r.w.machine ?? null) === m);
        const folded = this.folded.has(m);
        const machine = this.machines.find((k) => k.name === m) ?? this.reconnecting[m]?.machine;
        const connected = !m || machine?.state === "connected";
        const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
        const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
        const head = railCell(
          h_flex()
            .id(`machine-${m ?? "local"}`)
            .on_drop((e, cx) => {
              cx.stop_propagation();
              this.openDroppedPaths(e?.paths, m ?? null, cx);
            })
            .mt(4)
            .w(RAIL_CELL)
            .h(22)
            .justify_center()
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              folded ? this.folded.delete(m) : this.folded.add(m);
              localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
              cx.notify();
            })
            .child(div().relative().flex_none().child(icon).when(Boolean(m), (el) => el.child(badge))),
        );
        const items = [head, ...(folded ? [] : mine.map(draw))];
        const first = folded ? -1 : mine.findIndex((r) => r.w.active);
        if (first >= 0) this.activeAt = before + 1 + first;
        before += items.length;
        return items;
      });
    }

    const groups = this.buildFolderGroups(sp, ps, ag, terms, foc);
    this.activeAt = -1;
    let before = 0;
    const remote = [
      ...new Set([...groups.map((g) => g.machine).filter(Boolean), ...this.machines.map((m) => m.name), ...Object.keys(this.reconnecting)]),
    ].sort();

    const loading = (m) => {
      const layoutState = machines().find((k) => k.name === m)?.layout;
      return (
        layoutState === "loading" ||
        (!layoutState && this.machines.some((k) => k.name === m && k.state === "connected")) ||
        sp.some((s) => (s.machine ?? null) === m && !this.shown.has(s.id))
      );
    };
    const loadingRow = (m) =>
      h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(8).items_center().text_size(12).text_color(t.dim).child("Loading…");

    const emitGroups = (list, offset) => {
      const out = [];
      for (const grp of list) {
        const elements = this.renderFolderGroup(grp, t, sp);
        if (this.activeAt < 0 && grp.active) {
          const focusedOffset = grp.items.findIndex((it) => it.isFocused);
          this.activeAt = offset + out.length + (focusedOffset >= 0 ? 1 + focusedOffset : 0);
        }
        out.push(...elements);
      }
      return out;
    };

    if (!remote.length) {
      if (loading(null) && !groups.length) return [loadingRow(null)];
      return emitGroups(groups, 0);
    }

    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = groups.filter((g) => g.machine === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find((k) => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();

      const head = h_flex()
        .id(`machine-${m ?? "local"}`)
        .on_drop((e, cx) => {
          cx.stop_propagation();
          this.openDroppedPaths(e?.paths, m ?? null, cx);
        })
        .h(22)
        .flex_none()
        .px(6)
        .gap(5)
        .items_center()
        .text_size(11)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, (el) =>
          el.child(
            div()
              .id(`machine-logout-${m}`)
              .flex_none()
              .text_color(t.blocked)
              .tooltip("Agents stop when you disconnect. Click for the fix.")
              .on_click((_e, cx) => {
                cx.stop_propagation();
                openOverlay({ mod: "machine-add", kind: "dialog", width: 560 });
              })
              .child("⚠"),
          ),
        )
        .child(icon)
        .child(div().flex_1().truncate().child(m ?? "This computer"))
        .when(!connected && !rebuilt && !login, (el) => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
        .when(rebuilt, (el) =>
          el.child(
            h_flex()
              .flex_none()
              .gap(3)
              .items_center()
              .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
              .child(
                div()
                  .id(`machine-connect-${m}`)
                  .text_color(repair?.error ? t.blocked : t.muted)
                  .hover((s) => s.text_color(t.foreground))
                  .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.reconnect(machine, cx);
                  })
                  .child(repair?.busy ? "Connecting…" : "Connect"),
              ),
          ),
        )
        .when(connected, (el) =>
          el.child(
            div()
              .id(`machine-recent-${m ?? "local"}`)
              .flex_none()
              .pl(1)
              .pr(0)
              .rounded(4)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("最近项目：打开或切换到最近用过的项目")
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openRecent(m ?? null);
              })
              .child(svg("mods/files/folder.svg").size(10).flex_none()),
          ),
        )
        .when(connected, (el) =>
          el.child(
            div()
              .id(`machine-add-${m ?? "local"}`)
              .flex_none()
              .px(4)
              .rounded(4)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                run("space.new", { machine: m ?? "" });
              })
              .child("+"),
          ),
        )
        .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none());

      const empty = h_flex()
        .id(`machine-new-${m ?? "local"}`)
        .on_drop((e, cx) => {
          cx.stop_propagation();
          this.openDroppedPaths(e?.paths, m ?? null, cx);
        })
        .h(28)
        .flex_none()
        .px(8)
        .gap(7)
        .items_center()
        .rounded(7)
        .text_size(12)
        .text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "ide-space-menu", kind: "popup", width: 260, height: 72, props: { tab: "blank", machine: m ?? "" } });
        })
        .child(svg("mods/workspace-chrome/plus.svg").size(12))
        .child("New space there");

      if (rebuilt) {
        before += 1;
        return [head];
      }
      const guidance = login
        ? [
            v_flex()
              .px(8)
              .pb(6)
              .gap(3)
              .flex_none()
              .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
              .child(
                h_flex()
                  .gap(5)
                  .items_center()
                  .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
                  .child(
                    div()
                      .id(`machine-login-copy-${m}`)
                      .flex_none()
                      .px(5)
                      .py(2)
                      .rounded(4)
                      .text_size(11)
                      .text_color(t.foreground)
                      .bg(t.raised)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        cx.write_to_clipboard(login);
                        this.copiedLogin = login;
                        cx.notify();
                      })
                      .child(this.copiedLogin === login ? "Copied" : "Copy"),
                  ),
              ),
          ]
        : [];
      const bodyOffset = before + 1 + guidance.length;
      const body = folded ? [] : mine.length ? emitGroups(mine, bodyOffset) : [loading(m) ? loadingRow(m) : empty];
      const items = [head, ...guidance, ...body];
      before += items.length;
      return items;
    });
  }

  compact({ w, i }, t) {
    return railCell(
      h_flex()
        .id(`space-${w.id}`)
        .relative()
        .w(RAIL_CELL)
        .h(26)
        .rounded(6)
        .justify_center()
        .items_center()
        .when(w.active, (el) => el.bg(t.selected))
        .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => run("space.select", { id: w.id }))
        .child(div().text_color(w.active ? t.foreground : t.muted).child(String(i + 1)))
        .child(div().absolute().right(5).text_color(tone(t, w.status)).child(glyph(w.status))),
    );
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map((p) => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = (c) => Object.values(kept).filter((v) => v === c).length;
      kept[p.id] = palette.reduce((best, c) => (uses(c) < uses(best) ? c : best));
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const list = this.grouped(t, collapsed);
    const active = sp.find((p) => p.active)?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .on_drop((e, cx) => this.openDroppedPaths(e?.paths, undefined, cx))
      .on_window_mouse_up("left", (e, cx) => this.onFilesDragRelease(e, cx))
      .on_mouse_move((_e, cx) => {
        const over = Boolean(shared("ide.files.drag"));
        if (over !== this.filesDragOver) {
          this.filesDragOver = over;
          cx.notify();
        }
      })
      .when(this.filesDragOver, (el) => el.border_1().border_color(t.accent))
      .text_size(12.5)
      .child(
        h_flex()
          .h(26)
          .pl(10)
          .pr(6)
          .items_center()
          .justify_between()
          .text_size(11)
          .text_color(t.dim)
          .when(collapsed, (el) => el.pl(0).pr(0).justify_center())
          .when(!collapsed, (el) => el.child("Spaces"))
          .child(
            div()
              .id("space-new")
              .size(22)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(5)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => run("space.new", { machine: spaces().find((s) => s.active)?.machine ?? "" }))
              .child(svg("mods/workspace-chrome/plus.svg").size(13)),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .gap(1)
          .px(collapsed ? 0 : 6)
          .pb(8)
          .overflow_y_scrollbar()
          .mode("always")
          .track_scroll(this.scroll)
          .on_size_change((_size, cx) => {
            if (this.activeAt >= 0) {
              this.scroll.scroll_to_item(this.activeAt);
              cx.notify();
            }
          })
          .on_mouse_up("left", (_e, cx) => {
            this.pressed = null;
            this.pressedKey = null;
            this.over = null;
            cx.notify();
          })
          .on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation();
            const m = spaces().find((s) => s.active)?.machine ?? null;
            openOverlay({ mod: "ide-space-menu", kind: "popup", width: 260, height: 72, props: { tab: "blank", machine: m ?? "" } });
          })
          .children(list),
      );
  }
}
