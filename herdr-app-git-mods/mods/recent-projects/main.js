// Recent projects for one machine (opened from a machine row in spaces-ide).
// The list is recorded and persisted by spaces-ide (localStorage
// "spaces.recentProjects"); it arrives here through overlay props.
// Typing filters the list; click (or Enter) switches to the open space at
// that folder, or opens a new space there. ↑/↓ select, Esc closes.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, panes } from "herdr";

const H = 30;
const norm = (p) => String(p || "").replace(/[\\/]+$/, "");
const base = (p) => norm(p).split(/[\\/]/).pop() || "";

function placeOf(s) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

function age(ms) {
  if (!ms) return "";
  const sec = Math.floor((Date.now() - ms) / 1000);
  if (sec < 60) return "now";
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return d < 30 ? `${d}d` : `${Math.floor(d / 30)}mo`;
}

export default class RecentProjects extends View {
  init(_p, cx) {
    const items = props()?.items ?? [];
    this.items = items.slice().sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    this.at = 0;
    this.scroll = 0;
    this.handle = cx.focus_handle();
    this.query = "";
    this.input = InputState.new({ placeholder: "搜索最近项目…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.at = 0;
      this.scroll = 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.open(this.at, cx));
    this.handle.focus();
    this.input.focus();
  }

  filtered() {
    const q = (this.query ?? "").trim().toLowerCase();
    if (!q) return this.items;
    return this.items.filter((it) => `${it.name || ""} ${it.folder || ""}`.toLowerCase().includes(q));
  }

  open(i, cx) {
    const it = this.filtered()[i];
    if (!it) return;
    closeOverlay(props()?.overlay);
    const hit = spaces().find(
      (s) => (s.machine ?? null) === (it.machine ?? null) && norm(placeOf(s)) === norm(it.folder),
    );
    if (hit) run("space.select", { id: hit.id });
    else run("space.new", { folder: it.folder, ...(it.machine ? { machine: it.machine } : {}) });
    cx.notify();
  }

  render() {
    const t = theme();
    const machine = props()?.machine ?? null;
    const list = this.filtered();
    const viewH = Math.max(1, Math.min(12, list.length || 1)) * H;
    const total = list.length * H;
    const maxScroll = Math.max(0, total - viewH);
    this.at = Math.min(this.at, Math.max(0, list.length - 1));
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    if (list.length) {
      const top = this.at * H;
      if (top < this.scroll) this.scroll = top;
      if (top + H > this.scroll + viewH) this.scroll = top + H - viewH;
    }

    const row = (it, i) => {
      if (i * H + H <= this.scroll || i * H >= this.scroll + viewH) return null;
      const sel = i === this.at;
      return h_flex()
        .id(`rp-${i}`)
        .absolute()
        .left(0)
        .right(0)
        .top(i * H - this.scroll)
        .h(H)
        .px(8)
        .gap(8)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .when(sel, (el) => el.bg(t.selected))
        .when(!sel, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.open(i, cx))
        .child(div().flex_none().max_w(180).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(it.name || base(it.folder)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(it.folder))
        .when(Boolean(it.at), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(age(it.at))));
    };

    return v_flex()
      .id("recent-projects")
      .track_focus(this.handle)
      .w_full()
      .p(12)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape") return closeOverlay(props()?.overlay);
        if (e.key === "down") this.at = (this.at + 1) % Math.max(1, list.length);
        else if (e.key === "up") this.at = (this.at + list.length - 1) % Math.max(1, list.length);
        else if (e.key === "enter") return this.open(this.at, cx);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(div().font_semibold().text_size(13.5).text_color(t.foreground).child("最近项目"))
          .when(Boolean(machine), (el) =>
            el.child(div().px(6).py(2).rounded(4).bg(t.hover).text_size(11).text_color(t.muted).child(machine)),
          )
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
              .id("rp-esc")
              .px(7).py(2).rounded(5).bg(t.raised).text_size(11).text_color(t.muted)
              .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => closeOverlay(props()?.overlay))
              .child("Esc"),
          ),
      )
      .child(
        div()
          .w_full()
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .p(4)
          .child(
            div()
              .id("rp-list")
              .relative()
              .w_full()
              .h(viewH)
              .when(total > viewH, (el) =>
                el.overflow_hidden().on_scroll_wheel((e, cx) => {
                  this.scroll = Math.max(0, Math.min(this.scroll - e.delta.y, maxScroll));
                  cx.notify();
                }),
              )
              .children(
                list.length
                  ? list.map(row).filter(Boolean)
                  : [div().px(10).py(10).text_size(12).text_color(t.dim).child(this.query.trim() ? `没有匹配「${this.query.trim()}」的项目。` : "还没有最近项目 — 打开一个 space 后再来看看。")],
              ),
          ),
      )
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .text_size(11)
          .text_color(t.dim)
          .child(div().flex_1().truncate().child("输入过滤 · ↑↓ 选择 · Enter 打开 · Esc 关闭"))
          .when(list.length > 0, (el) => el.child(div().flex_none().child(`${list.length} 个项目`))),
      );
  }
}
