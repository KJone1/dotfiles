import * as fs from "fs/promises";
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, run, theme, home, knownAgents, props, closeOverlay } from "herdr";

const LIMIT = 150;

const BY_SESSION = String.raw`
  def inside($p):
    ($folders | length) == 0
    or any($folders[]; . as $f | $p == $f or ($f != $home and ($p | startswith($f + "/"))));
  [inputs | select(.sessionId and (.project | type) == "string" and (.display | type) == "string" and inside(.project))]
  | group_by(.sessionId)
  | map(sort_by(.timestamp) as $s
    | ($s | map(select(.display | test("^\\s*/") | not)) | first // $s[0]) as $f
    | {
        id: $s[0].sessionId,
        cwd: $s[0].project,
        title: ($f.display | gsub("\\s+"; " ") | ltrimstr(" ") | .[0:120]),
        mtime: ($s[-1].timestamp / 1000)
      })
  | sort_by(-.mtime)
`;

const DESKTOP_TITLES = String.raw`
  map(select(.cliSessionId and (.title | type) == "string" and .title != ""))
  | sort_by(.lastActivityAt // 0)
  | map({key: .cliSessionId, value: .title})
  | from_entries
`;

const cache = new Map();

const list = (dir) => fs.readdir(dir).catch(() => []);

async function desktopTitles() {
  const root = `${home()}/Library/Application Support/Claude/claude-code-sessions`;
  const orgs = (await Promise.all((await list(root)).map(async (a) => (await list(`${root}/${a}`)).map((o) => `${root}/${a}/${o}`)))).flat();
  const files = (await Promise.all(orgs.map(async (d) => (await list(d)).filter((n) => n.startsWith("local_") && n.endsWith(".json")).map((n) => `${d}/${n}`)))).flat();
  if (files.length === 0) return {};
  const r = await exec("jq", ["-s", "-c", DESKTOP_TITLES, ...files]);
  return r.code === 0 ? JSON.parse(r.stdout) : {};
}

async function entrypoints(paths) {
  const found = new Map();
  if (paths.length === 0) return found;
  const r = await exec("grep", ["-a", "-m1", "-o", "-H", '"entrypoint":"[^"]*"', ...paths]);
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^(.*\.jsonl):"entrypoint":"([^"]*)"$/);
    if (m) found.set(m[1], m[2]);
  }
  return found;
}

async function customTitles(paths) {
  const found = new Map();
  if (paths.length === 0) return found;
  const r = await exec("grep", ["-a", "-o", "-H", "-E", '"customTitle":"([^"\\\\]|\\\\.)*"', ...paths]);
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^(.*\.jsonl):"customTitle":(".*")$/);
    if (!m) continue;
    try { found.set(m[1], JSON.parse(m[2]).replace(/\s+/g, " ").trim()); } catch { /* a cut line */ }
  }
  return found;
}

const originOf = (entrypoint, hasDesktopRecord) =>
  entrypoint === "cli" ? "CLI" : entrypoint === "claude-desktop" ? "Desktop" : hasDesktopRecord ? "Desktop" : "CLI";

async function claudeSessions(folders) {
  const historyPath = `${home()}/.claude/history.jsonl`;
  const root = `${home()}/.claude/projects`;
  if (!(await fs.exists(historyPath))) return [];
  const args = ["-n", "-c", "--argjson", "folders", JSON.stringify(folders), "--arg", "home", home(), BY_SESSION, historyPath];
  const [r, dirs, titles] = await Promise.all([exec("jq", args), list(root), desktopTitles()]);
  if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop());
  const files = await Promise.all(dirs.map((d) => list(`${root}/${d}`)));
  const paths = new Map();
  dirs.forEach((d, i) => files[i].filter((n) => n.endsWith(".jsonl")).forEach((n) => paths.set(n.slice(0, -6), `${root}/${d}/${n}`)));
  const rows = JSON.parse(r.stdout).filter((s) => paths.has(s.id)).slice(0, LIMIT);
  const transcripts = rows.map((s) => paths.get(s.id));
  const [entry, named] = await Promise.all([entrypoints(transcripts), customTitles(transcripts)]);
  return rows.map((s) => ({
    ...s,
    agent: "claude",
    title: named.get(paths.get(s.id)) || titles[s.id] || s.title,
    origin: originOf(entry.get(paths.get(s.id)), s.id in titles),
  }));
}

