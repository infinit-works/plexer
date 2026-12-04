/**
 * Left Outline sidebar (nested path-compressed folder/file/symbol tree with
 * bounded lazy hydration, exact canvas filter sync) and Quick Filter popover.
 */
import {
  el,
  state,
  VIEWER_TABS,
  KIND_COLORS,
  isFileNodeKind,
  escapeHtml,
  dirGroupOf,
  colorForDir,
  matchesScope,
  parseSpanRange,
  parseQuickFilterQuery,
  scoreNodeAgainstFilter,
  inferFileZone,
  requestDraw,
} from "./state.js";

const OUTLINE_FILE_CAP = 80;
const OUTLINE_SYM_CAP = 60;

const expandedFileCaps = new Set();
const expandedDirCaps = new Set();

let navHooks = {
  openInspector: () => {},
  centerOnNode: () => {},
  closeInspector: () => {},
};

export function registerOutlineNavigation(hooks) {
  navHooks = { ...navHooks, ...hooks };
}

export function toggleOutlineSidebar(forceOpen) {
  const next = typeof forceOpen === "boolean" ? forceOpen : !state.outlineOpen;
  state.outlineOpen = next;
  if (next && typeof window !== "undefined" && window.innerWidth <= 780 && state.selectedId) {
    navHooks.closeInspector?.(false);
  }
  el.outlineSidebar?.classList.toggle("collapsed", !state.outlineOpen);
  document.body?.classList?.toggle("outline-open", state.outlineOpen);
  el.outlineToggleBtn?.classList.toggle("active", state.outlineOpen);
  el.outlineToggleBtn?.setAttribute("aria-expanded", String(state.outlineOpen));
  requestDraw();
}

export function buildOutlineFileSymbolsHtml(syms, fileId = "") {
  if (!syms?.length) return "";
  const effectiveFileId = fileId || syms[0]?.path || "";
  const uncapped = !effectiveFileId || expandedFileCaps.has(effectiveFileId);
  const limit = uncapped ? syms.length : Math.min(syms.length, OUTLINE_SYM_CAP);
  const html = [];
  for (let i = 0; i < limit; i++) {
    const s = syms[i];
    const sIn = (state.wiringIn.get(s.id) ?? []).length;
    const sOut = (state.wiringOut.get(s.id) ?? []).length;
    const symSel = state.selectedId === s.id ? " selected" : "";
    const color = escapeHtml(KIND_COLORS[s.kind] ?? "#93a8ff");
    html.push(
      `<div class="outline-sym-row${symSel}" role="treeitem" tabindex="0" data-node-id="${escapeHtml(s.id)}" title="${escapeHtml(s.signature || s.name)}">` +
        `<span class="outline-sym-badge" style="color:${color}">${escapeHtml(String(s.kind || "sym").slice(0, 4))}</span>` +
        `<span class="outline-sym-name">${escapeHtml(s.name)}</span>` +
        `<span class="outline-sym-meta">←${sIn} →${sOut}</span>` +
      `</div>`
    );
  }
  if (syms.length > limit) {
    html.push(
      `<button type="button" class="outline-show-more" data-outline-more-file="${escapeHtml(effectiveFileId)}">Show ${syms.length - limit} more symbols…</button>`
    );
  }
  return html.join("");
}

const OUTLINE_FILE_KIND_LABELS = Object.freeze({
  file: "code",
  doc: "doc",
  manifest: "pkg",
  workflow: "ci",
  web: "web",
  asset: "asset",
  config: "cfg",
  other: "file",
});

