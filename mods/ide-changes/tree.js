export const STATUS_PRIORITY = { C: 5, D: 4, M: 3, A: 2, U: 1 };
export const TREE_ROW_H = 24;
export const TREE_PAD_Y = 4;

export function parseFilterTokens(query) {
  const q = (query || "").trim().toLowerCase();
  if (!q) return [];
  return q.split(/\s+/).filter(Boolean);
}

export function matchesFileFilter(file, tokens) {
  if (!tokens || tokens.length === 0) return true;
  const target = `${file.repoRel ? file.repoRel + "/" : ""}${file.path}`.toLowerCase();
  for (let i = 0; i < tokens.length; i++) {
    if (!target.includes(tokens[i])) return false;
  }
  return true;
}

function compareTreeEntries(a, b) {
  if (a.sortKey < b.sortKey) return -1;
  if (a.sortKey > b.sortKey) return 1;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

function sortChangeTree(node) {
  node.sortedFolders = [...node.folders.values()].sort(compareTreeEntries);
  node.files.sort(compareTreeEntries);
  for (let i = 0; i < node.sortedFolders.length; i++) {
    sortChangeTree(node.sortedFolders[i]);
  }
  return node;
}

export function buildRepoChangeTree(files, repoPrefix = "") {
  const root = { folders: new Map(), sortedFolders: [], files: [] };
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const parts = f.path.split("/").filter(Boolean);
    const fileName = parts.pop() || f.path;
    let cur = root;
    let curPath = repoPrefix;
    for (let j = 0; j < parts.length; j++) {
      const seg = parts[j];
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let sub = cur.folders.get(seg);
      if (!sub) {
        sub = {
          name: seg,
          sortKey: seg.toLowerCase(),
          key: curPath,
          mark: f.status,
          hasUncommitted: Boolean(f.uncommitted),
          folders: new Map(),
          sortedFolders: [],
          files: [],
        };
        cur.folders.set(seg, sub);
      } else {
        if ((STATUS_PRIORITY[f.status] ?? 0) > (STATUS_PRIORITY[sub.mark] ?? 0)) {
          sub.mark = f.status;
        }
        if (f.uncommitted) sub.hasUncommitted = true;
      }
      cur = sub;
    }
    cur.files.push({ ...f, name: fileName, sortKey: fileName.toLowerCase() });
  }
  return sortChangeTree(root);
}

export function collectTreeFolderKeys(node, out = []) {
  const folders = node.sortedFolders || [...node.folders.values()];
  for (let i = 0; i < folders.length; i++) {
    const sub = folders[i];
    out.push(sub.key);
    collectTreeFolderKeys(sub, out);
  }
  return out;
}

export function collectTreeOrderedFiles(node, out = []) {
  const folders = node.sortedFolders || [...node.folders.values()].sort(compareTreeEntries);
  for (let i = 0; i < folders.length; i++) {
    collectTreeOrderedFiles(folders[i], out);
  }
  for (let i = 0; i < node.files.length; i++) {
    out.push(node.files[i]);
  }
  return out;
}

export function buildChangesTreeData({ multiRepo, files, groups, filterQuery }) {
  const tokens = parseFilterTokens(filterQuery);
  const hasFilter = tokens.length > 0;
  const repoTrees = [];
  let matchedCount = 0;

  if (!multiRepo) {
    const matched = hasFilter ? files.filter(f => matchesFileFilter(f, tokens)) : files;
    matchedCount = matched.length;
    if (matched.length > 0) {
      repoTrees.push({
        group: null,
        groupFiles: matched,
        tree: buildRepoChangeTree(matched, ""),
      });
    }
  } else {
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const groupFiles = hasFilter ? g.files.filter(f => matchesFileFilter(f, tokens)) : g.files;
      if (hasFilter && groupFiles.length === 0) continue;
      matchedCount += groupFiles.length;
      repoTrees.push({
        group: g,
        groupFiles,
        tree: buildRepoChangeTree(groupFiles, g.repoRel),
      });
    }
  }

  return {
    hasFilter,
    tokens,
    matchedCount,
    repoTrees,
    orderedFiles: null,
  };
}