function parseWorkspaces(raw) {
  try {
    const items = JSON.parse(raw || "[]");
    return (Array.isArray(items) ? items : [])
      .filter((u) => typeof u === "string" && u.startsWith("file://"))
      .map((u) => {
        const p = u.slice(7);
        try { return decodeURIComponent(p).replace(/\/+$/, ""); } catch { return p.replace(/\/+$/, ""); }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function insideFolders(path, folders, homeDir) {
  if (!path) return false;
  if (folders.length === 0) return true;
  return folders.some((f) => path === f || (f !== homeDir && path.startsWith(`${f}/`)));
}

const GEMINI_SQL = `
  SELECT conversation_id AS id, title, preview, workspace_uris, unixepoch(last_modified_time) AS mtime
  FROM conversation_summaries
  WHERE parent_conversation_id = ''
  ORDER BY last_modified_time DESC
  LIMIT 500;
`;

async function geminiSessions(folders) {
  const dbPath = `${home()}/.gemini/antigravity-cli/conversation_summaries.db`;
  if (!(await fs.exists(dbPath))) return [];
  const r = await exec("sqlite3", ["-json", dbPath, GEMINI_SQL]);
  if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "sqlite3 failed");
  const raw = JSON.parse(r.stdout || "[]");
  const homeDir = home();
  const out = [];
  for (const row of raw) {
    const workspaces = parseWorkspaces(row.workspace_uris);
    const match = workspaces.find((w) => insideFolders(w, folders, homeDir));
    if (folders.length > 0 && !match) continue;
    const label = String(row.title || row.preview || row.id).replace(/\s+/g, " ").trim().slice(0, 120);
    out.push({
      id: row.id,
      cwd: match || workspaces[0] || folders[0] || homeDir,
      title: label || row.id,
      mtime: Number(row.mtime) || 0,
      origin: "Gemini",
      agent: "antigravity",
    });
    if (out.length >= LIMIT) break;
  }
  return out;
}

async function sessions(folders) {
  const [claudeRes, geminiRes] = await Promise.allSettled([claudeSessions(folders), geminiSessions(folders)]);
  const rows = [
    ...(claudeRes.status === "fulfilled" ? claudeRes.value : []),
    ...(geminiRes.status === "fulfilled" ? geminiRes.value : []),
  ];
  if (rows.length === 0) {
    const failed = [claudeRes, geminiRes].find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  return rows.sort((a, b) => b.mtime - a.mtime).slice(0, LIMIT);
}

const ago = (seconds) => {
  const m = Math.floor((Date.now() / 1000 - seconds) / 60);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
};

const folderName = (path) => path.split("/").filter(Boolean).pop() ?? path;

export default class ClaudeHistory extends View {
  init(_props, cx) {
    this.name = props()?.name ?? "";
    this.folders = (props()?.folders ?? []).map((f) => f.replace(/\/+$/, "")).filter(Boolean);
    this.key = this.folders.join("\n");
    this.rows = cache.get(this.key) ?? [];
    this.loading = !cache.has(this.key);
    this.filter = "";
    this.error = null;
    this.input = InputState.new({ placeholder: "Search conversations…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value().toLowerCase();
      cx.notify();
    });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.load(cx);
  }

  close() {
    closeOverlay(props()?.overlay);
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        this.rows = await sessions(this.folders);
        cache.set(this.key, this.rows);
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  resume(row, cx) {
    cx.spawn(async () => {
      const agents = await knownAgents();
      const key = row.agent === "antigravity" ? "antigravity" : "claude";
      const found = agents.find((a) => a.key === key);
      const fallback = key === "antigravity" ? ["agy"] : ["claude"];
      run("tab.new", {
        name: row.title.slice(0, 24),
        folder: row.cwd,
        argv: [...(found?.run ?? fallback), "--resume", row.id],
      });
      this.close();
    });
  }

  render(cx) {
    const t = theme();
    const q = this.filter;
    const rows = this.rows.filter((r) => !q || r.title.toLowerCase().includes(q) || r.cwd.toLowerCase().includes(q) || r.id.includes(q));
    const note = this.error ?? (this.loading ? "Loading…" : rows.length ? null : "No conversations");

    return v_flex().id("claude-history").size_full().bg(t.popover).gap(8).p(12).text_size(12)
      .child(
        h_flex().items_center().gap(8)
          .child(div().flex_1().truncate().text_size(15).font_semibold().text_color(t.foreground).child(this.name ? `Conversations in ${this.name}` : "Conversations"))
          .child(div().id("ch-close").size(26).flex().items_center().justify_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Close").on_click(() => this.close()).child(svg("mods/workspace-chrome/x.svg").size(14).text_color(t.muted))))
      .child(
        h_flex().h(30).px(8).items_center().rounded(6).bg(t.surface).border(1).border_color(t.border)
          .child(Input.new(this.input).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .child(
        v_flex().id("claude-history-list").flex_1().pr(12).gap(2).overflow_y_scrollbar()
          .when(note !== null, (el) => el.child(div().px(8).py(6).text_color(t.dim).child(note)))
          .children(rows.map((r) =>
            v_flex().id(`ch-${r.agent}-${r.id}`).px(8).py(6).gap(2).rounded(6).cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.resume(r, cx))
              .child(div().truncate().text_color(t.foreground).child(r.title))
              .child(
                h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
                  .child(div().px(5).rounded(4).flex_none().bg(t.raised).text_size(10).text_color(r.origin === "CLI" ? t.ansi2 : r.origin === "Gemini" ? t.ansi3 : t.ansi4).child(r.origin))
                  .child(div().flex_1().truncate().child(`${this.name || folderName(r.cwd)} | ${r.id}`))
                  .child(div().child(ago(r.mtime)))))));
  }
}
