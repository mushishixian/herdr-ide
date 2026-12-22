// Startup loading screen: a full-window overlay shown until the active
// space's current tab has a pane (i.e. the first screen has real content).
// Opened once at startup by terminals-bar-git / git-status; closes itself.

import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { spaces, panes, theme, props, closeOverlay, checking, setShared } from "herdr";

const MIN_MS = 700; // avoid a one-frame flash on fast starts
const MAX_MS = 10000; // never trap the user behind the splash
const SPIN = ["◐", "◓", "◑", "◒"];

export default class StartupSplash extends View {
  init(p, cx) {
    this.overlayId = p?.overlay ?? props()?.overlay;
    this.born = Date.now();
    this.frame = 0;
    this.closed = false;
    if (checking()) return;
    cx.timer.every(120, (cx2) => {
      if (this.closed) return;
      this.frame++;
      const elapsed = Date.now() - this.born;
      if ((this.ready() && elapsed >= MIN_MS) || elapsed >= MAX_MS) this.closeSelf();
      else cx2.notify();
    });
  }

  ready() {
    const sp = spaces().find((s) => s.active);
    const tab = sp?.tabs?.find((t) => t.active);
    return Boolean(tab) && panes().some((p) => p.tab === tab.id);
  }

  closeSelf() {
    if (this.closed) return;
    this.closed = true;
    setShared("ide.splash.doneAt", Date.now());
    const id = this.overlayId ?? props()?.overlay;
    if (id) closeOverlay(id);
  }

  render() {
    const t = theme();
    const glyph = SPIN[(this.frame ?? 0) % SPIN.length];
    const ready = this.ready();
    return v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .gap(10)
      .bg(t.chrome)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => this.closeSelf())
      .child(div().text_size(30).text_color(t.accent).child(glyph))
      .child(div().text_size(17).font_semibold().text_color(t.foreground).child("Herdr"))
      .child(
        div()
          .text_size(12.5)
          .text_color(t.muted)
          .child(ready ? "Space 已就绪，正在打开…" : "正在恢复 spaces 与终端…"),
      )
      .child(div().text_size(11).text_color(t.dim).child("点击或按 Esc 跳过"));
  }
}