export function getOrderedFilesFromTreeData(treeData) {
  if (treeData.orderedFiles) return treeData.orderedFiles;
  const out = [];
  for (let i = 0; i < treeData.repoTrees.length; i++) {
    collectTreeOrderedFiles(treeData.repoTrees[i].tree, out);
  }
  treeData.orderedFiles = out;
  return out;
}

function appendFlattenedTreeNodes(node, depth, hasFilter, collapsedFolders, out) {
  const folders = node.sortedFolders || [];
  for (let i = 0; i < folders.length; i++) {
    const sub = folders[i];
    const open = hasFilter || !collapsedFolders.has(sub.key);
    out.push({
      kind: "folder",
      key: `dir:${sub.key}`,
      folder: sub,
      depth,
      open,
    });
    if (open) {
      appendFlattenedTreeNodes(sub, depth + 1, hasFilter, collapsedFolders, out);
    }
  }
  const files = node.files || [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    out.push({
      kind: "file",
      key: `file:${f.id}`,
      file: f,
      depth,
    });
  }
}

export function flattenChangesTreeRows({
  multiRepo,
  treeData,
  foldedGroups,
  collapsedFolders,
  limited = false,
}) {
  const out = [];
  const { hasFilter, repoTrees } = treeData;

  if (!multiRepo) {
    for (let i = 0; i < repoTrees.length; i++) {
      appendFlattenedTreeNodes(repoTrees[i].tree, 0, hasFilter, collapsedFolders, out);
    }
  } else {
    for (let i = 0; i < repoTrees.length; i++) {
      const entry = repoTrees[i];
      const g = entry.group;
      const folded = !hasFilter && foldedGroups.has(g.repoRel);
      out.push({
        kind: "group",
        key: `group:${g.repoRel}`,
        group: g,
        folded,
        matchedCount: entry.groupFiles.length,
        totalCount: g.files.length,
        hasFilter,
      });
      if (!folded) {
        appendFlattenedTreeNodes(entry.tree, 1, hasFilter, collapsedFolders, out);
      }
    }
  }

  if (limited && out.length > 0) {
    out.push({
      kind: "limited",
      key: "limited-notice",
    });
  }

  return out;
}

export function computeVirtualWindow(
  totalRows,
  rowHeight,
  scrollTop,
  viewportHeight,
  overscan = 4,
  padY = TREE_PAD_Y,
) {
  const viewH = Math.max(80, viewportHeight || 360);
  const contentH = totalRows > 0 ? totalRows * rowHeight + padY * 2 : 0;
  const maxScroll = Math.max(0, contentH - viewH);
  const scroll = Math.max(0, Math.min(scrollTop || 0, maxScroll));

  const startIdx =
    totalRows > 0 ? Math.max(0, Math.floor((scroll - padY) / rowHeight) - overscan) : 0;
  const endIdx =
    totalRows > 0
      ? Math.min(totalRows, Math.ceil((scroll + viewH - padY) / rowHeight) + overscan)
      : 0;

  const thumbH =
    contentH > 0 ? Math.max(24, Math.min(viewH, Math.round((viewH / contentH) * viewH))) : viewH;
  const thumbTop =
    maxScroll > 0 ? Math.round((scroll / maxScroll) * Math.max(0, viewH - thumbH)) : 0;

  return {
    viewH,
    contentH,
    maxScroll,
    scroll,
    startIdx,
    endIdx,
    thumbH,
    thumbTop,
  };
}

export function computeScrollIntoView(
  rowIndex,
  totalRows,
  rowHeight,
  currentScroll,
  viewportHeight,
  padY = TREE_PAD_Y,
) {
  if (rowIndex < 0 || rowIndex >= totalRows) return currentScroll || 0;
  const { viewH, maxScroll, scroll } = computeVirtualWindow(
    totalRows,
    rowHeight,
    currentScroll,
    viewportHeight,
    0,
    padY,
  );
  if (maxScroll <= 0) return 0;
  const rowTop = rowIndex * rowHeight + padY;
  const rowBottom = rowTop + rowHeight;
  if (rowTop < scroll) {
    return Math.max(0, rowTop - padY);
  }
  if (rowBottom > scroll + viewH) {
    return Math.min(maxScroll, rowBottom - viewH + padY);
  }
  return scroll;
}
