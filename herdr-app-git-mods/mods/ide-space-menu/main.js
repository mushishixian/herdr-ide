// Custom Space context menu (never overwritten by herdr-app updates).
// Opened from spaces-ide on right-click: Close runs space.close with confirmed: true.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, terminals, spaces, panes, exec, setShared, notify } from "herdr";

function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  if (p.tab === "blank") {
    return [[p.machine ? `New space on ${p.machine}` : "New space here", "space.new", { machine: p.machine ?? "" }]];
  }
  const space = spaces().find((s) => s.id === tg.id);
  const folder = p.session?.cwd || (space && place(space));
  const machine = p.session?.machine ?? space?.machine ?? null;
  return [
    ...(p.session ? [["New session", "session.new", p.session]] : []),
    // Near the top, before the git items that load later, so it shows up at once in a fixed spot.
    ...(folder ? [["Open in File Explorer", "reveal", { folder, machine }]] : []),
    ["Rename", "space.rename", { id: tg.id }],
    ...(git ? [["New worktree", "worktree", { space: tg.id, action: "new" }], ["Open worktree", "worktree", { space: tg.id, action: "open" }]] : []),
    ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
    // A session row closes only that session; the whole space closes from its header.
    p.session ? ["Close session", "session.close", p.session] : ["Close", "space.close", { id: tg.id, confirmed: true }],
  ];
}

// Close one session: its pane when the tab has others, else its tab when the space has others.
// Only a space's very last pane closes the space, and then herdr asks first (no confirmed).
function closeSession(s) {
  if (!s?.pane) return;
  const space = spaces().find((x) => x.id === s.space);
  const tabPanes = panes().filter((p) => p.tab === s.tab);
  const otherTabs = (space?.tabs ?? []).filter((t) => t.id !== s.tab);
  if (tabPanes.length > 1) run("pane.close", { pane: s.pane });
  else if (otherTabs.length) run("tab.close", { id: s.tab, confirmed: true });
  else if (space) run("space.close", { id: space.id });
}

// A new session is a tab in the same space and folder, placed right after the clicked session's tab.
// Commands apply when run() returns, so the new tab is normally visible at once; if not, spaces-ide
// finishes the move from ide.pendingSession.
function newSession(args) {
  const spaceOf = () => spaces().find((s) => s.id === args?.space);
  const space = spaceOf();
  if (!space) return;
  const before = (space.tabs ?? []).map((t) => t.id);
  const folder = args.cwd || place(space);
  run("tab.new", { space: space.id, ...(folder ? { folder } : {}), focus: false });
  const now = spaceOf();
  const fresh = (now?.tabs ?? []).find((t) => !before.includes(t.id));
  if (!fresh) {
    setShared("ide.pendingSession", { space: space.id, after: args.tab ?? null, before, at: Date.now() });
    return;
  }
  const target = (now.tabs ?? []).find((t) => t.id === args.tab);
  if (target && fresh.index !== target.index + 1) run("tab.move", { id: fresh.id, index: target.index + 1 });
  run("tab.select", { id: fresh.id });
}

function menuIcon(command) {
  const name = command.endsWith(".close") ? "x" : command.endsWith(".rename") ? "square-pen" : command === "worktree" ? "git-branch" : command === "space.new" || command === "session.new" ? "plus" : command === "reveal" ? "folder" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

// Open a folder in Windows File Explorer. On this PC a folder is a Windows path; for a WSL machine
// wslpath turns the Linux path into a Windows one; a remote SSH machine cannot be shown in Explorer.
async function revealFolder(folder, machine) {
  try {
    if (!machine) {
      // explorer.exe often returns exit code 1 even on success, so the code is ignored.
      await exec("explorer.exe", [folder], {});
      return;
    }
    const r = await exec("wslpath", ["-w", folder], { on: machine, timeout: 8000 }).catch(() => null);
    const winPath = r?.code === 0 ? String(r.stdout ?? "").trim() : "";
    if (winPath) {
      await exec("explorer.exe", [winPath], {});
      return;
    }
    notify({ title: "Can't open in File Explorer", body: `${folder} is on the remote machine "${machine}"`, level: "warning", timeout: 4000 });
  } catch (e) {
    notify({ title: "Can't open in File Explorer", body: String(e?.message ?? e), level: "error" });
  }
}

function shortcut(name, args) {
  if (name === "session.new" || name === "reveal") return "";
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

export default class IdeSpaceMenu extends View {
  init(_props, cx) {
    this.at = 0;
    // spaces-ide passes the git state it already knows, so every item shows at once;
    // the check below only corrects it (or fills it in when the hint is missing).
    this.git = props()?.git ?? null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    const space = spaces().find((s) => s.id === p?.target?.id);
    const folder = p?.session?.cwd || (space && place(space));
    if (folder) {
      cx.spawn(async (cx2) => {
        const git = await checkout(folder, space?.machine ?? p?.session?.machine ?? null).catch(() => this.git);
        if (git !== this.git) {
          this.git = git;
          cx2.notify();
        }
      });
    }
  }

  choose(i) {
    const p = props();
    const it = items(p, this.git)[i];
    if (!it) return;
    if (it[1] === "session.new") {
      newSession(it[2]);
      closeOverlay(p?.overlay);
      return;
    }
    if (it[1] === "session.close") {
      closeSession(it[2]);
      closeOverlay(p?.overlay);
      return;
    }
    if (it[1] === "reveal") {
      // Close only after Explorer has been started: closing the popup unloads this mod,
      // which drops its still-pending exec calls.
      revealFolder(it[2].folder, it[2].machine).catch(() => {}).finally(() => closeOverlay(p?.overlay));
      return;
    }
    closeOverlay(p?.overlay);
    if (it[1] === "worktree") {
      openOverlay({
        mod: "worktree",
        kind: "dialog",
        ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }),
        props: it[2],
      });
    } else {
      run(it[1], it[2]);
    }
  }

  render() {
    const t = theme();
    const list = items(props(), this.git);
    return v_flex()
      .id("ide-space-menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && it[1].endsWith(".close"), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(
              h_flex()
                .id(`ism-${i}`)
                .h(31)
                .px(8)
                .gap(9)
                .rounded(7)
                .items_center()
                .justify_between()
                .text_color(t.foreground)
                .when(i === this.at, (el) => el.bg(t.selected))
                .hover((s) => s.bg(t.hover))
                .on_click(() => this.choose(i))
                .child(svg(menuIcon(it[1])).size(14).flex_none().text_color(t.muted))
                .child(div().flex_1().min_w(0).truncate().child(it[0]))
                .child(div().flex_none().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2]))),
            ),
        ),
      );
  }
}
