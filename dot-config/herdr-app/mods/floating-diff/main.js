import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, Textarea, TextareaState, v_virtual_list } from "gpui-base";
import { spaces, panes, machines, exec, hc, agents, notify, readTextFile, watchFolder, theme, settings, window, shared, setShared, props, openOverlay, closeOverlay, nextCommand, checking } from "herdr";

const MOD = "floating-diff", DIALOG_W = "85%", DIALOG_H = "85%", FLOAT_CONTEXT = "floating_diff_inner", BACK_ACTION = "floating_diff:back", REFOCUS_MS = 300;
const LAYOUT = "floating-diff.layout", DETACHED = "detached HEAD", LOADING = "Loading changes…", NOT_A_REPO = "Not a git repository";
const TREE_WIDTH = 340, TREE_MIN = 160, TREE_MAX_SHARE = 0.6, DIVIDER_HIT = 7, SPLIT_MIN_WIDTH = 760, MODE_KEY = "floating-diff.mode", VIEWED_KEY = "floating-diff.viewed", VIEWED_MOST = 800, NOTES_KEY = "floating-diff.notes", NOTES_SHARED = "floating-diff.notes", OUTDATED_SHARED = "floating-diff.outdated";

function folderOf(s, ps) {
  const tabs = s.tabs ?? [];
  const shown = new Set(tabs.filter((c) => c.active).map((c) => c.id));
  const all = new Set(tabs.map((c) => c.id));
  return ps.find((p) => shown.has(p.tab) && p.focused && p.cwd)?.cwd
    || ps.find((p) => shown.has(p.tab) && p.cwd)?.cwd
    || ps.find((p) => all.has(p.tab) && p.cwd)?.cwd
    || s.folder || null;
}
const SECTION_WEIGHT = 6, SECTION_MIN_H = 84, SECTION_GAP = 8, SECTION_PAD = 8, GRIP_W = 28;
const CONTEXT = 3, WHOLE = 100000, GAP_LINES = 80, EXPANDED_LINES = 640, COMMITS_SHOWN = 50, COMMIT_ROW = 48, FILES_WIDTH = 260, NO_FILES = [];
const COMPOSER_H = 94, NOTE_LINE_H = 18, NOTE_CHROME_H = 48, DIM_DELAY_MS = 150, SCROLLBAR_W = 6;
const SHOW = ["show", "--format=", "--diff-merges=first-parent", "--no-renames"];
const READ_CONTEXT = 'git cat-file blob "$1" | LC_ALL=C awk -v first="$2" -v last="$3" \'NR >= first {print substr($0, 1, 8004)} NR == last {exit}\'';
const COUNT_BLOB_LINES = 'git cat-file blob "$1" | LC_ALL=C awk \'END {print NR}\'';
const blobLineCounts = new Map();

async function countBlobLines(blob, root, on) {
  if (!blob) return 0;
  const key = `${on ?? ""}|${root}|${blob}`;
  if (blobLineCounts.has(key)) return blobLineCounts.get(key);
  try {
    const r = await exec("sh", ["-c", COUNT_BLOB_LINES, "floating-diff-count", blob], { cwd: root, on });
    const n = r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
    if (r.code === 0) blobLineCounts.set(key, n);
    return n;
  } catch {
    return 0;
  }
}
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

async function readBranchCounts(git) {
  const counts = await git(["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]);
  let behind = 0, ahead = 0, hasUpstream = false;
  if (counts.code === 0) {
    hasUpstream = true;
    const [b, a] = counts.stdout.trim().split(/\s+/);
    behind = Number(b) || 0;
    ahead = Number(a) || 0;
  } else {
    const unpushed = await git(["rev-list", "--count", "HEAD", "--not", "--remotes"]);
    if (unpushed.code === 0) ahead = Number(unpushed.stdout.trim()) || 0;
  }
  return { behind, ahead, hasUpstream };
}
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

function diffAnchors(parsed, expanded = null) {
  const lines = new Map();
  const hunks = parsed.hunks ?? [];
  const addExpanded = (list, oldStart, nextStart) => {
    for (let j = 0; j < list.length; j++) {
      const text = list[j];
      const before = j > 0 ? list[j - 1] : null;
      const after = j + 1 < list.length ? list[j + 1] : null;
      const oldLine = oldStart + j;
      const newLine = nextStart + j;
      if (!lines.has("old" + oldLine)) lines.set("old" + oldLine, { side: "old", line: oldLine, kind: " ", text, before, after });
      if (!lines.has("new" + newLine)) lines.set("new" + newLine, { side: "new", line: newLine, kind: " ", text, before, after });
    }
  };
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h];
    for (const side of ["old", "new"]) {
      const take = side === "new" ? "+" : "-";
      const list = hunk.lines.filter((l) => l.kind === take || l.kind === " ");
      const start = side === "new" ? hunk.next : hunk.old;
      for (let i = 0; i < list.length; i++) {
        const text = list[i].raw ?? list[i].text;
        const before = list[i - 1] ? (list[i - 1].raw ?? list[i - 1].text) : null;
        const after = list[i + 1] ? (list[i + 1].raw ?? list[i + 1].text) : null;
        const at = { side, line: start + i, kind: list[i].kind, text, before, after };
        lines.set(side + at.line, at);
      }
    }
    const entry = expanded?.get(h);
    const area = entry && (entry.top.length || entry.bottom.length) ? hunkGap(hunks, h) : null;
    if (area) {
      if (entry.top.length) addExpanded(entry.top, area.old, area.next);
      if (entry.bottom.length) {
        const skipped = area.count - entry.bottom.length;
        addExpanded(entry.bottom, area.old + skipped, area.next + skipped);
      }
    }
  }
  const tailEntry = expanded?.get(hunks.length);
  const tailArea = tailEntry?.top?.length ? trailingGap(hunks, parsed.oldLines) : null;
  if (tailArea) addExpanded(tailEntry.top, tailArea.old, tailArea.next);
  return lines;
}

const noteEndLine = (anchor) => anchor.endLine ?? anchor.line;
const noteLinesList = (anchor) => Array.isArray(anchor.lines) && anchor.lines.length ? anchor.lines : [anchor.text ?? ""];

function noteKindLabel(anchor) {
  if (anchor.kind === "added" || anchor.kind === "removed" || anchor.kind === "context") return anchor.kind;
  if (anchor.endLine != null && anchor.endLine !== anchor.line) return anchor.side === "old" ? "old" : "new";
  return anchor.side === "old" ? "removed" : "added";
}

function noteRangeLabel(anchor, range = null) {
  const start = range?.start ?? anchor.line, end = range?.end ?? noteEndLine(anchor);
  const label = noteKindLabel(anchor);
  return start === end ? `line ${start} (${label})` : `lines ${start}-${end} (${label})`;
}

function relocateAnchor(anchor, candidates) {
  if (!anchor || !candidates) return null;
  const side = anchor.side, start = anchor.line, end = noteEndLine(anchor), span = end - start;
  const lines = noteLinesList(anchor);
  const firstText = anchor.text ?? lines[0] ?? "";
  const lastText = anchor.endText ?? lines[lines.length - 1] ?? firstText;
  const directStart = candidates.get(side + start);
  const directEnd = span === 0 ? directStart : candidates.get(side + end);
  if (directStart && directEnd && directStart.text === firstText && directEnd.text === lastText) {
    return { side, start, end };
  }
  let match = null;
  for (const line of candidates.values()) {
    if (line.side !== side || line.text !== firstText) continue;
    if (anchor.before != null && anchor.before !== line.before) continue;
    const tail = span === 0 ? line : candidates.get(side + (line.line + span));
    if (!tail || tail.text !== lastText) continue;
    if (anchor.after != null && anchor.after !== tail.after) continue;
    if (match) return null;
    match = { side, start: line.line, end: line.line + span };
  }
  return match;
}

function dedentLines(lines) {
  const raw = lines.map((l) => String(l ?? ""));
  let min = Infinity;
  for (const line of raw) {
    if (!line.trim()) continue;
    let cols = 0;
    for (const ch of line) {
      if (ch === " ") cols++;
      else if (ch === "\t") cols += 4 - (cols % 4);
      else break;
    }
    if (cols < min) min = cols;
    if (min === 0) break;
  }
  if (!min || min === Infinity) return raw;
  return raw.map((line) => {
    if (!line.trim()) return "";
    let cols = 0, i = 0;
    for (; i < line.length && cols < min; i++) {
      const ch = line[i];
      if (ch === " ") cols++;
      else if (ch === "\t") cols += 4 - (cols % 4);
      else break;
    }
    return " ".repeat(Math.max(0, cols - min)) + line.slice(i);
  });
}

