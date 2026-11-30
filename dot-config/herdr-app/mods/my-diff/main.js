import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, Textarea, TextareaState, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, machines, exec, readTextFile, watchFolder, theme, settings, window, shared, setShared, props, openOverlay, closeOverlay, nextCommand, checking } from "herdr";

const HEADER = "my-diff.header", ROOT = "my-diff.root", LAYOUT = "my-diff.layout", FOLD = "my-diff.fold", DETACHED = "detached HEAD", LOADING = "Loading changes…", NOT_A_REPO = "Not a git repository";
const TREE_WIDTH = 340, TREE_MIN = 160, TREE_MAX_SHARE = 0.6, DIVIDER_HIT = 7, SPLIT_MIN_WIDTH = 760, MODE_KEY = "my-diff.mode", VIEWED_KEY = "my-diff.viewed", VIEWED_MOST = 800, NOTES_KEY = "my-diff.notes", NOTES_SHARED = "my-diff.notes";
const CONTEXT = 3, WHOLE = 100000, GAP_LINES = 80, EXPANDED_LINES = 640, COMMITS_SHOWN = 50, COMMIT_ROW = 36, FILES_WIDTH = 260, NO_FILES = [];
const SHOW = ["show", "--format=", "--diff-merges=first-parent", "--no-renames"];
const READ_CONTEXT = 'git cat-file blob "$1" | LC_ALL=C awk -v first="$2" -v last="$3" \'NR >= first {print substr($0, 1, 8004)} NR == last {exit}\'';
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
const DIFF_MOST = 6000, DIFF_LONG = 2000, WORD_TOKENS = 300, WORDS_BUDGET = 6000000;
const WIDE_GLYPH = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

const untab = (text) => (text.includes("\t") ? text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4)) : text);
const showLine = (text) => untab(text.length > DIFF_LONG ? `${text.slice(0, DIFF_LONG)}…` : text);

function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(WIDE_GLYPH) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

const tint = (color, alpha = "18") => /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color) ? `${color.slice(0, 7)}${alpha}` : color;
const hard = (text) => text.replace(/ /g, "\u00a0");
const lineKey = (line) => line.pair == null ? line.text : `${line.text}\0${line.pair}`;

function parseDiff(text) {
  const out = { hunks: [], binary: false, cut: false, conflict: false, oldBlob: null };
  let hunk = null, count = 0;
  for (const line of text.split("\n")) {
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (raw.startsWith("@@@")) { out.conflict = true; continue; }
    if (raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(raw);
      if (!m) continue;
      hunk = { old: Number(m[1]), oldCount: Number(m[2] ?? 1), next: Number(m[3]), nextCount: Number(m[4] ?? 1), note: m[5], lines: [] };
      out.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) out.binary = true;
      const index = /^index ([a-f0-9]+)\.\.[a-f0-9]+/.exec(raw);
      if (index && /[1-9a-f]/.test(index[1])) out.oldBlob = index[1];
      continue;
    }
    const kind = raw[0];
    if (kind !== " " && kind !== "+" && kind !== "-") continue;
    if (++count > DIFF_MOST) { out.cut = true; break; }
    const body = raw.slice(1);
    hunk.lines.push({ kind, text: showLine(body), raw: body.slice(0, DIFF_LONG) });
  }
  return out;
}

function addedDiff(text) {
  const all = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const lines = all.slice(0, DIFF_MOST).map((l) => ({ kind: "+", text: showLine(l), raw: l.slice(0, DIFF_LONG) }));
  return { hunks: text ? [{ old: 0, oldCount: 0, next: 1, nextCount: all.length, note: "", lines }] : [], binary: false, cut: all.length > DIFF_MOST, oldBlob: null };
}

function diffAnchors(parsed) {
  const lines = new Map();
  for (const hunk of parsed.hunks ?? []) {
    for (const side of ["old", "new"]) {
      const take = side === "new" ? "+" : "-";
      const list = hunk.lines.filter((l) => l.kind === take || l.kind === " ");
      const start = side === "new" ? hunk.next : hunk.old;
      for (let i = 0; i < list.length; i++) {
        if (list[i].kind !== take) continue;
        const text = list[i].raw ?? list[i].text;
        const before = list[i - 1] ? (list[i - 1].raw ?? list[i - 1].text) : null;
        const after = list[i + 1] ? (list[i + 1].raw ?? list[i + 1].text) : null;
        const at = { side, line: start + i, text, before, after };
        lines.set(side + at.line, at);
      }
    }
  }
  return lines;
}

function relocateAnchor(anchor, candidates) {
  let match = null;
  for (const line of candidates.values()) {
    if (line.side !== anchor.side || line.text !== anchor.text) continue;
    if (anchor.before !== null && anchor.before !== line.before) continue;
    if (anchor.after !== null && anchor.after !== line.after) continue;
    if (match) return null;
    match = line;
  }
  return match;
}

function formatReviewNotes(notes) {
  return ["Review notes:", ...notes.map((note, idx) => {
    const kind = note.anchor.side === "new" ? "added" : "removed";
    return `${idx + 1}. ${note.path}:${note.anchor.line} (${kind})\nLine: ${note.anchor.text}\nNote: ${note.body}`;
  })].join("\n\n");
}

function hunkGroups(hunk) {
  const out = [];
  let old = hunk.old, next = hunk.next, i = 0;
  const lines = hunk.lines;
  while (i < lines.length) {
    if (lines[i].kind === " ") {
      out.push({ same: { text: lines[i].text, old: old++, next: next++ } });
      i++;
      continue;
    }
    const del = [], add = [];
    while (i < lines.length && lines[i].kind === "-") del.push({ text: lines[i++].text, n: old++ });
    while (i < lines.length && lines[i].kind === "+") add.push({ text: lines[i++].text, n: next++ });
    out.push({ del, add });
  }
  return out;
}

function hunkGap(hunks, i) {
  const hunk = hunks[i], before = hunks[i - 1];
  const old = before ? before.old + Math.max(1, before.oldCount) : 1;
  const next = before ? before.next + Math.max(1, before.nextCount) : 1;
  const count = Math.min(hunk.old + Number(hunk.oldCount === 0) - old, hunk.next + Number(hunk.nextCount === 0) - next);
  return count > 0 ? { kind: "gap", hunk: i, old, next, count } : null;
}

function hunkHeading(rows, hunks, i, expanded, same) {
  const area = hunkGap(hunks, i);
  if (area) {
    const lines = expanded?.get(i) ?? [];
    if (lines.length < area.count) rows.push({ ...area, action: "show", showing: lines.length });
    if (lines.length) rows.push({ ...area, action: "hide", showing: lines.length });
    const skipped = area.count - lines.length;
    lines.forEach((text, j) => rows.push(same({ text, old: area.old + skipped + j, next: area.next + skipped + j })));
  }
  const { old, next, note } = hunks[i];
  rows.push({ kind: "hunk", hunk: i, old, next, note });
}

