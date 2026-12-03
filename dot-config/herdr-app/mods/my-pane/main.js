// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "my-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { panes, props, run, theme, home, layout, spaces, openOverlay, closeOverlay, shared, setShared, checking, window, readTextFile, exec, notify } from "herdr";

const DIFF_ROOT = "my-diff.root", DIFF_HEADER = "my-diff.header", DIFF_LAYOUT = "my-diff.layout", DIFF_FOLD = "my-diff.fold", DIFF_PULL = "my-diff.pull", DIFF_TAB = "Git Diff";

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

const SCRIPT_MOD = "my-pane";
const SCRIPT_STATE = "run-scripts";
const SCRIPT_UP = 8;
const PM_COLOR = { npm: "ansi1", pnpm: "ansi3", yarn: "ansi4", bun: "foreground" };

const parentDir = (dir) => dir.replace(/[\\/][^\\/]+[\\/]?$/, "") || "/";
const baseName = (dir) => dir.split(/[\\/]/).filter(Boolean).pop() || dir;

function frameRadius() {
  let pane = null;
  try { pane = paneFrame(layout()); } catch {}
  const r = Number(pane?.radius ?? 6);
  return Math.max(0, Math.min(6, Number.isFinite(r) ? r : 6));
}

async function detectPackageManager(root, pkg, on) {
  const declared = /^(npm|pnpm|yarn|bun)@/.exec(String(pkg.packageManager ?? ""))?.[1];
  if (declared) return declared;
  const r = await exec(
    "sh",
    ["-c", 'for f in bun.lock bun.lockb pnpm-lock.yaml yarn.lock; do [ -e "$1/$f" ] && { echo "$f"; exit 0; }; done', SCRIPT_MOD, root],
    { on }
  ).catch(() => null);
  const lock = r?.stdout.trim() ?? "";
  return lock.startsWith("bun") ? "bun" : lock.startsWith("pnpm") ? "pnpm" : lock.startsWith("yarn") ? "yarn" : "npm";
}

function unquoteTomlString(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1);
  return null;
}