function buildOutlineFileRowHtml(file, syms, dirPrefix) {
  const fIn = (state.wiringIn.get(file.id) ?? []).length;
  const fOut = (state.wiringOut.get(file.id) ?? []).length;
  const fileSel = state.selectedId === file.id ? " selected" : "";
  const shortName = dirPrefix && file.path.startsWith(dirPrefix) ? file.path.slice(dirPrefix.length) : (file.name || file.path);
  const fKind = file.kind || "file";
  const kindLabel = OUTLINE_FILE_KIND_LABELS[fKind] ?? fKind.slice(0, 4);
  const kindColor = escapeHtml(KIND_COLORS[fKind] ?? "#94a3b8");
  const metaText = syms.length > 0 ? `${syms.length}s · ←${fIn} →${fOut}` : `←${fIn} →${fOut}`;
  const chevron = syms.length > 0
    ? `<button type="button" class="outline-file-chevron" data-toggle-file="${escapeHtml(file.id)}" aria-label="Toggle symbols" title="Expand/collapse symbols">▾</button>`
    : `<span class="outline-file-chevron" aria-hidden="true" style="opacity:0.25">·</span>`;
  return (
    `<div class="outline-file-row${fileSel}" tabindex="0" data-node-id="${escapeHtml(file.id)}" data-file-path="${escapeHtml(file.path)}">` +
      `<div class="outline-file-left">${chevron}<span class="outline-file-kind-badge" style="color:${kindColor}" title="${escapeHtml(fKind)}">${escapeHtml(kindLabel)}</span><span class="outline-file-name" title="${escapeHtml(file.path)}">${escapeHtml(shortName)}</span></div>` +
      `<span class="outline-sym-meta">${metaText}</span>` +
    `</div>`
  );
}

export function buildOutlineDirBodyHtml(dir, entriesOrNode, hasSearch) {
  const html = [];
  const isNode = entriesOrNode && !Array.isArray(entriesOrNode);
  const subdirs = isNode ? (entriesOrNode.subdirs ?? []) : [];
  const entries = isNode ? (entriesOrNode.entries ?? []) : (entriesOrNode ?? []);
  const dirPrefix = dir && dir !== "(root)" ? `${dir}/` : "";
  for (const sub of subdirs) html.push(buildOutlineDirHtml(sub.key, sub, hasSearch, true));
  const limit = expandedDirCaps.has(dir) ? entries.length : Math.min(entries.length, OUTLINE_FILE_CAP);
  for (let i = 0; i < limit; i++) {
    const { file, syms } = entries[i];
    const fileCollapsed = !hasSearch && state.collapsedFiles.has(file.id);
    html.push(`<div class="outline-file${fileCollapsed ? " collapsed" : ""}" role="treeitem" aria-expanded="${!fileCollapsed}" data-file-id="${escapeHtml(file.id)}" data-file-path="${escapeHtml(file.path)}">`);
    html.push(buildOutlineFileRowHtml(file, syms, dirPrefix));
    if (syms.length > 0) {
      html.push(`<div class="outline-symbols" role="group">`);
      if (!fileCollapsed) {
        html.push(buildOutlineFileSymbolsHtml(syms));
      }
      html.push(`</div>`);
    }
    html.push(`</div>`);
  }
  if (entries.length > limit) {
    html.push(`<button type="button" class="outline-show-more" data-outline-more-dir="${escapeHtml(dir)}">Show ${entries.length - limit} more files…</button>`);
  }
  return html.join("");
}

export function buildOutlineDirHtml(dir, entriesOrNode, hasSearch, isNested = false) {
  const isNode = entriesOrNode && !Array.isArray(entriesOrNode);
  const label = isNode ? entriesOrNode.label : (dir === "(root)" ? "(root)" : `${dir}/`);
  const totalFiles = isNode ? entriesOrNode.totalFiles : (entriesOrNode?.length ?? 0);
  const dirCollapsed = !hasSearch && state.collapsedDirs.has(dir);
  const dirColor = escapeHtml(colorForDir(dir === "(root)" ? "(root)" : dirGroupOf(`${dir}/_`)));
  const nestedCls = isNested ? " is-nested" : "";

  const html = [];
  html.push(`<div class="outline-dir${nestedCls}${dirCollapsed ? " collapsed" : ""}" role="treeitem" aria-expanded="${!dirCollapsed}" data-dir-group="${escapeHtml(dir)}">`);
  html.push(
    `<div class="outline-dir-header" tabindex="0" data-toggle-dir="${escapeHtml(dir)}">` +
      `<div class="outline-dir-left">` +
        `<span class="outline-chevron" aria-hidden="true">▾</span>` +
        `<span class="outline-dir-dot" style="background:${dirColor}"></span>` +
        `<span class="outline-dir-name" title="${escapeHtml(dir)}">${escapeHtml(label)}</span>` +
      `</div>` +
      `<div class="outline-dir-meta">` +
        `<button type="button" class="outline-focus-cluster-btn" data-focus-cluster="${escapeHtml(dir)}" title="Zoom to folder cluster">Focus</button>` +
        `<span>${totalFiles}</span>` +
      `</div>` +
    `</div>`
  );
  html.push(`<div class="outline-dir-body" role="group">`);
  if (!dirCollapsed) {
    html.push(buildOutlineDirBodyHtml(dir, entriesOrNode, hasSearch));
  }
  html.push(`</div></div>`);
  return html.join("");
}

