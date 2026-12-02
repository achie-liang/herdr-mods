import { div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, appHome, writeTextFile } from "herdr";

const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "jpe", "jfif", "gif", "webp", "svg", "bmp", "dib",
  "ico", "cur", "icns", "tif", "tiff", "heic", "heif", "avif", "jxl",
  "jp2", "j2k", "jpf", "tga", "pbm", "pgm", "ppm", "pnm", "psd", "exr",
]);
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

export function isImageFile(path) {
  return IMAGE_EXTENSIONS.has(String(path || "").split(".").pop().toLowerCase());
}

export function fitImageSize(width, height, viewport, zoom = null) {
  const scale = zoom ?? Math.min(1, Math.max(1, viewport.width - 32) / width, Math.max(1, viewport.height - 32) / height);
  return { width: Math.max(1, width * scale), height: Math.max(1, height * scale), scale };
}

// Binary transfer through bounded stdout chunks; never interpret a remote path locally.
export const READ_IMAGE_CHUNK = `
import base64, json, os, sys
path, offset, limit = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
size = os.path.getsize(path)
if size > ${MAX_IMAGE_BYTES}:
    raise ValueError("图片超过 20 MiB，暂不支持预览")
with open(path, "rb") as f:
    f.seek(offset)
    data = f.read(min(limit, max(0, size - offset)))
print(json.dumps({"size": size, "data": base64.b64encode(data).decode("ascii")}))
`;

// Decode with macOS ImageIO (sips), including HEIC/TIFF/AVIF and SVG.
// Rasterizing to a bounded PNG keeps SVG source and huge bitmaps out of the GPUI loader.
export const DECODE_IMAGE = `
import base64, json, os, pathlib, subprocess, sys, tempfile, uuid
source, cache, payload = sys.argv[1:4]
cache = pathlib.Path(cache)
cache.mkdir(parents=True, exist_ok=True, mode=0o700)
os.chmod(cache, 0o700)
def dimensions(path):
    r = subprocess.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", str(path)], capture_output=True, text=True)
    values = {}
    for line in r.stdout.splitlines():
        key, sep, value = line.strip().partition(": ")
        if sep and key in ("pixelWidth", "pixelHeight"):
            try: values[key] = int(value)
            except ValueError: pass
    return values
with tempfile.TemporaryDirectory(dir=cache) as td:
    src = pathlib.Path(source)
    if payload:
        src = pathlib.Path(td) / ("source" + pathlib.Path(source).suffix)
        src.write_bytes(b"".join(base64.b64decode(chunk, validate=True) for chunk in json.loads(pathlib.Path(payload).read_text())))
    size = src.stat().st_size
    if size > ${MAX_IMAGE_BYTES}:
        raise ValueError("图片超过 20 MiB，暂不支持预览")
    # Snapshot before decoding, bound the read even if the source grows.
    snapshot = pathlib.Path(td) / ("snapshot" + src.suffix)
    with src.open("rb") as f:
        data = f.read(20971520 + 1)
    if len(data) > 20971520:
        raise ValueError("图片超过 20 MiB，暂不支持预览")
    snapshot.write_bytes(data)
    src = snapshot
    original = dimensions(src)
    out = pathlib.Path(td) / "preview.png"
    resize = ["-Z", "2048"] if max(original.values(), default=0) > 2048 else []
    r = subprocess.run(["sips", "-s", "format", "png", *resize, str(src), "--out", str(out)], capture_output=True, text=True)
    if r.returncode or not out.exists():
        raise ValueError("无法解码图片：格式不受系统支持或文件已损坏")
    actual = dimensions(out)
    width = original.get("pixelWidth") or actual.get("pixelWidth")
    height = original.get("pixelHeight") or actual.get("pixelHeight")
    if not width or not height:
        raise ValueError("无法读取图片尺寸")
    if max(actual.values(), default=0) > 2048:
        r = subprocess.run(["sips", "-Z", "2048", str(out)], capture_output=True, text=True)
        if r.returncode:
            raise ValueError("无法生成图片缩略图")
    dest = cache / ("preview-" + uuid.uuid4().hex + ".png")
    os.chmod(out, 0o600)
    os.replace(out, dest)
    # This cache contains only generated previews, never the user's original images.
    previous = sorted(cache.glob("preview-*.png"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in previous[24:]:
        old.unlink(missing_ok=True)
    print(json.dumps({"asset": str(dest), "width": width, "height": height, "bytes": size}))
`;

