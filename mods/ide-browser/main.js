// Center-stage embedded browser mod: serves both ide-files HTML previews and ide-review web annotation.
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import {
  theme,
  checking,
  layout,
  settings,
  shared,
  setShared,
  readTextFile,
} from "herdr";
import {
  getCenterState,
  closeContentTab,
} from "./ide-center.js";
import {
  getWebViewStatus,
  showIdeWebView,
  hideIdeWebView,
  updateIdeBrowserLayout,
} from "./ide-webview-client.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Mirror ide-main's center-stage bounds inside work-body.
// GPUI layout sizes scale with Herdr zoom; AppKit expects window points.
export function browserInsets(root, zoom) {
  const sidebar = find(root, "sidebar");
  const work = find(root, "work") || root;
  const workBody = find(work, "work-body");
  const panel = find(workBody, "panel") || find(root, "panel");
  const pad = workBody?.padding ?? 8;
  const gap = workBody?.gap ?? 8;
  const divider = root?.divider?.width ?? 1;
  const sidebarWidth = sidebar && !sidebar.hidden ? (sidebar.size?.px ?? 268) + divider : 0;
  const panelWidth = panel && !panel.hidden ? (panel.size?.px ?? 680) + gap : 0;
  const tabsHeight = find(work, "tabs")?.size?.px ?? 42;
  const statusHeight = find(work, "status")?.size?.px ?? 28;
  const scale = px => Math.round(px * zoom);
  return {
    left: scale(sidebarWidth + pad),
    right: scale(panelWidth + pad),
    top: scale(tabsHeight + pad),
    bottom: scale(statusHeight + pad),
  };
}

function allOpenBrowserTabIds() {
  const raw = shared("ide.center.state");
  const ids = new Set();
  if (raw?.bySpace && typeof raw.bySpace === "object") {
    for (const entry of Object.values(raw.bySpace)) {
      for (const tab of entry?.contentTabs ?? []) {
        if (tab?.kind === "browser" && tab.id) ids.add(tab.id);
      }
    }
  }
  return ids;
}

export default class IdeBrowser extends View {
  init(_props, cx) {
    this.mounted = new Map();
    this.presented = null;
    this.pending = false;
    this.titlePending = false;
    this.error = "";
    this.closed = false;

    // A hidden stack child stops rendering; timer still reconciles hide/discard cleanly.
    if (!checking()) {
      cx.timer.every(160, cx => {
        if (this.presented || this.mounted.size) this.sync(cx);
      });
      cx.timer.every(600, () => this.syncPageTitle());
    }
  }

  async syncPageTitle() {
    const target = this.presented;
    if (!target || this.pending || this.titlePending || !this.current(target)) return;
    this.titlePending = true;
    try {
      const status = await getWebViewStatus();
      if (!this.current(target)) return;
      const close = status?.browser_tab_close;
      if (close?.key === target.key && close.open_request === target.openRequest) {
        closeContentTab(target.key, target.spaceId);
        return;
      }
      if (status?.key !== target.key) return;
      const next = {
        key: target.key,
        url: status.url || "",
        title: String(status.title || "").trim().slice(0, 256),
      };
      if (JSON.stringify(shared("ide.browser.page")) !== JSON.stringify(next)) {
        setShared("ide.browser.page", next);
      }
    } finally {
      this.titlePending = false;
    }
  }

  snapshot() {
    const root = layout();
    const st = getCenterState();
    const tab = st.contentTabs.find(t => t.id === st.contentTabId && t.kind === "browser");
    if (
      st.centerView !== "browser" ||
      !tab ||
      find(root, "center-stage")?.active !== "center-browser"
    ) {
      return null;
    }
    const insets = browserInsets(root, Number(settings().zoom) || 1);
    const identity = JSON.stringify([
      tab.id,
      st.spaceId,
      tab.url,
      tab.htmlFile,
      tab.openRequest,
      tab.htmlRequest,
    ]);
    return {
      key: tab.id,
      spaceId: st.spaceId,
      url: tab.url || "",
      htmlFile: tab.htmlFile || null,
      htmlRequest: tab.htmlRequest,
      openRequest: tab.openRequest,
      identity,
      insets,
      geometry: JSON.stringify(insets),
    };
  }

  current(target) {
    return !this.closed && target.identity === this.snapshot()?.identity;
  }