function stripTomlComment(line) {
  let quote = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && esc) { esc = false; continue; }
      if (quote === '"' && ch === "\\") { esc = true; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function normalizeSection(raw) {
  return raw.split(".").map((part) => {
    const t = part.trim();
    return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
  }).join(".");
}

function parsePyproject(text) {
  let name = null;
  const scripts = [];
  let section = "";
  let multiQuote = null;

  for (const rawLine of text.split(/\r?\n/)) {
    if (multiQuote) {
      if (rawLine.indexOf(multiQuote) !== -1) multiQuote = null;
      continue;
    }
    const clean = stripTomlComment(rawLine).trim();
    if (!clean) continue;

    if (clean.startsWith("[[")) {
      section = "";
      continue;
    }
    const hdr = /^\[\s*([^\[\]]+?)\s*\]$/.exec(clean);
    if (hdr) {
      section = normalizeSection(hdr[1]);
      continue;
    }

    const eq = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(.+)$/.exec(clean);
    if (!eq) continue;
    const key = eq[1] ?? eq[2] ?? eq[3];
    const rhs = eq[4].trim();

    if (rhs.startsWith('"""') || rhs.startsWith("'''")) {
      const q = rhs.slice(0, 3);
      if (rhs.indexOf(q, 3) === -1) multiQuote = q;
      continue;
    }

    const val = unquoteTomlString(rhs);
    if (val === null) continue;
    if (section === "project" && key === "name") name = val;
    else if (section === "project.scripts") scripts.push({ name: key, cmd: val });
  }

  return { name, scripts };
}

async function listTopLevelPyFiles(dir, on) {
  const r = await exec(
    "sh",
    ["-c", 'for f in "$1"/*.py; do [ -f "$f" ] && printf "%s\\n" "${f##*/}"; done', SCRIPT_MOD, dir],
    { on }
  ).catch(() => null);
  if (!r || r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((f) => f && f !== "__init__.py")
    .sort((a, b) => a.localeCompare(b));
}

function flattenJustExpr(node) {
  if (typeof node === "string") return node;
  if (!Array.isArray(node)) return "";
  if (node[0] === "variable" && typeof node[1] === "string") return `{{${node[1]}}}`;
  if (node[0] === "call" && typeof node[1] === "string") return `{{${node[1]}()}}`;
  if (node[0] === "concatenate") return node.slice(1).map(flattenJustExpr).join("");
  return node.map(flattenJustExpr).join("");
}

function previewJustRecipe(r) {
  if (r.doc) return String(r.doc).split(/\r?\n/)[0].trim();
  for (const line of r.body ?? []) {
    const text = (Array.isArray(line) ? line.map(flattenJustExpr).join("") : String(line)).trim();
    if (!text || text.startsWith("#!")) continue;
    return text.replace(/^[@-]+/, "").trim();
  }
  return "";
}

async function detectJsSource(dir, on) {
  const file = `${dir}/package.json`;
  const text = await readTextFile(file, { on }).catch(() => null);
  if (text === null) return { seen: false, source: null };
  let pkg;
  try { pkg = JSON.parse(text); } catch { return { seen: true, source: null }; }
  const scripts = Object.entries(pkg.scripts ?? {})
    .filter(([, v]) => typeof v === "string")
    .map(([name, cmd]) => ({ name, cmd }));
  if (!scripts.length) return { seen: true, source: null };
  const pm = await detectPackageManager(dir, pkg, on);
  const color = PM_COLOR[pm] ?? "foreground";
  const iconPath = `icons/${pm}.svg`;
  return {
    seen: true,
    source: {
      id: "js",
      label: "PACKAGE.JSON",
      prefix: `${pm} run`,
      icon: iconPath,
      color,
      root: dir,
      file,
      fileLabel: "package.json",
      fileIcon: "assets/file-json.svg",
      name: pkg.name || baseName(dir),
      items: scripts.map(({ name, cmd }) => ({
        id: `js:${name}`,
        source: "js",
        name,
        cmd,
        argv: [pm, "run", name],
        root: dir,
        icon: iconPath,
        color,
      })),
    },
  };
}

async function detectPySource(dir, on) {
  const file = `${dir}/pyproject.toml`;
  const text = await readTextFile(file, { on }).catch(() => null);
  if (text === null) return { seen: false, source: null };
  const { name, scripts } = parsePyproject(text);
  const pyFiles = await listTopLevelPyFiles(dir, on);
  const items = [
    ...scripts.map(({ name: scriptName, cmd }) => ({
      id: `uv:${scriptName}`,
      source: "py",
      name: scriptName,
      cmd,
      argv: ["uv", "run", scriptName],
      root: dir,
      icon: "icons/uv.svg",
      color: "ansi5",
    })),
    ...pyFiles.map((pyFile) => ({
      id: `py:${pyFile}`,
      source: "py",
      name: pyFile,
      cmd: `uv run ${pyFile}`,
      argv: ["uv", "run", pyFile],
      root: dir,
      icon: "icons/python.svg",
      color: "ansi4",
    })),
  ];
  if (!items.length) return { seen: true, source: null };
  return {
    seen: true,
    source: {
      id: "py",
      label: "PYPROJECT.TOML",
      prefix: "uv run",
      icon: "icons/uv.svg",
      color: "ansi5",
      root: dir,
      file,
      fileLabel: "pyproject.toml",
      fileIcon: "assets/file.svg",
      name: name || baseName(dir),
      items,
    },
  };
}

async function detectJustSource(dir, on) {
  let file = null;
  let fileLabel = null;
  for (const candidate of ["justfile", "Justfile", ".justfile"]) {
    const path = `${dir}/${candidate}`;
    const text = await readTextFile(path, { on }).catch(() => null);
    if (text !== null) {
      file = path;
      fileLabel = candidate;
      break;
    }
  }
  if (!file) return { seen: false, source: null };

  const r = await exec("just", ["--justfile", file, "--dump", "--dump-format", "json"], { cwd: dir, on }).catch(() => null);
  if (!r || r.code !== 0 || !r.stdout) return { seen: true, source: null };
  let dump;
  try { dump = JSON.parse(r.stdout); } catch { return { seen: true, source: null }; }

  const isPrivate = (rec) => Boolean(
    rec.private ||
    rec.name.startsWith("_") ||
    (rec.attributes ?? []).some((a) => a === "private" || (Array.isArray(a) && a[0] === "private"))
  );
  const hasRequiredParam = (rec) =>
    (rec.parameters ?? []).some((p) => p.default === null && p.kind !== "star" && !p.flag);

  const recipes = Object.values(dump.recipes ?? {}).filter((rec) => !isPrivate(rec) && !hasRequiredParam(rec));
  if (!recipes.length) return { seen: true, source: null };

  const defaultRecipe = recipes.find((rec) => (rec.attributes ?? []).includes("default")) ??
    recipes.find((rec) => rec.name === dump.first) ??
    recipes[0];

  const sourcePath = dump.source || file;
  return {
    seen: true,
    defaultId: defaultRecipe ? `just:${defaultRecipe.name}` : null,
    source: {
      id: "just",
      label: "JUSTFILE",
      prefix: "just",
      icon: "icons/make.svg",
      color: "ansi3",
      root: dir,
      file: sourcePath,
      fileLabel: baseName(sourcePath) || fileLabel,
      fileIcon: "assets/file.svg",
      name: baseName(dir),
      items: recipes.map((rec) => ({
        id: `just:${rec.name}`,
        source: "just",
        name: rec.name,
        cmd: previewJustRecipe(rec),
        argv: ["just", rec.name],
        root: dir,
        icon: "icons/make.svg",
        color: "ansi3",
      })),
    },
  };
}

async function findProject(cwd, on) {
  if (!cwd) return null;
  const stop = on ? "/" : home();
  const sources = [];
  let seenJs = false;
  let seenPy = false;
  let seenJust = false;
  let justDefaultId = null;

  for (let dir = cwd.replace(/[\\/]+$/, ""), i = 0; dir && i < SCRIPT_UP; dir = parentDir(dir), i++) {
    const [js, py, just] = await Promise.all([
      seenJs ? null : detectJsSource(dir, on),
      seenPy ? null : detectPySource(dir, on),
      seenJust ? null : detectJustSource(dir, on),
    ]);
    if (js?.seen) seenJs = true;
    if (py?.seen) seenPy = true;
    if (just?.seen) seenJust = true;
    if (js?.source) sources.push(js.source);
    if (py?.source) sources.push(py.source);
    if (just?.source) {
      sources.push(just.source);
      justDefaultId = just.defaultId;
    }
    if ((seenJs && seenPy && seenJust) || dir === stop || dir === "/" || dir === parentDir(dir)) break;
  }

  if (!sources.length) return null;
  const items = sources.flatMap((s) => s.items);
  return {
    key: sources[0].root,
    name: sources[0].name,
    on,
    sources,
    items,
    defaultId: justDefaultId,
  };
}

const scriptState = () => shared(SCRIPT_STATE) ?? { selected: {}, recent: {} };

function selectedItem(project) {
  const saved = scriptState().selected?.[project.key];
  return (
    project.items.find((s) => s.id === saved || s.name === saved) ??
    project.items.find((s) => s.name === "dev") ??
    project.items.find((s) => s.name === "start") ??
    (project.defaultId ? project.items.find((s) => s.id === project.defaultId) : null) ??
    project.items[0]
  );
}

function recentItems(project) {
  const saved = scriptState().recent?.[project.key] ?? [];
  const out = [];
  for (const id of saved) {
    const item = project.items.find((s) => s.id === id || s.name === id);
    if (item && !out.some((x) => x.id === item.id)) out.push(item);
  }
  return out;
}

function selectItem(project, itemId) {
  const s = scriptState();
  setShared(SCRIPT_STATE, { ...s, selected: { ...s.selected, [project.key]: itemId } });
}

function rememberItem(project, itemId) {
  const s = scriptState();
  const recent = [itemId, ...(s.recent?.[project.key] ?? []).filter((id) => id !== itemId)].slice(0, 3);
  setShared(SCRIPT_STATE, {
    selected: { ...s.selected, [project.key]: itemId },
    recent: { ...s.recent, [project.key]: recent },
  });
}

function runScript(project, item, cx, target, where = "tab") {
  rememberItem(project, item.id);
  if (where === "split") {
    const args = { direction: "right", argv: item.argv };
    if (target?.pane) args.pane = target.pane;
    run("pane.split", args);
    return;
  }
  const space = spaces().find((s) => s.id === target?.space) ?? spaces().find((s) => s.active);
  if (!space) return;
  const before = new Set(space.tabs.map((t) => t.id));
  const shown = space.tabs.find((t) => t.id === target?.tab) ?? space.tabs.find((t) => t.active);
  run("tab.new", { name: item.name, folder: item.root, argv: item.argv, space: space.id });
  // tab.new appends at the end; move it right after the source tab once created.
  if (shown) {
    cx.timer.after(250, () => {
      const fresh = spaces().find((s) => s.id === space.id)?.tabs.find((t) => !before.has(t.id));
      if (fresh && fresh.index !== shown.index + 1) run("tab.move", { id: fresh.id, index: shown.index + 1 });
    });
  }
}

function openScriptFile(path, label, on) {
  if (on) {
    notify({ title: `${label} is on another machine`, body: path, level: "info", timeout: 3000 });
    return;
  }
  exec("zed", [path])
    .then((r) => {
      if (r.code !== 0) notify({ title: `Could not open ${label} in Zed`, body: r.stderr.trim() || path, level: "error", timeout: 3000 });
    })
    .catch((e) => notify({ title: `Could not open ${label} in Zed`, body: String(e?.message ?? e), level: "error", timeout: 3000 }));
}

function openScriptMenu(project, target) {
  const recent = recentItems(project);
  const rows = recent.length + project.items.length;
  const sections = project.sources.length + (recent.length ? 1 : 0);
  const listHeight = Math.min(360, rows * 30 + sections * 25);
  const footerHeight = project.sources.length * 28;
  const height = Math.min(500, 12 + 28 + listHeight + 9 + footerHeight + 6);
  openOverlay({
    mod: SCRIPT_MOD,
    kind: "popup",
    frame: "none",
    width: 340,
    height,
    at: "pointer",
    props: { scriptPopup: { project, target } },
  });
}

function scriptControl(t, project, target, { height = 22 } = {}) {
  const item = selectedItem(project);
  const R = Math.min(5, frameRadius());
  const pid = target?.pane ?? "pane";
  const stop = (_e, cx) => cx.stop_propagation();
  const half = (id) => h_flex().id(id).h_full().gap(5).items_center().cursor_pointer().hover((st) => st.bg(t.hover)).on_mouse_down("left", stop);
  return h_flex()
    .id(`rs-ctl-${pid}`)
    .h(height)
    .flex_none()
    .items_center()
    .rounded(R)
    .border_1()
    .border_color(t.border)
    .bg(t.background)
    .overflow_hidden()
    .text_size(11.5)
    .child(
      half(`rs-pick-${pid}`)
        .pl(6)
        .pr(5)
        .max_w(170)
        .tooltip(`${project.name} - choose a script`)
        .on_click((_e, cx) => { cx.stop_propagation(); openScriptMenu(project, target); })
        .child(svg(item.icon).size(12).flex_none().text_color(t[item.color] ?? t.foreground))
        .child(div().min_w(0).truncate().text_color(t.foreground).child(item.name))
        .child(svg("assets/chevron-down.svg").size(11).flex_none().text_color(t.dim))
    )
    .child(div().w(1).h(12).flex_none().bg(t.border))
    .child(
      half(`rs-go-${pid}`)
        .px(6)
        .tooltip(`Run ${item.argv.join(" ")} in a new tab`)
        .on_click((_e, cx) => { cx.stop_propagation(); runScript(project, item, cx, target); })
        .child(svg("assets/play.svg").size(11).text_color(t.ansi2))
    );
}

function renderScriptPopup(popup, overlayId) {
  const t = theme();
  const R = frameRadius();
  const { project: p, target } = popup;
  const close = () => closeOverlay(overlayId);
  const chosen = selectedItem(p).id;
  const recent = recentItems(p);
  const rows = recent.length + p.items.length;
  const sections = p.sources.length + (recent.length ? 1 : 0);
  const listHeight = Math.min(360, rows * 30 + sections * 25);

  const caption = (text, right) => h_flex()
    .h(25)
    .flex_none()
    .px(10)
    .pt(6)
    .pb(2)
    .gap(6)
    .items_center()
    .child(div().flex_1().min_w(0).truncate().text_size(10.5).font_semibold().text_color(t.dim).child(text))
    .when(Boolean(right), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(right)));

  const row = (item, key) => h_flex()
    .id(`rs-${key}-${item.id}`)
    .h(30)
    .flex_none()
    .pl(10)
    .pr(4)
    .gap(8)
    .items_center()
    .rounded(R)
    .cursor_pointer()
    .when(item.id === chosen, (el) => el.bg(t.selected))
    .when(item.id !== chosen, (el) => el.hover((st) => st.bg(t.hover)))
    .on_click(() => { selectItem(p, item.id); close(); })
    .child(svg(item.icon).size(12).flex_none().text_color(t[item.color] ?? t.foreground))
    .child(div().flex_none().max_w(120).truncate().text_size(12.5).text_color(t.foreground).child(item.name))
    .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(item.cmd))
    .child(
      div()
        .id(`rs-run-${key}-${item.id}`)
        .size(24)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(R)
        .tooltip("Run in a new tab")
        .hover((st) => st.bg(t.raised))
        .on_click((_e, cx) => { cx.stop_propagation(); close(); runScript(p, item, cx, target, "tab"); })
        .child(svg("assets/play.svg").size(13).text_color(t.ansi2))
    )
    .child(
      div()
        .id(`rs-split-${key}-${item.id}`)
        .size(24)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(R)
        .tooltip("Run beside this pane")
        .hover((st) => st.bg(t.raised))
        .on_click((_e, cx) => { cx.stop_propagation(); close(); runScript(p, item, cx, target, "split"); })
        .child(svg("assets/columns-2.svg").size(13).text_color(t.dim))
    );

  const headerRight = p.sources.length === 1 ? p.sources[0].prefix : `${p.sources.length} sources`;

  return v_flex()
    .id("rs-menu")
    .size_full()
    .p(5)
    .rounded(8)
    .border_1()
    .border_color(t.border)
    .bg(t.popover ?? t.surface)
    .text_color(t.foreground)
    .child(
      h_flex()
        .h(26)
        .flex_none()
        .px(10)
        .gap(6)
        .items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().child(p.name))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(headerRight))
    )
    // Popup sizes to content, so the scroll list needs an explicit height.
    .child(
      v_flex()
        .id("rs-scroll")
        .flex_none()
        .h(listHeight)
        .overflow_y_scrollbar()
        .when(recent.length > 0, (el) => el.child(caption("RECENT")).children(recent.map((item) => row(item, "recent"))))
        .children(
          p.sources.flatMap((src) => [
            caption(src.label, src.prefix),
            ...src.items.map((item) => row(item, src.id)),
          ])
        )
    )
    .child(div().h(1).mx(6).my(4).flex_none().bg(t.border))
    .children(
      p.sources.map((src) =>
        h_flex()
          .id(`rs-open-${src.id}`)
          .h(28)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .rounded(R)
          .cursor_pointer()
          .text_size(12.5)
          .hover((st) => st.bg(t.hover))
          .on_click(() => { openScriptFile(src.file, src.fileLabel, p.on); close(); })
          .child(svg(src.fileIcon).size(13).flex_none().text_color(t.dim))
          .child(`Open ${src.fileLabel}`)
      )
    );
}

