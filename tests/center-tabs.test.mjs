// Center-stage tabs, double-click routing in ide-files, centerPreview loading, and shared-copy parity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const filesMain = read('../mods/ide-files/main.js');
const centerSrc = read('../shared/ide-center.js');
const layout = JSON.parse(read('../layouts/ide-main.json'));

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

test('ide-main layout wires center-stage with terminal, centerPreview ide-files, and ide-browser', () => {
  const stage = find(layout, 'center-stage');
  assert.equal(stage?.type, 'stack');
  assert.equal(stage.active, 'center-terminal');
  const fileBlock = stage.children.find(n => n.id === 'center-file');
  const browserBlock = stage.children.find(n => n.id === 'center-browser');
  assert.deepEqual(fileBlock?.content, { mod: 'ide-files', props: { centerPreview: true } });
  assert.deepEqual(browserBlock?.content, { mod: 'ide-browser' });
});

test('shared modules are identically synced into every consuming mod', () => {
  for (const mod of ['ide-tabs', 'ide-files', 'ide-browser', 'ide-review']) {
    assert.equal(read(`../mods/${mod}/ide-center.js`), centerSrc, `${mod}/ide-center.js must match shared/`);
  }
  assert.equal(read('../mods/ide-browser/ide-webview-client.js'), read('../shared/ide-webview-client.js'));
  assert.equal(read('../mods/ide-browser/webview-launcher.mjs'), read('../shared/webview-launcher.mjs'));
});

test('ide-center manages per-space file, browser, and HTML preview tabs independently', () => {
  const store = new Map();
  const layoutCalls = [];
  let currentSpace = 'sp-1';
  const code = centerSrc
    .replace(/^import .*;\n/gm, '')
    .replace(/export function /g, 'function ');
  const api = vm.runInNewContext(
    `${code}\n({ activeSpaceId, getCenterState, openWorkspaceFileTab, openBrowserTab, focusContentTab, closeContentTab, closeActiveCenterTab, showCenterTerminal, browserTabTitle })`,
    {
      spaces: () => [{ id: 'sp-1', active: currentSpace === 'sp-1' }, { id: 'sp-2', active: currentSpace === 'sp-2' }],
      shared: key => store.get(key),
      setShared: (key, val) => store.set(key, val),
      run: (cmd, args) => layoutCalls.push([cmd, args]),
    },
  );

  // Open a normal file tab, a general browser tab, and an isolated HTML preview tab in sp-1.
  const fTab = api.openWorkspaceFileTab({ root: '/repo', path: 'src/app.ts', machine: null, agentCwd: '/repo' });
  assert.equal(api.getCenterState().centerView, 'file');
  assert.equal(layoutCalls.at(-1)[1].child, 'center-file');

  const webTab = api.openBrowserTab('http://localhost:3000');
  assert.equal(api.getCenterState().centerView, 'browser');
  assert.equal(layoutCalls.at(-1)[1].child, 'center-browser');

  const htmlTab = api.openBrowserTab('', { root: '/repo', path: 'docs/report.html', machine: null });
  assert.notEqual(htmlTab.id, webTab.id, 'HTML preview tab does not overwrite general browser review tab');
  assert.equal(api.getCenterState().contentTabs.length, 3);
  assert.equal(api.browserTabTitle(htmlTab, null), 'report.html');
  assert.equal(api.browserTabTitle(webTab, { key: webTab.id, title: 'My App', url: 'http://localhost:3000' }), 'My App');

  // Switch space -> clean independent terminal state.
  currentSpace = 'sp-2';
  assert.equal(api.getCenterState().centerView, 'terminal');
  assert.equal(api.closeActiveCenterTab(), false, 'Cmd+W falls through to native terminal close');

  // Back to sp-1 -> close active HTML tab falls back to adjacent tab, then eventually terminal.
  currentSpace = 'sp-1';
  assert.equal(api.closeActiveCenterTab(), true);
  assert.equal(api.getCenterState().contentTabs.length, 2);
  api.closeContentTab(webTab.id);
  api.closeContentTab(fTab.id);
  assert.equal(api.getCenterState().centerView, 'terminal');
  assert.equal(layoutCalls.at(-1)[1].child, 'center-terminal');
});

