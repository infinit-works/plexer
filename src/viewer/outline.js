/**
 * Left Outline sidebar (lazy-hydrated directory/file/symbol tree) and Quick Filter popover.
 */
import {
  el,
  state,
  KIND_COLORS,
  escapeHtml,
  dirGroupOf,
  colorForDir,
  matchesFilter,
  parseQuickFilterQuery,
  scoreNodeAgainstFilter,
  inferFileZone,
  requestDraw,
} from "./state.js";

let navHooks = {
  openInspector: () => {},
  centerOnNode: () => {},
};

export function registerOutlineNavigation(hooks) {
  navHooks = { ...navHooks, ...hooks };
}

export function toggleOutlineSidebar(forceOpen) {
  state.outlineOpen = typeof forceOpen === "boolean" ? forceOpen : !state.outlineOpen;
  el.outlineSidebar?.classList.toggle("collapsed", !state.outlineOpen);
  el.outlineToggleBtn?.classList.toggle("active", state.outlineOpen);
  el.outlineToggleBtn?.setAttribute("aria-expanded", String(state.outlineOpen));
  requestDraw();
}

export function buildOutlineFileSymbolsHtml(syms) {
  if (!syms?.length) return "";
  const html = [];
  for (const s of syms) {
    const sIn = (state.wiringIn.get(s.id) ?? []).length;
    const sOut = (state.wiringOut.get(s.id) ?? []).length;
    const symSel = state.selectedId === s.id ? " selected" : "";
    html.push(
      `<div class="outline-sym-row${symSel}" data-node-id="${escapeHtml(s.id)}" title="${escapeHtml(s.signature || s.name)}">` +
        `<span class="outline-sym-badge" style="color:${KIND_COLORS[s.kind] ?? "#93a8ff"}">${escapeHtml(s.kind.slice(0, 4))}</span>` +
        `<span class="outline-sym-name">${escapeHtml(s.name)}</span>` +
        `<span class="outline-sym-meta">←${sIn} →${sOut}</span>` +
      `</div>`
    );
  }
  return html.join("");
}

export function buildOutlineDirBodyHtml(dir, entries, hasSearch) {
  const html = [];
  for (const { file, syms } of entries) {
    const fIn = (state.wiringIn.get(file.id) ?? []).length;
    const fOut = (state.wiringOut.get(file.id) ?? []).length;
    const fileSel = state.selectedId === file.id ? " selected" : "";
    const fileCollapsed = !hasSearch && state.collapsedFiles.has(file.id);
    const shortName = file.path.startsWith(dir + "/") ? file.path.slice(dir.length + 1) : file.path;
    html.push(`<div class="outline-file${fileCollapsed ? " collapsed" : ""}" data-file-id="${escapeHtml(file.id)}">`);
    html.push(
      `<div class="outline-file-row${fileSel}" data-node-id="${escapeHtml(file.id)}" data-file-path="${escapeHtml(file.path)}">` +
        `<div class="outline-file-left">` +
          (syms.length > 0
            ? `<span class="outline-file-chevron" data-toggle-file="${escapeHtml(file.id)}" title="Expand/collapse symbols">▾</span>`
            : `<span class="outline-file-chevron" style="opacity:0.25">·</span>`) +
          `<span class="outline-file-name" title="${escapeHtml(file.path)}">${escapeHtml(shortName)}</span>` +
        `</div>` +
        `<span class="outline-sym-meta">${syms.length}s · ←${fIn} →${fOut}</span>` +
      `</div>`
    );
    if (syms.length > 0) {
      html.push(`<div class="outline-symbols">`);
      if (!fileCollapsed) {
        html.push(buildOutlineFileSymbolsHtml(syms));
      }
      html.push(`</div>`);
    }
    html.push(`</div>`);
  }
  return html.join("");
}

export function buildOutlineDirHtml(dir, entries, hasSearch) {
  const html = [];
  const dirCollapsed = !hasSearch && state.collapsedDirs.has(dir);
  const dirColor = colorForDir(dir);
  html.push(`<div class="outline-dir${dirCollapsed ? " collapsed" : ""}" data-dir-group="${escapeHtml(dir)}">`);
  html.push(
    `<div class="outline-dir-header" data-toggle-dir="${escapeHtml(dir)}">` +
      `<div class="outline-dir-left">` +
        `<span class="outline-chevron">▾</span>` +
        `<span class="outline-dir-dot" style="background:${dirColor}"></span>` +
        `<span class="outline-dir-name">${escapeHtml(dir)}/</span>` +
      `</div>` +
      `<div class="outline-dir-meta">` +
        `<button type="button" class="outline-focus-cluster-btn" data-focus-cluster="${escapeHtml(dir)}" title="Zoom to directory cluster">Focus</button>` +
        `<span>${entries.length}</span>` +
      `</div>` +
    `</div>`
  );
  html.push(`<div class="outline-dir-body">`);
  if (!dirCollapsed) {
    html.push(buildOutlineDirBodyHtml(dir, entries, hasSearch));
  }
  html.push(`</div></div>`);
  return html.join("");
}

