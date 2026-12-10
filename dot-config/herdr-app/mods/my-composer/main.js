import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Button, TextareaState, Textarea } from "gpui-base";
import { settings, theme, spaces, panes, knownAgents, run, exec, hc, home, checking, shared, setShared, nextCommand, readTextFile, layout } from "herdr";

const TARGET_KEY = "my-composer.target";
const PREFS_KEY = "my-composer.preferences";
const LAST_KEY = "my-composer.last";
const KNOWN_KEY = "new-menu.agents";
const AGY_CACHE_KEY = "my-composer.agyModels";

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_MODELS = ["haiku", "sonnet", "opus", "fable"];

const HEADER_H = 30;
const GAP = 14;
const TEXTAREA_H = 116;
const BOTTOM_H = 50;
// Fixed card height keeps popovers anchored below the bottom bar without overlap.
const CARD_H = TEXTAREA_H + BOTTOM_H + 2;
const POPOVER_TOP = HEADER_H + GAP + CARD_H + 6;

const SKILL_TRIGGER = { claude: "/", antigravity: "/", codex: "$" };
const SKILL_DIRS = {
  claude: { user: [".claude/skills"], project: [".claude/skills"] },
  codex: { user: [".codex/skills"], project: [".codex/skills"] },
  antigravity: { user: [".gemini/config/skills"], project: [".agents/skills"] },
};
const SKILL_TTL = 10 * 60 * 1000;
const SKILL_RETRY = 30 * 1000;
const PASTE_KEEP_DAYS = 7;
const SKILL_ROWS = 6;
const SKILL_CONTEXTS = ["Input", "TextArea", "Textarea", "Editor", "MultiLineInput"];
const SKILL_KEYS = [
  ["tab", "composer_skill_accept"],
  ["enter", "composer_skill_accept"],
  ["down", "composer_skill_next"],
  ["up", "composer_skill_prev"],
  ["escape", "composer_skill_close"],
];
const SKILL_QUERY = /(?:^|\s)([/$])([\w.-]*)$/;

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "Default");

function expandTokens(content) {
  const spans = [...content.tokens].sort((a, b) => a.range.start - b.range.start);
  let out = "";
  let pos = 0;
  for (const { range, token } of spans) {
    out += content.text.slice(pos, range.start);
    if (out && !/\s$/.test(out)) out += " ";
    out += token.text;
    pos = range.end;
    if (content.text[pos] && !/\s/.test(content.text[pos])) out += " ";
  }
  return out + content.text.slice(pos);
}

