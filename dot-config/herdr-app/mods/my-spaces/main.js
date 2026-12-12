// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch. A space's tabs are nested under it, foldable, with a red
// mark on one that needs you. Click to switch, right-click for its menu, drag to reorder.

import * as fs from "fs/promises";
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Popover } from "gpui-base";
import { agents, terminals, focused, setAgentOrder, spaces, machines, panes, run, openOverlay, exec, hc, home, theme, shared, setShared, watchFolder, window, layout, pickFolder, writeTextFile, notify, nextCommand } from "herdr";

const PROJECTS_FILE = ".config/herdr-app/projects.json";
const trimmed = (path) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
const expand = (folder) => trimmed(folder.replace(/^~(?=\/|$)/, home()));
const projectKey = (machine, folder) => JSON.stringify([machine ?? null, folder]);
function normalizeHex(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toLowerCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(s)) return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  return null;
}
const parseProjects = (data) => (Array.isArray(data?.projects) ? data.projects : [])
  .filter((p) => typeof p?.name === "string" && typeof p?.folder === "string")
  .map((p) => {
    const machine = typeof p?.machine === "string" && p.machine ? p.machine : null;
    const color = normalizeHex(p?.color);
    return { name: p.name, folder: machine ? trimmed(p.folder) : expand(p.folder), machine, ...(color ? { color } : {}) };
  });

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

function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);

function renameDialog(name, args, value, title) {
  openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title, value, command: { name, args } } });
}
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const railDivider = (t) => h_flex().h(11).flex_none().justify_center().items_center().child(div().h(1).w(20).bg(t.border));
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// One shell probe per machine avoids a process fork per folder.
const GIT_SCAN = `for d; do (
  [ -n "$d" ] && cd -- "$d" 2>/dev/null || { printf '0\\0cd failed\\0\\0\\0'; exit 0; }
  if top=$(git --no-optional-locks rev-parse --path-format=absolute --show-toplevel 2>/dev/null) &&
     common=$(git --no-optional-locks rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
    branch=$(git --no-optional-locks symbolic-ref -q HEAD 2>/dev/null)
    printf '1\\0%s\\0%s\\0%s\\0' "$top" "$common" "$branch"
  else
    err=$(LC_ALL=C git --no-optional-locks rev-parse --git-dir 2>&1 >/dev/null)
    printf '0\\0%s\\0\\0\\0' "$err"
  fi
); done`;

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
function spaceColor(id) {
  const color = (shared("space.colors") ?? {})[id] ?? "ansi6";
  return color.startsWith("#") ? color : (MARK[color] ?? null);
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

const TAB_X = 24;
const TREE_TAB_X = 43;
const TAB_PAD = 8;
const AGENT_ROW = 28;
const tabX = (tree) => (tree ? TREE_TAB_X : TAB_X);
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const rank = (s) => RANK[s] ?? 0;
const mostUrgent = (list) => list.reduce((m, s) => (rank(s) > rank(m) ? s : m), null);
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function liveTitle(lead) {
  if (!lead?.program?.agent) return null;
  const prog = lead.program.name;
  const live = clean(lead.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return telling ? live : null;
}

function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  return ((tab.name === prog || !tab.named) && liveTitle(lead)) || base;
}

const paneLabel = (pane, tab, n) => pane.name || (tab.named ? `${tab.name} ${n}` : liveTitle(pane) || pane.program?.name || "Terminal");

function programIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function projectIcon(color, open, remote = false, online = false, t = null) {
  const folder = svg(open ? "assets/folder-open.svg" : "assets/folder.svg").size(18).flex_none().text_color(color);
  if (!remote) return folder;
  return div().relative().size(18).flex_none()
    .child(folder)
    .child(div().absolute().top(0).left(0).size(18).flex().items_center().justify_center()
      .child(svg(open ? "assets/folder-open-dot-pip.svg" : "assets/folder-dot-pip.svg").size(18).text_color(online ? "#22c55e" : t.dim)));
}

// Blocked mark and fold control adapted from kanso-spaces (jlopezlira/herdr-kanso, Apache-2.0).
function stateMark(t, status) {
  if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
  if (status === "blocked") return svg("assets/flag.svg").size(16).flex_none().text_color(t.blocked);
  if (status === "done") return svg("assets/check.svg").size(12).mx(1).flex_none().text_color(t.done);
  return div().size(7).mx(3).flex_none().rounded(4).bg(t.dim + "00");
}

function leadMark(t, status, pic, size) {
  const shown = status === "working" || status === "blocked" || status === "done" ? stateMark(t, status) : pic;
  return shown ? h_flex().w(size).flex_none().justify_center().child(shown) : null;
}

function foldControl(id, statuses, count, open, onToggle, t) {
  const top = mostUrgent(statuses);
  return h_flex().id(`fold-${id}`).flex_none().h(20).px(3).gap(4).items_center().rounded(6)
    .text_size(11).text_color(t.dim).cursor_pointer()
    .hover((s) => s.text_color(t.foreground))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_up("left", (_e, cx) => { cx.stop_propagation(); onToggle(cx); })
    .when(!open, (el) => el
      .when(Boolean(top) && top !== "idle", (el) => el.child(stateMark(t, top)))
      .child(div().child(String(count))))
    .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none());
}

