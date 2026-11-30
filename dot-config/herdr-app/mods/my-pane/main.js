// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "my-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { panes, props, run, theme, home, layout, spaces, openOverlay, closeOverlay, shared, setShared } from "herdr";

const DIFF_ROOT = "my-diff.root", DIFF_HEADER = "my-diff.header", DIFF_LAYOUT = "my-diff.layout", DIFF_FOLD = "my-diff.fold", DIFF_TAB = "Git Diff";

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
  init() { this.hovered = false; }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  tabOf(p) {
    for (const s of spaces()) {
      const tab = s.tabs?.find((x) => x.id === p.tab);
      if (tab) return tab;
    }
    return null;
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(14));
  }

  branchPill(t, p, d) {
    const many = (d.worktrees?.length ?? 0) > 1;
    const pill = h_flex().gap(4).items_center().px(6).py(1).rounded(4).border_1().border_color(t.border).text_size(11).text_color(t.muted)
      .child(svg("assets/git-branch.svg").size(11).flex_none())
      .child(div().max_w(260).truncate().child(d.branch));
    if (!many) return pill;
    return pill
      .id(`diff-branch-${p.pane}`)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).flex_none())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        const rows = Math.min(d.worktrees.length, 6);
        openOverlay({ mod: "my-pane", kind: "popup", frame: "none", width: 340, height: rows * 30 + 10, at: "pointer", props: { picker: p.tab } });
      });
  }

  picker(t) {
    const tab = props().picker;
    const d = shared(DIFF_HEADER)?.[tab];
    const list = d?.worktrees ?? [];
    return v_flex()
      .relative()
      .w_full()
      .max_h(190)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .child(v_flex()
        .id("wt-list")
        .w_full()
        .max_h(188)
        .p(4)
        .text_size(13)
        .overflow_y_scroll()
        .children(list.map((w, i) => {
          const current = w.path === d.root;
          return h_flex()
            .id(`wt-${i}`)
            .flex_none()
            .h(30)
            .px(8)
            .gap(8)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected))
            .on_click(() => {
              closeOverlay(props().overlay);
              if (!current) setShared(DIFF_ROOT, { ...(shared(DIFF_ROOT) ?? {}), [tab]: w.path });
            })
            .child(div().size(14).flex_none().when(current, (e) => e.child(svg("mods/workspace-chrome/check.svg").size(14).text_color(t.accent))))
            .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(w.branch));
        })))
      .child(Scrollbar.vertical("wt-list").mode("always").absolute().inset_0());
  }

  treeToggle(t, p) {
    const collapsed = Boolean(shared(DIFF_LAYOUT)?.collapsed);
    return div().id(`diff-tree-${p.pane}`).size(22).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(collapsed ? "Show files" : "Hide files")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        const cur = shared(DIFF_LAYOUT) ?? {};
        setShared(DIFF_LAYOUT, { ...cur, collapsed: !cur.collapsed });
      })
      .child(svg(`assets/panel-left-${collapsed ? "open" : "close"}.svg`).size(14));
  }

  foldToggle(t, p, d) {
    const folded = Boolean(d?.folded);
    return div().id(`diff-fold-${p.pane}`).size(22).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(folded ? "Expand all folders" : "Collapse all folders")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        setShared(DIFF_FOLD, { ...(shared(DIFF_FOLD) ?? {}), [p.tab]: { collapsed: !folded, at: Date.now() } });
      })
      .child(svg(`assets/chevrons-${folded ? "up-down" : "down-up"}.svg`).size(14));
  }

  diffHeader(t, p) {
    const d = shared(DIFF_HEADER)?.[p.tab];
    return h_flex()
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .text_size(13)
      .text_color(t.foreground)
      .child(this.treeToggle(t, p))
      .when(Boolean(d?.foldable) && !shared(DIFF_LAYOUT)?.collapsed, (e) => e.child(this.foldToggle(t, p, d)))
      .child(svg("assets/git-compare-thin.svg").size(15).flex_none().text_color(t.muted))
      .child(div().font_semibold().child(DIFF_TAB))
      .when(Boolean(d?.repo), (e) => e.child(div().truncate().child(d.repo)))
      .when(Boolean(d?.branch), (e) => e.child(this.branchPill(t, p, d)))
      .when(d?.files != null, (e) => e.child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${d.files} file${d.files === 1 ? "" : "s"}`)))
      .child(div().flex_1())
      .when(d?.files != null, (e) => e
        .child(div().text_size(11).text_color(t.ansi2).child(`+${d.add}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`-${d.del}`)))
      .child(div().id(`diff-close-${p.pane}`).size(22).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (this.tabOf(p)?.panes > 1) run("pane.close", { pane: p.pane });
          else run("tab.close", { id: p.tab, confirmed: true });
        })
        .child(svg("assets/x.svg").size(14)));
  }

  render(cx) {
    const t = theme();
    if (props()?.picker) return this.picker(t);
    const p = this.me();
    if (p?.mod === "my-diff") return this.diffHeader(t, p);
    if (!p) return div();
    const own = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const tab = this.tabOf(p);
    const name = tab?.named ? tab.name : own;
    const sub = tab?.named && (tab.panes > 1 || p.name) ? own : null;
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .when(bottom, el => el.border_t(1))
      .when(!bottom, el => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().id(`pane-name-${pane}`).flex_none().truncate().max_w(260).font_medium().text_color(t.foreground)
        .on_mouse_down("left", (e, cx) => {
          if (e.click_count !== 2) return;
          cx.stop_propagation();
          openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename pane", value: p.name ?? "", command: { name: "pane.rename", args: { pane } } } });
        })
        .child(name))
      .when(Boolean(sub), (el) => el.child(div().flex_none().truncate().max_w(160).text_color(t.dim).child(`\u00b7 ${sub}`)))
      .child(div().flex_1().truncate().text_color(t.dim).child(folder(p.cwd)))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
