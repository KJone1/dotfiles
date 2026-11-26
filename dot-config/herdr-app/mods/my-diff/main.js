import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, machines, exec, readTextFile, watchFolder, theme, settings, window, shared, setShared, props, checking } from "herdr";

const HEADER = "my-diff.header", ROOT = "my-diff.root", LAYOUT = "my-diff.layout", FOLD = "my-diff.fold", DETACHED = "detached HEAD", LOADING = "Loading changes…", NOT_A_REPO = "Not a git repository";
const TREE_WIDTH = 340, TREE_MIN = 160, TREE_MAX_SHARE = 0.6, DIVIDER_HIT = 7;
const zoom = () => Number(settings().zoom) || 1;

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

const tint = (color) => /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color) ? `${color.slice(0, 7)}18` : color;

const relPath = (path, root) => path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
const inGitDir = (rel) => rel === ".git" || rel.startsWith(".git/");
const CHECK_CHUNK = 2000, CHECK_EVERY = 1000;

// Git rewrites these on its own (fetch, maintenance, lock files); only HEAD, index and refs change what is shown.
function gitNoise(path, root) {
  const rel = relPath(path, root);
  if (!inGitDir(rel)) return false;
  return rel.endsWith(".lock") || !(rel === ".git/HEAD" || rel === ".git/index" || rel.startsWith(".git/refs/"));
}

// exec has no stdin: the paths go in as arguments and are piped to check-ignore, so big batches go in chunks to stay under ARG_MAX.
// Stops at the first chunk with a path that is not ignored. Any failure keeps every path of its chunk.
async function unignored(paths, root) {
  for (let i = 0; i < paths.length; i += CHECK_CHUNK) {
    const live = await unignoredChunk(paths.slice(i, i + CHECK_CHUNK), root);
    if (live.length) return live;
  }
  return [];
}

async function unignoredChunk(paths, root) {
  try {
    const r = await exec("sh", ["-c", 'printf "%s\\0" "$@" | git --no-optional-locks check-ignore -z --stdin', "sh", ...paths], { cwd: root });
    if (r.code > 1) return paths;
    const ignored = new Set(r.stdout.split("\0"));
    return paths.filter((path) => !ignored.has(path));
  } catch {
    return paths;
  }
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

const STATUS_COLORS = { A: "ansi2", M: "ansi3", U: "ansi1" };

const treeNode = () => ({ dirs: new Map(), files: [], count: 0 });

function treeRows(files, collapsed) {
  const root = treeNode();
  for (const file of files) {
    const parts = file.path.split("/"), name = parts.pop();
    let node = root;
    for (const part of parts) {
      if (!node.dirs.has(part)) node.dirs.set(part, treeNode());
      node = node.dirs.get(part);
      node.count++;
    }
    node.files.push({ file, name });
  }
  const rows = [];
  const walk = (node, prefix, depth) => {
    for (const [name, child] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      let label = name, path = prefix + name, dir = child;
      const chain = [path];
      while (!dir.files.length && dir.dirs.size === 1) {
        const [next, inner] = [...dir.dirs][0];
        label += `/${next}`; path += `/${next}`; dir = inner;
        chain.push(path);
      }
      const open = !chain.some(folder => collapsed.has(folder));
      rows.push({ dir: true, key: `dir:${path}`, path, chain, label, depth, open, count: dir.count });
      if (open) walk(dir, `${path}/`, depth + 1);
    }
    for (const { file, name } of node.files.sort((a, b) => a.name.localeCompare(b.name))) rows.push({ key: `file:${file.path}`, file, name, depth });
  };
  walk(root, "", 0);
  return rows;
}

function parseWorktrees(text) {
  const trees = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n"), path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.includes("bare") || lines.some((l) => l.startsWith("prunable"))) continue;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "");
    trees.push({ path, branch: branch ?? DETACHED });
  }
  return trees;
}

