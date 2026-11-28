// Diff parsing, row layout, and word-level diff helpers.

export const MOST = 6000;
export const LONG = 2000;
const WORDS = 300;
const WIDE_GLYPH = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

export const untab = (text) => (text.includes("\t") ? text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4)) : text);
export const showLine = (text) => untab(text.length > LONG ? `${text.slice(0, LONG)}…` : text);

export function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(WIDE_GLYPH) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

export function parse(text) {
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
    if (++count > MOST) { out.cut = true; break; }
    hunk.lines.push({ kind, text: showLine(raw.slice(1)) });
  }
  return out;
}

export function added(text) {
  const all = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const lines = all.slice(0, MOST).map((l) => ({ kind: "+", text: showLine(l) }));
  return { hunks: text ? [{ old: 0, oldCount: 0, next: 1, nextCount: all.length, note: "", lines }] : [], binary: false, cut: all.length > MOST, oldBlob: null };
}

function groups(hunk) {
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

function gap(hunks, i) {
  const hunk = hunks[i], before = hunks[i - 1];
  const old = before ? before.old + Math.max(1, before.oldCount) : 1;
  const next = before ? before.next + Math.max(1, before.nextCount) : 1;
  const count = Math.min(hunk.old + Number(hunk.oldCount === 0) - old, hunk.next + Number(hunk.nextCount === 0) - next);
  return count > 0 ? { kind: "gap", hunk: i, old, next, count } : null;
}

function heading(rows, hunks, i, expanded, same) {
  const area = gap(hunks, i);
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

export function unified(doc, expanded) {
  const rows = [];
  doc.hunks.forEach((hunk, i) => {
    heading(rows, doc.hunks, i, expanded, unifiedSame);
    for (const g of groups(hunk)) {
      if (g.same) { rows.push(unifiedSame(g.same)); continue; }
      g.del.forEach((l, k) => rows.push({ kind: "-", old: l.n, text: l.text, pair: g.add[k]?.text ?? null }));
      g.add.forEach((l, k) => rows.push({ kind: "+", next: l.n, text: l.text, pair: g.del[k]?.text ?? null }));
    }
  });
  return rows;
}

export function split(doc, expanded) {
  const rows = [];
  doc.hunks.forEach((hunk, i) => {
    heading(rows, doc.hunks, i, expanded, splitSame);
    for (const g of groups(hunk)) {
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

export function widest(doc) {
  let n = 0;
  for (const h of doc.hunks) {
    for (const l of h.lines) n = Math.max(n, displayColumns(l.text));
  }
  return n;
}

const tokens = (text) => text.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/gu) ?? [];

export function words(text, other) {
  if (other === null || other === undefined || text === other) return null;
  const a = tokens(text), b = tokens(other);
  if (!a.length || !b.length || a.length > WORDS || b.length > WORDS) return null;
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
export function changes(doc) {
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

export function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return h;
}
