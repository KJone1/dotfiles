import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme, run, props, window, shared, setShared, updates, layout, settings, readTextFile, writeTextFile, spaces, panes, focused, openOverlay } from "herdr";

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

const DIFF_TAB = "Git Diff", DIFF_ROOT = "my-diff.root", DIFF_HEADER = "my-diff.header";

function setDiffRoot(tab, folder) {
  const all = shared(DIFF_ROOT) ?? {};
  if (all[tab] !== folder) setShared(DIFF_ROOT, { ...all, [tab]: folder });
}

const within = (folder, path) => folder === path || folder.startsWith(path + "/");

// The root to write for a click in `folder`, or null when the tab already shows it. A worktree nested in the shown repo wins over the repo.
function diffTarget(folder, header) {
  const tree = (header?.worktrees ?? []).filter((w) => within(folder, w.path)).sort((a, b) => b.path.length - a.path.length)[0];
  if (tree) return tree.path === header.root ? null : tree.path;
  return header?.root && within(folder, header.root) ? null : folder;
}

function clickedFolder(space) {
  const f = focused();
  const p = f?.pane && panes().find((x) => x.pane === f.pane);
  if (p?.mod) return null;
  return f?.cwd || p?.cwd || space?.folder || null;
}

function openDiffTab() {
  run("layout.select", { stack: "work-stack", child: "main" });
  const space = spaces().find((s) => s.active);
  const folder = clickedFolder(space);
  const diffTabs = new Set(panes().filter((p) => p.mod === "my-diff").map((p) => p.tab));
  const existing = space?.tabs.find((t) => diffTabs.has(t.id));
  if (existing) {
    const target = folder && diffTarget(folder, shared(DIFF_HEADER)?.[existing.id]);
    if (target) setDiffRoot(existing.id, target);
    run("tab.select", { id: existing.id });
    return;
  }
  run("tab.new", { mod: "my-diff", name: DIFF_TAB, space: space?.id ?? null, props: { folder } });
}

export default class WorkspaceChrome extends View {
  init(_props, cx) {
    this.awake = null;
    this.busy = false;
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
      .when(!collapsed, el => el.child(this.button("add-project", (c) => svg("assets/folder-plus-corner.svg").size(15).text_color(c), (_e, cx) => {
        this.hoverId = null;
        cx.notify();
        if ((shared("machines.list") ?? []).length) openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 280, height: 260, props: { tab: "add-project" } });
        else run("my-spaces.add");
      })
        .tooltip("Add project")))
      .when(!collapsed, el => el.child(this.button("keep-awake", (c) => svg("assets/coffee.svg").size(15).text_color(this.awake ? (settings().dark ? t.ansi3 : t.accent) : c), (_e, cx) => this.toggleAwake(cx))
        .tooltip(this.awake ? "Keep awake: on" : "Keep awake")))
      .when(!collapsed, el => el.child(this.button("git-diff", (c) => svg("assets/git-compare-thin.svg").size(15).text_color(c), openDiffTab)
        .tooltip(DIFF_TAB)))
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
