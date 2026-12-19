// "Open file on screen": lists the file paths visible in a terminal (scanned
// by scanTerminalPaths in common.js, bottom-most first), keeps only the ones
// that exist on the terminal's machine, and opens the chosen one the same way
// Ctrl+click on a link does (openTerminalPath). Opened as a draggable window.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, terminals, focused, exec, props, theme, closeOverlay, notify, window as win, checking } from "herdr";

// Existence check on a POSIX shell (remote, WSL, or non-Windows local).
// Args: $1 = cwd, then the candidate paths. Prints "F <path>" or "D <path>" per existing path.
const SF_CHECK_SH = `
cwd="$1"; shift
for p in "$@"; do
  case "$p" in
    "~/"*) c="$HOME/\${p#~/}" ;;
    /*) c="$p" ;;
    [A-Za-z]:*) c="$p" ;;
    *) if [ -n "$cwd" ]; then c="$cwd/$p"; else c="$p"; fi ;;
  esac
  if [ -f "$c" ]; then printf 'F %s\\n' "$p"
  elif [ -d "$c" ]; then printf 'D %s\\n' "$p"
  fi
done
`;

// Existence check for local Windows (node). Same argv layout as SF_CHECK_SH.
const SF_CHECK_NODE = `
const fs = require("fs");
const path = require("path");
const [cwd, ...paths] = process.argv.slice(1);
for (const p of paths) {
  const c = p.startsWith("~/") ? path.join(process.env.USERPROFILE || process.env.HOME || "", p.slice(2)) : (path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || !cwd ? p : path.join(cwd, p));
  try {
    const st = fs.statSync(c);
    if (st.isFile()) console.log("F " + p);
    else if (st.isDirectory()) console.log("D " + p);
  } catch {}
}
`;

// Machine part of a terminal address ("<machine>/..."); null = local.
function sfTermMachine(addr) {
  const s = String(addr ?? "");
  const i = s.indexOf("/");
  return i > 0 ? s.slice(0, i) : null;
}