export async function loadImagePreview(path, on, isCurrent = () => true) {
  let payload = "";
  try {
    if (on) {
      const chunks = [];
      let expectedSize = null;
      for (let offset = 0; ; offset += CHUNK_BYTES) {
        if (!isCurrent()) return null;
        const res = await exec("python3", ["-c", READ_IMAGE_CHUNK, path, String(offset), String(CHUNK_BYTES)], { on });
        if (res.code !== 0) throw new Error(res.stderr.includes("20 MiB") ? "图片超过 20 MiB，暂不支持预览" : "无法读取远程图片，请检查连接和文件权限");
        const chunk = JSON.parse(res.stdout);
        if (!Number.isInteger(chunk.size) || chunk.size < 0 || chunk.size > MAX_IMAGE_BYTES || typeof chunk.data !== "string" || chunk.data.length > Math.ceil(CHUNK_BYTES / 3) * 4) throw new Error("远程图片响应无效");
        if (expectedSize !== null && expectedSize !== chunk.size) throw new Error("图片在读取过程中发生变化，请重新打开");
        expectedSize = chunk.size;
        chunks.push(chunk.data);
        if (offset + CHUNK_BYTES >= chunk.size) break;
      }
      if (!isCurrent()) return null;
      const cache = `${appHome()}/data/ide-files-images`;
      const mkdir = await exec("mkdir", ["-p", cache]);
      if (mkdir.code !== 0) throw new Error("无法创建图片预览缓存");
      payload = `${cache}/transfer-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`;
      // Decode each chunk separately: padded base64 chunks cannot simply be concatenated.
      await writeTextFile(payload, JSON.stringify(chunks), null);
    }
    if (!isCurrent()) return null;
    const res = await exec("python3", ["-c", DECODE_IMAGE, path, `${appHome()}/data/ide-files-images`, payload]);
    if (res.code !== 0) throw new Error(res.stderr.includes("20 MiB") ? "图片超过 20 MiB，暂不支持预览" : "图片无法预览：格式不受系统支持、文件损坏或未安装 sips");
    const result = JSON.parse(res.stdout);
    if (!result.asset || !Number.isFinite(result.width) || !Number.isFinite(result.height) || !(result.width > 0) || !(result.height > 0)) throw new Error("图片尺寸无效");
    const prefix = `${appHome()}/data/ide-files-images/`;
    if (!result.asset.startsWith(prefix) || !/^preview-[a-f0-9]+\.png$/.test(result.asset.slice(prefix.length))) throw new Error("图片缓存路径无效");
    result.asset = "data/ide-files-images/" + result.asset.slice(prefix.length);
    return isCurrent() ? result : null;
  } finally {
    if (payload) await exec("rm", ["-f", payload]).catch(() => {});
  }
}

export const imagePreviewMethods = {
  renderImagePreview(t) {
    const info = this.imageInfo;
    const viewport = this.imageViewport || { width: 640, height: 480 };
    const fit = info ? fitImageSize(info.width, info.height, viewport, this.imageZoom) : null;
    const button = (id, label, action, selected = false) => div()
      .id(id).h(24).px(8).flex_none().flex().items_center().rounded(5)
      .bg(selected ? t.selected : t.raised).text_size(11).text_color(t.foreground)
      .cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { action(); cx.notify(); }).child(label);
    return v_flex()
      .id("files-image-preview").flex_1().w_full().min_w(0).min_h(0).h_full()
      .when(Boolean(info), el => el.child(
        h_flex().h(34).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted)
            .child(`${info.width} × ${info.height} · ${(info.bytes / 1024).toFixed(1)} KB`))
          .child(button("image-fit", "适应窗口", () => { this.imageZoom = null; }, this.imageZoom == null))
          .child(button("image-actual", "100%", () => { this.imageZoom = 1; }, this.imageZoom === 1))
          .child(button("image-zoom-out", "−", () => { this.imageZoom = Math.max(0.05, (this.imageZoom ?? fit.scale) / 1.25); }))
          .child(button("image-zoom-in", "+", () => { this.imageZoom = Math.min(4, (this.imageZoom ?? fit.scale) * 1.25); }))
      ))
      .child(div().id("files-image-viewport").flex_1().w_full().min_w(0).min_h(0).overflow_scroll().bg(t.canvas)
        .on_size_change((size, cx) => {
          if (size.width <= 0 || size.height <= 0) return;
          const old = this.imageViewport;
          if (old?.width === size.width && old?.height === size.height) return;
          this.imageViewport = size;
          cx.notify();
        })
        .child(info
          ? h_flex().min_w_full().min_h_full().w(Math.max(viewport.width, fit.width + 32))
              .h(Math.max(viewport.height, fit.height + 32)).p(16).items_center().justify_center()
              .child(image(info.asset).w(fit.width).h(fit.height).flex_none())
          : div().p(16).text_size(12).text_color(t.muted).child(this.imageError || "正在加载图片…")))
      .child(div().h(24).flex_none().px(10).flex().items_center().text_size(10).text_color(t.dim)
        .child("图片为只读预览 · 动图及多页图片显示首帧 / 首页"));
  },
};