function buildNestedOutlineTree(matchedItems) {
  const root = { key: "", label: "", subdirsMap: new Map(), entries: [], totalFiles: 0 };
  const rootFiles = [];

  for (const item of matchedItems) {
    const clean = String(item.file.path || "").replace(/\\/g, "/").replace(/^\.\//, "");
    const parts = clean.split("/").filter(Boolean);
    if (parts.length <= 1) {
      rootFiles.push(item);
      continue;
    }
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const nextKey = cur.key ? `${cur.key}/${seg}` : seg;
      let child = cur.subdirsMap.get(seg);
      if (!child) {
        child = { key: nextKey, label: seg, subdirsMap: new Map(), entries: [], totalFiles: 0 };
        cur.subdirsMap.set(seg, child);
      }
      cur = child;
    }
    cur.entries.push(item);
  }

  function compressAndFinalize(node) {
    let cur = node;
    let label = cur.label;
    while (cur.entries.length === 0 && cur.subdirsMap.size === 1) {
      const only = cur.subdirsMap.values().next().value;
      label = label ? `${label}/${only.label}` : only.label;
      cur = only;
    }
    const subdirs = [...cur.subdirsMap.values()]
      .map(compressAndFinalize)
      .sort((a, b) => a.label.localeCompare(b.label));
    const totalFiles = cur.entries.length + subdirs.reduce((acc, s) => acc + s.totalFiles, 0);
    return {
      key: cur.key,
      label: `${label}/`,
      subdirs,
      entries: cur.entries,
      totalFiles,
    };
  }

  const topNodes = [];
  if (rootFiles.length > 0) {
    topNodes.push({
      key: "(root)",
      label: "(root)",
      subdirs: [],
      entries: rootFiles,
      totalFiles: rootFiles.length,
    });
  }
  const dirChildren = [...root.subdirsMap.values()]
    .map(compressAndFinalize)
    .sort((a, b) => a.label.localeCompare(b.label));
  topNodes.push(...dirChildren);

  const byDir = new Map();
  const indexNode = (node) => {
    byDir.set(node.key, node);
    for (const sub of node.subdirs) indexNode(sub);
  };
  for (const t of topNodes) indexNode(t);
  return { topNodes, byDir };
}

function filterOutlineSymbolsForFile(f, legendFilter, isSymbolsTab, parsedQuery) {
  let syms = state.fileSymbols.get(f.path) ?? [];
  if (legendFilter && isSymbolsTab) syms = syms.filter((s) => s.kind === legendFilter);
  if (!parsedQuery) return syms;
  return syms.filter((s) => {
    const range = parseSpanRange(s.span);
    return scoreNodeAgainstFilter(
      { id: s.id, label: s.name, sublabel: f.name, path: s.path, startLine: range?.start ?? null, endLine: range?.end ?? null, raw: s },
      parsedQuery
    ) > 0;
  });
}

