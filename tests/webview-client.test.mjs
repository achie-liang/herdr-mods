// Embedded browser surface geometry, HTML preview routing, cold start, and native Cmd+W closing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const browserSrc = read('../mods/ide-browser/main.js');
const clientSrc = read('../shared/ide-webview-client.js');
const layout = JSON.parse(read('../layouts/ide-main.json'));

function stripImports(src) {
  return src.replace(/^import[\s\S]*?from\s+["'][^"']+["'];\n/gm, '');
}

function browserFixture(readTextFile = async () => '<h1>remote</h1>') {
  const source = stripImports(browserSrc)
    .replace('export function browserInsets', 'function browserInsets')
    .replace('export default class', 'class');
  const calls = [];
  let target = null;
  let status = null;
  const result = vm.runInNewContext(`${source}\n({ view: new IdeBrowser(), browserInsets })`, {
    View: class {}, checking: () => true, readTextFile,
    getCenterState: () => ({ spaceId: 'sp1', centerView: target ? 'browser' : 'terminal', contentTabs: target ? [{ id: target.key, kind: 'browser' }] : [], contentTabId: target?.key || '' }),
    getWebViewStatus: async () => status,
    closeContentTab: (key, sid) => calls.push(['closeTab', key, sid]),
    showIdeWebView: async spec => { calls.push(['show', JSON.parse(JSON.stringify(spec))]); return { key: spec.key }; },
    hideIdeWebView: async (key, options) => calls.push(['hide', key, Boolean(options?.discard)]),
    updateIdeBrowserLayout: async (key, insets) => calls.push(['layout', key, insets]),
    setShared() {},
    shared: key => key === 'ide.center.state'
      ? { bySpace: { sp1: { contentTabs: target ? [{ id: target.key, kind: 'browser' }] : [] } } }
      : null,
  });
  const cx = { notify() {}, spawn: fn => { result.view.task = fn(cx); } };
  result.view.init(null, cx);
  result.view.snapshot = () => target;
  return {
    view: result.view,
    browserInsets: result.browserInsets,
    calls,
    cx,
    select: next => { target = next; },
    setStatus: next => { status = next; },
  };
}

const makeTarget = (openRequest, htmlFile, url = '', key = 'browser:sp1') => ({
  key, spaceId: 'sp1', url, htmlFile, openRequest,
  htmlRequest: htmlFile ? openRequest : undefined,
  identity: JSON.stringify([key, openRequest, url, htmlFile]),
  geometry: 'fixture', insets: { left: 277, right: 8, top: 50, bottom: 36 },
});

test('browserInsets aligns with ide-main sidebar, panel, padding, gap, and zoom', () => {
  const { browserInsets } = browserFixture();
  // Default ide-main: sidebar visible (268 + 1 divider), panel hidden, padding 8, tabs 42, status 28.
  assert.deepEqual({ ...browserInsets(layout, 1) }, { left: 277, right: 8, top: 50, bottom: 36 });

  // Panel shown (680 + 8 gap + 8 pad = 696), sidebar hidden (0 + 8 pad = 8), zoom 1.25.
  const custom = structuredClone(layout);
  custom.children[0].hidden = true;
  custom.children[1].children[1].children[1].hidden = false;
  assert.deepEqual({ ...browserInsets(custom, 1.25) }, {
    left: Math.round(8 * 1.25),
    right: Math.round((680 + 8 + 8) * 1.25),
    top: Math.round(50 * 1.25),
    bottom: Math.round(36 * 1.25),
  });
});