// Keep scanner entries whose path the existence check echoed back as F/D.
function sfParseCheck(stdout, entries) {
  const found = new Map();
  for (const raw of String(stdout || "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.length < 3) continue;
    const kind = line[0];
    if (kind !== "F" && kind !== "D") continue;
    found.set(line.slice(2), kind);
  }
  return entries
    .filter((e) => found.has(e.path))
    .map((e) => ({ text: String(e.text ?? e.path), path: e.path, line: e.line ?? null, isDir: found.get(e.path) === "D" }));
}

const SF_ROW_H = 30;
const SF_VISIBLE_ROWS = 10;

export default class ScreenFiles extends View {
  init(_p, cx) {
    this.handle = cx.focus_handle();
    this.closed = false;
    this.at = 0;
    this.top = 0;
    this.filter = "";
    this.items = [];
    this.status = "";
    this.input = InputState.new({ placeholder: "Filter files…" });
    this.input.on("change", (_e, cx2) => {
      this.filter = this.input.value();
      this.at = 0;
      this.top = 0;
      cx2.notify();
    });
    if (checking()) return;
    this.handle.focus();
    this.input.focus();
    cx.timer.after(40, () => { if (!this.closed) this.handle.focus(); });
    cx.timer.after(40, () => { if (!this.closed) this.input.focus(); });
    cx.timer.after(400, () => { if (!this.closed) this.input.focus(); });

    const addr = props()?.terminal || focused()?.terminal || null;
    this.addr = addr;
    this.source = this.sourceOf(addr);

    const entries = addr ? scanTerminalPaths(addr) : [];
    if (entries.length === 0) {
      this.status = "No file paths on screen";
      return;
    }

    const paths = entries.map((e) => e.path);
    const { machine, cwd } = this.source;
    this.status = "Scanning…";
    cx.spawn(async (cx2) => {
      let r = null;
      if (machine !== null || win()?.platform !== "windows") {
        r = await exec("sh", ["-c", SF_CHECK_SH, "chk", cwd, ...paths], {
          on: machine,
          timeout: 6000,
        }).catch(() => null);
      } else {
        r = await exec("node", ["-e", SF_CHECK_NODE, cwd, ...paths], {
          on: null,
          timeout: 6000,
        }).catch(() => null);
      }
      if (this.closed) return;
      this.items = sfParseCheck(r?.stdout, entries);
      this.status = this.items.length ? "" : "No file paths on screen";
      cx2.notify();
    });
  }

  // Source info for openTerminalPath: machine, cwd, space, tab, pane of the target terminal.
  sourceOf(addr) {
    const term = terminals().find((t) => t.address === addr);
    const cwd = term?.cwd || "";
    const pane = panes().find((p) => p.terminal === addr) ?? null;
    const tabId = pane?.tab ?? null;
    const space =
      spaces().find((s) => (s.tabs ?? []).some((t) => t.id === tabId)) ??
      spaces().find((s) => s.active) ??
      null;
    return {
      machine: sfTermMachine(addr),
      cwd,
      space: space?.id ?? null,
      tab: tabId,
      pane: pane?.pane ?? null,
    };
  }

  visible() {
    const items = this.items || [];
    const f = String(this.filter || "").trim().toLowerCase();
    if (!f) return items;
    return items.filter(
      (e) => e.text.toLowerCase().includes(f) || e.path.toLowerCase().includes(f),
    );
  }

  async close(_cx) {
    if (this.closed) return;
    this.closed = true;
    closeOverlay(props()?.overlay);
  }

  open(i, cx) {
    if (this.closed) return;
    const entry = this.visible()[i];
    if (!entry) return;
    const ov = props()?.overlay; // capture before closing
    this.closed = true;
    cx.spawn(async (cx2) => {
      // Must finish before the overlay closes: closing unloads the mod.
      const r = await openTerminalPath({
        candidate: entry.path,
        line: entry.line ?? null,
        source: this.source,
      });
      if (r !== "handled") {
        notify({ title: "Can't open", body: entry.path, level: "warning", timeout: 3000 });
      }
      closeOverlay(ov);
    });
  }

  render(cx) {
    const t = theme();
    const iconTheme = getIdeSettings().iconTheme;
    const list = this.visible();
    const n = list.length;
    this.at = Math.max(0, Math.min(this.at, Math.max(0, n - 1)));

    // Keep the selected row inside the window of visible rows.
    const maxTop = Math.max(0, n - SF_VISIBLE_ROWS);
    this.top = Math.max(0, Math.min(this.top, maxTop));
    if (this.at < this.top) this.top = this.at;
    if (this.at >= this.top + SF_VISIBLE_ROWS) this.top = this.at - SF_VISIBLE_ROWS + 1;
    const first = this.top;
    const shown = list.slice(first, first + SF_VISIBLE_ROWS);

    const rowEl = (e, k) => {
      const i = first + k;
      const rawPath = String(e.path || "");
      const slash = Math.max(rawPath.lastIndexOf("/"), rawPath.lastIndexOf("\\"));
      const name = slash >= 0 ? rawPath.slice(slash + 1) : rawPath;
      const dir = slash > 0 ? rawPath.slice(0, slash) : "";
      const isSel = i === this.at;
      return h_flex()
        .id(`sf-${i}`)
        .px(8)
        .h(SF_ROW_H)
        .items_center()
        .gap(8)
        .rounded(6)
        .cursor_pointer()
        .when(isSel, (el) => el.bg(t.selected))
        .when(!isSel, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx2) => this.open(i, cx2))
        .child(renderFileIcon(div, svg, name, e.isDir, false, iconTheme, t, image))
        .child(
          div()
            .flex_none()
            .max_w(260)
            .truncate()
            .text_size(12.5)
            .text_color(t.foreground)
            .when(isSel, (d) => d.font_semibold())
            .child(name),
        )
        .when(Boolean(dir), (el) =>
          el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir)),
        )
        .when(!dir, (el) => el.child(div().flex_1()))
        .when((e.line ?? 1) > 1, (el) =>
          el.child(div().flex_none().text_size(11).text_color(t.accent).child(`:${e.line}`)),
        );
    };

    const machineLabel = this.source?.machine || "local";

    return popupWindow(
      v_flex()
        .id("screen-files")
        .track_focus(this.handle)
        .w_full()
        .h_full()
        .p(14)
        .gap(10)
        .bg(t.popover)
        .text_color(t.foreground)
        .text_size(12.5)
        .on_key_down((e, cx2) => {
          const k = e.key;
          if (k === "escape") return this.close(cx2);
          if (k === "down") this.at = n ? (this.at + 1) % n : 0;
          else if (k === "up") this.at = n ? (this.at + n - 1) % n : 0;
          else if (k === "enter") return this.open(this.at, cx2);
          else return;
          cx2.stop_propagation();
          cx2.notify();
        })
        .child(
          h_flex()
            .h(40)
            .items_center()
            .gap(8)
            .child(svg("mods/files/file.svg").size(14).text_color(t.accent))
            .child(div().font_semibold().text_size(13.5).text_color(t.foreground).child("Open file on screen"))
            .child(
              div().max_w(160).truncate().px(6).py(2).rounded(4).bg(t.hover).text_size(11).text_color(t.muted).child(machineLabel),
            )
            .child(div().flex_1())
            .child(
              div()
                .flex_none()
                .text_size(11)
                .text_color(t.dim)
                .child(`${n} file${n === 1 ? "" : "s"}`),
            )
            .child(
              div()
                .id("sf-esc")
                .px(7).py(2).rounded(5).bg(t.raised).text_size(11).text_color(t.muted)
                .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx2) => this.close(cx2))
                .child("Esc"),
            ),
        )
        .child(
          h_flex()
            .w_full()
            .h(32)
            .px(8)
            .gap(6)
            .rounded(6)
            .border_1()
            .border_color(t.border)
            .bg(t.background)
            .items_center()
            .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
        )
        .child(
          div()
            .relative()
            .w_full()
            .flex_1()
            .min_h(0)
            .child(
              v_flex()
                .id("sf-list")
                .absolute()
                .inset_0()
                .overflow_y_scroll()
                .on_scroll_wheel((e, cx2) => {
                  const step = e.delta.y > 0 ? -1 : 1;
                  this.top = Math.max(0, Math.min(this.top + step, maxTop));
                  cx2.notify();
                })
                .children(
                  n
                    ? shown.map(rowEl)
                    : [div().px(10).py(10).text_size(12).text_color(t.dim).child(this.status || "No matching files")],
                ),
            ),
        )
        .child(
          h_flex()
            .items_center()
            .gap(8)
            .text_size(11)
            .text_color(t.dim)
            .child(
              div()
                .flex_1()
                .truncate()
                .child(this.status || "↑↓ select · Enter open · type to filter · Esc close"),
            ),
        ),
      () => this.close(cx),
    );
  }
}
