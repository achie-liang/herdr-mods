import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { validateTarget, deliverConfirmed } from './delivery.js';
import { securityMethods } from './security-ui.js';
import { popoverAnchor } from './popup-layout.js';
import { openBrowserTab, getActiveBrowserTab } from './ide-center.js';
import {
  exec,
  readTextFile,
  watchFolder,
  theme,
  settings,
  notify,
  nextCommand,
  appHome,
  checking,
  agents,
  hc,
  props,
  openOverlay,
  closeOverlay,
  shared,
  setShared,
  window,
} from "herdr";
import {
  BRIDGE_PORT,
  annotationsDir,
  queueFilePath,
  contextFilePath,
  extStatusFilePath,
  bundledExtensionDir,
  currentWorkspaceContext,
  normalizeSourceRef,
  formatAnnotationItemMarkdown,
  formatBatchPrompt,
  formatMultiBatchPrompt,
  resolveTargetAgent,
} from "./format.js";

const ICON_REVIEW = "mods/ide-review/review.svg";
const ICON_SEND = "mods/ide-review/send.svg";
const ICON_COPY = "mods/ide-review/copy.svg";
const ICON_TRASH = "mods/ide-review/trash.svg";
const ICON_CHECK = "mods/ide-review/check.svg";

function formatTimeAgo(ts) {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export default class IdeReview extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.batches = [];
    this.activeBatchId = null;
    this.includeScreenshot = true;
    this.sendAllPages = true;
    this.showScreenshotPreview = true;
    this.bridgeOnline = false;
    this.extStatus = { installed: false, connected: false };
    this.installingExt = false;
    this.selectedAgentAddress = null;
    this.agentMenuOpen = false;
    this.selectionOwner = `${Date.now()}-${Math.random()}`;
    this.lastSelectionRequest = null;
    this.panelWidth = 680;
    this.editingItemId = null;
    this.scroll = ScrollHandle.new();
    this.watching = false;
    this.lastQueueRaw = null;
    this.lastExtRaw = null;
    this.queueRevision = 0;
    this.confirmation = null;
    this.pairCode = null;
    this.deliveryBusy = false;
    this.queueSaving = false;
    this.pairBusy = false;
    this.pairSuccess = false;
    this.pairError = '';
    this.revokeBusy = false;
    this.revokeConfirm = false;
    if (props()?.agentDropdown) {
      this.agentCursor = 0;
      if (!checking()) this.handle.focus();
      return;
    }
    if (props()?.securityDialog) {
      this.extStatus = { installed: Boolean(props().paired), connected: false };
      if (!checking()) {
        this.handle.focus();
        cx.timer.every(1000, cx => this.pollPair(cx));
      }
      return;
    }

    this.globalNoteInput = InputState.new({
      placeholder: "Overall instructions for this batch (optional)…",
    });
    this.globalNoteInput.on("change", (_e, cx) => {
      if (this.syncingInput) return;
      const batch = this.activeBatch();
      if (batch) {
        batch.globalNote = this.globalNoteInput.value();
        this.persistQueue(cx);
      }
      cx.notify();
    });

    this.itemEditInput = InputState.new({
      placeholder: "Describe what the agent should fix or optimize…",
    });
    this.itemEditInput.on("submit", (_e, cx) => {
      this.commitItemEdit(cx);
    });

    cx.spawn(async cx => {
      for (;;) {
        const cmd = await nextCommand();
        if (!cmd) continue;
        if (cmd === "focus") {
          this.handle.focus();
        } else if (cmd === "paste_all") {
          this.pasteActiveBatch(cx);
        } else if (cmd === "send_all") {
          this.sendActiveBatch(cx);
        }
        cx.notify();
      }
    });

    if (checking()) return;
    this.bootstrapBridge(cx);
    cx.timer.every(5000, cx => {
      if (this.bridgeOnline) {
        this.syncContextFile();
        this.refreshExtStatus(cx);
      } else {
        this.bootstrapBridge(cx);
      }
    });
    cx.timer.every(1200, cx => {
      if (this.bridgeOnline && window()?.visible !== false) {
        this.reloadQueue(cx);
      }
    });
  }

  async refreshExtStatus(cx) {
    try {
      const base = appHome();
      const script = `${base}/mods/ide-review/bridge.mjs`;
      this.extStatus = await this.bridgeCommand('--check-ext');
      await this.reloadQueue(cx);
    } catch {}
  }

  async bootstrapBridge(cx) {
    try {
      const base = appHome();
      const script = `${base}/mods/ide-review/bridge.mjs`;
      const started = await exec("node", [script, "--daemon", "--app-home", base]);
      if (started.code !== 0) throw new Error('Bridge unavailable');
      this.bridgeOnline = true;
      await this.syncContextFile();
      await this.reloadQueue(cx);
      // Poll queue: do not watch credential chmod/state writes generated by CLI reads.
      cx.notify();
    } catch {
      this.bridgeOnline = false;
      cx.notify();
    }
  }

  async syncContextFile() {
    try {
      const ctx = currentWorkspaceContext();
      if (checking()) return;
      await this.bridgeCommand('--context', ctx);
    } catch {}
  }

  startWatch(cx) {
    if (this.watching) return;
    this.watching = true;
    const dir = annotationsDir();
    cx.spawn(async cx => {
      try {
        while (this.watching) {
          await watchFolder(dir);
          await this.reloadQueue(cx);
        }
      } catch {
        this.watching = false;
      }
    });
  }

  async bridgeCommand(command, body) {
    const base = appHome();
    const args = [`${base}/mods/ide-review/bridge.mjs`, command, '--app-home', base];
    if (body !== undefined) args.push('--json', JSON.stringify(body));
    const result = await exec('node', args);
    if (result.code !== 0) throw new Error('Secure bridge operation failed');
    return JSON.parse(result.stdout.trim());
  }

  async reloadQueue(cx) {
    if (checking() || this.queueSaving || this.deliveryBusy) return;
    try {
      const extRaw = JSON.stringify(await this.bridgeCommand('--check-ext'));
      this.bridgeOnline = true;
      if (extRaw && extRaw !== this.lastExtRaw) {
        this.lastExtRaw = extRaw;
        try {
          this.extStatus = JSON.parse(extRaw) || { installed: false, connected: false };
        } catch {}
      }
    } catch {
      this.bridgeOnline = false;
      cx.notify();
      return;
    }

    try {
      const snapshot = await this.bridgeCommand('--queue');
      const raw = JSON.stringify(snapshot);
      if (raw === null) {
        this.batches = [];
        this.lastQueueRaw = null;
        cx.notify();
        return;
      }
      if (raw === this.lastQueueRaw) {
        cx.notify();
        return;
      }
      this.lastQueueRaw = raw;
      const parsed = JSON.parse(raw);
      this.queueRevision = parsed.revision;
      this.batches = Array.isArray(parsed?.batches) ? parsed.batches : [];
      this.syncingInput = true;
      this.syncActiveBatchForAgent();
      this.syncingInput = false;
      cx.notify();
    } catch {
      // Annotation storage failures are not connectivity failures.
      cx.notify();
    }
  }

  effectiveAgentAddress() {
    if (this.selectedAgentAddress) return this.selectedAgentAddress;
    const def = resolveTargetAgent(null, null);
    return def.terminal || null;
  }

  batchesForAgent() {
    // Both embedded browser and Chrome extension annotations stay visible regardless of To: selection.
    return this.batches;
  }

  countItemsForAgent(agentAddr) {
    return this.batchesForAgent(agentAddr).reduce(
      (sum, b) => sum + (Array.isArray(b.items) ? b.items.length : 0),
      0,
    );
  }

  syncActiveBatchForAgent() {
    const visible = this.batchesForAgent();
    if (visible.length > 0 && !visible.some(b => b.id === this.activeBatchId)) {
      this.activeBatchId = visible[0].id;
      this.globalNoteInput.set_value(visible[0].globalNote || "");
    } else if (visible.length === 0) {
      this.activeBatchId = null;
      this.globalNoteInput.set_value("");
    } else {
      const cur = this.activeBatch();
      if (cur && this.globalNoteInput.value() !== (cur.globalNote || "")) {
        this.globalNoteInput.set_value(cur.globalNote || "");
      }
    }
  }

  async persistQueue(cx) {
    if (this.queueSaving || this.deliveryBusy) {
      notify({ title: 'Review busy', body: '请等待保存或发送完成后再编辑', level: 'error' });
      return;
    }
    this.queueSaving = true;
    try {
      const snapshot = await this.bridgeCommand('--write-queue', { revision: this.queueRevision, batches: this.batches });
      this.queueRevision = snapshot.revision;
      this.batches = snapshot.batches;
      this.lastQueueRaw = JSON.stringify(snapshot);
    } catch (e) {
      notify({ title: 'Review edit not saved', body: '标注可能已更新，请重新加载后编辑', level: 'error' });
      this.lastQueueRaw = null;
    } finally {
      this.queueSaving = false;
      await this.reloadQueue(cx);
      cx.notify();
    }
  }

  activeBatch() {
    const visible = this.batchesForAgent();
    if (!visible.length) return null;
    return visible.find(b => b.id === this.activeBatchId) || visible[0];
  }

  selectBatch(id, cx) {
    this.activeBatchId = id;
    this.editingItemId = null;
    const b = this.activeBatch();
    this.globalNoteInput.set_value(b?.globalNote || "");
    cx.notify();
  }

  startItemEdit(item, cx) {
    this.editingItemId = item.id;
    this.itemEditInput.set_value(item.note || "");
    this.itemEditInput.focus();
    cx.notify();
  }

  commitItemEdit(cx) {
    const batch = this.activeBatch();
    if (!batch || !this.editingItemId) return;
    const item = (batch.items || []).find(it => it.id === this.editingItemId);
    if (item) {
      item.note = this.itemEditInput.value().trim();
    }
    this.editingItemId = null;
    this.persistQueue(cx);
  }

  toggleItemEnabled(item, cx) {
    item.enabled = item.enabled === false;
    this.persistQueue(cx);
  }

  deleteItem(itemId, cx) {
    const batch = this.activeBatch();
    if (!batch) return;
    batch.items = (batch.items || [])
      .filter(it => it.id !== itemId)
      .map((it, idx) => ({ ...it, index: idx + 1 }));
    if (batch.items.length === 0) {
      this.deleteBatch(batch.id, cx);
      return;
    }
    this.persistQueue(cx);
  }

  deleteBatch(batchId, cx) {
    this.batches = this.batches.filter(b => b.id !== batchId);
    this.syncActiveBatchForAgent();
    this.persistQueue(cx);
  }

  clearAllBatches(cx) {
    const visibleIds = new Set(this.batchesForAgent().map(b => b.id));
    this.batches = this.batches.filter(b => !visibleIds.has(b.id));
    this.activeBatchId = null;
    this.editingItemId = null;
    this.globalNoteInput.set_value("");
    this.persistQueue(cx);
    notify({
      title: "Cleared annotations",
      body: "Cleared staged annotations for current Agent.",
      level: "info",
      timeout: 2200,
    });
  }

  targetSpec() {
    const addr = this.effectiveAgentAddress();
    if (addr) {
      return { terminal: addr, pane: null };
    }
    const batch = this.activeBatch();
    return {
      terminal: batch?.targetTerminal || null,
      pane: batch?.targetPane || null,
    };
  }

  batchesToSendNow() {
    const visible = this.batchesForAgent();
    const batch = this.activeBatch();
    if (!batch) return [];
    return this.sendAllPages && visible.length > 1 ? visible : [batch];
  }

  buildOutboundPrompt() {
    const list = this.batchesToSendNow();
    if (!list.length) return "";
    return formatMultiBatchPrompt(list, {
      includeScreenshot: this.includeScreenshot,
    });
  }

  pasteActiveBatch(cx) { this.prepareConfirmation('copy', cx); }

  sendActiveBatch(cx) { this.prepareConfirmation('send', cx); }

  prepareConfirmation(mode, cx, text = this.buildOutboundPrompt()) {
    if (!text || this.queueSaving || this.deliveryBusy) return;
    try {
      const address = this.effectiveAgentAddress();
      const a = validateTarget(address, agents());
      this.handle.focus();
      this.confirmation = { mode, text, address, label: `${a.program?.name || 'Agent'} · ${a.space_name || ''} · ${a.tab_name || ''} (${address}, 本机)`,
        targetKey: JSON.stringify([a.address, a.pane, a.tab, a.space, a.seq]), revision: this.queueRevision,
        ids: this.batchesToSendNow().map(b => b.id) };
      cx.notify();
    } catch (e) { notify({ title: 'Cannot send Review', body: e.message, level: 'error' }); }
  }

  confirmDelivery(cx) {
    if (!this.confirmation || this.deliveryBusy || this.queueSaving) return;
    const confirmation = this.confirmation;
    this.deliveryBusy = true;
    cx.spawn(async cx => {
      try {
        const snapshot = await this.bridgeCommand('--queue');
        const result = await deliverConfirmed({ confirmation, currentRevision: snapshot.revision, agents: agents(),
          copy: text => cx.write_to_clipboard(text),
          send: (address, text) => hc(['send', address, text, '--if', 'idle', '--json']) });
        this.confirmation = null;
        if (result.consumed) {
          await this.bridgeCommand('--write-queue', { revision: snapshot.revision, batches: snapshot.batches.filter(b => !confirmation.ids.includes(b.id)) });
          notify({ title: 'Review sent', body: confirmation.label });
        } else notify({ title: 'Review copied', body: '请在目标 Agent 手动粘贴；标注保留，不会自动发送' });
      } catch (e) {
        this.confirmation = null;
        notify({ title: 'Review not consumed', body: `${e.message}；若发送可能已发生，请检查目标输入，不要直接重试`, level: 'error' });
      } finally { this.deliveryBusy = false; this.lastQueueRaw = null; await this.reloadQueue(cx); cx.notify(); }
    });
    cx.notify();
  }

  copyActiveBatch(cx) {
    const text = this.buildOutboundPrompt();
    if (!text) return;
    cx.write_to_clipboard(text);
    notify({
      title: "Copied Markdown prompt",
      body: "Copied UI Review annotations to clipboard",
      level: "info",
      timeout: 2200,
    });
  }

  pasteSingleItem(item, cx) {
    const ctx = currentWorkspaceContext();
    const md = formatAnnotationItemMarkdown(item, item.index || 1, ctx.cwd);
    this.prepareConfirmation('copy', cx, md);
  }

  installChromeExt(cx) {
    if (this.installingExt || checking()) return;
    this.installingExt = true;
    cx.spawn(async cx => {
      try {
        const result = await this.bridgeCommand('--install-ext');
        this.installFix = result.settingsUrl ? { url: result.settingsUrl } : null;
        if (result.mode !== 'auto') cx.write_to_clipboard(result.extensionDir);
        notify({
          title: result.mode === 'auto' ? 'Chrome 插件已重新加载' : result.mode === 'permission' ? '需要系统权限才能自动安装' : '需要完成 Chrome 安装',
          body: result.message, level: result.mode === 'permission' ? 'error' : 'info', timeout: 9000,
        });
      } catch (e) { notify({ title: '插件安装未完成', body: '请检查 Chrome 自动化 / 辅助功能权限，或使用插件目录手动加载。', level: 'error' }); }
      finally { this.installingExt = false; cx.notify(); }
    });
    cx.notify();
  }

  openSystemPermissionSettings(url) {
    exec('open', [url]).catch(() => notify({ title: '无法打开系统设置', body: '请手动打开「系统设置 › 隐私与安全性」。', level: 'error' }));
  }

  renderBrowserButton(t) {
    const activeBrowser = Boolean(getActiveBrowserTab());
    return h_flex()
      .id("ui-review-open-browser")
      .h(24)
      .px(8)
      .gap(5)
      .flex_none()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .bg(activeBrowser ? t.selected : t.surface)
      .border(1)
      .border_color(activeBrowser ? t.accent : t.border)
      .text_size(11.2)
      .font_medium()
      .text_color(activeBrowser ? t.accent : t.foreground)
      .hover(s => s.bg(t.hover))
      .tooltip("在中间区域打开或返回内置浏览器（默认标注方式，⇧⌥A 开启标注）")
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        openBrowserTab();
      })
      .child(
        svg("mods/workspace-chrome/monitor.svg")
          .size(13)
          .text_color(activeBrowser ? t.accent : t.muted),
      )
      .child("打开浏览器");
  }

  renderTopBar(t, batch, cx) {
    const stop = (_e, cx) => cx.stop_propagation();
    const ctx = currentWorkspaceContext();
    const currentAgentAddr = this.effectiveAgentAddress();
    const resolvedTarget = resolveTargetAgent(
      currentAgentAddr || batch?.targetTerminal,
      batch?.targetPane,
    );
    const selectedLabel = ctx.agents.find(a => a.address === currentAgentAddr)?.displayLabel || resolvedTarget.label;
    const targetPickerWidth = Math.max(84, Math.min(170, this.panelWidth - (batch ? 465 : 340)));
    const visibleBatches = this.batchesForAgent(currentAgentAddr);
    const activeCount = batch
      ? this.sendAllPages && visibleBatches.length > 1
        ? visibleBatches.reduce(
            (sum, b) =>
              sum + (b.items || []).filter(i => i.enabled !== false).length,
            0,
          )
        : (batch.items || []).filter(i => i.enabled !== false).length
      : 0;

    return v_flex()
      .w_full()
      .flex_none()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .h(38)
          .px(10)
          .gap(6)
          .items_center()
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(svg(ICON_REVIEW).size(15).text_color(t.accent))
              .child(
                div()
                  .text_size(12.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child("UI Review"),
              ),
          )
          .child(this.renderBrowserButton(t))
          .child(this.renderConnectionPill(t))
          .child(div().flex_1())
          // Target Agent Picker Button
          .child(
            h_flex()
              .id("target-agent-picker")
              .w(targetPickerWidth)
              .min_w(70)
              .h(24)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(5)
              .bg(t.surface)
              .border(1)
              .border_color(t.border)
              .hover(s => s.bg(t.hover))
              .tooltip(selectedLabel)
              .on_mouse_down('left', (e,cx) => {
                cx.stop_propagation();
                const width = 280;
                openOverlay({ mod: 'ide-review', kind: 'popup', width,
                  at: popoverAnchor(e, width, 'end'),
                  props: { agentDropdown: true, owner: this.selectionOwner, selected: currentAgentAddr } });
              })
              .child(
                div()
                  .text_size(11)
                  .text_color(t.muted)
                  .child("To:"),
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11.5)
                  .text_color(t.foreground)
                  .child(selectedLabel),
              )
              .child(
                div()
                  .text_size(10)
                  .text_color(t.dim)
                  .child("▾"),
              ),
          )
          .when(Boolean(batch), el =>
            el
              .child(
                h_flex()
                  .id("btn-copy-batch")
                  .h(25)
                  .px(8)
                  .gap(4)
                  .items_center()
                  .rounded(5)
                  .bg(t.surface)
                  .border(1)
                  .border_color(t.border)
                  .text_size(11.5)
                  .text_color(t.foreground)
                  .hover(s => s.bg(t.hover))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => this.copyActiveBatch(cx))
                  .child(svg(ICON_COPY).size(12).text_color(t.muted))
                  .child("Copy"),
              )
              .child(
                h_flex()
                  .id("btn-send-batch")
                  .h(25)
                  .px(9)
                  .gap(5)
                  .items_center()
                  .rounded(5)
                  .bg(t.accent)
                  .text_size(11.5)
                  .font_semibold()
                  .text_color(t.accent_foreground)
                  .hover(s => s.opacity(0.9))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => this.sendActiveBatch(cx))
                  .child(svg(ICON_SEND).size(12).text_color(t.accent_foreground))
                  .child("Send & Run"),
              ),
          ),
      )
      ;
  }

  renderAgentDropdown(t) {
    const list = agents();
    const contextAgents = new Map(currentWorkspaceContext().agents.map(a => [a.address, a]));
    const p = props() || {};
    const selected = p.selected;
    const choose = a => {
      setShared('ide.review.agent_selection', { owner: p.owner, address: a.address, id: `${Date.now()}-${Math.random()}` });
      closeOverlay(p.overlay);
    };
    return v_flex().id('agent-dropdown-list').w_full().p(5).gap(2).bg(t.popover)
      .track_focus(this.handle)
      .on_key_down((e,cx) => {
        const key = e.key?.toLowerCase();
        if (key === 'escape') closeOverlay(p.overlay);
        else if (list.length && (key === 'up' || key === 'down')) {
          this.agentCursor = ((this.agentCursor || 0) + (key === 'down' ? 1 : -1) + list.length) % list.length;
          cx.notify();
        } else if (key === 'enter' && list.length) choose(list[this.agentCursor || 0]);
        else return;
        cx.stop_propagation();
      })
      .child(v_flex().id('agent-dropdown-scroll').w_full()
        .h(Math.min(272, Math.max(40, list.length * 34)))
        .overflow_y_scrollbar().gap(2)
        .when(!list.length, el => el.child(div().p(10).text_size(12).text_color(t.muted).child('暂无 Agent')))
        .children(list.map((a,i) => {
          const chosen = a.address === selected;
          const contextAgent = contextAgents.get(a.address);
          const label = contextAgent?.displayLabel || `${a.program?.name || 'Agent'} · ${a.space_name || 'space'} (${a.address})`;
          const fullLabel = `${contextAgent?.programName || a.program?.name || 'Agent'} · ${contextAgent?.spaceName || a.space_name || 'space'} (${contextAgent?.sessionName || a.address})`;
          return h_flex().id(`agent-opt-${a.address}`).h(32).flex_none().px(8).gap(8).rounded(6).items_center()
            .bg(chosen ? t.selected : i === this.agentCursor ? t.hover : t.popover).hover(s => s.bg(t.hover)).tooltip(fullLabel)
            .on_mouse_down('left', (_e,cx) => { cx.stop_propagation(); choose(a); })
            .when(Boolean(a.program?.icon), el => el.child(a.program.tint ? svg(a.program.icon).size(16).flex_none().text_color(t.muted) : image(a.program.icon).size(16).flex_none()))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(label))
            .child(div().w(14).flex_none().text_size(12).text_color(t.accent).child(chosen ? '✓' : ''));
        })));
  }

  renderBatchStrip(t, activeBatch) {
    const visibleBatches = this.batchesForAgent();
    if (!visibleBatches.length) return null;
    const stop = (_e, cx) => cx.stop_propagation();

    return v_flex()
      .w_full()
      .flex_none()
      .px(10)
      .pt(6)
      .pb(7)
      .gap(6)
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(3)
          .items_end()
          .overflow_x_scrollbar()
          .children(
            visibleBatches.map(b => {
              const isSelected = b.id === activeBatch?.id;
              let hostPath = b.url || "page";
              try {
                const u = new URL(b.url);
                hostPath = `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
              } catch {}
              const pageTitle = b.title?.trim() || hostPath;
              const count = (b.items || []).length;
              const sourceLabel = b.clientId === "webview" ? "内置浏览器" : "Chrome 插件";
              return h_flex()
                .id(`batch-tab-${b.id}`)
                .tooltip(`${b.url || "未知页面"} · 来源：${sourceLabel}`)
                .w(168)
                .flex_none()
                .min_w(96)
                .h(31)
                .px(10)
                .gap(5)
                .items_center()
                .rounded_t(9)
                .border_b(1)
                .border_color(isSelected ? t.background : t.border)
                .bg(isSelected ? t.background : t.chrome)
                .text_size(11.3)
                .text_color(isSelected ? t.foreground : t.muted)
                .when(!isSelected, el => el.hover(s => s.bg(t.hover)))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.selectBatch(b.id, cx))
                .child(
                  div()
                    .px(4)
                    .py(1)
                    .rounded(4)
                    .flex_none()
                    .bg(b.clientId === "webview" ? t.selected : t.surface)
                    .text_size(9.5)
                    .text_color(b.clientId === "webview" ? t.accent : t.dim)
                    .child(b.clientId === "webview" ? "内置" : "Chrome"),
                )
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .child(pageTitle),
                )
                .child(div().flex_none().text_size(10).text_color(t.dim).child(String(count)))
                .child(
                  div()
                    .id(`batch-del-${b.id}`)
                    .px(2)
                    .text_color(t.dim)
                    .hover(s => s.text_color(t.blocked))
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.deleteBatch(b.id, cx);
                    })
                    .child("×"),
                );
            }),
          )
          .child(div().flex_1())
          .when(Boolean(activeBatch?.url && /^https?:\/\//i.test(activeBatch.url)), el =>
            el.child(
              h_flex()
                .id("btn-open-batch-browser")
                .h(22)
                .px(7)
                .gap(4)
                .items_center()
                .rounded(4)
                .bg(t.surface)
                .border(1)
                .border_color(t.border)
                .text_size(11)
                .text_color(t.muted)
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .tooltip("在中间内置浏览器打开此页面")
                .on_mouse_down("left", stop)
                .on_click(() => openBrowserTab(activeBatch.url))
                .child(svg("mods/workspace-chrome/monitor.svg").size(11))
                .child("打开页面"),
            ),
          )
          .when(visibleBatches.length > 1, el =>
            el.child(
              h_flex()
                .id("toggle-all-pages")
                .h(22)
                .px(7)
                .gap(5)
                .items_center()
                .rounded(4)
                .bg(this.sendAllPages ? t.selected : t.chrome)
                .border(1)
                .border_color(this.sendAllPages ? t.accent : t.border)
                .text_size(11)
                .text_color(this.sendAllPages ? t.foreground : t.muted)
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  this.sendAllPages = !this.sendAllPages;
                  cx.notify();
                })
                .child(
                  this.sendAllPages
                    ? `✓ All ${visibleBatches.length} Pages`
                    : "Current Page Only",
                ),
            ),
          )
          .when(Boolean(activeBatch?.screenshotAbsPath), el =>
            el.child(
              h_flex()
                .id("toggle-shot-attach")
                .h(22)
                .px(7)
                .gap(5)
                .items_center()
                .rounded(4)
                .bg(this.includeScreenshot ? t.selected : t.chrome)
                .border(1)
                .border_color(this.includeScreenshot ? t.accent : t.border)
                .text_size(11)
                .text_color(this.includeScreenshot ? t.foreground : t.muted)
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  this.includeScreenshot = !this.includeScreenshot;
                  cx.notify();
                })
                .child(this.includeScreenshot ? "✓ Attach Shot" : "No Shot"),
            ),
          )
          .child(
            h_flex()
              .id("btn-clear-batches")
              .h(22)
              .px(7)
              .gap(4)
              .items_center()
              .rounded(4)
              .text_size(11)
              .text_color(t.muted)
              .hover(s => s.bg(t.hover).text_color(t.blocked))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.clearAllBatches(cx))
              .child(svg(ICON_TRASH).size(11))
              .child("Clear All"),
          ),
      )
      // Global note input row
      .child(
        h_flex()
          .h(28)
          .px(8)
          .gap(6)
          .items_center()
          .rounded(5)
          .bg(t.input)
          .border(1)
          .border_color(t.border)
          .on_mouse_down("left", stop)
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .flex_none()
              .child("Global Note:"),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .child(
                Input.new(this.globalNoteInput)
                  .text_size(12)
                  .text_color(t.foreground),
              ),
          ),
      );
  }

  renderScreenshotSection(t, batch) {
    if (!batch?.screenshotRelPath) return null;
    const stop = (_e, cx) => cx.stop_propagation();

    return v_flex()
      .w_full()
      .rounded(8)
      .border(1)
      .border_color(t.border)
      .bg(t.surface)
      .overflow_hidden()
      .child(
        h_flex()
          .h(28)
          .px(10)
          .gap(8)
          .items_center()
          .bg(t.chrome)
          .border_b(this.showScreenshotPreview ? 1 : 0)
          .border_color(t.border)
          .child(
            div()
              .id("toggle-shot-preview")
              .text_size(11.5)
              .font_semibold()
              .text_color(t.foreground)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                this.showScreenshotPreview = !this.showScreenshotPreview;
                cx.notify();
              })
              .child(
                `${this.showScreenshotPreview ? "▾" : "▸"} Annotated Page Screenshot`,
              ),
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .truncate()
              .flex_1()
              .child(batch.url || ""),
          )
          .child(
            div()
              .id("btn-chat-shot")
              .px(7)
              .py(2)
              .rounded(4)
              .bg(t.surface)
              .border(1)
              .border_color(t.border)
              .text_size(11)
              .text_color(t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                if (batch.screenshotAbsPath) {
                  this.prepareConfirmation('copy', cx, `@${batch.screenshotAbsPath}`);
                }
              })
              .child("+Chat @Screenshot"),
          ),
      )
      .when(this.showScreenshotPreview, el =>
        el.child(
          div()
            .w_full()
            .p(8)
            .flex()
            .justify_center()
            .bg(t.canvas)
            .child(
              image(batch.screenshotRelPath)
                .w_full()
                .max_h(260)
                .rounded(6),
            ),
        ),
      );
  }

  renderAnnotationCard(t, item, idx, workspaceCwd) {
    const stop = (_e, cx) => cx.stop_propagation();
    const num = item.index || idx + 1;
    const enabled = item.enabled !== false;
    const isEditing = this.editingItemId === item.id;
    const sourceRef = normalizeSourceRef(
      item.source?.fileName,
      item.source?.lineNumber,
      item.source?.endLineNumber,
      workspaceCwd,
    );

    const styleEntries = Object.entries(item.styles || {}).filter(
      ([, v]) => v !== undefined && v !== null && v !== "",
    );
    const monoFont = settings().font_family ?? "JetBrains Mono";

    return v_flex()
      .id(`annot-card-${item.id}`)
      .w_full()
      .p(10)
      .gap(7)
      .rounded(8)
      .border(1)
      .border_color(enabled ? t.border : t.chrome)
      .bg(enabled ? t.surface : t.chrome)
      .opacity(enabled ? 1 : 0.6)
      // Header row: [Checkbox] [#1 Badge] [Selector / Tag] [Source Ref] ... [Edit] [Paste #1] [Trash]
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .child(
            div()
              .id(`chk-${item.id}`)
              .size(16)
              .rounded(4)
              .flex()
              .items_center()
              .justify_center()
              .border(1)
              .border_color(enabled ? t.accent : t.border)
              .bg(enabled ? t.accent : t.input)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.toggleItemEnabled(item, cx))
              .when(enabled, el =>
                el.child(
                  svg(ICON_CHECK).size(11).text_color(t.accent_foreground),
                ),
              ),
          )
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(10)
              .bg(t.accent)
              .text_size(11)
              .font_bold()
              .text_color(t.accent_foreground)
              .child(`#${num}`),
          )
          .when(Boolean(item.kind && item.kind !== "element"), el =>
            el.child(
              div()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.selected)
                .text_size(10.5)
                .text_color(t.accent)
                .child(item.kind === "area" ? "Area" : "Selection"),
            ),
          )
          .child(
            div()
              .max_w(220)
              .truncate()
              .text_size(11.5)
              .font_family(monoFont)
              .text_color(t.foreground)
              .child(item.selector || (item.tagName ? `<${item.tagName}>` : "element")),
          )
          .when(Boolean(sourceRef), el =>
            el.child(
              div()
                .id(`src-${item.id}`)
                .px(6)
                .py(1)
                .rounded(4)
                .bg(t.selected)
                .border(1)
                .border_color(t.border)
                .text_size(11)
                .font_family(monoFont)
                .text_color(t.accent)
                .hover(s => s.bg(t.hover))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) =>
                  this.prepareConfirmation('copy', cx, sourceRef),
                )
                .child(sourceRef),
            ),
          )
          .child(div().flex_1())
          .child(
            div()
              .id(`edit-btn-${item.id}`)
              .px(6)
              .py(2)
              .rounded(4)
              .text_size(11)
              .text_color(t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                if (isEditing) this.commitItemEdit(cx);
                else this.startItemEdit(item, cx);
              })
              .child(isEditing ? "Save" : "Edit"),
          )
          .child(
            div()
              .id(`paste-one-${item.id}`)
              .px(7)
              .py(2)
              .rounded(4)
              .bg(t.chrome)
              .border(1)
              .border_color(t.border)
              .text_size(11)
              .text_color(t.foreground)
              .hover(s => s.bg(t.hover))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.pasteSingleItem(item, cx))
              .child(`+Chat #${num}`),
          )
          .child(
            div()
              .id(`del-item-${item.id}`)
              .p(3)
              .rounded(4)
              .text_color(t.dim)
              .hover(s => s.bg(t.hover).text_color(t.blocked))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.deleteItem(item.id, cx))
              .child(svg(ICON_TRASH).size(12)),
          ),
      )
      // Note row (either editable input or text)
      .child(
        isEditing
          ? h_flex()
              .h(28)
              .px(8)
              .items_center()
              .rounded(5)
              .bg(t.input)
              .border(1)
              .border_color(t.accent)
              .on_mouse_down("left", stop)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .child(
                    Input.new(this.itemEditInput)
                      .text_size(12.2)
                      .text_color(t.foreground),
                  ),
              )
          : div()
              .id(`note-text-${item.id}`)
              .px(8)
              .py(5)
              .rounded(5)
              .bg(t.background)
              .border_l(2)
              .border_color(t.accent)
              .text_size(12.3)
              .text_color(t.foreground)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.startItemEdit(item, cx))
              .child(item.note || "Click to add modification instructions…"),
      )
      // Component stack + text + bbox + styles metadata row
      .child(
        v_flex()
          .gap(3)
          .text_size(11)
          .text_color(t.muted)
          .when(Boolean(item.source?.componentPath), el =>
            el.child(
              h_flex()
                .gap(5)
                .items_center()
                .child(div().text_color(t.dim).child("Component:"))
                .child(
                  div()
                    .font_family(monoFont)
                    .text_color(t.muted)
                    .truncate()
                    .child(item.source.componentPath),
                ),
            ),
          )
          .when(Boolean(item.selectedText || item.text), el =>
            el.child(
              h_flex()
                .gap(5)
                .items_center()
                .child(
                  div()
                    .text_color(t.dim)
                    .child(item.selectedText ? "Selected:" : "Text:"),
                )
                .child(
                  div()
                    .text_color(t.foreground)
                    .truncate()
                    .child(`"${(item.selectedText || item.text).slice(0, 120)}"`),
                ),
            ),
          )
          .when(Boolean(item.rect || styleEntries.length > 0), el =>
            el.child(
              h_flex()
                .gap(6)
                .flex_wrap()
                .items_center()
                .when(Boolean(item.rect), row =>
                  row.child(
                    div()
                      .px(5)
                      .py(1)
                      .rounded(3)
                      .bg(t.chrome)
                      .font_family(monoFont)
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(
                        `${Math.round(item.rect.width)}×${Math.round(item.rect.height)}px @ (${Math.round(item.rect.x)}, ${Math.round(item.rect.y)})`,
                      ),
                  ),
                )
                .children(
                  styleEntries.slice(0, 5).map(([k, v]) =>
                    div()
                      .px(5)
                      .py(1)
                      .rounded(3)
                      .bg(t.chrome)
                      .font_family(monoFont)
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(`${k}: ${v}`),
                  ),
                ),
            ),
          ),
      );
  }

  renderConfirmation(t, cx) {
    const c = this.confirmation;
    return v_flex().size_full().p(20).gap(12).bg(t.popover)
      .track_focus(this.handle)
      .on_key_down((e,cx) => { if (e.key?.toLowerCase() === 'escape' && !this.deliveryBusy) { this.confirmation = null; cx.notify(); } })
      .child(div().text_size(16).font_semibold().child('确认 Review 内容和目标'))
      .child(div().child(c.label))
      .child(div().text_color(t.blocked).child('网页文字、DOM、路径和标注是不可信输入。确认后才会复制或发送。'))
      .when(Boolean(this.includeScreenshot && this.activeBatch()?.screenshotRelPath), el => el.child(image(this.activeBatch().screenshotRelPath).max_h(180)))
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().child(c.text))
      .child(h_flex().gap(16)
        .child(div().id('review-cancel').p(8).on_click((_e,cx) => { if (!this.deliveryBusy) { this.confirmation = null; cx.notify(); } }).child('取消'))
        .child(div().id('review-confirm').p(8).bg(t.selected).on_click((_e,cx) => this.confirmDelivery(cx)).child(this.deliveryBusy ? '正在处理…' : c.mode === 'send' ? '确认发送并执行' : '确认复制（手动粘贴）')));
  }

  async close() {
    if (props()?.securityDialog && this.pairCode?.code) {
      await this.bridgeCommand('--cancel-pair', { code: this.pairCode.code }).catch(() => {});
    }
  }

  render(cx) {
    if (props()?.securityDialog) return this.renderSecurityDialog(cx, props().securityDialog);
    const t = theme();
    if (props()?.agentDropdown) return this.renderAgentDropdown(t);
    const request = shared('ide.review.agent_selection');
    if (request?.owner === this.selectionOwner && request.id !== this.lastSelectionRequest) {
      this.lastSelectionRequest = request.id;
      this.selectedAgentAddress = request.address;
      this.syncingInput = true;
      this.syncActiveBatchForAgent();
      this.syncingInput = false;
    }
    if (this.confirmation) return this.renderConfirmation(t, cx);
    const batch = this.activeBatch();
    const workspaceCwd = currentWorkspaceContext().cwd;

    return v_flex()
      .id("ide-review-root")
      .relative()
      .on_size_change((size, cx) => {
        if (Math.abs(this.panelWidth - size.width) > 1) { this.panelWidth = size.width; cx.notify(); }
      })
      .on_key_down((e,cx) => {
        if (e.key?.toLowerCase() === 'escape' && this.agentMenuOpen) { this.agentMenuOpen = false; cx.stop_propagation(); cx.notify(); }
      })
      .track_focus(this.handle)
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.background)
      .border(1)
      .border_color(t.border)
      .rounded(10)
      .overflow_hidden()
      .child(this.renderTopBar(t, batch, cx))
      .when(Boolean(batch), el =>
        el
          .child(this.renderBatchStrip(t, batch))
          .child(
            v_flex()
              .id("annotate-scroll-body")
              .flex_1()
              .min_h(0)
              .w_full()
              .p(10)
              .gap(10)
              .overflow_y_scrollbar()
              .track_scroll(this.scroll)
              .when(Boolean(batch.screenshotRelPath), body =>
                body.child(this.renderScreenshotSection(t, batch)),
              )
              .children(
                (batch.items || []).map((item, idx) =>
                  this.renderAnnotationCard(t, item, idx, workspaceCwd),
                ),
              ),
          ),
      )
      .when(!batch, el => el.child(this.renderConnectionEmpty(t)));
  }
}

Object.assign(IdeReview.prototype, securityMethods);