test('remote HTML previews send isolated HTML content while local HTML sends validated root+path', async () => {
  const reads = [];
  const { view, calls, cx, select } = browserFixture(async (p, { on }) => { reads.push([p, on]); return '<h1>remote</h1>'; });

  const web = makeTarget(1, null, 'http://localhost:3000', 'browser:sp1');
  select(web); view.sync(cx); await view.task;

  const remoteHtml = makeTarget(2, { root: '/remote', path: 'out/report.html', machine: 'devbox' }, '', 'browser:html:remote');
  select(remoteHtml); view.sync(cx); await view.task;
  assert.deepEqual(reads, [['/remote/out/report.html', 'devbox']]);
  assert.equal(calls.at(-1)[1].isolated, true);
  assert.deepEqual(calls.at(-1)[1].html_preview, { html: '<h1>remote</h1>', path: 'out/report.html' });

  const localHtml = makeTarget(3, { root: '/local/ws', path: 'preview #1.html', machine: null }, '', 'browser:html:local');
  select(localHtml); view.sync(cx); await view.task;
  assert.deepEqual(calls.at(-1)[1].html_preview, { root: '/local/ws', path: '/local/ws/preview #1.html' });
  assert.equal(reads.length, 1);
});

test('stale remote HTML read never opens WebView after switching tabs', async () => {
  let finish;
  const { view, calls, cx, select } = browserFixture(() => new Promise(resolve => { finish = resolve; }));
  const html = makeTarget(1, { root: '/remote', path: 'index.htm', machine: 'devbox' }, '', 'browser:html:1');
  select(html);
  const pending = view.reconcile(html, [], false, cx);
  select(null);
  finish('<p>late</p>');
  await pending;
  assert.deepEqual(calls, []);
});

test('native Cmd+W closes browser tab only when open_request matches current tab', async () => {
  const { view, calls, select, setStatus } = browserFixture();
  const tab = makeTarget(2, null, 'https://example.test');
  select(tab);
  view.presented = tab;

  // Stale open_request is ignored.
  setStatus({ key: tab.key, browser_tab_close: { key: tab.key, open_request: 1 } });
  await view.syncPageTitle();
  assert.deepEqual(calls, []);

  // Matching open_request closes the browser tab.
  setStatus({ key: tab.key, browser_tab_close: { key: tab.key, open_request: 2 } });
  await view.syncPageTitle();
  assert.deepEqual(calls, [['closeTab', tab.key, 'sp1']]);
});

test('webview client rejects foreign listeners, cold-starts via launcher, polls health boundedly, and drops stale show requests', async () => {
  const calls = [];
  let waits = 0;
  let ensured = false;
  const code = clientSrc.replace(/^import .*;\n/gm, '').replace(/export /g, '');
  const api = vm.runInNewContext(
    `${code}\n({ showIdeWebView, ensureWebViewHelperRunning, resetWebViewConfigCache })`,
    {
      appHome: () => '/fixture/herdr',
      exec: async (cmd, args) => {
        if (args[0].includes('webview-launcher.mjs')) {
          calls.push(args[1]);
          if (args[1] === '--ensure') ensured = true;
          return { code: 0, stdout: JSON.stringify({ ok: true, port: ensured ? 17516 : 17505, token: 'tok123' }) };
        }
        calls.push('bridge');
        return { code: 0, stdout: '{"ok":true}' };
      },
      fetch: async (url, options) => {
        assert.equal(options.headers.Authorization, 'Bearer tok123');
        const pathname = new URL(url).pathname;
        calls.push(pathname);
        // Before --ensure, simulate a foreign listener responding ok:true WITHOUT service:"ide-webview"
        if (!ensured && pathname === '/health') {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return {
          ok: pathname !== '/health' || waits >= 2,
          status: 200,
          json: async () => ({ ok: true, service: 'ide-webview' }),
        };
      },
    },
  );
  const cx = { sleep: async ms => { assert.equal(ms, 120); waits++; calls.push('sleep'); } };
  const result = await api.showIdeWebView({ key: 'browser:sp1' }, cx);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['bridge', '--config', '/health', '--ensure', 'sleep', '/health', 'sleep', '/health', '/show']);

  // Stale request never posts /show
  const stale = await api.showIdeWebView({ key: 'browser:sp1' }, cx, () => false);
  assert.equal(stale, null);
});