  // Single writer per browser surface; stale requests drop before posting to helper.
  sync(cx, reopen = false) {
    if (this.closed || this.pending) return;
    const target = this.snapshot();
    const openIds = allOpenBrowserTabIds();
    const removed = [...this.mounted]
      .filter(
        ([key, page]) =>
          !openIds.has(key) ||
          (target?.key === key && target.htmlRequest !== page.htmlRequest),
      )
      .map(([key]) => key);
    if (
      !removed.length &&
      !reopen &&
      target?.identity === this.presented?.identity &&
      target?.geometry === this.presented?.geometry
    ) {
      return;
    }
    this.pending = true;
    cx.spawn(async cx => {
      try {
        await this.reconcile(target, removed, reopen, cx);
      } finally {
        this.pending = false;
      }
    });
  }

  async reconcile(target, removed, reopen, cx) {
    const previous = this.presented;
    try {
      for (const key of removed) {
        await hideIdeWebView(key, { discard: true });
        this.mounted.delete(key);
      }
      if (previous && previous.key !== target?.key && !removed.includes(previous.key)) {
        await hideIdeWebView(previous.key);
      }
      if (this.closed) return;
      this.presented = target;
      if (previous?.identity !== target?.identity || reopen) this.error = "";
      if (!target || !this.current(target)) return;
      if (!reopen && !removed.includes(target.key) && previous?.identity === target.identity) {
        if (this.mounted.has(target.key)) {
          await updateIdeBrowserLayout(target.key, target.insets);
        }
        return;
      }

      const { key, url, htmlFile } = target;
      const page = this.mounted.get(key);
      const explicitOpen = target.openRequest !== page?.openRequest;
      if (!this.current(target)) return;

      let htmlPreview = null;
      if (htmlFile) {
        const fullPath = `${htmlFile.root.replace(/\/$/, "")}/${htmlFile.path}`;
        if (htmlFile.machine) {
          const html = await readTextFile(fullPath, { on: htmlFile.machine }).catch(() => null);
          if (html == null || html.includes("\0")) {
            throw new Error("无法读取远程 HTML 文件，请检查文件及工作机连接");
          }
          if (encodeURIComponent(JSON.stringify(html)).replace(/%[0-9A-F]{2}/g, "x").length > 900_000) {
            throw new Error("远程 HTML 文件过大，无法在内置浏览器中预览");
          }
          htmlPreview = { html, path: htmlFile.path };
        } else {
          htmlPreview = { root: htmlFile.root, path: fullPath };
        }
      }
      if (!this.current(target)) return;

      const result = await showIdeWebView(
        {
          key,
          url,
          title: htmlFile ? htmlFile.path.split("/").at(-1) : "Herdr 内置浏览器",
          mode: "docked",
          anchor: "center_stage",
          html_preview: htmlPreview,
          isolated: Boolean(htmlPreview),
          open_request: target.openRequest,
          insets: this.snapshot()?.insets ?? target.insets,
          reopen: reopen || explicitOpen,
          force_reload: Boolean(url && page && page.url !== url),
        },
        cx,
        () => this.current(target),
      );

      if (result) {
        if (this.closed) {
          await hideIdeWebView(key, { discard: true });
          return;
        }
        this.mounted.set(key, target);
        if (this.current(target) && result.key === key) {
          setShared("ide.browser.page", {
            key,
            url: result.url || url,
            title: String(result.title || "").trim().slice(0, 256),
          });
        }
        if (!this.current(target)) {
          await hideIdeWebView(key);
        }
      }
      if (this.current(target)) this.error = "";
    } catch (error) {
      if (target && this.current(target)) {
        await hideIdeWebView(target.key, { discard: true });
        this.mounted.delete(target.key);
        if (this.current(target)) {
          this.error = String(error?.message || error);
        }
      }
    } finally {
      if (!this.closed) cx.notify();
    }
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.mounted.keys()].map(key => hideIdeWebView(key, { discard: true })));
  }

  render(cx) {
    const t = theme();
    if (!checking()) this.sync(cx);
    return v_flex()
      .size_full()
      .relative()
      .rounded(10)
      .border(1)
      .border_color(t.border)
      .bg(t.surface)
      .items_center()
      .justify_center()
      .p(20)
      .gap(10)
      .when(Boolean(this.error), el =>
        el
          .child(
            div()
              .max_w(420)
              .text_center()
              .text_size(12.5)
              .text_color(t.blocked)
              .child(this.error),
          )
          .child(
            div()
              .id("ide-browser-retry")
              .px(12)
              .py(6)
              .rounded(6)
              .bg(t.raised)
              .border(1)
              .border_color(t.border)
              .text_size(12)
              .text_color(t.foreground)
              .cursor_pointer()
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => {
                this.error = "";
                this.sync(cx, true);
                cx.notify();
              })
              .child("重试打开内置浏览器"),
          ),
      )
      .when(!this.error, el =>
        el.child(
          div()
            .text_size(12)
            .text_color(t.dim)
            .child("正在加载内置浏览器…"),
        ),
      );
  }
}