function collectMatchedOutlineItems(files) {
  const parsedQuery = state.search ? parseQuickFilterQuery(state.search) : null;
  const legendFilter = state.legendFilter;
  const isSymbolsTab = state.activeTab === VIEWER_TABS.SYMBOLS;
  const colorByKind = state.activeTab === VIEWER_TABS.FILES && state.fileColorBy === "kind";
  const matchedItems = [];
  const symsByFile = new Map();
  let matchedSymbols = 0, matchedFiles = 0;

  for (const f of files) {
    if (!matchesScope(f.path)) continue;
    if (legendFilter && !isSymbolsTab && (colorByKind ? (f.kind || "file") : dirGroupOf(f.path)) !== legendFilter) continue;
    const syms = filterOutlineSymbolsForFile(f, legendFilter, isSymbolsTab, parsedQuery);
    const fileHit = !parsedQuery || scoreNodeAgainstFilter(
      { id: f.id, label: f.name, sublabel: dirGroupOf(f.path), path: f.path, raw: f },
      parsedQuery
    ) > 0;
    if ((!fileHit && syms.length === 0) || (legendFilter && isSymbolsTab && syms.length === 0)) continue;
    matchedFiles++;
    matchedSymbols += syms.length;
    matchedItems.push({ file: f, syms });
    symsByFile.set(f.id, syms);
    if (f.path !== f.id) symsByFile.set(f.path, syms);
  }
  return { matchedItems, symsByFile, matchedFiles, matchedSymbols };
}

export function renderOutlineView(preserveScroll = true) {
  if (!el.outlineList) return;
  const prevScrollTop = el.outlineList.scrollTop;
  const cg = state.codeGraph;
  state.lastOutlineKey = `${cg?.nodes?.length ?? 0}::${state.scopeFilter}::${state.legendFilter || ""}::${state.fileColorBy || "dir"}::${state.search}`;
  if (!cg?.nodes?.length) {
    state.outlineByDir = new Map();
    state.outlineSymsByFile = new Map();
    if (el.outlineCount) el.outlineCount.textContent = "0";
    const errText = state.loadError ? escapeHtml(state.loadError) : `No wiring graph found — run <code>plexer build</code> first.`;
    el.outlineList.innerHTML = `<div class="empty-state">${errText}</div>`;
    return;
  }
  if (state.outlineCachedGraph !== cg) {
    state.outlineCachedGraph = cg;
    state.outlineSortedFiles = cg.nodes
      .filter((n) => isFileNodeKind(n.kind))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  const files = state.outlineSortedFiles;
  if (!state.filesCollapseInitialized && files.length > 8) {
    state.filesCollapseInitialized = true;
    for (const f of files) state.collapsedFiles.add(f.id);
  }

  const { matchedItems, symsByFile, matchedFiles, matchedSymbols } = collectMatchedOutlineItems(files);
  const { topNodes, byDir } = buildNestedOutlineTree(matchedItems);
  state.outlineByDir = byDir;
  state.outlineSymsByFile = symsByFile;

  if (el.outlineCount) {
    const symLabel = matchedSymbols >= 1000 ? `${(matchedSymbols / 1000).toFixed(1)}k` : `${matchedSymbols}`;
    el.outlineCount.textContent = `${matchedFiles}f / ${symLabel}s`;
  }
  if (topNodes.length === 0) {
    el.outlineList.innerHTML = `<div class="empty-state">No files or symbols match "${escapeHtml(state.search || state.legendFilter || state.scopeFilter)}".</div>`;
    return;
  }
  const hasSearch = Boolean(state.search);
  el.outlineList.innerHTML = topNodes.map((node) => buildOutlineDirHtml(node.key, node, hasSearch, false)).join("");
  if (preserveScroll) el.outlineList.scrollTop = prevScrollTop;
}

export function expandOutlineDirCap(dirKey) {
  if (!dirKey) return;
  expandedDirCaps.add(dirKey);
  const dirEl = el.outlineList?.querySelector(`[data-dir-group="${CSS.escape(dirKey)}"]`);
  const node = state.outlineByDir?.get(dirKey);
  const body = dirEl?.querySelector(":scope > .outline-dir-body");
  if (body && node) {
    body.innerHTML = buildOutlineDirBodyHtml(dirKey, node, Boolean(state.search));
  }
}

export function expandOutlineFileCap(fileId) {
  if (!fileId) return;
  expandedFileCaps.add(fileId);
  const fileEl = el.outlineList?.querySelector(`[data-file-id="${CSS.escape(fileId)}"]`)
    ?? el.outlineList?.querySelector(`[data-file-path="${CSS.escape(fileId)}"]`);
  const symWrap = fileEl?.querySelector(":scope > .outline-symbols");
  const syms = state.outlineSymsByFile?.get(fileId) ?? state.fileSymbols.get(fileId);
  if (symWrap && syms?.length) {
    symWrap.innerHTML = buildOutlineFileSymbolsHtml(syms, fileId);
  }
}

export function hydrateOutlineDirEl(dirEl, dir) {
  if (!dirEl) return;
  const dirBody = dirEl.querySelector(":scope > .outline-dir-body");
  if (dirBody && dirBody.childElementCount === 0) {
    const entryNode = state.outlineByDir?.get(dir);
    if (entryNode) dirBody.innerHTML = buildOutlineDirBodyHtml(dir, entryNode, Boolean(state.search));
  }
}

export function hydrateOutlineFileEl(fileEl, fileId) {
  if (!fileEl) return;
  const symWrap = fileEl.querySelector(":scope > .outline-symbols");
  if (symWrap && symWrap.childElementCount === 0) {
    const syms = state.outlineSymsByFile?.get(fileId) ?? state.fileSymbols.get(fileId);
    if (syms?.length) symWrap.innerHTML = buildOutlineFileSymbolsHtml(syms, fileId);
  }
}

function findOutlineAncestorDirKeys(relPath) {
  const clean = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 1) return ["(root)"];
  const out = [];
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i];
    if (state.outlineByDir?.has(acc)) out.push(acc);
  }
  return out;
}