function codeFence(lines) {
  let max = 2;
  for (const line of lines) {
    for (const m of String(line).match(/`+/g) ?? []) {
      if (m.length > max) max = m.length;
    }
  }
  return "`".repeat(max + 1);
}

function formatReviewNotes(notes, outdated = null) {
  return ["Review notes:", ...notes.map((note, idx) => {
    const a = note.anchor, start = a.line, end = noteEndLine(a), kind = noteKindLabel(a);
    const loc = start === end ? `${note.path}:${start}` : `${note.path}:${start}-${end}`;
    const tag = outdated?.has(note.id) ? " [Outdated]" : "";
    const lines = dedentLines(noteLinesList(a));
    const label = lines.length > 1 ? "Lines:" : "Line:";
    const fence = codeFence(lines);
    const snippet = `${label}\n${fence}\n${lines.join("\n")}\n${fence}`;
    return `${idx + 1}. ${loc} (${kind})${tag}\n${snippet}\nNote: ${note.body}`;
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

function trailingGap(hunks, oldLines) {
  if (!hunks.length || !(oldLines > 0)) return null;
  const last = hunks[hunks.length - 1];
  const old = last.old + Math.max(1, last.oldCount);
  const next = last.next + Math.max(1, last.nextCount);
  const count = oldLines - old + 1;
  return count > 0 ? { kind: "gap", hunk: hunks.length, old, next, count } : null;
}

function pushGapRows(rows, area, entry, canDown, canUp, same) {
  const top = entry?.top ?? [], bottom = entry?.bottom ?? [];
  const remaining = Math.max(0, area.count - top.length - bottom.length);
  top.forEach((text, j) => rows.push(same({ text, old: area.old + j, next: area.next + j })));
  if (top.length) rows.push({ ...area, action: "hide", dir: "down", showing: top.length, remaining });
  if (remaining > 0) {
    if (canDown && canUp) {
      rows.push({ ...area, action: "show", dir: "down", showing: top.length, remaining });
      if (remaining > GAP_LINES) rows.push({ ...area, action: "show", dir: "up", showing: bottom.length, remaining });
    } else if (canDown) {
      rows.push({ ...area, action: "show", dir: "down", showing: top.length, remaining });
    } else if (canUp) {
      rows.push({ ...area, action: "show", dir: "up", showing: bottom.length, remaining });
    }
  }
  if (bottom.length) rows.push({ ...area, action: "hide", dir: "up", showing: bottom.length, remaining });
  const skipped = area.count - bottom.length;
  bottom.forEach((text, j) => rows.push(same({ text, old: area.old + skipped + j, next: area.next + skipped + j })));
}

function hunkHeading(rows, hunks, i, expanded, same) {
  const area = hunkGap(hunks, i);
  if (area) pushGapRows(rows, area, expanded?.get(i), i > 0, true, same);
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
  const tail = trailingGap(doc.hunks, doc.oldLines);
  if (tail) pushGapRows(rows, tail, expanded?.get(doc.hunks.length), true, false, unifiedSame);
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
  const tail = trailingGap(doc.hunks, doc.oldLines);
  if (tail) pushGapRows(rows, tail, expanded?.get(doc.hunks.length), true, false, splitSame);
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

function dialogButton(id, label, t, action, enabled = true, primary = false) {
  return div().id(id).flex_none().px(10).py(5).rounded(6).text_size(12)
    .text_color(!enabled ? t.dim : primary ? t.solid_foreground : t.foreground)
    .when(enabled, (e) => e.bg(primary ? t.solid : t.raised).cursor_pointer().hover((s) => s.opacity(0.88))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action))
    .when(!enabled, (e) => e.bg(t.raised).opacity(0.5))
    .child(label);
}

function dialogClose(id, t, onClose) {
  return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
    .hover((s) => s.bg(t.hover)).tooltip("Close").on_click(onClose)
    .child(svg("assets/x.svg").size(14).text_color(t.muted));
}

function outdatedBadge(t) {
  return div().flex_none().px(5).py(1).rounded(4).bg(tint(t.ansi3, "26")).text_size(10.5).font_medium().text_color(t.ansi3).child("Outdated");
}

function repoOutdated(repoKey) {
  return new Set((shared(OUTDATED_SHARED) ?? {})[repoKey] ?? []);
}

function persistOutdated(repoKey, ids) {
  const all = shared(OUTDATED_SHARED) ?? {};
  const nextList = [...ids].sort();
  const prevList = all[repoKey] ?? [];
  if (prevList.length === nextList.length && prevList.every((id, i) => id === nextList[i])) return false;
  setShared(OUTDATED_SHARED, { ...all, [repoKey]: nextList });
  return true;
}

async function readAnchorsForFile(file, root, on, hasHead) {
  if (file.fresh || (!hasHead && file.status === "A")) {
    const text = await readTextFile(`${root}/${file.path}`, { on }).catch(() => null);
    if (text === null || text.includes("\0")) return new Map();
    return diffAnchors(addedDiff(text));
  }
  const r = await exec("git", [...READ, "diff", `--unified=${CONTEXT}`, ...(hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--", file.path], { cwd: root, on });
  if (r.code !== 0) return null;
  const parsed = parseDiff(r.stdout);
  if (parsed.conflict || parsed.binary || !parsed.hunks.length) return new Map();
  return diffAnchors(parsed);
}

function persistNotes(repoKey, list) {
  const all = shared(NOTES_SHARED) ?? {};
  const next = { ...all, [repoKey]: list };
  setShared(NOTES_SHARED, next);
  try { localStorage.setItem(NOTES_KEY, JSON.stringify(next)); } catch {}
  const live = new Set(list.map((n) => n.id));
  const prevOutdated = (shared(OUTDATED_SHARED) ?? {})[repoKey];
  if (prevOutdated?.some((id) => !live.has(id))) {
    persistOutdated(repoKey, prevOutdated.filter((id) => live.has(id)));
  }
}

class DiffScroller {
  constructor(id) {
    this.id = id;
    this.top = 0;
    this.height = 0;
    this.left = 0;
    this.vw = 0;
    this.content = 0;
    this.sizes = [];
    this.offsets = [0];
    this.dragging = null;
    this.pending = null;
  }

  measure(sizes) {
    const offsets = new Array(sizes.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < sizes.length; i++) offsets[i + 1] = offsets[i] + sizes[i];
    this.sizes = sizes;
    this.offsets = offsets;
    this.clamp();
  }

  total() {
    return this.offsets[this.offsets.length - 1] ?? 0;
  }

  range(horizontal) {
    return horizontal ? Math.max(this.content, this.vw) : this.vw;
  }

  clamp() {
    this.top = Math.max(0, Math.min(this.top, Math.max(0, this.total() - this.height)));
  }

  clampX(horizontal) {
    this.left = horizontal ? Math.max(0, Math.min(this.left, Math.max(0, this.range(true) - this.vw))) : 0;
  }

  setContent(px, horizontal) {
    this.content = px;
    this.clampX(horizontal);
  }

  reset() {
    this.top = 0;
    this.left = 0;
    this.pending = null;
  }

  indexAt(y) {
    const at = this.top + y;
    let lo = 0, hi = this.sizes.length - 1;
    if (hi < 0 || at < 0 || at >= this.total()) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  reveal(index, align = "nearest") {
    this.pending = { index, align };
  }

  applyPending() {
    if (!this.pending || !this.height) return;
    const { index, align } = this.pending;
    this.pending = null;
    if (index < 0 || index >= this.sizes.length) return;
    const a = this.offsets[index], b = this.offsets[index + 1];
    if (align === "top") this.top = a;
    else if (align === "center") this.top = a - (this.height - (b - a)) / 2;
    else if (a < this.top) this.top = a;
    else if (b > this.top + this.height) this.top = b - this.height;
    this.clamp();
  }

  moveThumb(e, horizontal) {
    if (!this.dragging) return false;
    if (e.pressed_button !== "left") { this.dragging = null; return true; }
    const d = this.dragging;
    if (d.axis === "x") {
      const range = this.range(horizontal), thumb = Math.max(24, (this.vw * this.vw) / Math.max(1, range));
      this.left = d.start + (e.position.x / zoom() - d.pos) * (range - this.vw) / Math.max(1, this.vw - thumb);
      this.clampX(horizontal);
    } else {
      const total = this.total(), thumb = Math.max(24, (this.height * this.height) / Math.max(1, total));
      this.top = d.start + (e.position.y / zoom() - d.pos) * (total - this.height) / Math.max(1, this.height - thumb);
      this.clamp();
    }
    return true;
  }

  endThumb() {
    if (!this.dragging) return false;
    this.dragging = null;
    return true;
  }

  thumb(t, axis, pos, size, start) {
    const el = div().id(`${this.id}-thumb-${axis}`).absolute().rounded(3).bg(t.border)
      .hover((s) => s.bg(t.input ?? t.muted))
      .on_mouse_down("left", (ev, cx) => { this.dragging = start(ev); cx.stop_propagation(); });
    return axis === "x" ? el.bottom(1).left(pos).h(SCROLLBAR_W).w(size) : el.right(1).top(pos).w(SCROLLBAR_W).h(size);
  }

  view(t, horizontal, renderItem, onHoverOut) {
    this.applyPending();
    const n = this.sizes.length;
    const start = n ? Math.max(0, this.indexAt(0)) : 0;
    let end = start;
    while (end < n && this.offsets[end] < this.top + this.height + 1) end++;
    if (!this.height) end = Math.min(n, 60);
    const items = [];
    for (let i = start; i < end; i++) items.push(renderItem(i));
    const total = this.total();
    const overY = total > this.height + 1 && this.height > 0;
    const thumbY = overY ? Math.max(24, (this.height * this.height) / total) : 0;
    const thumbTop = overY ? ((this.height - thumbY) * this.top) / (total - this.height) : 0;
    const range = this.range(horizontal);
    const overX = horizontal && range > this.vw + 1 && this.vw > 0;
    const thumbX = overX ? Math.max(24, (this.vw * this.vw) / range) : 0;
    const thumbLeft = overX ? ((this.vw - thumbX) * this.left) / (range - this.vw) : 0;
    return div().id(this.id).relative().size_full().overflow_hidden()
      .on_hover((hovered, cx) => { if (!hovered && onHoverOut) onHoverOut(cx); })
      .on_size_change((size, cx) => {
        const z = zoom(), h = size.height / z, w = size.width / z;
        if (Math.abs(h - this.height) < 0.5 && Math.abs(w - this.vw) < 0.5) return;
        this.height = h;
        this.vw = w;
        this.clamp();
        this.clampX(horizontal);
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        const z = zoom(), dx = (e.delta.x ?? 0) / z, dy = e.delta.y / z;
        const prevTop = this.top, prevLeft = this.left;
        if (!horizontal) this.top -= dy;
        else if (e.modifiers?.shift && dx === 0) this.left -= dy;
        else if (Math.abs(dx) > Math.abs(dy)) this.left -= dx;
        else this.top -= dy;
        this.clamp();
        this.clampX(horizontal);
        if (this.top !== prevTop || this.left !== prevLeft) cx.notify();
      })
      .child(v_flex().absolute().left(0).right(0).top((this.offsets[start] ?? 0) - this.top).children(items))
      .when(overY, (e) => e.child(this.thumb(t, "y", thumbTop, thumbY, (ev) => ({ axis: "y", pos: ev.position.y / zoom(), start: this.top }))))
      .when(overX, (e) => e.child(this.thumb(t, "x", thumbLeft, thumbX, (ev) => ({ axis: "x", pos: ev.position.x / zoom(), start: this.left }))));
  }
}

class ReviewNotes {
  init(cx) {
    const p = props();
    this.id = p.overlay;
    this.info = p.reviewNotes;
    this.copied = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  notes() {
    return (shared(NOTES_SHARED) ?? {})[this.info.repoKey] ?? [];
  }

  drop(id, cx) {
    this.copied = false;
    persistNotes(this.info.repoKey, this.notes().filter((n) => n.id !== id));
    cx.notify();
  }

  openSend() {
    closeOverlay(this.id);
    openOverlay({
      mod: MOD,
      kind: "dialog",
      width: 500,
      height: 340,
      props: {
        sendNotes: {
          repoKey: this.info.repoKey,
          root: this.info.root,
          branch: this.info.branch,
          spaceId: this.info.spaceId ?? null,
        },
      },
    });
  }

  render() {
    const t = theme(), family = settings().font_family, i = this.info, notes = this.notes(), outdated = repoOutdated(i.repoKey);
    const repo = i.root ? i.root.split("/").filter(Boolean).pop() : "";
    return v_flex().id("floating-diff-notes").track_focus(this.handle).w_full().h_full().min_h(0).p(16).gap(10)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(this.id); cx.stop_propagation(); } })
      .bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).font_semibold().text_size(15).truncate().child(i.branch ? `Review notes · ${repo} (${i.branch})` : `Review notes · ${repo}`))
        .child(dialogClose("notes-close", t, () => closeOverlay(this.id))))
      .child(div().flex_1().min_h(0).relative().child(v_flex().id("floating-diff-note-list").absolute().inset_0().overflow_y_scroll().gap(8)
        .when(!notes.length, (e) => e.child(div().text_color(t.dim).child("Drag across diff lines or click the gutter pen icon to add a note.")))
        .children(notes.map((n) => {
          const stale = outdated.has(n.id);
          const lines = dedentLines(noteLinesList(n.anchor));
          const codeBox = v_flex().w_full().min_w(0).px(8).py(6).rounded(4).border_1().border_color(t.border).bg(t.background).overflow_hidden()
            .when(Boolean(family), (e) => e.font_family(family))
            .text_size(11.5).text_color(t.muted)
            .children(lines.map((line) => {
              const shown = untab(String(line ?? "")).replace(/^ +/, (s) => "\u00a0".repeat(s.length));
              return div().min_w(0).line_height("16px").whitespace_normal().child(shown || " ");
            }));
          return v_flex().flex_none().p(8).gap(6).rounded(6).bg(t.surface)
            .when(stale, (e) => e.border_1().border_color(tint(t.ansi3, "66")))
            .child(h_flex().items_center().gap(6)
              .child(div().flex_1().min_w(0).truncate().text_size(12).child(`${n.path} · ${noteRangeLabel(n.anchor)}`))
              .when(stale, (e) => e.child(outdatedBadge(t)))
              .child(dialogButton("remove-" + n.id, "Remove", t, (_e, cx) => this.drop(n.id, cx))))
            .child(codeBox)
            .child(div().text_size(12.5).child(n.body));
        }))
      ).child(Scrollbar.vertical("floating-diff-note-list").absolute().inset_0()))
      .child(h_flex().justify_end().gap(8)
        .child(dialogButton("notes-copy", this.copied ? "Copied" : "Copy notes", t, (_e, cx) => {
          cx.write_to_clipboard(formatReviewNotes(notes, repoOutdated(i.repoKey)));
          this.copied = true; cx.notify();
        }, notes.length > 0, false))
        .child(dialogButton("notes-send", "Send to agent", t, () => this.openSend(), notes.length > 0, true)));
  }
}

class SendNotes {
  init(cx) {
    const p = props();
    this.id = p.overlay;
    this.info = p.sendNotes;
    this.busy = null;
    this.error = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  notes() {
    return (shared(NOTES_SHARED) ?? {})[this.info.repoKey] ?? [];
  }

  agentList() {
    const sid = this.info.spaceId;
    const all = agents();
    return [...all.filter((a) => a.space === sid), ...all.filter((a) => a.space !== sid)];
  }

  send(agent, cx) {
    if (!agent || this.busy) return;
    const notes = this.notes();
    if (!notes.length) { closeOverlay(this.id); return; }
    this.busy = agent.address;
    this.error = null;
    cx.notify();
    const sentIds = new Set(notes.map((n) => n.id));
    const text = formatReviewNotes(notes, repoOutdated(this.info.repoKey));
    const label = agent.program?.name ?? agent.app ?? agent.address;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["send", agent.address, text]);
        if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `hc send exited with code ${r.code}`);
        const remaining = this.notes().filter((n) => !sentIds.has(n.id));
        persistNotes(this.info.repoKey, remaining);
        notify({ title: "Git Diff", body: `Sent ${notes.length} note${notes.length === 1 ? "" : "s"} to ${label}`, level: "success" });
        closeOverlay(this.id);
      } catch (e) {
        this.busy = null;
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  render() {
    const t = theme(), notes = this.notes(), list = this.agentList();
    return v_flex().id("floating-diff-send").track_focus(this.handle).w_full().h_full().min_h(0).p(16).gap(10)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(this.id); cx.stop_propagation(); } })
      .bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).font_semibold().text_size(15).truncate().child(`Send ${notes.length} note${notes.length === 1 ? "" : "s"} to agent`))
        .child(dialogClose("send-close", t, () => closeOverlay(this.id))))
      .child(div().flex_1().min_h(0).relative().child(v_flex().id("floating-diff-agent-list").absolute().inset_0().overflow_y_scroll().gap(4)
        .when(!list.length, (e) => e.child(div().text_color(t.dim).child("No running agents found.")))
        .children(list.map((a) => {
          const sending = this.busy === a.address;
          return h_flex().id(`agent-${a.address}`).h(34).px(10).gap(8).flex_none().items_center().rounded(6)
            .bg(sending ? t.selected : t.surface)
            .when(!this.busy, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.send(a, cx)))
            .child(div().size(7).flex_none().rounded(4).bg(t[a.status] ?? t.unknown))
            .child(div().flex_none().font_semibold().child(a.program?.name ?? a.app ?? "Agent"))
            .child(div().flex_none().text_size(11.5).text_color(t.muted).child(sending ? "sending…" : a.status))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${a.space_name} / ${a.tab_name}`))
            .child(div().flex_none().text_size(11).text_color(t.dim).child(a.address));
        }))
      ).child(Scrollbar.vertical("floating-diff-agent-list").absolute().inset_0()))
      .when(Boolean(this.error), (e) => e.child(div().text_size(11.5).text_color(t.ansi1).child(this.error)))
      .child(div().text_size(11).text_color(t.dim).child("Click an agent to send notes with hc send and clear them."));
  }
}

const SHORTCUTS = [
  ["1", "Focus Files section"],
  ["2", "Focus Commits section"],
  ["p", "Pull changes"],
  ["s", "Switch Unified and Split view"],
  ["w", "Toggle Whole file and changes only"],
  ["v", "Mark file as Viewed and open next"],
  ["f", "Toggle full screen"],
  ["Enter", "Save note inside the inline note box"],
  ["Shift+Enter", "New line inside the inline note box"],
  ["Esc", "Clear selection, close note, or close dialog"],
  ["?", "Show or hide shortcuts"],
  ["Drag lines", "Select diff lines to add an inline note"],
];

class ShortcutsDialog {
  init(cx) {
    this.id = props().overlay;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  render() {
    const t = theme();
    return v_flex().id("floating-diff-shortcuts").track_focus(this.handle).w_full().h_full().p(16).gap(10)
      .on_key_down((e, cx) => {
        if (e.key === "escape" || e.key === "?" || e.key_char === "?") { closeOverlay(this.id); cx.stop_propagation(); }
      })
      .bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().font_semibold().text_size(15).child("Shortcuts"))
        .child(dialogClose("shortcuts-close", t, () => closeOverlay(this.id))))
      .child(v_flex().gap(6).children(SHORTCUTS.map(([key, desc]) =>
        h_flex().items_center().gap(12).py(2)
          .child(div().w(96).flex_none().px(6).py(2).rounded(4).border_1().border_color(t.border).bg(t.surface).text_size(11.5).text_center().text_color(t.foreground).child(key))
          .child(div().flex_1().min_w(0).text_color(t.muted).child(desc)))));
  }
}

export default class MyDiff extends View {
  init(_props, cx) {
    const p = props();
    if (p?.reviewNotes) {
      this.overlayView = new ReviewNotes();
      this.overlayView.init(cx);
      return;
    }
    if (p?.sendNotes) {
      this.overlayView = new SendNotes();
      this.overlayView.init(cx);
      return;
    }
    if (p?.shortcuts) {
      this.overlayView = new ShortcutsDialog();
      this.overlayView.init(cx);
      return;
    }
    this.overlay = p?.overlay;
    this.full = false;
    this.overrideRoot = null;
    this.worktreeOpen = false;
    this.files = []; this.loaded = false; this.doc = null; this.linesText = ""; this.longest = 0; this.gutterChars = 4; this.collapsed = new Set(); this.collapsedRev = 0; this.worktrees = [];
    this.drag = null; this.dragWidth = null; this.hoverDivider = false; this.viewPx = 0; this.viewH = 0; this.sectionSplit = null; this.sectionDrag = null; this.hoverGrip = false; this.whole = false; this.gapBusy = null; this.hoverRow = null;
    this.history = false; this.commits = []; this.commitsText = null; this.commit = null;
    this.pulling = false; this.pullAt = 0; this.pushing = false; this.ahead = 0; this.behind = 0; this.hasUpstream = false; this.countsSeq = 0;
    this.measuredCol = null; this.cursor = null; this.selection = null; this.lineDrag = null; this.composer = null;
    this.fileLoading = false; this.dimStale = false; this.loadSeq = 0; this.outdatedSeq = 0; this.pendingRevealRow = null; this.pendingRevealComposer = false;
    this.handle = cx.focus_handle();
    cx.bind_keys([{ keystroke: "escape", action: BACK_ACTION, context: FLOAT_CONTEXT }]);
    this.diffScroll = new DiffScroller("floating-diff-rows");
    const savedMode = localStorage.getItem(MODE_KEY);
    this.mode = savedMode === "split" || savedMode === "unified" ? savedMode : "auto";
    try { this.viewed = JSON.parse(localStorage.getItem(VIEWED_KEY) ?? "{}") ?? {}; } catch { this.viewed = {}; }
    if (shared(NOTES_SHARED) === undefined) {
      try { setShared(NOTES_SHARED, JSON.parse(localStorage.getItem(NOTES_KEY) ?? "{}") ?? {}); } catch { setShared(NOTES_SHARED, {}); }
    }
    this.lastNotesJson = JSON.stringify(shared(NOTES_SHARED) ?? {});
    const activeSpace = spaces().find((s) => s.active) ?? null;
    this.spaceId = p?.spaceId ?? activeSpace?.id ?? null;
    this.machine = p?.machine !== undefined ? p.machine : (activeSpace?.machine ?? null);
    const given = (p ?? _props)?.folder;
    this.seed = typeof given === "string" && given ? given : (activeSpace ? folderOf(activeSpace, panes()) : "") || "";
    this.handle.focus();
    if (checking()) return;
    cx.timer.after(REFOCUS_MS, () => { if (!this.composer) this.handle.focus(); });
    this.refreshIfDue(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") { this.handle.focus(); cx.notify(); }
      }
    });
  }

  closeDialog() {
    if (this.overlay !== undefined) closeOverlay(this.overlay);
  }

  async close() {
    this.context?.watch?.pending?.cancel?.();
    this.composer?.input?.release?.();
    this.composer = null;
  }

  bind() {}

  space() {
    return spaces().find((s) => s.id === this.spaceId) ?? spaces().find((s) => s.active) ?? null;
  }

  shown() {
    return true;
  }

  location() {
    const space = this.space();
    const cwd = this.overrideRoot || this.seed || (space ? folderOf(space, panes()) : null) || space?.folder || null;
    return { cwd, on: this.machine ?? space?.machine ?? null };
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

  clearDiffInteraction(cx = null) {
    this.cursor = null;
    this.selection = null;
    this.lineDrag = null;
    this.hoverRow = null;
    if (this.composer) this.closeComposer(cx, false);
  }

  startFileLoad(cx) {
    const seq = ++this.loadSeq;
    this.fileLoading = true;
    this.dimStale = false;
    cx.timer.after(DIM_DELAY_MS, (cx) => {
      if (this.loadSeq === seq && this.fileLoading) {
        this.dimStale = true;
        cx.notify();
      }
    });
    return seq;
  }

  finishFileLoad(seq) {
    if (this.loadSeq === seq) {
      this.fileLoading = false;
      this.dimStale = false;
    }
  }

  refresh(cx, force = false) {
    const place = this.location(), { cwd, on } = place, next = JSON.stringify(place);
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0, unchecked: new Set() }; this.root = null; this.branch = null; this.worktrees = []; this.files = []; this.loaded = false; this.open = null; this.whole = false; this.gapBusy = null; this.collapsed = new Set(); this.collapsedRev++;
      this.commits = []; this.commitsText = null; this.commit = null; this.sectionSplit = null; this.sectionDrag = null; this.ahead = 0; this.behind = 0; this.hasUpstream = false; this.countsSeq++;
      this.clearDiffInteraction(); this.diffScroll.reset(); this.loadSeq++; this.outdatedSeq++; this.fileLoading = false; this.dimStale = false;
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
        const countsSeq = this.countsSeq;
        const [head, trees, counts] = await Promise.all([
          git(["symbolic-ref", "--short", "-q", "HEAD"]),
          git(["worktree", "list", "--porcelain"]),
          readBranchCounts(git),
        ]);
        if (!this.current(context)) return;
        if (countsSeq === this.countsSeq && this.applyBranchCounts(counts)) changed = true;
        if (await this.loadCommits(context)) { changed = true; this.openNewest(cx); }
        const signature = [hasHead, status.stdout, ...results.map((r) => r.stdout), head.stdout, trees.stdout].join("\0\0");
        if (signature === context.signature && !this.error) {
          // Same counts can hide an edit inside a changed line, so the open diff is read again.
          if (!this.history && this.open) changed = (await this.load(this.open, context).catch(() => false)) || changed;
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
        if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; if (!this.history) { this.clearDiffInteraction(); this.setLines([]); } }
        if (!this.open && files.length) this.open = files[0].path;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch { if (this.current(context) && !this.history) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
        if (this.current(context)) this.reconcileOutdated(cx);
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
      else if (!whole && parsed.oldBlob && parsed.hunks.length) parsed.oldLines = await countBlobLines(parsed.oldBlob, root, on);
    }
    if (!this.current(context) || this.whole !== whole) return false;
    const sum = diffChangesHash(parsed);
    const vk = this.viewKey(path);
    if (this.viewed[vk] && this.viewed[vk].h !== sum) {
      delete this.viewed[vk];
      this.saveViewed();
      counted = true;
    }
    const rawKey = `${path}\0${file.fresh ? "fresh" : "git"}\0${whole ? "whole" : "ctx"}\0${raw}`;
    let changed = counted;
    if (!this.history && this.open === path && rawKey !== this.linesText) { this.setParsed(parsed, rawKey, file, sum); if (fresh) this.diffScroll.reset(); changed = true; }
    if (counted) this.publish();
    return changed;
  }

  async loadCommits(context) {
    if (!context?.top) return false;
    const git = (args) => exec("git", [...READ, ...args], { cwd: context.top, on: context.on });
    const [log, local] = await Promise.all([
      git(["log", `-${COMMITS_SHOWN}`, "--no-color", "--format=%H%x1f%h%x1f%cr%x1f%an%x1f%s"]),
      git(["rev-list", `-${COMMITS_SHOWN}`, "HEAD", "--not", "--remotes"]),
    ]);
    if (!this.current(context)) return false;
    const text = log.code === 0 ? log.stdout : "", unpushed = local.code === 0 ? local.stdout : "";
    if (`${text}\0${unpushed}` === this.commitsText) return false;
    this.commitsText = `${text}\0${unpushed}`;
    const ahead = new Set(unpushed.split("\n").filter(Boolean));
    this.commits = text.split("\n").filter(Boolean).map((line) => {
      const [sha, short, age, author, ...rest] = line.split("\x1f");
      return { sha, short: short ?? sha.slice(0, 7), age: age ?? "", author: author ?? "", subject: rest.join("\x1f"), unpushed: ahead.has(sha) };
    });
    return true;
  }

  openNewest(cx) {
    if (this.commit && !this.commits.some((c) => c.sha === this.commit.sha)) {
      this.commit = null;
      if (this.history) { this.note = null; this.setLines([]); }
    }
    if (this.history && !this.commit && this.commits.length) this.openCommit(this.commits[0].sha, cx);
  }

  async loadCommitFile(commit, path, context, fresh = false) {
    const file = commit?.files?.find((f) => f.path === path);
    if (!file || !context?.top) return false;
    const whole = this.whole;
    const r = await exec("git", [...READ, ...SHOW, "--full-index", `--unified=${whole ? WHOLE : CONTEXT}`, "--no-ext-diff", "--no-textconv", "--no-color", commit.sha, "--", path], { cwd: context.top, on: context.on });
    if (r.code !== 0) throw new Error(r.stderr);
    if (!this.current(context) || !this.history || this.commit !== commit || commit.open !== path || this.whole !== whole) return false;
    const rawKey = `commit\0${commit.sha}\0${path}\0${whole ? "whole" : "ctx"}\0${r.stdout}`;
    if (rawKey === this.linesText) return false;
    let parsed = parseDiff(r.stdout);
    if (!parsed.hunks.length && !parsed.note) parsed = { note: file.binary || parsed.binary ? "Binary file changed" : "No text diff available", hunks: [] };
    else if (!whole && parsed.oldBlob && parsed.hunks.length) parsed.oldLines = await countBlobLines(parsed.oldBlob, context.top, context.on);
    if (!this.current(context) || !this.history || this.commit !== commit || commit.open !== path || this.whole !== whole) return false;
    this.setParsed(parsed, rawKey, file, diffChangesHash(parsed));
    if (fresh) this.diffScroll.reset();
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
    this.history = history; this.whole = false; this.gapBusy = null; this.note = null;
    this.clearDiffInteraction(); this.diffScroll.reset(); this.setLines([]);
    const context = this.context;
    if (history && !this.commit && this.commits.length) {
      this.openCommit(this.commits[0].sha, cx);
      this.publish();
      return;
    }
    const path = this.openPath();
    const seq = this.startFileLoad(cx);
    cx.spawn(async (cx) => {
      try {
        if (history) { await this.loadCommits(context); this.openNewest(cx); }
        if (path) await this.loadPath(path, context, true);
      } catch (e) {
        if (this.current(context) && this.history === history && this.openPath() === path) this.note = `Cannot preview this diff: ${e}`;
      } finally {
        this.finishFileLoad(seq);
        cx.notify();
      }
    });
    this.publish();
    cx.notify();
  }

  activateSection(history, cx) {
    if (this.history === history) return;
    this.sectionSplit = null;
    this.setView(history, cx);
  }

  pickCommit(sha, cx) {
    if (!this.history) {
      this.sectionSplit = null;
      if (this.commit?.sha === sha && !this.commit.failed) {
        this.setView(true, cx);
        return;
      }
      this.history = true;
      this.whole = false;
      this.gapBusy = null;
      this.note = null;
      this.clearDiffInteraction();
      this.diffScroll.reset();
      this.setLines([]);
      this.openCommit(sha, cx);
      this.publish();
      return;
    }
    this.openCommit(sha, cx);
  }

  openCommit(sha, cx) {
    const context = this.context, found = this.commits.find((c) => c.sha === sha);
    if (!context?.top || !found || (this.commit?.sha === sha && !this.commit.failed)) return;
    const commit = { ...found, files: null, open: null, collapsed: new Set(), collapsedRev: 0 };
    this.commit = commit; this.whole = false; this.gapBusy = null; this.note = null;
    this.clearDiffInteraction();
    const seq = this.startFileLoad(cx);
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
        if (!commit.open) this.setLines([]);
        cx.notify();
        if (commit.open) await this.loadCommitFile(commit, commit.open, context, true);
      } catch (e) {
        if (this.commit === commit) { commit.files ??= []; commit.failed = true; this.setLines([]); this.note = `Cannot read this commit: ${e?.message ?? e}`; }
      } finally {
        this.finishFileLoad(seq);
        this.publish();
        cx.notify();
      }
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
    for (const entry of doc.expanded.values()) {
      for (const line of entry.top) widest = Math.max(widest, displayColumns(line));
      for (const line of entry.bottom) widest = Math.max(widest, displayColumns(line));
    }
    const maxLine = Math.max(0, ...unified.map((row) => row.next ?? row.old ?? 0));
    this.longest = widest;
    this.gutterChars = Math.max(4, String(maxLine).length);
    doc.anchors = diffAnchors(doc.parsed, doc.expanded);
    doc.unified = unified;
    doc.split = split;
  }

  setParsed(parsed, rawKey, file, sum) {
    if (parsed.note) { this.setLines([parsed.note]); this.linesText = rawKey; this.syncOpenOutdated(); return; }
    this.linesText = rawKey;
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
    this.syncOpenOutdated();
  }

  expandGap(doc, row, cx) {
    if (this.doc !== doc || !doc.oldBlob || this.gapBusy) return;
    this.note = null;
    const finish = () => {
      this.buildDocRows(doc);
      this.syncOpenOutdated();
      const rows = this.activeSide ? doc.split : doc.unified;
      let index = rows.findIndex((item) => item.kind === "gap" && item.hunk === row.hunk && item.dir === row.dir);
      if (index < 0) index = rows.findIndex((item) => item.kind === "gap" && item.hunk === row.hunk);
      if (index >= 0) this.pendingRevealRow = index;
      cx.notify();
    };
    const entry = doc.expanded.get(row.hunk) ?? { top: [], bottom: [] };
    if (row.action === "hide") {
      const next = row.dir === "down" ? { top: [], bottom: entry.bottom } : { top: entry.top, bottom: [] };
      if (next.top.length || next.bottom.length) doc.expanded.set(row.hunk, next);
      else doc.expanded.delete(row.hunk);
      finish();
      return;
    }
    const used = [...doc.expanded.values()].reduce((total, e) => total + e.top.length + e.bottom.length, 0);
    const remaining = row.count - entry.top.length - entry.bottom.length;
    const count = Math.min(remaining, GAP_LINES, EXPANDED_LINES - used);
    if (count <= 0) { this.note = "Collapse an expanded gap to show more context."; cx.notify(); return; }
    const down = row.dir === "down";
    const first = down ? row.old + entry.top.length : row.old + row.count - entry.bottom.length - count;
    const last = first + count - 1;
    const context = this.context, root = this.root, on = this.on;
    this.gapBusy = { doc, hunk: row.hunk, dir: row.dir };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", READ_CONTEXT, "floating-diff-context", doc.oldBlob, String(first), String(last)], { cwd: root, on });
        const lines = r.stdout.replace(/\n$/, "").split("\n");
        if (r.code !== 0 || lines.length !== count) throw new Error("Could not read unchanged lines from Git.");
        if (this.doc !== doc || this.context !== context) return;
        const cleaned = lines.map((line) => showLine(line.replace(/\r$/, "")));
        const cur = doc.expanded.get(row.hunk) ?? { top: [], bottom: [] };
        doc.expanded.set(row.hunk, down ? { top: [...cur.top, ...cleaned], bottom: cur.bottom } : { top: cur.top, bottom: [...cleaned, ...cur.bottom] });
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
    this.clearDiffInteraction();
    const context = this.context;
    const seq = this.startFileLoad(cx);
    cx.spawn(async (cx) => {
      try { await this.loadPath(path, context, true); }
      catch (e) { if (this.current(context) && this.openPath() === path) this.note = `Cannot preview this diff: ${e}`; }
      finally { this.finishFileLoad(seq); cx.notify(); }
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

  repoNotes() {
    return this.root ? ((shared(NOTES_SHARED) ?? {})[this.repoKey()] ?? []) : [];
  }

  setRepoNotes(list) {
    persistNotes(this.repoKey(), list);
    this.lastNotesJson = JSON.stringify(shared(NOTES_SHARED) ?? {});
  }

  syncOpenOutdated() {
    if (this.history || !this.root || !this.open || !this.doc) return;
    const notes = this.repoNotes();
    if (!notes.length) { persistOutdated(this.repoKey(), []); return; }
    const anchors = this.doc.anchors ?? new Map();
    const next = repoOutdated(this.repoKey());
    for (const n of notes) {
      if (n.path !== this.open) continue;
      if (relocateAnchor(n.anchor, anchors)) next.delete(n.id);
      else next.add(n.id);
    }
    persistOutdated(this.repoKey(), next);
  }

  reconcileOutdated(cx) {
    if (!this.root || !this.loaded) return;
    const context = this.context, repoKey = this.repoKey(), root = this.root, on = this.on, hasHead = this.hasHead;
    const notes = this.repoNotes();
    if (!notes.length) { persistOutdated(repoKey, []); return; }
    const seq = ++this.outdatedSeq;
    const byPath = new Map();
    for (const n of notes) {
      if (!byPath.has(n.path)) byPath.set(n.path, []);
      byPath.get(n.path).push(n);
    }
    const filesByPath = new Map(this.files.map((f) => [f.path, f]));
    const openPath = !this.history ? this.open : null;
    const openAnchors = !this.history && !this.fileLoading && this.doc ? (this.doc.anchors ?? new Map()) : null;
    cx.spawn(async (cx) => {
      const next = new Set();
      const prev = repoOutdated(repoKey);
      for (const [path, list] of byPath) {
        if (!this.current(context) || this.outdatedSeq !== seq) return;
        const file = filesByPath.get(path);
        if (!file) {
          for (const n of list) next.add(n.id);
          continue;
        }
        const anchors = path === openPath && openAnchors
          ? openAnchors
          : await readAnchorsForFile(file, root, on, hasHead);
        if (!this.current(context) || this.outdatedSeq !== seq) return;
        if (!anchors) {
          for (const n of list) if (prev.has(n.id)) next.add(n.id);
          continue;
        }
        for (const n of list) {
          if (!relocateAnchor(n.anchor, anchors)) next.add(n.id);
        }
      }
      if (!this.current(context) || this.outdatedSeq !== seq) return;
      if (persistOutdated(repoKey, next)) cx.notify();
    });
  }

  openNotes(cx) {
    if (!this.root) return;
    this.syncOpenOutdated();
    this.reconcileOutdated(cx);
    openOverlay({
      mod: MOD,
      kind: "dialog",
      width: 540,
      height: 400,
      props: {
        reviewNotes: {
          repoKey: this.repoKey(),
          root: this.root,
          branch: this.branch,
          spaceId: this.space()?.id ?? null,
        },
      },
    });
  }

  openShortcuts() {
    openOverlay({
      mod: MOD,
      kind: "dialog",
      width: 440,
      height: 410,
      props: { shortcuts: true },
    });
  }

  closeComposer(cx = null, refocus = true) {
    if (this.composer) {
      this.composer.input?.release?.();
      this.composer = null;
    }
    this.selection = null;
    if (refocus) this.handle.focus();
    cx?.notify();
  }

  openInlineComposer(anchor, editNote, cx) {
    if (!anchor || this.history) return;
    this.composer?.input?.release?.();
    const input = TextareaState.new({ placeholder: "Write a review note…", value: editNote?.body ?? "", rows: 2 });
    input.on("change", (_e, cx) => cx.notify());
    input.on("submit", (e, cx) => { if (e.secondary || !e.shift) this.saveInlineNote(cx); });
    this.composer = { anchor, editId: editNote?.id ?? null, input };
    this.pendingRevealComposer = true;
    input.focus();
    cx.timer.after(50, () => { if (this.composer?.input === input) input.focus(); });
    cx.notify();
  }

  saveInlineNote(cx) {
    if (!this.composer) return;
    const body = this.composer.input.value().trim();
    if (!body) return;
    const { anchor, editId } = this.composer;
    const list = this.repoNotes();
    if (editId) {
      this.setRepoNotes(list.map((n) => n.id === editId ? { ...n, body, anchor } : n));
    } else {
      const note = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2),
        body,
        anchor,
        path: this.open,
      };
      this.setRepoNotes([...list, note]);
    }
    this.syncOpenOutdated();
    this.closeComposer(cx);
  }

  deleteNote(id, cx) {
    this.setRepoNotes(this.repoNotes().filter((n) => n.id !== id));
    if (this.composer?.editId === id) this.closeComposer(cx);
    else cx.notify();
  }

  anchorForRows(rows, side, startRow, endRow, dragSide) {
    if (!this.doc?.anchors || !rows?.length) return null;
    const from = Math.max(0, Math.min(startRow, endRow)), to = Math.min(rows.length - 1, Math.max(startRow, endRow));
    if (side) {
      const sideTag = dragSide === "old" ? "old" : "new";
      const col = sideTag === "old" ? "left" : "right";
      const picked = [];
      for (let i = from; i <= to; i++) {
        const r = rows[i];
        if (!r || r.kind === "gap" || r.kind === "hunk" || r.kind === "" || !r[col]) continue;
        picked.push(r[col]);
      }
      if (!picked.length) return null;
      const first = picked[0], last = picked[picked.length - 1];
      const aFirst = this.doc.anchors.get(sideTag + first.n), aLast = this.doc.anchors.get(sideTag + last.n);
      const kind = picked.every((x) => x.kind === "+") ? "added"
        : picked.every((x) => x.kind === "-") ? "removed"
          : picked.every((x) => x.kind === " ") ? "context" : null;
      return {
        side: sideTag,
        line: first.n,
        endLine: last.n,
        kind,
        text: aFirst?.text ?? first.text,
        endText: aLast?.text ?? last.text,
        lines: picked.map((x) => this.doc.anchors.get(sideTag + x.n)?.text ?? x.text),
        before: aFirst?.before ?? null,
        after: aLast?.after ?? null,
      };
    }
    const picked = [];
    for (let i = from; i <= to; i++) {
      const r = rows[i];
      if (!r || (r.kind !== "+" && r.kind !== "-" && r.kind !== " ")) continue;
      picked.push(r);
    }
    if (!picked.length) return null;
    if (picked.every((r) => r.kind === "-")) {
      const first = picked[0], last = picked[picked.length - 1];
      const aFirst = this.doc.anchors.get("old" + first.old), aLast = this.doc.anchors.get("old" + last.old);
      return {
        side: "old",
        line: first.old,
        endLine: last.old,
        kind: "removed",
        text: aFirst?.text ?? first.text,
        endText: aLast?.text ?? last.text,
        lines: picked.map((r) => this.doc.anchors.get("old" + r.old)?.text ?? r.text),
        before: aFirst?.before ?? null,
        after: aLast?.after ?? null,
      };
    }
    const newRows = picked.filter((r) => r.kind === "+" || r.kind === " ");
    const first = newRows[0], last = newRows[newRows.length - 1];
    const aFirst = this.doc.anchors.get("new" + first.next), aLast = this.doc.anchors.get("new" + last.next);
    const hasMix = picked.some((r) => r.kind === "-");
    const kind = picked.every((r) => r.kind === "+") ? "added" : picked.every((r) => r.kind === " ") ? "context" : null;
    const lines = hasMix
      ? picked.map((r) => `${r.kind} ${this.doc.anchors.get((r.kind === "-" ? "old" : "new") + (r.kind === "-" ? r.old : r.next))?.text ?? r.text}`)
      : picked.map((r) => this.doc.anchors.get("new" + r.next)?.text ?? r.text);
    return {
      side: "new",
      line: first.next,
      endLine: last.next,
      kind,
      text: aFirst?.text ?? first.text,
      endText: aLast?.text ?? last.text,
      lines,
      before: aFirst?.before ?? null,
      after: aLast?.after ?? null,
    };
  }

  openNoteOnLine(rowIndex, sideTag, lineNum, cx) {
    if (this.history || !this.doc?.anchors) return;
    const existing = this.repoNotes().find((n) => {
      if (n.path !== this.open) return false;
      const m = relocateAnchor(n.anchor, this.doc.anchors);
      return Boolean(m && m.side === sideTag && m.start === lineNum && m.end === lineNum);
    });
    if (existing) {
      this.selection = { startRow: rowIndex, endRow: rowIndex, side: sideTag };
      this.openInlineComposer(existing.anchor, existing, cx);
      return;
    }
    const rows = this.activeSide ? this.doc.split : this.doc.unified;
    const anchor = this.anchorForRows(rows, this.activeSide, rowIndex, rowIndex, sideTag);
    if (!anchor) return;
    this.selection = { startRow: rowIndex, endRow: rowIndex, side: sideTag };
    this.openInlineComposer(anchor, null, cx);
  }

  targetLineForZed() {
    const rows = this.doc ? (this.activeSide ? this.doc.split : this.doc.unified) : [];
    const pickLine = (row, sideTag) => {
      if (!row || row.kind === "gap" || row.kind === "hunk" || row.kind === "") return null;
      if (this.activeSide) {
        if (sideTag === "old") return row.left?.n ?? row.right?.n ?? null;
        return row.right?.n ?? row.left?.n ?? null;
      }
      return row.next ?? row.old ?? null;
    };
    if (this.cursor) {
      const n = pickLine(rows[this.cursor.row], this.cursor.side);
      if (n) return n;
    }
    for (const row of rows) {
      if (this.activeSide) {
        if (row.right?.kind === "+") return row.right.n;
        if (row.left?.kind === "-") return row.left.n;
      } else if (row.kind === "+" || row.kind === "-") {
        return row.next ?? row.old;
      }
    }
    return 1;
  }

  openInZed(cx) {
    const path = this.openPath();
    if (!path || !this.root) return;
    if (this.on) {
      this.note = "Open in Zed works for local repositories only.";
      cx.notify();
      return;
    }
    const shown = (this.history ? this.commit?.files ?? NO_FILES : this.files).find((f) => f.path === path);
    if (!this.history && shown?.status === "D") {
      this.note = "Cannot open a deleted file in Zed.";
      cx.notify();
      return;
    }
    const line = this.targetLineForZed();
    const target = line > 0 ? `${this.root}/${path}:${line}` : `${this.root}/${path}`;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("zed", [target]);
        if (r.code !== 0) { this.note = r.stderr.trim() || "Failed to open Zed."; cx.notify(); }
      } catch (e) {
        this.note = `Cannot open Zed: ${e?.message ?? e}`;
        cx.notify();
      }
    });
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

  colWidth(size) {
    return this.measuredCol ?? charWidth(size);
  }

  diffLayout(diffWidth, size) {
    if (this.mode !== "auto") return this.mode;
    if (!this.doc || this.doc.oneSided || diffWidth < SPLIT_MIN_WIDTH) return "unified";
    const needed = this.longest * this.colWidth(size) + this.gutter(size) + 24;
    return needed <= diffWidth / 2 ? "split" : "unified";
  }

  pick(path, cx) {
    if (this.openPath() === path) return;
    if (this.history) { if (!this.commit) return; this.commit.open = path; } else this.open = path;
    this.whole = false; this.gapBusy = null; this.note = null;
    this.clearDiffInteraction();
    const context = this.context;
    const seq = this.startFileLoad(cx);
    cx.spawn(async (cx) => {
      try { await this.loadPath(path, context, true); }
      catch (e) {
        if (this.current(context) && this.openPath() === path) {
          this.setLines([]);
          this.note = `Cannot preview this diff (too large or unreadable): ${e}`;
        }
      } finally {
        this.finishFileLoad(seq);
        cx.notify();
      }
    });
    cx.notify();
  }

  toggleDir(owner, row, cx) {
    if (row.open) owner.collapsed.add(row.path);
    else for (const folder of row.chain) owner.collapsed.delete(folder);
    owner.collapsedRev++;
    this.publish();
    cx.notify();
  }

  toggleFold(cx, owner = this.treeOwner()) {
    if (!owner) return;
    const folded = owner.collapsed.size > 0;
    owner.collapsed = new Set();
    if (!folded) for (const f of owner.files ?? NO_FILES) {
      const parts = f.path.split("/").slice(0, -1);
      parts.forEach((_, i) => owner.collapsed.add(parts.slice(0, i + 1).join("/")));
    }
    owner.collapsedRev++;
    cx.notify();
  }

  toggleTree(cx) {
    const cur = shared(LAYOUT) ?? {};
    setShared(LAYOUT, { ...cur, collapsed: !cur.collapsed });
    cx.notify();
  }

  applyFold() {}

  applyPull() {}

  pull(cx) {
    if (this.pulling || !this.root) return;
    const root = this.root, on = this.on, context = this.context;
    const name = root.split("/").filter(Boolean).pop() || "repository";
    this.pulling = true;
    this.publish();
    cx.notify();
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await exec("git", ["pull", "--ff-only"], { cwd: root, on, timeout: 60000 });
      } catch (e) {
        r = { code: 1, stdout: "", stderr: String(e?.message ?? e) };
      }
      const ok = r.code === 0;
      notify({
        title: ok ? `Pulled ${name}` : `Pull failed: ${name}`,
        body: (ok ? r.stdout : r.stderr || r.stdout).trim().slice(-300),
        level: ok ? "success" : "error",
      });
      this.pulling = false;
      this.publish();
      if (this.current(context)) {
        context.catchUp = true;
        context.dirtyAt = Date.now() + 1;
        this.refresh(cx, true);
      }
      cx.notify();
    });
  }

  applyBranchCounts({ behind, ahead, hasUpstream }) {
    if (behind === this.behind && ahead === this.ahead && hasUpstream === this.hasUpstream) return false;
    this.behind = behind; this.ahead = ahead; this.hasUpstream = hasUpstream;
    return true;
  }

  push(cx) {
    if (this.pushing || !this.root) return;
    const root = this.root, on = this.on, context = this.context, hasUpstream = this.hasUpstream;
    const name = root.split("/").filter(Boolean).pop() || "repository";
    this.pushing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let r;
      try {
        let args = ["push"];
        if (!hasUpstream) {
          const rem = await exec("git", [...READ, "remote"], { cwd: root, on });
          const all = rem.code === 0 ? rem.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
          if (!all.length) throw new Error("This repo has no remote to push to.");
          const remote = all.includes("origin") ? "origin" : all[0];
          args = ["push", "-u", remote, "HEAD"];
        }
        r = await exec("git", args, { cwd: root, on, timeout: 60000 });
      } catch (e) {
        r = { code: 1, stdout: "", stderr: String(e?.message ?? e) };
      }
      const ok = r.code === 0;
      if (ok && this.current(context)) {
        const counts = await readBranchCounts((args) => exec("git", [...READ, ...args], { cwd: root, on })).catch(() => null);
        if (counts && this.current(context)) {
          this.countsSeq++;
          this.applyBranchCounts(counts);
        }
      }
      notify({
        title: ok ? `Pushed ${name}` : `Push failed: ${name}`,
        body: (ok ? r.stdout || r.stderr : r.stderr || r.stdout).trim().slice(-300),
        level: ok ? "success" : "error",
      });
      this.pushing = false;
      if (this.current(context)) {
        context.catchUp = true;
        context.dirtyAt = Date.now() + 1;
        this.refresh(cx, true);
      }
      cx.notify();
    });
  }

  pickWorkingRow(key, cx) {
    const row = this.treeFor(this).index.get(key);
    if (!row) return;
    if (row.dir) {
      this.toggleDir(this, row, cx);
      if (this.history) this.activateSection(false, cx);
      return;
    }
    if (this.history) {
      this.open = row.file.path;
      this.activateSection(false, cx);
    } else {
      this.pick(row.file.path, cx);
    }
  }

  pickCommitFileRow(key, cx) {
    if (!this.commit) return;
    const row = this.treeFor(this.commit).index.get(key);
    if (!row) return;
    if (row.dir) this.toggleDir(this.commit, row, cx);
    else this.pick(row.file.path, cx);
  }

  treeFor(owner) {
    if (!owner) return { rows: NO_FILES, index: new Map() };
    const files = owner.files ?? NO_FILES;
    if (owner.treeFiles !== files || owner.treeRev !== owner.collapsedRev) {
      owner.treeFiles = files;
      owner.treeRev = owner.collapsedRev;
      owner.treeCache = treeRows(files, owner.collapsed);
      owner.treeIndex = new Map(owner.treeCache.map((row) => [row.key, row]));
    }
    return { rows: owner.treeCache, index: owner.treeIndex };
  }

  tree() {
    return this.treeFor(this.treeOwner()).rows;
  }

  publish() {}

  layout() {
    const saved = shared(LAYOUT);
    return { width: Number.isFinite(saved?.width) ? saved.width : TREE_WIDTH, collapsed: saved?.collapsed === true };
  }

  clampTree(width) {
    const max = this.viewPx / zoom() * TREE_MAX_SHARE;
    return Math.round(Math.max(TREE_MIN, Math.min(width, max || width)));
  }

  sectionAvail() {
    if (!(this.viewH > 0)) return 600;
    return Math.max(0, Math.floor(this.viewH / zoom() - SECTION_PAD * 2 - SECTION_GAP));
  }

  clampFilesH(height) {
    const avail = this.sectionAvail();
    const minH = Math.min(SECTION_MIN_H, Math.floor(avail / 2));
    return Math.max(minH, Math.min(avail - minH, Math.round(height)));
  }

  filesSectionHeight() {
    const avail = this.sectionAvail();
    if (this.sectionSplit !== null) return this.clampFilesH(this.sectionSplit);
    const share = this.history ? 1 / (SECTION_WEIGHT + 1) : SECTION_WEIGHT / (SECTION_WEIGHT + 1);
    return this.clampFilesH(avail * share);
  }

  startSectionDrag(e, filesH, cx) {
    if (e.click_count >= 2) {
      this.sectionDrag = null;
      this.sectionSplit = null;
      cx.notify();
      return;
    }
    this.sectionDrag = { y: e.position.y / zoom(), height: filesH };
    cx.notify();
  }

  moveSectionDrag(e, cx) {
    if (!this.sectionDrag) return;
    if (e.pressed_button !== "left") return this.endSectionDrag(cx);
    const next = this.clampFilesH(this.sectionDrag.height + e.position.y / zoom() - this.sectionDrag.y);
    if (next === this.sectionSplit) return;
    this.sectionSplit = next;
    cx.notify();
  }

  endSectionDrag(cx) {
    if (!this.sectionDrag) return;
    this.sectionDrag = null;
    cx.notify();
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

  gutter(size) { return Math.ceil(this.gutterChars * this.colWidth(size)) + 12; }

  diffText(row, v, scrollable = false) {
    const pieces = this.doc?.styles?.get(lineKey(row));
    if (!pieces) {
      return scrollable
        ? div().flex_none().whitespace_nowrap().child(hard(row.text || " "))
        : div().flex_1().min_w(0).truncate().child(hard(row.text || " "));
    }
    const strong = row.kind === "+" ? v.plusWord : v.minusWord;
    const base = scrollable ? h_flex().flex_none() : h_flex().flex_1().min_w(0).overflow_hidden();
    return base.children(pieces.map((p) => div().flex_none().whitespace_nowrap()
      .when(p.marked, (e) => e.bg(strong).rounded(2)).child(hard(p.text))));
  }

  startLineDown(rowIndex, sideTag, row, cx) {
    this.handle.focus();
    this.cursor = { row: rowIndex, side: sideTag };
    if (row.kind === "gap") {
      this.expandGap(this.doc, row, cx);
      return;
    }
    if (!this.history && row.kind !== "hunk" && row.kind !== "") {
      this.lineDrag = { startRow: rowIndex, endRow: rowIndex, side: sideTag, moved: false };
      this.selection = null;
    }
    cx.notify();
  }

  hoverOrDragRow(rowIndex, sideTag, e, cx) {
    const nextHover = `${rowIndex}:${sideTag}`;
    const hoverChanged = nextHover !== this.hoverRow;
    this.hoverRow = nextHover;
    if (this.lineDrag) {
      if (e.pressed_button !== "left") { this.finishLineDrag(cx); return; }
      if (rowIndex !== this.lineDrag.endRow) {
        this.lineDrag.endRow = rowIndex;
        this.lineDrag.moved = true;
        this.selection = { startRow: Math.min(this.lineDrag.startRow, rowIndex), endRow: Math.max(this.lineDrag.startRow, rowIndex), side: this.lineDrag.side };
        cx.notify();
        return;
      }
    }
    if (hoverChanged) cx.notify();
  }

  finishLineDrag(cx) {
    if (!this.lineDrag) return false;
    const d = this.lineDrag;
    this.lineDrag = null;
    if (d.moved && !this.history) {
      const rows = this.doc ? (this.activeSide ? this.doc.split : this.doc.unified) : [];
      const anchor = this.anchorForRows(rows, this.activeSide, d.startRow, d.endRow, d.side);
      if (anchor) {
        this.selection = { startRow: Math.min(d.startRow, d.endRow), endRow: Math.max(d.startRow, d.endRow), side: d.side };
        this.openInlineComposer(anchor, null, cx);
        return true;
      }
      this.selection = null;
      cx.notify();
    }
    return true;
  }

  cursorWash(el, isCursor, v) {
    if (!isCursor) return el;
    return el.child(div().absolute().inset_0().bg(v.cursorBg));
  }

  gapRow(row, index, v) {
    const hide = row.action === "hide", remaining = row.remaining ?? (row.count - row.showing);
    const count = hide ? row.showing : Math.min(remaining, GAP_LINES);
    const words = `${count}${!hide && count < remaining ? ` of ${remaining}` : ""} unchanged line${count === 1 ? "" : "s"}`;
    const reading = !hide && this.gapBusy?.doc === this.doc && this.gapBusy.hunk === row.hunk && this.gapBusy.dir === row.dir;
    const clickable = Boolean(this.doc?.oldBlob);
    const isCursor = this.cursor?.row === index;
    const downIcon = (row.dir === "down") !== hide;
    const icon = reading
      ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(v.t.working).spin(900)
      : svg(`assets/arrow-${downIcon ? "down" : "up"}-to-line.svg`).size(13).flex_none();
    const tip = clickable
      ? (reading ? "Reading context…" : hide ? `Collapse ${words}` : `Show ${words} ${row.dir === "down" ? "below" : "above"}`)
      : words;
    return this.cursorWash(
      h_flex().id(`d-${index}`).relative().w_full().h(v.height).flex_none().items_center().bg(v.t.surface)
        .text_color(clickable ? v.t.foreground : v.t.dim)
        .tooltip(tip)
        .when(clickable, (e) => e.cursor_pointer().hover((s) => s.bg(v.t.hover)))
        .on_mouse_down("left", (_e, cx) => this.startLineDown(index, "", row, cx))
        .on_mouse_move((e, cx) => this.hoverOrDragRow(index, "", e, cx)),
      isCursor, v)
      .child(div().w(24).h_full().flex_none().flex().items_center().justify_center().child(icon));
  }

  hunkRow(row, index, v) {
    const label = row.note ? `@@ -${row.old} +${row.next} @@ ${row.note}` : `@@ -${row.old} +${row.next} @@`;
    const isCursor = this.cursor?.row === index;
    return this.cursorWash(
      div().id(`d-${index}`).relative().w_full().px(12).h(v.height).flex_none().truncate().bg(v.t.raised).text_color(v.t.dim)
        .on_mouse_down("left", (_e, cx) => this.startLineDown(index, "", row, cx))
        .on_mouse_move((e, cx) => this.hoverOrDragRow(index, "", e, cx)),
      isCursor, v)
      .child(hard(label));
  }

  lineNumber(n, v) {
    return div().w(v.gutter).flex_none().pr(6).text_right().whitespace_nowrap().text_color(v.t.dim).child(n === undefined || n === null ? "" : String(n));
  }

  noteButton(id, onClick, v) {
    return div().id(id).w(20).h_full().flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
      .text_color(v.t.dim)
      .hover((s) => s.bg(v.t.hover).text_color(v.t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg("assets/square-pen.svg").size(12).flex_none());
  }

  rowMark(el, noted, isCursor, v) {
    const washed = this.cursorWash(el, isCursor, v);
    return noted ? washed.child(div().absolute().top(0).bottom(0).left(0).w(3).bg(v.t.accent)) : washed;
  }

  unifiedRow(row, index, v) {
    if (row.kind === "gap") return this.gapRow(row, index, v);
    if (row.kind === "hunk") return this.hunkRow(row, index, v);
    if (row.kind === "") return div().id(`d-${index}`).w_full().px(12).h(v.height).flex_none().truncate().text_color(v.t.dim).child(hard(row.text || " "));
    const bg = row.kind === "+" ? v.plus : row.kind === "-" ? v.minus : null;
    const signColor = row.kind === "+" ? v.t.ansi2 : row.kind === "-" ? v.t.ansi1 : v.t.dim;
    const sign = row.kind === " " ? "" : row.kind === "-" ? "-" : "+";
    const lineSide = row.kind === "-" ? "old" : "new";
    const lineNum = row.kind === "-" ? row.old : row.next;
    const noted = !this.history && v.noted.has(`${lineSide}:${lineNum}`);
    const selected = Boolean(v.selection && index >= v.selection.startRow && index <= v.selection.endRow);
    const isCursor = this.cursor?.row === index;
    const showPen = !this.history && (isCursor || v.hoverRow === `${index}:`);
    return this.rowMark(
      h_flex().id(`d-${index}`).relative().w_full().h(v.height).flex_none().items_center()
        .when(selected, (e) => e.bg(v.selBg))
        .when(!selected && Boolean(bg), (e) => e.bg(bg))
        .on_mouse_down("left", (_e, cx) => this.startLineDown(index, "", row, cx))
        .on_mouse_move((e, cx) => this.hoverOrDragRow(index, "", e, cx)),
      noted, isCursor, v)
      .child(showPen ? this.noteButton(`note-u-${index}-${lineSide}-${lineNum}`, (cx) => this.openNoteOnLine(index, lineSide, lineNum, cx), v) : div().w(20).flex_none())
      .child(this.lineNumber(row.old, v))
      .child(this.lineNumber(row.next, v))
      .child(div().w(14).flex_none().text_center().text_color(signColor).child(sign))
      .child(div().flex_1().min_w(0).h_full().relative().overflow_hidden()
        .child(h_flex().absolute().top_0().bottom_0().left(-v.offsetX).items_center()
          .child(this.diffText(row, v, true))));
  }

  splitRow(row, index, v) {
    if (row.kind === "gap") return this.gapRow(row, index, v);
    if (row.kind === "hunk") return this.hunkRow(row, index, v);
    if (row.kind === "") return div().id(`d-${index}`).w_full().px(12).h(v.height).flex_none().truncate().text_color(v.t.dim).child(hard(row.text || " "));
    const half = (side, tag) => {
      const el = h_flex().id(`d-${index}-${tag}`).relative().flex_1().flex_basis(0).min_w(0).h_full().overflow_hidden().items_center()
        .on_mouse_move((e, cx) => this.hoverOrDragRow(index, tag, e, cx));
      if (!side) return el.bg(v.emptySide);
      const bg = side.kind === "+" ? v.plus : side.kind === "-" ? v.minus : null;
      const noted = !this.history && v.noted.has(`${tag}:${side.n}`);
      const selected = Boolean(v.selection && v.selection.side === tag && index >= v.selection.startRow && index <= v.selection.endRow);
      const isCursor = this.cursor?.row === index && (this.cursor.side === tag || !this.cursor.side);
      const showPen = !this.history && (isCursor || v.hoverRow === `${index}:${tag}`);
      return this.rowMark(
        el.when(selected, (e) => e.bg(v.selBg))
          .when(!selected && Boolean(bg), (e) => e.bg(bg))
          .on_mouse_down("left", (_e, cx) => this.startLineDown(index, tag, row, cx)),
        noted, isCursor, v)
        .child(showPen ? this.noteButton(`note-s-${index}-${tag}-${side.n}`, (cx) => this.openNoteOnLine(index, tag, side.n, cx), v) : div().w(20).flex_none())
        .child(this.lineNumber(side.n, v)).child(this.diffText(side, v));
    };
    return h_flex().w_full().h(v.height).flex_none().child(half(row.left, "old")).child(div().w(1).h_full().flex_none().bg(v.t.border)).child(half(row.right, "new"));
  }

  noteCardHeight(note, diffWidth) {
    const innerW = Math.max(180, diffWidth - 54);
    const chars = Math.max(24, Math.floor(innerW / 7.2));
    let lines = 0;
    for (const line of String(note.body ?? "").split("\n")) lines += Math.max(1, Math.ceil((line.length || 1) / chars));
    return NOTE_CHROME_H + lines * NOTE_LINE_H;
  }

  inlineNoteCard(item, v) {
    const { note, range, outdated, height } = item, t = v.t;
    const miniBtn = (id, label, onClick) => div().id(id).flex_none().px(6).py(1).rounded(4).text_size(11).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
    return div().id(`card-${note.id}`).w_full().h(height).flex_none().px(16).py(4).font_family(".SystemUIFont")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(v_flex().size_full().rounded(8).border_1().border_color(outdated ? t.ansi3 : t.accent).bg(t.raised).px(10).py(6).gap(4)
        .child(h_flex().h(20).flex_none().items_center().gap(6)
          .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(outdated ? t.muted : t.accent).child(`Note · ${noteRangeLabel(note.anchor, range)}`))
          .when(Boolean(outdated), (e) => e.child(outdatedBadge(t)))
          .child(miniBtn(`card-edit-${note.id}`, "Edit", (cx) => this.openInlineComposer(note.anchor, note, cx)))
          .child(miniBtn(`card-del-${note.id}`, "Remove", (cx) => this.deleteNote(note.id, cx))))
        .child(v_flex().flex_1().min_h(0).overflow_hidden().children(String(note.body ?? "").split("\n").map((line) =>
          div().text_size(12).line_height(`${NOTE_LINE_H}px`).whitespace_normal().text_color(t.foreground).child(line || " ")))));
  }

  inlineComposer(v) {
    const c = this.composer, t = v.t;
    if (!c) return div().h(COMPOSER_H).flex_none();
    const outdated = Boolean(c.editId && repoOutdated(this.repoKey()).has(c.editId));
    return div().id("floating-diff-inline-composer").w_full().h(COMPOSER_H).flex_none().px(16).py(4).font_family(".SystemUIFont")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_key_down((e, cx) => { if (e.key === "escape") { this.closeComposer(cx); cx.stop_propagation(); } })
      .child(v_flex().size_full().rounded(8).border_1().border_color(outdated ? t.ansi3 : t.accent).bg(t.popover).px(10).py(6).gap(4)
        .child(h_flex().h(20).flex_none().items_center().gap(6)
          .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(outdated ? t.muted : t.accent)
            .child(`${c.editId ? "Edit note" : "New note"} · ${noteRangeLabel(c.anchor)}`))
          .when(outdated, (e) => e.child(outdatedBadge(t)))
          .when(Boolean(c.editId), (e) => e.child(div().id("inline-remove").flex_none().px(6).py(1).rounded(4).text_size(11).cursor_pointer()
            .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.deleteNote(c.editId, cx); })
            .child("Remove")))
          .child(div().id("inline-cancel").size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
            .hover((s) => s.bg(t.hover)).tooltip("Close (Esc)")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeComposer(cx); })
            .child(svg("assets/x.svg").size(12).text_color(t.muted))))
        .child(Textarea.new(c.input).flex_1().min_h(36).px(8).py(5).border_1().border_color(t.input).rounded(6).bg(t.background).text_size(12)));
  }

  rowLineNumber(row, side, targetSide) {
    if (!row || row.kind === "gap" || row.kind === "hunk" || row.kind === "") return null;
    if (side) return targetSide === "old" ? (row.left?.n ?? null) : (row.right?.n ?? null);
    if (targetSide === "old") return row.kind === "-" || row.kind === " " ? (row.old ?? null) : null;
    return row.kind === "+" || row.kind === " " ? (row.next ?? null) : null;
  }

  outdatedRowIndex(rows, side, anchor) {
    const targetLine = noteEndLine(anchor);
    const primary = anchor.side, fallback = primary === "old" ? "new" : "old";
    for (const targetSide of [primary, fallback]) {
      let hasSide = false, closest = -1;
      for (let i = 0; i < rows.length; i++) {
        if (this.rowMatchesLine(rows[i], side, targetSide, targetLine)) return i;
        const n = this.rowLineNumber(rows[i], side, targetSide);
        if (n === null) continue;
        hasSide = true;
        if (n <= targetLine) closest = i;
      }
      if (hasSide) return closest;
    }
    return -1;
  }

  rowMatchesLine(row, side, targetSide, targetLine) {
    if (!row || row.kind === "gap" || row.kind === "hunk" || row.kind === "") return false;
    if (side) {
      return Boolean((row.left && targetSide === "old" && row.left.n === targetLine)
        || (row.right && targetSide === "new" && row.right.n === targetLine));
    }
    return Boolean((row.kind === "-" && targetSide === "old" && row.old === targetLine)
      || ((row.kind === "+" || row.kind === " ") && targetSide === "new" && row.next === targetLine)
      || (row.kind === " " && targetSide === "old" && row.old === targetLine));
  }

  buildDisplayItems(rows, side, repoNotes, diffWidth, rowH) {
    const fileNotes = [], noted = new Set();
    if (!this.history && this.open && this.doc && !this.fileLoading) {
      for (const n of repoNotes) {
        if (n.path !== this.open) continue;
        const range = this.doc.anchors ? relocateAnchor(n.anchor, this.doc.anchors) : null;
        if (range) {
          fileNotes.push({ note: n, range, outdated: false, anchorRow: null });
          for (let l = range.start; l <= range.end; l++) noted.add(`${range.side}:${l}`);
        } else {
          fileNotes.push({ note: n, range: null, outdated: true, anchorRow: this.outdatedRowIndex(rows, side, n.anchor) });
        }
      }
    }
    const items = [], sizes = [], rowToDisplay = new Map(), emitted = new Set();
    let composerIndex = -1;
    const composer = !this.history ? this.composer : null;
    const newComposerSide = composer && !composer.editId ? composer.anchor.side : null;
    const newComposerEnd = composer && !composer.editId ? noteEndLine(composer.anchor) : null;
    const pushEntry = (entry) => {
      emitted.add(entry.note.id);
      if (composer?.editId === entry.note.id) {
        composerIndex = items.length;
        items.push({ kind: "composer" });
        sizes.push(COMPOSER_H);
      } else {
        const h = this.noteCardHeight(entry.note, diffWidth);
        items.push({ kind: "note", note: entry.note, range: entry.range, outdated: entry.outdated, height: h });
        sizes.push(h);
      }
    };
    for (const entry of fileNotes) {
      if (entry.outdated && entry.anchorRow === -1) pushEntry(entry);
    }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      rowToDisplay.set(i, items.length);
      items.push({ kind: "diff", row, rowIndex: i });
      sizes.push(rowH);
      for (const entry of fileNotes) {
        if (emitted.has(entry.note.id)) continue;
        const matched = entry.outdated
          ? entry.anchorRow === i
          : this.rowMatchesLine(row, side, entry.range.side, entry.range.end);
        if (matched) pushEntry(entry);
      }
      if (newComposerSide && composerIndex < 0 && this.rowMatchesLine(row, side, newComposerSide, newComposerEnd)) {
        composerIndex = items.length;
        items.push({ kind: "composer" });
        sizes.push(COMPOSER_H);
      }
    }
    for (const entry of fileNotes) {
      if (!emitted.has(entry.note.id)) pushEntry(entry);
    }
    if (composer && composerIndex < 0) {
      composerIndex = items.length;
      items.push({ kind: "composer" });
      sizes.push(COMPOSER_H);
    }
    return { items, sizes, noted, rowToDisplay, composerIndex };
  }

  handleBack(cx) {
    if (this.worktreeOpen) { this.worktreeOpen = false; cx.notify(); return; }
    if (this.composer) { this.closeComposer(cx); return; }
    if (this.selection || this.lineDrag || this.cursor) {
      this.selection = null; this.lineDrag = null; this.cursor = null;
      cx.notify();
      return;
    }
    this.closeDialog();
  }

  onKey(e, cx) {
    if (this.composer) {
      if (e.key === "escape") { this.closeComposer(cx); cx.stop_propagation(); }
      return;
    }
    const m = e.modifiers ?? {};
    if (m.control || m.alt || m.platform) return;
    if (e.key === "1") this.activateSection(false, cx);
    else if (e.key === "2") this.activateSection(true, cx);
    else if (e.key === "p") this.pull(cx);
    else if (e.key === "s") this.setMode(this.activeSide ? "unified" : "split", cx);
    else if (e.key === "w") this.toggleWhole(cx);
    else if (e.key === "v" && !this.history) this.toggleViewed(cx);
    else if (e.key === "f") { this.full = !this.full; cx.notify(); }
    else if (e.key === "escape") this.handleBack(cx);
    else if (e.key === "?" || e.key_char === "?") this.openShortcuts();
    else return;
    cx.stop_propagation();
  }

  barButton(t, id, label, active, onClick, tip, icon) {
    return h_flex().id(id).flex_none().h(20).px(7).gap(4).items_center().rounded(5).text_size(11).cursor_pointer()
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .text_color(active ? t.accent : t.foreground)
      .when(active, (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(active ? t.accent : t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.handle.focus(); onClick(cx); })
      .when(Boolean(icon), (e) => e.child(svg(icon).size(12).flex_none()))
      .child(label);
  }

  pillButton(t, id, label, active, onClick, tip, icon) {
    const on = active === true;
    return h_flex().id(id).flex_none().h(26).px(9).gap(5).items_center().rounded(8).border_1()
      .border_color(on ? t.accent : t.border)
      .bg(on ? t.selected : t.raised)
      .text_size(11.5)
      .text_color(on ? t.accent : t.foreground)
      .cursor_pointer()
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .hover((s) => s.border_color(t.accent).text_color(on ? t.accent : t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.handle.focus(); onClick(cx); })
      .when(Boolean(icon), (e) => e.child(svg(icon).size(12).flex_none()))
      .child(label);
  }

  treeRow(row, t, scope, selectedPath, active) {
    const dir = row.dir, f = row.file, isCommit = scope === "cm";
    const selected = !dir && selectedPath === f.path, viewed = !dir && !isCommit && this.isViewed(f);
    const color = dir ? t.foreground : viewed ? t.dim : t[STATUS_COLORS[f.status]] ?? t.dim;
    const guides = Array.from({ length: row.depth }, (_, i) => div().absolute().top(0).bottom(0).left(16 + i * 16).w(1).bg(t.border));
    return div().id(`${scope}:${row.key}`).relative().h(26).w_full().flex_none().cursor_pointer()
      .when(selected && active, (e) => e.bg(t.selected))
      .when(selected && !active, (e) => e.bg(t.hover))
      .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .child(h_flex().size_full().pl(8 + row.depth * 16).pr(6).items_center()
        .child(svg(dir ? (row.open ? "assets/folder-open.svg" : "assets/folder.svg") : "assets/file.svg").size(16).flex_none().mr(6).text_color(viewed ? t.dim : t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(color).when(!dir && f.status === "D", (e) => e.line_through()).child(dir ? row.label : row.name))
        .when(viewed, (e) => e.child(svg("assets/check.svg").size(12).flex_none().ml(6).text_color(t.ansi2)))
        .when(dir && !row.open, (e) => e.child(div().ml(8).text_size(11).text_color(t.dim).child(String(row.count))))
        .when(!dir && (f.add > 0 || f.del > 0), (e) => e.child(h_flex().flex_none().ml(8).gap(6).text_size(12)
          .child(div().text_color(t.ansi2).child(`+ ${f.add}`)).child(div().text_color(t.ansi1).child(`- ${f.del}`)))))
      .children(guides)
      .when(selected && active, (e) => e.child(div().absolute().inset_0().border_1().border_color(t.input)));
  }

  commitRow(commit, t, active) {
    const selected = this.commit?.sha === commit.sha;
    return div().id(`commit:${commit.sha}`).relative().h(COMMIT_ROW).w_full().flex_none().cursor_pointer()
      .when(selected && active, (e) => e.bg(t.selected))
      .when(selected && !active, (e) => e.bg(t.hover))
      .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .child(v_flex().size_full().px(12).justify_center().gap(2)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(commit.subject))
          .when(commit.unpushed, (e) => e.child(div().id(`unpushed:${commit.sha}`).size(18).flex_none().flex().items_center().justify_center()
            .rounded(4).border_1().border_color(t.border).bg(t.raised).tooltip("Not pushed")
            .child(svg("assets/arrow-up.svg").size(12).text_color(t.muted)))))
        .child(h_flex().gap(6).items_center().overflow_hidden().text_size(11).text_color(t.dim)
          .child(div().flex_none().text_color(t.muted).child(commit.short ?? commit.sha.slice(0, 7)))
          .when(Boolean(commit.age), (e) => e.child(div().flex_none().child(commit.age)))
          .when(Boolean(commit.author), (e) => e.child(div().flex_1().min_w(0).truncate().child(commit.author)))))
      .when(selected && active, (e) => e.child(div().absolute().inset_0().border_1().border_color(t.input)));
  }

  historyEmpty() {
    if (!this.root) return this.loading ? LOADING : "No folder";
    const commit = this.commit;
    if (!commit) return this.commitsText === null ? "Loading commits…" : this.commits.length ? "Select a commit to view its changes" : "No commits";
    if (!commit.files) return "Loading commit…";
    return !commit.files.length ? "No changes in this commit" : commit.open ? "" : "Select a file to view its changes";
  }

  render(cx) {
    if (this.overlayView) return this.overlayView.render(cx);
    this.refreshIfDue(cx);
    this.applyFold(cx);
    this.applyPull(cx);
    const notesAll = shared(NOTES_SHARED) ?? {};
    const notesJson = JSON.stringify(notesAll);
    if (notesJson !== this.lastNotesJson) {
      this.lastNotesJson = notesJson;
      localStorage.setItem(NOTES_KEY, notesJson);
    }
    const history = this.history, commit = history ? this.commit : null, openPath = this.openPath();
    const repoNotes = this.root ? (notesAll[this.repoKey()] ?? []) : [];
    const t = theme(), size = 12, family = settings().font_family;
    const { width: savedWidth, collapsed } = this.layout();
    const treeWidth = this.clampTree(this.dragWidth ?? savedWidth);
    const diffWidth = Math.max(0, this.viewPx / zoom() - (collapsed ? 0 : treeWidth + DIVIDER_HIT + (history ? FILES_WIDTH : 0)));
    const side = this.diffLayout(diffWidth, size) === "split";
    this.activeSide = side;
    const rows = this.doc ? (side ? this.doc.split : this.doc.unified) : [];
    const rowH = rowHeight(size), gutterW = this.gutter(size);
    const display = this.buildDisplayItems(rows, side, repoNotes, diffWidth, rowH);
    this.diffScroll.measure(display.sizes);
    const minW = Math.max(300, this.longest * this.colWidth(size) + gutterW * 2 + 54);
    this.diffScroll.setContent(minW, !side);
    if (this.pendingRevealRow !== null) {
      const target = display.rowToDisplay.get(this.pendingRevealRow);
      this.pendingRevealRow = null;
      if (target !== undefined) this.diffScroll.reveal(target, "nearest");
    }
    if (this.pendingRevealComposer) {
      this.pendingRevealComposer = false;
      if (display.composerIndex >= 0) this.diffScroll.reveal(display.composerIndex, "nearest");
    }
    const style = {
      t, height: rowH, gutter: gutterW,
      plus: tint(t.ansi2), minus: tint(t.ansi1),
      plusWord: tint(t.ansi2, "48"), minusWord: tint(t.ansi1, "48"),
      emptySide: tint(t.raised, "70"),
      cursorBg: tint(t.foreground, "14"),
      selBg: tint(t.accent, "28"),
      noted: display.noted,
      hoverRow: history ? null : this.hoverRow,
      selection: history ? null : this.selection,
      offsetX: side ? 0 : this.diffScroll.left,
    };
    const shown = (history ? commit?.files ?? NO_FILES : this.files).find((f) => f.path === openPath);
    const shownViewed = !history && this.isViewed(shown);
    const empty = this.error || (history ? this.historyEmpty() : !this.files.length ? (this.loading ? LOADING : this.root ? "No uncommitted changes" : "No folder") : this.open ? "" : "Select a file to view its changes");
    this.showedLoading = empty === LOADING;
    const probe = div().absolute().top(0).left(0).opacity(0).flex_none().whitespace_nowrap().child("0000000000")
      .on_size_change((s, cx) => {
        const col = (s.width / zoom()) / 10;
        if (col > 1 && Math.abs(col - (this.measuredCol ?? 0)) > 0.05) {
          this.measuredCol = col;
          cx.notify();
        }
      });
    const diffBody = this.diffScroll.view(t, !side, (i) => {
      const item = display.items[i];
      if (item.kind === "note") return this.inlineNoteCard(item, style);
      if (item.kind === "composer") return this.inlineComposer(style);
      return side ? this.splitRow(item.row, item.rowIndex, style) : this.unifiedRow(item.row, item.rowIndex, style);
    }, (cx) => {
      if (this.hoverRow !== null) { this.hoverRow = null; cx.notify(); }
    });
    const floating = !this.full && this.overlay !== undefined;
    const slash = openPath ? openPath.lastIndexOf("/") : -1;
    const openDir = slash >= 0 ? openPath.slice(0, slash + 1) : "";
    const openName = slash >= 0 ? openPath.slice(slash + 1) : (openPath ?? "");
    const showBottomBar = collapsed && Boolean(openPath);
    const diffPane = v_flex().flex_1().min_w(0).min_h(0)
      .when(floating && !showBottomBar, (e) => e.pb(6))
      .child(h_flex().h(38).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1())
        .when(Boolean(openPath), (e) => e.child(h_flex().flex_none().gap(6).items_center()
          .child(h_flex().h(26).flex_none().items_center().rounded(8).border_1().border_color(t.border).gap(1).p(2).bg(t.surface)
            .child(this.barButton(t, "md-unified", "Unified", this.mode === "unified", (cx) => this.setMode("unified", cx), "Show one column (S)"))
            .child(this.barButton(t, "md-split", "Split", this.mode === "split", (cx) => this.setMode("split", cx), "Show side by side (S)"))
            .child(this.barButton(t, "md-auto", "Auto", this.mode === "auto", (cx) => this.setMode("auto", cx), "Choose layout automatically")))
          .child(this.pillButton(t, "md-whole", "Whole file", this.whole, (cx) => this.toggleWhole(cx), this.whole ? "Show changes only (W)" : "Show the whole file (W)"))
          .child(this.pillButton(t, "md-zed", "Zed", null, (cx) => this.openInZed(cx), "Open file in Zed at active line"))
          .when(!history, (e) => e.child(this.pillButton(t, "md-viewed", "Viewed", shownViewed, (cx) => this.toggleViewed(cx), shownViewed ? "Unmark viewed (V)" : "Mark viewed and go to next (V)", "assets/check.svg")))))
        .when(!history && Boolean(this.root), (e) => e.child(this.pillButton(t, "md-notes", repoNotes.length ? `Notes (${repoNotes.length})` : "Notes", null, (cx) => this.openNotes(cx), "View and manage review notes"))))
      .child(div().flex_1().min_h(0).relative().when(Boolean(family), (e) => e.font_family(family)).text_size(size)
        .when(this.dimStale, (e) => e.opacity(0.45))
        .child(probe)
        .child(diffBody)
        .when(!rows.length && Boolean(empty), (e) => e.child(div().absolute().inset_0().flex().items_center().justify_center().text_size(13).text_color(t.dim).child(empty)))
        .when(Boolean(this.doc?.cut), (e) => e.child(div().absolute().bottom(8).right(16).px(8).py(3).rounded(6).bg(t.raised).text_size(11).text_color(t.muted).child(`Only the first ${DIFF_MOST} lines are shown`))))
      .when(Boolean(this.note), (e) => e.child(div().px(14).py(8).text_size(11).text_color(t.ansi1).child(this.note)))
      .when(showBottomBar, (e) => e.child(h_flex().h(28).flex_none().px(14).gap(8).items_center().border_t(1).border_color(t.border).bg(t.surface).text_size(12)
        .when(floating, (b) => b.rounded_b(11))
        .child(h_flex().flex_1().min_w(0).items_center()
          .when(Boolean(openDir), (d) => d.child(div().min_w(0).truncate().text_color(t.dim).child(openDir)))
          .child(div().flex_none().text_color(t.foreground).child(openName)))
        .when(shown?.add > 0, (c) => c.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${shown.add}`)))
        .when(shown?.del > 0, (c) => c.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`-${shown.del}`)))));
    const listBox = (id, items, keyOf, row, click, height = 26) => div().flex_1().min_h(0).relative()
      .child(div().absolute().inset_0().py(4).child(v_virtual_list(id, items.length, height, (i) => keyOf(items[i]),
        (range) => items.slice(range.start, range.end).map(row)).on_item_click(click).size_full()))
      .child(Scrollbar.vertical(id).absolute().inset_0());
    const iconBtn = (id, iconPath, tip, onClick) => div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.handle.focus(); onClick(cx); })
      .child(svg(iconPath).size(14));
    const foldBtn = (id, owner) => {
      const isFolded = owner.collapsed.size > 0;
      return iconBtn(id, `assets/chevrons-${isFolded ? "up-down" : "down-up"}.svg`, isFolded ? "Expand all folders" : "Collapse all folders", (cx) => this.toggleFold(cx, owner));
    };
    const workingTree = this.treeFor(this).rows;
    const commitTree = commit ? this.treeFor(commit).rows : NO_FILES;
    const count = commit?.files?.length;
    const filesPane = history && v_flex().w(FILES_WIDTH).flex_none().min_h(0).border_r(1).border_color(t.border)
      .child(h_flex().h(38).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().child(count === undefined ? "" : `${count} file${count === 1 ? "" : "s"}`))
        .when(Boolean(count), (e) => e.child(foldBtn("mdf-fold-commit", commit))))
      .child(listBox("floating-diff-commit-files", commitTree, (row) => row.key, (row) => this.treeRow(row, t, "cm", commit?.open ?? null, true), (key, cx) => this.pickCommitFileRow(key, cx)));
    const workingFiles = workingTree.filter((r) => !r.dir);
    const filePos = this.open ? workingFiles.findIndex((r) => r.file.path === this.open) + 1 : 0;
    const filesCount = this.files.length ? (filePos > 0 ? `${filePos} of ${this.files.length}` : String(this.files.length)) : (this.loaded ? "0" : "");
    const commitPos = this.commit ? this.commits.findIndex((c) => c.sha === this.commit.sha) + 1 : 0;
    const commitsCount = this.commits.length ? (commitPos > 0 ? `${commitPos} of ${this.commits.length}` : String(this.commits.length)) : (this.commitsText === null ? "" : "0");
    const filesEmpty = this.error || (!this.files.length ? (this.loading ? LOADING : this.root ? "No uncommitted changes" : "No folder") : "");
    const commitsEmpty = !this.root ? (this.loading ? LOADING : "No folder") : !this.commits.length ? (this.commitsText === null ? "Loading commits…" : "No commits") : "";
    const emptyBody = (id, label, onActivate) => div().id(id).flex_1().min_h(0).flex().items_center().justify_center().px(12).text_size(12).text_color(t.dim).cursor_pointer()
      .on_click((_e, cx) => { this.handle.focus(); onActivate(cx); })
      .child(label);
    const sectionCard = (id, num, title, countLabel, active, onActivate, body, footer = null, action = null) => v_flex()
      .id(id).w_full().min_h(0).rounded(10).border_1().border_color(active ? t.accent : t.border).bg(t.background).overflow_hidden()
      .child(h_flex().id(`${id}-head`).h(30).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.handle.focus(); onActivate(cx); })
        .child(div().flex_none().text_size(11).font_medium().text_color(active ? t.accent : t.dim).child(`[${num}]`))
        .child(div().flex_1().min_w(0).truncate().text_size(12).when(active, (e) => e.font_semibold()).when(!active, (e) => e.font_medium()).text_color(active ? t.foreground : t.muted).child(title))
        .when(Boolean(countLabel), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(countLabel)))
        .when(Boolean(action), (e) => e.child(action)))
      .child(body)
      .when(Boolean(footer), (e) => e.child(footer));
    const filesH = this.filesSectionHeight();
    const filesCard = sectionCard(
      "floating-diff-sec-files", 1, "Files", filesCount, !history,
      (cx) => this.activateSection(false, cx),
      workingTree.length
        ? listBox("floating-diff-files", workingTree, (row) => row.key, (row) => this.treeRow(row, t, "wt", this.open, !history), (key, cx) => this.pickWorkingRow(key, cx))
        : emptyBody("floating-diff-files-empty", filesEmpty || "No uncommitted changes", (cx) => this.activateSection(false, cx)),
      this.limited ? div().px(10).py(4).border_t(1).border_color(t.border).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files") : null,
      this.files.length ? foldBtn("mdf-fold-files", this) : null,
    ).h(filesH).flex_none();
    const commitsCard = sectionCard(
      "floating-diff-sec-commits", 2, "Commits", commitsCount, history,
      (cx) => this.activateSection(true, cx),
      this.commits.length
        ? listBox("floating-diff-commits", this.commits, (c) => c.sha, (c) => this.commitRow(c, t, history), (key, cx) => this.pickCommit(key, cx), COMMIT_ROW)
        : emptyBody("floating-diff-commits-empty", commitsEmpty || "No commits", (cx) => this.activateSection(true, cx)),
    ).flex_1();
    const gripHot = Boolean(this.sectionDrag) || this.hoverGrip;
    const sectionGrip = div().id("floating-diff-section-resize").h(SECTION_GAP).flex_none().flex().items_center().justify_center().cursor_row_resize()
      .on_hover((hovered, cx) => { this.hoverGrip = hovered; cx.notify(); })
      .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.startSectionDrag(e, filesH, cx); })
      .child(div().w(GRIP_W).h(2).rounded(1).bg(gripHot ? t.accent : t.border));
    const treePane = v_flex().w(treeWidth).flex_none().min_h(0).py(SECTION_PAD).pl(SECTION_PAD).pr(4)
      .child(filesCard)
      .child(sectionGrip)
      .child(commitsCard);
    const hot = Boolean(this.drag) || this.hoverDivider;
    const divider = div().id("floating-diff-divider").relative().w(DIVIDER_HIT).flex_none().cursor_col_resize()
      .on_hover((hovered, cx) => { this.hoverDivider = hovered; cx.notify(); })
      .on_mouse_down("left", (e) => this.startDrag(e, treeWidth))
      .child(div().absolute().top(0).bottom(0).left((DIVIDER_HIT - 1) / 2).w(1).bg(hot ? t.accent : t.border));
    const repoName = this.root ? this.root.split("/").filter(Boolean).pop() : "";
    const totalAdd = this.files.reduce((n, f) => n + f.add, 0);
    const totalDel = this.files.reduce((n, f) => n + f.del, 0);
    const manyTrees = this.worktrees.length > 1;
    const branchPill = h_flex().h(26).flex_none().gap(5).items_center().px(9).rounded(8).border_1()
      .border_color(this.worktreeOpen ? t.accent : t.border)
      .bg(this.worktreeOpen ? t.selected : t.raised)
      .text_size(11.5)
      .text_color(this.worktreeOpen ? t.accent : t.foreground)
      .child(svg("assets/git-branch.svg").size(12).flex_none())
      .child(div().max_w(240).truncate().child(this.branch ?? ""))
      .when(manyTrees, (e) => e.id("mdf-branch").cursor_pointer().hover((s) => s.border_color(t.accent))
        .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).flex_none())
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.worktreeOpen = !this.worktreeOpen; cx.notify(); }));
    const pullLabel = this.pulling ? "Pulling…" : this.behind > 0 ? `Pull (${this.behind})` : "Pull";
    const pushLabel = this.pushing ? "Pushing…" : this.ahead > 0 ? `Push (${this.ahead})` : "Push";
    const pullBtn = h_flex().id("mdf-pull").h(26).flex_none().gap(5).items_center().px(9).rounded(8).border_1()
      .border_color(t.border)
      .bg(t.raised)
      .text_size(11.5)
      .text_color(this.pulling ? t.working : t.foreground)
      .when(!this.pulling, (e) => e.cursor_pointer().hover((s) => s.border_color(t.accent)))
      .tooltip(this.pulling ? "Pulling…" : "Pull changes (P)")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (!this.pulling) this.pull(cx); })
      .child(this.pulling
        ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
        : svg("assets/arrow-down.svg").size(12).flex_none())
      .child(pullLabel);
    const pushBtn = h_flex().id("mdf-push").h(26).flex_none().gap(5).items_center().px(9).rounded(8).border_1()
      .border_color(t.border)
      .bg(t.raised)
      .text_size(11.5)
      .text_color(this.pushing ? t.working : t.foreground)
      .when(!this.pushing, (e) => e.cursor_pointer().hover((s) => s.border_color(t.accent)))
      .tooltip(this.pushing ? "Pushing…" : "Push changes")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (!this.pushing) this.push(cx); })
      .child(this.pushing
        ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
        : svg("assets/arrow-up.svg").size(12).flex_none())
      .child(pushLabel);
    const topBar = h_flex().id("mdf-header").h(38).flex_none().px(12).gap(8).items_center().bg(t.surface).border_b(1).border_color(t.border).text_size(13).text_color(t.foreground)
      .when(floating, (e) => e.rounded_t(11))
      .child(iconBtn("mdf-tree", `assets/panel-left-${collapsed ? "open" : "close"}.svg`, collapsed ? "Show files" : "Hide files", (cx) => this.toggleTree(cx)))
      .child(svg("assets/git-compare-thin.svg").size(15).flex_none().text_color(t.muted))
      .child(div().font_semibold().flex_none().child("Git Diff"))
      .when(Boolean(repoName), (e) => e.child(div().truncate().child(repoName)))
      .when(Boolean(this.branch), (e) => e.child(branchPill).child(pullBtn).child(pushBtn))
      .child(div().flex_1())
      .when(this.loaded, (e) => e
        .child(div().text_size(11).text_color(t.ansi2).child(`+${totalAdd}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`-${totalDel}`)))
      .child(iconBtn("mdf-full", `mods/pane/${this.full ? "unzoom" : "zoom"}.svg`, this.full ? "Exit full screen (F)" : "Full screen (F)", (cx) => { this.full = !this.full; cx.notify(); }))
      .child(iconBtn("mdf-close", "assets/x.svg", "Close (Esc)", () => this.closeDialog()));
    const worktreeMenu = v_flex().id("mdf-wt-menu").absolute().top(40).left(140).w(320).max_h(200).p(4).rounded(8).border_1().border_color(t.border).bg(t.popover).overflow_y_scroll()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(this.worktrees.map((w, i) => {
        const current = w.path === this.root;
        return h_flex().id(`mdf-wt-${i}`).flex_none().h(30).px(8).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.selected))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.worktreeOpen = false;
            if (!current) { this.overrideRoot = w.path; this.refreshIfDue(cx); }
            cx.notify();
          })
          .child(div().size(14).flex_none().when(current, (e) => e.child(svg("mods/workspace-chrome/check.svg").size(14).text_color(t.accent))))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(w.branch));
      }));
    const bodyRow = h_flex().id("mdf-body").flex_1().min_h(0).items_stretch()
      .on_size_change((size, cx) => {
        if (size.width !== this.viewPx || size.height !== this.viewH) { this.viewPx = size.width; this.viewH = size.height; cx.notify(); }
      })
      .when(!collapsed, (e) => e.child(treePane).child(divider))
      .when(!collapsed && history, (e) => e.child(filesPane))
      .child(diffPane);
    const hasInner = Boolean(this.composer || this.worktreeOpen || this.selection || this.lineDrag || this.cursor);
    const panel = v_flex().id("floating-diff")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_mouse_down("left", (_e, cx) => {
        if (this.worktreeOpen) { this.worktreeOpen = false; cx.notify(); }
        this.handle.focus();
      })
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .on_window_mouse_move((e, cx) => {
        this.moveDrag(e, cx);
        this.moveSectionDrag(e, cx);
        if (this.diffScroll.moveThumb(e, !this.activeSide)) cx.notify();
        if (this.lineDrag && e.pressed_button !== "left") this.finishLineDrag(cx);
      })
      .on_window_mouse_up("left", (_e, cx) => {
        this.endDrag(cx);
        this.endSectionDrag(cx);
        this.diffScroll.endThumb();
        this.finishLineDrag(cx);
      })
      .when(hasInner, (e) => e.key_context(FLOAT_CONTEXT).on_action(BACK_ACTION, (_e, cx) => this.handleBack(cx)))
      .relative().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .when(floating, (e) => e.rounded(12).border_1().border_color(t.border))
      .child(topBar)
      .child(bodyRow)
      .when(this.worktreeOpen && manyTrees, (e) => e.child(worktreeMenu));
    if (this.overlay === undefined || this.full) return panel;
    return div().id("mdf-around").size_full().flex().items_center().justify_center()
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .on_click(() => this.closeDialog())
      .child(div().id("mdf-box").w(DIALOG_W).h(DIALOG_H).flex_none()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => cx.stop_propagation())
        .child(panel));
  }
}