export function renderOutlineView(preserveScroll = true) {
  if (!el.outlineList) return;
  const prevScrollTop = el.outlineList.scrollTop;
  const cg = state.codeGraph;
  state.lastOutlineKey = `${cg?.nodes?.length ?? 0}::${state.scopeFilter}::${state.search}`;
  if (!cg?.nodes?.length) {
    state.outlineByDir = new Map();
    state.outlineSymsByFile = new Map();
    if (el.outlineCount) el.outlineCount.textContent = "0";
    el.outlineList.innerHTML = `<div class="empty-state">No wiring graph found — run <code>plexer build</code> first.</div>`;
    return;
  }

  if (state.outlineCachedGraph !== cg || state.outlineCachedNodes !== cg.nodes) {
    state.outlineCachedGraph = cg;
    state.outlineCachedNodes = cg.nodes;
    state.outlineSortedFiles = cg.nodes
      .filter((n) => n.kind === "file")
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  const files = state.outlineSortedFiles;

  if (!state.filesCollapseInitialized && files.length > 8) {
    state.filesCollapseInitialized = true;
    for (const f of files) {
      state.collapsedFiles.add(f.id);
    }
  }

  const byDir = new Map();
  const symsByFile = new Map();
  let matchedSymbols = 0;
  let matchedFiles = 0;

  for (const f of files) {
    const allSyms = state.fileSymbols.get(f.path) ?? [];
    const syms = state.search ? allSyms.filter((s) => matchesFilter(s.path, s.name)) : allSyms;
    const fileHit = matchesFilter(f.path, f.name);
    if (!fileHit && (!state.search || syms.length === 0)) continue;
    matchedFiles++;
    matchedSymbols += syms.length;
    const dir = dirGroupOf(f.path);
    const list = byDir.get(dir) ?? [];
    list.push({ file: f, syms });
    byDir.set(dir, list);
    symsByFile.set(f.id, syms);
  }
  state.outlineByDir = byDir;
  state.outlineSymsByFile = symsByFile;

  if (el.outlineCount) {
    el.outlineCount.textContent = `${matchedFiles}f · ${matchedSymbols}s`;
  }

  if (byDir.size === 0) {
    el.outlineList.innerHTML = `<div class="empty-state">No files or symbols match "${escapeHtml(state.search)}".</div>`;
    return;
  }

  const hasSearch = Boolean(state.search);
  const html = [];
  for (const [dir, entries] of byDir) {
    html.push(buildOutlineDirHtml(dir, entries, hasSearch));
  }
  el.outlineList.innerHTML = html.join("");
  if (preserveScroll) {
    el.outlineList.scrollTop = prevScrollTop;
  }
}

export function hydrateOutlineDirEl(dirEl, dir) {
  if (!dirEl) return;
  const dirBody = dirEl.querySelector(".outline-dir-body");
  if (dirBody && dirBody.childElementCount === 0) {
    const entries = state.outlineByDir?.get(dir);
    if (entries) dirBody.innerHTML = buildOutlineDirBodyHtml(dir, entries, Boolean(state.search));
  }
}

export function hydrateOutlineFileEl(fileEl, fileId) {
  if (!fileEl) return;
  const symWrap = fileEl.querySelector(".outline-symbols");
  if (symWrap && symWrap.childElementCount === 0) {
    const syms = state.outlineSymsByFile?.get(fileId) ?? state.fileSymbols.get(fileId);
    if (syms?.length) symWrap.innerHTML = buildOutlineFileSymbolsHtml(syms);
  }
}

export function syncOutlineSelection(selectedId, scrollIntoView = true) {
  if (!el.outlineList) return;
  if (selectedId) {
    const wNode = state.wiringById.get(selectedId);
    if (wNode?.path) {
      const dir = dirGroupOf(wNode.path);
      state.collapsedDirs.delete(dir);
      const dirEl = el.outlineList.querySelector(`[data-dir-group="${CSS.escape(dir)}"]`);
      if (dirEl) {
        dirEl.classList.remove("collapsed");
        hydrateOutlineDirEl(dirEl, dir);
      }
      if (wNode.kind !== "file") {
        state.collapsedFiles.delete(wNode.path);
        const fileEl = el.outlineList.querySelector(`[data-file-id="${CSS.escape(wNode.path)}"]`);
        if (fileEl) {
          fileEl.classList.remove("collapsed");
          hydrateOutlineFileEl(fileEl, wNode.path);
        }
      }
    }
  }

  for (const row of el.outlineList.querySelectorAll(".selected")) {
    row.classList.remove("selected");
  }
  if (!selectedId) return;
  const activeRow = el.outlineList.querySelector(`[data-node-id="${CSS.escape(selectedId)}"]`);
  if (activeRow) {
    activeRow.classList.add("selected");
    if (scrollIntoView && state.outlineOpen) {
      activeRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }
}

export function renderQuickFilterPopover() {
  const pop = el.quickFilterPopover;
  if (!pop) return;
  const isFocused = document.activeElement === el.searchInput;
  if (!isFocused) {
    pop.classList.add("hidden");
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

  if (state.searchMatches.length > 0) {
    const hitRows = state.searchMatches
      .slice(0, 8)
      .map((n, idx) => {
        const activeCls = idx === state.quickFilterHitIndex ? " active" : "";
        const loc = n.path ? (n.span ? `${n.path}:${n.span}` : n.path) : "";
        return (
          `<button type="button" class="quick-filter-hit${activeCls}" data-qf-jump="${escapeHtml(n.id)}">` +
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
}

export function updateSearchMatches() {
  state.searchMatches = [];
  state.searchMatchIds.clear();
  state.searchMatchIndex = -1;
  state.quickFilterHitIndex = -1;

  const outlineKey = `${state.codeGraph?.nodes?.length ?? 0}::${state.scopeFilter}::${state.search}`;
  if (outlineKey !== state.lastOutlineKey) {
    renderOutlineView(false);
  }

  const raw = state.search.trim();
  if (!raw) {
    el.searchCount.textContent = "";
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
  el.searchCount.textContent = `${state.searchMatches.length}`;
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
  el.searchCount.textContent = `${state.searchMatchIndex + 1}/${total}`;
  navHooks.openInspector(target.id, true);
  navHooks.centerOnNode(target, true);
}