function expandOutlineAncestorsForNode(wNode) {
  if (!wNode?.path) return;
  for (const dirKey of findOutlineAncestorDirKeys(wNode.path)) {
    state.collapsedDirs.delete(dirKey);
    const dirEl = el.outlineList.querySelector(`[data-dir-group="${CSS.escape(dirKey)}"]`);
    if (dirEl) {
      dirEl.classList.remove("collapsed");
      dirEl.setAttribute("aria-expanded", "true");
      hydrateOutlineDirEl(dirEl, dirKey);
    }
  }
  if (isFileNodeKind(wNode.kind)) return;
  const fileEl = el.outlineList.querySelector(`[data-file-path="${CSS.escape(wNode.path)}"]`);
  const fileId = fileEl?.dataset.fileId || wNode.path;
  state.collapsedFiles.delete(fileId);
  if (fileEl) {
    fileEl.classList.remove("collapsed");
    fileEl.setAttribute("aria-expanded", "true");
    hydrateOutlineFileEl(fileEl, fileId);
  }
}

export function syncOutlineSelection(selectedId, scrollIntoView = true) {
  if (!el.outlineList) return;
  if (selectedId) expandOutlineAncestorsForNode(state.wiringById.get(selectedId));
  for (const row of el.outlineList.querySelectorAll(".selected")) row.classList.remove("selected");
  if (!selectedId) return;
  const activeRow = el.outlineList.querySelector(`[data-node-id="${CSS.escape(selectedId)}"]`);
  if (!activeRow) return;
  activeRow.classList.add("selected");
  if (scrollIntoView && state.outlineOpen) {
    activeRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

export function renderQuickFilterPopover() {
  const pop = el.quickFilterPopover;
  if (!pop) return;
  const isFocused = document.activeElement === el.searchInput;
  if (!isFocused) {
    pop.classList.add("hidden");
    el.searchInput?.setAttribute("aria-expanded", "false");
    el.searchInput?.removeAttribute("aria-activedescendant");
    return;
  }

  const issueCounts = new Map();
  const zoneSet = new Set(["production", "test"]);
  for (const [fPath, fh] of Object.entries(state.health?.by_file ?? {})) {
    zoneSet.add(inferFileZone(fPath, fh));
    for (const iss of fh.issues ?? []) {
      if (iss?.detector) issueCounts.set(iss.detector, (issueCounts.get(iss.detector) || 0) + 1);
    }
  }
  const topIssues = [...issueCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const workers = state.contextGraph?.meta?.workers ?? [];

  const sections = [];
  if (topIssues.length > 0) {
    const chips = topIssues
      .map(([det, cnt]) => `<button type="button" class="quick-filter-chip" data-qf-token="@issue:${escapeHtml(det)}">@issue:${escapeHtml(det)} (${cnt})</button>`)
      .join("");
    sections.push(`<div class="quick-filter-group"><div class="quick-filter-title">Issues</div><div class="quick-filter-chips">${chips}</div></div>`);
  }
  const zoneChips = [...zoneSet]
    .slice(0, 5)
    .map((z) => `<button type="button" class="quick-filter-chip" data-qf-token="@zone:${escapeHtml(z)}">@zone:${escapeHtml(z)}</button>`)
    .join("");
  sections.push(`<div class="quick-filter-group"><div class="quick-filter-title">Zones</div><div class="quick-filter-chips">${zoneChips}</div></div>`);

  if (workers.length > 0) {
    const wChips = workers
      .slice(0, 6)
      .map((w) => `<button type="button" class="quick-filter-chip" data-qf-token="@swarm:${escapeHtml(w.name)}">@swarm:${escapeHtml(w.name)}</button>`)
      .join("");
    sections.push(`<div class="quick-filter-group"><div class="quick-filter-title">Swarm</div><div class="quick-filter-chips">${wChips}</div></div>`);
  }

  let activeOptId = "";
  if (state.searchMatches.length > 0) {
    const hitRows = state.searchMatches
      .slice(0, 8)
      .map((n, idx) => {
        const isActive = idx === state.quickFilterHitIndex;
        const optId = `qf-opt-${idx}`;
        if (isActive) activeOptId = optId;
        const activeCls = isActive ? " active" : "";
        const loc = n.path ? (n.span ? `${n.path}:${n.span}` : n.path) : "";
        return (
          `<button type="button" id="${optId}" role="option" aria-selected="${isActive}" class="quick-filter-hit${activeCls}" data-qf-jump="${escapeHtml(n.id)}">` +
            `<span>${escapeHtml(n.label ?? n.id)}</span>` +
            `<span class="quick-filter-hit-path">${escapeHtml(loc)}</span>` +
          `</button>`
        );
      })
      .join("");
    sections.push(`<div class="quick-filter-group"><div class="quick-filter-title">Matches (${state.searchMatches.length})</div>${hitRows}</div>`);
  }

  pop.innerHTML = sections.join("");
  pop.classList.remove("hidden");
  el.searchInput?.setAttribute("aria-expanded", "true");
  if (activeOptId) {
    el.searchInput?.setAttribute("aria-activedescendant", activeOptId);
    pop.querySelector(`#${activeOptId}`)?.scrollIntoView({ block: "nearest" });
  } else {
    el.searchInput?.removeAttribute("aria-activedescendant");
  }
}

export function updateSearchMatches() {
  state.searchMatches = [];
  state.searchMatchIds.clear();
  state.searchMatchIndex = -1;
  state.quickFilterHitIndex = -1;

  const outlineKey = `${state.codeGraph?.nodes?.length ?? 0}::${state.scopeFilter}::${state.legendFilter || ""}::${state.fileColorBy || "dir"}::${state.search}`;
  if (outlineKey !== state.lastOutlineKey) {
    renderOutlineView(false);
  }

  const raw = state.search.trim();
  if (!raw) {
    if (el.searchCount) el.searchCount.textContent = "";
    renderQuickFilterPopover();
    requestDraw();
    return;
  }

  const parsed = parseQuickFilterQuery(raw);
  const scored = [];
  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    const score = scoreNodeAgainstFilter(n, parsed);
    if (score > 0) {
      scored.push({ n, score });
      state.searchMatchIds.add(n.id);
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.n.degree ?? 0) - (a.n.degree ?? 0) || a.n.id.localeCompare(b.n.id);
  });

  state.searchMatches = scored.map((it) => it.n);
  if (el.searchCount) el.searchCount.textContent = `${state.searchMatches.length}`;
  renderQuickFilterPopover();
  requestDraw();
}

export function cycleSearchMatch(delta = 1) {
  if (!state.searchMatches.length) return;
  const total = state.searchMatches.length;
  state.searchMatchIndex =
    state.searchMatchIndex < 0
      ? delta >= 0
        ? 0
        : total - 1
      : (state.searchMatchIndex + delta + total) % total;
  const target = state.searchMatches[state.searchMatchIndex];
  if (el.searchCount) el.searchCount.textContent = `${state.searchMatchIndex + 1}/${total}`;
  navHooks.openInspector(target.id, false);
  navHooks.centerOnNode(target, true);
}