const unifiedSame = (line) => ({ kind: " ", ...line });
const splitSame = (line) => ({ left: { n: line.old, text: line.text, kind: " " }, right: { n: line.next, text: line.text, kind: " " } });

function unifiedRows(doc, expanded) {
  const rows = [];
  doc.hunks.forEach((hunk, i) => {
    hunkHeading(rows, doc.hunks, i, expanded, unifiedSame);
    for (const g of hunkGroups(hunk)) {
      if (g.same) { rows.push(unifiedSame(g.same)); continue; }
      g.del.forEach((l, k) => rows.push({ kind: "-", old: l.n, text: l.text, pair: g.add[k]?.text ?? null }));
      g.add.forEach((l, k) => rows.push({ kind: "+", next: l.n, text: l.text, pair: g.del[k]?.text ?? null }));
    }
  });
  return rows;
}

function splitRows(doc, expanded) {
  const rows = [];
  doc.hunks.forEach((hunk, i) => {
    hunkHeading(rows, doc.hunks, i, expanded, splitSame);
    for (const g of hunkGroups(hunk)) {
      if (g.same) { rows.push(splitSame(g.same)); continue; }
      for (let k = 0; k < Math.max(g.del.length, g.add.length); k++) {
        const a = g.del[k], b = g.add[k];
        rows.push({
          left: a ? { n: a.n, text: a.text, kind: "-", pair: b?.text ?? null } : null,
          right: b ? { n: b.n, text: b.text, kind: "+", pair: a?.text ?? null } : null,
        });
      }
    }
  });
  return rows;
}

function widestLine(doc) {
  let n = 0;
  for (const h of doc.hunks) {
    for (const l of h.lines) n = Math.max(n, displayColumns(l.text));
  }
  return n;
}

const wordTokens = (text) => text.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/gu) ?? [];

function diffWords(text, other) {
  if (other === null || other === undefined || text === other) return null;
  const a = wordTokens(text), b = wordTokens(other);
  if (!a.length || !b.length || a.length > WORD_TOKENS || b.length > WORD_TOKENS) return null;
  const w = b.length + 1, table = new Uint16Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * w + j] = a[i] === b[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0, at = 0, kept = 0, total = 0;
  const mark = (from, to) => {
    const last = out[out.length - 1];
    if (last && last[1] === from) last[1] = to;
    else out.push([from, to]);
  };
  while (i < a.length) {
    const len = a[i].length, blank = !a[i].trim();
    if (j < b.length && a[i] === b[j]) { if (!blank) { kept += len; total += len; } i++; j++; }
    else if (j < b.length && table[i * w + j + 1] >= table[(i + 1) * w + j]) { j++; continue; }
    else { mark(at, at + len); if (!blank) total += len; i++; }
    at += len;
  }
  // Too little shared text makes inline highlights noisy.
  if (!total || kept / total < 0.3) return null;
  return out;
}

// Hash only added and removed lines so context expansion keeps viewed marks valid.
function diffChangesHash(doc) {
  let h = 5381;
  for (const hunk of doc.hunks ?? []) {
    for (const l of hunk.lines) {
      if (l.kind === " ") continue;
      h = ((h << 5) + h + l.kind.charCodeAt(0)) | 0;
      for (let i = 0; i < l.text.length; i++) h = ((h << 5) + h + l.text.charCodeAt(i)) | 0;
    }
  }
  return h;
}

function wordPieces(text, marks) {
  if (!marks?.length) return null;
  const out = [];
  let at = 0;
  for (const [from, to] of marks) {
    if (from > at) out.push({ text: text.slice(at, from), marked: false });
    if (to > from) out.push({ text: text.slice(from, to), marked: true });
    at = to;
  }
  if (at < text.length) out.push({ text: text.slice(at), marked: false });
  return out;
}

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

class ReviewNotes {
  init(cx) {
    const p = props();
    this.id = p.overlay;
    this.info = p.reviewNotes;
    this.copied = false;
    this.handle = cx.focus_handle();
    if (this.info.choices?.length) {
      this.edit = this.info.editNote ?? null;
      this.anchor = this.edit?.anchor ?? this.info.choices[this.info.choices.length - 1];
      this.input = TextareaState.new({ placeholder: "Feedback on this line", ...(this.edit ? { value: this.edit.body } : {}) });
      this.input.on("change", (_e, cx) => cx.notify());
      this.input.on("submit", (e) => { if (e.secondary) this.save(); });
      this.input.focus();
      cx.timer.after(100, () => this.input.focus());
    } else {
      this.handle.focus();
    }
  }

  notes() {
    return (shared(NOTES_SHARED) ?? {})[this.info.repoKey] ?? [];
  }

  setNotes(list) {
    const all = shared(NOTES_SHARED) ?? {};
    setShared(NOTES_SHARED, { ...all, [this.info.repoKey]: list });
  }

