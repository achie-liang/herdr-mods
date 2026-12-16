import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import {
  spaces,
  panes,
  run,
  openOverlay,
  theme,
  window,
  shared,
  setShared,
  layout,
  settings,
  exec,
  readTextFile,
  watchFolder,
  notify,
  appHome,
  nextCommand,
  checking,
} from "herdr";
import {
  annotationsDir,
  currentWorkspaceContext,
} from "./format.js";
import {
  getCenterState,
  focusContentTab,
  closeContentTab,
  closeActiveCenterTab,
  showCenterTerminal,
  syncCenterStageLayout,
  browserTabTitle,
} from "./ide-center.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class IdeTabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    this.annotationCount = 0;
    this.bridgeError = null;
    this.lastContextKey = "";
    this.watchingAnnotations = false;
    this.lastCenterSpace = null;
    this.lastNativeTabId = null;
    this.lastCenterRev = -1;

    cx.spawn(async cx => {
      for (;;) {
        const cmd = await nextCommand();
        if (!cmd) continue;
        if (cmd === "toggle_review" || cmd === "toggle_annotate") {
          this.togglePanel("review");
        } else if (cmd === "close_active") {
          if (!closeActiveCenterTab()) {
            run("tab.close");
          }
        }
        cx.notify();
      }
    });

    if (checking()) return;
    this.bootstrapAnnotationBridge(cx);
    cx.timer.every(6000, cx => {
      this.syncAnnotationContext();
      this.checkAnnotationQueue(cx);
    });
  }

  async bootstrapAnnotationBridge(cx) {
    try {
      const base = appHome();
      const script = `${base}/mods/ide-review/bridge.mjs`;
      await exec("node", [script, "--daemon", "--app-home", base]);
      await this.syncAnnotationContext();
      await this.checkAnnotationQueue(cx);
      // Poll only: watching files that our CLI updates can create a feedback loop.
    } catch (e) {
      this.bridgeError = String(e?.message || e);
      notify({ title: 'Review bridge unavailable', body: this.bridgeError, level: 'error' });
    }
  }

  startAnnotationWatch(cx) {
    if (this.watchingAnnotations) return;
    this.watchingAnnotations = true;
    const dir = annotationsDir();
    cx.spawn(async cx => {
      try {
        while (this.watchingAnnotations) {
          await watchFolder(dir);
          await this.checkAnnotationQueue(cx);
        }
      } catch {
        this.watchingAnnotations = false;
      }
    });
  }

  async syncAnnotationContext() {
    try {
      const ctx = currentWorkspaceContext();
      const key = JSON.stringify({
        cwd: ctx.cwd,
        focused: ctx.focused,
        activeSpace: ctx.activeSpace,
        agents: ctx.agents.map(
          a => `${a.address}:${a.status}:${a.focused}:${a.sessionName || ""}:${a.displayLabel || ""}`,
        ),
      });
      if (key === this.lastContextKey) return;
      this.lastContextKey = key;
      if (checking()) return;
      const base = appHome();
      const result = await exec('node', [`${base}/mods/ide-review/bridge.mjs`, '--context', '--app-home', base, '--json', JSON.stringify(ctx)]);
      if (result.code !== 0) this.lastContextKey = '';
    } catch {}
  }

  async checkAnnotationQueue(cx) {
    try {
      if (checking()) return;
      const base = appHome();
      const result = await exec('node', [`${base}/mods/ide-review/bridge.mjs`, '--queue', '--app-home', base]);
      if (result.code !== 0) throw new Error('Secure bridge queue unavailable');
      const qRaw = result.stdout;
      let batches = [];
      if (qRaw) {
        const parsed = JSON.parse(qRaw);
        batches = Array.isArray(parsed?.batches) ? parsed.batches : [];
      }
      const nextCount = batches.reduce(
        (acc, b) => acc + (Array.isArray(b.items) ? b.items.length : 0),
        0,
      );
      if (nextCount !== this.annotationCount) {
        this.annotationCount = nextCount;
        cx.notify();
      }

      // Legacy command.json is deliberately ignored: browser data cannot drive terminals.
    } catch {}
  }

  togglePanel(id) {
    const root = layout();
    const panel = find(root, "panel");
    const body = find(root, "panel-body");
    const on = panel && !panel.hidden && body?.active === id;
    if (on) {
      run("layout.hide", { id: "panel" });
    } else {
      if (id !== "files") {
        const saved = Number(shared("ide.files.saved_panel_width"));
        if (saved >= 400 && (panel?.size?.px ?? 680) < 400) {
          setShared("ide.files.saved_panel_width", null);
          run("layout.resize", { id: "panel", px: saved });
        }
      }
      run("layout.select", { stack: "panel-body", child: id });
      run("layout.show", { id: "panel" });
    }
  }

  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id;
      this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null;
        const want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) {
            run("layout.select", { stack: "panel-body", child: want });
            run("layout.show", { id: "panel" });
          } else {
            run("layout.hide", { id: "panel" });
          }
          return;
        }
      }
    }
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    let center = getCenterState(space?.id);
    if (!checking() && space?.id) {
      if (this.lastCenterSpace !== space.id) {
        this.lastCenterSpace = space.id;
        this.lastNativeTabId = selected ?? null;
        this.lastCenterRev = center.rev;
        syncCenterStageLayout(space.id);
      } else if (selected && this.lastNativeTabId && selected !== this.lastNativeTabId) {
        // Explicit terminal/agent switch (Cmd+T, Cmd+1..9, sidebar agent click) returns to terminal.
        this.lastNativeTabId = selected;
        if (center.centerView !== "terminal") {
          center = showCenterTerminal(space.id);
        }
        this.lastCenterRev = center.rev;
      } else {
        this.lastNativeTabId = selected ?? null;
        if (center.rev !== this.lastCenterRev) {
          this.lastCenterRev = center.rev;
          syncCenterStageLayout(space.id);
        }
      }
    }

    const contentTabs = center.contentTabs;
    const activeContentIdx = contentTabs.findIndex(
      tab => tab.id === center.contentTabId && tab.kind === center.centerView,
    );
    const scrollIdx =
      activeContentIdx >= 0
        ? shown.length + 2 + activeContentIdx
        : active;
    const activeScrollKey =
      activeContentIdx >= 0 ? center.contentTabId : selected;
    if (activeScrollKey !== this.selected || scrollIdx !== this.selectedIndex) {
      this.selected = activeScrollKey;
      this.selectedIndex = scrollIdx;
      if (scrollIdx >= 0) this.scroll.scroll_to_item(scrollIdx);
    }
    if (!checking()) this.syncAnnotationContext();

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) =>
      div()
        .id(id)
        .size(26)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_color(t.dim)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(action)
        .child(label);

    const item = (c, i) => {
      const program =
        panes().find(p => p.tab === c.id && p.program?.agent)?.program ??
        panes().find(p => p.tab === c.id)?.program;
      const name = /^tb\d+$/.test(c.name) ? program?.name ?? "Terminal" : c.name;
      const isSelected = Boolean(c.active && center.centerView === "terminal");
      return h_flex()
        .id(`tab-${c.id}`)
        .h(29)
        .px(10)
        .gap(7)
        .rounded(7)
        .items_center()
        .flex_none()
        .text_size(12.8)
        .when(i <= scrollIdx, el =>
          el.on_size_change((_size, cx) => {
            if (scrollIdx >= 0) this.scroll.scroll_to_item(scrollIdx);
            cx.notify();
          }),
        )
        .border(1)
        .border_color(isSelected ? t.border : t.chrome)
        .bg(isSelected ? t.raised : t.chrome)
        .text_color(isSelected ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.pressed = i;
          if (e.click_count === 2) run("tab.rename", { id: c.id });
        })
        .on_mouse_up("left", () => {
          const from = this.pressed;
          this.pressed = null;
          if (from !== null && from !== i) {
            run("tab.move", {
              id: shown[from].id,
              index: space.tabs.findIndex(x => x.id === c.id) + 1,
            });
          } else {
            showCenterTerminal(space?.id);
            run("tab.select", { id: c.id });
          }
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({
            mod: "menu",
            kind: "popup",
            width: 200,
            props: { tab: "tab", target: { id: c.id, space: space.id } },
          });
        })
        .when(Boolean(program?.icon), el =>
          el.child(
            program.tint
              ? svg(program.icon).size(14).text_color(t.muted)
              : image(program.icon).size(14),
          ),
        )
        .child(
          div()
            .max_w(170)
            .truncate()
            .child(c.zoomed ? `${name} Z` : name),
        )
        .when(c.status === "working", el =>
          el.child(
            svg("mods/workspace-chrome/spinner.svg")
              .size(12)
              .flex_none()
              .text_color(t.working)
              .spin(900),
          ),
        )
        .when(c.status === "blocked" || c.status === "done", el =>
          el.child(div().size(6).rounded(3).bg(t[c.status])),
        )
        .when(isSelected, el =>
          el.child(
            div()
              .id(`close-${c.id}`)
              .text_color(t.dim)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                run("tab.close", { id: c.id });
              })
              .child(svg("mods/pane/close.svg").size(12)),
          ),
        );
    };

    const browserPage = shared("ide.browser.page");
    const contentTabItem = tab => {
      const isSelected = center.centerView === tab.kind && center.contentTabId === tab.id;
      const isBrowser = tab.kind === "browser";
      const label = isBrowser
        ? browserTabTitle(tab, browserPage)
        : tab.title || tab.file?.path?.split("/").at(-1) || "File";
      const tip = isBrowser
        ? tab.htmlFile?.path || (browserPage?.key === tab.id ? browserPage.url : tab.url) || "内置浏览器"
        : tab.file?.path || label;
      const icon = isBrowser
        ? "mods/workspace-chrome/monitor.svg"
        : "mods/workspace-chrome/file-text.svg";
      return h_flex()
        .id(`center-tab-${tab.id}`)
        .h(29)
        .px(9)
        .gap(6)
        .rounded(7)
        .items_center()
        .flex_none()
        .max_w(180)
        .text_size(12.2)
        .border(1)
        .border_color(isSelected ? t.border : t.chrome)
        .bg(isSelected ? t.raised : t.chrome)
        .text_color(isSelected ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .tooltip(tip)
        .on_mouse_down("left", stop)
        .on_click(() => focusContentTab(tab.id, space?.id))
        .child(
          svg(icon)
            .size(13)
            .flex_none()
            .text_color(isSelected ? t.accent : t.muted),
        )
        .child(div().min_w(0).truncate().child(label))
        .child(
          div()
            .id(`center-tab-close-${tab.id}`)
            .px(2)
            .flex_none()
            .text_color(t.dim)
            .hover(s => s.text_color(t.foreground))
            .tooltip(`关闭 ${label} (⌘W)`)
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              closeContentTab(tab.id, space?.id);
            })
            .child(svg("mods/pane/close.svg").size(11)),
        );
    };

    const root = layout();
    const sidebar = find(root, "sidebar");
    const w = window();
    const lightsPadding =
      w?.platform === "macos" &&
      w.titlebar === "none" &&
      !w.fullscreen &&
      root?.traffic_lights
        ? Math.max(
            10,
            (root.traffic_lights[0] + 64) / settings().zoom -
              (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0),
          )
        : 10;

    const panel = find(root, "panel");
    const body = find(root, "panel-body");
    // This personal layout bundles all three panels. The shipped welcome
    // screen's workspace.panels preference must not hide their entry points.
    const enabled = ["files", "changes", "review"];
    this.syncPanel(space, panel, body, enabled);

    const panelButton = (id, label, icon, badgeCount = 0) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex()
        .id(`panel-${id}`)
        .h(26)
        .px(8)
        .gap(5)
        .flex_none()
        .items_center()
        .rounded(6)
        .text_size(12)
        .bg(on ? t.selected : t.chrome)
        .text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click(() => this.togglePanel(id))
        .child(svg(icon).size(14))
        .child(label)
        .when(badgeCount > 0, el =>
          el.child(
            div()
              .px(5)
              .py(1)
              .rounded(8)
              .bg(t.accent)
              .text_size(10)
              .font_bold()
              .text_color(t.accent_foreground)
              .child(`${badgeCount}`),
          ),
        );
    };

    return h_flex()
      .size_full()
      .min_w(0)
      .px(10)
      .pl(lightsPadding)
      .gap(3)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .on_mouse_up("left", () => {
        this.pressed = null;
      })
      .on_scroll_wheel(e => {
        if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next");
      })
      .child(
        h_flex()
          .id("tab-scroll")
          .flex_1()
          .min_w(0)
          .h_full()
          .items_center()
          .gap(3)
          .overflow_x_scrollbar()
          .track_scroll(this.scroll)
          .on_size_change((_size, cx) => {
            if (scrollIdx >= 0) {
              this.scroll.scroll_to_item(scrollIdx);
              cx.notify();
            }
          })
          .children(shown.map(item))
          .child(
            button("tab-new", "+", () =>
              openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }),
            ),
          )
          .when(contentTabs.length > 0, el =>
            el
              .child(
                div()
                  .id("center-tab-divider")
                  .w(1)
                  .h(18)
                  .mx(3)
                  .flex_none()
                  .bg(t.border),
              )
              .children(contentTabs.map(contentTabItem)),
          ),
      )
      .when(enabled.includes("files"), el =>
        el.child(panelButton("files", "Files", "mods/files/file.svg")),
      )
      .when(enabled.includes("changes"), el =>
        el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")),
      )
      .when(enabled.includes("review"), el =>
        el.child(
          panelButton(
            "review",
            "Review",
            "mods/ide-review/review.svg",
            this.annotationCount,
          ),
        ),
      )
      .when(w?.buttons, el =>
        el
          .child(
            button(
              "minimize",
              w.platform === "windows"
                ? svg("mods/ide-tabs/win-min.svg").size(16)
                : "−",
              () => run("window.minimize"),
            ),
          )
          .child(
            button(
              "maximize",
              w.platform === "windows"
                ? svg(
                    `mods/ide-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`,
                  ).size(16)
                : "□",
              () => run("window.maximize"),
            ),
          )
          .child(
            button(
              "close-window",
              w.platform === "windows"
                ? svg("mods/ide-tabs/win-close.svg").size(16)
                : svg("mods/pane/close.svg").size(13),
              () => run("window.close"),
            ),
          ),
      );
  }
}
