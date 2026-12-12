// A to-do card under Projects: add, edit, reorder, cross off, delete. Items live in todos.json, outside the dotfiles repo.

import * as fs from "fs/promises";
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { checking, home, layout, notify, run, settings, theme, writeTextFile } from "herdr";

const FILE = ".config/herdr-app/todos.json";
const MIN_H = 96;
const MAX_H = 320;
const CARD_H = 41;
const EMPTY_H = 33;
const GAP = 8;
const GRIP_W = 28;

const zoom = () => Number(settings().zoom) || 1;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, as in my-spaces.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

const parse = (text) => {
  const data = text ? JSON.parse(text) : {};
  const items = (Array.isArray(data.todos) ? data.todos : [])
    .filter((x) => typeof x?.id === "string" && typeof x?.text === "string")
    .map((x) => ({ id: x.id, text: x.text, done: x.done === true }));
  return { items, height: Number.isFinite(data.height) ? Math.max(MIN_H, data.height) : null };
};
const serialize = (items, height) => `${JSON.stringify({ todos: items, ...(height ? { height } : {}) }, null, 2)}\n`;
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export default class Todos extends View {
  init(_props, cx) {
    this.items = [];
    this.raw = null;
    this.bad = null;
    this.pending = 0;
    this.dirty = false;
    this.queue = Promise.resolve();
    this.adding = false;
    this.editing = null;
    this.hover = null;
    this.dragId = null;
    this.overId = null;
    try { this.collapsed = JSON.parse(localStorage.getItem("todos.folded") ?? "false") === true; } catch { this.collapsed = false; }
    this.px = find(layout(), "todos")?.size?.px ?? 200;
    this.manual = null; // the height the person dragged to; null follows the content
    this.content = null;
    this.resize = null;
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "New task" });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("blur", (_e, cx) => {
      if (this.editing) this.commit(cx);
      else if (this.adding && !this.input.value().trim()) this.close(cx);
    });
    if (checking()) return;
    this.load(cx);
    cx.timer.every(60000, (cx) => this.load(cx));
  }

  load(cx) {
    if (this.dirty) {
      this.persist();
      return;
    }
    cx.spawn(async (cx) => {
      const text = await fs.readFile(`${home()}/${FILE}`, "utf8").catch(() => null);
      if (this.pending || text === this.raw) return;
      let list;
      try {
        list = parse(text);
      } catch {
        if (this.bad !== text) {
          this.bad = text;
          notify({ title: "todos.json is not valid JSON", body: "Fix the file to see your tasks.", level: "error" });
        }
        return;
      }
      this.raw = text;
      this.items = list.items;
      if (!this.resize) this.manual = list.height;
      cx.notify();
    });
  }

  persist() {
    this.pending++;
    this.queue = this.queue.then(async () => {
      const path = `${home()}/${FILE}`;
      const text = serialize(this.items, this.manual);
      try {
        if (text !== this.raw) await writeTextFile(path, text, this.raw);
        this.raw = text;
        this.dirty = false;
      } catch (e) {
        if (!this.dirty) notify({ title: "Could not save todos.json", body: String(e?.message ?? e), level: "error" });
        this.dirty = true;
        this.raw = await fs.readFile(path, "utf8").catch(() => null);
      }
      this.pending--;
    });
  }

  toggle(id, cx) {
    this.items = this.items.map((i) => (i.id === id ? { ...i, done: !i.done } : i));
    this.persist();
    cx.notify();
  }

  remove(id, cx) {
    this.items = this.items.filter((i) => i.id !== id);
    this.hover = null;
    this.persist();
    cx.notify();
  }

  move(from, to, cx) {
    const a = this.items.findIndex((i) => i.id === from);
    const b = this.items.findIndex((i) => i.id === to);
    if (a < 0 || b < 0 || a === b) return;
    const next = [...this.items];
    next.splice(b, 0, next.splice(a, 1)[0]);
    this.items = next;
    this.persist();
    cx.notify();
  }

  setCollapsed(collapsed) {
    this.collapsed = collapsed;
    try { localStorage.setItem("todos.folded", JSON.stringify(collapsed)); } catch {}
  }

  toggleCollapse(cx) {
    this.setCollapsed(!this.collapsed);
    if (this.collapsed && (this.editing || this.adding)) this.close(cx);
    else cx.notify();
  }

  startAdding(cx) {
    if (this.collapsed) this.setCollapsed(false);
    if (this.adding) {
      this.input.focus();
      return;
    }
    this.editing = null;
    this.adding = true;
    this.input.set_value("");
    cx.notify();
    cx.timer.after(60, () => this.input.focus());
  }

  startEditing(id, cx) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    this.adding = false;
    this.editing = id;
    this.input.set_value(item.text);
    cx.notify();
    cx.timer.after(60, () => this.input.focus());
  }

  commit(cx) {
    const text = this.input.value().trim();
    if (text && this.editing) {
      this.items = this.items.map((i) => (i.id === this.editing ? { ...i, text } : i));
      this.persist();
    } else if (text && this.adding) {
      this.items = [...this.items, { id: newId(), text, done: false }];
      this.persist();
    }
    this.close(cx);
  }

  close(cx) {
    this.adding = false;
    this.editing = null;
    this.input.set_value("");
    this.input.blur();
    cx.notify();
  }

  hovering(id, on, cx) {
    if (on ? this.hover === id : this.hover !== id) return;
    this.hover = on ? id : null;
    cx.notify();
  }

  // The block takes a fixed height from the layout, so the content height sets it.
  fit(content) {
    if (narrow() || this.resize) return;
    if (content) this.content = content;
    const want = content === null ? EMPTY_H : this.manual ?? Math.max(MIN_H, Math.min(MAX_H, Math.round(content + CARD_H)));
    this.setHeight(want);
  }

  setHeight(card) {
    const want = card + GAP;
    if (Math.abs(want - this.px) < 3) return;
    this.px = want;
    run("layout.resize", { id: "todos", px: want });
  }

  startResize(e, cx) {
    if (e.click_count >= 2) {
      this.resize = null;
      this.manual = null;
      this.persist();
      this.fit(this.content ?? 0);
      cx.notify();
      return;
    }
    this.resize = { y: e.position.y / zoom(), height: this.px - GAP };
    cx.notify();
  }

  moveResize(e, cx) {
    if (!this.resize) return;
    if (e.pressed_button !== "left") return this.endResize(cx);
    this.manual = Math.max(MIN_H, Math.round(this.resize.height + this.resize.y - e.position.y / zoom()));
    this.setHeight(this.manual);
  }

  endResize(cx) {
    if (!this.resize) return;
    this.resize = null;
    if (this.manual) this.persist();
    cx.notify();
  }

  field(t) {
    return div().flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).cursor_text()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Input.new(this.input).h_full().text_size(12.5).text_color(t.foreground));
  }

  row(item, t) {
    const id = `todo-${item.id}`;
    const editing = this.editing === item.id;
    const dragged = this.items.find((i) => i.id === this.dragId);
    const landing = Boolean(dragged) && this.overId === item.id && dragged.id !== item.id && dragged.done === item.done;
    const down = landing && this.items.findIndex((i) => i.id === dragged.id) < this.items.findIndex((i) => i.id === item.id);
    return h_flex().id(id).relative().flex_none().px(8).py(6).gap(9).items_start().rounded(8)
      .hover((s) => s.bg(t.hover))
      .when(Boolean(dragged) && dragged.id === item.id && this.overId !== item.id, (el) => el.opacity(0.5))
      .when(landing, (el) => el.child(div().absolute().left(2).right(2).h(2).bg(t.accent).when(down, (line) => line.bottom(0)).when(!down, (line) => line.top(0))))
      .on_hover((on, cx) => this.hovering(id, on, cx))
      .on_mouse_down("left", (e, cx) => {
        if (editing) return;
        if (e.click_count === 2) {
          this.startEditing(item.id, cx);
          return;
        }
        this.dragId = item.id;
        this.overId = item.id;
      })
      .on_mouse_move((_e, cx) => {
        if (!this.dragId) return;
        const source = this.items.find((i) => i.id === this.dragId);
        const over = source && source.done === item.done ? item.id : null;
        if (this.overId !== over) {
          this.overId = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.dragId;
        const over = this.overId;
        this.dragId = null;
        this.overId = null;
        if (from && over === item.id && from !== item.id) this.move(from, item.id, cx);
        else cx.notify();
      })
      .child(div().id(`chk-${id}`).size(20).flex_none().mt(-2).flex().items_center().justify_center().cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggle(item.id, cx); })
        .child(div().size(16).flex().items_center().justify_center().rounded(5).border_1()
          .border_color(item.done ? t.muted : t.dim).bg(item.done ? t.muted : t.chrome)
          .when(item.done, (el) => el.child(svg("assets/check.svg").size(11).text_color(t.chrome)))))
      .child(editing
        ? this.field(t)
        : div().flex_1().min_w(0).text_color(item.done ? t.dim : t.foreground).when(item.done, (el) => el.line_through()).child(item.text))
      .when(this.hover === id && !editing && !this.dragId, (el) => el.child(div().id(`del-${id}`).absolute().top(4).right(6).size(22).flex().items_center().justify_center().rounded(6)
        .bg(t.hover).hover((s) => s.bg(t.input)).tooltip("Delete")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_e, cx) => { cx.stop_propagation(); this.remove(item.id, cx); })
        .child(svg("assets/x.svg").size(12).text_color(t.muted))));
  }

  render(cx) {
    const t = theme();
    if (narrow()) return div();
    const rows = [...this.items.filter((i) => !i.done), ...this.items.filter((i) => i.done)].map((i) => this.row(i, t));
    const empty = rows.length === 0 && !this.adding;
    if (empty) this.content = null;
    const hidden = empty || (this.collapsed && !this.adding);
    if (hidden || this.px < MIN_H + GAP || this.content) cx.timer.after(0, () => this.fit(hidden ? null : this.content ?? 0));
    const grip = div().id("todo-resize").h(GAP).flex_none().flex().items_center().justify_center()
      .when(!hidden, (el) => el.cursor_row_resize()
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.startResize(e, cx); })
        .on_window_mouse_move((e, cx) => this.moveResize(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.endResize(cx))
        .child(div().w(GRIP_W).h(2).rounded(1).bg(t.border)));
    return v_flex().size_full().min_h(0).child(grip).child(v_flex().id("todos").flex_1().min_h(0).rounded(10).border_1().border_color(t.border).bg(t.chrome).text_size(12.5)
      .when(this.adding || this.editing, (el) => el.track_focus(this.handle).on_key_down((e, cx) => {
        if (e.key === "escape") { this.close(cx); cx.stop_propagation(); }
      }))
      .child(h_flex().h(31).flex_none().pl(16).pr(16).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .child(h_flex().gap(4).items_center()
          .child("Tasks")
          .when(rows.length > 0, (el) => el.child(div().id("todo-fold").size(20).flex_none().rounded(6).flex().items_center().justify_center().cursor_pointer()
            .on_hover((on, cx) => this.hovering("todo-fold", on, cx))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_up("left", (_e, cx) => { cx.stop_propagation(); this.toggleCollapse(cx); })
            .child(svg(`mods/workspace-chrome/chevron-${this.collapsed ? "right" : "down"}.svg`).size(11).text_color(this.hover === "todo-fold" ? t.foreground : t.dim)))))
        .child(div().id("todo-new").size(20).flex_none().flex().items_center().justify_center().rounded(6).hover((s) => s.bg(t.input))
          .on_hover((on, cx) => this.hovering("todo-new", on, cx))
          .tooltip("Add task")
          .on_click((_e, cx) => this.startAdding(cx))
          .child(svg("assets/plus.svg").size(13).text_color(this.hover === "todo-new" ? t.foreground : t.dim))))
      .when(!hidden, (el) => el.child(v_flex().flex_1().min_h(0).px(8).pb(8).overflow_y_scrollbar().mode("always")
        .on_mouse_up("left", (_e, cx) => { this.dragId = null; this.overId = null; cx.notify(); })
        .child(v_flex().id("todo-list").flex_none().on_size_change((size) => this.fit(size.height))
          .when(this.adding, (el) => el.child(div().flex_none().h(32).mb(4).flex().child(this.field(t))))
          .children(rows)))));
  }
}
