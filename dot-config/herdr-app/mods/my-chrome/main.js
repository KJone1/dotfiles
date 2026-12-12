import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { exec, theme, run, props, window, shared, setShared, updates, layout, settings, readTextFile, writeTextFile, openOverlay } from "herdr";

const AWAKE_PID = "caffeinate.pid";
const SETTINGS = "$HOME/.config/herdr-app/settings.json";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

export default class WorkspaceChrome extends View {
  init(_props, cx) {
    this.awake = null;
    this.busy = false;
    this.addOpen = false;
    const saved = Number(localStorage.getItem(AWAKE_PID));
    if (saved) this.verifyAwake(saved, cx);
    cx.timer.every(15000, (cx) => { if (this.awake) this.verifyAwake(this.awake, cx); });
  }

  verifyAwake(pid, cx) {
    cx.spawn(async (cx) => {
      const r = await exec("ps", ["-p", String(pid), "-o", "command="]).catch(() => null);
      const next = r?.code === 0 && /caffeinate/.test(r.stdout) ? pid : null;
      if (next === this.awake) return;
      this.awake = next;
      if (next) localStorage.setItem(AWAKE_PID, String(next));
      else localStorage.removeItem(AWAKE_PID);
      cx.notify();
    });
  }

  toggleAwake(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        if (this.awake) {
          await exec("kill", [String(this.awake)]);
          this.awake = null;
          localStorage.removeItem(AWAKE_PID);
        } else {
          const app = await exec("pgrep", ["-x", "Herdr"]);
          const watch = app.code === 0 ? app.stdout.trim().split("\n")[0] : "";
          const r = await exec("sh", watch
            ? ["-c", 'caffeinate -id -w "$1" >/dev/null 2>&1 & echo $!', "sh", watch]
            : ["-c", "caffeinate -id >/dev/null 2>&1 & echo $!", "sh"]);
          const pid = Number(r.stdout.trim());
          if (pid) {
            this.awake = pid;
            localStorage.setItem(AWAKE_PID, String(pid));
          }
        }
      } catch {}
      this.busy = false;
      cx.notify();
    });
  }

  toggleDark() {
    if (this.flipping) return;
    this.flipping = true;
    const dark = Boolean(settings().dark);
    (async () => {
      try {
        const path = (await exec("sh", ["-c", `readlink -f "${SETTINGS}"`])).stdout.trim();
        const text = await readTextFile(path);
        const next = { ...JSON.parse(text), appearance: dark ? "light" : "dark" };
        await writeTextFile(path, JSON.stringify(next, null, 2) + "\n", text);
        await exec("sh", ["-c", `touch -h "${SETTINGS}"`]);
      } catch {}
      this.flipping = false;
    })();
  }

  addProjectControl(t) {
    const list = [...(shared("machines.list") ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    if (!list.length) {
      return this.button("add-project", (c) => svg("assets/folder-plus-corner.svg").size(15).text_color(c), (_e, cx) => {
        this.hoverId = null;
        cx.notify();
        run("my-spaces.add");
      }).tooltip("Add project");
    }
    const trigger = div().id("add-project").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover))
      .on_hover((h, cx) => { if (h ? this.hoverId !== "add-project" : this.hoverId === "add-project") { this.hoverId = h ? "add-project" : null; cx.notify(); } })
      .tooltip("Add project")
      .child(svg("assets/folder-plus-corner.svg").size(15).text_color(this.hoverId === "add-project" || this.addOpen ? t.foreground : t.muted));
    const itemRow = (id, icon, label, action) => h_flex().id(id).h(30).px(8).gap(9).rounded(6).items_center().cursor_pointer()
      .text_color(t.foreground).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { this.addOpen = false; cx.notify(); action(); })
      .child(svg(icon).size(15).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(label));
    const menu = v_flex().id("add-project-menu").w(260).p(4).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_xl().text_size(13.5)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(itemRow("ap-local", "assets/folder.svg", "Local folder", () => run("my-spaces.add")))
      .children(list.map((m) => itemRow(`ap-${m.name}`, "mods/workspace-chrome/server.svg", `Remote folder: ${m.name}`, () => openOverlay({
        mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 214,
        props: {
          title: `Add folder on ${m.name}`,
          field: "Folder path",
          value: "~",
          hint: "Path on the remote server (for example ~/my-app or /srv/api).",
          confirm: "Add",
          shared: { key: "projects.addRemote", command: "my-spaces.add-remote", extra: { machine: m.name } },
        },
      }))));
    return Popover.new("add-project-pop")
      .anchor("top_left")
      .open(this.addOpen)
      .on_open_change((open, cx) => { this.addOpen = open; this.hoverId = null; cx.notify(); })
      .trigger(trigger)
      .content(menu);
  }

  button(id, icon, action) {
    const t = theme();
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover))
      .on_hover((h, cx) => { if (h ? this.hoverId !== id : this.hoverId === id) { this.hoverId = h ? id : null; cx.notify(); } })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(this.hoverId === id ? t.foreground : t.muted));
  }
  render() {
    const t = theme();
    const collapsed = narrow();
    return h_flex().size_full().bg(t.canvas).pl(collapsed ? 6 : 14).pr(10).gap(4).items_center().text_size(13.5)
      .when(window()?.platform === "macos" && !window()?.fullscreen && !collapsed, el => el.pl(76))
      .when(!collapsed, el => el.child(div().flex_1()))
      .when(!collapsed, el => el.child(this.addProjectControl(t)))
      .when(!collapsed, el => el.child(this.button("keep-awake", (c) => svg("assets/coffee.svg").size(15).text_color(this.awake ? (settings().dark ? t.ansi3 : t.accent) : c), (_e, cx) => this.toggleAwake(cx))
        .tooltip(this.awake ? "Keep awake: on" : "Keep awake")))
      .when(!collapsed, el => el.child(this.button("dark-mode", (c) => svg(settings().dark ? "assets/sun.svg" : "assets/moon.svg").size(15).text_color(c), () => this.toggleDark())
        .tooltip(settings().dark ? "Light mode" : "Dark mode")))
      .when(!collapsed, el => el.child(this.button("settings", (c) => svg("assets/settings.svg").size(15).text_color(c), (_e, cx) => {
        this.hoverId = null;
        cx.notify();
        run("app.settings");
      }).relative()
        .when(Boolean(updates().app.ready), el => el.child(div().size(6).rounded_full().bg(t.accent).absolute().top(4).right(4)))))
      // On the macOS rail the traffic lights fill the row; the agents list's » unfolds it.
      .when(!(collapsed && window()?.platform === "macos"), el => el.child(this.button("sidebar-toggle", (c) => svg(collapsed ? "assets/panel-left-open.svg" : "assets/panel-left-close.svg").size(15).text_color(c), (_e, cx) => {
        this.hoverId = null;
        cx.notify();
        toggleSidebar();
      })));
  }
}
