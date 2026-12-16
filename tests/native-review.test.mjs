// Native WebView review routes, coexistence with Chrome pairing, dual-mode UI, and Swift shortcut checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { spawn, execFileSync } from 'node:child_process';

const EXT = 'gmgfppipckmjcfgfhlcokjpjmmobbopn';
const bridge = new URL('../mods/ide-review/bridge.mjs', import.meta.url);
const swift = fs.readFileSync(new URL('../webview/main.swift', import.meta.url), 'utf8');
const reviewMain = fs.readFileSync(new URL('../mods/ide-review/main.js', import.meta.url), 'utf8');
const securityUi = fs.readFileSync(new URL('../mods/ide-review/security-ui.js', import.meta.url), 'utf8');
const connState = fs.readFileSync(new URL('../mods/ide-review/connection-state.js', import.meta.url), 'utf8');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-native-bridge-'));
  const probe = http.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise(r => probe.close(r));
  const child = spawn(process.execPath, [bridge.pathname, '--serve', '--app-home', home], {
    env: { ...process.env, HERDR_ANNOTATE_PORT: String(port) }, stdio: 'ignore',
  });
  t.after(() => { child.kill(); fs.rmSync(home, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const request = (route, body, token, origin) => fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(base + '/api/ping');
      const auth = JSON.parse(fs.readFileSync(path.join(home, 'data/annotations/security/credentials.json')));
      return { home, base, port, auth, request };
    } catch {}
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Bridge did not start');
}

test('native webview routes enforce capability isolation, allow local HTML files, and coexist with Chrome pairing', async t => {
  const { auth, request } = await fixture(t);
  assert.match(auth.webview, /^[a-f0-9]{64}$/, 'webview capability secret is persisted');

  // Admin & unpaired tokens cannot hit /native/*; any Origin header is refused.
  assert.equal((await request('/native/status', undefined, auth.admin)).status, 401);
  assert.equal((await request('/native/status', undefined, auth.webview, 'https://evil.test')).status, 403);
  assert.equal((await request('/native/status', undefined, auth.webview)).status, 200);

  // Stage an annotation from embedded WebView on a local single-file HTML preview.
  const htmlUrl = 'file:///Users/dev/project/preview.html';
  const htmlStage = await request('/native/annotations', {
    action: 'stage',
    url: htmlUrl,
    title: 'Preview HTML',
    items: [{ note: 'Adjust card padding', selector: '.card' }],
    requestId: 'native_req_001',
  }, auth.webview);
  assert.equal(htmlStage.status, 200);

  // Non-HTML file URLs are still rejected!
  const passwdStage = await request('/native/annotations', {
    action: 'stage',
    url: 'file:///etc/passwd',
    items: [{ note: 'bad' }],
    requestId: 'native_req_002',
  }, auth.webview);
  assert.equal(passwdStage.status, 400);

  // /native/status restores the staged draft for that URL.
  const status = await (await request(`/native/status?url=${encodeURIComponent(htmlUrl)}`, undefined, auth.webview)).json();
  assert.equal(status.ok, true);
  assert.equal(status.draft.items.length, 1);
  assert.equal(status.draft.items[0].note, 'Adjust card padding');

  // Chrome extension pairing and staging coexist in the same Review queue!
  const { code } = await (await request('/admin/pair', {}, auth.admin)).json();
  const { token: chromeToken } = await (await request('/api/pair', { code, extensionId: EXT })).json();
  assert.equal((await request('/native/status', undefined, chromeToken)).status, 401, 'Chrome token cannot access /native/*');
  const chromeStage = await request('/api/annotations', {
    action: 'stage',
    url: 'http://localhost:5173/dashboard',
    title: 'Dashboard',
    items: [{ note: 'Align header', selector: 'header' }],
    requestId: 'chrome_req_001',
  }, chromeToken);
  assert.equal(chromeStage.status, 200);

  const queue = await (await request('/admin/queue', undefined, auth.admin)).json();
  assert.equal(queue.batches.length, 2);
  assert.deepEqual(
    queue.batches.map(b => b.clientId).sort(),
    [EXT, 'webview'],
  );
});

test('dual-mode Review UI defaults to embedded browser while keeping Chrome extension pairing accessible', () => {
  const { connectionLabel } = vm.runInNewContext(
    `${connState.replace(/export function /g, 'function ')}\n({ connectionLabel })`,
    {},
  );
  assert.equal(connectionLabel(false, {}), '服务未连接');
  assert.equal(connectionLabel(true, { installed: false, connected: false }), 'Chrome 插件');
  assert.equal(connectionLabel(true, { installed: true, connected: false }), 'Chrome 离线');
  assert.equal(connectionLabel(true, { installed: true, connected: true }), 'Chrome 已连接');

  assert.match(reviewMain, /id\("ui-review-open-browser"\)/);
  assert.match(reviewMain, /this\.renderBrowserButton\(t\)/);
  assert.match(reviewMain, /this\.renderConnectionPill\(t\)/);
  assert.match(securityUi, /'empty-open-browser'/);
  assert.match(securityUi, /'empty-connect'/);
});

test('webview helper is self-contained with zero Coop/Handoff references and isolated IdeReview world', () => {
  assert.doesNotMatch(swift, /coop|handoff|feishu/i);
  assert.match(swift, /WKContentWorld\.world\(name: "IdeReview"\)/);
  assert.match(swift, /reviewBtn\.action = #selector\(toggleReviewMode\)/);
  assert.match(swift, /addLocalMonitorForEvents\(matching: \.keyDown\)/);
  assert.match(swift, /exitIfParentDead/);
});

test('AppKit Shift+Option+A shortcut matches cleanly and rejects extra modifiers', { skip: process.platform !== 'darwin', timeout: 25000 }, () => {
  const start = swift.indexOf('    private static func isReviewShortcut(');
  assert.notEqual(start, -1);
  const method = swift.slice(start, swift.indexOf('\n    }', start) + 6).replace('private static', 'static');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-review-shortcut-'));
  try {
    const src = path.join(root, 'check.swift');
    fs.writeFileSync(src, `import Cocoa
struct Matcher {
${method}
}
func key(_ flags: NSEvent.ModifierFlags, _ letter: String) -> NSEvent {
    NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
        windowNumber: 0, context: nil, characters: "Å", charactersIgnoringModifiers: letter,
        isARepeat: false, keyCode: 0)!
}
precondition(Matcher.isReviewShortcut(key([.shift, .option], "A")))
precondition(Matcher.isReviewShortcut(key([.shift, .option, .capsLock], "a")))
precondition(!Matcher.isReviewShortcut(key([.shift, .option], "B")))
precondition(!Matcher.isReviewShortcut(key([.shift], "A")))
precondition(!Matcher.isReviewShortcut(key([.shift, .option, .command], "A")))
precondition(!Matcher.isReviewShortcut(key([.shift, .option, .control], "A")))
`);
    execFileSync('swift', [src], { timeout: 20000, stdio: 'pipe' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
