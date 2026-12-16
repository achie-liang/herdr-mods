#!/usr/bin/env node
// Local CLI launcher for the self-contained ide-webview macOS companion helper.
// Discovers the exact host Herdr GUI PID, reads the local webview capability token,
// allocates a free loopback port, and ensures a matching ide-webview daemon is running.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';

const DEFAULT_WEBVIEW_PORT = Number(process.env.HERDR_WEBVIEW_PORT || 17515);
const DEFAULT_BRIDGE_PORT = Number(process.env.HERDR_ANNOTATE_PORT || 17501);
const HOST = '127.0.0.1';

function noLink(file) {
  let current = path.resolve(file);
  for (;;) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Symlinks are not allowed');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function atomicWriteJSON(file, data) {
  noLink(file);
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function ensureWebviewToken(home) {
  const secDir = path.join(home, 'data', 'annotations', 'security');
  noLink(secDir);
  fs.mkdirSync(secDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(secDir, 0o700);
  const authPath = path.join(secDir, 'credentials.json');
  noLink(authPath);
  let data = null;
  try { data = JSON.parse(fs.readFileSync(authPath, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!data || typeof data !== 'object') {
    data = {
      admin: randomBytes(32).toString('hex'),
      webview: randomBytes(32).toString('hex'),
      clients: [],
    };
    atomicWriteJSON(authPath, data);
  } else if (!data.webview) {
    data = { ...data, webview: randomBytes(32).toString('hex') };
    atomicWriteJSON(authPath, data);
  }
  fs.chmodSync(authPath, 0o600);
  return data.webview;
}

function runtimePath(home) {
  const dir = path.join(home, 'data', 'webview');
  noLink(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return path.join(dir, 'runtime.json');
}

function readRuntime(home) {
  try {
    const file = runtimePath(home);
    noLink(file);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function pidCommand(pid) {
  try {
    return execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1500,
    }).trim();
  } catch {
    return '';
  }
}

export function discoverHostPid(home, startPid = process.ppid) {
  // 1. Authoritative: the Herdr process listening on <HERDR_APP_HOME>/herdr-app.sock.
  if (home) {
    const sock = path.join(home, 'herdr-app.sock');
    if (fs.existsSync(sock)) {
      try {
        const out = execFileSync('/usr/sbin/lsof', ['-t', sock], {
          encoding: 'utf8',
          timeout: 2000,
        }).trim();
        const pids = out.split(/\s+/).map(Number).filter(n => Number.isInteger(n) && n > 1);
        const herdrPid = pids.find(p => /(?:^|\/)(?:Herdr|herdr-app)$/i.test(pidCommand(p)));
        if (herdrPid) return herdrPid;
        if (pids[0]) return pids[0];
      } catch {}
    }
  }

  // 2. Walk up parent chain for Herdr / herdr-app.
  let pid = Number(startPid) || 0;
  const fallback = pid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    try {
      const out = execFileSync('/bin/ps', ['-o', 'ppid=,comm=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 1500,
      }).trim();
      const match = /^(\d+)\s+(.+)$/.exec(out);
      if (!match) break;
      const ppid = Number(match[1]);
      const comm = match[2].trim();
      if (/(?:^|\/)(?:Herdr|herdr-app)$/i.test(comm)) {
        return pid;
      }
      pid = ppid;
    } catch {
      break;
    }
  }

  // 3. Fallback to running Herdr GUI app if exec() ran via a detached daemon.
  try {
    const out = execFileSync('/usr/bin/pgrep', ['-x', 'Herdr'], {
      encoding: 'utf8',
      timeout: 1500,
    }).trim();
    const first = Number(out.split(/\s+/)[0]);
    if (Number.isInteger(first) && first > 1) return first;
  } catch {}

  return fallback;
}

function isPortAvailable(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, HOST);
  });
}

async function allocateFreePort(preferred) {
  if (preferred > 0 && preferred <= 65535 && (await isPortAvailable(preferred))) {
    return preferred;
  }
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, HOST, () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function fetchIdeWebViewHealth(port, token, home) {
  if (!port) return null;
  try {
    const res = await fetch(`http://${HOST}:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    // Strictly verify identity so a foreign listener (e.g. another app's webview) is never reused.
    if (!data?.ok || data.service !== 'ide-webview' || data.app_home !== home) return null;
    return data;
  } catch {
    return null;
  }
}

async function requestQuit(port, token) {
  try {
    await fetch(`http://${HOST}:${port}/quit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(500),
    });
  } catch {}
}

async function main() {
  const argv = process.argv.slice(2);
  const homeIdx = argv.indexOf('--app-home');
  const requestedHome = path.resolve(
    homeIdx >= 0 ? argv[homeIdx + 1] : process.env.HERDR_APP_HOME || path.join(os.homedir(), '.config/herdr-app'),
  );
  const home = fs.realpathSync(requestedHome);
  const portIdx = argv.indexOf('--port');
  const requestedPort = portIdx >= 0 && argv[portIdx + 1] ? Number(argv[portIdx + 1]) : null;
  const mode = argv.find(a => a === '--config' || a === '--ensure') || '--ensure';

  const token = ensureWebviewToken(home);
  const saved = readRuntime(home);
  const currentPort = requestedPort || Number(saved?.port) || DEFAULT_WEBVIEW_PORT;

  if (mode === '--config') {
    console.log(JSON.stringify({ ok: true, port: currentPort, token, bridgePort: DEFAULT_BRIDGE_PORT }));
    return;
  }

  if (process.platform !== 'darwin') {
    console.error('Embedded WebView is currently supported on macOS only');
    process.exitCode = 1;
    return;
  }

  const hostPid = discoverHostPid(home, process.ppid);
  const existing = await fetchIdeWebViewHealth(currentPort, token, home);
  if (existing) {
    if (!hostPid || existing.parent_pid === hostPid) {
      console.log(JSON.stringify({ ok: true, port: currentPort, token, parentPid: hostPid, alreadyRunning: true }));
      return;
    }
    // Verified our own ide-webview from an older Herdr PID; stop it cleanly first.
    await requestQuit(currentPort, token);
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 50));
      if (!(await fetchIdeWebViewHealth(currentPort, token, home))) break;
    }
  }

  const binPath = path.join(home, 'bin', 'ide-webview');
  if (!fs.existsSync(binPath)) {
    console.error('Embedded WebView binary not found at ' + binPath + '; run ./install.sh --sync');
    process.exitCode = 1;
    return;
  }

  const port = await allocateFreePort(requestedPort || DEFAULT_WEBVIEW_PORT);
  const logDir = path.join(home, 'data', 'webview');
  noLink(logDir);
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(logDir, 0o700);
  const logFile = path.join(logDir, 'webview.log');
  noLink(logFile);
  const outFd = fs.openSync(logFile, 'a', 0o600);
  let childPid = 0;
  try {
    const child = spawn(binPath, ['--port', String(port)], {
      detached: true,
      stdio: ['ignore', outFd, outFd],
      env: {
        ...process.env,
        HERDR_APP_HOME: home,
        HERDR_PARENT_PID: String(hostPid),
        HERDR_WEBVIEW_TOKEN: token,
        HERDR_ANNOTATE_PORT: String(DEFAULT_BRIDGE_PORT),
      },
    });
    childPid = child.pid || 0;
    child.unref();
  } finally {
    fs.closeSync(outFd);
  }

  atomicWriteJSON(runtimePath(home), { port, pid: childPid, parentPid: hostPid });
  console.log(JSON.stringify({ ok: true, port, token, parentPid: hostPid, launched: true }));
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) {
  main().catch(err => {
    console.error(String(err?.message || err));
    process.exitCode = 1;
  });
}