  save() {
    const body = this.input.value().trim();
    if (!body) return;
    if (this.edit) {
      this.setNotes(this.notes().map((n) => n.id === this.edit.id ? { ...n, body, anchor: this.anchor } : n));
    } else {
      const note = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2),
        body,
        anchor: this.anchor,
        path: this.info.path,
      };
      this.setNotes([...this.notes(), note]);
    }
    closeOverlay(this.id);
  }

  drop(id, cx) {
    this.copied = false;
    this.setNotes(this.notes().filter((n) => n.id !== id));
    cx.notify();
  }

  button(id, label, t, action, enabled = true, primary = false) {
    return div().id(id).flex_none().px(10).py(5).rounded(6).text_size(12)
      .text_color(!enabled ? t.dim : primary ? t.solid_foreground : t.foreground)
      .when(enabled, (e) => e.bg(primary ? t.solid : t.raised).cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action))
      .when(!enabled, (e) => e.bg(t.raised).opacity(0.5))
      .child(label);
  }

  closeButton(t) {
    return div().id("notes-close").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip("Close").on_click(() => closeOverlay(this.id))
      .child(svg("assets/x.svg").size(14).text_color(t.muted));
  }

  render() {
    const t = theme(), i = this.info;
    const panel = v_flex().id("my-diff-notes").track_focus(this.handle).w_full().h_full().min_h(0).p(16).gap(10)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(this.id); cx.stop_propagation(); } })
      .bg(t.popover).text_color(t.foreground).text_size(12.5);
    const header = (s) => h_flex().items_center().gap(8)
      .child(div().flex_1().min_w(0).font_semibold().text_size(15).truncate().child(s))
      .child(this.closeButton(t));
    if (this.input) {
      const a = this.anchor;
      return panel.child(header(this.edit ? "Edit review note" : "Add review note"))
        .child(h_flex().gap(6).items_center().child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(i.path))
          .child(div().text_size(11).text_color(t.dim).child(`${a.side === "new" ? "added" : "removed"} line ${a.line}`)))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(a.text || "(empty line)"))
        .child(Textarea.new(this.input).flex_1().min_h(52).px(8).py(6).border_1().border_color(t.input).rounded(6).bg(t.background))
        .child(h_flex().gap(8).items_center()
          .when(Boolean(this.edit), (e) => e.child(this.button("note-remove", "Remove", t, (_e, cx) => { this.drop(this.edit.id, cx); closeOverlay(this.id); })))
          .child(div().flex_1())
          .child(this.button("note-cancel", "Cancel", t, () => closeOverlay(this.id)))
          .child(this.button("note-save", "Save note", t, () => this.save(), Boolean(this.input.value().trim()), true)));
    }
    const notes = this.notes();
    const repo = i.root ? i.root.split("/").filter(Boolean).pop() : "";
    return panel.child(header(i.branch ? `Review notes · ${repo} (${i.branch})` : `Review notes · ${repo}`))
      .child(div().flex_1().min_h(0).relative().child(v_flex().id("my-diff-note-list").absolute().inset_0().overflow_y_scroll().gap(8)
        .when(!notes.length, (e) => e.child(div().text_color(t.dim).child("Click the pen icon in the gutter of an added or removed line to add a note.")))
        .children(notes.map((n) => v_flex().flex_none().p(8).gap(4).rounded(6).bg(t.surface)
          .child(h_flex().items_center().gap(6)
            .child(div().flex_1().min_w(0).truncate().text_size(12).child(`${n.path}:${n.anchor.line} (${n.anchor.side === "new" ? "added" : "removed"})`))
            .child(this.button("remove-" + n.id, "Remove", t, (_e, cx) => this.drop(n.id, cx))))
          .child(div().text_size(11.5).text_color(t.dim).truncate().child(n.anchor.text || "(empty line)"))
          .child(div().text_size(12.5).child(n.body))))
      ).child(Scrollbar.vertical("my-diff-note-list").absolute().inset_0()))
      .child(h_flex().justify_end()
        .child(this.button("notes-copy", this.copied ? "Copied" : "Copy notes for agent", t, (_e, cx) => {
          cx.write_to_clipboard(formatReviewNotes(notes));
          this.copied = true; cx.notify();
        }, notes.length > 0, true)));
  }
}

