import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../mods/ide-files/image-preview.js", import.meta.url), "utf8");
function setup(home, calls = [], execOverride = null) {
  const context = vm.createContext({
    appHome: () => home,
    exec: execOverride || (async (command, args, options) => {
      calls.push({ command, args, options });
      const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    }),
    writeTextFile: async (path, value) => { mkdirSync(join(home, "data/ide-files-images"), { recursive: true }); writeFileSync(path, value, { flag: "wx" }); },
  });
  const code = source.replace(/^import .*;\n/gm, "").replaceAll("export ", "");
  return vm.runInContext(`${code}\n({ isImageFile, fitImageSize, loadImagePreview, DECODE_IMAGE })`, context);
}

test("image extensions are case-insensitive without treating documents as images", () => {
  const api = setup("/unused");
  for (const ext of ["png", "JPEG", "gif", "webp", "SVG", "bmp", "ico", "icns", "tif", "tiff", "heic", "heif", "avif", "psd", "jxl", "jp2"]) assert.ok(api.isImageFile(`folder.with.dots/photo.${ext}`));
  for (const file of [null, "photo", "file.js", "image.png.md", "doc.pdf"]) assert.equal(api.isImageFile(file), false);
});

test("image fit preserves aspect ratio and supports natural-size zoom", () => {
  const api = setup("/unused");
  const fit = api.fitImageSize(1000, 500, { width: 532, height: 532 });
  assert.equal(fit.width, 500);
  assert.equal(fit.height, 250);
  assert.equal(api.fitImageSize(100, 100, { width: 532, height: 532 }).scale, 1);
  assert.equal(api.fitImageSize(1000, 500, { width: 532, height: 532 }, 1).width, 1000);
});

const hasSips = process.platform === "darwin" && spawnSync("sips", ["--help"]).status === 0;
test("decode local and remote images, reject corrupt images, clean remote transfers", { skip: !hasSips }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ide-image-test-"));
  try {
    const calls = [];
    const api = setup(home, calls);
    const svg = join(home, "彩色 ' image.svg");
    writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#f00"/><circle cx="40" cy="20" r="15" fill="#00f"/></svg>');
    const first = await api.loadImagePreview(svg, null);
    assert.equal(first.width, 80);
    assert.equal(first.height, 40);
    assert.ok(first.asset.startsWith("data/ide-files-images/"));
    assert.ok(readFileSync(join(home, first.asset)).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    for (const ext of ["png", "jpeg", "gif", "bmp", "tiff", "heic", "avif"]) {
      const file = join(home, `sample.${ext}`);
      const convert = spawnSync("sips", ["-s", "format", ext, join(home, first.asset), "--out", file], { encoding: "utf8" });
      assert.equal(convert.status, 0, `${ext}: ${convert.stderr}`);
      const info = await api.loadImagePreview(file, null);
      assert.equal(info.width, 80, ext);
      assert.equal(info.height, 40, ext);
    }
    const png = readFileSync(join(home, first.asset));
    const icoHeader = Buffer.alloc(22);
    icoHeader.writeUInt16LE(1, 2);
    icoHeader.writeUInt16LE(1, 4);
    icoHeader[6] = 80;
    icoHeader[7] = 40;
    icoHeader.writeUInt16LE(1, 10);
    icoHeader.writeUInt16LE(32, 12);
    icoHeader.writeUInt32LE(png.length, 14);
    icoHeader.writeUInt32LE(22, 18);
    const ico = join(home, "sample.ico");
    writeFileSync(ico, Buffer.concat([icoHeader, png]));
    assert.equal((await api.loadImagePreview(ico, null)).width, 80);
    // Add >1 MiB of valid trailing SVG whitespace to exercise padded base64 chunk joining.
    writeFileSync(svg, readFileSync(svg, "utf8") + " ".repeat(1024 * 1024 + 50));
    const remote = await api.loadImagePreview(svg, "devbox");
    assert.equal(remote.width, 80);
    assert.ok(calls.some(call => call.options?.on === "devbox"));
    assert.ok(calls.filter(call => call.options?.on === "devbox").length >= 2);
    assert.ok(readdirSync(join(home, "data/ide-files-images")).every(name => !name.startsWith("transfer-")));
    const bad = join(home, "broken.png");
    writeFileSync(bad, "not an image");
    await assert.rejects(() => api.loadImagePreview(bad, null), /图片无法预览/);
    const oversized = join(home, "large.png");
    writeFileSync(oversized, Buffer.alloc(21 * 1024 * 1024));
    await assert.rejects(() => api.loadImagePreview(oversized, null), /20 MiB/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("cancelled loads do not read files or expose stale image data", async () => {
  const calls = [];
  const api = setup("/unused", calls);
  assert.equal(await api.loadImagePreview("/remote/image.png", "devbox", () => false), null);
  assert.equal(calls.length, 0);
});