function shell(id, x, active, t) {
  return v_flex().id(`shell-${id}`).flex_none().ml(x).rounded(8).border_1()
    .border_color(active ? t.dim + "80" : "#00000000")
    .when(active, (el) => el.bg(t.selected))
    .when(!active, (el) => el.hover((s) => s.bg(t.hover)));
}

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, branch, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.dragItem = null;
    this.overItem = null;
    this.visibleOrder = [];
    this.savingProjects = false;
    this.projectsDirty = false;
    this.dragTab = null;
    this.dragSpace = null;
    this.overTab = null;
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    try { this.closed = new Set(JSON.parse(localStorage.getItem("agents.folded") ?? "[]")); } catch { this.closed = new Set(); }
    try {
      const saved = JSON.parse(localStorage.getItem("projects.order") ?? "[]");
      this.itemOrder = Array.isArray(saved) ? saved.filter((k) => typeof k === "string") : [];
    } catch { this.itemOrder = []; }
    this.byProject = new Map();
    this.kids = new Map();
    this.listed = new Map();
    this.order = [];
    this.projects = [];
    this.places = new Map();
    this.hoverSpace = null;
    this.hoverGear = null;
    this.hoverPlus = null;
    this.openMenu = null;
    this.loadProjects(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "rename-tab" || command === "rename-space") { this.renameActive(command); continue; }
        if (command === "add") { this.addProject(cx); continue; }
        if (command === "add-remote") {
          const req = shared("projects.addRemote");
          setShared("projects.addRemote", null);
          if (req && typeof req.machine === "string") await this.addRemoteProject(req.machine, req.value ?? "", cx);
          continue;
        }
        if (command === "rename-project") {
          const req = shared("projects.rename");
          setShared("projects.rename", null);
          if (req && typeof req === "object") await this.renameProject(req, cx);
          continue;
        }
        if (command === "color-project") {
          const req = shared("projects.color");
          setShared("projects.color", null);
          if (req && typeof req === "object") await this.colorProject(req, cx);
          continue;
        }
        if (command !== "remove") continue;
        const target = shared("projects.remove");
        setShared("projects.remove", null);
        if (typeof target === "string" || (target && typeof target.folder === "string")) await this.removeProject(target, cx);
      }
    });
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    cx.timer.every(60000, cx => this.loadProjects(cx));
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
  }

  renameActive(command) {
    const space = spaces().find((s) => s.active);
    if (!space) return;
    if (command === "rename-space") {
      return openOverlay({
        mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192,
        props: {
          title: "Rename project",
          value: space.named ? space.name : "",
          shared: { key: "projects.rename", command: "my-spaces.rename-project", extra: { id: space.id, folder: this.places.get(space.id) || space.folder, machine: space.machine ?? null } },
        },
      });
    }
    const tab = (space.tabs ?? []).find((x) => x.active);
    if (tab) renameDialog("tab.rename", { id: tab.id }, tab.named ? tab.name : "", "Rename tab");
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo.
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
          setShared("machines.list", this.machines);
        }
      } catch {}
      cx.notify();
    });
  }

  isOnline(machine) {
    if (!machine) return true;
    return this.machines.find((k) => k.name === machine)?.state === "connected";
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const batch = [...this.pending];
        this.pending.clear();
        const byMachine = new Map();
        for (const key of batch) {
          const [on] = JSON.parse(key);
          let list = byMachine.get(on);
          if (!list) byMachine.set(on, (list = []));
          list.push(key);
        }
        await Promise.all([...byMachine.entries()].map(([on, list]) => this.checkMachine(on, list, cx)));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // All pending places on one machine in one shell call: branch and repo.
  async checkMachine(on, keys, cx) {
    const now = Date.now();
    const parsed = keys.map((key) => [key, JSON.parse(key)[1]]);
    for (const [key] of parsed) {
      this.checked[key] = now;
      this.unsure.delete(key);
    }
    try {
      const res = await exec("sh", ["-c", GIT_SCAN, "sh", ...parsed.map(([, cwd]) => cwd)], { on });
      if (res.code !== 0) throw new Error(res.stderr || "git scan failed");
      const out = res.stdout.split("\0");
      parsed.forEach(([key], i) => {
        const ok = out[4 * i] === "1";
        if (!ok) {
          // Only git's own "no" is remembered as no repo; anything else is asked again.
          if (!/not a git repository/i.test(out[4 * i + 1] ?? "")) {
            this.unsure.add(key);
            this.git[key] ??= null;
          } else this.git[key] = null;
          return;
        }
        // The repo's own .git folder names it; a worktree's top differs from it.
        const top = out[4 * i + 1], repo = out[4 * i + 2], ref = out[4 * i + 3];
        const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
        this.git[key] = {
          name,
          branch: ref ? ref.trim().replace(/^refs\/heads\//, "") : "(detached)",
          repo: JSON.stringify([on, repo]),
          linked: repo !== `${top}/.git`,
        };
        if (!on) this.watch(repo, cx);
      });
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      for (const [key] of parsed) {
        this.git[key] ??= null;
        this.unsure.add(key);
      }
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 200, height: 130, props: { tab: "space", target: { id: w.id, color: spaceColor(w.id) } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  spaceProjectKey(w, savedKeys) {
    const m = w.machine ?? null;
    for (const f of [this.places.get(w.id), w.folder ? trimmed(w.folder) : ""]) {
      if (!f) continue;
      const k = projectKey(m, f);
      if (savedKeys.has(k)) return k;
    }
    return null;
  }

  combinedEntries(rows) {
    const savedKeys = new Set(this.projects.map((p) => projectKey(p.machine, p.folder)));
    const claimed = new Set();
    const openEntries = [];
    for (const r of rows) {
      if (r.tree && openEntries.length) {
        openEntries[openEntries.length - 1].kids.push(r);
        continue;
      }
      const pk = this.spaceProjectKey(r.w, savedKeys);
      const key = pk && !claimed.has(pk) ? pk : `space:${r.w.id}`;
      if (pk && key === pk) claimed.add(pk);
      openEntries.push({ kind: "open", row: r, kids: [], key });
    }
    const closedEntries = this.closedProjects().map((p) => ({ kind: "closed", project: p, key: projectKey(p.machine, p.folder) }));
    const rank = new Map(this.itemOrder.map((k, i) => [k, i]));
    return [...openEntries, ...closedEntries]
      .map((e, idx) => ({ e, idx, r: rank.get(e.key) ?? Infinity }))
      .sort((a, b) => a.r - b.r || a.idx - b.idx)
      .map((x) => x.e);
  }

  grouped(t, collapsed) {
    const rows = this.ordered();
    const entries = this.combinedEntries(rows);
    this.visibleOrder = entries.map((e) => e.key);
    this.order = [];
    this.activeAt = -1;
    const loading = machines().some((k) => k.layout === "loading")
      || spaces().some((s) => !this.shown.has(s.id));
    if (loading && !entries.length) {
      return [h_flex().id("machine-loading-local").h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…")];
    }
    if (collapsed) {
      const openRows = entries.filter((e) => e.kind === "open").flatMap((e) => [e.row, ...e.kids]);
      this.activeAt = openRows.findIndex((r) => r.w.active);
      return openRows.map((r, idx) => {
        this.order.push(...(this.byProject.get(r.w.id) ?? []).flatMap((e) => e.agents.map((a) => a.address)));
        return this.compact({ ...r, i: idx }, t);
      });
    }
    const out = [];
    for (const e of entries) {
      if (e.kind === "closed") {
        out.push(this.closedRow(e.project, e.key, t));
        continue;
      }
      for (const r of [e.row, ...e.kids]) {
        if (r.w.active) this.activeAt = out.length;
        this.order.push(...(this.byProject.get(r.w.id) ?? []).flatMap((item) => item.agents.map((a) => a.address)));
        out.push(this.row(r, t, r.tree ? null : e.key));
      }
    }
    return out;
  }

  moveItem(fromKey, toKey, cx) {
    const entries = this.combinedEntries(this.ordered());
    const keys = entries.map((e) => e.key);
    const from = keys.indexOf(fromKey);
    const to = keys.indexOf(toKey);
    if (from === -1 || to === -1 || from === to) return;
    const moved = entries.splice(from, 1)[0];
    entries.splice(to, 0, moved);
    const nextKeys = entries.map((e) => e.key);
    const savedKeys = new Set(this.projects.map((p) => projectKey(p.machine, p.folder)));
    const hiddenSaved = this.itemOrder.filter((k) => savedKeys.has(k) && !nextKeys.includes(k));
    this.itemOrder = [...nextKeys, ...hiddenSaved];
    localStorage.setItem("projects.order", JSON.stringify(this.itemOrder));
    const rank = new Map(this.itemOrder.map((k, i) => [k, i]));
    this.projects = this.projects
      .map((p, idx) => ({ p, idx, r: rank.get(projectKey(p.machine, p.folder)) ?? Infinity }))
      .sort((a, b) => a.r - b.r || a.idx - b.idx)
      .map((x) => x.p);
    this.persistProjectsOrder(cx);
    this.syncOpenSpaces(entries);
  }

  syncOpenSpaces(entries) {
    const sp = spaces();
    const order = sp.map((w) => w.id);
    const desiredByMachine = new Map();
    for (const e of entries) {
      if (e.kind !== "open") continue;
      const m = e.row.w.machine ?? null;
      if (!desiredByMachine.has(m)) desiredByMachine.set(m, []);
      desiredByMachine.get(m).push(e.row.w.id, ...e.kids.map((k) => k.w.id));
    }
    const target = [...order];
    for (const [m, ids] of desiredByMachine) {
      const wanted = new Set(ids);
      const slots = [];
      for (let i = 0; i < sp.length; i++) {
        if ((sp[i].machine ?? null) === m && wanted.has(sp[i].id)) slots.push(i);
      }
      if (slots.length !== ids.length) continue;
      for (let i = 0; i < slots.length; i++) target[slots[i]] = ids[i];
    }
    for (let i = 0; i < target.length; i++) {
      const from = order.indexOf(target[i]);
      if (from === -1 || from === i) continue;
      run("space.move", { id: target[i], index: i + 1 });
      order.splice(i, 0, order.splice(from, 1)[0]);
    }
  }

  persistProjectsOrder(cx) {
    this.projectsDirty = true;
    if (this.savingProjects) return;
    this.savingProjects = true;
    cx.spawn(async (cx) => {
      while (this.projectsDirty) {
        this.projectsDirty = false;
        await this.writeProjectsOrder();
      }
      this.savingProjects = false;
      cx.notify();
    });
  }

  async writeProjectsOrder() {
    const path = `${home()}/${PROJECTS_FILE}`;
    const text = await fs.readFile(path, "utf8").catch(() => null);
    if (!text) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (!Array.isArray(data.projects)) return;
    const rank = new Map(this.itemOrder.map((k, i) => [k, i]));
    const keyOf = (p) => {
      if (typeof p?.folder !== "string") return null;
      const m = typeof p?.machine === "string" && p.machine ? p.machine : null;
      return projectKey(m, m ? trimmed(p.folder) : expand(p.folder));
    };
    const sorted = data.projects
      .map((p, idx) => ({ p, idx, r: rank.get(keyOf(p)) ?? Infinity }))
      .sort((a, b) => a.r - b.r || a.idx - b.idx)
      .map((x) => x.p);
    if (JSON.stringify(sorted) === JSON.stringify(data.projects)) return;
    const next = { ...data, projects: sorted };
    try {
      await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, text);
    } catch (e) {
      notify({ title: "Could not save projects.json", body: String(e?.message ?? e), level: "error" });
      return;
    }
    this.projects = parseProjects(next);
  }

  loadProjects(cx) {
    cx.spawn(async (cx) => {
      if (this.savingProjects || this.projectsDirty) return;
      let list = [];
      try {
        list = parseProjects(JSON.parse(await fs.readFile(`${home()}/${PROJECTS_FILE}`, "utf8")));
      } catch {}
      if (this.savingProjects || this.projectsDirty) return;
      if (JSON.stringify(list) === JSON.stringify(this.projects)) return;
      this.projects = list;
      cx.notify();
    });
  }

  addProject(cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "Add" }).catch(() => null);
      if (!folder) return;
      await this.saveProject({ name: base(trimmed(folder)) || trimmed(folder), folder: trimmed(folder), machine: null }, cx);
    });
  }

  async addRemoteProject(machine, rawFolder, cx) {
    let dir = trimmed((rawFolder ?? "").trim() || "~");
    let remoteHome = null;
    if (dir === "~" || dir.startsWith("~/")) {
      const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine }).catch(() => null);
      if (r?.code === 0 && r.stdout.trim()) {
        remoteHome = trimmed(r.stdout.trim());
        dir = dir === "~" ? remoteHome : trimmed(`${remoteHome}${dir.slice(1)}`);
      }
    }
    const name = dir === remoteHome || dir === "~" ? "~" : base(dir) || dir;
    await this.saveProject({ name, folder: dir, machine }, cx);
  }

  async saveProject({ name, folder, machine }, cx) {
    const path = `${home()}/${PROJECTS_FILE}`;
    const text = await fs.readFile(path, "utf8").catch(() => null);
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      notify({ title: "projects.json is not valid JSON", body: "Fix the file, then add the project again.", level: "error" });
      return;
    }
    const key = projectKey(machine, folder);
    if (parseProjects(data).some((p) => projectKey(p.machine, p.folder) === key)) {
      notify({ title: `${name} is already a project`, level: "info", timeout: 4000 });
      return;
    }
    const entry = machine ? { name, folder, machine } : { name, folder };
    const next = { ...data, projects: [...(Array.isArray(data.projects) ? data.projects : []), entry] };
    try {
      await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, text);
    } catch (e) {
      notify({ title: "Could not save projects.json", body: String(e?.message ?? e), level: "error" });
      return;
    }
    this.projects = parseProjects(next);
    cx.notify();
  }

  async renameProject(req, cx) {
    const value = typeof req.value === "string" ? req.value.trim() : "";
    const space = req.id ? spaces().find((s) => s.id === req.id) : null;
    if (req.id) run("space.rename", { id: req.id, name: value });
    const machine = req.machine ?? space?.machine ?? null;
    const norm = (f) => (machine ? trimmed(f) : expand(f));
    const candidates = new Set([req.folder, space ? this.places.get(space.id) : null, space?.folder].filter(Boolean).map((f) => projectKey(machine, norm(f))));
    if (!candidates.size) return;
    const path = `${home()}/${PROJECTS_FILE}`;
    const text = await fs.readFile(path, "utf8").catch(() => null);
    if (!text) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      notify({ title: "projects.json is not valid JSON", body: "Fix the file, then rename the project again.", level: "error" });
      return;
    }
    const list = Array.isArray(data.projects) ? data.projects : [];
    let changed = false;
    const projects = list.map((p) => {
      if (typeof p?.folder !== "string") return p;
      const m = typeof p?.machine === "string" && p.machine ? p.machine : null;
      const f = m ? trimmed(p.folder) : expand(p.folder);
      if (!candidates.has(projectKey(m, f))) return p;
      changed = true;
      const fallback = !m && f === home() ? "~" : base(f) || f;
      return { ...p, name: value || fallback };
    });
    if (!changed) return;
    const next = { ...data, projects };
    try {
      await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, text);
    } catch (e) {
      notify({ title: "Could not save projects.json", body: String(e?.message ?? e), level: "error" });
      return;
    }
    this.projects = parseProjects(next);
    cx.notify();
  }

  async colorProject(req, cx) {
    const raw = typeof req.value === "string" ? req.value.trim() : "";
    const hex = raw ? normalizeHex(raw) : null;
    if (raw && !hex) {
      notify({ title: "Invalid hex color", body: "Use a hex color like #ff6b6b or leave empty to reset.", level: "error" });
      return;
    }
    const space = req.id ? spaces().find((s) => s.id === req.id) : null;
    const applyColor = () => {
      if (!req.id) return;
      const colors = { ...(shared("space.colors") ?? {}) };
      if (hex) colors[req.id] = hex;
      else delete colors[req.id];
      setShared("space.colors", colors);
    };
    const machine = req.machine ?? space?.machine ?? null;
    const norm = (f) => (machine ? trimmed(f) : expand(f));
    const folders = [req.folder, space ? this.places.get(space.id) : null, space?.folder].filter(Boolean).map(norm);
    const candidates = new Set(folders.map((f) => projectKey(machine, f)));
    if (!candidates.size) { applyColor(); cx.notify(); return; }
    const path = `${home()}/${PROJECTS_FILE}`;
    const text = await fs.readFile(path, "utf8").catch(() => null);
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      notify({ title: "projects.json is not valid JSON", body: "Fix the file, then change the color again.", level: "error" });
      return;
    }
    const list = Array.isArray(data.projects) ? data.projects : [];
    let matched = false;
    let changed = false;
    const projects = list.map((p) => {
      if (typeof p?.folder !== "string") return p;
      const m = typeof p?.machine === "string" && p.machine ? p.machine : null;
      const f = m ? trimmed(p.folder) : expand(p.folder);
      if (!candidates.has(projectKey(m, f))) return p;
      matched = true;
      if (hex) {
        if (p.color === hex) return p;
        changed = true;
        return { ...p, color: hex };
      }
      if (!("color" in p)) return p;
      changed = true;
      const { color: _drop, ...rest } = p;
      return rest;
    });
    if (!matched && hex) {
      const folder = folders[0];
      const name = space?.name || (!machine && folder === home() ? "~" : base(folder) || folder);
      projects.push(machine ? { name, folder, machine, color: hex } : { name, folder, color: hex });
      changed = true;
    }
    if (changed) {
      const next = { ...data, projects };
      try {
        await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, text);
      } catch (e) {
        notify({ title: "Could not save projects.json", body: String(e?.message ?? e), level: "error" });
        return;
      }
      this.projects = parseProjects(next);
    }
    applyColor();
    cx.notify();
  }

  async removeProject(target, cx) {
    const folder = typeof target === "string" ? target : target.folder;
    const machine = typeof target === "string" ? null : (target.machine ?? null);
    const path = `${home()}/${PROJECTS_FILE}`;
    const text = await fs.readFile(path, "utf8").catch(() => null);
    if (!text) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      notify({ title: "projects.json is not valid JSON", body: "Fix the file, then remove the project again.", level: "error" });
      return;
    }
    const list = Array.isArray(data.projects) ? data.projects : [];
    const key = projectKey(machine, folder);
    const next = {
      ...data,
      projects: list.filter((p) => {
        if (typeof p?.folder !== "string") return true;
        const m = typeof p?.machine === "string" && p.machine ? p.machine : null;
        return projectKey(m, m ? trimmed(p.folder) : expand(p.folder)) !== key;
      }),
    };
    try {
      await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, text);
    } catch (e) {
      notify({ title: "Could not save projects.json", body: String(e?.message ?? e), level: "error" });
      return;
    }
    this.projects = parseProjects(next);
    if (this.itemOrder.includes(key)) {
      this.itemOrder = this.itemOrder.filter((k) => k !== key);
      localStorage.setItem("projects.order", JSON.stringify(this.itemOrder));
    }
    cx.notify();
  }

  closedProjects() {
    const open = new Set(spaces().flatMap((s) => {
      const m = s.machine ?? null;
      return [this.places.get(s.id), s.folder ? trimmed(s.folder) : ""].filter(Boolean).map((f) => projectKey(m, f));
    }));
    return this.projects.filter((p) => !open.has(projectKey(p.machine, p.folder)));
  }

  hovering(id, cx, on) {
    if (on ? this.hoverSpace === id : this.hoverSpace !== id) return;
    this.hoverSpace = on ? id : null;
    cx.notify();
  }

  hoverIcon(id, hovered, cx) {
    if (hovered ? this.hoverGear !== id : this.hoverGear === id) {
      this.hoverGear = hovered ? id : null;
      cx.notify();
    }
  }

  sessionTarget(w) {
    const m = w.machine ?? null;
    const saved = this.projects.find((p) => p.machine === m && p.folder === this.places.get(w.id));
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? null);
    return { space: w.id, folder: saved?.folder ?? (w.folder || undefined), name: w.name, machine: m, color: fill };
  }

  showMain() {
    run("layout.select", { stack: "work-stack", child: "main" });
  }

  sessionMenu(target) {
    setShared("my-composer.target", { ...target, openId: Date.now() });
    run("layout.select", { stack: "work-stack", child: "composer" });
    run("my-composer.open");
  }

  plus(id, t, target) {
    return div().id(id).size(20).flex_none().rounded(6).flex().items_center().justify_center().text_color(t.dim)
      .hover(s => s.bg(t.input))
      .on_hover((h, cx) => { if (h ? this.hoverPlus !== id : this.hoverPlus === id) { this.hoverPlus = h ? id : null; cx.notify(); } })
      .tooltip("New session")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => {
        cx.stop_propagation();
        this.hoverPlus = null;
        cx.notify();
        this.sessionMenu(target);
      })
      .child(svg("assets/plus.svg").size(13).text_color(this.hoverPlus === id ? t.foreground : t.dim));
  }

  projectDrop(el, itemKey, t, onClick) {
    const dragFrom = this.dragItem === null ? -1 : this.visibleOrder.indexOf(this.dragItem);
    const myIndex = this.visibleOrder.indexOf(itemKey);
    return el
      .relative()
      .when(this.dragItem === itemKey && this.overItem !== itemKey, (el) => el.opacity(0.5))
      .when(this.dragItem !== null && this.overItem === itemKey && this.dragItem !== itemKey && dragFrom !== -1 && myIndex !== -1, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(dragFrom < myIndex, (line) => line.bottom(0))
          .when(dragFrom > myIndex, (line) => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.dragItem = itemKey;
        this.overItem = itemKey;
      })
      .on_mouse_move((_e, cx) => {
        if (this.dragItem !== null && this.overItem !== itemKey) {
          this.overItem = itemKey;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.dragItem;
        const over = this.overItem;
        this.dragItem = null;
        this.overItem = null;
        if (from !== null && over === itemKey && from !== itemKey) this.moveItem(from, itemKey, cx);
        else if (from === itemKey && onClick) onClick(cx);
        cx.notify();
      });
  }

  closedRow(p, itemKey, t) {
    const id = `project-${p.machine ?? "local"}-${p.folder}`;
    const remote = Boolean(p.machine);
    const online = this.isOnline(p.machine);
    return this.projectDrop(
      h_flex()
        .id(id)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(remote && !online, (el) => el.tooltip(`${p.machine} · offline`))
        .hover(s => s.bg(t.hover))
        .on_mouse_down("right", () => openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 200, height: 90, props: { tab: "closed-project", target: { folder: p.folder, machine: p.machine, name: p.name } } }))
        .child(projectIcon(t.dim, false, remote, online, t))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(p.name))
        .when(remote, (el) => el.child(div().flex_none().max_w(84).truncate().text_size(11.5).text_color(t.dim).child(p.machine)))
        .child(this.plus(`plus-${id}`, t, { folder: p.folder, name: p.name, machine: p.machine })),
      itemKey,
      t,
    );
  }

  chevron(key, open, t) {
    const id = `fold-${key}`;
    return div().id(id).size(20).flex_none().rounded(6).flex().items_center().justify_center().cursor_pointer()
      .on_hover((h, cx) => this.hoverIcon(id, h, cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => { cx.stop_propagation(); this.toggle(key, cx); })
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).text_color(this.hoverGear === id ? t.foreground : t.dim));
  }

  toggle(id, cx) {
    this.closed.has(id) ? this.closed.delete(id) : this.closed.add(id);
    localStorage.setItem("agents.folded", JSON.stringify([...this.closed]));
    cx.notify();
  }

  tree(byParent, addr, depth = 1, seen = new Set()) {
    if (seen.has(addr)) return [];
    seen.add(addr);
    return (byParent.get(addr) ?? [])
      .flatMap((k) => [{ t: k, depth }, ...this.tree(byParent, k.address, depth + 1, seen)]);
  }

  prepare(sp) {
    const list = agents();
    const all = terminals();
    const byParent = new Map();
    for (const k of all) {
      if (k.state !== "live" || !k.parent) continue;
      let kids = byParent.get(k.parent);
      if (!kids) byParent.set(k.parent, (kids = []));
      kids.push(k);
    }
    this.focusedAgent = focused()?.agent;
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.kids = new Map(list.map((a) => [a.address, this.tree(byParent, a.address)]));
    const nested = new Set([...this.kids.values()].flatMap((subs) => subs.map((s) => s.t.address)));
    const orchestrators = new Set(all.filter((x) => x.labels?.icon === "workflow").map((x) => x.address));
    const ps = panes().map((p) => orchestrators.has(p.terminal) ? { ...p, program: { ...p.program, icon: "assets/orchestrator.svg", tint: true } } : p);
    const leads = leadPanes(ps);
    this.places = new Map(sp.map((s) => [s.id, trimmed(place(s, ps) ?? "")]));
    this.byProject = new Map(sp.map((s) => [s.id, (s.tabs ?? []).map((tab) => {
      const lead = leads.get(tab.id);
      const members = list.filter((a) => a.tab === tab.id && !nested.has(a.address));
      const rows = ps.filter((p) => p.tab === tab.id && p.terminal && !nested.has(p.terminal)).map((pane) => {
        const agent = members.find((a) => a.pane === pane.pane);
        return { pane, subs: agent ? this.kids.get(agent.address) ?? [] : [] };
      });
      return { tab, name: label(tab, lead), program: lead?.program, agents: members, subs: members.flatMap((a) => this.kids.get(a.address) ?? []), rows };
    })]));
  }

  kidRow(t, s, indent) {
    const k = s.t;
    const lead = leadMark(t, kidStatus(k, this.listed), programIcon(k.program, 14, t.foreground), 14);
    const on = k.address === this.focusedAgent;
    const id = `sub-${k.address}`;
    const menu = () => this.subMenu(k);
    return h_flex()
      .id(id)
      .pl(indent + 25 + 22 * (s.depth - 1))
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .items_center()
      .text_size(12.5)
      .on_hover((h, cx) => { if (!h) this.hoverGear = null; this.hovering(id, cx, h); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); menu(); })
      .on_click(() => {
        if (this.listed.has(k.address)) {
          this.showMain();
          run("pane.focus", { terminal: k.address });
        } else {
          openOverlay({ kind: "dialog", frame: "none", width: 0.9, height: 0.9, layout: { type: "column", radius: 18, background: "canvas", padding: 8, children: [{ type: "column", radius: 10, background: "background", border: { width: 1, color: "border" }, padding: 6, children: [{ type: "block", content: { terminal: k.address } }] }] } });
        }
      })
      .when(Boolean(lead), (el) => el.child(div().mr(8).child(lead)))
      .child(div().flex_1().min_w(0).truncate().text_color(this.hoverSpace === id ? t.accent : on ? t.foreground : t.muted).child(k.labels?.alias || k.name || k.template || k.program?.name || k.address))
      .when(this.hoverSpace === id || this.openMenu === `sub:${k.address}`, (el) => el.child(this.gearPopover(`sub:${k.address}`, "Sub-agent menu", [
        ["Rename", "mods/workspace-chrome/square-pen.svg", () => {
          const term = terminals().find((x) => x.address === k.address);
          openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename sub-agent", value: term?.labels?.alias ?? "", label: { terminal: k.address, key: "alias" } } });
        }],
        ["Close", "mods/workspace-chrome/x.svg", () => run("terminal.kill", { terminal: k.address })],
      ], t)));
  }

  subMenu(k) {
    openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 200, height: 90, props: { tab: "sub-agent", target: { terminal: k.address } } });
  }

  tabMenu(w, tab) {
    openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 200, height: 90, props: { tab: "tab", target: { id: tab.id, space: w.id } } });
  }

  paneMenu(p) {
    openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 240, height: 90, props: { tab: "pane-close", target: { pane: p.pane } } });
  }

  popoverMenu(menuId, items, t) {
    return v_flex().id(`pop-menu-${menuId}`).w(210).p(4).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_xl().text_size(13.5)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(items.map(([label, icon, act], i) => h_flex().id(`pm-${menuId}-${i}`).h(30).px(8).gap(9).rounded(6).items_center().cursor_pointer()
        .text_color(t.foreground).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.openMenu = null; this.hoverGear = null; cx.notify(); act(); })
        .child(svg(icon).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(label))));
  }

  gearPopover(menuId, tip, items, t) {
    const id = `gear-${menuId}`;
    const trigger = div().id(id).size(20).flex_none().rounded(6).flex().items_center().justify_center().cursor_pointer()
      .hover(s => s.bg(t.input))
      .on_hover((h, cx) => { if (h ? this.hoverGear !== id : this.hoverGear === id) { this.hoverGear = h ? id : null; cx.notify(); } })
      .tooltip(tip)
      .child(svg("mods/workspace-chrome/settings.svg").size(13).text_color(this.hoverGear === id || this.openMenu === menuId ? t.foreground : t.dim));
    return Popover.new(`pop-${menuId}`)
      .anchor("top_left")
      .open(this.openMenu === menuId)
      .on_open_change((open, cx) => {
        this.openMenu = open ? menuId : (this.openMenu === menuId ? null : this.openMenu);
        if (!open) this.hoverGear = null;
        cx.notify();
      })
      .trigger(trigger)
      .content(this.popoverMenu(menuId, items, t));
  }

  tabMenuItems(tab) {
    return [
      ["Rename tab", "mods/workspace-chrome/square-pen.svg", () => openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename tab", value: tab?.named ? tab.name : "", command: { name: "tab.rename", args: { id: tab.id } } } })],
      ["Close tab", "mods/workspace-chrome/x.svg", () => run("tab.close", { id: tab.id, confirmed: true })],
    ];
  }

  paneMenuItems(p) {
    return [
      ["Rename pane", "mods/workspace-chrome/square-pen.svg", () => openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename pane", value: p.name ?? "", command: { name: "pane.rename", args: { pane: p.pane } } } })],
      ["Close pane", "mods/workspace-chrome/x.svg", () => run("pane.close", { pane: p.pane })],
    ];
  }

  paneRow(w, tab, r, x, here, t, main, n) {
    const p = r.pane;
    const id = `pane-${p.pane}`;
    const menu = main ? () => this.tabMenu(w, tab) : () => this.paneMenu(p);
    const key = `pane:${p.pane}`;
    const open = !this.closed.has(key);
    const lead = leadMark(t, p.status, programIcon(p.program, 16, t.foreground), 16);
    const lit = (here && p.focused) || p.status === "blocked";
    const name = paneLabel(p, tab, n);
    const row = h_flex()
      .id(id)
      .pl(TAB_PAD)
      .pr(8)
      .h(AGENT_ROW)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(9)
      .when(p.status === "blocked" && !here, (el) => el.bg(t.blocked + "14"))
      .cursor_pointer()
      .on_hover((h, cx) => { if (!h) this.hoverGear = null; this.hovering(id, cx, h); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); menu(); })
      .on_click(() => {
        this.showMain();
        if (!w.active) run("space.select", { id: w.id });
        run("pane.focus", { pane: p.pane });
      })
      .when(Boolean(lead), (el) => el.child(lead))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(this.hoverSpace === id ? t.accent : lit ? t.foreground : t.muted).child(p.zoomed ? `${name} Z` : name))
      .when(this.hoverSpace === id || this.openMenu === (main ? `tab:${tab.id}` : `pane:${p.pane}`), (el) => el.child(
        this.gearPopover(main ? `tab:${tab.id}` : `pane:${p.pane}`, main ? "Tab menu" : "Pane menu", main ? this.tabMenuItems(tab) : this.paneMenuItems(p), t)
      ))
      .when(r.subs.length > 0, (el) => el.child(foldControl(key, r.subs.map((s) => kidStatus(s.t, this.listed)), r.subs.length, open, (cx) => this.toggle(key, cx), t)));
    return shell(id, x, here, t)
      .child(row)
      .children(open ? r.subs.map((s) => this.kidRow(t, s, TAB_PAD)) : []);
  }

  tabRow(w, item, x, t) {
    const { tab, subs } = item;
    const here = w.active && tab.active;
    if (item.rows.length > 1) return this.draggable(v_flex().id(`tab-group-${tab.id}`).flex_none().gap(2), w, tab, t).children(item.rows.map((r, i) => this.paneRow(w, tab, r, x, here, t, i === 0, i + 1)));
    const indent = TAB_PAD;
    const lead = leadMark(t, tab.status, programIcon(item.program, 16, t.foreground), 16);
    const id = `tab-${tab.id}`;
    const key = `tab:${tab.id}`;
    const open = !this.closed.has(key);
    const lit = here || tab.status === "blocked";
    const row = h_flex()
      .id(id)
      .relative()
      .pl(indent)
      .pr(8)
      .h(AGENT_ROW)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(9)
      .when(tab.status === "blocked" && !here, (el) => el.bg(t.blocked + "14"))
      .cursor_pointer()
      .on_hover((h, cx) => { if (!h) this.hoverGear = null; this.hovering(id, cx, h); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.tabMenu(w, tab); })
      .on_click(() => {
        this.showMain();
        if (!w.active) run("space.select", { id: w.id });
        run("tab.select", { id: tab.id });
      })
      .when(Boolean(lead), (el) => el.child(lead))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(this.hoverSpace === id ? t.accent : lit ? t.foreground : t.muted).child(tab.zoomed ? `${item.name} Z` : item.name))
      .when(this.hoverSpace === id || this.openMenu === `tab:${tab.id}`, (el) => el.child(
        this.gearPopover(`tab:${tab.id}`, "Tab menu", this.tabMenuItems(tab), t)
      ))
      .when(subs.length > 0, (el) => el.child(foldControl(key, subs.map((s) => kidStatus(s.t, this.listed)), subs.length, open, (cx) => this.toggle(key, cx), t)));
    return this.draggable(shell(id, x, here, t), w, tab, t)
      .child(row)
      .children(open ? subs.map((s) => this.kidRow(t, s, indent)) : []);
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, machine, t) {
    const raw = g?.branch ?? "";
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const branch = !raw || same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = !g || tree || same(g.name) ? "" : g.name;
    const where = [machine, repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)));
  }

  row({ w, i, g, tree }, t, itemKey = null) {
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const mine = this.byProject.get(w.id) ?? [];
    const key = `space:${w.id}`;
    const open = !this.closed.has(key);
    const remote = Boolean(w.machine);
    const online = this.isOnline(w.machine);
    const top = open ? null : mostUrgent(mine.flatMap(e => [e.tab.status, ...e.subs.map(s => kidStatus(s.t, this.listed))]));
    let head = v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(remote && !online, (el) => el.tooltip(`${w.machine} · offline`))
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("right", () => this.menu(w))
      .on_hover((on, cx) => { if (!on) this.hoverGear = null; this.hovering(w.id, cx, on); })
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(leadMark(t, top, svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim), 13)))
          .when(!tree, el => el.child(leadMark(t, top, projectIcon(fill, open, remote, online, t), 18)))
          .child(h_flex().flex_initial().min_w(SIDE_MIN).gap(4).items_center()
            .child(div().flex_initial().min_w(0).truncate().text_color(t.foreground).child(w.name))
            .when(mine.length > 0, el => el.child(this.chevron(key, open, t))))
          .child(g || w.machine ? this.gitTail(g, tree, w.name, w.machine, t) : div().flex_1())
          .child(this.plus(`plus-${w.id}`, t, this.sessionTarget(w))),
      );
    if (itemKey !== null) {
      head = this.projectDrop(head, itemKey, t, (cx) => { if (mine.length) this.toggle(key, cx); });
    } else {
      head = head
        .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
        .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
          div().absolute().left(0).right(0).h(2).bg(t.accent)
            .when(fromIndex < i, line => line.bottom(0))
            .when(fromIndex > i, line => line.top(0)),
        ))
        .on_mouse_down("left", () => {
          this.pressed = w.id;
          this.over = w.id;
        })
        .on_mouse_move((_e, cx) => {
          const sp = spaces(), ps = panes();
          const source = sp.find(s => s.id === this.pressed);
          const sg = source ? this.git[where(source, ps)] : null;
          const over = source && sg?.linked && g?.linked && sg.repo === g.repo ? w.id : null;
          if (this.pressed !== null && this.over !== over) {
            this.over = over;
            cx.notify();
          }
        })
        .on_mouse_up("left", (_e, cx) => {
          const from = this.pressed;
          const over = this.over;
          this.pressed = null;
          this.over = null;
          if (from !== null && over === w.id && from !== w.id) {
            const index = spaces().findIndex(s => s.id === w.id);
            if (index !== -1) run("space.move", { id: from, index: index + 1 });
          } else if (from === w.id && mine.length) this.toggle(key, cx);
          cx.notify();
        });
    }
    if (!mine.length || !open) return head;
    return v_flex().flex_none().gap(2).pb(4).child(head).children(mine.map((e) => this.tabRow(w, e, tabX(tree), t)));
  }

  draggable(el, w, tab, t) {
    const order = this.dragTab ? (spaces().find((s) => s.id === w.id)?.tabs ?? []).map((x) => x.id) : [];
    const landing = this.dragTab && this.overTab === tab.id && this.dragTab !== tab.id && order.includes(this.dragTab);
    const downward = order.indexOf(this.dragTab) < order.indexOf(tab.id);
    return el.relative()
      .when(this.dragTab === tab.id && this.overTab !== tab.id, (el) => el.opacity(0.5))
      .when(landing, (el) => el.child(div().absolute().left(2).right(2).h(2).bg(t.accent).when(downward, (line) => line.bottom(0)).when(!downward, (line) => line.top(0))))
      .on_mouse_down("left", () => {
        this.dragTab = tab.id;
        this.dragSpace = w.id;
        this.overTab = tab.id;
      })
      .on_mouse_move((_e, cx) => {
        const over = this.dragTab && this.dragSpace === w.id ? tab.id : null;
        if (this.dragTab && this.overTab !== over) {
          this.overTab = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.dragTab;
        const over = this.overTab;
        this.dragTab = null;
        this.dragSpace = null;
        this.overTab = null;
        if (from && over === tab.id && from !== tab.id) {
          const at = (spaces().find((s) => s.id === w.id)?.tabs ?? []).findIndex((x) => x.id === tab.id);
          if (at !== -1) run("tab.move", { id: from, index: at + 1 });
        }
        cx.notify();
      });
  }

  railIcon(w, id, program, status, here, tip, go, close, t, tab) {
    const railId = `rail-${id}`;
    const hovered = this.hoverSpace === railId;
    const pic = status === "working"
      ? svg("mods/workspace-chrome/spinner.svg").size(16).flex_none().text_color(t.working).spin(900)
      : status === "blocked"
        ? svg("assets/flag.svg").size(18).flex_none().text_color(t.blocked)
        : status === "done"
          ? svg("assets/check.svg").size(16).flex_none().text_color(t.done)
          : programIcon(program, 18, t.foreground) ?? svg("mods/workspace-chrome/terminal.svg").size(18).flex_none().text_color(t.foreground);
    const cell = div().id(railId).w(RAIL_CELL).h(30).flex_none().rounded(8).flex().items_center().justify_center()
      .border_1().border_color(here ? t.dim + "80" : "#00000000")
      .tooltip(tip)
      .cursor_pointer()
      .on_hover((h, cx) => this.hovering(railId, cx, h))
      .when(here, (el) => el.bg(t.selected))
      .when(!here, (el) => el.hover((s) => s.bg(t.hover)));
    return this.draggable(cell, w, tab, t)
      .on_click(() => {
        this.showMain();
        if (!w.active) run("space.select", { id: w.id });
        go();
      })
      .child(pic)
      .when(hovered, (el) => el.child(
        div().id(`rail-close-${id}`).size(14).flex_none().rounded_full().flex().items_center().justify_center()
          .text_color(t.muted)
          .hover((s) => s.bg(t.input).text_color(t.foreground))
          .absolute().top(-5).left(-5).cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.hoverSpace = null;
            close();
          })
          .child(svg("mods/workspace-chrome/x.svg").size(9))
      ));
  }

  compact({ w, i }, t) {
    const cells = (this.byProject.get(w.id) ?? []).flatMap((item) => {
      const { tab } = item;
      const here = w.active && tab.active;
      if (item.rows.length > 1) {
        return item.rows.map((r, i) => this.railIcon(w, `pane-${r.pane.pane}`, r.pane.program, r.pane.status, here && r.pane.focused, `${w.name} · ${paneLabel(r.pane, tab, i + 1)}`, () => run("pane.focus", { pane: r.pane.pane }), () => run("pane.close", { pane: r.pane.pane }), t, tab));
      }
      return [this.railIcon(w, `tab-${tab.id}`, item.program, tab.status, here, `${w.name} · ${item.name}`, () => run("tab.select", { id: tab.id }), () => run("tab.close", { id: tab.id, confirmed: true }), t, tab)];
    });
    return railCell(v_flex().flex_none().gap(2)
      .when(i > 0, (el) => el.child(railDivider(t)))
      .children(cells));
  }

  render(cx) {
    const t = theme();
    const collapsed = narrow();
    const todos = find(layout(), "todos");
    if (todos && (todos.hidden === true) !== collapsed) cx.timer.after(0, () => run(collapsed ? "layout.hide" : "layout.show", { id: "todos" }));
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    this.prepare(sp);
    const current = sp.find(p => p.active);
    const savedColors = new Map(this.projects.filter((p) => p.color).map((p) => [projectKey(p.machine, p.folder), p.color]));
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      const pk = this.spaceProjectKey(p, savedColors);
      if (pk) {
        const savedColor = savedColors.get(pk);
        if (kept[p.id] !== savedColor) {
          kept[p.id] = savedColor;
          changed = true;
        }
        continue;
      }
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c || v === MARK[c]).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const list = this.grouped(t, collapsed);
    setAgentOrder(this.order);
    // Bring the active space into view when it, or its place in the list, changes; a row already in view stays put.
    const active = sp.find(p => p.active)?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().size_full().min_h(0).rounded(10).border_1().border_color(t.border).bg(t.chrome).text_size(13)
      .when(collapsed, el => el.pt(6))
      .when(collapsed, el => el.child(h_flex().h(31).flex_none().items_center().justify_center()
        .child(div().id("expand").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover))
          .on_hover((h, cx) => this.hoverIcon("expand", h, cx)).tooltip("Expand sidebar").on_click((_e, cx) => { this.hoverGear = null; cx.notify(); toggleSidebar(); }).child(svg("assets/panel-left-open.svg").size(15).text_color(this.hoverGear === "expand" ? t.foreground : t.dim)))))
      .when(collapsed, el => el.child(h_flex().h(31).flex_none().items_center().justify_center()
        .child(!current && this.machines.length
          ? Popover.new("rail-add-project-pop")
            .anchor("top_left")
            .open(this.openMenu === "rail-add")
            .on_open_change((open, cx) => { this.openMenu = open ? "rail-add" : (this.openMenu === "rail-add" ? null : this.openMenu); this.hoverGear = null; cx.notify(); })
            .trigger(
              div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover))
                .on_hover((h, cx) => this.hoverIcon("space-new", h, cx))
                .tooltip("Add project")
                .child(svg("assets/folder-plus-corner.svg").size(14).text_color(this.hoverGear === "space-new" || this.openMenu === "rail-add" ? t.foreground : t.dim))
            )
            .content(this.popoverMenu("rail-add", [
              ["Local folder", "assets/folder.svg", () => this.addProject(cx)],
              ...[...this.machines].sort((a, b) => a.name.localeCompare(b.name)).map((m) => [
                `Remote folder: ${m.name}`, "mods/workspace-chrome/server.svg",
                () => openOverlay({
                  mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 214,
                  props: {
                    title: `Add folder on ${m.name}`,
                    field: "Folder path",
                    value: "~",
                    hint: "Path on the remote server (for example ~/my-app or /srv/api).",
                    confirm: "Add",
                    shared: { key: "projects.addRemote", command: "my-spaces.add-remote", extra: { machine: m.name } },
                  },
                }),
              ]),
            ], t))
          : div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover))
            .on_hover((h, cx) => this.hoverIcon("space-new", h, cx))
            .tooltip(current ? "New session" : "Add project")
            .on_click((_e, cx) => {
              this.hoverGear = null;
              cx.notify();
              current ? this.sessionMenu(this.sessionTarget(current)) : this.addProject(cx);
            })
            .child(svg(current ? "assets/plus.svg" : "assets/folder-plus-corner.svg").size(14).text_color(this.hoverGear === "space-new" ? t.foreground : t.dim)))))
      .when(collapsed, el => el.child(railDivider(t)))
      .child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pt(collapsed ? 5 : 8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; this.over = null; this.dragItem = null; this.overItem = null; this.dragTab = null; this.dragSpace = null; this.overTab = null; cx.notify(); })
        .children(list));
  }
}
