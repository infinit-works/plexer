/**
 * Left Outline sidebar (nested path-compressed folder/file/symbol tree with bounded lazy hydration)
 * and Quick Filter popover.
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
    resolveThemeAccentColor,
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
const CHEVRON_SVG = `<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

let navHooks = { openInspector: () => {}, centerOnNode: () => {}, closeInspector: () => {} };
export function registerOutlineNavigation(hooks) {
    navHooks = { ...navHooks, ...hooks };
}

export function toggleOutlineSidebar(forceOpen) {
    const next = typeof forceOpen === "boolean" ? forceOpen : !state.outlineOpen;
    state.outlineOpen = next;
    if (next && typeof window !== "undefined" && window.innerWidth <= 780 && state.selectedId)
        navHooks.closeInspector?.(false);
    el.outlineSidebar?.classList.toggle("collapsed", !next);
    document.body?.classList?.toggle("outline-open", next);
    el.outlineToggleBtn?.classList.toggle("active", next);
    el.outlineToggleBtn?.setAttribute("aria-expanded", String(next));
    requestDraw();
}

function buildOutlineFileSymbolsHtml(syms, fileId = "") {
    if (!syms?.length) return "";
    const effId = fileId || syms[0]?.path || "";
    const limit = !effId || expandedFileCaps.has(effId) ? syms.length : Math.min(syms.length, OUTLINE_SYM_CAP);
    const html = [];
    for (let i = 0; i < limit; i++) {
        const s = syms[i];
        const sIn = (state.wiringIn.get(s.id) ?? []).length,
            sOut = (state.wiringOut.get(s.id) ?? []).length;
        const color = escapeHtml(KIND_COLORS[s.kind] ?? "#93a8ff");
        html.push(
            `<div class="outline-sym-row${state.selectedId === s.id ? " selected" : ""}" role="treeitem" tabindex="0" data-node-id="${escapeHtml(s.id)}" title="${escapeHtml(s.signature || s.name)}">` +
                `<span class="outline-sym-badge" style="--kind-color:${color}">${escapeHtml(String(s.kind || "sym").slice(0, 4))}</span>` +
                `<span class="outline-sym-name">${escapeHtml(s.name)}</span><span class="outline-sym-meta">←${sIn} →${sOut}</span></div>`,
        );
    }
    if (syms.length > limit) {
        html.push(
            `<button type="button" class="outline-show-more" data-outline-more-file="${escapeHtml(effId)}">Show ${syms.length - limit} more symbols…</button>`,
        );
    }
    return html.join("");
}

function buildOutlineFileRowHtml(file, syms, dirPrefix) {
    const fIn = (state.wiringIn.get(file.id) ?? []).length,
        fOut = (state.wiringOut.get(file.id) ?? []).length;
    const shortName =
        dirPrefix && file.path.startsWith(dirPrefix) ? file.path.slice(dirPrefix.length) : file.name || file.path;
    const fKind = file.kind || "file",
        kindLabel = OUTLINE_FILE_KIND_LABELS[fKind] ?? fKind.slice(0, 4);
    const meta = syms.length > 0 ? `${syms.length}s · ←${fIn} →${fOut}` : `←${fIn} →${fOut}`;
    const chevron =
        syms.length > 0
            ? `<button type="button" class="outline-file-chevron" data-toggle-file="${escapeHtml(file.id)}" aria-label="Toggle symbols" title="Expand/collapse symbols">${CHEVRON_SVG}</button>`
            : `<span class="outline-file-chevron" aria-hidden="true" style="opacity:0.25">·</span>`;
    return (
        `<div class="outline-file-row${state.selectedId === file.id ? " selected" : ""}" tabindex="0" data-node-id="${escapeHtml(file.id)}" data-file-path="${escapeHtml(file.path)}">` +
        `<div class="outline-file-left">${chevron}<span class="outline-file-kind-badge" style="--kind-color:${escapeHtml(KIND_COLORS[fKind] ?? "#8d90a0")}" title="${escapeHtml(fKind)}">${escapeHtml(kindLabel)}</span>` +
        `<span class="outline-file-name" title="${escapeHtml(file.path)}">${escapeHtml(shortName)}</span></div><span class="outline-sym-meta">${meta}</span></div>`
    );
}

export function buildOutlineDirBodyHtml(dir, entriesOrNode, hasSearch) {
    const html = [];
    const isNode = entriesOrNode && !Array.isArray(entriesOrNode);
    const entries = isNode ? (entriesOrNode.entries ?? []) : (entriesOrNode ?? []);
    const dirPrefix = dir && dir !== "(root)" ? `${dir}/` : "";
    for (const sub of isNode ? (entriesOrNode.subdirs ?? []) : [])
        html.push(buildOutlineDirHtml(sub.key, sub, hasSearch, true));
    const limit = expandedDirCaps.has(dir) ? entries.length : Math.min(entries.length, OUTLINE_FILE_CAP);
    for (let i = 0; i < limit; i++) {
        const { file, syms } = entries[i];
        const fileCollapsed = !hasSearch && state.collapsedFiles.has(file.id);
        html.push(
            `<div class="outline-file${fileCollapsed ? " collapsed" : ""}" role="treeitem" aria-expanded="${!fileCollapsed}" data-file-id="${escapeHtml(file.id)}" data-file-path="${escapeHtml(file.path)}">`,
        );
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
        html.push(
            `<button type="button" class="outline-show-more" data-outline-more-dir="${escapeHtml(dir)}">Show ${entries.length - limit} more files…</button>`,
        );
    }
    return html.join("");
}

function buildOutlineDirHtml(dir, entriesOrNode, hasSearch, isNested = false) {
    const isNode = entriesOrNode && !Array.isArray(entriesOrNode);
    const label = isNode ? entriesOrNode.label : dir === "(root)" ? "(root)" : `${dir}/`;
    const totalFiles = isNode ? entriesOrNode.totalFiles : (entriesOrNode?.length ?? 0);
    const dirCollapsed = !hasSearch && state.collapsedDirs.has(dir);
    const dirColor = escapeHtml(
        resolveThemeAccentColor(colorForDir(dir === "(root)" ? "(root)" : dirGroupOf(`${dir}/_`))),
    );
    return (
        `<div class="outline-dir${isNested ? " is-nested" : ""}${dirCollapsed ? " collapsed" : ""}" role="treeitem" aria-expanded="${!dirCollapsed}" data-dir-group="${escapeHtml(dir)}">` +
        `<div class="outline-dir-header" tabindex="0" data-toggle-dir="${escapeHtml(dir)}"><div class="outline-dir-left">` +
        `<span class="outline-chevron" aria-hidden="true">${CHEVRON_SVG}</span><span class="outline-dir-dot" style="background:${dirColor}"></span>` +
        `<span class="outline-dir-name" title="${escapeHtml(dir)}">${escapeHtml(label)}</span></div>` +
        `<div class="outline-dir-meta"><button type="button" class="outline-focus-cluster-btn" data-focus-cluster="${escapeHtml(dir)}" title="Zoom to folder cluster">Focus</button><span>${totalFiles}</span></div></div>` +
        `<div class="outline-dir-body" role="group">${dirCollapsed ? "" : buildOutlineDirBodyHtml(dir, entriesOrNode, hasSearch)}</div></div>`
    );
}

function buildNestedOutlineTree(matchedItems) {
    const root = { key: "", label: "", subdirsMap: new Map(), entries: [] },
        rootFiles = [];
    for (const item of matchedItems) {
        const parts = String(item.file.path || "")
            .replace(/\\/g, "/")
            .replace(/^\.\//, "")
            .split("/")
            .filter(Boolean);
        if (parts.length <= 1) {
            rootFiles.push(item);
            continue;
        }
        let cur = root;
        for (let i = 0; i < parts.length - 1; i++) {
            const seg = parts[i],
                nextKey = cur.key ? `${cur.key}/${seg}` : seg;
            let child = cur.subdirsMap.get(seg);
            if (!child)
                cur.subdirsMap.set(seg, (child = { key: nextKey, label: seg, subdirsMap: new Map(), entries: [] }));
            cur = child;
        }
        cur.entries.push(item);
    }
    const finalize = (node) => {
        let cur = node,
            label = cur.label;
        while (cur.entries.length === 0 && cur.subdirsMap.size === 1) {
            const only = cur.subdirsMap.values().next().value;
            label = label ? `${label}/${only.label}` : only.label;
            cur = only;
        }
        const subdirs = [...cur.subdirsMap.values()].map(finalize).sort((a, b) => a.label.localeCompare(b.label));
        return {
            key: cur.key,
            label: `${label}/`,
            subdirs,
            entries: cur.entries,
            totalFiles: cur.entries.length + subdirs.reduce((a, s) => a + s.totalFiles, 0),
        };
    };
    const topNodes =
        rootFiles.length > 0
            ? [{ key: "(root)", label: "(root)", subdirs: [], entries: rootFiles, totalFiles: rootFiles.length }]
            : [];
    topNodes.push(...[...root.subdirsMap.values()].map(finalize).sort((a, b) => a.label.localeCompare(b.label)));
    const byDir = new Map();
    const indexNode = (node) => {
        byDir.set(node.key, node);
        for (const sub of node.subdirs) indexNode(sub);
    };
    for (const t of topNodes) indexNode(t);
    return { topNodes, byDir };
}

const outlineFilterScratch = { id: "", label: "", sublabel: "", path: "", startLine: null, endLine: null, raw: null };

function collectMatchedOutlineItems(files) {
    const parsed = state.search ? parseQuickFilterQuery(state.search) : null;
    const legend = state.legendFilter,
        isSyms = state.activeTab === VIEWER_TABS.SYMBOLS;
    const colorByKind = state.activeTab === VIEWER_TABS.FILES && state.fileColorBy === "kind";
    const matchedItems = [],
        symsByFile = new Map();
    let matchedFiles = 0,
        matchedSymbols = 0;
    for (const f of files) {
        if (!matchesScope(f.path)) continue;
        if (legend && !isSyms && (colorByKind ? f.kind || "file" : dirGroupOf(f.path)) !== legend) continue;
        let syms = state.fileSymbols.get(f.path) ?? [];
        if (legend && isSyms) syms = syms.filter((s) => s.kind === legend);
        if (parsed)
            syms = syms.filter((s) => {
                const r = parseSpanRange(s.span);
                outlineFilterScratch.id = s.id;
                outlineFilterScratch.label = s.name;
                outlineFilterScratch.sublabel = f.name;
                outlineFilterScratch.path = s.path;
                outlineFilterScratch.startLine = r?.start ?? null;
                outlineFilterScratch.endLine = r?.end ?? null;
                outlineFilterScratch.raw = s;
                return scoreNodeAgainstFilter(outlineFilterScratch, parsed) > 0;
            });
        let fileHit = true;
        if (parsed) {
            outlineFilterScratch.id = f.id;
            outlineFilterScratch.label = f.name;
            outlineFilterScratch.sublabel = dirGroupOf(f.path);
            outlineFilterScratch.path = f.path;
            outlineFilterScratch.startLine = null;
            outlineFilterScratch.endLine = null;
            outlineFilterScratch.raw = f;
            fileHit = scoreNodeAgainstFilter(outlineFilterScratch, parsed) > 0;
        }
        if ((!fileHit && syms.length === 0) || (legend && isSyms && syms.length === 0)) continue;
        matchedFiles++;
        matchedSymbols += syms.length;
        matchedItems.push({ file: f, syms });
        symsByFile.set(f.id, syms);
        if (f.path !== f.id) symsByFile.set(f.path, syms);
    }
    return { matchedItems, symsByFile, matchedFiles, matchedSymbols };
}

/** Changes when the outline has to be drawn again. */
const outlineContentKey = () =>
    [
        state.codeGraph?.nodes?.length ?? 0,
        state.scopeFilter,
        state.legendFilter || "",
        state.fileColorBy || "dir",
        state.search,
    ].join("::");

