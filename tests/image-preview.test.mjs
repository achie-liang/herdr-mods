import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = file => fs.readFileSync(new URL('../mods/ide-files/' + file, import.meta.url), 'utf8');
const utils = read('utils.js');
const imageHelpers = utils.slice(utils.indexOf('const IMAGE_EXTENSIONS'), utils.indexOf('export function isMarkdownFile'))
  .replace('export function', 'function');
const imageFileType = vm.runInNewContext(imageHelpers + '\nimageFileType;');
const imageSource = read('image-preview.js').replace(/^import .*;\n/gm, '').replaceAll('export ', '');
const preview = read('preview.js').replace(/^import\s+[\s\S]*?;\n/gm, '')
  .replace('export const previewMethods', 'const previewMethods');

function harness() {
  const reads = [], writes = [], pending = [], handlers = new Map(), images = [], loads = [];
  const builder = () => {
    let id;
    const element = new Proxy({}, { get: (_, key) => (...args) => {
      if (key === 'id') id = args[0];
      if (key === 'when' && args[0]) args[1](element);
      if (key === 'on_click' && id) handlers.set(id, args[0]);
      return element;
    } });
    return element;
  };
  const context = {
    imageFileType, isMarkdownFile: path => path?.endsWith('.md'),
    readTextFile: async path => { reads.push(path); return '<svg width="100" height="50"/>'; },
    writeTextFile: async path => writes.push(path), theme: () => ({}), settings: () => ({}),
    EditorState: { new() { return { on() {} }; } }, LANG: {},
    div: builder, svg: builder, v_flex: builder, h_flex: builder,
    image(path) { images.push(path); return builder(); },
    loadImagePreview: async (path, on, current) => {
      loads.push({ path, on });
      return current() ? { asset: "data/ide-files-images/preview-123.png", width: 256, height: 256, bytes: 100 } : null;
    },
    ICON_PREFIX: 'icons', notify() {},
  };
  const loadStub = context.loadImagePreview;
  context.imagePreviewMethods = vm.runInNewContext(imageSource + "\nimagePreviewMethods;", context);
  context.loadImagePreview = loadStub;
  const api = vm.runInNewContext(preview + "\npreviewMethods;", context);
  const view = { ...api, root: '/workspace/中文 folder', file: null, history: [], historyIdx: -1,
    dirtyFiles: new Map(), handle: { focus() {} }, findInput: { set_value() {}, focus() {} },
    addRecentFile() {}, revealFileInTree() {}, persistFolders() {}, renderBreadcrumbs: builder,
    headerIconButton: builder, renderLinesView: builder, renderQuickOpenHome: builder,
    recomputeFileMatches() {}, scrollToLine() {}, refresh() {},
  };
  const cx = { notify() {}, stop_propagation() {}, spawn(fn) { pending.push(fn(cx)); } };
  return { view, cx, reads, writes, pending, handlers, images, loads };
}

test('image routing is case-insensitive and does not confuse extensions with directories', () => {
  for (const ext of ['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tiff', 'avif', 'heic', 'psd']) {
    assert.equal(imageFileType('assets/中文 photo.' + ext.toUpperCase()), ext);
  }
  for (const path of [null, '', 'file', 'image.png/source.js', 'image.png/file', 'image.svg.txt']) {
    assert.equal(imageFileType(path), null);
  }
  assert.equal(imageFileType('C:\\pictures\\photo.PNG'), 'png');
});

test('binary images bypass text reads and cannot be saved, edited, searched or diffed', async () => {
  const h = harness();
  h.view.findOpen = true;
  h.view.diffView = true;
  h.view.diskText = 'previous file';
  h.view.show('assets/中文 photo.PNG', h.cx);
  assert.equal(h.reads.length, 0);
  assert.equal(h.view.diskText, null);
  assert.equal(h.view.findOpen, false);
  assert.equal(h.view.diffView, false);
  await Promise.all(h.pending);
  h.view.renderFilePreviewPane({}, h.cx);
  assert.equal(h.loads[0].path, '/workspace/中文 folder/assets/中文 photo.PNG');
  assert.deepEqual(h.images, ["data/ide-files-images/preview-123.png"]);
  await h.view.saveCurrentFile(h.cx);
  h.view.enterEditMode(1, 0, h.cx);
  h.view.openFileFind(h.cx);
  h.view.loadFileDiff(h.view.file, h.cx);
  h.view.loadGitBlame(h.view.file, h.cx);
  assert.equal(h.pending.length, 1, "only the image cache load runs");
  assert.equal(h.writes.length, 0);
  assert.equal(h.view.rawEditor, false);
  assert.equal(h.view.findOpen, false);
  h.view.renderUnifiedTopBar({}, null, null);
  assert.equal(h.handlers.has('files-md-source-btn'), false);
});

test('SVG defaults to full-color preview and offers source, find and editing', async () => {
  const h = harness();
  h.view.show('logo.svg', h.cx);
  await Promise.all(h.pending);
  assert.equal(h.view.isImagePreviewActive(), true);
  assert.equal(h.reads.length, 1);
  h.view.renderUnifiedTopBar({}, null, null);
  h.handlers.get('files-md-source-btn')({}, h.cx);
  assert.equal(h.view.isImagePreviewActive(), false);
  await h.view.saveCurrentFile(h.cx);
  assert.equal(h.writes.length, 1);
  h.handlers.get('files-md-preview-btn')({}, h.cx);
  await h.view.saveCurrentFile(h.cx);
  assert.equal(h.writes.length, 1, 'preview does not write source');
  h.view.openFileFind(h.cx);
  assert.equal(h.view.isImagePreviewActive(), false);
  assert.equal(h.view.findOpen, true);
});

test('remote image paths retain their machine and render only cached assets', async () => {
  const h = harness();
  h.view.on = 'remote';
  h.view.show('photo.jpg', h.cx);
  await Promise.all(h.pending);
  h.view.renderFilePreviewPane({}, h.cx);
  assert.equal(h.loads[0].on, "remote");
  assert.equal(h.view.fileImagePath, "data/ide-files-images/preview-123.png");
  assert.equal(h.images[0], "data/ide-files-images/preview-123.png");
});

test('navigating away clears image state and resumes normal text loading', async () => {
  const h = harness();
  h.view.show('photo.png', h.cx);
  h.view.show('file.txt', h.cx);
  await Promise.all(h.pending);
  assert.equal(h.view.isImagePreviewActive(), false);
  assert.equal(h.view.fileImagePath, null);
  assert.equal(h.reads.length, 1);
  assert.equal(h.view.lines.length, 1);
});

test('SVG source jump skips preview and stale loads cannot replace a newer file', async () => {
  const h = harness();
  h.view.show('logo.svg', h.cx, { lineNo: 1 });
  assert.equal(h.view.isImagePreviewActive(), false);
  h.view.show('photo.png', h.cx);
  await Promise.all(h.pending);
  assert.equal(h.view.file, 'photo.png');
  assert.equal(h.view.lines.length, 0);
  assert.equal(h.view.diskText, null);
});