export default class MyDiff extends View {
  init(_props, cx) {
    this.files = []; this.loaded = false; this.rows = []; this.linesText = ""; this.longest = 0; this.gutterChars = 4; this.collapsed = new Set(); this.collapsedRev = 0; this.worktrees = [];
    this.drag = null; this.dragWidth = null; this.hoverDivider = false; this.viewPx = 0;
    const given = (props() ?? _props)?.folder;
    this.seed = typeof given === "string" ? given : "";
    if (checking()) return;
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  async close() {
    const all = shared(HEADER);
    if (!this.tab || !all || !(this.tab in all)) return;
    const rest = { ...all };
    delete rest[this.tab];
    setShared(HEADER, rest);
  }

  // Only a copy in the shown tab is laid out: init also runs for copies in hidden tabs, so it cannot tell whose tab is shown.
  bind(size, cx) {
    if (this.tab || !(size.width > 0 && size.height > 0)) return;
    this.tab = spaces().find((s) => s.active)?.tabs.find((t) => t.active)?.id;
    if (this.tab && this.seed && !shared(ROOT)?.[this.tab]) setShared(ROOT, { ...shared(ROOT), [this.tab]: this.seed });
    this.refreshIfDue(cx);
  }

  space() { return spaces().find((s) => s.tabs.some((t) => t.id === this.tab)); }

  shown() {
    const space = this.space();
    return Boolean(space?.active && space.tabs.some((t) => t.id === this.tab && t.active));
  }

  location() {
    const space = this.space();
    return { cwd: shared(ROOT)?.[this.tab] || space?.folder, on: space?.machine ?? null };
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!this.shown()) {
      if (context) this.resume = true;
      if (context?.watch) {
        context.watch.pending?.cancel();
        context.watch = null;
        context.unchecked.clear();
      }
      return;
    }
    const resumed = this.resume;
    this.resume = false;
    if (!context || JSON.stringify(this.location()) !== context.key) return this.refresh(cx);
    if (resumed || (refocused && (context.dirtyAt || !context.watch))) context.catchUp = true;
    this.checkIgnored(context, cx);
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        watch.pending = watchFolder(root);
        for (;;) {
          const batch = await watch.pending;
          if (this.context !== context || context.watch !== watch) return;
          watch.pending = watchFolder(root);
          const paths = batch.filter((path) => !gitNoise(path, root));
          if (!paths.length || !this.current(context)) continue;
          if (paths.some((path) => inGitDir(relPath(path, root)))) context.dirtyAt = Date.now() + 1;
          else for (const path of paths) context.unchecked.add(path);
          this.refreshIfDue(cx);
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // Batches merge in context.unchecked. checkAt is Infinity while a check runs: no overlap, and CHECK_EVERY between checks.
  checkIgnored(context, cx) {
    const { unchecked } = context, win = window();
    if (!unchecked.size || context.dirtyAt || Date.now() < context.checkAt || win?.active === false || win?.visible === false) return;
    const paths = [...unchecked];
    unchecked.clear();
    context.checkAt = Infinity;
    cx.spawn(async cx => {
      let live = [];
      try {
        live = await unignored(paths, context.top);
      } finally {
        context.checkAt = Date.now() + CHECK_EVERY;
      }
      if (live.length && this.current(context)) {
        context.dirtyAt = Date.now() + 1;
        this.refreshIfDue(cx);
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && JSON.stringify(this.location()) === context.key;
  }

  refresh(cx, force = false) {
    const place = this.location(), { cwd, on } = place, next = JSON.stringify(place);
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0, unchecked: new Set() }; this.root = null; this.branch = null; this.worktrees = []; this.files = []; this.loaded = false; this.open = null; this.collapsed = new Set(); this.collapsedRev++;
      this.setLines([]); this.error = null; this.note = null; this.limited = false;
      // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        if (!context.top) {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
          if (!this.current(context)) return;
          if (top.code !== 0) {
            changed = this.error !== NOT_A_REPO;
            this.root = null; this.worktrees = []; this.files = []; this.setLines([]); this.open = null; this.error = NOT_A_REPO;
            return;
          }
          context.top = top.stdout.trim();
          if (visiting) { this.root = context.top; changed = true; this.publish(); }
        }
        const root = context.top, git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const tracked = shown.some(entry => !entry.startsWith("??"));
        const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        const stats = {};
        const results = !tracked ? [] : hasHead ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const [head, trees] = await Promise.all([git(["symbolic-ref", "--short", "-q", "HEAD"]), git(["worktree", "list", "--porcelain"])]);
        if (!this.current(context)) return;
        const signature = [hasHead, status.stdout, ...results.map((r) => r.stdout), head.stdout, trees.stdout].join("\0\0");
        if (signature === context.signature && !this.error) {
          // Same counts can hide an edit inside a changed line, so the open diff is read again.
          if (this.open) changed = await this.load(this.open, context).catch(() => false);
          return;
        }
        const files = [];
        for (const entry of shown) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        if (!this.current(context)) return;
        context.signature = signature; changed = true;
        this.root = root; this.on = on; this.hasHead = hasHead; this.files = files; this.loaded = true; this.limited = entries.length > 1000; this.error = null;
        this.branch = head.code === 0 ? head.stdout.trim() : DETACHED;
        this.worktrees = trees.code === 0 ? parseWorktrees(trees.stdout) : [];
        if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; this.setLines([]); }
        if (!this.open && files.length) this.open = files[0].path;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch { if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (e) {
        if (this.current(context)) { changed = this.error !== String(e); this.error = String(e); }
      } finally {
        if (this.context === context) {
          this.loading = false;
          context.watchAt = Math.max(context.watchAt, Date.now() + 1000);
          if (changed && this.current(context)) this.publish();
          if (changed || this.showedLoading) cx.notify();
        }
      }
    });
  }

  async load(path, context) {
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on;
    if (!file) return false;
    let lines, counted = false;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        const add = countLines(text);
        if (file.add !== add) { file.add = add; counted = true; }
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    if (!this.current(context)) return false;
    const shown = lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line);
    let changed = counted;
    if (this.open === path && shown.join("\n") !== this.linesText) { this.setLines(shown); changed = true; }
    if (counted) this.publish();
    return changed;
  }