export default class MyDiff extends View {
  init(_props, cx) {
    if (props()?.reviewNotes) {
      this.notesView = new ReviewNotes();
      this.notesView.init(cx);
      return;
    }
    this.files = []; this.loaded = false; this.doc = null; this.linesText = ""; this.longest = 0; this.gutterChars = 4; this.collapsed = new Set(); this.collapsedRev = 0; this.worktrees = [];
    this.drag = null; this.dragWidth = null; this.hoverDivider = false; this.viewPx = 0; this.whole = false; this.gapBusy = null; this.hoverRow = null;
    this.history = false; this.commits = []; this.commitsText = null; this.commit = null;
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    const savedMode = localStorage.getItem(MODE_KEY);
    this.mode = savedMode === "split" || savedMode === "unified" ? savedMode : "auto";
    try { this.viewed = JSON.parse(localStorage.getItem(VIEWED_KEY) ?? "{}") ?? {}; } catch { this.viewed = {}; }
    if (shared(NOTES_SHARED) === undefined) {
      try { setShared(NOTES_SHARED, JSON.parse(localStorage.getItem(NOTES_KEY) ?? "{}") ?? {}); } catch { setShared(NOTES_SHARED, {}); }
    }
    this.lastNotesJson = JSON.stringify(shared(NOTES_SHARED) ?? {});
    const given = (props() ?? _props)?.folder;
    this.seed = typeof given === "string" ? given : "";
    if (checking()) return;
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") { this.handle.focus(); cx.notify(); }
      }
    });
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
      this.context = { key: next, on, dirtyAt: 0, unchecked: new Set() }; this.root = null; this.branch = null; this.worktrees = []; this.files = []; this.loaded = false; this.open = null; this.whole = false; this.gapBusy = null; this.hoverRow = null; this.collapsed = new Set(); this.collapsedRev++;
      this.commits = []; this.commitsText = null; this.commit = null;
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
        if (this.history && await this.loadCommits(context)) { changed = true; this.openNewest(cx); }
        const signature = [hasHead, status.stdout, ...results.map((r) => r.stdout), head.stdout, trees.stdout].join("\0\0");
        if (signature === context.signature && !this.error) {
          // Same counts can hide an edit inside a changed line, so the open diff is read again.
          if (this.open) changed = (await this.load(this.open, context).catch(() => false)) || changed;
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
        this.pruneViewed();
        this.branch = head.code === 0 ? head.stdout.trim() : DETACHED;
        this.worktrees = trees.code === 0 ? parseWorktrees(trees.stdout) : [];
        if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; if (!this.history) this.setLines([]); }
        if (!this.open && files.length) this.open = files[0].path;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch { if (this.current(context) && !this.history) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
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

  async load(path, context, fresh = false) {
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on;
    if (!file) return false;
    const whole = this.whole;
    let parsed, raw = "", counted = false;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) parsed = { note: "Cannot preview this file (binary, too large, or unreadable)", hunks: [] };
      else if (text.includes("\0")) parsed = { note: "Binary file · no text diff", hunks: [] };
      else {
        const add = countLines(text);
        if (file.add !== add) { file.add = add; counted = true; }
        raw = text;
        parsed = addedDiff(text);
      }
    } else {
      const r = await exec("git", [...READ, "diff", "--full-index", `--unified=${whole ? WHOLE : CONTEXT}`, ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      raw = r.stdout;
      parsed = parseDiff(raw);
      if (parsed.conflict) parsed = { note: "This file is in conflict: open it in the editor to resolve it", hunks: [] };
      else if (!parsed.hunks.length && !parsed.note) parsed = { note: file.binary || parsed.binary ? "Binary file changed" : "No text diff available", hunks: [] };
    }
    if (!this.current(context) || this.whole !== whole) return false;
    const sum = diffChangesHash(parsed);
    const vk = this.viewKey(path);
    if (this.viewed[vk] && this.viewed[vk].h !== sum) {
      delete this.viewed[vk];
      this.saveViewed();
      counted = true;
    }
    const rawKey = `${file.fresh ? "fresh" : "git"}\0${whole ? "whole" : "ctx"}\0${raw}`;
    let changed = counted;
    if (!this.history && this.open === path && rawKey !== this.linesText) { this.setParsed(parsed, rawKey, file, sum); if (fresh) this.scroll.scroll_to_item(0, "top"); changed = true; }
    if (counted) this.publish();
    return changed;
  }

  async loadCommits(context) {
    if (!context?.top) return false;
    const git = (args) => exec("git", [...READ, ...args], { cwd: context.top, on: context.on });
    const [log, local] = await Promise.all([
      git(["log", `-${COMMITS_SHOWN}`, "--no-color", "--format=%H %s"]),
      git(["rev-list", `-${COMMITS_SHOWN}`, "HEAD", "--not", "--remotes"]),
    ]);
    if (!this.current(context)) return false;
    const text = log.code === 0 ? log.stdout : "", unpushed = local.code === 0 ? local.stdout : "";
    if (`${text}\0${unpushed}` === this.commitsText) return false;
    this.commitsText = `${text}\0${unpushed}`;
    const ahead = new Set(unpushed.split("\n").filter(Boolean));
    this.commits = text.split("\n").filter(Boolean).map((line) => {
      const at = line.indexOf(" "), sha = line.slice(0, at);
      return { sha, subject: line.slice(at + 1), unpushed: ahead.has(sha) };
    });
    return true;
  }

  openNewest(cx) {
    if (!this.history) return;
    if (this.commit && !this.commits.some((c) => c.sha === this.commit.sha)) { this.commit = null; this.note = null; this.setLines([]); }
    if (!this.commit && this.commits.length) this.openCommit(this.commits[0].sha, cx);
  }

  async loadCommitFile(commit, path, context, fresh = false) {
    const file = commit?.files?.find((f) => f.path === path);
    if (!file || !context?.top) return false;
    const whole = this.whole;
    const r = await exec("git", [...READ, ...SHOW, "--full-index", `--unified=${whole ? WHOLE : CONTEXT}`, "--no-ext-diff", "--no-textconv", "--no-color", commit.sha, "--", path], { cwd: context.top, on: context.on });
    if (r.code !== 0) throw new Error(r.stderr);
    if (!this.current(context) || !this.history || this.commit !== commit || commit.open !== path || this.whole !== whole) return false;
    const rawKey = `commit\0${commit.sha}\0${whole ? "whole" : "ctx"}\0${r.stdout}`;
    if (rawKey === this.linesText) return false;
    let parsed = parseDiff(r.stdout);
    if (!parsed.hunks.length && !parsed.note) parsed = { note: file.binary || parsed.binary ? "Binary file changed" : "No text diff available", hunks: [] };
    this.setParsed(parsed, rawKey, file, diffChangesHash(parsed));
    if (fresh) this.scroll.scroll_to_item(0, "top");
    return true;
  }

  openPath() {
    return this.history ? this.commit?.open ?? null : this.open;
  }

  loadPath(path, context, fresh) {
    return this.history ? this.loadCommitFile(this.commit, path, context, fresh) : this.load(path, context, fresh);
  }

  setView(history, cx) {
    if (this.history === history) return;
    this.history = history; this.whole = false; this.gapBusy = null; this.hoverRow = null; this.note = null; this.setLines([]);
    const path = this.openPath(), context = this.context;
    cx.spawn(async (cx) => {
      try {
        if (history) { await this.loadCommits(context); this.openNewest(cx); }
        if (path) await this.loadPath(path, context, true);
      } catch (e) {
        if (this.current(context) && this.history === history && this.openPath() === path) this.note = `Cannot preview this diff: ${e}`;
      }
      cx.notify();
    });
    this.publish();
    cx.notify();
  }

  openCommit(sha, cx) {
    const context = this.context, found = this.commits.find((c) => c.sha === sha);
    if (!context?.top || !found || (this.commit?.sha === sha && !this.commit.failed)) return;
    const commit = { ...found, files: null, open: null, collapsed: new Set(), collapsedRev: 0 };
    this.commit = commit; this.whole = false; this.gapBusy = null; this.hoverRow = null; this.note = null; this.setLines([]);
    cx.spawn(async (cx) => {
      try {
        const show = (args) => exec("git", [...READ, ...SHOW, "-z", ...args, sha], { cwd: context.top, on: context.on });
        const [names, nums] = await Promise.all([show(["--name-status"]), show(["--numstat"])]);
        if (this.commit !== commit) return;
        for (const r of [names, nums]) if (r.code !== 0) throw new Error(r.stderr);
        const stats = {};
        for (const entry of nums.stdout.split("\0")) {
          const [a, d, ...parts] = entry.split("\t");
          if (parts.length) stats[parts.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
        }
        const fields = names.stdout.split("\0"), files = [];
        for (let i = 0; i + 1 < fields.length; i += 2) {
          const s = fields[i].trim(), path = fields[i + 1];
          if (!s || !path) continue;
          files.push({ path, status: s === "A" || s === "D" ? s : "M", ...(stats[path] ?? { add: 0, del: 0 }) });
        }
        commit.files = files;
        commit.open = treeRows(files, commit.collapsed).find((row) => !row.dir)?.file.path ?? null;
        cx.notify();
        if (commit.open) await this.loadCommitFile(commit, commit.open, context, true);
      } catch (e) {
        if (this.commit === commit) { commit.files ??= []; commit.failed = true; this.note = `Cannot read this commit: ${e?.message ?? e}`; }
      }
      this.publish();
      cx.notify();
    });
    cx.notify();
  }

  treeOwner() {
    return this.history && this.commit ? this.commit : this;
  }

  setLines(lines) {
    this.linesText = "";
    this.doc = lines.length ? { sum: 5381, unified: lines.map((text) => ({ kind: "", text })), split: lines.map((text) => ({ kind: "", text })), styles: new Map(), oneSided: true, note: lines.join("\n"), cut: false } : null;
    this.longest = Math.max(0, ...(this.doc?.unified ?? []).map((row) => displayColumns(row.text)));
    this.gutterChars = 4;
  }

  buildDocRows(doc) {
    const unified = unifiedRows(doc.parsed, doc.expanded);
    const split = splitRows(doc.parsed, doc.expanded);
    let spent = 0;
    for (const row of unified) {
      if (typeof row.text !== "string" || row.pair == null || doc.styles.has(lineKey(row))) continue;
      spent += Math.min(row.text.length, 600) * Math.min(row.pair.length, 600);
      if (spent > WORDS_BUDGET) break;
      const pieces = wordPieces(row.text, diffWords(row.text, row.pair));
      if (pieces) doc.styles.set(lineKey(row), pieces);
    }
    let widest = widestLine(doc.parsed);
    for (const lines of doc.expanded.values()) {
      for (const line of lines) widest = Math.max(widest, displayColumns(line));
    }
    const maxLine = Math.max(0, ...unified.map((row) => row.next ?? row.old ?? 0));
    this.longest = widest;
    this.gutterChars = Math.max(4, String(maxLine).length);
    doc.unified = unified;
    doc.split = split;
  }

  setParsed(parsed, rawKey, file, sum) {
    this.linesText = rawKey;
    if (parsed.note) { this.setLines([parsed.note]); return; }
    const doc = {
      parsed,
      sum,
      oldBlob: parsed.oldBlob ?? null,
      anchors: diffAnchors(parsed),
      expanded: new Map(),
      unified: [],
      split: [],
      styles: new Map(),
      oneSided: Boolean(file?.fresh || file?.status === "A" || file?.status === "D"),
      cut: Boolean(parsed.cut),
      note: null,
    };
    this.buildDocRows(doc);
    this.doc = doc;
  }

  expandGap(doc, row, cx) {
    if (this.doc !== doc || !doc.oldBlob || this.gapBusy) return;
    this.note = null;
    const finish = () => {
      this.buildDocRows(doc);
      const rows = this.activeSide ? doc.split : doc.unified;
      const index = rows.findIndex((item) => item.kind === "gap" && item.hunk === row.hunk);
      if (index >= 0) this.scroll.scroll_to_item(index);
      cx.notify();
    };
    if (row.action === "hide") { doc.expanded.delete(row.hunk); finish(); return; }
    const visible = doc.expanded.get(row.hunk) ?? [];
    const used = [...doc.expanded.values()].reduce((total, lines) => total + lines.length, 0);
    const count = Math.min(row.count - visible.length, GAP_LINES, EXPANDED_LINES - used);
    if (count <= 0) { this.note = "Collapse an expanded gap to show more context."; cx.notify(); return; }
    const last = row.old + row.count - visible.length - 1, first = last - count + 1;
    const context = this.context, root = this.root, on = this.on;
    this.gapBusy = { doc, hunk: row.hunk };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", READ_CONTEXT, "my-diff-context", doc.oldBlob, String(first), String(last)], { cwd: root, on });
        const lines = r.stdout.replace(/\n$/, "").split("\n");
        if (r.code !== 0 || lines.length !== count) throw new Error("Could not read unchanged lines from Git.");
        if (this.doc !== doc || this.context !== context) return;
        doc.expanded.set(row.hunk, [...lines.map((line) => showLine(line.replace(/\r$/, ""))), ...visible]);
        finish();
      } catch (e) {
        if (this.doc === doc && this.context === context) this.note = String(e?.message ?? e);
      } finally {
        this.gapBusy = null;
        cx.notify();
      }
    });
  }

  toggleWhole(cx) {
    const path = this.openPath();
    if (!path) return;
    this.whole = !this.whole;
    this.note = null;
    const context = this.context;
    cx.spawn(async (cx) => {
      try { await this.loadPath(path, context, true); }
      catch (e) { if (this.current(context) && this.openPath() === path) this.note = `Cannot preview this diff: ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  setMode(mode, cx) {
    this.mode = mode;
    localStorage.setItem(MODE_KEY, mode);
    cx.notify();
  }

  repoKey() {
    return `${this.on ?? ""}|${this.root ?? ""}`;
  }

  viewKey(path) {
    return `${this.repoKey()}|${path}`;
  }

  openNotes(choices, editNote = null) {
    if (!this.root) return;
    openOverlay({
      mod: "my-diff",
      kind: "dialog",
      width: 540,
      height: choices ? 240 : 400,
      props: {
        reviewNotes: {
          repoKey: this.repoKey(),
          root: this.root,
          branch: this.branch,
          ...(choices ? { choices, path: this.open } : {}),
          ...(editNote ? { editNote } : {}),
        },
      },
    });
  }

  noteAt(side, line) {
    const anchor = this.doc?.anchors?.get(side + line);
    if (!anchor) return;
    const notes = (shared(NOTES_SHARED) ?? {})[this.repoKey()] ?? [];
    const existing = notes.find((n) => {
      if (n.path !== this.open) return false;
      const m = relocateAnchor(n.anchor, this.doc.anchors);
      return m ? (m.side === side && m.line === line) : (n.anchor.side === side && n.anchor.line === line);
    });
    this.openNotes([anchor], existing ?? null);
  }

  isViewed(file) {
    if (!file) return false;
    const v = this.viewed[this.viewKey(file.path)];
    return Boolean(v && v.a === (file.add ?? 0) && v.d === (file.del ?? 0));
  }

  saveViewed() {
    const keys = Object.keys(this.viewed);
    for (const k of keys.slice(0, Math.max(0, keys.length - VIEWED_MOST))) delete this.viewed[k];
    localStorage.setItem(VIEWED_KEY, JSON.stringify(this.viewed));
  }

  pruneViewed() {
    let any = false;
    for (const file of this.files) {
      const k = this.viewKey(file.path), v = this.viewed[k];
      if (v && (v.a !== (file.add ?? 0) || v.d !== (file.del ?? 0))) { delete this.viewed[k]; any = true; }
    }
    if (any) this.saveViewed();
  }

  toggleViewed(cx) {
    const file = this.files.find((f) => f.path === this.open);
    if (!file || !this.doc) return;
    const k = this.viewKey(file.path);
    if (this.isViewed(file)) {
      delete this.viewed[k];
      this.saveViewed();
      cx.notify();
      return;
    }
    this.viewed[k] = { a: file.add ?? 0, d: file.del ?? 0, h: this.doc.sum };
    this.saveViewed();
    const ordered = this.tree().filter((r) => !r.dir).map((r) => r.file);
    const at = ordered.findIndex((f) => f.path === file.path);
    const next = [...ordered.slice(at + 1), ...ordered.slice(0, Math.max(0, at))].find((f) => !this.isViewed(f));
    if (next) this.pick(next.path, cx);
    else cx.notify();
  }

  diffLayout(diffWidth, size) {
    if (this.mode !== "auto") return this.mode;
    if (!this.doc || this.doc.oneSided || diffWidth < SPLIT_MIN_WIDTH) return "unified";
    const needed = this.longest * charWidth(size) + this.gutter(size) + 24;
    return needed <= diffWidth / 2 ? "split" : "unified";
  }

  pick(path, cx) {
    if (this.openPath() === path) return;
    if (this.history) { if (!this.commit) return; this.commit.open = path; } else this.open = path;
    this.whole = false; this.gapBusy = null; this.hoverRow = null; this.setLines([]); this.note = null;
    const context = this.context;
    cx.spawn(async (cx) => {
      try { await this.loadPath(path, context, true); }
      catch (e) { if (this.current(context) && this.openPath() === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  toggleDir(row, cx) {
    const owner = this.treeOwner();
    if (row.open) owner.collapsed.add(row.path);
    else for (const folder of row.chain) owner.collapsed.delete(folder);
    owner.collapsedRev++;
    this.publish();
    cx.notify();
  }

  applyFold(cx) {
    const fold = shared(FOLD)?.[this.tab];
    if (!fold || fold.at === this.foldAt) return;
    this.foldAt = fold.at;
    const owner = this.treeOwner();
    owner.collapsed = new Set();
    if (fold.collapsed) for (const f of owner.files ?? NO_FILES) {
      const parts = f.path.split("/").slice(0, -1);
      parts.forEach((_, i) => owner.collapsed.add(parts.slice(0, i + 1).join("/")));
    }
    owner.collapsedRev++;
    cx.spawn(async () => this.publish());
  }

  pickRow(key, cx) {
    const row = this.treeIndex.get(key);
    if (!row) return;
    if (row.dir) this.toggleDir(row, cx);
    else this.pick(row.file.path, cx);
  }

  tree() {
    const owner = this.treeOwner(), files = owner.files ?? NO_FILES;
    if (this.treeFiles !== files || this.treeRev !== owner.collapsedRev) {
      this.treeFiles = files; this.treeRev = owner.collapsedRev;
      this.treeCache = treeRows(files, owner.collapsed);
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
      root: this.root, worktrees: this.worktrees, folded: this.treeOwner().collapsed.size > 0,
      foldable: Boolean((this.history ? this.commit?.files : this.files)?.length),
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

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 12; }

  diffText(row, v) {
    const pieces = this.doc?.styles?.get(lineKey(row));
    if (!pieces) return div().flex_1().min_w(0).truncate().child(hard(row.text || " "));
    const strong = row.kind === "+" ? v.plusWord : v.minusWord;
    return h_flex().flex_1().min_w(0).overflow_hidden().children(pieces.map((p) => div().flex_none().whitespace_nowrap()
      .when(p.marked, (e) => e.bg(strong).rounded(2)).child(hard(p.text))));
  }

  gapRow(row, v) {
    const hide = row.action === "hide", remaining = row.count - row.showing;
    const count = hide ? row.showing : Math.min(remaining, GAP_LINES);
    const words = `${count}${!hide && count < remaining ? ` of ${remaining}` : ""} unchanged line${count === 1 ? "" : "s"}`;
    const reading = !hide && this.gapBusy?.doc === this.doc && this.gapBusy.hunk === row.hunk;
    const clickable = Boolean(this.doc?.oldBlob);
    return h_flex().w_full().h(v.height).flex_none().px(10).gap(6).items_center().bg(v.t.surface)
      .font_family(".SystemUIFont").text_size(11).text_color(clickable ? v.t.accent : v.t.dim)
      .when(clickable, (e) => e.cursor_pointer())
      .child(div().flex_none().child(hide ? "▴" : "▾"))
      .child(div().min_w(0).truncate().child(clickable ? (reading ? "Reading context…" : `${hide ? "Hide" : "Show"} ${words}`) : words));
  }

  hunkRow(row, v) {
    const label = row.note ? `@@ -${row.old} +${row.next} @@ ${row.note}` : `@@ -${row.old} +${row.next} @@`;
    return div().w_full().px(12).h(v.height).flex_none().truncate().bg(v.t.raised).text_color(v.t.dim).child(hard(label));
  }

  lineNumber(n, v) {
    return div().w(v.gutter).flex_none().pr(6).text_right().whitespace_nowrap().text_color(v.t.dim).child(n === undefined || n === null ? "" : String(n));
  }

  noteButton(id, noted, v) {
    return div().id(id).w(20).h_full().flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
      .text_color(noted ? v.t.accent : v.t.dim)
      .hover((s) => s.bg(v.t.hover).text_color(v.t.foreground))
      .child(svg("assets/square-pen.svg").size(12).flex_none());
  }

  unifiedRow(row, index, v) {
    if (row.kind === "gap") return this.gapRow(row, v);
    if (row.kind === "hunk") return this.hunkRow(row, v);
    if (row.kind === "") return div().w_full().px(12).h(v.height).flex_none().truncate().text_color(v.t.dim).child(hard(row.text || " "));
    const bg = row.kind === "+" ? v.plus : row.kind === "-" ? v.minus : null;
    const signColor = row.kind === "+" ? v.t.ansi2 : row.kind === "-" ? v.t.ansi1 : v.t.dim;
    const sign = row.kind === " " ? "" : row.kind === "-" ? "-" : "+";
    const side = row.kind === "-" ? "old" : row.kind === "+" ? "new" : null;
    const line = row.kind === "-" ? row.old : row.kind === "+" ? row.next : null;
    const noted = Boolean(side && v.noted.has(`${side}:${line}`));
    const showPen = Boolean(side && (noted || v.hoverRow === `${index}:`));
    return h_flex().w_full().h(v.height).flex_none().items_center().when(Boolean(bg), (e) => e.bg(bg))
      .child(showPen ? this.noteButton(`note-u-${side}-${line}`, noted, v) : div().w(20).flex_none())
      .child(this.lineNumber(row.old, v))
      .child(this.lineNumber(row.next, v))
      .child(div().w(14).flex_none().text_center().text_color(signColor).child(sign))
      .child(this.diffText(row, v));
  }

  splitRow(row, index, v) {
    if (row.kind === "gap") return this.gapRow(row, v);
    if (row.kind === "hunk") return this.hunkRow(row, v);
    if (row.kind === "") return div().w_full().px(12).h(v.height).flex_none().truncate().text_color(v.t.dim).child(hard(row.text || " "));
    const half = (side, tag) => {
      const el = h_flex().flex_1().flex_basis(0).min_w(0).h_full().overflow_hidden().items_center();
      if (!side) return el.bg(v.emptySide);
      const bg = side.kind === "+" ? v.plus : side.kind === "-" ? v.minus : null;
      const changed = side.kind === "+" || side.kind === "-";
      const noted = changed && v.noted.has(`${tag}:${side.n}`);
      const showPen = changed && (noted || v.hoverRow === `${index}:${tag}`);
      return el.when(Boolean(bg), (e) => e.bg(bg))
        .child(showPen ? this.noteButton(`note-s-${tag}-${side.n}`, noted, v) : div().w(20).flex_none())
        .child(this.lineNumber(side.n, v)).child(this.diffText(side, v));
    };
    return h_flex().w_full().h(v.height).flex_none().child(half(row.left, "old")).child(div().w(1).h_full().flex_none().bg(v.t.border)).child(half(row.right, "new"));
  }

  onKey(e, cx) {
    const m = e.modifiers ?? {};
    if (m.control || m.alt || m.platform) return;
    if (e.key === "s") this.setMode(this.activeSide ? "unified" : "split", cx);
    else if (e.key === "w") this.toggleWhole(cx);
    else if (e.key === "v" && !this.history) this.toggleViewed(cx);
    else return;
    cx.stop_propagation();
  }

  barButton(t, id, label, active, onClick, tip, icon) {
    return h_flex().id(id).flex_none().h(22).px(7).gap(4).items_center().rounded(5).text_size(11).cursor_pointer()
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .text_color(active ? t.foreground : t.muted)
      .when(active, (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); this.handle.focus(); onClick(cx); })
      .when(Boolean(icon), (e) => e.child(svg(icon).size(12).flex_none()))
      .child(label);
  }

  treeRow(row, t) {
    const dir = row.dir, f = row.file, selected = !dir && this.openPath() === f.path, viewed = !dir && !this.history && this.isViewed(f);
    const color = dir ? t.foreground : viewed ? t.dim : t[STATUS_COLORS[f.status]] ?? t.dim;
    const guides = Array.from({ length: row.depth }, (_, i) => div().absolute().top(0).bottom(0).left(16 + i * 16).w(1).bg(t.border));
    return div().id(row.key).relative().h(26).w_full().flex_none().cursor_pointer()
      .when(selected, (e) => e.bg(t.selected)).when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .child(h_flex().size_full().pl(8 + row.depth * 16).pr(6).items_center()
        .child(svg(dir ? (row.open ? "assets/folder-open.svg" : "assets/folder.svg") : "assets/file.svg").size(16).flex_none().mr(6).text_color(viewed ? t.dim : t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(color).when(!dir && f.status === "D", (e) => e.line_through()).child(dir ? row.label : row.name))
        .when(viewed, (e) => e.child(svg("assets/check.svg").size(12).flex_none().ml(6).text_color(t.ansi2)))
        .when(dir && !row.open, (e) => e.child(div().ml(8).text_size(11).text_color(t.dim).child(String(row.count))))
        .when(!dir && (f.add > 0 || f.del > 0), (e) => e.child(h_flex().flex_none().ml(8).gap(6).text_size(12)
          .child(div().text_color(t.ansi2).child(`+ ${f.add}`)).child(div().text_color(t.ansi1).child(`- ${f.del}`)))))
      .children(guides)
      .when(selected, (e) => e.child(div().absolute().inset_0().border_1().border_color(t.input)));
  }

  commitRow(commit, t) {
    const selected = this.commit?.sha === commit.sha;
    return div().id(`commit:${commit.sha}`).relative().h(COMMIT_ROW).w_full().flex_none().cursor_pointer()
      .when(selected, (e) => e.bg(t.selected)).when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .child(h_flex().size_full().px(14).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().child(commit.subject))
        .when(commit.unpushed, (e) => e.child(div().id(`unpushed:${commit.sha}`).size(18).flex_none().flex().items_center().justify_center()
          .rounded(4).border_1().border_color(t.border).bg(t.raised).tooltip("Not pushed")
          .child(svg("assets/arrow-up.svg").size(12).text_color(t.muted)))))
      .when(selected, (e) => e.child(div().absolute().inset_0().border_1().border_color(t.input)));
  }

  historyEmpty() {
    if (!this.root) return this.loading ? LOADING : "No folder";
    const commit = this.commit;
    if (!commit) return this.commitsText === null ? "Loading commits…" : this.commits.length ? "Select a commit to view its changes" : "No commits";
    if (!commit.files) return "Loading commit…";
    return !commit.files.length ? "No changes in this commit" : commit.open ? "" : "Select a file to view its changes";
  }

  render(cx) {
    if (this.notesView) return this.notesView.render(cx);
    this.refreshIfDue(cx);
    this.applyFold(cx);
    const notesAll = shared(NOTES_SHARED) ?? {};
    const notesJson = JSON.stringify(notesAll);
    if (notesJson !== this.lastNotesJson) {
      this.lastNotesJson = notesJson;
      localStorage.setItem(NOTES_KEY, notesJson);
    }
    const history = this.history, commit = history ? this.commit : null, openPath = this.openPath();
    const repoNotes = this.root ? (notesAll[this.repoKey()] ?? []) : [];
    const noted = new Set();
    if (!history && this.open && this.doc?.anchors) {
      for (const n of repoNotes) {
        if (n.path !== this.open) continue;
        const m = relocateAnchor(n.anchor, this.doc.anchors);
        if (m) noted.add(`${m.side}:${m.line}`);
      }
    }
    const t = theme(), size = settings().font_size, family = settings().font_family;
    const style = { t, height: rowHeight(size), gutter: this.gutter(size), plus: tint(t.ansi2), minus: tint(t.ansi1), plusWord: tint(t.ansi2, "48"), minusWord: tint(t.ansi1, "48"), emptySide: tint(t.raised, "70"), noted, hoverRow: history ? null : this.hoverRow };
    const { width: savedWidth, collapsed } = this.layout();
    const treeWidth = this.clampTree(this.dragWidth ?? savedWidth);
    const diffWidth = this.viewPx / zoom() - (collapsed ? 0 : treeWidth + DIVIDER_HIT + (history ? FILES_WIDTH : 0));
    const side = this.diffLayout(diffWidth, size) === "split";
    this.activeSide = side;
    const rows = this.doc ? (side ? this.doc.split : this.doc.unified) : [];
    const shown = (history ? commit?.files ?? NO_FILES : this.files).find((f) => f.path === openPath);
    const shownViewed = !history && this.isViewed(shown);
    const empty = this.error || (history ? this.historyEmpty() : !this.files.length ? (this.loading ? LOADING : this.root ? "No uncommitted changes" : "No folder") : this.open ? "" : "Select a file to view its changes");
    this.showedLoading = empty === LOADING;
    const list = v_virtual_list("my-diff-rows", rows.length, style.height, (i) => String(i),
      (range) => rows.slice(range.start, range.end).map((row, idx) => side ? this.splitRow(row, range.start + idx, style) : this.unifiedRow(row, range.start + idx, style)))
      .track_scroll(this.scroll).size_full()
      .on_item_click((key, cx) => {
        const row = rows[Number(key)], pos = this.downPos;
        this.downPos = null;
        if (row?.kind === "gap") { this.expandGap(this.doc, row, cx); return; }
        if (!row || !pos || history) return;
        if (side) {
          const mid = (pos.w + 1) / 2;
          if (pos.x <= 24 && (row.left?.kind === "-" || row.left?.kind === "+")) this.noteAt("old", row.left.n);
          else if (pos.x >= mid && pos.x <= mid + 24 && (row.right?.kind === "+" || row.right?.kind === "-")) this.noteAt("new", row.right.n);
        } else if (pos.x <= 24 && (row.kind === "-" || row.kind === "+")) {
          this.noteAt(row.kind === "-" ? "old" : "new", row.kind === "-" ? row.old : row.next);
        }
      });
    const minW = Math.max(300, this.longest * charWidth(size) + style.gutter * 2 + 54);
    const wrap = (w) => div().id("my-diff-list-wrap").w_full().when(w > 0, (e) => e.min_w(w)).h_full()
      .on_hover((hovered, cx) => {
        if (!hovered && this.hoverRow !== null) { this.hoverRow = null; cx.notify(); }
      })
      .on_mouse_move((e, cx) => {
        const z = zoom();
        const y = e.local_position.y / z + (this.scroll.offset()?.y ?? 0);
        const index = Math.floor(y / style.height);
        let next = null;
        if (index >= 0 && index < rows.length) {
          const x = e.local_position.x / z, width = e.bounds.width / z;
          const tag = side ? (x >= (width + 1) / 2 ? "new" : "old") : "";
          next = `${index}:${tag}`;
        }
        if (next !== this.hoverRow) { this.hoverRow = next; cx.notify(); }
      })
      .on_mouse_down("left", (e) => { this.downPos = { x: e.local_position.x / zoom(), w: e.bounds.width / zoom() }; })
      .child(list);
    const diffPane = v_flex().flex_1().min_w(0).min_h(0)
      .child(h_flex().h(34).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(openPath ?? ""))
        .when(shown?.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${shown.add}`)))
        .when(shown?.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`-${shown.del}`)))
        .when(Boolean(openPath), (e) => e.child(h_flex().flex_none().gap(6).items_center()
          .child(h_flex().flex_none().rounded(6).gap(1).p(2).bg(t.surface)
            .child(this.barButton(t, "md-unified", "Unified", this.mode === "unified", (cx) => this.setMode("unified", cx), "Show one column (S)"))
            .child(this.barButton(t, "md-split", "Split", this.mode === "split", (cx) => this.setMode("split", cx), "Show side by side (S)"))
            .child(this.barButton(t, "md-auto", "Auto", this.mode === "auto", (cx) => this.setMode("auto", cx), "Choose layout automatically")))
          .child(this.barButton(t, "md-whole", "Whole file", this.whole, (cx) => this.toggleWhole(cx), this.whole ? "Show changes only (W)" : "Show the whole file (W)"))
          .when(!history, (e) => e.child(this.barButton(t, "md-viewed", "Viewed", shownViewed, (cx) => this.toggleViewed(cx), shownViewed ? "Unmark viewed (V)" : "Mark viewed and go to next (V)", "assets/check.svg")))))
        .when(!history && Boolean(this.root), (e) => e.child(this.barButton(t, "md-notes", repoNotes.length ? `Notes (${repoNotes.length})` : "Notes", false, () => this.openNotes(), "View and copy review notes"))))
      .child(div().flex_1().min_h(0).relative().when(Boolean(family), (e) => e.font_family(family)).text_size(size)
        .child(side ? wrap(0) : div().id("my-diff-x").size_full().overflow_x_scrollbar()
          .child(wrap(minW)))
        .child(Scrollbar.vertical("my-diff-rows").viewport_from_layout().absolute().inset_0())
        .when(!rows.length && Boolean(empty), (e) => e.child(div().absolute().inset_0().flex().items_center().justify_center().text_size(13).text_color(t.dim).child(empty)))
        .when(Boolean(this.doc?.cut), (e) => e.child(div().absolute().bottom(8).right(16).px(8).py(3).rounded(6).bg(t.raised).text_size(11).text_color(t.muted).child(`Only the first ${DIFF_MOST} lines are shown`))))
      .when(Boolean(this.note), (e) => e.child(div().px(14).py(8).text_size(11).text_color(t.ansi1).child(this.note)));
    const listBox = (id, items, keyOf, row, click, height = 26) => div().flex_1().min_h(0).relative()
      .child(div().absolute().inset_0().py(4).child(v_virtual_list(id, items.length, height, (i) => keyOf(items[i]),
        (range) => items.slice(range.start, range.end).map(row)).on_item_click(click).size_full()))
      .child(Scrollbar.vertical(id).absolute().inset_0());
    const tree = history && !commit ? NO_FILES : this.tree();
    const switcher = h_flex().h(34).flex_none().px(8).items_center().border_b(1).border_color(t.border)
      .child(h_flex().flex_none().rounded(6).gap(1).p(2).bg(t.surface)
        .child(this.barButton(t, "md-changes", "Changes", !history, (cx) => this.setView(false, cx), "Show uncommitted changes"))
        .child(this.barButton(t, "md-history", "History", history, (cx) => this.setView(true, cx), "Show commits")));
    const fileList = (id) => listBox(id, tree, (row) => row.key, (row) => this.treeRow(row, t), (key, cx) => this.pickRow(key, cx));
    const count = commit?.files?.length;
    const filesPane = history && v_flex().w(FILES_WIDTH).flex_none().min_h(0).border_r(1).border_color(t.border)
      .child(h_flex().h(34).flex_none().px(12).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(div().truncate().child(count === undefined ? "" : `${count} file${count === 1 ? "" : "s"}`)))
      .child(fileList("my-diff-commit-files"));
    const treePane = v_flex().w(treeWidth).flex_none().min_h(0)
      .child(switcher)
      .child(history
        ? listBox("my-diff-commits", this.commits, (c) => c.sha, (c) => this.commitRow(c, t), (key, cx) => this.openCommit(key, cx), COMMIT_ROW)
        : fileList("my-diff-files"))
      .when(!history && this.limited, (e) => e.child(div().px(12).py(4).border_t(1).border_color(t.border).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")));
    const hot = Boolean(this.drag) || this.hoverDivider;
    const divider = div().id("my-diff-divider").relative().w(DIVIDER_HIT).flex_none().cursor_col_resize()
      .on_hover((hovered, cx) => { this.hoverDivider = hovered; cx.notify(); })
      .on_mouse_down("left", (e) => this.startDrag(e, treeWidth))
      .child(div().absolute().top(0).bottom(0).left((DIVIDER_HIT - 1) / 2).w(1).bg(hot ? t.accent : t.border));
    return v_flex().id("my-diff")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((size, cx) => {
        if (size.width !== this.viewPx) { this.viewPx = size.width; cx.notify(); }
        this.bind(size, cx);
      })
      .on_window_mouse_move((e, cx) => this.moveDrag(e, cx))
      .on_window_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().flex_1().min_h(0).items_stretch().when(!collapsed, (e) => e.child(treePane).child(divider)).when(!collapsed && history, (e) => e.child(filesPane)).child(diffPane));
  }
}