export function renderOutlineView(preserveScroll = true) {
    if (!el.outlineList) return;
    const prevScrollTop = el.outlineList.scrollTop,
        cg = state.codeGraph;
    state.lastOutlineKey = outlineContentKey();
    if (!cg?.nodes?.length) {
        state.outlineByDir = new Map();
        state.outlineSymsByFile = new Map();
        if (el.outlineCount) el.outlineCount.textContent = "0";
        el.outlineList.innerHTML = `<div class="empty-state">${state.loadError ? escapeHtml(state.loadError) : "No wiring graph found — run <code>plexer build</code> first."}</div>`;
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
    if (el.outlineCount)
        el.outlineCount.textContent = `${matchedFiles}f / ${matchedSymbols >= 1000 ? `${(matchedSymbols / 1000).toFixed(1)}k` : matchedSymbols}s`;
    if (topNodes.length === 0) {
        el.outlineList.innerHTML = `<div class="empty-state">No files or symbols match "${escapeHtml(state.search || state.legendFilter || state.scopeFilter)}".</div>`;
        return;
    }
    const hasSearch = Boolean(state.search);
    el.outlineList.innerHTML = topNodes.map((node) => buildOutlineDirHtml(node.key, node, hasSearch, false)).join("");
    if (preserveScroll) el.outlineList.scrollTop = prevScrollTop;
}

export function hydrateOutlineDirEl(dirEl, dir, force = false) {
    const body = dirEl?.querySelector(":scope > .outline-dir-body");
    const node = state.outlineByDir?.get(dir);
    if (body && node && (force || body.childElementCount === 0))
        body.innerHTML = buildOutlineDirBodyHtml(dir, node, Boolean(state.search));
}

export function hydrateOutlineFileEl(fileEl, fileId, force = false) {
    const symWrap = fileEl?.querySelector(":scope > .outline-symbols");
    const syms = state.outlineSymsByFile?.get(fileId) ?? state.fileSymbols.get(fileId);
    if (symWrap && syms?.length && (force || symWrap.childElementCount === 0))
        symWrap.innerHTML = buildOutlineFileSymbolsHtml(syms, fileId);
}

export function expandOutlineDirCap(dirKey) {
    if (!dirKey) return;
    expandedDirCaps.add(dirKey);
    hydrateOutlineDirEl(el.outlineList?.querySelector(`[data-dir-group="${CSS.escape(dirKey)}"]`), dirKey, true);
}

export function expandOutlineFileCap(fileId) {
    if (!fileId) return;
    expandedFileCaps.add(fileId);
    const fileEl =
        el.outlineList?.querySelector(`[data-file-id="${CSS.escape(fileId)}"]`) ??
        el.outlineList?.querySelector(`[data-file-path="${CSS.escape(fileId)}"]`);
    hydrateOutlineFileEl(fileEl, fileId, true);
}

function expandOutlineAncestorsForNode(wNode) {
    if (!wNode?.path) return;
    const parts = String(wNode.path).replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter(Boolean);
    const dirKeys = parts.length <= 1 ? ["(root)"] : [];
    for (let i = 0, acc = ""; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        if (state.outlineByDir?.has(acc)) dirKeys.push(acc);
    }
    for (const dirKey of dirKeys) {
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
    const activeRow = selectedId ? el.outlineList.querySelector(`[data-node-id="${CSS.escape(selectedId)}"]`) : null;
    if (!activeRow) return;
    activeRow.classList.add("selected");
    if (scrollIntoView && state.outlineOpen) activeRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function renderQuickFilterChipGroup(title, pairs) {
    if (!pairs.length) return "";
    const chips = pairs
        .map(
            ([tok, label]) =>
                `<button type="button" class="quick-filter-chip" data-qf-token="${escapeHtml(tok)}">${escapeHtml(label)}</button>`,
        )
        .join("");
    return `<div class="quick-filter-group"><div class="quick-filter-title">${title}</div><div class="quick-filter-chips">${chips}</div></div>`;
}

export function renderQuickFilterPopover() {
    const pop = el.quickFilterPopover;
    if (!pop) return;
    if (document.activeElement !== el.searchInput) {
        pop.classList.add("hidden");
        el.searchInput?.setAttribute("aria-expanded", "false");
        el.searchInput?.removeAttribute("aria-activedescendant");
        return;
    }
    const issueCounts = new Map(),
        zoneSet = new Set(["production", "test"]);
    for (const [fPath, fh] of Object.entries(state.health?.by_file ?? {})) {
        zoneSet.add(inferFileZone(fPath, fh));
        for (const iss of fh.issues ?? [])
            if (iss?.detector) issueCounts.set(iss.detector, (issueCounts.get(iss.detector) || 0) + 1);
    }
    const sections = [
        renderQuickFilterChipGroup(
            "Issues",
            [...issueCounts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([d, c]) => [`@issue:${d}`, `@issue:${d} (${c})`]),
        ),
        renderQuickFilterChipGroup(
            "Zones",
            [...zoneSet].slice(0, 5).map((z) => [`@zone:${z}`, `@zone:${z}`]),
        ),
        renderQuickFilterChipGroup(
            "Swarm",
            (state.contextGraph?.meta?.workers ?? []).slice(0, 6).map((w) => [`@swarm:${w.name}`, `@swarm:${w.name}`]),
        ),
    ].filter(Boolean);

    let activeOptId = "";
    if (state.searchMatches.length > 0) {
        const hitRows = state.searchMatches
            .slice(0, 8)
            .map((n, idx) => {
                const active = idx === state.quickFilterHitIndex,
                    optId = `qf-opt-${idx}`;
                if (active) activeOptId = optId;
                const loc = n.path ? (n.span ? `${n.path}:${n.span}` : n.path) : "";
                return `<button type="button" id="${optId}" role="option" aria-selected="${active}" class="quick-filter-hit${active ? " active" : ""}" data-qf-jump="${escapeHtml(n.id)}"><span>${escapeHtml(n.label ?? n.id)}</span><span class="quick-filter-hit-path">${escapeHtml(loc)}</span></button>`;
            })
            .join("");
        sections.push(
            `<div class="quick-filter-group"><div class="quick-filter-title">Matches (${state.searchMatches.length})</div>${hitRows}</div>`,
        );
    }
    pop.innerHTML = sections.join("");
    pop.classList.remove("hidden");
    el.searchInput?.setAttribute("aria-expanded", "true");
    if (activeOptId) {
        el.searchInput?.setAttribute("aria-activedescendant", activeOptId);
        pop.querySelector(`#${activeOptId}`)?.scrollIntoView({ block: "nearest" });
    } else el.searchInput?.removeAttribute("aria-activedescendant");
}

export function updateSearchMatches() {
    state.searchMatches = [];
    state.searchMatchIds.clear();
    state.searchMatchIndex = -1;
    state.quickFilterHitIndex = -1;
    if (outlineContentKey() !== state.lastOutlineKey) renderOutlineView(false);
    const raw = state.search.trim();
    if (!raw) {
        if (el.searchCount) el.searchCount.textContent = "";
        renderQuickFilterPopover();
        requestDraw();
        return;
    }
    const parsed = parseQuickFilterQuery(raw),
        scored = [];
    for (const n of state.nodes) {
        const score = scoreNodeAgainstFilter(n, parsed);
        if (score > 0) {
            scored.push({ n, score });
            state.searchMatchIds.add(n.id);
        }
    }
    scored.sort((a, b) => b.score - a.score || (b.n.degree ?? 0) - (a.n.degree ?? 0) || a.n.id.localeCompare(b.n.id));
    state.searchMatches = scored.map((it) => it.n);
    if (el.searchCount) el.searchCount.textContent = `${state.searchMatches.length}`;
    renderQuickFilterPopover();
    requestDraw();
}

export function cycleSearchMatch(delta = 1) {
    const total = state.searchMatches.length;
    if (!total) return;
    state.searchMatchIndex =
        state.searchMatchIndex < 0 ? (delta >= 0 ? 0 : total - 1) : (state.searchMatchIndex + delta + total) % total;
    const target = state.searchMatches[state.searchMatchIndex];
    if (el.searchCount) el.searchCount.textContent = `${state.searchMatchIndex + 1}/${total}`;
    navHooks.openInspector(target.id, false);
    navHooks.centerOnNode(target, true);
}