export default class Pane extends View {
  init(_props, cx) {
    this.hovered = false;
    this.scriptProject = null;
    this.scriptKey = null;
    this.scriptDetecting = false;
    this.scriptPending = false;
    if (checking() || props()?.picker || props()?.scriptPopup) return;
    cx.timer.every(15000, (cx) => {
      if (window()?.visible === false) return;
      const p = this.me();
      if (p?.terminal) this.detectScripts(cx, p, true);
    });
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  spaceOf(p) {
    return spaces().find((s) => s.tabs?.some((x) => x.id === p.tab)) ?? null;
  }

  detectScripts(cx, p, force = false) {
    const cwd = p.cwd ?? null;
    const on = this.spaceOf(p)?.machine ?? null;
    const key = JSON.stringify([cwd, on]);
    if (key === this.scriptKey && !force) return;
    if (this.scriptDetecting) {
      this.scriptPending = true;
      return;
    }
    this.scriptKey = key;
    this.scriptDetecting = true;
    this.scriptPending = false;
    cx.spawn(async (cx) => {
      try {
        const proj = await findProject(cwd, on);
        if (this.scriptKey === key) this.scriptProject = proj;
      } catch {
        if (this.scriptKey === key) this.scriptProject = null;
      } finally {
        this.scriptDetecting = false;
        cx.notify();
        if (this.scriptPending) {
          this.scriptPending = false;
          const cur = this.me();
          if (cur?.terminal) this.detectScripts(cx, cur, true);
        }
      }
    });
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

  pullButton(t, p, d) {
    const pulling = Boolean(d?.pulling);
    return h_flex()
      .id(`diff-pull-${p.pane}`)
      .gap(4)
      .items_center()
      .px(6)
      .py(1)
      .rounded(4)
      .border_1()
      .border_color(t.border)
      .text_size(11)
      .text_color(pulling ? t.working : t.muted)
      .when(!pulling, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .tooltip(pulling ? "Pulling…" : "Pull changes (P)")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (pulling) return;
        setShared(DIFF_PULL, { ...(shared(DIFF_PULL) ?? {}), [p.tab]: { at: Date.now() } });
      })
      .child(pulling
        ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
        : svg("assets/arrow-down.svg").size(11).flex_none())
      .child(pulling ? "Pulling…" : "Pull");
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
      .when(Boolean(d?.branch), (e) => e.child(this.branchPill(t, p, d)).child(this.pullButton(t, p, d)))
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
    if (props()?.scriptPopup) return renderScriptPopup(props().scriptPopup, props().overlay);
    if (props()?.picker) return this.picker(t);
    const p = this.me();
    if (p?.mod === "my-diff") return this.diffHeader(t, p);
    if (!p) return div();
    const space = this.spaceOf(p);
    if (p.terminal && !checking()) this.detectScripts(cx, p);
    const own = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const tab = this.tabOf(p);
    const name = tab?.named ? tab.name : own;
    const sub = tab?.named && (tab.panes > 1 || p.name) ? own : null;
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    const lead = st === "working"
      ? h_flex().w(14).flex_none().justify_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
      : pic;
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
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(lead), (el) => el.child(lead))
      .child(div().id(`pane-name-${pane}`).flex_none().truncate().max_w(260).font_medium().text_color(t.foreground)
        .on_mouse_down("left", (e, cx) => {
          if (e.click_count !== 2) return;
          cx.stop_propagation();
          openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename pane", value: p.name ?? "", command: { name: "pane.rename", args: { pane } } } });
        })
        .child(name))
      .when(Boolean(sub), (el) => el.child(div().flex_none().truncate().max_w(160).text_color(t.dim).child(`\u00b7 ${sub}`)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(folder(p.cwd)))
      .when(Boolean(p.terminal && this.scriptProject), (el) =>
        el.child(scriptControl(t, this.scriptProject, { pane, tab: p.tab, space: space?.id ?? null }))
      )
      .when(Boolean(p.terminal), (el) => el
        .child(div()
          .id(`ph-md-${pane}`)
          .p(3)
          .rounded(4)
          .text_color(t.dim)
          .cursor_pointer()
          .tooltip("Git Diff")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            run("pane.focus", { pane });
            run("mod.open", { name: "floating-diff" });
          })
          .child(svg("assets/git-compare-thin.svg").size(14))))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
      .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
      .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
      .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane }));
  }
}
