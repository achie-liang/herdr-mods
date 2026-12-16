// Shared native macOS WKWebView companion RPC client for ide-browser, ide-files, and ide-review.
import { appHome, exec } from "herdr";

let cachedConfig = null;

function launcherScript() {
  return `${appHome()}/mods/ide-browser/webview-launcher.mjs`;
}

function bridgeScript() {
  return `${appHome()}/mods/ide-review/bridge.mjs`;
}

async function readWebViewConfig({ ensure = false } = {}) {
  if (!ensure && cachedConfig?.port && cachedConfig?.token) {
    return cachedConfig;
  }
  const args = [launcherScript(), ensure ? "--ensure" : "--config", "--app-home", appHome()];
  const res = await exec("node", args, { timeout: 8000 });
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(detail || "内置浏览器组件未就绪，请运行 ./install.sh --sync 安装");
  }
  const parsed = JSON.parse(res.stdout.trim());
  if (!parsed?.ok || !parsed.port || !parsed.token) {
    throw new Error("内置浏览器配置无效");
  }
  cachedConfig = { port: Number(parsed.port), token: parsed.token };
  return cachedConfig;
}

export function resetWebViewConfigCache() {
  cachedConfig = null;
}

async function webviewFetch(path, options = {}, isCurrent = () => true) {
  const cfg = await readWebViewConfig({ ensure: false });
  if (!isCurrent()) return null;
  return fetch(`http://127.0.0.1:${cfg.port}${path}`, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${cfg.token}`,
    },
  });
}

export async function getWebViewStatus() {
  try {
    const res = await webviewFetch("/health");
    if (!res || !res.ok) return null;
    const data = await res.json();
    // Reject foreign listeners (e.g. another app's webview on the same port).
    if (!data?.ok || data.service !== "ide-webview") {
      cachedConfig = null;
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export async function ensureWebViewHelperRunning(cx) {
  const alive = await getWebViewStatus();
  if (alive?.ok) return true;

  cachedConfig = null;
  try {
    await readWebViewConfig({ ensure: true });
  } catch {
    return false;
  }

  for (let i = 0; i < 25; i++) {
    await cx.sleep(120);
    const st = await getWebViewStatus();
    if (st?.ok) return true;
  }
  return false;
}

export async function showIdeWebView(spec, cx, isCurrent = () => true) {
  if (!isCurrent()) return null;
  if (spec.key?.startsWith("browser:")) {
    // Keep the local Review bridge running so ✦ 标注 works immediately,
    // without blocking normal page browsing or HTML preview if the bridge is busy.
    await exec("node", [bridgeScript(), "--daemon", "--app-home", appHome()]).catch(() => {});
  }
  const ready = await ensureWebViewHelperRunning(cx);
  if (!ready) {
    throw new Error("内置浏览器组件未就绪，请运行 ./install.sh --sync 编译安装 ide-webview");
  }
  if (!isCurrent()) return null;
  const res = await webviewFetch(
    "/show",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(spec),
    },
    isCurrent,
  );
  if (!res) return null;
  if (!res.ok) {
    const failure = await res.json().catch(() => null);
    throw new Error(failure?.error || `打开内置浏览器失败（HTTP ${res.status}）`);
  }
  return await res.json();
}

export async function updateIdeBrowserLayout(key, insets) {
  const res = await webviewFetch("/browser-layout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, insets }),
  });
  if (!res || !res.ok) {
    throw new Error(`无法更新浏览器布局（HTTP ${res?.status ?? 0}）`);
  }
}

export async function hideIdeWebView(key = "", { discard = false } = {}) {
  if (!cachedConfig) return;
  try {
    await webviewFetch("/hide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, discard }),
    });
  } catch {}
}

export async function setIdeWebViewMode(mode) {
  try {
    const res = await webviewFetch("/set-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    if (res?.ok) return await res.json();
  } catch {}
  return null;
}
