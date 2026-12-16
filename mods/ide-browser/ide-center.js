// Shared center-stage tab state for ide-tabs, ide-files, ide-browser, and ide-review.
import { spaces, run, shared, setShared } from "herdr";

const STATE_KEY = "ide.center.state";
const CENTER_VIEWS = {
  terminal: "center-terminal",
  file: "center-file",
  browser: "center-browser",
};

function readRawState() {
  const raw = shared(STATE_KEY);
  if (raw && typeof raw === "object" && raw.bySpace && typeof raw.bySpace === "object") {
    return raw;
  }
  return { rev: 0, bySpace: {} };
}

export function activeSpaceId() {
  const list = spaces();
  return list.find(s => s.active)?.id || list[0]?.id || "default";
}

export function getCenterState(spaceId = activeSpaceId()) {
  const all = readRawState();
  const entry = all.bySpace[spaceId];
  const contentTabs = Array.isArray(entry?.contentTabs) ? entry.contentTabs : [];
  let contentTabId = typeof entry?.contentTabId === "string" ? entry.contentTabId : "";
  if (contentTabId && !contentTabs.some(t => t.id === contentTabId)) {
    contentTabId = contentTabs[0]?.id || "";
  }
  let centerView = entry?.centerView;
  if (centerView !== "file" && centerView !== "browser") {
    centerView = "terminal";
  }
  if (centerView !== "terminal" && !contentTabs.some(t => t.id === contentTabId && t.kind === centerView)) {
    centerView = "terminal";
  }
  return {
    rev: Number(all.rev) || 0,
    spaceId,
    centerView,
    contentTabs,
    contentTabId,
  };
}

function writeSpaceState(spaceId, patch, selectLayout = true) {
  const all = readRawState();
  const prev = getCenterState(spaceId);
  const next = {
    centerView: patch.centerView ?? prev.centerView,
    contentTabs: patch.contentTabs ?? prev.contentTabs,
    contentTabId: patch.contentTabId ?? prev.contentTabId,
  };
  const nextAll = {
    rev: (Number(all.rev) || 0) + 1,
    bySpace: {
      ...all.bySpace,
      [spaceId]: next,
    },
  };
  setShared(STATE_KEY, nextAll);
  if (selectLayout && spaceId === activeSpaceId()) {
    const child = CENTER_VIEWS[next.centerView] || CENTER_VIEWS.terminal;
    run("layout.select", { stack: "center-stage", child });
  }
  return { ...next, rev: nextAll.rev, spaceId };
}

function insertAfter(list, item, anchorId) {
  const idx = anchorId ? list.findIndex(t => t.id === anchorId) : -1;
  if (idx < 0) return [...list, item];
  return [...list.slice(0, idx + 1), item, ...list.slice(idx + 1)];
}

export function syncCenterStageLayout(spaceId = activeSpaceId()) {
  const st = getCenterState(spaceId);
  const child = CENTER_VIEWS[st.centerView] || CENTER_VIEWS.terminal;
  run("layout.select", { stack: "center-stage", child });
  return st;
}

export function showCenterTerminal(spaceId = activeSpaceId()) {
  const prev = getCenterState(spaceId);
  if (prev.centerView === "terminal") {
    run("layout.select", { stack: "center-stage", child: CENTER_VIEWS.terminal });
    return prev;
  }
  return writeSpaceState(spaceId, { centerView: "terminal" }, true);
}

export function getActiveFileTab(spaceId = activeSpaceId()) {
  const st = getCenterState(spaceId);
  if (st.centerView !== "file") return null;
  return st.contentTabs.find(t => t.id === st.contentTabId && t.kind === "file") || null;
}

export function getActiveBrowserTab(spaceId = activeSpaceId()) {
  const st = getCenterState(spaceId);
  if (st.centerView !== "browser") return null;
  return st.contentTabs.find(t => t.id === st.contentTabId && t.kind === "browser") || null;
}

