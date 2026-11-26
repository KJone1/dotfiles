// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch. A space's tabs are nested under it, foldable, with a red
// mark on one that needs you. Click to switch, right-click for its menu, drag to reorder.

import * as fs from "fs/promises";
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, focused, setAgentOrder, spaces, machines, panes, run, openOverlay, exec, hc, home, theme, shared, setShared, watchFolder, window, layout, pickFolder, writeTextFile, notify, nextCommand } from "herdr";

const PROJECTS_FILE = ".config/herdr-app/projects.json";
const trimmed = (path) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
const expand = (folder) => trimmed(folder.replace(/^~(?=\/|$)/, home()));
const parseProjects = (data) => (Array.isArray(data?.projects) ? data.projects : [])
  .filter((p) => typeof p?.name === "string" && typeof p?.folder === "string")
  .map((p) => ({ name: p.name, folder: expand(p.folder) }));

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
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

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
const DIFF_PROGRAM = { icon: "assets/git-compare-thin.svg", tint: true };
const diffTabIds = (ps) => new Set(ps.filter((p) => p.mod === "my-diff").map((p) => p.tab));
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

const projectIcon = (color, open) => svg(open ? "assets/folder-open.svg" : "assets/folder.svg").size(18).flex_none().text_color(color);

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
    this.byProject = new Map();
    this.kids = new Map();
    this.listed = new Map();
    this.order = [];
    this.projects = [];
    this.places = new Map();
    this.hoverSpace = null;
    this.hoverGear = null;
    this.loadProjects(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "rename-tab" || command === "rename-space") { this.renameActive(command); continue; }
        if (command === "add") { this.addProject(cx); continue; }
        if (command !== "remove") continue;
        const folder = shared("projects.remove");
        setShared("projects.remove", null);
        if (typeof folder === "string") await this.removeProject(folder, cx);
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
    if (command === "rename-space") return renameDialog("space.rename", { id: space.id }, space.named ? space.name : "", "Rename project");
    const tab = (space.tabs ?? []).find((x) => x.active);
    if (tab && !diffTabIds(panes()).has(tab.id)) renameDialog("tab.rename", { id: tab.id }, tab.named ? tab.name : "", "Rename tab");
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
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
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
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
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
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const branch = await exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on });
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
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
    openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 200, height: 150, props: { tab: "space", target: { id: w.id } } });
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

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed) {
    const rows = this.ordered();
    const closedRows = collapsed ? [] : this.closedProjects().map((p) => this.closedRow(p, t));
    this.order = [];
    const draw = (r) => {
      this.order.push(...(this.byProject.get(r.w.id) ?? []).flatMap((e) => e.agents.map((a) => a.address)));
      return collapsed ? this.compact(r, t) : this.row(r, t);
    };
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) return [loadingRow(null)];
      this.activeAt = rows.findIndex(r => r.w.active);
      return [...rows.map(draw), ...closedRows];
    }
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New project on ${m ?? "this computer"}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg("assets/plus.svg").size(10))))
        .when(!collapsed, el => el.child(svg("assets/plus.svg").size(12)).child("New project there"));
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const items = [cell(head), ...guidance, ...(folded ? [] : [...(mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : cell(empty)]), ...(m ? [] : closedRows)])];
      const first = folded ? -1 : mine.findIndex(r => r.w.active);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
  }

  loadProjects(cx) {
    cx.spawn(async (cx) => {
      let list = [];
      try {
        list = parseProjects(JSON.parse(await fs.readFile(`${home()}/${PROJECTS_FILE}`, "utf8")));
      } catch {}
      if (JSON.stringify(list) === JSON.stringify(this.projects)) return;
      this.projects = list;
      cx.notify();
    });
  }

  addProject(cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "Add" }).catch(() => null);
      if (!folder) return;
      const dir = trimmed(folder);
      const path = `${home()}/${PROJECTS_FILE}`;
      const text = await fs.readFile(path, "utf8").catch(() => null);
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        notify({ title: "projects.json is not valid JSON", body: "Fix the file, then add the project again.", level: "error" });
        return;
      }
      const name = base(dir) || dir;
      if (parseProjects(data).some((p) => p.folder === dir)) {
        notify({ title: `${name} is already a project`, level: "info", timeout: 4000 });
        return;
      }
      const next = { ...data, projects: [...(Array.isArray(data.projects) ? data.projects : []), { name, folder: dir }] };
      try {
        await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, text);
      } catch (e) {
        notify({ title: "Could not save projects.json", body: String(e?.message ?? e), level: "error" });
        return;
      }
      this.projects = parseProjects(next);
      cx.notify();
    });
  }

  async removeProject(folder, cx) {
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
    const next = { ...data, projects: list.filter((p) => typeof p?.folder !== "string" || expand(p.folder) !== folder) };
    try {
      await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, text);
    } catch (e) {
      notify({ title: "Could not save projects.json", body: String(e?.message ?? e), level: "error" });
      return;
    }
    this.projects = parseProjects(next);
    cx.notify();
  }

  closedProjects() {
    const open = new Set(spaces().filter((s) => s.machine == null).map((s) => this.places.get(s.id)));
    return this.projects.filter((p) => !open.has(p.folder));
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
    return { space: w.id, folder: this.projects.find((p) => p.folder === this.places.get(w.id))?.folder ?? (w.folder || undefined), name: w.name };
  }

  sessionMenu(target) {
    openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 220, height: 300, props: { tab: "project", target } });
  }

  plus(id, t, target) {
    return div().id(id).size(20).flex_none().rounded(6).flex().items_center().justify_center().text_color(t.dim)
      .tooltip("New session")
      .hover(s => s.bg(t.input))
      .on_hover((h, cx) => { if (h ? this.hoverGear !== id : this.hoverGear === id) { this.hoverGear = h ? id : null; cx.notify(); } })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => {
        cx.stop_propagation();
        this.sessionMenu(target);
      })
      .child(svg("assets/plus.svg").size(13).text_color(this.hoverGear === id ? t.foreground : t.dim));
  }

  closedRow(p, t) {
    const id = `project-${p.folder}`;
    return h_flex()
      .id(id)
      .px(8)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(9)
      .hover(s => s.bg(t.hover))
      .on_mouse_down("right", () => openOverlay({ mod: "my-menu", kind: "popup", frame: "none", width: 200, height: 60, props: { tab: "closed-project", target: { folder: p.folder } } }))
      .child(projectIcon(t.dim, false))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(p.name))
      .child(this.plus(`plus-${id}`, t, { folder: p.folder, name: p.name }));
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

  tree(all, addr, depth = 1) {
    return all
      .filter((k) => k.parent === addr && k.state === "live")
      .flatMap((k) => [{ t: k, depth }, ...this.tree(all, k.address, depth + 1)]);
  }

  prepare(sp) {
    const list = agents();
    const all = terminals();
    this.focusedAgent = focused()?.agent;
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.kids = new Map(list.map((a) => [a.address, this.tree(all, a.address)]));
    const nested = new Set([...this.kids.values()].flatMap((subs) => subs.map((s) => s.t.address)));
    const orchestrators = new Set(all.filter((x) => x.labels?.icon === "workflow").map((x) => x.address));
    const ps = panes().map((p) => orchestrators.has(p.terminal) ? { ...p, program: { ...p.program, icon: "assets/orchestrator.svg", tint: true } } : p);
    const leads = leadPanes(ps);
    const diffTabs = diffTabIds(ps);
    this.places = new Map(sp.map((s) => [s.id, trimmed(place(s, ps) ?? "")]));
    this.byProject = new Map(sp.map((s) => [s.id, (s.tabs ?? []).map((tab) => {
      const lead = leads.get(tab.id);
      const members = list.filter((a) => a.tab === tab.id && !nested.has(a.address));
      const rows = ps.filter((p) => p.tab === tab.id && p.terminal && !nested.has(p.terminal)).map((pane) => {
        const agent = members.find((a) => a.pane === pane.pane);
        return { pane, subs: agent ? this.kids.get(agent.address) ?? [] : [] };
      });
      const diff = diffTabs.has(tab.id);
      return { tab, name: label(tab, lead), program: lead?.program?.agent ? lead.program : diff ? DIFF_PROGRAM : lead?.program, agents: members, subs: members.flatMap((a) => this.kids.get(a.address) ?? []), rows, diff };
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
      .on_click(() => this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : openOverlay({ kind: "dialog", frame: "none", width: 0.9, height: 0.9, layout: { type: "column", radius: 18, background: "canvas", padding: 8, children: [{ type: "column", radius: 10, background: "background", border: { width: 1, color: "border" }, padding: 6, children: [{ type: "block", content: { terminal: k.address } }] }] } }))
      .when(Boolean(lead), (el) => el.child(div().mr(8).child(lead)))
      .child(div().flex_1().min_w(0).truncate().text_color(this.hoverSpace === id ? t.accent : on ? t.foreground : t.muted).child(k.labels?.alias || k.name || k.template || k.program?.name || k.address))
      .when(this.hoverSpace === id, (el) => el.child(this.gear(k.address, "Sub-agent menu", menu, t)));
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

  iconButton(id, tip, icon, act, t) {
    return div().id(id).size(20).flex_none().rounded(6).flex().items_center().justify_center()
      .tooltip(tip)
      .hover(s => s.bg(t.input))
      .on_hover((h, cx) => { if (h ? this.hoverGear !== id : this.hoverGear === id) { this.hoverGear = h ? id : null; cx.notify(); } })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => { cx.stop_propagation(); act(); })
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13).text_color(this.hoverGear === id ? t.foreground : t.dim));
  }

  gear(key, tip, open, t) {
    return this.iconButton(`gear-${key}`, tip, "settings", open, t);
  }

  closeTab(tab, t) {
    return this.iconButton(`close-${tab.id}`, "Close tab", "x", () => run("tab.close", { id: tab.id }), t);
  }

  paneRow(w, tab, r, x, here, t, main, n, diff) {
    const p = r.pane;
    const id = `pane-${p.pane}`;
    const bare = main && diff;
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
      .when(!bare, (el) => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); menu(); }))
      .on_click(() => {
        if (!w.active) run("space.select", { id: w.id });
        run("pane.focus", { pane: p.pane });
      })
      .when(Boolean(lead), (el) => el.child(lead))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(this.hoverSpace === id ? t.accent : lit ? t.foreground : t.muted).child(p.zoomed ? `${name} Z` : name))
      .when(this.hoverSpace === id, (el) => el.child(bare ? this.closeTab(tab, t) : this.gear(p.pane, main ? "Tab menu" : "Pane menu", menu, t)))
      .when(r.subs.length > 0, (el) => el.child(foldControl(key, r.subs.map((s) => kidStatus(s.t, this.listed)), r.subs.length, open, (cx) => this.toggle(key, cx), t)));
    return shell(id, x, here, t)
      .child(row)
      .children(open ? r.subs.map((s) => this.kidRow(t, s, TAB_PAD)) : []);
  }

  tabRow(w, item, x, t) {
    const { tab, subs, diff } = item;
    const here = w.active && tab.active;
    if (item.rows.length > 1) return this.draggable(v_flex().id(`tab-group-${tab.id}`).flex_none().gap(2), w, tab, t).children(item.rows.map((r, i) => this.paneRow(w, tab, r, x, here, t, i === 0, i + 1, diff)));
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
      .when(!diff, (el) => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.tabMenu(w, tab); }))
      .on_click(() => {
        if (!w.active) run("space.select", { id: w.id });
        run("tab.select", { id: tab.id });
      })
      .when(Boolean(lead), (el) => el.child(lead))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(this.hoverSpace === id ? t.accent : lit ? t.foreground : t.muted).child(tab.zoomed ? `${item.name} Z` : item.name))
      .when(this.hoverSpace === id, (el) => el.child(diff ? this.closeTab(tab, t) : this.gear(tab.id, "Tab menu", () => this.tabMenu(w, tab), t)))
      .when(subs.length > 0, (el) => el.child(foldControl(key, subs.map((s) => kidStatus(s.t, this.listed)), subs.length, open, (cx) => this.toggle(key, cx), t)));
    return this.draggable(shell(id, x, here, t), w, tab, t)
      .child(row)
      .children(open ? subs.map((s) => this.kidRow(t, s, indent)) : []);
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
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

  row({ w, i, g, tree }, t) {
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const mine = this.byProject.get(w.id) ?? [];
    const key = `space:${w.id}`;
    const open = !this.closed.has(key);
    const top = open ? null : mostUrgent(mine.flatMap(e => [e.tab.status, ...e.subs.map(s => kidStatus(s.t, this.listed))]));
    const head = v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .hover((s) => s.bg(t.hover))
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
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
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
      })
      .on_mouse_down("right", () => this.menu(w))
      .on_hover((on, cx) => { if (!on) this.hoverGear = null; this.hovering(w.id, cx, on); })
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(leadMark(t, top, svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim), 13)))
          .when(!tree, el => el.child(leadMark(t, top, projectIcon(fill, open), 18)))
          .child(h_flex().flex_initial().min_w(SIDE_MIN).gap(4).items_center()
            .child(div().flex_initial().min_w(0).truncate().text_color(t.foreground).child(w.name))
            .when(mine.length > 0, el => el.child(this.chevron(key, open, t))))
          .child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1())
          .child(this.plus(`plus-${w.id}`, t, this.sessionTarget(w))),
      );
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

  railIcon(w, id, program, status, here, tip, go, t, tab) {
    const pic = status === "working"
      ? svg("mods/workspace-chrome/spinner.svg").size(16).flex_none().text_color(t.working).spin(900)
      : status === "blocked"
        ? svg("assets/flag.svg").size(18).flex_none().text_color(t.blocked)
        : status === "done"
          ? svg("assets/check.svg").size(16).flex_none().text_color(t.done)
          : programIcon(program, 18, t.foreground) ?? svg("mods/workspace-chrome/terminal.svg").size(18).flex_none().text_color(t.foreground);
    const cell = div().id(`rail-${id}`).w(RAIL_CELL).h(30).flex_none().rounded(8).flex().items_center().justify_center()
      .border_1().border_color(here ? t.dim + "80" : "#00000000")
      .tooltip(tip)
      .cursor_pointer()
      .when(here, (el) => el.bg(t.selected))
      .when(!here, (el) => el.hover((s) => s.bg(t.hover)));
    return this.draggable(cell, w, tab, t)
      .on_click(() => {
        if (!w.active) run("space.select", { id: w.id });
        go();
      })
      .child(pic);
  }

  compact({ w, i }, t) {
    const cells = (this.byProject.get(w.id) ?? []).flatMap((item) => {
      const { tab } = item;
      const here = w.active && tab.active;
      if (item.rows.length > 1) {
        return item.rows.map((r, i) => this.railIcon(w, `pane-${r.pane.pane}`, r.pane.program, r.pane.status, here && r.pane.focused, `${w.name} · ${paneLabel(r.pane, tab, i + 1)}`, () => run("pane.focus", { pane: r.pane.pane }), t, tab));
      }
      return [this.railIcon(w, `tab-${tab.id}`, item.program, tab.status, here, `${w.name} · ${item.name}`, () => run("tab.select", { id: tab.id }), t, tab)];
    });
    return railCell(v_flex().flex_none().gap(2)
      .when(i > 0, (el) => el.child(h_flex().h(11).flex_none().justify_center().items_center().child(div().h(1).w(20).bg(t.border))))
      .children(cells));
  }

  render(cx) {
    const t = theme();
    const collapsed = narrow();
    const todos = find(layout(), "todos");
    if (todos && (todos.hidden === true) !== collapsed) cx.timer.after(0, () => run(collapsed ? "layout.hide" : "layout.show", { id: "todos" }));
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const current = sp.find(p => p.active);
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    this.prepare(sp);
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
      .when(collapsed, el => el.child(h_flex().h(31).flex_none().items_center().justify_center()
        .child(div().id("expand").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover))
          .tooltip("Expand sidebar").on_hover((h, cx) => this.hoverIcon("expand", h, cx)).on_click(toggleSidebar).child(svg("assets/panel-left-open.svg").size(15).text_color(this.hoverGear === "expand" ? t.foreground : t.muted)))))
      .when(collapsed, el => el.child(h_flex().h(31).flex_none().items_center().justify_center()
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover))
          .tooltip(current ? "New session" : "Add project")
          .on_hover((h, cx) => this.hoverIcon("space-new", h, cx))
          .on_click((_e, cx) => (current ? this.sessionMenu(this.sessionTarget(current)) : this.addProject(cx)))
          .child(svg(current ? "assets/plus.svg" : "assets/folder-plus-corner.svg").size(14).text_color(this.hoverGear === "space-new" ? t.foreground : t.muted)))))
      .child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pt(collapsed ? 0 : 8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; this.dragTab = null; this.dragSpace = null; this.overTab = null; cx.notify(); })
        .children(list));
  }
}
