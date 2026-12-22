import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, shared, setShared, closeOverlay, theme, terminals, focused, nextCommand, checking } from "herdr";

export default class FloatingEditorHeader extends View {
  init(_p, cx) {
    this.closed = false;
    this.handle = cx.focus_handle();
    if (checking()) return;
    // Fresh's Esc binding runs `herdr-app do ide-floating-header.close` while
    // this window holds the floating editor (plugins/float_escape.ts).
    cx.spawn(async (cx2) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "close") {
          this.close();
          return;
        }
        cx2.notify();
      }
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const id = props()?.overlay;
    if (shared("ide.editor.window")?.id === id) setShared("ide.editor.window", null);
    if (id) closeOverlay(id);
  }

  render() {
    const t = theme();
    const { terminal, overlay } = props() ?? {};
    const title = terminals().find((term) => term.address === terminal)?.title || "Fresh";
    return h_flex().size_full().items_center().px(10).gap(8).bg(t.chrome).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.close();
          cx.stop_propagation();
        }
      })
      .child(div().flex_1().truncate().text_size(12).child(title))
      .when(focused()?.terminal !== terminal, (el) => el.child(div().text_size(11).text_color(t.muted).child("点击编辑区开始输入")))
      .child(div().id("floating-editor-close").px(8).rounded(4).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => closeOverlay(overlay)).child("×"));
  }
}