test('ide-files single-click shows source, double-click opens file or HTML webview in center stage', async () => {
  const source = filesMain.slice(
    filesMain.indexOf('  collapsePreviewPane('),
    filesMain.indexOf('  renderWorktreeDropdownMenu('),
  );
  const calls = [];
  const resizes = [];
  const element = () => new Proxy({}, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      return (...args) => {
        if (prop === 'when' && args[0]) args[1](receiver);
        if (prop === 'on_mouse_down' || prop === 'on_mouse_up') target[`${prop}:${args[0]}`] = args[1];
        return receiver;
      };
    },
  });
  let panelPx = 680;
  const view = vm.runInNewContext(`new (class { ${source} })()`, {
    h_flex: element, div: element, svg: element, TOTAL: 5000, RIGHT_SIDEBAR_WIDTH: 260,
    GIT_COLOR: {}, GIT_DOT_COLOR: {}, ICON_PREFIX: '',
    formatRef: path => path, getFileIcon: () => ({ svg: 'x.svg', color: '#fff' }),
    findLayoutNode: () => ({ id: 'panel', size: { px: panelPx } }),
    layout: () => ({}),
    shared: () => null,
    setShared: () => {},
    run: (cmd, args) => { if (cmd === 'layout.resize') { panelPx = args.px; resizes.push(args.px); } },
    openBrowserTab: (_url, file) => calls.push(['browser', file.path, file.machine, file.root]),
    openWorkspaceFileTab: file => calls.push(['file', file.path, file.machine, file.root]),
    pasteIntoTerminal: path => calls.push(['drag', path]),
  });
  Object.assign(view, {
    root: '/ws', on: null, agentCwd: '/ws', previewCollapsed: false, savedPanelWidth: null, pendingRestoreSeq: 0,
    entries: new Map([['', [{ name: 'Demo.HTML' }, { name: 'notes.md' }, { name: 'dir.html', dir: true }]]]),
    folders: new Set(), marks: {}, folderMarks: {}, branches: {},
    isIgnored: () => false, refPath: path => path, handle: { focus() {} }, rememberTarget() {}, addRecentFile() {},
    show: path => calls.push(['source', path]), toggle: path => calls.push(['folder', path]),
  });
  const rows = view.rows('', 0, [], {});
  const pendingSleeps = [];
  const spawned = [];
  const cx = {
    stop_propagation() {},
    notify() {},
    spawn(fn) {
      let wake;
      pendingSleeps.push(() => wake?.());
      spawned.push(fn({ sleep: () => new Promise(r => { wake = r; }), notify() {} }));
    },
  };
  const flushSpawns = async () => {
    pendingSleeps.splice(0).forEach(fn => fn());
    await Promise.all(spawned.splice(0));
  };
  const click = (row, count, move = 0) => {
    row['on_mouse_down:left']({ click_count: count, position: { x: 0, y: 0 } }, cx);
    view.drag.moved = move > 8;
    row['on_mouse_up:left']({ position: { x: move, y: 0 } }, cx);
  };

  // Expanded: single click shows source immediately; double click opens center HTML tab & collapses preview pane.
  click(rows[0], 1);
  click(rows[0], 2);
  assert.equal(view.previewCollapsed, true);
  assert.deepEqual(resizes, [260]);

  // Collapsed: double-clicking another file (click 1 followed quickly by click 2) cancels restore and stays collapsed!
  click(rows[1], 1);
  click(rows[1], 2);
  await flushSpawns();
  assert.equal(view.previewCollapsed, true);
  assert.deepEqual(resizes, [260]);

  // Collapsed: single-clicking a file without a 2nd click restores the previous panel width (680px) & shows source!
  click(rows[1], 1);
  await flushSpawns();
  assert.equal(view.previewCollapsed, false);
  assert.deepEqual(resizes, [260, 680]);

  click(rows[2], 2);
  click(rows[0], 2, 40);

  assert.deepEqual(calls, [
    ['source', 'Demo.HTML'],
    ['browser', 'Demo.HTML', null, '/ws'],
    ['file', 'notes.md', null, '/ws'],
    ['source', 'notes.md'],
    ['folder', 'dir.html'],
    ['drag', 'Demo.HTML'],
  ]);
});

test('centerPreview viewer loads only the latest active file tab with its original root and machine', async () => {
  const source = filesMain.slice(filesMain.indexOf('  activeFileTab()'), filesMain.indexOf('  render(cx) {'));
  let active = null;
  const view = vm.runInNewContext(`new (class { ${source} })()`, {
    getActiveFileTab: () => active,
  });
  const tasks = [], loads = [];
  view.show = path => loads.push([path, view.root, view.on, view.agentCwd]);
  const cx = { notify() {}, spawn: fn => tasks.push(fn) };
  const tab = (id, root, machine) => ({
    id, kind: 'file', openRequest: 1,
    file: { path: 'README.md', root, machine, agentCwd: '/cwd' },
  });
  const select = next => {
    active = next;
    view.syncCenterFile(next, next.id, cx);
  };
  select(tab('t1', '/old', null));
  select(tab('t2', '/remote/repo', 'devbox'));
  for (const task of tasks) await task(cx);
  assert.deepEqual(loads, [['README.md', '/remote/repo', 'devbox', '/cwd']]);
});
