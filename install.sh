#!/usr/bin/env bash
set -euo pipefail
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
export REPO_DIR APP_HOME
MODS=(ide-files ide-changes ide-spaces ide-agents ide-review ide-tabs ide-browser)

# Sync canonical shared modules into each mod folder (Herdr sandboxes per-mod imports).
for mod in ide-tabs ide-files ide-browser ide-review; do
  cp "$REPO_DIR/shared/ide-center.js" "$REPO_DIR/mods/$mod/ide-center.js"
done
cp "$REPO_DIR/shared/ide-webview-client.js" "$REPO_DIR/mods/ide-browser/ide-webview-client.js"
cp "$REPO_DIR/shared/webview-launcher.mjs" "$REPO_DIR/mods/ide-browser/webview-launcher.mjs"

# Same-name personal mods are updated only with explicit --sync consent.
if [[ "${1:-}" != "--sync" ]]; then
  for mod in "${MODS[@]}"; do
    if [[ -e "$APP_HOME/mods/$mod" || -L "$APP_HOME/mods/$mod" ]]; then
      echo "Existing personal mod: $mod. Use --sync to back up and update." >&2
      exit 1
    fi
  done
  if [[ -e "$APP_HOME/layouts/ide-main.json" ]]; then
    echo "Existing ide-main layout; use --sync to update personal mods only." >&2
    exit 1
  fi
fi

if command -v herdr-app >/dev/null 2>&1; then
  for mod in "${MODS[@]}"; do
    herdr-app check "$REPO_DIR/mods/$mod"
  done
fi

python3 - <<'PY'
import json, os, shutil, pathlib, datetime, subprocess, sys

src = pathlib.Path(os.environ['REPO_DIR'])
dst = pathlib.Path(os.environ['APP_HOME']).expanduser()
backup = dst.parent / 'herdr-app-backups' / ('review-sync-' + datetime.datetime.now().strftime('%Y%m%d-%H%M%S'))
backup.mkdir(parents=True, mode=0o700)
os.chmod(backup, 0o700)

keys_path = dst / 'keys.json'
keys = json.loads(keys_path.read_text()) if keys_path.exists() else {}
provided = json.loads((src / 'keys.json').read_text())
for section, bindings in provided.items():
    existing = keys.setdefault(section, {})
    for key, value in bindings.items():
        if section == 'global' and key == 'cmd-w' and existing.get(key) == 'tab.close' and value == 'ide-tabs.close_active':
            existing[key] = value
            print('Upgraded default binding: global cmd-w -> ide-tabs.close_active')
        elif key in existing and existing[key] != value:
            print(f'Preserved existing binding: {section} {key}')
        else:
            existing.setdefault(key, value)

# No credential/runtime state copies: those must not end up in public artifacts.
if keys_path.exists():
    shutil.copy2(keys_path, backup / 'keys.json')

for mod in (src / 'mods').iterdir():
    if not mod.is_dir():
        continue
    target = dst / 'mods' / mod.name
    if target.is_symlink():
        raise SystemExit(f'Refusing symlink: {target}')
    if target.exists():
        shutil.copytree(target, backup / 'mods' / mod.name)
        shutil.rmtree(target)
    shutil.copytree(mod, target, ignore=shutil.ignore_patterns('RECIPE.md', 'preview.png', '*.error', '*.d.ts', 'jsconfig.json'))

layout = dst / 'layouts' / 'ide-main.json'
layout.parent.mkdir(parents=True, exist_ok=True)
if not layout.exists():
    shutil.copy2(src / 'layouts' / 'ide-main.json', layout)
else:
    current_layout = layout.read_text()
    if '"center-stage"' not in current_layout:
        (backup / 'layouts').mkdir(parents=True, exist_ok=True)
        shutil.copy2(layout, backup / 'layouts' / 'ide-main.json')
        shutil.copy2(src / 'layouts' / 'ide-main.json', layout)
        print('Upgraded ide-main.json to include center-stage (backup saved).')
    else:
        parsed_layout = json.loads(current_layout)
        def lower_panel_min(node):
            if isinstance(node, dict):
                if node.get('id') == 'panel' and node.get('min') == 320:
                    node['min'] = 240
                    return True
                return any(lower_panel_min(c) for c in node.get('children', []))
            return False
        if lower_panel_min(parsed_layout):
            (backup / 'layouts').mkdir(parents=True, exist_ok=True)
            shutil.copy2(layout, backup / 'layouts' / 'ide-main.json')
            layout.write_text(json.dumps(parsed_layout, ensure_ascii=False, indent=2) + '\n')
            print('Updated ide-main.json panel.min 320 -> 240 for collapsed file tree mode.')

keys_path.write_text(json.dumps(keys, ensure_ascii=False, indent=2) + '\n')

# Build self-contained macOS WKWebView helper into $APP_HOME/bin/ide-webview (atomic replace).
wv_src = src / 'webview' / 'main.swift'
if sys.platform == 'darwin' and wv_src.exists() and shutil.which('swiftc'):
    bin_dir = dst / 'bin'
    bin_dir.mkdir(parents=True, exist_ok=True)
    tmp_bin = bin_dir / 'ide-webview.new'
    final_bin = bin_dir / 'ide-webview'
    subprocess.run(
        [
            'swiftc', '-O', '-swift-version', '5',
            '-framework', 'Cocoa', '-framework', 'WebKit', '-framework', 'CoreGraphics',
            str(wv_src), '-o', str(tmp_bin),
        ],
        check=True,
    )
    os.chmod(tmp_bin, 0o755)
    os.replace(tmp_bin, final_bin)
    print('Built embedded WebView helper:', final_bin)

print('Backup:', backup)
PY

if command -v herdr-app >/dev/null 2>&1; then
  for mod in "${MODS[@]}"; do
    herdr-app check "$APP_HOME/mods/$mod"
  done
  # Bounce through main when ide-main is already active so multi-instance mods (e.g. ide-files) reload every copy.
  if herdr-app status 2>/dev/null | grep -q '"layout"[[:space:]]*:[[:space:]]*"ide-main"'; then
    herdr-app do layout.switch '{"name":"main"}' >/dev/null || true
  fi
  herdr-app do layout.switch '{"name":"ide-main"}'
fi

echo 'Personal mods installed.'
echo 'Embedded WebView is ready by default for HTML previews and UI Review.'
echo 'Optional Chrome extension mode: load mods/ide-review/chrome-extension and pair from Review -> Chrome 插件.'
