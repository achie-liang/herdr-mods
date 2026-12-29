import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  TREE_ROW_H,
  buildChangesTreeData,
  getOrderedFilesFromTreeData,
  flattenChangesTreeRows,
  computeVirtualWindow,
  computeScrollIntoView,
} from '../mods/ide-changes/tree.js';

function makeFile(repoRel, path, status = 'M', uncommitted = true) {
  const id = repoRel ? `${repoRel}::${path}` : path;
  return { id, repoRoot: `/ws/${repoRel}`, repoRel, path, status, uncommitted, add: 1, del: 0 };
}

test('buildChangesTreeData sorts folders/files and bubbles highest status priority', () => {
  const files = [
    makeFile('app', 'src/z.js', 'A', false),
    makeFile('app', 'src/a.js', 'D', true),
    makeFile('app', 'README.md', 'M', false),
  ];
  const groups = [{ repoRoot: '/ws/app', repoRel: 'app', branch: 'feat', files }];

  const treeData = buildChangesTreeData({ multiRepo: true, files, groups, filterQuery: '' });
  assert.equal(treeData.matchedCount, 3);
  assert.equal(treeData.repoTrees.length, 1);

  const ordered = getOrderedFilesFromTreeData(treeData);
  assert.deepEqual(
    ordered.map(f => f.path),
    ['src/a.js', 'src/z.js', 'README.md'],
  );

  const rows = flattenChangesTreeRows({
    multiRepo: true,
    treeData,
    foldedGroups: new Set(),
    collapsedFolders: new Set(),
    limited: false,
  });
  assert.deepEqual(
    rows.map(r => [r.kind, r.key, r.depth ?? null]),
    [
      ['group', 'group:app', null],
      ['folder', 'dir:app/src', 1],
      ['file', 'file:app::src/a.js', 2],
      ['file', 'file:app::src/z.js', 2],
      ['file', 'file:app::README.md', 1],
    ],
  );
  const srcFolder = rows[1].folder;
  assert.equal(srcFolder.mark, 'D');
  assert.equal(srcFolder.hasUncommitted, true);
});

test('flattenChangesTreeRows respects collapsed folders, folded groups, filter auto-expand, and limited notice', () => {
  const filesA = [makeFile('a', 'dir1/foo.js'), makeFile('a', 'dir2/bar.js')];
  const filesB = [makeFile('b', 'baz.js')];
  const groups = [
    { repoRoot: '/ws/a', repoRel: 'a', branch: 'main', files: filesA },
    { repoRoot: '/ws/b', repoRel: 'b', branch: 'main', files: filesB },
  ];
  const allFiles = [...filesA, ...filesB];

  const unfiltered = buildChangesTreeData({ multiRepo: true, files: allFiles, groups, filterQuery: '' });
  const collapsedRows = flattenChangesTreeRows({
    multiRepo: true,
    treeData: unfiltered,
    foldedGroups: new Set(['b']),
    collapsedFolders: new Set(['a/dir1']),
    limited: true,
  });
  assert.deepEqual(
    collapsedRows.map(r => r.key),
    ['group:a', 'dir:a/dir1', 'dir:a/dir2', 'file:a::dir2/bar.js', 'group:b', 'limited-notice'],
  );

  // Active filter auto-expands collapsed folders and hides non-matching groups
  const filtered = buildChangesTreeData({ multiRepo: true, files: allFiles, groups, filterQuery: 'foo' });
  const filteredRows = flattenChangesTreeRows({
    multiRepo: true,
    treeData: filtered,
    foldedGroups: new Set(['a', 'b']),
    collapsedFolders: new Set(['a/dir1']),
    limited: false,
  });
  assert.deepEqual(
    filteredRows.map(r => r.key),
    ['group:a', 'dir:a/dir1', 'file:a::dir1/foo.js'],
  );
});

test('virtual window slices large multi-repo trees to a bounded number of visible rows', () => {
  const groups = [];
  const allFiles = [];
  for (let r = 0; r < 5; r++) {
    const repoRel = `repo-${r}`;
    const repoFiles = [];
    for (let i = 0; i < 1000; i++) {
      const f = makeFile(repoRel, `pkg-${i % 20}/sub-${i % 10}/file-${i}.ts`, 'M', i % 2 === 0);
      repoFiles.push(f);
      allFiles.push(f);
    }
    groups.push({ repoRoot: `/ws/${repoRel}`, repoRel, branch: 'feat', files: repoFiles });
  }

  const t0 = Date.now();
  const treeData = buildChangesTreeData({ multiRepo: true, files: allFiles, groups, filterQuery: '' });
  const flatRows = flattenChangesTreeRows({
    multiRepo: true,
    treeData,
    foldedGroups: new Set(),
    collapsedFolders: new Set(),
    limited: false,
  });
  const elapsedMs = Date.now() - t0;

  assert.ok(flatRows.length > 5000, `expected >5000 flattened rows, got ${flatRows.length}`);
  assert.ok(elapsedMs < 1000, `building+flattening 5000 files took too long: ${elapsedMs}ms`);

  const win = computeVirtualWindow(flatRows.length, TREE_ROW_H, 12000, 480, 4, 4);
  const renderedCount = win.endIdx - win.startIdx;
  assert.ok(renderedCount <= 30, `expected bounded visible slice, got ${renderedCount}`);
  assert.ok(win.startIdx > 400);
  assert.ok(win.maxScroll > 0);
  assert.ok(win.thumbH >= 24 && win.thumbH <= win.viewH);

  // Scroll into view brings off-screen rows into viewport
  const scrollToTopRow = computeScrollIntoView(10, flatRows.length, TREE_ROW_H, 12000, 480, 4);
  assert.equal(scrollToTopRow, 10 * TREE_ROW_H);
  const scrollToBottomRow = computeScrollIntoView(1000, flatRows.length, TREE_ROW_H, 0, 480, 4);
  assert.ok(scrollToBottomRow > 0);
  assert.ok(1000 * TREE_ROW_H + 4 >= scrollToBottomRow);
  assert.ok(1000 * TREE_ROW_H + 4 + TREE_ROW_H <= scrollToBottomRow + 480);
});

test('ide-changes main.js avoids per-frame full-tree sort in topbar and renders virtualized tree rows', () => {
  const main = fs.readFileSync(new URL('../mods/ide-changes/main.js', import.meta.url), 'utf8');
  const topbar = main.slice(
    main.indexOf('  renderUnifiedTopBar(t) {'),
    main.indexOf('  renderDiffRow('),
  );
  assert.doesNotMatch(topbar, /this\.orderedFiles\(\)/);
  assert.match(topbar, /this\.hasMatchingFiles\(\)/);
  assert.match(main, /computeVirtualWindow\(/);
  assert.match(main, /for \(let idx = win\.startIdx; idx < win\.endIdx; idx\+\+\)/);
});
