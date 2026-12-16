// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "my-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { panes, props, run, theme, home, layout, spaces, openOverlay, closeOverlay, shared, setShared, checking, window, readTextFile, exec, notify, watchFolder } from "herdr";

const USAGE_PROVIDERS = {
  gemini: {
    name: "Gemini", icon: "assets/antigravity.svg", cacheKey: "my-usage.cache", fetchKey: "my-usage.fetching", ttl: 120000,
    load: loadGeminiUsage,
    groups: (s) => (Array.isArray(s?.groups) ? geminiGroups(s.groups) : null),
  },
  claude: {
    name: "Claude", icon: "assets/claude-code.svg", watchDir: () => `${home()}/.claude/usage`,
    load: loadClaudeUsage,
    groups: (s) => (s?.data ? claudeGroups(s.data) : null),
  },
};

function usageKind(p) {
  const key = String(p?.program?.key ?? "").toLowerCase();
  if (key === "antigravity" || key === "orchestrator") return "gemini";
  if (key === "claude") return "claude";
  return null;
}

function formatAgo(ts) {
  if (!ts) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function formatReset(iso) {
  if (!iso) return "";
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return "";
  const diffMin = Math.floor((target - Date.now()) / 60000);
  if (diffMin <= 0) return "resets soon";
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  const mins = diffMin % 60;
  if (days > 0) return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
  if (hours > 0) return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  return `in ${mins}m`;
}

function windowLabel(w) {
  if (w === "weekly") return "Weekly";
  if (w === "5h") return "5h limit";
  return w || "";
}

function windowRank(w) {
  if (w === "5h") return 0;
  if (w === "weekly") return 1;
  return 2;
}

function geminiGroups(groups) {
  return (groups ?? [])
    .filter((g) => /gemini/i.test(g?.name ?? ""))
    .map((g) => ({ ...g, name: g.name === "Gemini Models" ? "Gemini" : g.name }));
}

function claudeGroups(data) {
  const now = Date.now();
  const buckets = [["five_hour", "5h"], ["seven_day", "weekly"]]
    .filter(([key]) => Number.isFinite(Number(data?.[key]?.used_percentage)))
    .map(([key, window]) => {
      const resetMs = Number(data[key].resets_at) * 1000;
      const expired = Number.isFinite(resetMs) && resetMs <= now;
      return {
        window,
        remaining_fraction: expired ? 1 : 1 - Number(data[key].used_percentage) / 100,
        reset_time: Number.isFinite(resetMs) && !expired ? new Date(resetMs).toISOString() : null,
      };
    });
  return buckets.length ? [{ name: "Claude", buckets }] : [];
}

async function loadGeminiUsage() {
  const r = await exec("agy", ["usage", "--json"], { cwd: "/tmp" });
  if (r.code !== 0) throw new Error(r.stderr?.trim() || r.stdout?.trim() || `agy exited with code ${r.code}`);
  const parsed = JSON.parse(r.stdout);
  const raw = parsed?.command?.data?.groups;
  if (parsed?.status !== "SUCCESS" || !Array.isArray(raw)) throw new Error("Unexpected usage output");
  return { groups: geminiGroups(raw), fetchedAt: Date.now() };
}

async function loadClaudeUsage() {
  const text = await readTextFile(`${USAGE_PROVIDERS.claude.watchDir()}/claude.json`);
  if (text === null) throw new Error("No usage yet: send a message in a Claude session");
  const data = JSON.parse(text);
  return { data, fetchedAt: Number(data?.fetchedAt) || null };
}

function usageError(e) {
  return e?.message ? String(e.message) : "Failed to load usage";
}

function readUsageCache(cacheKey) {
  let cached = shared(cacheKey);
  if (!cached) {
    try { cached = JSON.parse(localStorage.getItem(cacheKey) ?? "null"); } catch { cached = null; }
    if (cached) setShared(cacheKey, cached);
  }
  return cached;
}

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
  const r = Number(pane?.radius ?? pane?.corners?.radii?.[0] ?? 6);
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

function renderScriptMenuContent(t, p, target, close, cx) {
  const R = frameRadius();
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
    .w(340)
    .p(5)
    .rounded(8)
    .border_1()
    .border_color(t.border)
    .bg(t.popover ?? t.surface)
    .shadow_xl()
    .text_color(t.foreground)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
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

function scriptControl(t, project, target, { height = 22, open = false, onOpenChange } = {}, cx) {
  const item = selectedItem(project);
  const R = Math.min(5, frameRadius());
  const pid = target?.pane ?? "pane";
  const stop = (_e, cx) => cx.stop_propagation();
  const picker = h_flex()
    .id(`rs-pick-${pid}`)
    .h_full()
    .gap(5)
    .items_center()
    .cursor_pointer()
    .hover((st) => st.bg(t.hover))
    .pl(6)
    .pr(5)
    .max_w(170)
    .tooltip(`${project.name} - choose a script`)
    .child(svg(item.icon).size(12).flex_none().text_color(t[item.color] ?? t.foreground))
    .child(div().min_w(0).truncate().text_color(t.foreground).child(item.name))
    .child(svg("assets/chevron-down.svg").size(11).flex_none().text_color(t.dim));
  const menu = renderScriptMenuContent(t, project, target, () => onOpenChange?.(false, cx), cx);
  return h_flex()
    .id(`rs-ctl-${pid}`)
    .h(height)
    .flex_none()
    .items_center()
    .rounded(R)
    .border_1()
    .border_color(open ? t.accent : t.border)
    .bg(t.background)
    .overflow_hidden()
    .text_size(11.5)
    .child(
      Popover.new(`rs-pop-${pid}`)
        .anchor("top_right")
        .open(open)
        .on_open_change((next, c) => onOpenChange?.(next, c))
        .trigger(picker)
        .content(menu)
    )
    .child(div().w(1).h(12).flex_none().bg(t.border))
    .child(
      h_flex()
        .id(`rs-go-${pid}`)
        .h_full()
        .gap(5)
        .items_center()
        .cursor_pointer()
        .hover((st) => st.bg(t.hover))
        .on_mouse_down("left", stop)
        .px(6)
        .tooltip(`Run ${item.argv.join(" ")} in a new tab`)
        .on_click((_e, cx) => { cx.stop_propagation(); runScript(project, item, cx, target); })
        .child(svg("assets/play.svg").size(11).text_color(t.ansi2))
    );
}

function renderScriptPopup(popup, overlayId) {
  return renderScriptMenuContent(theme(), popup.project, popup.target, () => closeOverlay(overlayId));
}

export default class Pane extends View {
  init(_props, cx) {
    this.hovered = false;
    this.scriptProject = null;
    this.scriptKey = null;
    this.scriptDetecting = false;
    this.scriptPending = false;
    this.scriptOpen = false;
    this.usageOpen = false;
    this.usageStarted = null;
    this.usageLoop = null;
    this.usageWatch = null;
    this.watchedUsage = null;
    if (checking() || props()?.scriptPopup) return;
    cx.timer.every(15000, (cx) => {
      if (window()?.visible === false) return;
      const p = this.me();
      if (p?.terminal) this.detectScripts(cx, p, true);
      const kind = usageKind(p);
      if (kind) this.refreshUsageIfStale(cx, kind);
    });
  }

  startUsage(cx, kind) {
    this.usageLoop = null;
    this.usageWatch?.cancel();
    if (!USAGE_PROVIDERS[kind].watchDir) return this.refreshUsageIfStale(cx, kind);
    const loop = (this.usageLoop = {});
    const dir = USAGE_PROVIDERS[kind].watchDir();
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", dir]);
      while (this.usageLoop === loop) {
        this.usageWatch = watchFolder(dir);
        const failed = this.usageWatch.then(() => null, (e) => e);
        await this.loadWatchedUsage(kind);
        cx.notify();
        const err = await failed;
        if (err) {
          this.watchedUsage = { ...this.watchedUsage, error: usageError(err) };
          cx.notify();
          return;
        }
      }
    });
  }

  async loadWatchedUsage(kind) {
    try {
      this.watchedUsage = { ...(await USAGE_PROVIDERS[kind].load()), error: null };
    } catch (e) {
      this.watchedUsage = { ...this.watchedUsage, error: usageError(e) };
    }
  }

  refreshUsageIfStale(cx, kind) {
    const { cacheKey, ttl } = USAGE_PROVIDERS[kind];
    const fetchedAt = cacheKey ? readUsageCache(cacheKey)?.fetchedAt : null;
    if (ttl && (typeof fetchedAt !== "number" || Date.now() - fetchedAt >= ttl)) this.refreshUsage(cx, kind);
    else cx.notify();
  }

  refreshUsage(cx, kind, force = false) {
    const { cacheKey, fetchKey, load } = USAGE_PROVIDERS[kind];
    if (!cacheKey) {
      cx.spawn(async (cx) => { await this.loadWatchedUsage(kind); cx.notify(); });
      return;
    }
    const started = shared(fetchKey);
    if (!force && typeof started === "number" && Date.now() - started < 15000) return;
    setShared(fetchKey, Date.now());
    cx.notify();
    cx.spawn(async (cx) => {
      let next;
      try {
        next = { ...(await load()), error: null };
        try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch {}
      } catch (e) {
        next = { ...readUsageCache(cacheKey), error: usageError(e) };
      }
      setShared(cacheKey, next);
      setShared(fetchKey, null);
      cx.notify();
    });
  }

  renderUsageTile(b, t) {
    const raw = Number(b?.remaining_fraction ?? 0);
    const frac = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
    const pct = Math.round(frac * 100);
    const color = frac >= 0.5 ? t.ansi2 : frac >= 0.2 ? t.ansi3 : t.ansi1;
    const reset = formatReset(b?.reset_time);
    return v_flex()
      .flex_1()
      .min_w(0)
      .p(10)
      .gap(6)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.surface ?? t.background)
      .child(div().text_size(11).font_semibold().text_color(t.dim).truncate().child(windowLabel(b?.window)))
      .child(div().text_size(21).font_semibold().text_color(color).child(`${pct}%`))
      .child(
        div()
          .w_full()
          .h(5)
          .rounded_full()
          .bg(t.border)
          .overflow_hidden()
          .when(pct > 0, el => el.child(div().h_full().w(`${pct}%`).rounded_full().bg(color))),
      )
      .child(div().text_size(10.5).text_color(t.dim).truncate().child(reset || " "));
  }

  renderUsageBody(t, usage, loading) {
    if (loading && !usage.groups) {
      return h_flex()
        .h(92)
        .items_center()
        .justify_center()
        .gap(8)
        .child(svg("mods/workspace-chrome/spinner.svg").size(14).flex_none().text_color(t.working).spin(900))
        .child(div().text_size(12).text_color(t.dim).child("Loading usage..."));
    }
    if (usage.error && !usage.groups) {
      return h_flex()
        .h(92)
        .items_center()
        .justify_center()
        .px(6)
        .child(div().w_full().text_size(12).text_color(t.ansi1).child(usage.error));
    }
    if (!usage.groups || usage.groups.length === 0) {
      return h_flex()
        .h(92)
        .items_center()
        .justify_center()
        .child(div().text_size(12).text_color(t.dim).child("No usage data"));
    }
    return v_flex()
      .gap(8)
      .when(Boolean(usage.error), el => el.child(div().text_size(11).text_color(t.ansi1).truncate().child(usage.error)))
      .children(
        usage.groups.map((g) => {
          const buckets = [...(Array.isArray(g?.buckets) ? g.buckets : [])].sort((a, b) => windowRank(a?.window) - windowRank(b?.window));
          return h_flex().gap(8).items_stretch().children(buckets.map((b) => this.renderUsageTile(b, t)));
        }),
      );
  }

  renderUsageControl(t, pane, cx, kind) {
    const { name, icon, cacheKey, fetchKey, groups } = USAGE_PROVIDERS[kind];
    const state = cacheKey ? readUsageCache(cacheKey) : this.watchedUsage;
    const usage = { groups: groups(state), fetchedAt: typeof state?.fetchedAt === "number" ? state.fetchedAt : null, error: state?.error ?? null };
    const loading = fetchKey ? Boolean(shared(fetchKey)) : !state;
    if (!checking() && this.usageStarted !== kind) {
      this.usageStarted = kind;
      this.startUsage(cx, kind);
    }
    const buckets = usage.groups?.[0]?.buckets ?? [];
    const fiveH = buckets.find((b) => b?.window === "5h") ?? buckets[0];
    const hasPct = fiveH && Number.isFinite(Number(fiveH.remaining_fraction));
    const frac = hasPct ? Math.max(0, Math.min(1, Number(fiveH.remaining_fraction))) : null;
    const pct = frac !== null ? Math.round(frac * 100) : null;
    const pctColor = frac === null ? t.dim : frac >= 0.5 ? t.ansi2 : frac >= 0.2 ? t.ansi3 : t.ansi1;
    const ago = formatAgo(usage.fetchedAt);
    const R = Math.min(5, frameRadius());

    const pill = h_flex()
      .id(`ph-usage-${pane}`)
      .h(22)
      .flex_none()
      .px(7)
      .gap(5)
      .items_center()
      .rounded(R)
      .border_1()
      .border_color(this.usageOpen ? t.accent : t.border)
      .bg(t.background)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`${name} usage`)
      .child(svg(icon).size(12).flex_none().text_color(t.muted))
      .child(
        pct !== null
          ? div().text_size(11).font_semibold().text_color(pctColor).child(`${pct}%`)
          : loading
            ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
            : div().text_size(11).text_color(t.dim).child("--"),
      );

    const card = v_flex()
      .id(`ph-usage-pop-${pane}`)
      .w(316)
      .p(12)
      .gap(10)
      .rounded(10)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .shadow_xl()
      .text_color(t.foreground)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(
        h_flex()
          .h(22)
          .flex_none()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .items_center()
              .gap(7)
              .min_w(0)
              .child(svg(icon).size(13).flex_none().text_color(t.muted))
              .child(div().text_size(13).font_semibold().text_color(t.foreground).child(name))
              .when(Boolean(ago), el => el.child(div().text_size(11).text_color(t.dim).child(ago))),
          )
          .child(
            div()
              .id(`ph-usage-ref-${pane}`)
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .tooltip("Refresh")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.refreshUsage(cx, kind, true); })
              .child(
                loading
                  ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
                  : svg("assets/refresh.svg").size(13).flex_none().text_color(t.muted),
              ),
          ),
      )
      .child(this.renderUsageBody(t, usage, loading));

    return Popover.new(`usage-pop-${pane}`)
      .anchor("top_right")
      .open(this.usageOpen)
      .on_open_change((open, cx) => {
        this.usageOpen = open;
        if (open) this.refreshUsageIfStale(cx, kind);
        cx.notify();
      })
      .trigger(pill)
      .content(card);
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

  pillGroup(t, id, items) {
    const R = Math.min(6, frameRadius());
    const box = h_flex()
      .id(id)
      .h(22)
      .flex_none()
      .items_center()
      .rounded(R)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .overflow_hidden();
    items.forEach((el, i) => {
      if (i > 0 && el === "|") box.child(div().w(1).h(12).flex_none().bg(t.border));
      else if (el) box.child(el);
    });
    return box;
  }

  pillSeg(t, id, path, tip, onClick, { color, px = 6 } = {}) {
    return h_flex()
      .id(id)
      .h_full()
      .px(px)
      .items_center()
      .justify_center()
      .text_color(color ?? t.dim)
      .cursor_pointer()
      .tooltip(tip)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick();
      })
      .child(svg(path).size(13));
  }

  render(cx) {
    const t = theme();
    if (props()?.scriptPopup) return renderScriptPopup(props().scriptPopup, props().overlay);
    const p = this.me();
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
    const frame = paneFrame(layout());
    const bottom = frame?.header?.position === "bottom";
    const lead = st === "working"
      ? h_flex().w(14).flex_none().justify_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
      : pic;
    const paneItems = [
      this.pillSeg(t, `ph-r-${pane}`, "mods/pane/split-right.svg", "Split right", () => run("pane.split", { direction: "right", pane })),
      this.pillSeg(t, `ph-d-${pane}`, "mods/pane/split-down.svg", "Split down", () => run("pane.split", { direction: "down", pane })),
      ...((tab?.panes ?? 0) > 1 || p.zoomed
        ? [this.pillSeg(t, `ph-z-${pane}`, `mods/pane/${p.zoomed ? "unzoom" : "zoom"}.svg`, p.zoomed ? "Unzoom" : "Zoom", () => run("pane.zoom", { pane }))]
        : []),
      "|",
      this.pillSeg(t, `ph-x-${pane}`, "mods/pane/close.svg", "Close pane", () => run("pane.close", { pane })),
    ];
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(6)
      .items_center()
      .bg(t.chrome)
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
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(folder(p.cwd)))
      .when(Boolean(p.terminal && this.scriptProject), (el) =>
        el.child(scriptControl(t, this.scriptProject, { pane, tab: p.tab, space: space?.id ?? null }, {
          open: this.scriptOpen,
          onOpenChange: (open, c) => { this.scriptOpen = open; c.notify(); },
        }, cx))
      )
      .when(Boolean(p.terminal), (el) => el.child(
        this.pillGroup(t, `ph-tools-${pane}`, [
          this.pillSeg(t, `ph-ft-${pane}`, "assets/folder.svg", "Files", () => {
            run("pane.focus", { pane });
            openOverlay({ mod: "filetree", kind: "dialog", width: 0.55, height: 0.8 });
          }, { color: t.muted, px: 7 }),
          "|",
          this.pillSeg(t, `ph-md-${pane}`, "assets/git-compare-thin.svg", "Git Diff", () => {
            run("pane.focus", { pane });
            run("mod.open", { name: "floating-diff" });
          }, { color: t.muted, px: 7 }),
        ])
      ))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(Boolean(p.terminal && usageKind(p)), (el) => el.child(this.renderUsageControl(t, pane, cx, usageKind(p))))
      .child(this.pillGroup(t, `ph-win-${pane}`, paneItems));
  }
}
