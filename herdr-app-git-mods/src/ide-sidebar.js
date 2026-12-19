import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, ScrollHandle } from "gpui-base";
import {
  spaces, panes, terminals, focused, exec, readTextFile, writeTextFile, watchFolder,
  theme, settings, layout, openOverlay, notify, checking, appHome, window as win,
  run, shared, setShared, nextCommand,
} from "herdr";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function locationKey() {
  const l = getContext();
  return JSON.stringify({ cwd: l.cwd, on: l.on, space: l.space?.id });
}

const NODE_LS = 'const fs=require("fs");const o={};for(const p of process.argv.slice(1)){try{o[p]=fs.readdirSync(p,{withFileTypes:true}).filter(d=>d.name!==".git").slice(0,500).map(d=>[d.name,d.isDirectory()?1:0])}catch(e){o[p]=null}}process.stdout.write(JSON.stringify(o))';

// One node spawn lists every folder at once: PowerShell takes ~1s to start, node ~150ms,
// and a refresh would otherwise spawn one shell per expanded folder.
async function listMany(paths, on) {
  if (!on && win()?.platform === "windows") {
    const r = await exec("node", ["-e", NODE_LS, ...paths], { on }).catch(() => null);
    if (r && r.code === 0) {
      try {
        const map = JSON.parse(r.stdout || "{}");
        return paths.map((path) => {
          const items = map[path];
          if (!Array.isArray(items)) throw new Error("Cannot list folder");
          return items.map(([name, dir]) => ({ name, dir: dir === 1 }));
        });
      } catch {}
    }
  }
  return Promise.all(paths.map((path) => listDirectory(path, on)));
}

// Batch listing is all-or-nothing: one expanded folder deleted on disk (or a
// stale reveal ancestor) would blank the whole tree on every refresh. Fall
// back to per-folder listing on failure; null marks the folders that failed.
async function listManyTolerant(paths, on) {
  try {
    return await listMany(paths, on);
  } catch {}
  return Promise.all(paths.map((p) => listMany([p], on).then(([items]) => items).catch(() => null)));
}

