// Space/session switcher popup (ctrl-alt-e): grouped exactly like the
// spaces rail — spaces sharing machine + representative folder merge into
// one group, pane rows belong to the group of their own cwd, agent panes
// only (bottom terminals, plain shells, Fresh filtered out). Filterable by typing;
// space rows carry the group's
// live status and git branch. Enter/click on a space row switches to it;
// on a terminal row it switches space (when needed) and focuses that pane.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, props, theme, closeOverlay, checking, shared, run } from "herdr";

const norm = (p) => String(p || "").replace(/[\\/]+$/, "");
const base = (p) => norm(p).split(/[\\/]/).pop() ?? "";
const gitKey = (on, cwd) => JSON.stringify([on ?? null, norm(cwd || "")]);

function placeOf(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || "";
}

const STATUS_CHIP = {
  working: { label: "working", color: (t) => t.accent },
  blocked: { label: "blocked", color: (t) => t.blocked },
  done: { label: "done", color: (t) => t.muted },
};
const STATUS_ORDER = ["blocked", "done", "working", "idle"];
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const urgent = (list) => STATUS_ORDER.find((want) => list.includes(want)) || null;

export default class SpaceSession extends View {
  init(_p, cx) {
    this.closed = false;
    this.handle = cx.focus_handle();
    this.scrollHandle = ScrollHandle.new();
    this.query = "";
    this.input = InputState.new({ placeholder: "Search spaces / sessions…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.at = 0;
      this.scrollHandle.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.open(this.at, cx));
    const rows = this.rows();
    const foc = rows.findIndex((r) => r.type === "pane" && r.focused);
    this.at = foc >= 0 ? foc : 0;
    if (checking()) return;
    this.input.focus();
    this.handle.focus();
    this.didReveal = false;
    cx.timer.after(40, () => { if (!this.closed) this.input.focus(); });
    cx.timer.after(400, () => { if (!this.closed) this.input.focus(); });
  }

  rows() {
    const sp = spaces() ?? [];
    const ps = panes() ?? [];
    const terms = terminals() ?? [];
    const termByAddr = new Map(terms.map((tm) => [tm.address, tm]));
    const editorByTab = shared("ide.editor.paneByTab") ?? {};

    const groups = [];
    const byKey = new Map();
    const ensureGroup = (key, machine, folder, space) => {
      let grp = byKey.get(key);
      if (!grp) {
        grp = {
          key,
          machine: machine ?? null,
          folder: norm(folder || ""),
          name: base(folder) || space?.name || "~",
          spaces: [],
          primary: space,
          active: false,
          paneRows: [],
        };
        byKey.set(key, grp);
        groups.push(grp);
      }
      if (space && !grp.spaces.includes(space)) grp.spaces.push(space);
      return grp;
    };

    // Pass 1: one header per space group, even when it ends up empty.
    for (const w of sp) {
      const folderRaw = norm(placeOf(w, ps));
      const grp = ensureGroup(gitKey(w.machine ?? null, folderRaw || w.id), w.machine ?? null, folderRaw, w);
      if (w.active) {
        grp.active = true;
        grp.primary = w;
      }
    }

    // Pass 2: rows by terminal (deduped), grouped by their own cwd key.
    // Agent panes only — an agent running inside a terminal pane counts;
    // bottom-dock terminals (ide.bottom-space, set when the bottom
    // terminal is created), remembered bottom addresses, plain shells
    // and Fresh editor panes are not sessions and stay out.
    const tabToSpace = new Map();
    for (const w of sp) for (const t of w.tabs ?? []) if (!tabToSpace.has(t.id)) tabToSpace.set(t.id, w);
    const bottomTerms = new Set(
      Object.values(shared("ide.bottomTerm.bySpace") ?? {}).flatMap((a) => [a, String(a).split("/").pop()]),
    );
    const byTerm = new Map();
    for (const p of ps) {
      if (!p.terminal || p.mod) continue;
      const w = tabToSpace.get(p.tab);
      if (!w) continue;
      const tm = termByAddr.get(p.terminal);
      const labels = tm?.labels ?? {};
      if (editorByTab[p.tab] && p.pane === editorByTab[p.tab]) continue;
      if (labels["ide.editor"] === "1") continue;
      if (labels["ide.fresh-ctx"] === "1" && !labels["ide.agent"] && !labels["ide.agent_session"]) continue;
      if (/fresh/i.test(`${p.program?.id || ""} ${p.program?.name || ""}`)) continue;
      if (labels["ide.bottom-space"] || labels["ide.bottom-for"] || bottomTerms.has(p.terminal)) continue;
      const progFields = `${p.program?.key || ""} ${p.program?.id || ""} ${p.program?.name || ""}`;
      const progHit = /\b(claude|codex|agy|antigravity|gemini|cmdc|command[- ]code|codebuddy|cbc|opencode|cursor|copilot|pi|omp|goose|dsh|aider)\b/i.test(progFields);
      const titleHit = /\b(claude|codex|agy|antigravity|gemini|cmdc|command[- ]code|codebuddy|opencode|cursor|copilot|aider)\b/i.test(p.title || "");
      // Positive evidence required: being listed by agents() alone is not
      // enough (fresh bottom shells get listed transiently before their
      // program settles as a plain shell).
      const isAgentPane = p.program?.agent === true || progHit || titleHit;
      if (!isAgentPane) continue;
      // A plain shell in the foreground (bottom utility terminals) is not
      // a session even when the core lists it among agents.
      if (p.program?.shell && !progHit && !titleHit) continue;
      const score = (p.focused ? 2 : 0) + (w.active ? 1 : 0);
      const prev = byTerm.get(p.terminal);
      if (prev && prev.score >= score) continue;
      byTerm.set(p.terminal, { p, w, tm, score });
    }

    for (const { p, w, tm } of byTerm.values()) {
      const cwd = norm(p.cwd || tm?.cwd || placeOf(w, ps) || w.folder || "");
      const grp = ensureGroup(gitKey(w.machine ?? null, cwd || w.id), w.machine ?? null, cwd, w);
      if (w.active) {
        grp.active = true;
        grp.primary = w;
      }
      const title = String(p.title || "").trim();
      // Programs inside a pane often set its OSC title to the file being
      // edited, which reads like a file entry. Show program + basename
      // as the label and keep the full path as the dim suffix instead.
      const pathLike = /[\\/]/.test(title);
      const label = !title
        ? p.program?.name || "Terminal"
        : pathLike
          ? [p.program?.name, base(title)].filter(Boolean).join(" · ") || base(title)
          : title;
      const iconSpec = p.program?.icon
        ? { icon: p.program.icon, tint: Boolean(p.program.tint) }
        : p.program?.agent
          ? { icon: "icons/agent.svg", tint: true }
          : { icon: "mods/workspace-chrome/terminal.svg", tint: true };
      grp.paneRows.push({
        type: "pane",
        space: w,
        pane: p.pane,
        label,
        iconSpec,
        sub: pathLike ? title : cwd,
        focused: !!p.focused,
        working: p.status === "working",
        blocked: p.status === "blocked",
        status: p.status || null,
        branch: p.branch || null,
      });
    }

    const built = groups.map((g) => {
      const status = urgent([
        ...g.spaces.map((s) => s.status).filter(Boolean),
        ...g.paneRows.map((r) => r.status).filter(Boolean),
      ]);
      const branch =
        (g.primary?.branch && g.primary.branch !== "(detached)" ? g.primary.branch : null) ||
        g.spaces.map((s) => s.branch).find((b) => b && b !== "(detached)") ||
        g.paneRows.map((r) => r.branch).find((b) => b && b !== "(detached)") ||
        null;
      return {
        spaceRow: {
          type: "space",
          space: g.primary ?? g.spaces[0],
          label: g.name,
          sub: g.folder,
          active: g.active,
          branch,
          status,
          machine: g.machine,
          colorId: g.spaces[0]?.id,
        },
        paneRows: g.paneRows,
      };
    });

    const q = (this.query ?? "").trim().toLowerCase();
    if (!q) return built.flatMap((g) => [g.spaceRow, ...g.paneRows.map((r, i, a) => ({ ...r, last: i === a.length - 1 }))]);
    const hit = (r, extra = "") => `${r.label} ${r.sub} ${extra}`.toLowerCase().includes(q);
    const out = [];
    for (const g of built) {
      const spaceHit = hit(g.spaceRow);
      const paneHits = g.paneRows.filter((r) => hit(r, g.spaceRow.label));
      if (spaceHit || paneHits.length) {
        const visible = spaceHit ? g.paneRows : paneHits;
        out.push(g.spaceRow, ...visible.map((r, i, a) => ({ ...r, last: i === a.length - 1 })));
      }
    }
    return out;
  }

  async close(_cx) {
    if (this.closed) return;
    this.closed = true;
    try { this.scrollHandle.release(); } catch {}
    closeOverlay(props()?.overlay);
  }

  open(i, cx) {
    if (this.closed) return;
    const r = this.rows()[i];
    this.closed = true;
    try { this.scrollHandle.release(); } catch {}
    closeOverlay(props()?.overlay);
    if (!r) return;
    if (!r.space.active) run("space.select", { id: r.space.id });
    if (r.type === "pane") run("pane.focus", { pane: r.pane });
  }

  render(cx) {
    const t = theme();
    const rows = this.rows();
    this.at = Math.min(this.at, Math.max(0, rows.length - 1));
    if (!this.didReveal) {
      this.didReveal = true;
      this.scrollHandle.scroll_to_item(this.at);
    }

    const H = 40;
    const height = 600;

    const rowEl = (r, i) => {
      const isSel = i === this.at;
      const isSpace = r.type === "space";
      const st = isSpace ? STATUS_CHIP[r.status] : r.blocked ? STATUS_CHIP.blocked : r.working ? STATUS_CHIP.working : null;
      return h_flex()
        .id(`ss-${i}`)
        .px(10)
        .h(H)
        .items_center()
        .gap(8)
        .rounded(6)
        .cursor_pointer()
        .when(isSel, (el) => el.bg(t.selected))
        .when(!isSel, (el) => el.hover((s) => s.bg(t.hover)))
        .when(isSpace && i > 0, (el) => el.mt(8))
        .on_click((_e, cx) => this.open(i, cx))
        .when(isSpace, (el) => {
          const colors = shared("space.colors") ?? {};
          const c = colors[r.colorId] ?? "ansi6";
          const fill = typeof c === "string" && c.startsWith("#") ? c : MARK[c] ?? t[c] ?? t.ansi6;
          return el.child(
            h_flex()
              .size(20)
              .flex_none()
              .rounded(4)
              .bg(fill)
              .items_center()
              .justify_center()
              .text_size(11)
              .font_bold()
              .text_color("#ffffff")
              .child([...r.label][0]?.toUpperCase() ?? "?"),
          );
        })
        .when(!isSpace, (el) =>
          el.child(
            div()
              .relative()
              .w(20)
              .h(H)
              .flex_none()
              .child(div().absolute().left(9).top(-1).w(11).h(21).border_l(1).border_b(1).rounded_bl(5).border_color(t.input))
              .when(!r.last, (inner) =>
                inner.child(div().absolute().left(9).top(20).bottom(-1).w(1).border_l(1).border_color(t.input)),
              ),
          ),
        )
        .when(!isSpace && r.iconSpec, (el) =>
          el.child(
            r.iconSpec.tint
              ? svg(r.iconSpec.icon).size(16).flex_none().text_color(r.blocked || r.focused || r.space?.active ? t.foreground : t.muted)
              : image(r.iconSpec.icon).w(16).h(16).flex_none(),
          ),
        )
        .child(
          div().flex_none().max_w(240).truncate().text_size(13)
            .text_color(t.foreground)
            .when(isSel || isSpace, (d) => d.font_semibold())
            .child(r.label),
        )
        .when(Boolean(r.sub), (el) =>
          el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(r.sub)),
        )
        .when(!r.sub, (el) => el.child(div().flex_1()))
        .when(isSpace && r.machine, (el) =>
          el.child(div().flex_none().px(6).py(2).rounded(4).bg(t.hover).text_size(11).text_color(t.muted).child(r.machine)),
        )
        .when(isSpace && r.branch, (el) =>
          el.child(div().flex_none().px(6).py(2).rounded(4).bg(t.hover).text_size(11).text_color(t.muted).child(`⎇ ${r.branch}`)),
        )
        .when(st, (el) =>
          el.child(div().flex_none().px(6).py(2).rounded(4).bg(t.hover).text_size(11).text_color(st.color(t)).child(st.label)),
        )
        .when(isSpace && r.active, (el) =>
          el.child(div().flex_none().px(6).py(2).rounded(4).bg(t.hover).text_size(11).text_color(t.muted).child("current")),
        );
    };

    return v_flex()
      .id("space-session")
      .track_focus(this.handle)
      .w_full()
      .h(720)
      .p(14)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close(cx);
        if (k === "down") this.at = (this.at + 1) % Math.max(1, rows.length);
        else if (k === "up") this.at = (this.at + rows.length - 1) % Math.max(1, rows.length);
        else if (k === "enter") return this.open(this.at, cx);
        else return;
        this.scrollHandle.scroll_to_item(this.at);
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(div().font_semibold().text_size(13.5).text_color(t.foreground).child("Switch Space / Session"))
          .child(
            h_flex()
              .flex_1()
              .h(34)
              .px(10)
              .gap(8)
              .items_center()
              .rounded(8)
              .border_1()
              .border_color(t.accent)
              .bg(t.background)
              .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)),
          )
          .child(
            div()
              .id("ss-esc")
              .px(7).py(2).rounded(5).bg(t.raised).text_size(11).text_color(t.muted)
              .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.close(cx))
              .child("Esc"),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .p(4)
          .child(
            div()
              .relative()
              .w_full()
              .h(height)
              .child(
                v_flex()
                  .id("ss-scroll")
                  .track_scroll(this.scrollHandle)
                  .absolute()
                  .inset_0()
                  .overflow_y_scroll()
                  .gap(3)
                  .children(rows.length ? rows.map(rowEl) : [div().px(10).py(10).text_size(12).text_color(t.dim).child(this.query.trim() ? `No matches for “${this.query.trim()}”.` : "No spaces yet.")]),
              ),
          ),
      )
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .text_size(11)
          .text_color(t.dim)
          .child(div().flex_1().truncate().child("Type to filter · ↑↓ select · Enter switch · Esc close"))
          .when(rows.length > 0, (el) => el.child(div().flex_none().child(`${rows.length} item${rows.length === 1 ? "" : "s"}`))),
      );
  }
}