  setLines(lines) {
    this.linesText = lines.join("\n");
    this.rows = diffRows(lines);
    this.longest = Math.max(0, ...this.rows.map(row => displayColumns(row.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => row.number ?? 0))).length);
  }

  pick(path, cx) {
    if (this.open === path) return;
    this.open = path; this.setLines([]); this.note = null;
    const context = this.context;
    cx.spawn(async (cx) => {
      try { await this.load(path, context); }
      catch (e) { if (this.current(context) && this.open === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  toggleDir(row, cx) {
    if (row.open) this.collapsed.add(row.path);
    else for (const folder of row.chain) this.collapsed.delete(folder);
    this.collapsedRev++;
    this.publish();
    cx.notify();
  }

  applyFold(cx) {
    const fold = shared(FOLD)?.[this.tab];
    if (!fold || fold.at === this.foldAt) return;
    this.foldAt = fold.at;
    this.collapsed = new Set();
    if (fold.collapsed) for (const f of this.files) {
      const parts = f.path.split("/").slice(0, -1);
      parts.forEach((_, i) => this.collapsed.add(parts.slice(0, i + 1).join("/")));
    }
    this.collapsedRev++;
    cx.spawn(async () => this.publish());
  }

  pickRow(key, cx) {
    const row = this.treeIndex.get(key);
    if (!row) return;
    if (row.dir) this.toggleDir(row, cx);
    else this.pick(row.file.path, cx);
  }

  tree() {
    if (this.treeFiles !== this.files || this.treeRev !== this.collapsedRev) {
      this.treeFiles = this.files; this.treeRev = this.collapsedRev;
      this.treeCache = treeRows(this.files, this.collapsed);
      this.treeIndex = new Map(this.treeCache.map(row => [row.key, row]));
    }
    return this.treeCache;
  }

  publish() {
    if (!this.tab) return;
    const header = {
      repo: this.root ? this.root.split("/").filter(Boolean).pop() : "",
      branch: this.branch, files: this.loaded ? this.files.length : null,
      add: this.files.reduce((n, f) => n + f.add, 0), del: this.files.reduce((n, f) => n + f.del, 0),
      root: this.root, worktrees: this.worktrees, folded: this.collapsed.size > 0,
    };
    // A machine whose layout is still loading lists no tabs: keep its entries.
    const live = machines().every((m) => m.layout === "ready") ? new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id))) : null;
    const sync = (name, entry) => {
      const all = shared(name) ?? {};
      const next = Object.fromEntries(Object.entries(all).filter(([id]) => !live || live.has(id)));
      if (entry) next[this.tab] = entry;
      if (JSON.stringify(next) !== JSON.stringify(all)) setShared(name, next);
    };
    sync(HEADER, header);
    sync(ROOT);
  }

  layout() {
    const saved = shared(LAYOUT);
    return { width: Number.isFinite(saved?.width) ? saved.width : TREE_WIDTH, collapsed: saved?.collapsed === true };
  }

  clampTree(width) {
    const max = this.viewPx / zoom() * TREE_MAX_SHARE;
    return Math.round(Math.max(TREE_MIN, Math.min(width, max || width)));
  }

  saveWidth(width) {
    if (this.layout().width === width) return;
    const saved = shared(LAYOUT);
    setShared(LAYOUT, { ...(saved && typeof saved === "object" ? saved : {}), width });
  }

  startDrag(e, width) {
    if (e.click_count >= 2) {
      this.drag = this.dragWidth = null;
      this.saveWidth(TREE_WIDTH);
      return;
    }
    this.drag = { x: e.position.x / zoom(), width };
  }

  moveDrag(e, cx) {
    if (!this.drag) return;
    if (e.pressed_button !== "left") return this.endDrag(cx);
    const width = this.clampTree(this.drag.width + e.position.x / zoom() - this.drag.x);
    if (width === this.dragWidth) return;
    this.dragWidth = width;
    cx.notify();
  }

  endDrag(cx) {
    if (!this.drag) return;
    const width = this.dragWidth;
    this.drag = this.dragWidth = null;
    if (width !== null) this.saveWidth(width);
    cx.notify();
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, v) {
    if (kind === "@") return div().w_full().px(12).h(v.height).flex_none().truncate().bg(v.t.raised).text_color(v.t.dim).child(text);
    return h_flex().w_full().h(v.height).flex_none().gap(10).when(kind === "+", (e) => e.bg(v.plus)).when(kind === "-", (e) => e.bg(v.minus))
      .child(div().w(v.gutter).flex_none().text_right().text_color(v.t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  treeRow(row, t) {
    const dir = row.dir, f = row.file, selected = !dir && this.open === f.path;
    const color = dir ? t.foreground : t[STATUS_COLORS[f.status]] ?? t.dim;
    const guides = Array.from({ length: row.depth }, (_, i) => div().absolute().top(0).bottom(0).left(16 + i * 16).w(1).bg(t.border));
    return div().id(row.key).relative().h(26).w_full().flex_none().cursor_pointer()
      .when(selected, (e) => e.bg(t.selected)).when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .child(h_flex().size_full().pl(8 + row.depth * 16).pr(6).items_center()
        .child(svg(dir ? (row.open ? "assets/folder-open.svg" : "assets/folder.svg") : "assets/file.svg").size(16).flex_none().mr(6).text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(color).when(!dir && f.status === "D", (e) => e.line_through()).child(dir ? row.label : row.name))
        .when(dir && !row.open, (e) => e.child(div().ml(8).text_size(11).text_color(t.dim).child(String(row.count))))
        .when(!dir && (f.add > 0 || f.del > 0), (e) => e.child(h_flex().flex_none().ml(8).gap(6).text_size(12)
          .child(div().text_color(t.ansi2).child(`+ ${f.add}`)).child(div().text_color(t.ansi1).child(`- ${f.del}`)))))
      .children(guides)
      .when(selected, (e) => e.child(div().absolute().inset_0().border_1().border_color(t.input)));
  }

  render(cx) {
    this.refreshIfDue(cx);
    this.applyFold(cx);
    const t = theme(), size = settings().font_size, family = settings().font_family;
    const style = { t, height: rowHeight(size), gutter: this.gutter(size), plus: tint(t.ansi2), minus: tint(t.ansi1) };
    const shown = this.files.find((f) => f.path === this.open);
    const empty = this.error || (!this.files.length ? (this.loading ? LOADING : this.root ? "No uncommitted changes" : "No folder") : this.open ? "" : "Select a file to view its changes");
    this.showedLoading = empty === LOADING;
    const diffPane = v_flex().flex_1().min_w(0).min_h(0)
      .child(h_flex().h(34).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(this.open ?? ""))
        .when(shown?.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${shown.add}`)))
        .when(shown?.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`-${shown.del}`))))
      .child(div().flex_1().min_h(0).relative().when(Boolean(family), (e) => e.font_family(family)).text_size(size)
        .child(div().id("my-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + style.gutter + 20)).h_full().child(v_virtual_list("my-diff-rows", this.rows.length, style.height, (i) => String(i),
            (range) => this.rows.slice(range.start, range.end).map((row) => this.diffRow(row, style))).size_full())))
        .child(Scrollbar.vertical("my-diff-rows").viewport_from_layout().absolute().inset_0())
        .when(!this.rows.length && Boolean(empty), (e) => e.child(div().absolute().inset_0().flex().items_center().justify_center().text_size(13).text_color(t.dim).child(empty))))
      .when(Boolean(this.note), (e) => e.child(div().px(14).py(8).text_size(11).text_color(t.ansi1).child(this.note)));
    const tree = this.tree();
    const { width: savedWidth, collapsed } = this.layout();
    const treeWidth = this.clampTree(this.dragWidth ?? savedWidth);
    const treePane = v_flex().w(treeWidth).flex_none().min_h(0)
      .child(div().flex_1().min_h(0).relative()
        .child(div().absolute().inset_0().py(4).child(v_virtual_list("my-diff-files", tree.length, 26, (i) => tree[i].key,
          (range) => tree.slice(range.start, range.end).map((row) => this.treeRow(row, t))).on_item_click((key, cx) => this.pickRow(key, cx)).size_full()))
        .child(Scrollbar.vertical("my-diff-files").absolute().inset_0()))
      .when(this.limited, (e) => e.child(div().px(12).py(4).border_t(1).border_color(t.border).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")));
    const hot = Boolean(this.drag) || this.hoverDivider;
    const divider = div().id("my-diff-divider").relative().w(DIVIDER_HIT).flex_none().cursor_col_resize()
      .on_hover((hovered, cx) => { this.hoverDivider = hovered; cx.notify(); })
      .on_mouse_down("left", (e) => this.startDrag(e, treeWidth))
      .child(div().absolute().top(0).bottom(0).left((DIVIDER_HIT - 1) / 2).w(1).bg(hot ? t.accent : t.border));
    return v_flex().id("my-diff")
      .on_size_change((size, cx) => {
        if (size.width !== this.viewPx) { this.viewPx = size.width; cx.notify(); }
        this.bind(size, cx);
      })
      .on_window_mouse_move((e, cx) => this.moveDrag(e, cx))
      .on_window_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().flex_1().min_h(0).items_stretch().when(!collapsed, (e) => e.child(treePane).child(divider)).child(diffPane));
  }
}