async function listDirectory(path, on) {
  if (!on && win()?.platform === "windows") {
    const r = await exec(
      "powershell",
      ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 500 | ForEach-Object { @{ name=$_.Name; dir=$_.PSIsContainer } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"],
      { on },
    );
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list folder");
    const res = JSON.parse(r.stdout || "[]");
    return Array.isArray(res) ? res : [res];
  }
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

// "a/b/c" -> "a/b"; "c" -> "" (project root).
function parentOf(rel) {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

// Quote a path for a single-quoted PowerShell literal.
function winLit(s) {
  return String(s).replace(/'/g, "''");
}

export default class IdeSidebar extends View {
  init(p, cx) {
    this.view = p?.view || "scm"; // "explorer" | "scm" | "settings"
    this.entries = new Map();
    this.folders = new Set();
    this.pendingFolders = new Set();
    this.marks = {};
    this.newPrompt = null; // null | "file" | "dir"
    this.sel = new Set(); // explorer multi-selection (rel paths)
    this.selAnchor = null; // anchor for shift+click range selection
    this.visiblePaths = []; // explorer rows in display order, rebuilt each render
    this.confirmGit = null; // { prompt, args, title }
    this.renameFrom = null;
    this.clipboard = null; // { mode: "copy" | "cut", path }
    this.pressDrag = null; // { path, isDir, x, y }: left press on a row, before a move drag starts
    this.filesDrag = null; // { paths }: rows being dragged inside the tree
    this.dropOver = null; // rel dir the dragged rows would move into ("" = root), null = none
    this.dragPos = null; // { x, y, w } pointer inside the Files tree while dragging, null when outside
    this.dropOverSeen = null; // last dropOver value seen by onFilesWindowMove
    this.dropOverSince = 0; // Date.now() when dropOver last changed
    this.dragEndedAt = 0; // last real drag release (suppresses the click/drop that follows)
    this.lastMenuSeq = shared("ide.menu.action")?.seq ?? 0;
    this.lastDirtySeq = shared("ide.git.dirtySeq") ?? 0;
    this.lastJumpSeq = shared("ide.terminalEditor.jump")?.seq ?? 0;
    this.lastRevealSeq = shared("ide.explorer.reveal")?.seq ?? 0;
    this.treeScroll = ScrollHandle.new();
    this.activeFile = null;
    this.lastAutoRevealedFile = null;
    this.pendingRevealPath = null;
    this.lastHerdrRevealAt = 0;
    this.lastFreshRaw = null;
    this.lastFreshFile = null;
    this.probingFreshActive = false;
    this.lastFreshProbeAt = 0;
    this.loadSeq = 0;
    this.explorerSeq = 0;
    this.bgJobsByRepo = new Map();
    this.seenTabPanes = new Map();
    this.parkingEditors = new Map();
    this.lastStatusRaw = null;

    // SCM state
    this.branch = null;
    this.ahead = 0;
    this.behind = 0;
    this.hasUpstream = false;
    this.lastCoolKey = null;
    this.lastFetchAt = 0;
    this.fetching = false;
    this.conflicts = [];
    this.staged = [];
    this.unstaged = [];
    this.commits = [];
    this.stashes = [];
    this.showCommits = false;
    this.scmLimit = { conflict: 200, staged: 200, unstaged: 200 };
    this.showStashes = false;
    this.busy = false;
    this.error = null;
    this.note = null;
    this.aiNotice = null;
    this.message = "";
    this.thinking = "off";
    this.autoTriedSpaces = new Set();
    this.jenkinsOpen = false;
    this.jenkinsJobs = null;
    this.jenkinsCfg = null;
    this.jenkinsJobsAt = 0;
    this.jenkinsLoading = false;

    this.handle = cx.focus_handle();
    this.commitInput = InputState.new({ placeholder: "Commit message (Ctrl+Enter)…" });
    this.commitInput.on("change", (_e, cx) => { this.message = this.commitInput.value(); cx.notify(); });
    this.commitInput.on("submit", (_e, cx) => this.commit(cx));

    this.newNameInput = InputState.new({ placeholder: "Relative path (e.g. src/foo.ts)…" });
    this.newNameInput.on("submit", (_e, cx) => this.createItem(cx));

    this.renameInput = InputState.new({ placeholder: "New path…" });
    this.renameInput.on("submit", (_e, cx) => this.finishRename(cx));

    this.aiUrlInput = InputState.new({ placeholder: "https://api.openai.com/v1" });
    this.aiKeyInput = InputState.new({ placeholder: "API Key (sk-…)" });
    this.aiModelInput = InputState.new({ placeholder: "gpt-4o-mini" });

    if (checking()) return;
    setShared("ide.sidebar.alive", true);
    setShared("ide.recent.overlay", null);
    setShared("ide.glh.open", null);
    setShared("ide.diff.overlay", null);
    setShared("ide.image.overlay", null);
    setShared("ide.editor.window", null);
    // Global keystrokes reach the sidebar (always shown) as <mod>.<command>
    // via keys.json: ctrl-tab switches recent files, and ctrl-alt-o relays the
    // Fresh editor's line-history request (git_line_history.ts writes it and
    // runs `herdr-app.exe do ide-sidebar.lineHistory`).
    cx.spawn(async (cx2) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "recent") this.switchRecentFile(cx2);
          else if (cmd === "lineHistory") this.openFreshLineHistory(cx2);
          else if (cmd === "aiCommit") this.startBgGitJob("ai-commit", cx2);
          else if (cmd === "aiSync") this.startBgGitJob("ai-sync", cx2);
          else if (cmd === "sync") this.startBgGitJob("sync", cx2);
          else if (cmd === "toggleTerminal") await toggleBottomTerminal(cx2);
          else if (cmd === "sendToAgent") cx2.spawn(async (cx3) => { await sendSelectionToAgent(cx3); cx3.notify(); });
          else if (cmd === "copyUnwrapped") copySelectionUnwrapped(cx2);
          else if (cmd === "jenkinsBuild") cx2.spawn(async (cx3) => { await triggerJenkinsBuild(cx3); cx3.notify(); });
          else if (cmd === "jenkinsOpen") { this.jenkinsOpen = true; this.loadJenkinsJobs(cx2); cx2.notify(); }
        } catch (e) {
          notify({ title: "IDE", body: String(e?.message ?? e), level: "error", timeout: 4000 });
        }
        cx2.notify();
      }
    });
    this.bootPromise = this.bootSettings(cx);
    this.refresh(cx);
    cx.spawn(async (cx2) => syncAgentSessions(cx2));
    cx.timer.every(120, (cx2) => this.pollSharedSignals(cx2));
    cx.timer.every(2500, (cx) => {
      const activeWin = Boolean(win()?.active);
      if (!checking()) {
        this.syncWorkPane();
        if (activeWin) cx.spawn(async (cx2) => syncAgentSessions(cx2));
      }
      const now = Date.now();
      const probeInterval = activeWin ? 4000 : 15000;
      if (locationKey() !== this.context) {
        this.refresh(cx);
      } else if (this.view === "scm" && this.root && !this.loading && !this.probing && now - (this.lastStatusProbeAt ?? 0) >= probeInterval) {
        this.lastStatusProbeAt = now;
        this.probeStatus(cx);
      }
      const cfg = getIdeSettings();
      const refreshInterval = (activeWin ? cfg.refreshSec : Math.max(cfg.refreshSec * 3, 30)) * 1000;
      if (!this.lastTick || now - this.lastTick >= refreshInterval) {
        this.lastTick = now;
        this.refresh(cx);
      }
      const { space, on: ctxOn } = getContext();
      if (space) {
        recordWorkspaceSnapshot(space, this.root || this.cwd, this.view);
        const activeTab = space.tabs?.find((t) => t.active)?.id;
        if (activeTab) {
          const tabPanes = panes().filter((p) => p.tab === activeTab);
          const sig = tabPanes.map((p) => p.pane).join(",");
          if (!cfg.floatingEditor && this.seenTabPanes.get(activeTab) !== sig) {
            this.seenTabPanes.set(activeTab, sig);
            enforceTabEditorOrderAndMouse(activeTab, cfg);
          } else if (!cfg.floatingEditor) {
            const termsByAddr = terminalMap();
            for (const p of tabPanes) {
              if (p.terminal && editorEngineOf(p) !== "") syncEditorRightClick(p, termsByAddr);
            }
          }
          const edRoot = this.root || this.cwd || space.folder;
          if ((ctxOn !== null || win()?.platform !== "windows") && edRoot) {
            const daemonName = shared("ide.editor.window")?.daemonName ?? `ide-${shortHash(`${activeTab}:${edRoot}`)}`;
            const coolKey = `${daemonName}:${cfg.coolInactiveFresh ? 1 : 0}`;
            if (coolKey !== this.lastCoolKey) {
              this.lastCoolKey = coolKey;
              cx.spawn(async () => syncFreshCooling(daemonName, cfg.coolInactiveFresh, ctxOn));
            }
          }
        }
      }
      if (cfg.fetchSec > 0 && this.root && this.hasUpstream && !this.fetching && (!this.lastFetchAt || now - this.lastFetchAt >= cfg.fetchSec * 1000)) {
        this.lastFetchAt = now;
        this.fetching = true;
        const fRoot = this.root;
        const fOn = this.on;
        cx.spawn(async (cx2) => {
          try {
            await exec("git", ["fetch", "--quiet"], { cwd: fRoot, on: fOn, timeout: 15000 }).catch(() => {});
            this.probeStatus(cx2);
          } finally {
            this.fetching = false;
          }
        });
      }
    });
  }

  startBgGitJob(action, cx) {
    const { cwd, on } = getContext();
    if (!cwd) {
      notify({ title: "Git", body: "No active folder or workspace.", level: "warning", timeout: 3000 });
      return;
    }
    cx.spawn(async (cx2) => {
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
      if (!top || top.code !== 0 || !top.stdout.trim()) {
        notify({ title: "Git", body: "Current folder is not a git repository.", level: "warning", timeout: 3000 });
        return;
      }
      const jobRoot = top.stdout.trim();
      const jobKey = `${on ?? "local"}:${jobRoot}`;
      if (this.bgJobsByRepo.has(jobKey)) {
        notify({
          title: "Git 任务进行中",
          body: `${jobRoot.split(/[\\/]/).pop()} 正在执行 ${this.bgJobsByRepo.get(jobKey)}，请稍候…`,
          level: "info",
          timeout: 2500,
        });
        return;
      }
      const initialLabel = action === "ai-sync" ? "AI Sync…" : action === "ai-commit" ? "AI Commit…" : "Syncing…";
      this.bgJobsByRepo.set(jobKey, initialLabel);
      if (action === "ai-commit" || action === "ai-sync") {
        notify({
          title: action === "ai-sync" ? "AI Commit & Sync" : "AI Commit",
          body: "已在后台开始执行（切换窗口或按 Esc 不会打断）…",
          level: "info",
          timeout: 2500,
        });
      }
      cx2.notify();
      try {
        const res = await runAiSyncPipeline({
          action,
          root: jobRoot,
          on,
          onProgress: (patch) => {
            if (patch?.status) {
              const shortLabel = patch.status.includes("Pull") ? "Pulling…"
                : patch.status.includes("Push") ? "Pushing…"
                : patch.status.includes("Generating") ? "AI…"
                : patch.status.includes("Commit") ? "Committing…"
                : initialLabel;
              this.bgJobsByRepo.set(jobKey, shortLabel);
              cx2.notify();
            }
          },
        });
        if (!res?.ok && !res?.clean) {
          showAiCommitLogPopup({
            title: action === "ai-sync" ? "AI Commit & Sync 失败日志" : action === "ai-commit" ? "AI Commit 失败日志" : "Git Sync 失败日志",
            status: res?.status || "Action Failed",
            error: res?.error || "未知错误",
            logs: res?.logs ?? [],
            draft: res?.draft ?? "",
            needEdit: Boolean(res?.needEdit),
            root: jobRoot,
            on,
          });
        }
      } catch (e) {
        const msg = String(e?.message ?? e);
        showAiCommitLogPopup({
          title: action === "ai-sync" ? "AI Commit & Sync 异常" : "AI Commit 异常",
          status: "Exception",
          error: msg,
          logs: [`[exception] ${msg}`],
          root: jobRoot,
          on,
        });
      } finally {
        this.bgJobsByRepo.delete(jobKey);
        if ((this.root || this.cwd) === jobRoot && this.on === on) {
          this.refresh(cx2);
        } else {
          cx2.notify();
        }
      }
    });
  }

  // Ctrl+Tab: a popup list of the active tab's recent files (ide.ws.history,
  // written by openInCenterEditor for every engine). Another ctrl-tab while
  // the list is up cycles the selection; Enter or a click reopens the file.
  switchRecentFile(cx) {
    const space = spaces().find((s) => s.active);
    const tab = space?.tabs?.find((t) => t.active);
    const tabPanes = panes().filter((p) => !tab || p.tab === tab.id);
    const editorPane = tabPanes.find((p) => isEditorPane(p, shared("ide.editor.paneByTab")?.[tab?.id]));
    const root = (getIdeSettings().floatingEditor && (shared("ide.editor.window")?.root || this.root)) || editorPane?.cwd || this.root || this.cwd || space?.folder || "";
    const files = shared("ide.ws.history")?.[wsHistoryKey(space, root)]?.lastFiles ?? [];
    if (!files.length) {
      notify({ title: "Recent files", body: "Open a file first.", level: "info", timeout: 2500 });
      return;
    }
    if (shared("ide.recent.overlay")) return run("ide-recent.cycle");
    setShared("ide.recent.root", root);
    run("mod.open", { name: "ide-recent" });
  }

  // Ctrl+Alt+O from the Fresh editor: its plugin writes the selected range to
  // <state>/fresh-ide/line-history-request.json and runs
  // `herdr-app.exe do ide-sidebar.lineHistory`. Show the popup from that file;
  // without a fresh request, hand a built-in editor pane its own selection.
  async openFreshLineHistory(cx) {
    const space = spaces().find((s) => s.active);
    const on = space?.machine ?? null;
    let req = null;
    try {
      const r = await exec("sh", ["-c", 'p="${XDG_STATE_HOME:-$HOME/.local/state}/fresh-ide/line-history-request.json"; [ -f "$p" ] && cat "$p"'], { on, timeout: 5000 });
      const raw = r.code === 0 ? r.stdout : null;
      const q = raw ? JSON.parse(raw) : null;
      const age = Date.now() - (q?.ts ?? 0);
      if (q?.file && q.start >= 1 && age >= -10000 && age < 300000) req = q;
    } catch {}
    if (req) {
      const file = String(req.file);
      const slash = file.lastIndexOf("/");
      const name = slash >= 0 ? file.slice(slash + 1) : file;
      // The popup reads this shared request (mod.json places it top-centre);
      // while it is already open a new seq refreshes it in place.
      setShared("ide.glh.request", {
        root: slash > 0 ? file.slice(0, slash) : "/",
        file: `./${name}`,
        on,
        start: req.start,
        end: req.end ?? req.start,
        title: name,
        seq: (shared("ide.glh.request")?.seq ?? 0) + 1,
      });
      if (!shared("ide.glh.open")) run("mod.open", { name: "git-line-history" });
      return;
    }
    notify({ title: "Line history", body: "Select lines in the editor first.", level: "info", timeout: 2500 });
  }

  // terminal.park removes a pane without ending its program. Do not use
  // isEditorPane alone here: a stale tracked id or title can belong to a user shell.
  removeDockedEditors() {
    const terms = terminalMap();
    const tracked = shared("ide.editor.paneByTab") ?? {};
    const now = Date.now();
    const all = panes();
    for (const [id, at] of this.parkingEditors) {
      if (now - at > 3000 || !all.some((p) => p.pane === id)) this.parkingEditors.delete(id);
    }
    for (const p of all) {
      if (this.parkingEditors.has(p.pane)) continue;
      if (p.mod === "ide-editor") {
        this.parkingEditors.set(p.pane, now);
        run("pane.close", { pane: p.pane });
      } else {
        const term = terms.get(p.terminal);
        const labels = term?.labels ?? {};
        if (!term || p.program?.agent || labels["ide.agent"] || labels["ide.agent_session"] ||
            labels["ide.agent_active"] === "1" || labels["ide.bottom-space"] || labels["ide.bottom-for"]) continue;
        const managed = /^ide-[a-f0-9]{8}$/.test(freshSession(term) ?? "") ||
          term.foreground?.argv?.some((a) => /^\/tmp\/herdr-nvim-[a-f0-9]{8}\.sock$/.test(a)) ||
          !!labels["ide.float-session"];
        const marked = labels["ide.editor"] === "1" || labels["ide.editor_file"] || labels["ide.fresh-ctx"] === "1" || !!labels["ide.float-session"];
        if (!managed && !isDeadEditorShell(p, terms) && !((marked || tracked[p.tab] === p.pane) && isLiveEditor(p))) continue;
        if (detectAgentKindFromTerm(term, p)) continue;
        this.parkingEditors.set(p.pane, now);
        run("terminal.park", { terminal: p.terminal });
      }
    }
    if (Object.keys(tracked).length) setShared("ide.editor.paneByTab", {});
    if (shared("ide.editor.spawning")) setShared("ide.editor.spawning", null);
  }

  pollSharedSignals(cx) {
    const act = shared("ide.menu.action");
    if (act?.seq && act.seq !== this.lastMenuSeq) {
      this.lastMenuSeq = act.seq;
      this.handleMenuAction(act, cx);
    }
    const dirtySeq = shared("ide.git.dirtySeq") ?? 0;
    if (dirtySeq !== this.lastDirtySeq) {
      this.lastDirtySeq = dirtySeq;
      this.refresh(cx, { force: true });
    }
    const floating = shared("ide.editor.window");
    if (floating && floating.activeTab !== spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id) {
      setShared("ide.editor.window", null);
      closeOverlay(floating.id);
    }
    const jump = shared("ide.terminalEditor.jump");
    if (jump?.seq && jump.seq !== this.lastJumpSeq) {
      this.lastJumpSeq = jump.seq;
      if (jump.kind !== "cancelled") enqueueTerminalEditorJump(jump, cx);
    }
    const rev = shared("ide.explorer.reveal");
    if (rev?.seq && rev.seq !== this.lastRevealSeq) {
      this.lastRevealSeq = rev.seq;
      this.lastHerdrRevealAt = Date.now();
      const base = this.root || this.cwd;
      if (base && (!rev.on || rev.on === this.on)) {
        const rel = this.normalizeRelPath(rev.file, rev.root);
        if (rel) {
          this.activeFile = rel;
          if (getIdeSettings().autoReveal !== false) {
            this.revealFileInExplorer(rel, cx, { scroll: true, rootOverride: rev.root });
          } else {
            cx.notify();
          }
        }
      }
    }
    const spawning = shared("ide.editor.spawning");
    if (spawning?.beforeIds && Date.now() - spawning.at < 3000) {
      enforceTabEditorOrderAndMouse(spawning.tab, getIdeSettings());
    }
    const now = Date.now();
    if (
      this.view === "explorer" &&
      win()?.active &&
      !this.probingFreshActive &&
      now - (this.lastFreshProbeAt ?? 0) >= 1000 &&
      (this.on !== null || win()?.platform !== "windows") &&
      getIdeSettings().autoReveal !== false
    ) {
      this.lastFreshProbeAt = now;
      this.probeFreshActiveFile(cx);
    }
  }

  probeStatus(cx) {
    if (!this.root || this.probing || this.loading) return;
    this.probing = true;
    const root = this.root;
    const on = this.on;
    const targetContext = this.context;
    const myLoadSeq = this.loadSeq;
    const seqAtStart = shared("ide.git.dirtySeq") ?? 0;
    cx.spawn(async (cx) => {
      try {
        const st = await exec("git", [...READ, "status", "--porcelain=v1", "--branch", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        if (this.context !== targetContext || myLoadSeq !== this.loadSeq || this.root !== root) return;
        if (st.code === 0 && st.stdout !== this.lastStatusRaw) {
          this.applyStatusOutput(st.stdout, { seqAtStart });
          cx.notify();
        }
      } catch {}
      finally {
        if (myLoadSeq === this.loadSeq) this.probing = false;
      }
    });
  }

  syncWorkPane() {
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((t) => t.active)?.id;
    const f = focused();
    const fp = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    if (activeTab && fp?.cwd && !isEditorPane(fp, shared("ide.editor.paneByTab")?.[activeTab])) {
      const wp = shared("ide.workPaneByTab") ?? {};
      if (wp[activeTab] !== fp.pane) {
        setShared("ide.workPaneByTab", { ...wp, [activeTab]: fp.pane });
      }
    }
  }

  applyStatusOutput(raw, opts = {}) {
    this.lastStatusRaw = raw;
    const conflicts = [], staged = [], unstaged = [], marks = {};
    let ahead = 0, behind = 0, hasUpstream = false;
    let headerBranch = null;
    for (const entry of (raw ?? "").split("\0").filter(Boolean)) {
      if (entry.startsWith("## ")) {
        hasUpstream = entry.includes("...");
        ahead = Number(/ahead (\d+)/.exec(entry)?.[1] ?? 0);
        behind = Number(/behind (\d+)/.exec(entry)?.[1] ?? 0);
        const hdr = entry.slice(3).trim();
        if (hdr.startsWith("HEAD (")) {
          headerBranch = "HEAD";
        } else if (hdr.startsWith("No commits yet on ") || hdr.startsWith("Initial commit on ")) {
          headerBranch = hdr.replace(/^(?:No commits yet|Initial commit) on /, "").trim() || null;
        } else if (hdr) {
          const dotIdx = hdr.indexOf("...");
          headerBranch = (dotIdx >= 0 ? hdr.slice(0, dotIdx) : hdr.replace(/ \[(?:ahead|behind|gone).*$/, "")).trim() || null;
        }
        continue;
      }
      const x = entry[0], y = entry[1], path = entry.slice(3);
      const full = `${this.root}/${path}`;
      if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
        conflicts.push({ path, status: "!" });
        marks[full] = "U";
      } else {
        if (x !== " " && x !== "?") {
          staged.push({ path, status: x });
          marks[full] = x;
        }
        if (y !== " ") {
          const s = x === "?" && y === "?" ? "?" : y;
          unstaged.push({ path, status: s });
          if (!marks[full]) marks[full] = s === "?" ? "A" : s;
        }
      }
    }
    this.conflicts = conflicts;
    this.staged = staged;
    this.unstaged = unstaged;
    this.marks = marks;
    this.ahead = ahead;
    this.behind = behind;
    this.hasUpstream = hasUpstream;
    if (headerBranch) this.branch = headerBranch;
    const activeSp = spaces().find((s) => s.active);
    if (activeSp?.id) {
      if (headerBranch && headerBranch !== "HEAD" && (opts.seqAtStart == null || (shared("ide.git.dirtySeq") ?? 0) === opts.seqAtStart)) {
        const bySpace = { ...(shared("ide.branchBySpace") ?? {}) };
        if (bySpace[activeSp.id] !== headerBranch) {
          bySpace[activeSp.id] = headerBranch;
          setShared("ide.branchBySpace", bySpace);
        }
      }
      setShared("ide.gitSyncBySpace", {
        ...(shared("ide.gitSyncBySpace") ?? {}),
        [activeSp.id]: { ahead, behind, hasUpstream },
      });
    }
  }

  async bootSettings(cx) {
    try {
      const rawIde = await readTextFile(`${appHome()}/ide-settings.json`);
      if (rawIde) {
        const parsed = JSON.parse(rawIde);
        setShared("ide.settings", { ...DEFAULT_IDE_SETTINGS, ...parsed });
      }
    } catch {}
    this.editorSettingsReady = true;
    if (getIdeSettings().floatingEditor) this.removeDockedEditors();
    try {
      const rawWs = await readTextFile(`${appHome()}/ws-history.json`);
      if (rawWs) {
        const disk = JSON.parse(rawWs);
        if (disk && typeof disk === "object") {
          const cur = shared("ide.ws.history") ?? {};
          const merged = { ...disk, ...cur };
          for (const [k, v] of Object.entries(disk)) {
            if (!cur[k]?.lastFiles?.length && v?.lastFiles?.length) {
              merged[k] = { ...(cur[k] ?? {}), ...v };
            }
          }
          setShared("ide.ws.history", merged);
        }
      }
    } catch {}
    try {
      const raw = await readTextFile(`${appHome()}/ai-commit.json`);
      if (raw) {
        const cfg = JSON.parse(raw);
        this.aiUrlInput.set_value(cfg.api_url ?? "");
        this.aiKeyInput.set_value(cfg.api_key ?? "");
        this.aiModelInput.set_value(cfg.model ?? "");
        this.thinking = cfg.thinking ?? "off";
      }
    } catch {}
    cx.notify();
  }

  async saveAiSettings(cx) {
    try {
      const path = `${appHome()}/ai-commit.json`;
      const prev = await readTextFile(path);
      const data = JSON.stringify({
        api_url: this.aiUrlInput.value().trim(),
        api_key: this.aiKeyInput.value().trim(),
        model: this.aiModelInput.value().trim(),
        thinking: this.thinking,
      }, null, 2);
      await writeTextFile(path, data, prev);
      notify({ title: "AI Commit Settings", body: "Saved ai-commit.json", level: "success" });
      cx.notify();
    } catch (e) {
      this.error = String(e?.message ?? e);
      cx.notify();
    }
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch {
        this.watched = null;
      }
    });
  }

  resetGitState() {
    this.branch = null;
    this.ahead = 0;
    this.behind = 0;
    this.hasUpstream = false;
    this.conflicts = [];
    this.staged = [];
    this.unstaged = [];
    this.commits = [];
    this.stashes = [];
    this.marks = {};
    this.lastStatusRaw = null;
    this.lastLogRaw = null;
    this.lastStashRaw = null;
    this.confirmGit = null;
  }

  refresh(cx, opts = {}) {
    if (!checking()) this.syncWorkPane();
    const { cwd, on, space } = getContext();
    const k = locationKey();
    const cfg = getIdeSettings();
    const switched = k !== this.context;
    if (switched) {
      this.context = k;
      cx.spawn(async (cx2) => syncAgentSessions(cx2));
      this.cwd = cwd;
      this.on = on;
      this.root = null;
      this.scmLimit = { conflict: 200, staged: 200, unstaged: 200 };
      this.entries = new Map();
      this.folders = new Set();
      this.pendingFolders = new Set();
      this.resetGitState();
      this.watched = null;
      this.error = null;
      this.note = null;
      this.sel.clear();
      this.selAnchor = null;
      this.activeFile = null;
      this.lastAutoRevealedFile = null;
      this.pendingRevealPath = null;
      this.lastFreshRaw = null;
      this.lastFreshFile = null;
      this.loadSeq += 1;
      this.explorerSeq += 1;
      this.loading = false;
      this.loadingExplorer = false;
      this.probing = false;
    } else if (opts?.force) {
      this.loadSeq += 1;
      this.loading = false;
      this.probing = false;
      if (this.view === "explorer") {
        this.explorerSeq += 1;
        this.loadingExplorer = false;
      }
    }
    if (!cwd) return;
    if (this.view === "explorer" && !this.loadingExplorer) {
      this.loadingExplorer = true;
      const targetContext = this.context;
      const myExpSeq = this.explorerSeq;
      const myLoadSeq = this.loadSeq;
      cx.spawn(async (cx) => {
        try {
          const top = this.root ? null : await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
          if (this.context !== targetContext || myExpSeq !== this.explorerSeq || myLoadSeq !== this.loadSeq) return;
          const rootPath = this.root || (top?.code === 0 ? top.stdout.trim() : null);
          if (rootPath) this.root = rootPath;
          const base = this.root || cwd;
          const cfgNow = getIdeSettings();
          const folderList = ["", ...this.folders];
          const listed = await listManyTolerant(folderList.map((folder) => (folder ? `${base}/${folder}` : base)), on);
          const results = folderList.map((folder, i) => ({ folder, items: listed[i] }));
          if (this.context !== targetContext || myExpSeq !== this.explorerSeq || myLoadSeq !== this.loadSeq) return;
          if (!results[0]?.items) throw new Error("Cannot list folder");
          this.error = null;
          for (const { folder, items } of results) {
            if (!items) {
              // Stale expanded folder: drop it instead of failing every refresh.
              this.folders.delete(folder);
              this.entries.delete(folder);
              continue;
            }
            this.entries.set(
              folder,
              items
                .filter((e) => cfgNow.showHidden || !e.name.startsWith("."))
                .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)),
            );
          }
        } catch (e) {
          if (this.context === targetContext && myExpSeq === this.explorerSeq) {
            this.error = String(e?.message ?? e);
          }
        } finally {
          if (myExpSeq === this.explorerSeq) {
            this.loadingExplorer = false;
            cx.notify();
          }
        }
      });
    }
    if (this.loading) return;
    this.loading = true;
    const targetContext = this.context;
    const myLoadSeq = this.loadSeq;
    cx.spawn(async (cx) => {
      let scmChanged = switched || Boolean(opts?.force);
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        await this.bootPromise?.catch(() => {});
        if (this.context !== targetContext || myLoadSeq !== this.loadSeq) return;
        const cfgNow = getIdeSettings();
        this.root = top?.code === 0 ? top.stdout.trim() : null;
        const base = this.root || cwd;
        if (!this.root) {
          // Not a repo: don't keep a previous repo's branch/counts or the
          // space's stale shared branch (the top bar reads that first).
          this.resetGitState();
          const activeSp0 = spaces().find((s) => s.active);
          if (activeSp0?.id) {
            const bySpace = { ...(shared("ide.branchBySpace") ?? {}) };
            if (activeSp0.id in bySpace) {
              delete bySpace[activeSp0.id];
              setShared("ide.branchBySpace", bySpace);
            }
            const syncBy = { ...(shared("ide.gitSyncBySpace") ?? {}) };
            if (activeSp0.id in syncBy) {
              delete syncBy[activeSp0.id];
              setShared("ide.gitSyncBySpace", syncBy);
            }
          }
        }
        this.watch(base, cx);

        // History follows the live folder (cwd), not the space's creation
        // folder: a space whose panes cd'd elsewhere must not inherit the old
        // repo's lastFiles/lastView.
        const prevSnap = shared("ide.ws.history")?.[wsHistoryKey(space, base)] ?? null;
        let restoredExplorerView = false;
        const firstVisit = Boolean(switched && space && !this.autoTriedSpaces.has(space.id));
        if (firstVisit) {
          this.autoTriedSpaces.add(space.id);
          if (prevSnap?.lastView && prevSnap.lastView !== "search" && this.view !== prevSnap.lastView) {
            this.view = prevSnap.lastView;
            restoredExplorerView = this.view === "explorer";
          }
        }
        const snap = recordWorkspaceSnapshot(space, base, this.view);
        if (restoredExplorerView && !this.entries.size && !this.loadingExplorer) {
          this.refresh(cx);
        }
        if (firstVisit && cfgNow.autoRestoreFiles && !cfgNow.floatingEditor) {
          const activeTab = space?.tabs?.find((t) => t.active)?.id;
          const sp = shared("ide.editor.spawning");
          const tabPanes = activeTab ? panes().filter((p) => p.tab === activeTab) : [];
          const alreadyActive = activeTab && (
            (sp && sp.tab === activeTab && Date.now() - sp.at < 3000) ||
            tabPanes.some((p) => isLiveEditor(p))
          );
          if (!alreadyActive) {
            const first = snap?.lastFiles?.[0] ?? null;
            if (first?.file) {
              openInCenterEditor({ file: first.file, root: base, on, line: first.line ?? 1, direct: true }, cx);
            } else if (tabPanes.length) {
              const termsByAddr = terminalMap();
              const deadTerm = tabPanes
                .map((p) => (p.terminal && isDeadEditorShell(p, termsByAddr) ? termsByAddr.get(p.terminal) : null))
                .find(Boolean);
              const lblFile = deadTerm?.labels?.["ide.editor_file"];
              if (lblFile) {
                openInCenterEditor({
                  file: lblFile,
                  root: deadTerm.labels["ide.editor_root"] || base,
                  on,
                  line: Number(deadTerm.labels["ide.editor_line"] || 1) || 1,
                  direct: true,
                }, cx);
              }
            }
          }
        }
        const lastFile = snap?.lastFiles?.[0]?.file;
        if (!this.activeFile && lastFile) {
          const rel = this.normalizeRelPath(lastFile, base);
          if (rel) {
            this.activeFile = rel;
            if (cfgNow.autoReveal !== false) {
              this.revealFileInExplorer(rel, cx, { scroll: this.view === "explorer", rootOverride: base });
            }
          }
        }

        const prevError = this.error;
        if (this.root) {
          const seqAtStart = shared("ide.git.dirtySeq") ?? 0;
          const git = (args) => exec("git", [...READ, ...args], { cwd: this.root, on });
          const [br, st, logR, stashR] = await Promise.all([
            git(["symbolic-ref", "--short", "HEAD"]),
            git(["status", "--porcelain=v1", "--branch", "-z", "--no-renames", "--untracked-files=all"]),
            git(["log", "-n", "12", "--pretty=%h%x09%s%x09%cr"]),
            git(["stash", "list", "--pretty=%gd%x09%s"]),
          ]);
          if (this.context !== targetContext || myLoadSeq !== this.loadSeq) return;
          const nextBranch = br.code === 0 ? br.stdout.trim() : "HEAD";
          if (nextBranch !== this.branch) {
            this.branch = nextBranch;
            scmChanged = true;
          }
          const activeSp = spaces().find((s) => s.active);
          if (activeSp?.id && this.branch && this.branch !== "HEAD" && (shared("ide.git.dirtySeq") ?? 0) === seqAtStart) {
            const bySpace = { ...(shared("ide.branchBySpace") ?? {}) };
            if (bySpace[activeSp.id] !== this.branch) {
              bySpace[activeSp.id] = this.branch;
              setShared("ide.branchBySpace", bySpace);
              scmChanged = true;
            }
          }
          const stRaw = st.stdout ?? "";
          if (stRaw !== this.lastStatusRaw) {
            this.applyStatusOutput(stRaw, { seqAtStart });
            scmChanged = true;
          }
          const logRaw = logR.stdout ?? "";
          if (logRaw !== this.lastLogRaw) {
            this.lastLogRaw = logRaw;
            this.commits = logRaw.split("\n").filter(Boolean).map((l) => {
              const [hash, subject, rel] = l.split("\t");
              return { hash, subject, rel };
            });
            scmChanged = true;
          }
          const stashRaw = stashR.stdout ?? "";
          if (stashRaw !== this.lastStashRaw) {
            this.lastStashRaw = stashRaw;
            this.stashes = stashRaw.split("\n").filter(Boolean).map((l) => {
              const [ref, msg] = l.split("\t");
              return { ref, msg };
            });
            scmChanged = true;
          }
        }
        if (this.context === targetContext && myLoadSeq === this.loadSeq) this.error = null;
        if (prevError !== null) scmChanged = true;
      } catch (e) {
        if (this.context === targetContext && myLoadSeq === this.loadSeq) {
          this.error = String(e?.message ?? e);
        }
      } finally {
        if (myLoadSeq === this.loadSeq) {
          this.loading = false;
          if (scmChanged || this.error) cx.notify();
        }
      }
    });
  }

  loadSingleFolder(folder, cx) {
    const base = this.root || this.cwd;
    if (!base || this.pendingFolders.has(folder)) return;
    const on = this.on;
    const targetContext = this.context;
    this.pendingFolders.add(folder);
    cx.spawn(async (cx) => {
      try {
        const [items] = await listMany([folder ? `${base}/${folder}` : base], on);
        if (this.context !== targetContext) return;
        const cfgNow = getIdeSettings();
        this.entries.set(
          folder,
          items
            .filter((e) => cfgNow.showHidden || !e.name.startsWith("."))
            .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)),
        );
      } catch (e) {
        if (this.context === targetContext) {
          this.error = String(e?.message ?? e);
          this.folders.delete(folder);
        }
      } finally {
        this.pendingFolders.delete(folder);
        cx.notify();
      }
    });
  }

  toggleFolder(path, cx) {
    if (this.folders.has(path)) {
      this.folders.delete(path);
    } else {
      this.folders.add(path);
      this.loadSingleFolder(path, cx);
    }
    cx.notify();
  }

  openFile(path, line, cx) {
    const base = this.root || this.cwd;
    if (!base) return;
    openInCenterEditor({ file: path, root: base, on: this.on, line: typeof line === "number" ? line : 1, direct: true }, cx);
  }

  normalizeRelPath(file, rootOverride) {
    const base = (this.root || this.cwd || "").replace(/[\\/]+$/, "");
    if (!file || !base) return null;
    let raw = String(file).replace(/\\/g, "/").replace(/\/+$/, "");
    const normBase = base.replace(/\\/g, "/");
    if (rootOverride) {
      const normOv = String(rootOverride).replace(/\\/g, "/").replace(/\/+$/, "");
      if (normOv !== normBase && (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw))) return null;
    }
    if (raw === normBase) return null;
    if (raw.startsWith(normBase + "/")) {
      raw = raw.slice(normBase.length + 1);
    } else if (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) {
      return null;
    }
    raw = raw.replace(/^\.\//, "");
    // The explorer never lists .git; revealing a path inside it (e.g. a stale
    // lastFiles entry ".git/MERGE_MSG") would expand a folder that cannot be
    // listed and blank the whole tree with "Cannot list folder".
    if (raw.split("/").includes(".git")) return null;
    return raw || null;
  }

  async probeFreshActiveFile(cx, forceReveal = false) {
    if (getIdeSettings().floatingEditor && !shared("ide.editor.window")) return;
    const base = this.root || this.cwd;
    if (!base || this.probingFreshActive) return;
    if (!forceReveal && Date.now() - (this.lastHerdrRevealAt ?? 0) < 800) return;
    this.probingFreshActive = true;
    const targetContext = this.context;
    const targetOn = this.on;
    const activeTab = spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id;
    const daemonName = activeTab ? `ide-${shortHash(`${activeTab}:${base}`)}` : "";
    try {
      let raw = daemonName ? await readTextFile(`/tmp/fresh-ide-active-${daemonName}.json`, { on: targetOn }).catch(() => null) : null;
      if (!raw) raw = await readTextFile("/tmp/fresh-ide-active.json", { on: targetOn }).catch(() => null);
      if (!raw || this.context !== targetContext || (getIdeSettings().floatingEditor && !shared("ide.editor.window"))) return;
      if (!forceReveal && raw === this.lastFreshRaw) return;
      this.lastFreshRaw = raw;
      const data = JSON.parse(raw);
      if (!data?.file) return;
      const rel = this.normalizeRelPath(data.file, null);
      if (!rel) return;
      if (this.lastHerdrRevealAt && data.ts && data.ts < this.lastHerdrRevealAt - 200) return;
      const changed = rel !== this.lastFreshFile || rel !== this.activeFile;
      this.lastFreshFile = rel;
      this.activeFile = rel;
      if (changed) {
        const { space } = getContext();
        rememberOpenedFile(space, base, rel, 1);
      }
      if (getIdeSettings().autoReveal !== false && (changed || forceReveal)) {
        this.revealFileInExplorer(rel, cx, { scroll: this.view === "explorer", force: forceReveal });
      } else if (changed) {
        cx.notify();
      }
    } catch {} finally {
      this.probingFreshActive = false;
    }
  }

  revealFileInExplorer(rawFile, cx, { scroll = true, rootOverride = null, force = false } = {}) {
    const rel = this.normalizeRelPath(rawFile, rootOverride);
    if (!rel) return;
    const base = this.root || this.cwd;
    if (!base) return;
    this.activeFile = rel;
    if (!force && rel === this.lastAutoRevealedFile) {
      if (scroll && this.view === "explorer") cx.notify();
      return;
    }
    this.lastAutoRevealedFile = rel;

    const parts = rel.split("/").filter(Boolean);
    const ancestors = [];
    for (let i = 0; i < parts.length - 1; i++) {
      ancestors.push(parts.slice(0, i + 1).join("/"));
    }
    let expandedAny = false;
    for (const dir of ancestors) {
      if (!this.folders.has(dir)) {
        this.folders.add(dir);
        expandedAny = true;
      }
    }
    const toLoad = ["", ...ancestors].filter((f) => !this.entries.has(f) && !this.pendingFolders.has(f));
    if (scroll) this.pendingRevealPath = rel;

    if (toLoad.length === 0) {
      if (expandedAny || scroll) cx.notify();
      return;
    }

    const on = this.on;
    const targetContext = this.context;
    for (const f of toLoad) this.pendingFolders.add(f);
    cx.spawn(async (cx2) => {
      try {
        const listed = await listMany(toLoad.map((f) => (f ? `${base}/${f}` : base)), on);
        if (this.context !== targetContext) return;
        const cfgNow = getIdeSettings();
        toLoad.forEach((folder, idx) => {
          const items = listed[idx] ?? [];
          this.entries.set(
            folder,
            items
              .filter((e) => cfgNow.showHidden || !e.name.startsWith("."))
              .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)),
          );
        });
      } catch {}
      finally {
        for (const f of toLoad) this.pendingFolders.delete(f);
        cx2.notify();
      }
    });
    cx.notify();
  }

  revealActiveNow(cx) {
    if (this.activeFile) {
      this.revealFileInExplorer(this.activeFile, cx, { scroll: true, force: true });
      return;
    }
    const { space } = getContext();
    const base = this.root || this.cwd;
    const last = base ? shared("ide.ws.history")?.[wsHistoryKey(space, base)]?.lastFiles?.[0]?.file : null;
    if (last) {
      this.revealFileInExplorer(last, cx, { scroll: true, rootOverride: base, force: true });
    } else {
      this.probeFreshActiveFile(cx, true);
    }
  }

  createItem(cx) {
    const rel = this.newNameInput.value().trim();
    if (!rel) return;
    const base = this.root || this.cwd;
    const kind = this.newPrompt;
    this.newPrompt = null;
    this.newNameInput.set_value("");
    cx.spawn(async (cx) => {
      try {
        const sep = !this.on && win()?.platform === "windows" ? "\\" : "/";
        const abs = `${base}${sep}${rel}`;
        if (kind === "dir") {
          if (!this.on && win()?.platform === "windows") {
            await exec("powershell", ["-NoProfile", "-Command", `New-Item -ItemType Directory -Force -Path '${abs.replace(/'/g, "''")}'`], { on: this.on });
          } else {
            await exec("mkdir", ["-p", abs], { on: this.on });
          }
        } else {
          await saveText(abs, "", null, this.on);
        }
        this.refresh(cx);
      } catch (e) {
        this.note = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  toggleSelect(path, cx) {
    if (this.sel.has(path)) this.sel.delete(path);
    else this.sel.add(path);
    this.selAnchor = path;
    cx.notify();
  }

  selectRange(path, cx) {
    const vis = this.visiblePaths;
    const from = this.selAnchor ? vis.indexOf(this.selAnchor) : -1;
    const to = vis.indexOf(path);
    this.sel.clear();
    if (from >= 0 && to >= 0) {
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      for (let i = lo; i <= hi; i++) this.sel.add(vis[i]);
    } else {
      this.sel.add(path);
      this.selAnchor = path;
    }
    cx.notify();
  }

  deleteItem(rel, cx) {
    this.deleteItems([rel], cx);
  }

  openDeleteConfirm(targets) {
    openOverlay({
      mod: "ide-menu",
      kind: "popup",
      at: "pointer",
      width: 240,
      props: {
        items: [
          {
            id: "title",
            label: targets.length > 1 ? `Delete ${targets.length} items?` : `Delete ${targets[0].split("/").pop()}?`,
            disabled: true,
          },
          { sep: true },
          { id: "del_yes", label: "Delete", danger: true, hint: "Enter" },
          { id: "del_no", label: "Cancel", hint: "Esc" },
        ],
        payload: { source: "confirm-del", targets },
      },
    });
  }

  deleteItems(paths, cx) {
    const base = this.root || this.cwd;
    if (!base || !paths?.length) return;
    this.sel.clear();
    this.selAnchor = null;
    const sep = !this.on && win()?.platform === "windows" ? "\\" : "/";
    const abs = paths.map((rel) => `${base}${sep}${rel}`);
    cx.spawn(async (cx) => {
      try {
        if (!this.on && win()?.platform === "windows") {
          const lits = abs.map((a) => `'${a.replace(/'/g, "''")}'`).join(",");
          const r = await exec("powershell", ["-NoProfile", "-Command", `Remove-Item -LiteralPath ${lits} -Recurse -Force -ErrorAction Stop`], { on: this.on });
          if (r && r.code !== 0) throw new Error((r.stderr || r.stdout || "delete failed").trim());
        } else {
          const r = await exec("rm", ["-rf", ...abs], { on: this.on });
          if (r && r.code !== 0) throw new Error((r.stderr || r.stdout || "delete failed").trim());
        }
        bumpGitDirty();
        // Close the deleted file's editor tab/buffer right away, and drop its
        // sidebar highlight, instead of leaving a stale editor view behind.
        notifyFilesDeleted(abs, base, this.on);
        if (this.activeFile && paths.some((p) => this.activeFile === p || this.activeFile.startsWith(`${p}/`))) {
          this.activeFile = null;
        }
        notify({ title: "Deleted", body: paths.length === 1 ? paths[0] : `${paths.length} items`, level: "info" });
        this.refresh(cx, { force: true });
      } catch (e) {
        this.note = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  async copyTextToClipboard(text) {
    const b64 = toBase64Utf8(text);
    if (!this.on && win()?.platform === "windows") {
      await exec("powershell", ["-NoProfile", "-Command", `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | Set-Clipboard`], {}).catch(() => {});
    } else {
      await exec("sh", ["-c", 'printf %s "$1" | base64 -d | clip.exe 2>/dev/null || printf %s "$1" | base64 -d | xclip -selection clipboard 2>/dev/null || true', "clip", b64], { on: this.on }).catch(() => {});
    }
    notify({ title: "Copied", body: text, level: "info" });
  }

  async copyFilesToOsClipboard(rels) {
    try {
      const absList = rels.map((rel) => this.absOf(rel));
      let winPaths;
      if (!this.on) {
        winPaths = absList;
      } else {
        // WSL/machine workspace: wslpath accepts ONE path per call, so run one call per path
        winPaths = [];
        for (const abs of absList) {
          const r = await exec("wslpath", ["-w", abs], { on: this.on, timeout: 8000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
          const winPath = String(r.stdout ?? "").trim();
          if (r.code !== 0 || !winPath) {
            notify({ title: "Copy Failed", body: `Can't map these paths to Windows on "${this.on}"`, level: "error", timeout: 5000 });
            return;
          }
          winPaths.push(winPath);
        }
      }
      const b64 = toBase64Utf8(JSON.stringify(winPaths));
      const ps = `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | ConvertFrom-Json; Set-Clipboard -LiteralPath $p`;
      const r = await exec("powershell", ["-NoProfile", "-Command", ps], { timeout: 15000 });
      if (r.code !== 0) {
        notify({ title: "Copy Failed", body: String(r.stderr ?? "").trim() || "Set-Clipboard failed", level: "error", timeout: 5000 });
        return;
      }
      notify({
        title: "Copied to Windows Clipboard",
        body: winPaths.length === 1 ? winPaths[0] : `${winPaths.length} items — paste with Ctrl+V in Explorer`,
        level: "success",
      });
    } catch (e) {
      notify({ title: "Copy Failed", body: String(e?.message ?? e), level: "error", timeout: 5000 });
    }
  }

  finishRename(cx) {
    const from = this.renameFrom;
    const to = this.renameInput.value().trim();
    this.renameFrom = null;
    if (!from || !to || from === to) {
      cx.notify();
      return;
    }
    const base = this.root || this.cwd;
    const sep = !this.on && win()?.platform === "windows" ? "\\" : "/";
    cx.spawn(async (cx) => {
      try {
        if (!this.on && win()?.platform === "windows") {
          await exec("powershell", ["-NoProfile", "-Command", `Move-Item -LiteralPath '${base}${sep}${from}' -Destination '${base}${sep}${to}'`], {});
        } else {
          await exec("mv", [`${base}/${from}`, `${base}/${to}`], { on: this.on });
        }
        notify({ title: "Renamed", body: `${from} → ${to}`, level: "success" });
        this.refresh(cx);
      } catch (e) {
        this.note = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  async pasteInto(targetDir, cx) {
    if (!this.clipboard?.path) return;
    const base = this.root || this.cwd;
    const srcRel = this.clipboard.path;
    const name = srcRel.split("/").pop();
    const destRel = targetDir ? `${targetDir}/${name}` : name;
    const sep = !this.on && win()?.platform === "windows" ? "\\" : "/";
    const srcAbs = `${base}${sep}${srcRel}`;
    let destAbs = `${base}${sep}${destRel}`;
    if (srcAbs === destAbs) destAbs = `${base}${sep}${targetDir ? `${targetDir}/` : ""}copy-${name}`;
    try {
      if (!this.on && win()?.platform === "windows") {
        const cmd = this.clipboard.mode === "cut"
          ? `Move-Item -LiteralPath '${srcAbs}' -Destination '${destAbs}'`
          : `Copy-Item -LiteralPath '${srcAbs}' -Destination '${destAbs}' -Recurse`;
        await exec("powershell", ["-NoProfile", "-Command", cmd], {});
      } else {
        if (this.clipboard.mode === "cut") await exec("mv", [srcAbs, destAbs], { on: this.on });
        else await exec("cp", ["-r", srcAbs, destAbs], { on: this.on });
      }
      if (this.clipboard.mode === "cut") this.clipboard = null;
      this.refresh(cx);
    } catch (e) {
      this.note = String(e?.message ?? e);
      cx.notify();
    }
  }

  // Drops arrive as absolute paths on this computer, and this app is a Windows
  // binary, so they are always Windows paths (X:\... or \\wsl.localhost\...).
  // A Windows workspace keeps them as-is. A WSL workspace maps them to Linux
  // paths: X:\a\b -> /mnt/x/a/b, \\wsl.localhost\<distro>\rest -> /rest.
  // A remote Linux machine has no mapping, so a Windows path returns null.
  dropPath(src, winHost) {
    if (winHost) return src;
    if (win()?.platform !== "windows") return src;
    const unc = /^\\\\wsl(?:\.localhost|\$)\\[^\\/]+(?:[\\/](.*))?$/i.exec(src);
    const drive = /^([A-Za-z]):[\\/](.*)$/.exec(src);
    if (!unc && !drive) return src; // already a Linux path
    const isWsl = /wsl/i.test(String(this.on || "")) || /^\/mnt\/[A-Za-z](\/|$)/.test(this.root || this.cwd || "");
    if (!isWsl) return null;
    if (unc) return `/${(unc[1] ?? "").replace(/\\/g, "/")}`;
    return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`;
  }

  dropFiles(paths, targetDir, cx) {
    // Our own internal row drag may also reach on_drop; never copy it.
    if (this.filesDrag || Date.now() - this.dragEndedAt < 600) return;
    const base = this.root || this.cwd;
    if (!base || !paths?.length) return;
    const now = Date.now();
    if (now - (this.lastDropAt ?? 0) < 400) return;
    this.lastDropAt = now;
    // A workspace on this computer keeps Windows paths end to end. A WSL
    // workspace rewrites drops into /mnt/<drive>/… and copies through sh.
    const winHost = !this.on && win()?.platform === "windows";
    const sep = winHost ? "\\" : "/";
    const dest = targetDir ? `${base}${sep}${targetDir}` : base;
    const srcs = paths.map((p) => this.dropPath(String(p), winHost)).filter(Boolean);
    if (!srcs.length) {
      notify({ title: "Drop Failed", body: `Files from this Windows PC can't be copied to the remote machine "${this.on}".`, level: "warning", timeout: 5000 });
      return;
    }
    cx.spawn(async (cx) => {
      try {
        let r;
        if (winHost) {
          // The payload goes in an env var: PowerShell 5.1 mangles quotes in native args.
          const payload = toBase64Utf8(JSON.stringify({ dest, srcs }));
          const ps = [
            "$j = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:HERDR_DROP)) | ConvertFrom-Json",
            "foreach ($s in $j.srcs) {",
            "  if (-not (Test-Path -LiteralPath $s)) { continue }",
            "  $leaf = Split-Path -Leaf $s",
            "  $ext = [IO.Path]::GetExtension($leaf)",
            "  $stem = if ($ext) { $leaf.Substring(0, $leaf.Length - $ext.Length) } else { $leaf }",
            "  $name = $leaf",
            "  $i = 1",
            "  while (Test-Path -LiteralPath (Join-Path $j.dest $name)) { $name = $stem + '-' + $i + $ext; $i++ }",
            "  Copy-Item -LiteralPath $s -Destination (Join-Path $j.dest $name) -Recurse -Force",
            "}",
          ].join("\n");
          r = await exec("powershell", ["-NoProfile", "-Command", `$env:HERDR_DROP='${payload}'; ${ps}`], {});
        } else {
          const sh = 'dest=$1; shift; for src in "$@"; do [ -e "$src" ] || { echo "missing: $src" >&2; continue; }; b=${src##*/}; n=$b; i=1; while [ -e "$dest/$n" ]; do case "$b" in *.*) n=${b%.*}-$i.${b##*.} ;; *) n=$b-$i ;; esac; i=$((i+1)); done; cp -r "$src" "$dest/$n" || exit 1; done';
          r = await exec("sh", ["-c", sh, "drop", dest, ...srcs], { on: this.on });
        }
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "Copy failed").trim());
        bumpGitDirty();
        notify({ title: "Dropped", body: `${paths.length} file(s) → ${targetDir || base.split(/[\\/]/).pop()}`, level: "success" });
        this.refresh(cx, { force: true });
      } catch (e) {
        this.note = String(e?.message ?? e);
        notify({ title: "Drop Failed", body: this.note, level: "error", timeout: 5000 });
        cx.notify();
      }
    });
  }

  // Absolute path of a rel path, in the same format drag_paths and the Spaces drag use.
  absOf(rel) {
    const base = this.root || this.cwd || "";
    const winSep = !this.on && win()?.platform === "windows";
    const relDisp = winSep ? rel.replace(/\//g, "\\") : rel;
    return base ? `${base.replace(/[\\/]+$/, "")}${winSep ? "\\" : "/"}${relDisp}` : relDisp;
  }

  cancelFilesDrag() {
    const wasDragging = Boolean(this.filesDrag);
    this.pressDrag = null;
    this.filesDrag = null;
    this.dropOver = null;
    this.dragPos = null;
    if (wasDragging) setShared("ide.files.drag", null);
  }

  // Window-wide move: starts a row drag after 6px, tracks the drop target while dragging.
  onFilesWindowMove(e, cx) {
    if (!this.pressDrag) return;
    if (e?.pressed_button !== "left") {
      // Released outside the window (no mouse-up seen): cancel.
      const was = Boolean(this.filesDrag) || this.dropOver !== null;
      this.cancelFilesDrag();
      if (was) cx.notify();
      return;
    }
    if (!this.filesDrag) {
      const dx = e.position.x - this.pressDrag.x;
      const dy = e.position.y - this.pressDrag.y;
      if (Math.hypot(dx, dy) <= 6) return;
      const pressed = this.pressDrag.path;
      const paths = this.sel.has(pressed) ? [...this.sel] : [pressed];
      this.filesDrag = { paths };
      const items = paths.map((rel) => {
        const name = rel.split("/").pop();
        const ent = (this.entries.get(parentOf(rel)) ?? []).find((x) => x.name === name);
        return { abs: this.absOf(rel), dir: Boolean(ent?.dir) };
      });
      setShared("ide.files.drag", { seq: Date.now(), on: this.on ?? null, items });
      this.dropOver = null;
      this.dropOverSeen = null;
      this.dropOverSince = Date.now();
      cx.notify();
      return;
    }
    // Pointer left the tree box: no drop target.
    const { width, height } = e.bounds ?? {};
    const lp = e.local_position;
    const inside = Boolean(lp) && width != null && lp.x >= 0 && lp.y >= 0 && lp.x <= width && lp.y <= height;
    if (!inside && this.dropOver !== null) {
      this.dropOver = null;
      cx.notify();
    }
    // Ghost card position: only re-render when it moved >= 2px or entered/left the pane.
    const prevPos = this.dragPos;
    this.dragPos = inside ? { x: lp.x, y: lp.y, w: width } : null;
    const moved = !prevPos !== !this.dragPos || (this.dragPos && (Math.abs(prevPos.x - lp.x) >= 2 || Math.abs(prevPos.y - lp.y) >= 2));
    if (moved) cx.notify();
  }

  // Hover-to-expand: a collapsed folder that stays the drop target for 700ms opens
  // (expand only, never collapse). A timer, because a resting pointer sends no moves.
  scheduleHoverExpand(target, cx) {
    const seq = (this.hoverExpandSeq = (this.hoverExpandSeq ?? 0) + 1);
    if (!target || this.folders.has(target)) return;
    cx.timer.after(700, (cx2) => {
      if (seq !== this.hoverExpandSeq || !this.filesDrag || this.dropOver !== target || this.folders.has(target)) return;
      this.toggleFolder(target, cx2);
    });
  }

  onFilesWindowUp(_e, cx) {
    const drag = this.filesDrag;
    const target = this.dropOver;
    this.pressDrag = null;
    this.filesDrag = null;
    this.dropOver = null;
    this.dragPos = null;
    // Plain clicks never set dragEndedAt, so the click that follows still selects/opens.
    if (!drag) return;
    this.dragEndedAt = Date.now();
    if (target !== null) this.moveInto(drag.paths, target, cx);
    // The Spaces sidebar reads the shared drag on its own mouse-up; keep it briefly.
    cx.timer.after(400, () => setShared("ide.files.drag", null));
    cx.notify();
  }

  moveInto(relPaths, targetDir, cx) {
    const base = this.root || this.cwd;
    if (!base || !relPaths?.length) return;
    const winHost = !this.on && win()?.platform === "windows";
    const plan = [];
    for (const src of relPaths) {
      if (targetDir === src || targetDir.startsWith(`${src}/`)) continue; // into itself
      if (parentOf(src) === targetDir) continue; // already there
      const name = src.split("/").pop();
      const destRel = targetDir ? `${targetDir}/${name}` : name;
      plan.push({ name, srcRel: src, srcAbs: this.absOf(src), destRel, destAbs: this.absOf(destRel) });
    }
    if (!plan.length) return;
    cx.spawn(async (cx) => {
      const moved = [];
      let failure = null;
      for (const item of plan) {
        try {
          const exists = winHost
            ? (await exec("powershell", ["-NoProfile", "-Command", `Test-Path -LiteralPath '${winLit(item.destAbs)}'`], { on: this.on })).stdout?.trim() === "True"
            : (await exec("test", ["-e", item.destAbs], { on: this.on })).code === 0;
          if (exists) {
            notify({ title: "Move Skipped", body: `${item.name} already exists in ${targetDir || "project root"}`, level: "warning", timeout: 4000 });
            continue;
          }
          if (winHost) {
            const r = await exec("powershell", ["-NoProfile", "-Command", `Move-Item -LiteralPath '${winLit(item.srcAbs)}' -Destination '${winLit(item.destAbs)}'`], { on: this.on });
            if (r && r.code !== 0) throw new Error((r.stderr || r.stdout || "move failed").trim());
          } else {
            const r = await exec("mv", ["-n", item.srcAbs, item.destAbs], { on: this.on });
            if (r && r.code !== 0) throw new Error((r.stderr || r.stdout || "move failed").trim());
          }
          moved.push(item);
        } catch (e) {
          failure = String(e?.message ?? e);
          break;
        }
      }
      if (moved.length) {
        bumpGitDirty();
        notifyFilesDeleted(moved.map((m) => m.srcAbs), base, this.on);
        if (this.activeFile && moved.some((m) => this.activeFile === m.srcRel || this.activeFile.startsWith(`${m.srcRel}/`))) {
          this.activeFile = null;
        }
        if (targetDir) this.folders.add(targetDir);
        this.sel.clear();
        notify({ title: "Moved", body: `${moved.length} item(s) → ${targetDir || "project root"}`, level: "success" });
      }
      if (failure) {
        this.note = failure;
        notify({ title: "Move Failed", body: failure, level: "error", timeout: 5000 });
      }
      this.refresh(cx, { force: true });
      cx.notify();
    });
  }

  async addToGitignore(rel, cx) {
    if (!this.root) return;
    const sep = !this.on && win()?.platform === "windows" ? "\\" : "/";
    const gi = `${this.root}${sep}.gitignore`;
    const cur = (await readTextFile(gi, { on: this.on })) ?? "";
    const line = `/${rel}`;
    if (!cur.split("\n").some((l) => l.trim() === line || l.trim() === rel)) {
      const next = (cur && !cur.endsWith("\n") ? `${cur}\n` : cur) + `${line}\n`;
      await saveText(gi, next, cur, this.on);
    }
    notify({ title: ".gitignore", body: `Added ${line}`, level: "info" });
    this.refresh(cx);
  }

  openExplorerMenu(entry, path) {
    const parentDir = entry.dir ? path : (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
    const multiSel = this.sel.size > 1 && this.sel.has(path);
    const targets = multiSel ? [...this.sel] : [path];
    const items = [];
    if (!multiSel) {
      if (!entry.dir) items.push({ id: "open", label: "Open in Editor", hint: "Enter" });
      if (!entry.dir && /\.(md|markdown|mdx|pdf|png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(String(entry.name ?? path))) items.push({ id: "preview", label: "Open Preview" });
      items.push({
        id: "reveal_os",
        label: "Open in File Explorer",
      });
      items.push({ sep: true });
    }
    items.push({ id: "new_file", label: "New File…" });
    items.push({ id: "new_folder", label: "New Folder…" });
    items.push({ sep: true });
    if (!multiSel) {
      items.push({ id: "cut", label: "Cut" });
      items.push({ id: "copy", label: "Copy" });
      if (this.clipboard) items.push({ id: "paste", label: `Paste (${this.clipboard.path.split("/").pop()})` });
      if (!entry.dir) items.push({ id: "duplicate", label: "Duplicate" });
      items.push({ sep: true });
      items.push({ id: "rename", label: "Rename…" });
    }
    if (win()?.platform === "windows") items.push({ id: "copy_os", label: multiSel ? `Copy ${targets.length} Items to Windows Clipboard` : "Copy to Windows Clipboard" });
    items.push({ id: "delete", label: multiSel ? `Delete Selected (${targets.length})` : "Delete", danger: true });
    items.push({ sep: true });
    if (multiSel) {
      items.push({ id: "copy_rel", label: "Copy Relative Paths" });
    } else {
      items.push({ id: "copy_path", label: "Copy Path" });
      items.push({ id: "copy_rel", label: "Copy Relative Path" });
    }
    if (this.root && !multiSel) {
      items.push({ sep: true });
      items.push({ id: "stage", label: "Git: Stage (git add)" });
      items.push({ id: "gitignore", label: "Add to .gitignore" });
    }
    openOverlay({
      mod: "ide-menu",
      kind: "popup",
      at: "pointer",
      width: 220,
      props: { items, payload: { source: "explorer", path, dir: entry.dir, parentDir, paths: targets } },
    });
  }

  openExplorerBgMenu() {
    const items = [
      { id: "new_file", label: "New File…" },
      { id: "new_folder", label: "New Folder…" },
    ];
    if (this.clipboard) items.push({ id: "paste", label: `Paste (${this.clipboard.path.split("/").pop()})` });
    items.push({ sep: true });
    items.push({ id: "collapse_all", label: "Collapse Folders" });
    items.push({ id: "refresh", label: "Refresh" });
    openOverlay({
      mod: "ide-menu",
      kind: "popup",
      at: "pointer",
      width: 220,
      props: { items, payload: { source: "explorer-bg", path: "", dir: true, parentDir: "" } },
    });
  }

  openScmMenu(f, kind) {
    const staged = kind === "staged";
    const conflict = kind === "conflict";
    const items = [];
    if (conflict) {
      items.push({ id: "resolve", label: "Resolve Conflicts (3-Way)" });
      items.push({ sep: true });
    }
    items.push({ id: "open", label: "Open in Editor" });
    if (!conflict) items.push({ id: "diff", label: "View Diff" });
    items.push({ id: "reveal_os", label: "Open in File Explorer" });
    items.push({ sep: true });
    if (staged) {
      items.push({ id: "unstage", label: "Unstage Changes" });
    } else if (!conflict) {
      items.push({ id: "stage", label: "Stage Changes" });
      if (f.status === "?") {
        items.push({ id: "delete", label: "Delete Untracked File", danger: true });
      } else {
        items.push({ id: "discard", label: "Discard Changes", danger: true });
      }
    }
    items.push({ sep: true });
    items.push({ id: "copy_rel", label: "Copy Relative Path" });
    items.push({ id: "gitignore", label: "Add to .gitignore" });
    openOverlay({
      mod: "ide-menu",
      kind: "popup",
      at: "pointer",
      width: 230,
      props: { items, payload: { source: "scm", path: f.path, staged, status: f.status, untracked: f.status === "?" } },
    });
  }

  openCommitMenu(c) {
    const items = [
      { id: "show_ref", label: "Show Changes" },
      { sep: true },
      { id: "cherry_pick", label: "Cherry-Pick" },
      { id: "revert", label: "Revert Commit" },
      { id: "checkout_ref", label: "Checkout (Detached HEAD)" },
      { sep: true },
      { id: "reset_soft", label: "Soft Reset Here…", danger: true },
      { id: "reset_mixed", label: "Mixed Reset Here…", danger: true },
      { sep: true },
      { id: "copy_hash", label: "Copy Commit Hash" },
      { id: "copy_msg", label: "Copy Commit Message" },
    ];
    openOverlay({
      mod: "ide-menu",
      kind: "popup",
      at: "pointer",
      width: 230,
      props: { items, payload: { source: "commit", hash: c.hash, subject: c.subject } },
    });
  }

  openStashMenu(s) {
    const items = [
      { id: "show_stash", label: "Show Stash Diff" },
      { sep: true },
      { id: "stash_apply", label: "Apply Stash" },
      { id: "stash_pop", label: "Pop Stash" },
      { id: "stash_drop", label: "Drop Stash…", danger: true },
    ];
    openOverlay({
      mod: "ide-menu",
      kind: "popup",
      at: "pointer",
      width: 210,
      props: { items, payload: { source: "stash", ref: s.ref, msg: s.msg } },
    });
  }

  showRefDiff(ref, isStash, cx) {
    const base = this.root || this.cwd;
    if (!base || !ref) return;
    openDiffInCenterEditor({
      title: isStash ? `Stash: ${ref}` : `Commit: ${ref}`,
      ref,
      isStash,
      root: base,
      on: this.on,
    }, cx);
  }

  handleMenuAction(act, cx) {
    const p = act.payload ?? {};
    if (act.id === "del_yes") return this.deleteItems(p.targets ?? [], cx);
    if (act.id === "del_no") return;
    if (p.source === "confirm-del") return;
    if (p.source === "commit") {
      if (act.id === "show_ref") return this.showRefDiff(p.hash, false, cx);
      if (act.id === "cherry_pick") return this.runGit(["cherry-pick", "--", p.hash], `Cherry-picked ${p.hash}`, cx);
      if (act.id === "revert") return this.runGit(["revert", "--no-edit", "--", p.hash], `Reverted ${p.hash}`, cx);
      if (act.id === "checkout_ref") return this.runGit(["checkout", p.hash], `Checked out ${p.hash}`, cx);
      if (act.id === "reset_soft") {
        this.confirmGit = { prompt: `Soft reset HEAD to ${p.hash}?`, args: ["reset", "--soft", p.hash], title: `Soft reset to ${p.hash}` };
        cx.notify();
        return;
      }
      if (act.id === "reset_mixed") {
        this.confirmGit = { prompt: `Mixed reset HEAD to ${p.hash}?`, args: ["reset", "--mixed", p.hash], title: `Mixed reset to ${p.hash}` };
        cx.notify();
        return;
      }
      if (act.id === "copy_hash") return cx.spawn(async () => this.copyTextToClipboard(p.hash));
      if (act.id === "copy_msg") return cx.spawn(async () => this.copyTextToClipboard(p.subject));
      return;
    }
    if (p.source === "stash") {
      if (act.id === "show_stash") return this.showRefDiff(p.ref, true, cx);
      if (act.id === "stash_apply") return this.runGit(["stash", "apply", "--", p.ref], `Applied ${p.ref}`, cx);
      if (act.id === "stash_pop") return this.runGit(["stash", "pop", "--", p.ref], `Popped ${p.ref}`, cx);
      if (act.id === "stash_drop") {
        this.confirmGit = { prompt: `Drop ${p.ref} (${p.msg})?`, args: ["stash", "drop", "--", p.ref], title: `Dropped ${p.ref}` };
        cx.notify();
      }
      return;
    }
    const path = p.path;
    const base = this.root || this.cwd;
    const allowNoPath = act.id === "new_file" || act.id === "new_folder" || act.id === "paste" || act.id === "collapse_all" || act.id === "refresh";
    if (!path && !allowNoPath) return;

    if (act.id === "collapse_all") {
      this.folders.clear();
      this.pendingRevealPath = null;
      cx.notify();
      return;
    }
    if (act.id === "refresh") return this.refresh(cx, { force: true });

    if (act.id === "open") return this.openFile(path, 1, cx);
    if (act.id === "preview") return openPreviewWindow({ file: path, root: this.root || this.cwd, on: this.on ?? null });
    if (act.id === "reveal_os") return this.revealInOsFileManager(path, Boolean(p.dir), cx);
    if (act.id === "copy_os") {
      const rels = p.source === "explorer" && Array.isArray(p.paths) && p.paths.length ? p.paths : [path];
      cx.spawn(async () => this.copyFilesToOsClipboard(rels));
      return;
    }
    if (act.id === "diff") return this.showDiff(path, Boolean(p.staged), Boolean(p.untracked || p.status === "?"), cx);
    if (act.id === "resolve") {
      return openOverlay({ mod: "merge-editor", kind: "popup", at: "top", offset: 24, width: 0.76, height: 0.90, props: { file: path } });
    }
    if (act.id === "new_file" || act.id === "new_folder") {
      this.view = "explorer";
      this.newPrompt = act.id === "new_folder" ? "dir" : "file";
      const prefix = p.parentDir ? `${p.parentDir}/` : "";
      this.newNameInput.set_value(prefix);
      this.newNameInput.focus();
      cx.notify();
      return;
    }
    if (act.id === "cut" || act.id === "copy") {
      this.clipboard = { mode: act.id, path };
      notify({ title: act.id === "cut" ? "Cut" : "Copied", body: path, level: "info" });
      return;
    }
    if (act.id === "paste") {
      cx.spawn(async (cx) => this.pasteInto(p.parentDir ?? "", cx));
      return;
    }
    if (act.id === "duplicate") {
      this.clipboard = { mode: "copy", path };
      cx.spawn(async (cx) => this.pasteInto(p.parentDir ?? "", cx));
      return;
    }
    if (act.id === "rename") {
      this.renameFrom = path;
      this.renameInput.set_value(path);
      this.renameInput.focus();
      cx.notify();
      return;
    }
    if (act.id === "delete") {
      const targets = p.source === "explorer" && Array.isArray(p.paths) && p.paths.length > 1 ? p.paths : [path];
      if (getIdeSettings().confirmDelete) this.openDeleteConfirm(targets);
      else this.deleteItems(targets, cx);
      return;
    }
    if (act.id === "copy_path") {
      const sep = !this.on && win()?.platform === "windows" ? "\\" : "/";
      cx.spawn(async () => this.copyTextToClipboard(`${base}${sep}${path}`));
      return;
    }
    if (act.id === "copy_rel") {
      const lines = p.source === "explorer" && Array.isArray(p.paths) && p.paths.length > 1 ? p.paths.join("\n") : path;
      cx.spawn(async () => this.copyTextToClipboard(lines));
      return;
    }
    if (act.id === "stage") return this.runGit(["add", "--", path], null, cx);
    if (act.id === "unstage") return this.runGit(["reset", "HEAD", "--", path], null, cx);
    if (act.id === "discard") return this.runGit(["checkout", "--", path], null, cx);
    if (act.id === "gitignore") {
      cx.spawn(async (cx) => this.addToGitignore(path, cx));
    }
  }

  runGit(args, title, cx) {
    if (!this.root || this.busy) return;
    this.busy = true;
    this.note = null;
    this.syncLabel = args.length === 1 && (args[0] === "pull" || args[0] === "push" || args[0] === "sync")
      ? (args[0] === "sync" ? "Syncing…" : args[0] === "pull" ? "Pulling…" : "Pushing…")
      : null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (args.length === 1 && (args[0] === "pull" || args[0] === "push" || args[0] === "sync")) {
          const res = await runGitSyncWithUpstream(args[0], this.root, this.on);
          if (!res.ok) this.note = res.detail;
          this.refresh(cx, { force: true });
          return;
        }
        const r = await exec("git", args, { cwd: this.root, on: this.on });
        if (r.code !== 0) {
          this.note = (r.stderr || r.stdout || "git command failed").trim();
          if (title) notify({ title: `${title} Failed`, body: this.note, level: "error", timeout: 4500 });
        } else {
          bumpGitDirty();
          if (title) notify({ title, body: r.stdout.trim() || r.stderr.trim() || "Done", level: "success", timeout: 4500 });
        }
        this.refresh(cx, { force: true });
      } catch (e) {
        this.note = String(e?.message ?? e);
        if (title) notify({ title: `${title} Failed`, body: this.note, level: "error", timeout: 4500 });
        cx.notify();
      } finally {
        this.busy = false;
        this.syncLabel = null;
        cx.notify();
      }
    });
  }

  runUndoLastCommit(cx) {
    if (!this.root || this.busy) return;
    this.busy = true;
    this.note = null;
    this.syncLabel = "Undoing…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await undoLastCommit(this.root, this.on);
        if (res.ok) {
          notify({ title: "Undo Last Commit", body: res.detail, level: "info", timeout: 4500 });
        } else {
          this.note = res.error;
          notify({ title: "Undo Failed", body: this.note, level: "error", timeout: 4500 });
        }
        this.refresh(cx, { force: true });
      } catch (e) {
        this.note = String(e?.message ?? e);
        notify({ title: "Undo Failed", body: this.note, level: "error", timeout: 4500 });
        cx.notify();
      } finally {
        this.busy = false;
        this.syncLabel = null;
        cx.notify();
      }
    });
  }

  // Open the OS file manager at the entry: a file's containing folder
  // with the file selected, a folder itself. Remote (WSL) paths are
  // translated to their Windows drive/UNC form (same conversion as
  // openExternalEditor) and opened locally.
  revealInOsFileManager(relPath, isDir, cx) {
    const base = this.root || this.cwd;
    if (!base || !relPath) return;
    const abs = /^(?:[A-Za-z]:[\\/]|\/)/.test(relPath)
      ? relPath
      : `${String(base).replace(/[\\/]+$/, "")}/${relPath}`;
    const platform = win()?.platform;
    cx.spawn(async () => {
      try {
        if (this.on) {
          if (platform === "windows" || !platform) {
            const winPath =
              abs.startsWith("/mnt/") && abs[5]
                ? `${abs[5].toUpperCase()}:${abs.slice(6).replace(/\//g, "\\")}`
                : `\\\\wsl.localhost\\ubuntu${abs.replace(/\//g, "\\")}`;
            await exec("explorer.exe", [isDir ? winPath : `/select,${winPath}`], {}).catch(() => {});
            return;
          }
          const target = isDir ? abs : abs.slice(0, abs.lastIndexOf("/")) || "/";
          await exec("xdg-open", [target], { on: this.on }).catch(() => {});
          return;
        }
        if (platform === "darwin") {
          await exec("open", isDir ? [abs] : ["-R", abs], {}).catch(() => {});
          return;
        }
        if (platform === "windows" || !platform) {
          const winPath = abs.replace(/\//g, "\\");
          await exec("explorer.exe", [isDir ? winPath : `/select,${winPath}`], {}).catch(() => {});
          return;
        }
        const target = isDir ? abs : abs.slice(0, abs.lastIndexOf("/")) || "/";
        await exec("xdg-open", [target], {}).catch(() => {});
      } catch {}
    });
  }

  showDiff(path, staged, untracked, cx) {
    const base = this.root || this.cwd;
    if (!base || !path) return;
    openDiffInCenterEditor({
      title: `Diff: ${path.split("/").pop()}`,
      file: path,
      staged: Boolean(staged),
      untracked: Boolean(untracked),
      root: base,
      on: this.on,
    }, cx);
  }

  commit(cx) {
    const msg = this.message.trim();
    if (!msg || !this.root || this.busy) return;
    this.busy = true;
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (this.staged.length === 0) {
          const add = await exec("git", ["add", "-A"], { cwd: this.root, on: this.on, timeout: 120000 });
          if (add.code !== 0) {
            this.note = (add.stderr || add.stdout || "git add failed").trim();
            cx.notify();
            return;
          }
        }
        const r = await exec("git", ["commit", "-m", msg], { cwd: this.root, on: this.on, timeout: 120000 });
        if (r.code === 0) {
          this.message = "";
          this.commitInput.set_value("");
          bumpGitDirty();
          notify({ title: "Git Commit", body: msg, level: "success" });
          this.refresh(cx, { force: true });
        } else {
          this.note = (r.stderr || r.stdout).trim();
          cx.notify();
        }
      } catch (e) {
        this.note = String(e?.message ?? e);
        cx.notify();
      } finally {
        this.busy = false;
      }
    });
  }

  draftAi(cx) {
    if (!this.root || this.busy) return;
    this.busy = true;
    this.note = null;
    this.aiNotice = "Generating AI commit message…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (this.staged.length === 0) {
          const add = await exec("git", ["add", "-A"], { cwd: this.root, on: this.on, timeout: 120000 });
          if (add.code !== 0) {
            this.note = (add.stderr || add.stdout || "git add failed").trim();
            this.aiNotice = null;
            notify({ title: "AI Commit Failed", body: this.note, level: "error", timeout: 5000 });
            return;
          }
        }
        const stat = await exec("git", [...READ, "diff", "--cached", "--stat"], { cwd: this.root, on: this.on });
        const diffStat = stat.stdout.trim();
        if (!diffStat) {
          this.note = "Nothing to commit (working tree clean).";
          this.aiNotice = null;
          notify({ title: "AI Commit", body: this.note, level: "info", timeout: 3500 });
          return;
        }
        const summaryLine = diffStat.split("\n").pop()?.trim() || "";
        const patch = await gitDiffCachedCapped(this.root, this.on, 6000);
        const gen = await generateAiCommitMessage(diffStat, patch, this.root, this.on);
        if (!gen.ok) {
          this.aiNotice = null;
          this.note = gen.error;
          showAiCommitLogPopup({
            title: "AI Commit 生成失败",
            status: "AI Generate Failed",
            error: gen.error,
            logs: gen.logs,
            draft: gen.msg,
            needEdit: true,
            root: this.root,
            on: this.on,
          });
          return;
        }
        const msg = gen.msg;
        this.message = msg;
        this.commitInput.set_value(msg.split("\n")[0]);
        this.aiNotice = summaryLine ? `${msg}\n${summaryLine}` : msg;
        cx.notify();
        const r = await exec("git", ["commit", "-m", msg], { cwd: this.root, on: this.on, timeout: 120000 });
        if (r.code === 0) {
          this.message = "";
          this.commitInput.set_value("");
          bumpGitDirty();
          notify({ title: "AI Commit ✓", body: msg.split("\n")[0], level: "success", timeout: 7000 });
          this.refresh(cx);
          const shown = this.aiNotice;
          cx.timer.after(9000, (cx2) => {
            if (this.aiNotice === shown) {
              this.aiNotice = null;
              cx2.notify();
            }
          });
        } else {
          const errMsg = (r.stderr || r.stdout || "git commit failed").trim();
          this.note = errMsg;
          this.aiNotice = null;
          showAiCommitLogPopup({
            title: "Git Commit 失败日志",
            status: "git commit failed",
            error: errMsg,
            logs: [...(gen.logs ?? []), `[git commit] exit=${r.code} stderr=${r.stderr ?? ""} stdout=${r.stdout ?? ""}`],
            draft: msg,
            needEdit: true,
            root: this.root,
            on: this.on,
          });
        }
      } catch (e) {
        const errMsg = String(e?.message ?? e);
        this.aiNotice = null;
        this.note = errMsg;
        showAiCommitLogPopup({
          title: "AI Commit 异常日志",
          status: "Exception",
          error: errMsg,
          logs: [`[exception] ${errMsg}`],
          root: this.root,
          on: this.on,
        });
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  formatPathTooltip(relPath, base, leafOverride) {
    const sep = !this.on && win()?.platform === "windows" ? "\\" : "/";
    const relDisp = sep === "\\" ? relPath.replace(/\//g, "\\") : relPath;
    const absDisp = base ? `${base.replace(/[\\/]+$/, "")}${sep}${relDisp}` : relDisp;
    const leaf = leafOverride || relPath.split(/[\\/]/).pop() || relPath;
    return absDisp === leaf ? absDisp : `${leaf} — ${absDisp}`;
  }

  renderExplorer(t, cx) {
    const cfg = getIdeSettings();
    const base = this.root || this.cwd;
    const descs = [];
    let activeRowIdx = -1;
    this.visiblePaths = [];
    const walk = (prefix, depth) => {
      if (descs.length >= 800 || depth > 25) return;
      for (const entry of this.entries.get(prefix) ?? []) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        const open = this.folders.has(path);
        const isActive = !entry.dir && this.activeFile === path;
        const isSel = this.sel.has(path);
        this.visiblePaths.push(path);
        const mark = cfg.gitDecorations ? this.marks[`${base}/${path}`] : null;
        if (this.pendingRevealPath && this.pendingRevealPath === path) {
          activeRowIdx = descs.length;
        }
        descs.push({ entry, path, depth, open, isActive, isSel, mark });
        if (entry.dir && open) walk(path, depth + 1);
      }
    };
    walk("", 0);
    const buildRow = (d) => {
      const { entry, path, depth, open, isActive, isSel, mark } = d;
      const dropHere = Boolean(this.filesDrag) && entry.dir && this.dropOver === path;
      // Dragging a row that is part of a multi-selection drags the whole selection.
      const dragAbs = isSel && this.sel.size > 1 ? [...this.sel].map((p) => this.absOf(p)) : [this.absOf(path)];
      return h_flex()
            .id(`ide-f-${path}`)
            .w_full()
            .h(21)
            .flex_none()
            .pl(6 + depth * 8)
            .pr(4)
            .gap(5)
            .items_center()
            .rounded(4)
            .cursor_pointer()
            .tooltip(this.formatPathTooltip(path, base, entry.name))
            .drag_paths(dragAbs, { on: this.on ?? null })
            .when(isActive && !dropHere, (el) => el.bg(t.selected).text_color(t.foreground).font_semibold())
            .when(!isActive && isSel && !dropHere, (el) => el.bg(t.hover).text_color(t.foreground))
            .when(!isActive && !isSel && !dropHere, (el) => el.hover((s) => s.bg(t.hover)))
            .when(dropHere, (el) => el.bg(t.accent + "33").border_1().border_color(t.accent))
            .when(Boolean(this.filesDrag) && this.filesDrag.paths.includes(path), (el) => el.opacity(0.45))
            .on_mouse_down("left", (e, cx) => {
              // No stop_propagation: click and selection must keep working.
              this.pressDrag = { path, isDir: entry.dir, name: entry.name, open, gx: e.local_position?.x ?? 12, gy: e.local_position?.y ?? 10, x: e.position.x, y: e.position.y };
            })
            .on_mouse_move((_e, cx) => {
              if (!this.filesDrag) return;
              cx.stop_propagation();
              const target = entry.dir ? path : parentOf(path);
              if (target !== this.dropOver) {
                this.dropOver = target;
                this.scheduleHoverExpand(target, cx);
                cx.notify();
              }
            })
            .on_click((e, cx) => {
              // A drag release must not also open or select the row.
              if (Date.now() - this.dragEndedAt < 250) return;
              const m = e?.modifiers;
              if (m && (m.control || m.platform)) return this.toggleSelect(path, cx);
              if (m && m.shift) return this.selectRange(path, cx);
              this.sel.clear();
              this.sel.add(path);
              this.selAnchor = path;
              cx.notify();
              entry.dir ? this.toggleFolder(path, cx) : this.openFile(path, 1, cx);
            })
            .on_mouse_down("right", (_e, cx) => {
              cx.stop_propagation();
              if (this.sel.size && !this.sel.has(path)) {
                this.sel.clear();
                this.selAnchor = path;
                this.sel.add(path);
                cx.notify();
              } else if (!this.sel.size) {
                this.selAnchor = path;
              }
              this.openExplorerMenu(entry, path);
            })
            .when(entry.dir, (el) => el.on_drop((e, cx) => { cx.stop_propagation(); this.dropFiles(e?.paths, path, cx); }))
            .child(renderFileIcon(div, svg, entry.name, entry.dir, open, cfg.iconTheme, t, image))
            .child(div().flex_1().min_w(0).truncate().text_size(12).child(entry.name))
            .when(entry.dir && this.pendingFolders.has(path), (el) => el.child(div().text_size(10.5).text_color(t.dim).child("…")))
            .when(Boolean(mark), (el) =>
              el.child(div().text_size(10.5).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)),
            );
    };
    if (this.pendingRevealPath) {
      if (activeRowIdx >= 0) {
        this.treeScroll.scroll_to_item(activeRowIdx);
        this.pendingRevealPath = null;
      } else if (!this.loadingExplorer && this.pendingFolders.size === 0 && this.entries.has("")) {
        this.pendingRevealPath = null;
      }
    }

    const tinyBtn = (id, label, active, onClick) =>
      div().id(id).px(6).py(2).rounded(4).text_size(11).text_color(active ? t.accent : t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick).child(label);

    return v_flex()
      .flex_1()
      .min_h(0)
      .child(
        h_flex()
          .h(28)
          .px(8)
          .gap(3)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().flex_1().truncate().text_size(12).font_semibold().child(base?.split(/[\\/]/).pop() ?? "Explorer"))
          .child(tinyBtn("ide-exp-rev", "⌖", Boolean(this.activeFile), (_e, cx) => this.revealActiveNow(cx)))
          .child(tinyBtn("ide-exp-col", "⊟", false, (_e, cx) => { this.folders.clear(); this.pendingRevealPath = null; cx.notify(); }))
          .child(tinyBtn("ide-exp-newf", "+F", false, (_e, cx) => { this.newPrompt = "file"; this.newNameInput.focus(); cx.notify(); }))
          .child(tinyBtn("ide-exp-newd", "+D", false, (_e, cx) => { this.newPrompt = "dir"; this.newNameInput.focus(); cx.notify(); }))
          .child(tinyBtn("ide-exp-hid", ".*", cfg.showHidden, (_e, cx) => { updateIdeSettings({ showHidden: !cfg.showHidden }); this.refresh(cx); }))
          .child(tinyBtn("ide-exp-ref", "↻", false, (_e, cx) => this.refresh(cx))),
      )
      .when(Boolean(this.renameFrom), (el) =>
        el.child(
          h_flex().p(6).gap(6).border_b(1).border_color(t.accent)
            .child(div().text_size(11).text_color(t.dim).child("Rename:"))
            .child(div().flex_1().h(28).px(8).rounded(6).border_1().border_color(t.accent).child(Input.new(this.renameInput).h_full().text_size(12)))
            .child(tinyBtn("ide-ren-cancel", "×", false, (_e, cx) => { this.renameFrom = null; cx.notify(); })),
        ),
      )
      .when(Boolean(this.newPrompt), (el) =>
        el.child(
          h_flex().p(6).gap(6).border_b(1).border_color(t.border)
            .child(div().flex_1().h(28).px(8).rounded(6).border_1().border_color(t.accent).child(Input.new(this.newNameInput).h_full().text_size(12)))
            .child(tinyBtn("ide-new-cancel", "×", false, (_e, cx) => { this.newPrompt = null; cx.notify(); })),
        ),
      )
      .child(
        div().flex_1().min_h(0).relative()
          .on_drop((e, cx) => this.dropFiles(e?.paths, "", cx))
          .on_window_mouse_move((e, cx) => this.onFilesWindowMove(e, cx))
          .on_window_mouse_up("left", (e, cx) => this.onFilesWindowUp(e, cx))
          .child(
            v_flex().id("ide-exp-tree").track_scroll(this.treeScroll).absolute().inset_0().overflow_y_scroll().p(2)
              .when(Boolean(this.filesDrag) && this.dropOver === "", (el) => el.border_1().border_color(t.accent))
              .on_mouse_move((_e, cx) => {
                // Empty tree background = project root.
                if (!this.filesDrag || this.dropOver === "") return;
                this.dropOver = "";
                cx.notify();
              })
              .on_mouse_down("right", (_e, cx) => {
                cx.stop_propagation();
                this.sel.clear();
                this.selAnchor = null;
                this.openExplorerBgMenu();
              })
              // Not a virtual list: rows need their own handlers (drag, drop, modifier clicks,
              // right-click), which a virtual list's item renderer refuses. Capped in walk().
              .children(descs.map(buildRow))
              .when(descs.length === 0, (el) => el.child(div().p(10).text_size(12).text_color(t.dim).child(this.error || (this.loadingExplorer ? "Loading files…" : "No files")))),
          )
          .child(Scrollbar.vertical("ide-exp-tree").absolute().inset_0())
          .when(Boolean(this.filesDrag) && Boolean(this.dragPos), (el) => {
            const d = this.filesDrag;
            const p = this.dragPos;
            const dp = this.pressDrag;
            const name = dp?.name ?? (d?.paths?.[0] ?? "").split("/").pop();
            const isDir = Boolean(dp?.isDir);
            const open = Boolean(dp?.open);
            const gx = dp?.gx ?? 12;
            const count = d?.paths?.length ?? 1;
            el.child(
              div().absolute()
                // Float just above the pointer: a card under the pointer would hide the row being targeted.
                .left(Math.round(p.x - gx)).top(Math.round(p.y < 34 ? p.y + 30 : p.y - 32))
                .w(Math.max(120, Math.min(p.w - 8, 260))).h(24)
                .flex().flex_row().items_center().gap(6).px(8)
                .rounded(6).bg(String(t.raised || t.background).slice(0, 7)).border_1().border_color(t.accent).shadow_lg()
                .child(renderFileIcon(div, svg, name, isDir, open, cfg.iconTheme, t, image))
                .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(name))
                .when(count > 1, (c) => c.child(div().px(5).rounded(8).bg(t.accent).text_color("#ffffff").text_size(10.5).font_semibold().child(`+${count - 1}`)))
            );
            if (this.dropOver !== null) {
              const label = this.dropOver === "" ? "Move to project root" : `Move into ${this.dropOver.split("/").pop()}`;
              el.child(
                div().absolute().left(6).bottom(6).px(8).py(3).rounded(5).bg(t.accent).text_color("#ffffff").text_size(11).child(label)
              );
            }
            return el;
          })
      );
  }

  renderScm(t, cx) {
    const cfg = getIdeSettings();
    const base = this.root || this.cwd;
    const miniBtn = (id, label, tip, onClick) =>
      div().id(id).flex_none().h(20).px(6).flex().items_center().justify_center().rounded(4).text_size(11).text_color(t.muted).cursor_pointer().tooltip(tip).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick).child(label);

    const fileRow = (f, kind, idx, labelOverride) => {
      const staged = kind === "staged";
      const conflict = kind === "conflict";
      const actBtn = (suffix, txt, tip, fn) =>
        div().id(`scm-${kind}-${suffix}-${idx}`).px(4).py(0.5).rounded(4).text_size(11).text_color(t.dim).tooltip(tip).hover((s) => s.bg(t.raised).text_color(t.foreground)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(fn).child(txt);

      const statusColor = conflict || f.status === "D" ? t.ansi1 : f.status === "A" || f.status === "?" ? t.ansi2 : t.blocked;
      const fileName = f.path.split(/[\\/]/).pop() || f.path;
      return h_flex()
        .id(`scm-row-${kind}-${idx}`)
        .h(21)
        .pl(labelOverride ? 12 : 5)
        .pr(5)
        .gap(4)
        .items_center()
        .rounded(4)
        .cursor_pointer()
        .tooltip(this.formatPathTooltip(f.path, base))
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("right", () => this.openScmMenu(f, kind))
        .on_click((_e, cx) => {
          if (conflict) {
            openOverlay({ mod: "merge-editor", kind: "popup", at: "top", offset: 24, width: 0.76, height: 0.90, props: { file: f.path } });
          } else {
            this.showDiff(f.path, staged, f.status === "?", cx);
          }
        })
        .child(div().w(15).h(15).flex_none().flex().items_center().justify_center().rounded(3).bg(statusColor + "28").text_size(10).font_bold().text_color(statusColor).child(f.status))
        .child(renderFileIcon(div, svg, fileName, false, false, cfg.iconTheme, t, image))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(statusColor).child(labelOverride ?? fileName))
        .when(conflict, (el) => el.child(actBtn("res", "Resolve", "Open 3-way merge editor", () => openOverlay({ mod: "merge-editor", kind: "popup", at: "top", offset: 24, width: 0.76, height: 0.90, props: { file: f.path } }))))
        .when(staged, (el) =>
          el
            .child(actBtn("open", "↗", "Open in Editor", (_e, cx) => this.openFile(f.path, 1, cx)))
            .child(actBtn("un", "-", "Unstage", (_e, cx) => this.runGit(["reset", "HEAD", "--", f.path], null, cx))),
        )
        .when(!staged && !conflict, (el) =>
          el
            .child(actBtn("open", "↗", "Open in Editor", (_e, cx) => this.openFile(f.path, 1, cx)))
            .child(actBtn("st", "+", "Stage", (_e, cx) => this.runGit(["add", "--", f.path], null, cx)))
            .when(f.status !== "?", (el2) => el2.child(actBtn("dis", "↩", "Discard changes", (_e, cx) => this.runGit(["checkout", "--", f.path], null, cx)))),
        );
    };

    const capList = (list, kind) => {
      const limit = this.scmLimit[kind] ?? 200;
      const shown = list.slice(0, limit);
      const hidden = list.length - shown.length;
      return {
        shown,
        more: hidden > 0
          ? h_flex().id(`scm-more-${kind}`).h(22).px(8).items_center().rounded(4).cursor_pointer().text_size(11.5).text_color(t.accent).hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.scmLimit[kind] += 500; cx.notify(); }).child(`Show ${Math.min(500, hidden)} more… (${hidden} hidden)`)
          : null,
      };
    };

    const renderGroup = (list, kind) => {
      const { shown, more } = capList(list, kind);
      if (!cfg.scmTreeView) {
        const rows = shown.map((f, i) => fileRow(f, kind, i));
        if (more) rows.push(more);
        return rows;
      }
      const groups = new Map();
      for (const f of shown) {
        const idx = f.path.lastIndexOf("/");
        const dir = idx >= 0 ? f.path.slice(0, idx) : ".";
        const name = idx >= 0 ? f.path.slice(idx + 1) : f.path;
        if (!groups.has(dir)) groups.set(dir, []);
        groups.get(dir).push({ ...f, name });
      }
      const out = [];
      for (const [dir, items] of groups.entries()) {
        out.push(
          div()
            .id(`scm-dir-${kind}-${dir}`)
            .px(6)
            .pt(3)
            .text_size(10.5)
            .text_color(t.dim)
            .truncate()
            .tooltip(dir === "." ? (base || ".") : this.formatPathTooltip(dir, base, dir))
            .child(dir),
        );
        items.forEach((it, idx) => out.push(fileRow(it, kind, `${dir}-${idx}`, it.name)));
      }
      if (more) out.push(more);
      return out;
    };
    const curSyncBadge = this.currentSyncBadge();

    return v_flex()
      .flex_1()
      .min_h(0)
      .child(
        h_flex()
          .h(28)
          .px(8)
          .gap(3)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .id("scm-br")
              .px(6)
              .py(2)
              .rounded(5)
              .gap(5)
              .items_center()
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => openOverlay({ mod: "git-branch", kind: "popup", at: "top", offset: 40, width: 540, height: 0.72 }))
              .child(svg("mods/workspace-chrome/branch.svg").size(12).text_color(t.accent))
              .child(div().max_w(100).truncate().text_size(12).font_semibold().child(this.branch || "git")),
          )
          .when(this.behind > 0 && this.ahead > 0, (el) =>
            el.child(
              div()
                .id("scm-sync-badge")
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.accent + "24")
                .text_size(11)
                .text_color(t.accent)
                .cursor_pointer()
                .tooltip(`Sync: Pull ${this.behind} & Push ${this.ahead}`)
                .on_click((_e, cx) => this.runGit(["sync"], "Git Sync", cx))
                .child(`↓${this.behind} ↑${this.ahead}`),
            ),
          )
          .when(this.behind > 0 && this.ahead === 0, (el) =>
            el.child(
              div()
                .id("scm-behind-badge")
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.blocked + "28")
                .text_size(11)
                .text_color(t.blocked)
                .cursor_pointer()
                .tooltip(`${this.behind} commit(s) behind upstream — click to Pull`)
                .on_click((_e, cx) => this.runGit(["pull"], "Git Pull", cx))
                .child(`↓${this.behind}`),
            ),
          )
          .when(this.ahead > 0 && this.behind === 0, (el) =>
            el.child(
              div()
                .id("scm-ahead-badge")
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.ansi2 + "28")
                .text_size(11)
                .text_color(t.ansi2)
                .cursor_pointer()
                .tooltip(`${this.ahead} commit(s) ahead — click to Push`)
                .on_click((_e, cx) => this.runGit(["push"], "Git Push", cx))
                .child(`↑${this.ahead}`),
            ),
          )
          .when(Boolean(curSyncBadge), (el) =>
            el.child(div().px(5).py(1).rounded(4).bg(t.accent + "22").text_size(10.5).text_color(t.accent).child(curSyncBadge)),
          )
          .child(div().flex_1())
          .child(miniBtn("scm-tree", cfg.scmTreeView ? "Tree" : "List", "Toggle List/Tree view", (_e, cx) => { updateIdeSettings({ scmTreeView: !cfg.scmTreeView }); cx.notify(); }))
          .when(this.behind > 0 && this.ahead > 0, (el) =>
            el.child(miniBtn("scm-sync", `↓${this.behind} ↑${this.ahead}`, `Sync: Pull ${this.behind} & Push ${this.ahead}`, (_e, cx) => this.runGit(["sync"], "Git Sync", cx))),
          )
          .when(!(this.behind > 0 && this.ahead > 0), (el) =>
            el
              .child(miniBtn("scm-pull", this.behind > 0 ? `↓${this.behind}` : "↓", "Pull (Ctrl+Alt+P)", (_e, cx) => this.runGit(["pull"], "Git Pull", cx)))
              .child(miniBtn("scm-push", this.ahead > 0 ? `↑${this.ahead}` : "↑", "Push (Ctrl+Alt+K)", (_e, cx) => this.runGit(["push"], "Git Push", cx))),
          )
          .child(miniBtn("scm-undo", "↶", "Undo last commit (Ctrl+Alt+Z)", (_e, cx) => this.runUndoLastCommit(cx)))
          .child(miniBtn("scm-ref", "↻", "Refresh", (_e, cx) => this.refresh(cx, { force: true }))),
      )
      .when(!this.root, (el) => el.child(div().p(12).text_color(t.dim).child("Not a git repository")))
      .when(Boolean(this.root), (el) =>
        el
          .when(Boolean(this.confirmGit), (el2) =>
            el2.child(
              h_flex().mx(4).mt(4).p(7).gap(6).items_center().rounded(6).bg(t.raised).border_1().border_color(t.blocked)
                .child(div().flex_1().truncate().text_size(11.5).child(this.confirmGit.prompt))
                .child(miniBtn("scm-git-yes", "Confirm", "Run git action", (_e, cx) => {
                  const g = this.confirmGit;
                  this.confirmGit = null;
                  this.runGit(g.args, g.title, cx);
                }))
                .child(miniBtn("scm-git-no", "Cancel", "Cancel", (_e, cx) => { this.confirmGit = null; cx.notify(); })),
            ),
          )
          .child(
            div().flex_1().min_h(0).relative().child(
              v_flex().id("scm-scroll").absolute().inset_0().overflow_y_scroll().p(4).gap(1)
                .when(this.conflicts.length > 0, (el2) =>
                  el2
                    .child(
                      h_flex().px(4).pb(1).gap(4).items_center()
                        .child(div().flex_1().text_size(11).font_semibold().text_color(t.blocked).child(`MERGE CONFLICTS (${this.conflicts.length})`))
                        .child(miniBtn("scm-merge-ed", "Merge Editor", "Open 3-Way Merge Editor (Ctrl+Alt+U)", () => openOverlay({ mod: "merge-editor", kind: "popup", at: "top", offset: 24, width: 0.76, height: 0.90 })))
                        .child(miniBtn("scm-merge-abort", "Abort", "Abort merge", (_e, cx) => {
                          this.confirmGit = { prompt: "Abort current merge (git merge --abort)?", args: ["merge", "--abort"], title: "Merge Aborted" };
                          cx.notify();
                        })),
                    )
                    .children((() => { const { shown, more } = capList(this.conflicts, "conflict"); const rows = shown.map((f, i) => fileRow(f, "conflict", i)); if (more) rows.push(more); return rows; })()),
                )
                .child(
                  h_flex().px(4).pt(2).pb(1).items_center()
                    .child(div().flex_1().text_size(11).font_semibold().text_color(t.dim).child(`STAGED (${this.staged.length})`))
                    .when(this.staged.length > 0, (el2) => el2.child(miniBtn("scm-unstage-all", "− All", "Unstage all", (_e, cx) => this.runGit(["reset", "HEAD"], null, cx)))),
                )
                .children(renderGroup(this.staged, "staged"))
                .child(
                  h_flex().px(4).pt(6).pb(1).gap(4).items_center()
                    .child(div().flex_1().text_size(11).font_semibold().text_color(t.dim).child(`CHANGES (${this.unstaged.length})`))
                    .when(this.unstaged.length > 0, (el2) =>
                      el2
                        .child(miniBtn("scm-discard-all", "↩ All", "Discard all tracked unstaged changes", (_e, cx) => {
                          this.confirmGit = { prompt: "Discard all unstaged tracked changes?", args: ["checkout", "--", "."], title: "Discarded Changes" };
                          cx.notify();
                        }))
                        .child(miniBtn("scm-stash-all", "Stash", "Stash all changes (git stash push -u)", (_e, cx) => this.runGit(["stash", "push", "-u"], "Stashed All", cx)))
                        .child(miniBtn("scm-stage-all", "+ All", "Stage all (git add -A)", (_e, cx) => this.runGit(["add", "-A"], null, cx))),
                    ),
                )
                .children(renderGroup(this.unstaged, "unstaged"))
                .child(
                  h_flex().id("scm-commits-hdr").pt(7).pb(1).px(4).items_center().cursor_pointer().on_click((_e, cx) => { this.showCommits = !this.showCommits; cx.notify(); })
                    .child(div().flex_1().text_size(11).font_semibold().text_color(t.dim).child(`${this.showCommits ? "▾" : "▸"} COMMITS (${this.commits.length})`)),
                )
                .when(this.showCommits, (el2) =>
                  el2.children(
                    this.commits.map((c, i) =>
                      h_flex()
                        .id(`scm-c-${i}`)
                        .h(21)
                        .px(5)
                        .gap(5)
                        .items_center()
                        .rounded(4)
                        .text_size(11.5)
                        .cursor_pointer()
                        .tooltip(`${c.hash} — ${c.subject} (${c.rel})`)
                        .hover((s) => s.bg(t.hover))
                        .on_mouse_down("right", () => this.openCommitMenu(c))
                        .on_click((_e, cx) => this.showRefDiff(c.hash, false, cx))
                        .child(div().text_color(t.accent).child(c.hash))
                        .child(div().flex_1().truncate().text_color(t.foreground).child(c.subject))
                        .child(div().text_size(10.5).text_color(t.dim).child(c.rel)),
                    ),
                  ),
                )
                .child(
                  h_flex().id("scm-stash-hdr").pt(6).pb(1).px(4).items_center().cursor_pointer().on_click((_e, cx) => { this.showStashes = !this.showStashes; cx.notify(); })
                    .child(div().flex_1().text_size(11).font_semibold().text_color(t.dim).child(`${this.showStashes ? "▾" : "▸"} STASHES (${this.stashes.length})`))
                    .child(miniBtn("scm-stash-push", "+ Stash", "git stash push", (_e, cx) => this.runGit(["stash", "push"], "Stashed", cx))),
                )
                .when(this.showStashes, (el2) =>
                  el2.children(
                    this.stashes.map((s, i) =>
                      h_flex()
                        .id(`scm-st-${i}`)
                        .h(21)
                        .px(5)
                        .gap(5)
                        .rounded(4)
                        .text_size(11.5)
                        .items_center()
                        .cursor_pointer()
                        .hover((s2) => s2.bg(t.hover))
                        .on_mouse_down("right", () => this.openStashMenu(s))
                        .on_click((_e, cx) => this.showRefDiff(s.ref, true, cx))
                        .child(div().flex_1().truncate().text_color(t.foreground).child(`${s.ref}: ${s.msg}`))
                        .child(miniBtn(`scm-st-pop-${i}`, "Pop", "git stash pop", (_e, cx) => this.runGit(["stash", "pop", s.ref], "Stash Popped", cx))),
                    ),
                  ),
                ),
            ).child(Scrollbar.vertical("scm-scroll").absolute().inset_0()),
          )
          .when(Boolean(this.aiNotice), (el) =>
            el.child(
              h_flex()
                .mx(8)
                .mb(4)
                .px(8)
                .py(6)
                .gap(6)
                .items_start()
                .rounded(6)
                .bg(t.raised)
                .border_1()
                .border_color(t.ansi2)
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(2)
                    .child(div().text_size(11).font_semibold().text_color(t.ansi2).child(this.busy ? "AI Commit…" : "AI Commit ✓"))
                    .child((() => {
                      const lines = String(this.aiNotice ?? "").split("\n").length;
                      const h = Math.min(150, Math.max(30, lines * 16 + 6));
                      return div()
                        .relative()
                        .h(h)
                        .child(
                          div()
                            .absolute()
                            .inset_0()
                            .overflow_y_scroll()
                            .child(div().text_size(11.5).text_color(t.foreground).child(this.aiNotice)),
                        );
                    })()),
                )
                .child(
                  div()
                    .id("scm-ai-close")
                    .px(4)
                    .py(1)
                    .rounded(4)
                    .text_size(11.5)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .on_click((_e, cx) => { this.aiNotice = null; cx.notify(); })
                    .child("×"),
                ),
            ),
          )
          .when(Boolean(this.note), (el) => el.child(div().px(10).py(4).text_size(11).text_color(t.ansi1).child(this.note)))
          .child(
            h_flex().flex_none().p(8).gap(6).border_t(1).border_color(t.border)
              .child(div().flex_1().h(30).px(8).rounded(7).border_1().border_color(t.border).child(Input.new(this.commitInput).h_full().text_size(12)))
              .child(miniBtn("scm-ai", "✧", "AI Commit (Generate & Commit)", (_e, cx) => this.draftAi(cx)))
              .child(
                div().id("scm-commit-btn").h(30).px(10).flex().items_center().rounded(7).bg(this.message.trim() ? t.accent : t.raised).text_color(this.message.trim() ? "#ffffff" : t.dim).text_size(12).cursor_pointer()
                  .on_click((_e, cx) => this.commit(cx))
                  .child(this.busy ? "…" : "Commit"),
              ),
          ),
      );
  }

  renderSettings(t, cx) {
    const cfg = getIdeSettings();
    const section = (title) => div().pt(5).pb(1).px(4).text_size(10).font_semibold().text_color(t.accent).child(title);
    const row = (id, label, valueText, onClick) =>
      h_flex()
        .id(id)
        .px(6)
        .py(3)
        .rounded(5)
        .items_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(div().flex_1().truncate().text_size(11.5).text_color(t.foreground).child(label))
        .child(div().px(6).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.accent).child(valueText));

    const field = (label, state) =>
      h_flex().px(4).gap(6).items_center()
        .child(div().w(72).flex_none().truncate().text_size(10.5).text_color(t.muted).child(label))
        .child(div().flex_1().h(24).px(6).rounded(5).border_1().border_color(t.border).bg(t.surface).child(Input.new(state).h_full().text_size(11).text_color(t.foreground)));

    const cycle = (val, arr) => arr[(arr.indexOf(val) + 1) % arr.length];

    return div().flex_1().min_h(0).relative()
      .child(
        v_flex()
          .id("ide-settings-scroll")
          .absolute()
          .inset_0()
          .overflow_y_scroll()
          .p(6)
          .gap(1)
          .child(section("WORKSPACE & AGENT MEMORY"))
          .child(row("set-auto-res", "Auto-reconnect agent session", cfg.autoResumeAgent ? "On" : "Off", (_e, cx) => { updateIdeSettings({ autoResumeAgent: !cfg.autoResumeAgent }); cx.notify(); }))
          .child(row("set-auto-files", "Auto-restore open files", cfg.autoRestoreFiles ? "On" : "Off", (_e, cx) => { updateIdeSettings({ autoRestoreFiles: !cfg.autoRestoreFiles }); cx.notify(); }))

          .child(section("EDITOR & LAYOUT"))
          .child(row("set-ed-eng", "Editor Engine", {
            fresh: "Fresh (LSP)",
            nvim: "Neovim (LSP)",
            builtin: "Built-in (GPUI)",
            zed: "Zed (External)",
            vscode: "VS Code (External)",
          }[cfg.editorEngine] ?? cfg.editorEngine, (_e, cx) => {
            updateIdeSettings({ editorEngine: cycle(cfg.editorEngine, ["fresh", "nvim", "builtin", "zed", "vscode"]) });
            cx.notify();
          }))
          .child(row("set-ed-float", "Floating Editor", cfg.floatingEditor ? "On" : "Off", (_e, cx) => {
            const next = updateIdeSettings({ floatingEditor: !cfg.floatingEditor });
            this.seenTabPanes.clear();
            if (next.floatingEditor) this.removeDockedEditors();
            else hideFloatingEditor();
            cx.notify();
          }))
          .when(!cfg.floatingEditor, (el) => el.child(row("set-ed-pos", "Editor Placement", cfg.editorPlacement, (_e, cx) => { updateIdeSettings({ editorPlacement: cycle(cfg.editorPlacement, ["center-left", "center-top", "right"]) }); cx.notify(); })))
          .child(row("set-cool-fresh", "Cool Inactive Fresh/LSP", cfg.coolInactiveFresh ? "On" : "Off", (_e, cx) => {
            const nextCool = !cfg.coolInactiveFresh;
            updateIdeSettings({ coolInactiveFresh: nextCool });
            this.lastCoolKey = null;
            if (!nextCool && (this.on !== null || win()?.platform !== "windows")) {
              cx.spawn(async () => syncFreshCooling("", false, this.on));
            }
            cx.notify();
          }))
          .child(row("set-sb-w", "Sidebar Width", `${cfg.sidebarWidth}px`, (_e, cx) => {
            const w = cycle(cfg.sidebarWidth, [260, 300, 360, 420]);
            updateIdeSettings({ sidebarWidth: w });
            run("layout.resize", { id: "sidebar", px: w });
            cx.notify();
          }))
          .child(row("set-sp-w", "Spaces Rail Width", `${cfg.spacesWidth}px`, (_e, cx) => {
            const w = cycle(cfg.spacesWidth, [180, 210, 250]);
            updateIdeSettings({ spacesWidth: w });
            run("layout.resize", { id: "spaces-rail", px: w });
            cx.notify();
          }))
          .child(row("set-bot-h", "Bottom Terminal Height", `${cfg.bottomTermHeight}px`, (_e, cx) => {
            const h = cycle(cfg.bottomTermHeight, [120, 160, 200, 240, 300, 360]);
            updateIdeSettings({ bottomTermHeight: h });
            const addr = (shared("ide.bottomTerm.bySpace") ?? {})[spaces().find((s) => s.active)?.id ?? ""];
            const pane = addr && panes().find((p) => p.terminal === addr);
            if (pane) run("layout.resize", { id: pane.pane, px: h });
            cx.notify();
          }))

          .child(section("EXPLORER"))
          .child(row("set-autoreveal", "Auto Reveal Active File", cfg.autoReveal !== false ? "On" : "Off", (_e, cx) => {
            const next = cfg.autoReveal === false;
            updateIdeSettings({ autoReveal: next });
            if (next && this.activeFile) this.revealFileInExplorer(this.activeFile, cx, { scroll: true, force: true });
            else cx.notify();
          }))
          .child(row("set-icons", "File Icon Theme", { material: "Material", badges: "Badges", emoji: "Emoji", minimal: "Minimal" }[cfg.iconTheme] ?? cfg.iconTheme, (_e, cx) => { updateIdeSettings({ iconTheme: cycle(cfg.iconTheme, ["material", "badges", "emoji", "minimal"]) }); cx.notify(); }))
          .child(row("set-hidden", "Show Hidden Files (.)", cfg.showHidden ? "On" : "Off", (_e, cx) => { updateIdeSettings({ showHidden: !cfg.showHidden }); this.refresh(cx); }))
          .child(row("set-gitdec", "Git Decorations", cfg.gitDecorations ? "On" : "Off", (_e, cx) => { updateIdeSettings({ gitDecorations: !cfg.gitDecorations }); cx.notify(); }))
          .child(row("set-delconf", "Confirm Delete", cfg.confirmDelete ? "On" : "Off", (_e, cx) => { updateIdeSettings({ confirmDelete: !cfg.confirmDelete }); cx.notify(); }))

          .child(section("SOURCE CONTROL"))
          .child(row("set-scm-view", "SCM View Mode", cfg.scmTreeView ? "Tree" : "List", (_e, cx) => { updateIdeSettings({ scmTreeView: !cfg.scmTreeView }); cx.notify(); }))
          .child(row("set-ref", "Auto Refresh", `${cfg.refreshSec}s`, (_e, cx) => { updateIdeSettings({ refreshSec: cycle(cfg.refreshSec, [5, 10, 30]) }); cx.notify(); }))
          .child(row("set-fetch", "Remote Fetch (Sync)", cfg.fetchSec > 0 ? `${cfg.fetchSec}s` : "Off", (_e, cx) => { updateIdeSettings({ fetchSec: cycle(cfg.fetchSec, [60, 120, 300, 0]) }); cx.notify(); }))

          .child(section("AI COMMIT"))
          .child(field("Base URL", this.aiUrlInput))
          .child(field("API Key", this.aiKeyInput))
          .child(field("Model", this.aiModelInput))
          .child(row("set-think", "Thinking", this.thinking, (_e, cx) => { this.thinking = cycle(this.thinking, ["off", "low", "medium", "high"]); cx.notify(); }))
          .child(
            h_flex().px(4).pt(2).justify_end()
              .child(
                div().id("ide-ai-save").px(8).py(3).rounded(5).bg(t.accent).text_color("#ffffff").text_size(11).font_semibold().cursor_pointer()
                  .on_click((_e, cx) => this.saveAiSettings(cx))
                  .child("Save AI Settings"),
              ),
          )

          .child(section("CONFIG FILES"))
          .child(row("set-cfg-keys", "Edit keys.json", "Open", (_e, cx) => openInCenterEditor({ file: "keys.json", root: appHome(), on: null, line: 1, direct: true }, cx)))
          .child(row("set-cfg-lay", "Edit terminals-git.json", "Open", (_e, cx) => openInCenterEditor({ file: "layouts/terminals-git.json", root: appHome(), on: null, line: 1, direct: true }, cx)))
          .child(row("set-cfg-app", "App Settings", "Open", () => run("app.settings"))),
      )
      .child(Scrollbar.vertical("ide-settings-scroll").absolute().inset_0());
  }

  loadJenkinsJobs(cx) {
    if (this.jenkinsLoading) return;
    if (this.jenkinsJobs && Date.now() - this.jenkinsJobsAt <= 120000) return;
    this.jenkinsLoading = true;
    const on = this.on ?? null;
    cx.spawn(async (cx2) => {
      try {
        const { cfg, jobs } = await fetchJenkinsJobs(on);
        this.jenkinsCfg = cfg;
        this.jenkinsJobs = jobs;
        this.jenkinsJobsAt = Date.now();
      } catch { this.jenkinsJobs = null; }
      this.jenkinsLoading = false;
      cx2.notify();
    });
  }

  toggleJenkinsPanel(cx) {
    this.jenkinsOpen = !this.jenkinsOpen;
    if (this.jenkinsOpen) this.loadJenkinsJobs(cx);
    cx.notify();
  }

  renderJenkinsPanel(t, cx) {
    const mapped = this.jenkinsCfg && this.cwd ? jenkinsJobForCwd(this.jenkinsCfg, this.cwd)?.job : null;
    const dotColor = (color) => {
      const c = String(color || "");
      if (c.startsWith("red")) return "#f26d6d";
      if (c.startsWith("yellow")) return "#e8c33c";
      if (c.startsWith("blue")) return "#4da3ff";
      return "#7c828c";
    };
    const smallBtn = (id, label, fn) => div()
      .id(id).px(6).py(2).rounded(4).text_size(11).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx2) => fn(cx2))
      .child(label);
    return v_flex()
      .flex_none()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        h_flex().px(10).py(6).items_center().gap(6)
          .child(div().text_size(11.5).font_semibold().child("Jenkins 构建"))
          .child(div().flex_1())
          .child(smallBtn("ide-jenkins-refresh", "↻ 刷新", (cx2) => { this.jenkinsJobsAt = 0; this.loadJenkinsJobs(cx2); cx2.notify(); }))
          .child(smallBtn("ide-jenkins-close", "✕", (cx2) => { this.jenkinsOpen = false; cx2.notify(); })),
      )
      .child(
        this.jenkinsLoading && !this.jenkinsJobs
          ? div().px(10).py(10).text_color(t.muted).child("正在拉取项目列表…")
          : !this.jenkinsJobs
            ? div().px(10).py(10).text_color(t.muted).child("拉取失败：检查 jenkins.json 的 url / user / token。")
            : div().relative().h(240).child(
                div().absolute().inset_0().overflow_y_scroll().child(
                  v_flex().children(this.jenkinsJobs.map((j, idx) => {
                    const isMapped = mapped && j.fullName === mapped;
                    return h_flex()
                      .id(`ide-jenkins-job-${idx}`)
                      .px(10).py(4).gap(7).items_center().cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx2) => {
                        this.jenkinsOpen = false;
                        cx2.spawn(async (cx3) => { await triggerJenkinsJob(cx3, j.fullName); cx3.notify(); });
                        cx2.notify();
                      })
                      .child(div().w(8).h(8).flex_none().rounded(4).bg(dotColor(j.color)))
                      .child(div().flex_1().min_w(0).truncate().text_size(12)
                        .when(isMapped, (el) => el.text_color(t.accent).font_semibold())
                        .child(j.fullName))
                      .when(isMapped, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.accent).child("当前项目")));
                  })),
                ),
              ),
      );
  }

  currentSyncBadge() {
    const curJobKey = this.root ? `${this.on ?? "local"}:${this.root}` : null;
    return (curJobKey && this.bgJobsByRepo?.get(curJobKey)) || this.syncLabel;
  }

  render(cx) {
    if (!checking()) this.syncWorkPane();
    // panes() invalidates this view when a tab/space is restored or a late
    // split materializes. Handle it immediately, not just on the slow tick.
    if (this.editorSettingsReady && getIdeSettings().floatingEditor) this.removeDockedEditors();
    if (locationKey() !== this.context) this.refresh(cx);
    const t = theme();
    const tabBtn = (id, label) => {
      const active = this.view === id;
      return div()
        .id(`ide-tab-${id}`)
        .px(9)
        .py(4)
        .rounded(6)
        .text_size(11.5)
        .cursor_pointer()
        .when(active, (el) => el.bg(t.selected).text_color(t.foreground).font_semibold())
        .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => {
          if (id === "settings" && this.view === "settings") {
            this.view = this.prevView || "scm";
          } else {
            if (this.view !== "settings") this.prevView = this.view;
            this.view = id;
          }
          if (this.view === "explorer") {
            if (getIdeSettings().autoReveal !== false && this.activeFile) {
              this.revealFileInExplorer(this.activeFile, cx, { scroll: true, force: true });
            }
            this.probeFreshActiveFile(cx, getIdeSettings().autoReveal !== false);
          }
          this.refresh(cx);
          cx.notify();
        })
        .child(label);
    };
    const curSyncBadge = this.currentSyncBadge();

    return v_flex()
      .id("ide-sidebar")
      .on_size_change((sz) => {
        const prev = shared("ide.sidebarSize");
        if (!prev || prev.width !== sz.width || prev.height !== sz.height) {
          setShared("ide.sidebarSize", { width: sz.width, height: sz.height });
        }
      })
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(12.5)
      .child(
        h_flex()
          .h(38)
          .flex_none()
          .px(8)
          .gap(4)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(tabBtn("explorer", "Files"))
          .child(tabBtn("scm", `Git${this.staged.length + this.unstaged.length ? ` (${this.staged.length + this.unstaged.length})` : ""}`))
          .when(Boolean(curSyncBadge), (el) =>
            el.child(div().px(5).py(1).rounded(4).bg(t.accent + "22").text_size(10.5).text_color(t.accent).child(curSyncBadge)),
          )
          .child(div().flex_1())
          .child(tabBtn("settings", "⚙")),
      )
      .when(this.jenkinsOpen, (el) => el.child(this.renderJenkinsPanel(t, cx)))
      .when(this.view === "explorer", (el) => el.child(this.renderExplorer(t, cx)))
      .when(this.view === "scm", (el) => el.child(this.renderScm(t, cx)))
      .when(this.view === "settings", (el) => el.child(this.renderSettings(t, cx)));
  }
}
