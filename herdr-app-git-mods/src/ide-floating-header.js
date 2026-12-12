import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, shared, setShared, closeOverlay, theme, terminals, focused } from "herdr";

export default class FloatingEditorHeader extends View {
  async close() {
    if (shared("ide.editor.window")?.id === props()?.overlay) setShared("ide.editor.window", null);
  }

  render() {
    const t = theme();
    const { terminal, overlay } = props() ?? {};
    const title = terminals().find((term) => term.address === terminal)?.title || "Fresh";
    return h_flex().size_full().items_center().px(10).gap(8).bg(t.chrome).text_color(t.foreground)
      .child(div().flex_1().truncate().text_size(12).child(title))
      .when(focused()?.terminal !== terminal, (el) => el.child(div().text_size(11).text_color(t.muted).child("点击编辑区开始输入")))
      .child(div().id("floating-editor-close").px(8).rounded(4).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => closeOverlay(overlay)).child("×"));
  }
}