async function listSkills(kind, folder, machine) {
  const spec = SKILL_DIRS[kind];
  if (!spec) return [];
  const base = machine ? "" : `${home()}/`;
  const root = (folder ?? "").replace(/\/+$/, "");
  const dirs = [
    ...spec.user.map((d) => `${base}${d}`),
    ...(root ? spec.project.map((d) => `${root}/${d}`) : []),
  ];
  const find = ["-L", ...dirs, "-maxdepth", "2", "-name", "SKILL.md"];
  const opts = { on: machine, timeout: 10000 };
  const [names, descriptions] = await Promise.all([
    exec("find", find, opts),
    exec("find", [...find, "-exec", "grep", "-H", "-m1", "-E", "^description:", "{}", "+"], opts),
  ]);
  const described = new Map();
  for (const line of descriptions.stdout.split("\n")) {
    const at = line.indexOf("/SKILL.md:");
    if (at < 0) continue;
    const value = line.slice(at + "/SKILL.md:".length).replace(/^description:\s*/, "").replace(/^["']|["']$/g, "");
    if (value && !/^[>|][+-]?$/.test(value)) described.set(line.slice(0, at + "/SKILL.md".length), value);
  }
  const found = new Map();
  for (const raw of names.stdout.split("\n")) {
    const path = raw.trim();
    if (!path.endsWith("/SKILL.md")) continue;
    const name = path.split("/").slice(-2)[0];
    if (!found.has(name)) found.set(name, { name, description: described.get(path) ?? "" });
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
const short = (text, max = 28) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function family(agent) {
  const key = (agent?.key ?? "").toLowerCase();
  if (key.includes("claude")) return "claude";
  if (key.includes("codex")) return "codex";
  if (key.includes("antigravity") || agent?.run?.[0] === "agy") return "antigravity";
  return "other";
}

function parseAgyModels(stdout) {
  if (!stdout) return [];
  const grouped = new Map();
  const order = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = line.match(/^([a-z0-9][a-z0-9._-]*)(?:\t|\s{2,})(.+)$/i);
    if (!match) continue;
    const id = match[1];
    const label = match[2].trim();
    const efMatch = label.match(/\s+\((low|medium|high|xhigh|max)\)$/i);
    if (efMatch) {
      const effort = efMatch[1].toLowerCase();
      const baseName = label.slice(0, efMatch.index).trim();
      const suffix = new RegExp(`-${effort}$`, "i");
      const baseId = suffix.test(id) ? id.replace(suffix, "") : baseName.toLowerCase().replace(/\s+/g, "-");
      let entry = grouped.get(baseId);
      if (!entry) {
        entry = { id: baseId, name: baseName, efforts: [], byEffort: {}, defaultId: id };
        grouped.set(baseId, entry);
        order.push(entry);
      }
      if (!entry.efforts.includes(effort)) entry.efforts.push(effort);
      entry.byEffort[effort] = id;
    } else if (!grouped.has(id)) {
      const entry = { id, name: label, efforts: [...EFFORT_ORDER], byEffort: null, defaultId: id };
      grouped.set(id, entry);
      order.push(entry);
    }
  }
  for (const entry of order) {
    if (entry.byEffort) {
      entry.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    }
  }
  return order;
}

function modelCatalog(agent, { codexCache, agyModels } = {}) {
  const kind = family(agent);
  if (kind === "claude") {
    return CLAUDE_MODELS.map((id) => ({
      id,
      name: id[0].toUpperCase() + id.slice(1),
      efforts: [...EFFORT_ORDER],
    }));
  }
  if (kind === "codex") {
    return (codexCache?.models ?? [])
      .filter((m) => m.visibility === "list")
      .map((m) => ({
        id: m.slug,
        name: m.display_name || m.slug,
        efforts: (m.supported_reasoning_levels ?? []).map((x) => x.effort),
      }));
  }
  if (kind === "antigravity") return agyModels ?? [];
  return [];
}

function effortOptions(agent, model, models) {
  const selected = models.find((m) => m.id === model);
  if (selected?.efforts?.length) return selected.efforts;
  const kind = family(agent);
  if (kind === "claude" || kind === "antigravity") return [...EFFORT_ORDER];
  if (kind === "codex" && !model) return models[0]?.efforts ?? [];
  return [];
}

function withoutOption(argv, flags, prefix) {
  const result = [];
  for (let i = 0; i < argv.length; i++) {
    if (flags.includes(argv[i])) { i++; continue; }
    if (flags.some((f) => argv[i].startsWith(`${f}=`))) continue;
    if (prefix && ["-c", "--config"].includes(argv[i]) && argv[i + 1]?.startsWith(prefix)) { i++; continue; }
    result.push(argv[i]);
  }
  return result;
}

function configuredArgv(agent, model, effort, models = []) {
  const kind = family(agent);
  let argv = [...agent.run];
  if (kind === "codex") {
    if (!argv.includes("--no-daemon")) argv.push("--no-daemon");
    if (model) argv = [...withoutOption(argv, ["--model", "-m"]), "--model", model];
    if (effort) argv = [...withoutOption(argv, [], "model_reasoning_effort="), "-c", `model_reasoning_effort=${JSON.stringify(effort)}`];
    return argv;
  }
  if (kind === "claude") {
    if (model) argv = [...withoutOption(argv, ["--model", "-m"]), "--model", model];
    if (effort) argv = [...withoutOption(argv, ["--effort"]), "--effort", effort];
    return argv;
  }
  if (kind === "antigravity") {
    if (model) {
      const entry = models.find((m) => m.id === model);
      const resolved = (effort && entry?.byEffort?.[effort]) || entry?.defaultId || model;
      argv = [...withoutOption(argv, ["--model", "-m"]), "--model", resolved];
      if (effort && !entry?.byEffort?.[effort]) argv = [...withoutOption(argv, ["--effort"]), "--effort", effort];
    } else if (effort) {
      argv = [...withoutOption(argv, ["--effort"]), "--effort", effort];
    }
  }
  return argv;
}

function folderLabel(folder) {
  if (!folder) return "";
  return folder.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || folder;
}

function resolveSpace(target, spaceList) {
  if (target?.space) return spaceList.find((s) => s.id === target.space) ?? null;
  if (!target?.folder) return null;
  const machine = target.machine ?? null;
  return spaceList.find((s) => (s.machine ?? null) === machine && s.folder === target.folder) ?? null;
}

function buildLaunchRequest({ target, task, agent, model, effort, models, spaceList }) {
  const text = task.trim();
  if (!text) throw new Error("Describe a task first.");
  if (!agent?.installed || !agent.run?.length) throw new Error("Choose an installed agent.");
  const space = resolveSpace(target, spaceList);
  const folder = target?.folder ?? space?.folder;
  if (!space && !folder) throw new Error("No project selected.");
  const kind = family(agent);
  const argv = configuredArgv(agent, model, effort, models);
  // agy rejects positional prompts and requires -i for an interactive initial prompt.
  const payload = kind === "antigravity"
    ? { argv: [...argv, "-i", text] }
    : { argv, task: text };
  if (space) {
    return {
      name: "tab.new",
      args: { space: space.id, ...(folder ? { folder } : {}), ...payload },
    };
  }
  return {
    name: "space.new",
    args: {
      folder,
      machine: target.machine ?? "",
      name: target.name || folderLabel(folder),
      ...payload,
    },
  };
}

function buildQuickLaunch({ target, agent, spaceList }) {
  const space = resolveSpace(target, spaceList);
  const folder = target?.folder ?? space?.folder;
  if (!space && !folder) throw new Error("No project selected.");
  const runArgs = agent ? { argv: [...agent.run] } : {};
  if (space) {
    return {
      name: "tab.new",
      args: { space: space.id, ...(folder ? { folder } : {}), ...(agent ? { name: agent.name } : {}), ...runArgs },
    };
  }
  return {
    name: "space.new",
    args: {
      folder,
      machine: target.machine ?? "",
      name: target.name || folderLabel(folder),
      ...(agent ? { tab: agent.name } : {}),
      ...runArgs,
    },
  };
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function activeTabKey() {
  const s = spaces().find((x) => x.active);
  const tab = (s?.tabs ?? []).find((x) => x.active);
  return `${s?.id ?? ""}:${tab?.id ?? ""}`;
}

function agentIcon(a, size, color) {
  if (!a?.icon) return svg("mods/workspace-chrome/terminal.svg").size(size).flex_none().text_color(color);
  return a.tint
    ? svg(a.icon).size(size).flex_none().text_color(color)
    : image(a.icon).w(size).h(size).flex_none();
}

export default class Composer extends View {
  get h() { return this.height / (Number(settings().zoom) || 1); }

  init(_props, cx) {
    this.target = null;
    this.lastOpenId = null;
    this.openedTabKey = activeTabKey();
    this.agents = [];
    this.agentKey = null;
    this.model = "";
    this.effort = "";
    this.models = [];
    this.codexCache = null;
    this.agyModels = [];
    this.fetchedAgy = new Set();
    this.menu = null;
    this.closed = null;
    this.loading = false;
    this.pending = false;
    this.error = "";
    this.inputFocused = false;
    this.height = 760;
    this.revision = 0;
    this.handle = cx.focus_handle();
    this.input = TextareaState.new({ value: "", placeholder: "What would you like to work on?", rows: 4 });
    this.skills = new Map();
    this.skillQuery = null;
    this.skillIndex = 0;
    this.input.on("change", (_e, cx) => { this.error = ""; this.updateSkillQuery(cx); cx.notify(); });
    this.input.on("paste_other", (_e, cx) => this.pasteImage(cx));
    this.input.on("submit", (e, cx) => { if (e.secondary || !e.shift) this.submit(cx); });
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    if (checking()) return;
    cx.bind_keys(SKILL_CONTEXTS.flatMap((name) => SKILL_KEYS.map(([keystroke, action]) => (
      { keystroke, action, context: `SkillList > ${name}` }
    ))));
    this.syncTarget(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "open" || command === "focus") {
          this.syncTarget(cx);
          this.menu = null;
          this.error = "";
          this.pending = false;
          this.input.focus();
          cx.notify();
        }
      }
    });
  }

  prefKey(target) {
    if (!target) return null;
    return `${target.machine ?? "local"}:${target.folder ?? target.space ?? ""}`;
  }

  savePrefs() {
    const entry = { agentKey: this.agentKey, model: this.model, effort: this.effort };
    setShared(LAST_KEY, entry);
    const key = this.prefKey(this.target);
    if (key) setShared(PREFS_KEY, { ...(shared(PREFS_KEY) ?? {}), [key]: entry });
  }

  applyPrefs(target) {
    const key = this.prefKey(target);
    const saved = (key && shared(PREFS_KEY)?.[key]) || shared(LAST_KEY) || {};
    this.agentKey = saved.agentKey ?? this.agentKey;
    this.model = saved.model ?? "";
    this.effort = saved.effort ?? "";
  }

  syncTarget(cx) {
    const incoming = shared(TARGET_KEY);
    if (incoming && incoming.openId !== this.lastOpenId) {
      this.lastOpenId = incoming.openId;
      this.openedTabKey = activeTabKey();
      this.target = incoming;
      this.applyPrefs(incoming);
      this.menu = null;
      this.error = "";
      this.pending = false;
      this.refresh(cx);
      this.input.focus();
      return;
    }
    if (!this.target) {
      const current = spaces().find((s) => s.active);
      this.openedTabKey = activeTabKey();
      this.target = current
        ? { space: current.id, folder: current.folder, name: current.name, machine: current.machine ?? null }
        : { folder: home(), name: "~", machine: null };
      this.applyPrefs(this.target);
      this.refresh(cx);
    }
  }

  reconcileSelection() {
    if (!this.agents.some((a) => a.key === this.agentKey)) {
      this.agentKey = this.agents[0]?.key ?? null;
    }
    const agent = this.agents.find((a) => a.key === this.agentKey);
    this.models = modelCatalog(agent, { codexCache: this.codexCache, agyModels: this.agyModels });
    if (this.model && !this.models.some((m) => m.id === this.model)) this.model = "";
    const levels = effortOptions(agent, this.model, this.models);
    if (this.effort && !levels.includes(this.effort)) this.effort = "";
  }

  applyKnown(list) {
    const installed = (list ?? []).filter((a) => a.installed);
    this.agents = installed;
    this.reconcileSelection();
  }

  refresh(cx) {
    const revision = ++this.revision;
    const machine = this.target?.machine ?? null;
    const cacheKey = machine ?? "";
    this.agyModels = shared(AGY_CACHE_KEY)?.[cacheKey] ?? [];
    const cachedAgents = shared(KNOWN_KEY)?.[cacheKey];
    if (cachedAgents?.length) this.applyKnown(cachedAgents);
    this.loading = !this.agents.length;
    cx.spawn(async (cx) => {
      try {
        const list = await knownAgents({ on: machine });
        if (revision !== this.revision) return;
        setShared(KNOWN_KEY, { ...(shared(KNOWN_KEY) ?? {}), [cacheKey]: list });
        this.applyKnown(list);
      } catch (e) {
        if (revision !== this.revision) return;
        if (!this.agents.length) this.error = `Could not check agents: ${e?.message ?? e}`;
      }
      this.loading = false;
      cx.notify();

      const hasCodex = this.agents.some((a) => family(a) === "codex");
      const hasAgy = this.agents.some((a) => family(a) === "antigravity");
      await Promise.all([
        hasCodex ? this.loadCodexModels(machine, revision) : Promise.resolve(),
        hasAgy && !this.fetchedAgy.has(cacheKey) ? this.loadAgyModels(machine, cacheKey, revision) : Promise.resolve(),
      ]);
      if (revision !== this.revision) return;
      this.reconcileSelection();
      cx.notify();
    });
  }

  async loadCodexModels(machine, revision) {
    try {
      const raw = machine
        ? (await exec("cat", [".codex/models_cache.json"], { on: machine })).stdout
        : await readTextFile(`${home()}/.codex/models_cache.json`);
      if (revision !== this.revision) return;
      this.codexCache = JSON.parse(raw ?? "null");
    } catch {}
  }

  async loadAgyModels(machine, cacheKey, revision) {
    try {
      const r = await exec("agy", ["models"], { on: machine, timeout: 10000 });
      if (revision !== this.revision || r.code !== 0) return;
      const parsed = parseAgyModels(r.stdout);
      if (!parsed.length) return;
      this.fetchedAgy.add(cacheKey);
      this.agyModels = parsed;
      setShared(AGY_CACHE_KEY, { ...(shared(AGY_CACHE_KEY) ?? {}), [cacheKey]: parsed });
    } catch {}
  }

  currentKind() {
    return family(this.agents.find((a) => a.key === this.agentKey));
  }

  skillKey(kind) {
    return `${this.target?.machine ?? ""}|${this.target?.folder ?? ""}|${kind}`;
  }

  ensureSkills(kind, cx) {
    const key = this.skillKey(kind);
    const entry = this.skills.get(key);
    if (entry && (entry.loading || Date.now() - entry.at < SKILL_TTL)) return;
    const machine = this.target?.machine ?? null;
    const folder = this.target?.folder ?? null;
    this.skills.set(key, { at: entry?.at ?? 0, list: entry?.list ?? [], loading: true });
    cx.spawn(async (cx) => {
      let list = entry?.list ?? [], at = Date.now();
      try { list = await listSkills(kind, folder, machine); } catch { at -= SKILL_TTL - SKILL_RETRY; }
      this.skills.set(key, { at, list, loading: false });
      cx.notify();
    });
  }

  updateSkillQuery(cx) {
    const kind = this.currentKind();
    const trigger = SKILL_TRIGGER[kind];
    const range = this.input.selected_range();
    const found = trigger && range.start === range.end
      ? this.input.value().slice(0, range.end).match(SKILL_QUERY)
      : null;
    if (!found || found[1] !== trigger) {
      this.skillQuery = null;
      return;
    }
    this.skillQuery = { start: range.end - found[2].length - 1, end: range.end, text: found[2].toLowerCase() };
    this.skillIndex = 0;
    this.ensureSkills(kind, cx);
  }

  skillState() {
    if (!this.skillQuery) return { rows: [], loading: false };
    const entry = this.skills.get(this.skillKey(this.currentKind()));
    const q = this.skillQuery.text;
    const list = entry?.list ?? [];
    const lower = (s) => s.name.toLowerCase();
    const rows = [
      ...list.filter((s) => lower(s).startsWith(q)),
      ...list.filter((s) => !lower(s).startsWith(q) && lower(s).includes(q)),
    ].slice(0, SKILL_ROWS);
    return { rows, loading: Boolean(entry?.loading) && !list.length };
  }

  skillMove(step, cx) {
    const rows = this.skillState().rows;
    if (!rows.length) return;
    const at = Math.min(this.skillIndex, rows.length - 1);
    this.skillIndex = (at + step + rows.length) % rows.length;
    cx.notify();
  }

  skillPick(cx) {
    const rows = this.skillState().rows;
    if (rows.length) this.acceptSkill(rows[Math.min(this.skillIndex, rows.length - 1)], cx);
  }

  acceptSkill(skill, cx) {
    const q = this.skillQuery;
    if (!q) return;
    this.skillQuery = null;
    this.input.set_selected_range({ start: q.start, end: q.end });
    this.input.replace(`${SKILL_TRIGGER[this.currentKind()]}${skill.name} `);
    this.input.focus();
    cx.notify();
  }

  taskText() {
    return expandTokens(this.input.content()).trim();
  }

  pasteImage(cx) {
    if (this.target?.machine) {
      this.error = "Image paste works for local projects only.";
      cx.notify();
      return;
    }
    const stamp = Date.now();
    const dir = `${home()}/.cache/my-composer`;
    const file = `${dir}/paste-${stamp}.png`;
    cx.spawn(async (cx) => {
      try {
        await exec("mkdir", ["-p", dir]);
        await exec("find", [dir, "-name", "paste-*.png", "-mtime", `+${PASTE_KEEP_DAYS}`, "-delete"]);
        const r = await exec("osascript", [
          "-e", `set f to open for access POSIX file "${file}" with write permission`,
          "-e", "try",
          "-e", "write (the clipboard as «class PNGf») to f",
          "-e", "close access f",
          "-e", "on error",
          "-e", "close access f",
          "-e", "error number -128",
          "-e", "end try",
        ]);
        if (r.code !== 0) {
          await exec("rm", ["-f", file]);
          this.error = "The clipboard has no image.";
        } else {
          const n = this.input.tokens().filter((s) => s.token.id.startsWith("img-")).length + 1;
          this.input.replace_with_token({ id: `img-${stamp}`, text: `@${file}`, label: `Image #${n}` });
          this.input.focus();
        }
      } catch (e) {
        this.error = `Could not paste the image: ${e?.message ?? e}`;
      }
      cx.notify();
    });
  }

  close(cx) {
    this.menu = null;
    this.skillQuery = null;
    this.error = "";
    this.input.blur();
    run("layout.select", { stack: "work-stack", child: "main" });
    cx.notify();
  }

  focusNewTab(before, cx, name = "", tries = 0) {
    cx.timer.after(150, (cx) => {
      const created = spaces().flatMap((s) => s.tabs ?? []).find((t) => !before.has(t.id));
      if (!created && name && tries < 20) return this.focusNewTab(before, cx, name, tries + 1);
      if (created) {
        if (name) run("tab.rename", { id: created.id, name });
        const pane = panes().find((p) => p.tab === created.id && p.terminal);
        if (pane) run("pane.focus", { terminal: pane.terminal });
      }
      this.pending = false;
      cx.notify();
    });
  }

  submit(cx) {
    if (this.pending || this.loading) return;
    const task = this.taskText();
    if (!task) return;
    try {
      const agent = this.agents.find((a) => a.key === this.agentKey);
      const req = buildLaunchRequest({
        target: this.target,
        task,
        agent,
        model: this.model,
        effort: this.effort,
        models: this.models,
        spaceList: spaces(),
      });
      const before = new Set(spaces().flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
      this.pending = true;
      this.menu = null;
      this.skillQuery = null;
      this.error = "";
      this.savePrefs();
      this.input.set_value("");
      cx.timer.after(0, () => this.input.set_value(""));
      this.input.blur();
      run(req.name, req.args);
      run("layout.select", { stack: "work-stack", child: "main" });
      this.focusNewTab(before, cx);
    } catch (e) {
      this.pending = false;
      this.error = String(e?.message ?? e);
    }
    cx.notify();
  }

  quickLaunch(agent, cx) {
    if (this.pending) return;
    try {
      const req = buildQuickLaunch({ target: this.target, agent, spaceList: spaces() });
      const before = new Set(spaces().flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
      this.pending = true;
      this.menu = null;
      this.error = "";
      this.input.blur();
      run(req.name, req.args);
      run("layout.select", { stack: "work-stack", child: "main" });
      this.focusNewTab(before, cx);
    } catch (e) {
      this.pending = false;
      this.error = String(e?.message ?? e);
    }
    cx.notify();
  }

  launchOrchestrator(cx) {
    if (this.pending) return;
    const space = resolveSpace(this.target, spaces());
    const folder = this.target?.folder ?? space?.folder;
    if (!space || !folder) {
      this.error = "Open the project first.";
      cx.notify();
      return;
    }
    const machine = this.target?.machine ?? space.machine ?? null;
    const before = new Set(spaces().flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
    this.pending = true;
    this.menu = null;
    this.error = "";
    this.input.blur();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await hc([
          "run", "--bg", "--no-parent", "--label", "icon=workflow", "--json",
          "--cwd", folder, ...(machine ? ["--on", machine] : []), "orchestrator",
        ]);
        if (r.code !== 0) {
          let message;
          try { message = JSON.parse(r.stderr || r.stdout).error?.message; } catch {}
          throw new Error(message || r.stderr || r.stdout || "Couldn't start the orchestrator.");
        }
        run("space.select", { id: space.id });
        run("terminal.keep", { terminal: JSON.parse(r.stdout).address, place: "tab" });
        run("layout.select", { stack: "work-stack", child: "main" });
        this.focusNewTab(before, cx, "Orchestrator");
      } catch (e) {
        this.pending = false;
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  toggleMenu(name, cx) {
    if (this.closed?.menu === name && Date.now() - this.closed.at < 350) {
      this.closed = null;
      return;
    }
    this.menu = this.menu === name ? null : name;
    if (!this.menu) this.input.focus();
    cx.notify();
  }

  pill(id, t, children, open, action) {
    return Button.new(id).h(30).px(9).rounded(8).flex_none().flex().items_center().gap(6)
      .border_1().border_color(open ? t.input : t.border).bg(open ? t.hover : t.surface)
      .text_size(12).text_color(open ? t.foreground : t.muted).cursor_pointer()
      .hover((s) => s.border_color(t.input).bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => action(cx))
      .children(children);
  }

  popRow(id, t, label, selected, action, iconEl = null) {
    return Button.new(id).w_full().h(31).px(8).rounded(7).flex().items_center().gap(8)
      .text_size(12).text_color(t.foreground).cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => action(cx))
      .when(Boolean(iconEl), (el) => el.child(iconEl))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(13).flex_none().text_color(t.accent)));
  }

  renderPopover(t, agent, levels) {
    const box = (left, width, title, rows) => v_flex()
      .absolute().top(POPOVER_TOP).left(left).w(width).p(5).gap(2)
      .rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_xl()
      // Stop press propagation because gpui-kit lets clicks pass through overlays to siblings below.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => {
        this.closed = { menu: this.menu, at: Date.now() };
        this.menu = null;
        cx.notify();
      })
      .child(div().px(8).pt(4).pb(5).text_size(10.5).font_semibold().text_color(t.dim).child(title.toUpperCase()))
      .child(v_flex().max_h(240).gap(2).overflow_y_scrollbar().children(rows));

    if (this.menu === "agent") {
      const rows = this.agents.length
        ? this.agents.map((a) => this.popRow(`ag-${a.key}`, t, a.name, a.key === this.agentKey, (cx) => {
          this.agentKey = a.key;
          this.model = "";
          this.effort = "";
          this.reconcileSelection();
          this.savePrefs();
          this.menu = null;
          this.skillQuery = null;
          this.input.focus();
          cx.notify();
        }, agentIcon(a, 14, t.muted)))
        : [div().px(8).py(6).text_size(12).text_color(t.dim).child(this.loading ? "Checking agents…" : "No agents installed.")];
      return box(12, 210, "Agent", rows);
    }

    if (this.menu === "model") {
      const pick = (id, cx) => {
        this.model = id;
        const nextLevels = effortOptions(agent, this.model, this.models);
        if (this.effort && !nextLevels.includes(this.effort)) this.effort = "";
        this.savePrefs();
        this.menu = null;
        this.input.focus();
        cx.notify();
      };
      const rows = [
        this.popRow("mod-default", t, "Default", !this.model, (cx) => pick("", cx)),
        ...this.models.map((m) => this.popRow(`mod-${m.id}`, t, m.name, m.id === this.model, (cx) => pick(m.id, cx))),
      ];
      return box(128, 224, "Model", rows);
    }

    if (this.menu === "effort") {
      const pick = (level, cx) => {
        this.effort = level;
        this.savePrefs();
        this.menu = null;
        this.input.focus();
        cx.notify();
      };
      const rows = [
        this.popRow("ef-default", t, "Default", !this.effort, (cx) => pick("", cx)),
        ...levels.map((l) => this.popRow(`ef-${l}`, t, cap(l), l === this.effort, (cx) => pick(l, cx))),
      ];
      return box(236, 176, "Effort", rows);
    }
    return null;
  }

  render(cx) {
    if (!checking()) {
      const incoming = shared(TARGET_KEY);
      if (incoming && incoming.openId !== this.lastOpenId) {
        cx.timer.after(0, (cx) => { this.syncTarget(cx); cx.notify(); });
      } else if (!this.pending && findNode(layout(), "work-stack")?.active === "composer") {
        const key = activeTabKey();
        if (this.openedTabKey && key !== this.openedTabKey) {
          this.openedTabKey = key;
          cx.timer.after(0, (cx) => this.close(cx));
        }
      }
    }
    const t = theme();
    const agent = this.agents.find((a) => a.key === this.agentKey);
    const levels = effortOptions(agent, this.model, this.models);
    const hasModels = this.models.length > 0;
    const hasEfforts = levels.length > 0;
    const ready = !this.pending && !this.loading && Boolean(agent) && Boolean(this.taskText());
    const modelName = this.models.find((m) => m.id === this.model)?.name || "Default";
    const effortName = this.effort ? cap(this.effort) : "Default";
    const projectName = this.target?.name || this.target?.folder?.split("/").filter(Boolean).pop() || "~";
    const projectLabel = this.target?.machine ? `${projectName} · ${this.target.machine}` : projectName;
    const projectColor = this.target?.color || t.dim;

    const kbd = (label) => div().px(5).py(2).rounded(5).border_1().border_color(t.border).bg(t.surface)
      .text_size(10).text_color(t.dim).child(label);

    const chevron = () => svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(t.dim);

    const header = h_flex().h(HEADER_H).px(2).items_center().justify_between()
      .child(h_flex().gap(10).items_center().min_w(0)
        .child(div().flex_none().text_size(17).font_semibold().text_color(t.foreground).child("New session"))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(svg("assets/folder.svg").size(15).flex_none().text_color(projectColor))
          .child(div().min_w(0).truncate().text_size(13).text_color(t.muted).child(projectLabel))))
      .child(Button.new("composer-close").h(28).px(9).rounded(7).flex_none().flex().items_center().gap(5)
        .text_size(11.5).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.close(cx))
        .child(svg("assets/x.svg").size(13).flex_none())
        .child(div().child("Esc")));

    const sendBtn = Button.new("composer-send").size(34).rounded(10).flex_none().flex().items_center().justify_center()
      .bg(ready ? t.solid : t.raised)
      .text_color(ready ? t.solid_foreground : t.dim)
      .when(!ready, (el) => el.border_1().border_color(t.border))
      .disabled(!ready)
      .tooltip("Start session")
      .when(ready, (el) => el.hover((s) => s.opacity(0.88)).cursor_pointer())
      .on_click((_e, cx) => this.submit(cx))
      .child(svg("assets/arrow-up.svg").size(16).flex_none());

    const skills = this.menu ? { rows: [], loading: false } : this.skillState();
    const trigger = SKILL_TRIGGER[this.currentKind()];
    const skillOpen = skills.rows.length > 0 || skills.loading;

    const card = v_flex().w_full().h(CARD_H).rounded(14).border_1()
      .border_color(this.inputFocused ? t.accent : t.border).bg(t.chrome)
      .child(div().w_full().when(skillOpen, (el) => el.key_context("SkillList"))
        .child(Textarea.new(this.input).h(TEXTAREA_H).px(18).py(14).text_size(14).text_color(t.foreground)
          .token((tk) => h_flex().gap(5).px(7).items_center().rounded(6).border_1()
            .border_color(tk.selected ? t.accent : t.border).bg(t.surface)
            .text_size(12).text_color(t.muted)
            .child(svg("assets/file.svg").size(12).flex_none())
            .child(div().child(tk.token.label ?? tk.token.text)))))
      .child(h_flex().h(BOTTOM_H).px(12).items_center().gap(6).border_t(1).border_color(t.border)
        .child(this.pill("pill-agent", t, [
          agentIcon(agent, 14, t.foreground),
          div().font_medium().text_color(t.foreground).child(agent ? short(agent.name, 16) : (this.loading ? "Checking…" : "Agent")),
          chevron(),
        ], this.menu === "agent", (cx) => this.toggleMenu("agent", cx)))
        .when(hasModels, (el) => el.child(this.pill("pill-model", t, [
          div().child(short(modelName, 18)),
          chevron(),
        ], this.menu === "model", (cx) => this.toggleMenu("model", cx))))
        .when(hasEfforts, (el) => el.child(this.pill("pill-effort", t, [
          svg("assets/gauge.svg").size(13).flex_none(),
          div().child(effortName),
          chevron(),
        ], this.menu === "effort", (cx) => this.toggleMenu("effort", cx))))
        .child(div().flex_1())
        .child(h_flex().gap(4).mr(4).items_center().child(kbd("Enter")))
        .child(sendBtn));

    const quickBtn = (id, iconPath, label, action) => Button.new(id).h(31).px(12).rounded(8)
      .border_1().border_color(t.border).flex_none().flex().items_center().gap(7)
      .text_size(12).text_color(t.muted).cursor_pointer()
      .hover((s) => s.border_color(t.input).bg(t.chrome).text_color(t.foreground))
      .on_click((_e, cx) => action(cx))
      .child(svg(iconPath).size(14).flex_none())
      .child(div().child(label));

    const below = h_flex().pt(2).gap(8).justify_center().items_center()
      .child(quickBtn("quick-terminal", "mods/workspace-chrome/terminal.svg", "Terminal", (cx) => this.quickLaunch(null, cx)))
      .child(quickBtn("quick-orchestrator", "assets/orchestrator.svg", "Orchestrator", (cx) => this.launchOrchestrator(cx)));

    const skillList = skills.rows.length || skills.loading
      ? v_flex()
        .absolute().top(HEADER_H + GAP - 6 - (skills.rows.length ? 33 * skills.rows.length + 10 : 44)).left(12).w(460).p(5).gap(2)
        .rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_xl()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_down_out((_e, cx) => { this.skillQuery = null; cx.notify(); })
        .children(skills.rows.length
          ? skills.rows.map((sk, i) => Button.new(`skill-${sk.name}`).w_full().h(31).px(8).rounded(7).flex().items_center().gap(10)
            .text_size(12).text_color(t.foreground).cursor_pointer()
            .when(i === Math.min(this.skillIndex, skills.rows.length - 1), (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.acceptSkill(sk, cx))
            .child(div().flex_none().font_medium().child(`${trigger}${sk.name}`))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(sk.description)))
          : [div().px(8).py(6).text_size(12).text_color(t.dim).child("Loading skills…")])
      : null;
    const popover = this.menu ? this.renderPopover(t, agent, levels) : skillList;

    const wrap = v_flex().w_full().max_w(880).relative().gap(GAP)
      .child(header)
      .child(card)
      .when(Boolean(this.error), (el) => el.child(div().px(4).text_size(12).text_color(t.ansi1 ?? t.blocked).child(this.error)))
      .child(below)
      .when(Boolean(popover), (el) => el.child(popover));

    return v_flex()
      .id("my-composer")
      .size_full()
      .rounded(10)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .px(28)
      .justify_center()
      .items_center()
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (size.height !== this.height) {
          this.height = size.height;
          cx.notify();
        }
      })
      .on_action("composer_skill_accept", (_e, cx) => this.skillPick(cx))
      .on_action("composer_skill_next", (_e, cx) => this.skillMove(1, cx))
      .on_action("composer_skill_prev", (_e, cx) => this.skillMove(-1, cx))
      .on_action("composer_skill_close", (_e, cx) => { this.skillQuery = null; cx.notify(); })
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.menu) { this.menu = null; this.input.focus(); cx.notify(); }
          else this.close(cx);
          cx.stop_propagation();
          return;
        }
        if ((e.modifiers.control || e.modifiers.platform) && e.key === "enter") {
          this.submit(cx);
          cx.stop_propagation();
        }
      })
      .child(wrap);
  }
}
