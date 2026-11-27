// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, terminals, spaces, panes, exec, hc, notify, knownAgents, shared, setShared } from "herdr";

const KNOWN = "new-menu.agents";

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: "main" (a repo's own), "linked" (a worktree), or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

function items(p, git, agents = [], machines = []) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "add-project": {
      const list = [...machines].sort((a, b) => a.name.localeCompare(b.name));
      return [
        ["Local folder", "project.add-local", {}, "folder"],
        ...list.map((m) => [`Remote folder: ${m.name}`, "project.add-remote", { machine: m.name }, "server"]),
        ["Add SSH machine", "machine.add", {}, "plus"],
      ];
    }
    case "project": {
      const folder = tg.folder ? { folder: tg.folder } : {};
      const machine = { machine: tg.machine ?? "" };
      const start = (a) => tg.space
        ? ["tab.new", { space: tg.space, ...folder, ...(a ? { name: a.name, argv: a.run } : {}) }]
        : ["space.new", { ...folder, ...machine, name: tg.name, ...(a ? { argv: a.run } : {}) }];
      return [
        ["Terminal", ...start(null), "shell"],
        ...agents.filter((a) => a.installed).map((a) => [a.name, ...start(a), a]),
      ];
    }
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      // A terminal shown outside a tab (a layout terminal block, a window) has
      // no pane to split, zoom or close: its pane is the block's id.
      const inTab = panes().some((pane) => pane.pane === tg.pane);
      return [
        ...(inTab
          ? [
              ["Rename pane", "pane.rename", { pane: tg.pane }],
              ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
              ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
              ["Zoom", "pane.zoom", { pane: tg.pane }],
            ]
          : []),
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ...(inTab ? [["Close pane", "pane.close", { pane: tg.pane }]] : []),
      ];
    }
    case "closed-project":
      return [
        ["Rename project", "project.rename", { folder: tg.folder, machine: tg.machine ?? null, name: tg.name ?? "" }],
        ["Remove project", "project.remove", { folder: tg.folder, machine: tg.machine ?? null }],
      ];
    case "pane-close":
      return [
        ["Rename pane", "pane.rename", { pane: tg.pane }],
        ["Close pane", "pane.close", { pane: tg.pane }],
      ];
    case "sub-agent":
      return [
        ["Rename", "terminal.alias", { terminal: tg.terminal }],
        ["Close", "terminal.kill", { terminal: tg.terminal }],
      ];
    case "tab":
      return [
        ["Rename tab", "tab.rename", { id: tg.id }],
        ["Close tab", "tab.close", { id: tg.id, confirmed: true }],
      ];
    case "space": {
      const local = spaces().find((s) => s.id === tg.id)?.machine == null;
      return [
        ["Rename", "space.rename", { id: tg.id }],
        ...(git ? [["Pull changes", "pull", { id: tg.id }]] : []),
        ...(local ? [["Show history", "history", { id: tg.id }]] : []),
      ];
    }
    default:
      return [
        ["New space", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command) {
  const name = command.endsWith(".close") || command === "project.remove" || command === "terminal.kill" ? "x" : command.endsWith(".rename") || command === "terminal.alias" ? "square-pen" : command.endsWith(".new") ? "plus" : command === "pull" ? "git-branch" : command === "history" ? "clock" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? "panel-right" : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

function leadIcon(it, t) {
  const a = it[3];
  if (a?.icon) return a.tint ? svg(a.icon).size(16).flex_none().text_color(t.muted) : image(a.icon).size(16).flex_none();
  if (a === "folder") return svg("assets/folder.svg").size(16).flex_none().text_color(t.muted);
  if (a === "server") return svg("mods/workspace-chrome/server.svg").size(16).flex_none().text_color(t.muted);
  if (a === "plus") return svg("mods/workspace-chrome/plus.svg").size(16).flex_none().text_color(t.muted);
  return svg(a === "shell" ? "icons/shell.svg" : menuIcon(it[1])).size(16).flex_none().text_color(t.muted);
}

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.hovered = null;
    this.keyed = false;
    this.git = null;
    this.agents = [];
    this.machines = [];
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    if (p?.tab === "project") {
      const tg = p.target ?? {};
      const machine = tg.machine ?? (tg.space ? spaces().find((s) => s.id === tg.space)?.machine ?? null : null);
      const key = machine ?? "";
      this.agents = shared(KNOWN)?.[key] ?? [];
      cx.spawn(async (cx) => {
        try {
          this.agents = await knownAgents({ on: machine });
          setShared(KNOWN, { ...shared(KNOWN), [key]: this.agents });
        } catch {}
        cx.notify();
      });
    }
    if (p?.tab === "add-project") {
      this.machines = shared("machines.list") ?? [];
      cx.spawn(async (cx) => {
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
    const space = p?.tab === "space" && spaces().find((s) => s.id === p.target?.id);
    const folder = space && place(space);
    if (folder)
      cx.spawn(async (cx) => {
        this.git = await checkout(folder, space.machine).catch(() => null);
        cx.notify();
      });
  }

  choose(i, cx) {
    const it = items(props(), this.git, this.agents, this.machines)[i];
    if (!it) return;
    if (it[1] === "pull") return this.pull(it[2].id, cx);
    if (it[1] === "history") return this.history(it[2].id);
    if (it[1] === "project.add-local") {
      closeOverlay(props()?.overlay);
      return run("my-spaces.add");
    }
    if (it[1] === "project.add-remote") {
      closeOverlay(props()?.overlay);
      return openOverlay({
        mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 214,
        props: {
          title: `Add folder on ${it[2].machine}`,
          field: "Folder path",
          value: "~",
          hint: "Path on the remote server (for example ~/my-app or /srv/api).",
          confirm: "Add",
          shared: { key: "projects.addRemote", command: "my-spaces.add-remote", extra: { machine: it[2].machine } },
        },
      });
    }
    if (it[1] === "machine.add") {
      closeOverlay(props()?.overlay);
      return openOverlay({ mod: "machine-add", kind: "dialog", width: 560 });
    }
    if (it[1] === "project.rename") {
      closeOverlay(props()?.overlay);
      return openOverlay({
        mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192,
        props: {
          title: "Rename project",
          value: it[2].name ?? "",
          shared: { key: "projects.rename", command: "my-spaces.rename-project", extra: { folder: it[2].folder, machine: it[2].machine ?? null } },
        },
      });
    }
    if (it[1] === "project.remove") {
      closeOverlay(props()?.overlay);
      setShared("projects.remove", it[2]);
      run("my-spaces.remove");
      return;
    }
    if (it[1] === "tab.rename" || it[1] === "space.rename") return this.rename(it[1], it[2].id);
    if (it[1] === "pane.rename") return this.renamePane(it[2].pane);
    if (it[1] === "terminal.alias") return this.aliasTerminal(it[2].terminal);
    closeOverlay(props()?.overlay);
    run(it[1], it[2]);
  }

  renamePane(pane) {
    closeOverlay(props()?.overlay);
    openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename pane", value: panes().find((x) => x.pane === pane)?.name ?? "", command: { name: "pane.rename", args: { pane } } } });
  }

  aliasTerminal(terminal) {
    const term = terminals().find((x) => x.address === terminal);
    closeOverlay(props()?.overlay);
    openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename sub-agent", value: term?.labels?.alias ?? "", label: { terminal, key: "alias" } } });
  }

  rename(command, id) {
    const tab = command === "tab.rename";
    const item = tab ? spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === id) : spaces().find((s) => s.id === id);
    closeOverlay(props()?.overlay);
    if (!tab) {
      return openOverlay({
        mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192,
        props: {
          title: "Rename project",
          value: item?.named ? item.name : "",
          shared: { key: "projects.rename", command: "my-spaces.rename-project", extra: { id, folder: item ? place(item) : null, machine: item?.machine ?? null } },
        },
      });
    }
    openOverlay({ mod: "my-prompt", kind: "dialog", frame: "none", width: 420, height: 192, props: { title: "Rename tab", value: item?.named ? item.name : "", command: { name: command, args: { id } } } });
  }

  history(id) {
    const space = spaces().find((s) => s.id === id);
    if (!space) return;
    const tabs = new Set(space.tabs.map((t) => t.id));
    const folders = [...new Set(panes().filter((p) => tabs.has(p.tab) && p.cwd).map((p) => p.cwd))];
    closeOverlay(props()?.overlay);
    openOverlay({
      mod: "claude-history", kind: "dialog", width: 560, height: 520,
      props: { name: space.name, folders: folders.length ? folders : [space.folder] },
    });
  }

  // The menu stays open until git ends: closing it would cancel the run.
  pull(id, cx) {
    const space = spaces().find((s) => s.id === id);
    if (!space || this.pulling) return;
    this.pulling = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await exec("git", ["pull", "--ff-only"], { cwd: place(space), on: space.machine, timeout: 60000 });
      } catch (e) {
        r = { code: 1, stdout: "", stderr: String(e?.message ?? e) };
      }
      const ok = r.code === 0;
      notify({
        title: ok ? `Pulled ${space.name}` : `Pull failed: ${space.name}`,
        body: (ok ? r.stdout : r.stderr || r.stdout).trim().slice(-300),
        level: ok ? "success" : "error",
      });
      closeOverlay(props()?.overlay);
    });
  }

  render(cx) {
    const t = theme();
    const list = items(props(), this.git, this.agents, this.machines);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(4)
      .when(props()?.tab !== "pane", el => el.rounded(8).border_1().border_color(t.border).bg(t.popover))
      .text_size(14)
      .on_key_down((e, cx) => {
        if (e.key === "down" || e.key === "up") this.keyed = true;
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && (it[1].endsWith(".close") || it[1] === "terminal.kill" || it[1] === "project.remove" || it[1] === "app.help" || it[1] === "machine.add" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme")), el => el.pt(6))
            .child(h_flex()
            .id(`mi-${i}`)
            .relative()
            .h(30)
            .px(8)
            .gap(9)
            .rounded(6)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .on_hover((on, cx) => { this.keyed = false; if (on) this.hovered = i; else if (this.hovered === i) this.hovered = null; cx.notify(); })
            .on_click((_e, cx) => this.choose(i, cx))
            .child(div().absolute().top(0).left(0).right(0).bottom(0).rounded(6).bg(t.border)
              .opacity(i === this.hovered || (this.keyed && i === this.at) ? 1 : 0).transition("opacity", { duration: 120, easing: "ease-out" }))
            .child(leadIcon(it, t))
            .child(div().flex_1().min_w(0).truncate().child(it[1] === "pull" && this.pulling ? "Pulling..." : it[0]))
            .child(div().text_size(12).text_color(t.dim).child(props()?.tab === "project" || props()?.tab === "add-project" ? "" : shortcut(it[1], it[2])))),
        ),
      );
  }
}