export function openWorkspaceFileTab(file, spaceId = activeSpaceId()) {
  if (!file?.root || !file?.path) return null;
  const st = getCenterState(spaceId);
  const id = `file:${JSON.stringify([spaceId, file.machine || null, file.root, file.path])}`;
  const existing = st.contentTabs.find(t => t.id === id);
  const tab = {
    id,
    kind: "file",
    title: file.path.split("/").at(-1) || file.path,
    file: {
      root: file.root,
      machine: file.machine || null,
      path: file.path,
      agentCwd: file.agentCwd || null,
    },
    openRequest: (existing?.openRequest || 0) + 1,
  };
  const tabs = existing
    ? st.contentTabs.map(t => (t.id === id ? tab : t))
    : insertAfter(st.contentTabs, tab, st.contentTabId);
  writeSpaceState(spaceId, {
    centerView: "file",
    contentTabs: tabs,
    contentTabId: id,
  }, true);
  return tab;
}

export function openBrowserTab(url = "", htmlFile = null, spaceId = activeSpaceId()) {
  const st = getCenterState(spaceId);
  const address = String(url || "").trim();
  const isHtmlPreview = Boolean(htmlFile?.root && htmlFile?.path);
  const id = isHtmlPreview
    ? `browser:html:${JSON.stringify([spaceId, htmlFile.machine || null, htmlFile.root, htmlFile.path])}`
    : `browser:${spaceId}`;
  const existing = st.contentTabs.find(t => t.id === id);
  const openRequest = (existing?.openRequest || 0) + 1;
  const tab = isHtmlPreview
    ? {
        id,
        kind: "browser",
        url: "",
        htmlFile: {
          root: htmlFile.root,
          machine: htmlFile.machine || null,
          path: htmlFile.path,
        },
        openRequest,
        htmlRequest: openRequest,
      }
    : {
        id,
        kind: "browser",
        url: address || existing?.url || "",
        htmlFile: null,
        openRequest,
      };
  const tabs = existing
    ? st.contentTabs.map(t => (t.id === id ? tab : t))
    : insertAfter(st.contentTabs, tab, st.contentTabId);
  writeSpaceState(spaceId, {
    centerView: "browser",
    contentTabs: tabs,
    contentTabId: id,
  }, true);
  return tab;
}

export function focusContentTab(tabId, spaceId = activeSpaceId()) {
  const st = getCenterState(spaceId);
  const tab = st.contentTabs.find(t => t.id === tabId);
  if (!tab) return null;
  writeSpaceState(spaceId, {
    centerView: tab.kind,
    contentTabId: tab.id,
  }, true);
  return tab;
}

export function closeContentTab(tabId, spaceId = activeSpaceId()) {
  const st = getCenterState(spaceId);
  const idx = st.contentTabs.findIndex(t => t.id === tabId);
  if (idx < 0) return false;
  const closing = st.contentTabs[idx];
  const tabs = st.contentTabs.filter(t => t.id !== tabId);
  const wasFocused = st.contentTabId === tabId && st.centerView === closing.kind;
  const wasAnchor = st.contentTabId === tabId;
  const nextTab = wasAnchor
    ? tabs[idx] || tabs[idx - 1] || null
    : tabs.find(t => t.id === st.contentTabId) || null;
  const nextView = wasFocused ? (nextTab?.kind || "terminal") : st.centerView;
  writeSpaceState(spaceId, {
    centerView: nextView,
    contentTabs: tabs,
    contentTabId: nextTab?.id || "",
  }, wasFocused);
  return true;
}

export function closeActiveCenterTab(spaceId = activeSpaceId()) {
  const st = getCenterState(spaceId);
  if (st.centerView === "terminal" || !st.contentTabId) return false;
  const active = st.contentTabs.find(t => t.id === st.contentTabId && t.kind === st.centerView);
  if (!active) return false;
  return closeContentTab(active.id, spaceId);
}

export function browserTabTitle(tab, page) {
  if (tab?.htmlFile?.path) {
    return tab.htmlFile.path.split("/").at(-1) || "HTML 预览";
  }
  const current = page?.key === tab?.id ? page : null;
  const rawUrl = String(current?.url || tab?.url || "");
  const host = rawUrl.match(/^https?:\/\/([^/?#]+)/i)?.[1]?.split("@").at(-1) || "";
  return current?.title || host || "内置浏览器";
}
