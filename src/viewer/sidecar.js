/**
 * Antigravity Sidecar host integration: theme sync, workspace switching, file nav, and rev polling.
 */
import {
    el,
    state,
    sidecarState,
    VIEWER_TABS,
    isFileNodeKind,
    escapeHtml,
    parseSpanRange,
    getIssuesForNode,
    requestDraw,
    getBaseCanvasTheme,
    invalidateCanvasThemeCache,
    startCanvasThemeTransition,
    prefersReducedMotion,
} from "./state.js";
import { apiFetch } from "./transport.js";
import { resetTreemapCache, renderNativeTreemap } from "./treemap.js";

const noopLoadGraphs = async () => {};
let loadGraphsHandler = noopLoadGraphs;
let revErrorStreak = 0;

export const registerSidecarLoadGraphsHandler = (fn) => {
    loadGraphsHandler = typeof fn === "function" ? fn : noopLoadGraphs;
};

function parseCssColorLuminance(raw) {
    const bg = String(raw ?? "")
        .trim()
        .toLowerCase();
    if (!bg || bg === "transparent") return null;
    const rgba = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(bg);
    if (rgba) {
        if (rgba[4] !== undefined) {
            const a = rgba[4].endsWith("%") ? parseFloat(rgba[4]) / 100 : parseFloat(rgba[4]);
            if (Number.isFinite(a) && a <= 0.01) return null;
        }
        return (0.2126 * Number(rgba[1]) + 0.7152 * Number(rgba[2]) + 0.0722 * Number(rgba[3])) / 255;
    }
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(bg);
    if (hex) {
        const h = hex[1].length === 3 ? hex[1].replace(/./g, "$&$&") : hex[1];
        return (
            (0.2126 * parseInt(h.slice(0, 2), 16) +
                0.7152 * parseInt(h.slice(2, 4), 16) +
                0.0722 * parseInt(h.slice(4, 6), 16)) /
            255
        );
    }
    const hsl = /^hsla?\(\s*[\d.]+(?:deg)?[,\s]+[\d.]+%[,\s]+([\d.]+)%/i.exec(bg);
    if (hsl) return parseFloat(hsl[1]) / 100;
    const oklch = /^oklch\(\s*([\d.]+)(%?)/i.exec(bg);
    return oklch ? (oklch[2] === "%" ? parseFloat(oklch[1]) / 100 : parseFloat(oklch[1])) : null;
}

let sidecarThemeAnimTimer = 0;

function applySidecarTheme() {
    if (!sidecarState.active) return;
    const root = document.documentElement;
    root.classList.add("sidecar-host");
    const style = getComputedStyle(root);
    const bodyStyle = document.body ? getComputedStyle(document.body) : null;
    let lum = parseCssColorLuminance(style.getPropertyValue("--background"));
    if (lum === null && bodyStyle) lum = parseCssColorLuminance(bodyStyle.backgroundColor);
    const hostLight =
        lum !== null
            ? lum > 0.55
            : root.dataset?.theme === "light" ||
              root.classList.contains("light") ||
              Boolean(window?.matchMedia?.("(prefers-color-scheme: light)")?.matches);
    // Release manual override only when the host itself switches light/dark mode.
    if (sidecarState.lastHostLight !== null && sidecarState.lastHostLight !== hostLight) {
        sidecarState.themeOverride = null;
        root.classList.remove("sidecar-theme-override");
    }
    sidecarState.lastHostLight = hostLight;
    if (sidecarState.themeOverride !== null) return;
    const prev = root.classList.contains("sidecar-light");
    const prevTheme = prev !== hostLight ? getBaseCanvasTheme() : null;
    if (prev !== hostLight && state.hasInitialLoad && !prefersReducedMotion()) {
        root.classList.add("theme-animating");
        clearTimeout(sidecarThemeAnimTimer);
        sidecarThemeAnimTimer = setTimeout(() => root.classList.remove("theme-animating"), 320);
    }
    root.classList.toggle("sidecar-light", hostLight);
    invalidateCanvasThemeCache();
    if (el.btnTheme) {
        const lbl = hostLight ? "Switch to dark theme" : "Switch to light theme";
        el.btnTheme.title = lbl;
        el.btnTheme.setAttribute("aria-label", lbl);
    }
    if (prev !== hostLight) {
        if (state.hasInitialLoad && prevTheme) startCanvasThemeTransition(prevTheme, getBaseCanvasTheme(), 280);
        else {
            state.glContainersVer++;
            state.glNodesPosVer++;
        }
        requestDraw();
        if (state.activeTab === VIEWER_TABS.TREEMAP) renderNativeTreemap();
    }
}

export function renderWorkspaceSelectOptions(uris) {
    if (!el.workspaceSelect) return;
    const list = Array.isArray(uris) ? uris.filter(Boolean) : [];
    sidecarState.workspaces = list;
    el.workspaceSelect.classList.toggle("hidden", list.length < 2);
    const opts = [`<option value="">Auto (${escapeHtml(state.contextGraph?.meta?.repoName || "active")})</option>`];
    for (const uri of list) {
        const clean = String(uri).replace(/\/$/, "");
        const label = decodeURIComponent(clean.split("/").pop() || clean);
        opts.push(
            `<option value="${escapeHtml(uri)}"${sidecarState.pinnedWs === uri ? " selected" : ""}>${escapeHtml(label)}</option>`,
        );
    }
    el.workspaceSelect.innerHTML = opts.join("");
    if (sidecarState.pinnedWs && !list.includes(sidecarState.pinnedWs)) {
        sidecarState.pinnedWs = "";
        el.workspaceSelect.value = "";
    }
}

export function resetWorkspaceScopedState() {
    Object.assign(sidecarState, { treemapLoadedKey: "", lastRev: "" });
    Object.assign(state, {
        scopeFilter: "",
        legendFilter: null,
        selectedId: null,
        focusedClusterKey: null,
        highlightBroken: false,
        highlightCycles: false,
        filesCollapseInitialized: false,
        outlineCachedGraph: null,
        lastOutlineKey: "",
    });
    state.sourceCache.clear();
    state.layoutCache.clear();
    state.collapsedDirs.clear();
    state.collapsedFiles.clear();
    resetTreemapCache();
}

async function pollSidecarRev() {
    if (!sidecarState.active || document.hidden || sidecarState.revInFlight) return;
    sidecarState.revInFlight = true;
    try {
        const res = await apiFetch("/api/rev");
        if (!res?.ok) {
            revErrorStreak = Math.min(5, revErrorStreak + 1);
            return;
        }
        revErrorStreak = 0;
        const rev = String((await res.json())?.rev ?? "");
        if (!rev) return;
        if (sidecarState.lastRev && rev !== sidecarState.lastRev) {
            sidecarState.lastRev = rev;
            sidecarState.treemapLoadedKey = "";
            await loadGraphsHandler(true);
        } else if (!sidecarState.lastRev) sidecarState.lastRev = rev;
    } catch {
        revErrorStreak = Math.min(5, revErrorStreak + 1);
    } finally {
        sidecarState.revInFlight = false;
    }
}

export async function initSidecarIntegration() {
    if (!sidecarState.active) return;
    applySidecarTheme();
    if (typeof MutationObserver !== "undefined") {
        const mo = new MutationObserver(() => applySidecarTheme());
        const opts = { attributes: true, attributeFilter: ["style", "class", "data-theme"] };
        mo.observe(document.documentElement, opts);
        if (document.body) mo.observe(document.body, opts);
    }
    window?.matchMedia?.("(prefers-color-scheme: light)")?.addEventListener?.("change", () => applySidecarTheme());
    try {
        renderWorkspaceSelectOptions(await window.sidecar.getWorkspaceUris?.());
    } catch {
        renderWorkspaceSelectOptions([]);
    }
    window.sidecar.onWorkspaceChange?.((uris) => {
        renderWorkspaceSelectOptions(uris);
        if (!sidecarState.pinnedWs) {
            resetWorkspaceScopedState();
            loadGraphsHandler(true);
        }
    });
    await pollSidecarRev();

    const startRevTimer = () => {
        if (sidecarState.revTimer) return;
        let backoffTicks = 0;
        sidecarState.revTimer = setInterval(() => {
            if (revErrorStreak === 0) {
                backoffTicks = 0;
                pollSidecarRev();
                return;
            }
            const waitTicks = Math.min(8, 2 ** Math.min(revErrorStreak, 3));
            if (++backoffTicks >= waitTicks) {
                backoffTicks = 0;
                pollSidecarRev();
            }
        }, 2000);
    };
    const stopRevTimer = () => {
        if (sidecarState.revTimer) {
            clearInterval(sidecarState.revTimer);
            sidecarState.revTimer = 0;
        }
    };
    startRevTimer();
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) pollSidecarRev();
    });
    window.addEventListener("beforeunload", stopRevTimer);
    window.addEventListener("pagehide", stopRevTimer);
    window.addEventListener("pageshow", (ev) => {
        if (ev.persisted) {
            startRevTimer();
            pollSidecarRev();
        }
    });
}

function resolveSidecarFileTarget(relPath = "") {
    const repoRoot = (state.contextGraph?.meta?.repoRoot || "").replace(/\/$/, "");
    const repoUri = (state.contextGraph?.meta?.repoUri || "").replace(/\/$/, "");
    const cleanRel = String(relPath || state.selectedRelFile || "").replace(/^\//, "");
    return {
        absPath: repoRoot && cleanRel ? `${repoRoot}/${cleanRel}` : "",
        fileUri:
            repoUri && cleanRel
                ? `${repoUri}/${cleanRel.split("/").map(encodeURIComponent).join("/")}`
                : state.selectedFileUri,
    };
}

export function canOpenSidecarFile(relPath = "") {
    if (!sidecarState.active) return false;
    const { absPath, fileUri } = resolveSidecarFileTarget(relPath);
    return Boolean(
        (absPath && typeof window.sidecar?.openFile === "function") ||
            (fileUri && typeof window.sidecar?.ui?.toggleAuxPane === "function"),
    );
}

export function openSidecarFileAt(relPath, spanText = "") {
    const { absPath, fileUri } = resolveSidecarFileTarget(relPath);
    const startLine = parseSpanRange(spanText || state.selectedSpan || "")?.start ?? 1;
    try {
        if (absPath && typeof window.sidecar?.openFile === "function") {
            window.sidecar.openFile(absPath, startLine);
            return true;
        }
        if (fileUri && typeof window.sidecar?.ui?.toggleAuxPane === "function") {
            window.sidecar.ui.toggleAuxPane({ tabType: "fileView", uri: fileUri, line: startLine });
            return true;
        }
        return false;
    } catch (err) {
        console.warn?.("[plexer-viz] openSidecarFileAt failed:", err?.message || err);
        return false;
    }
}

function collectSidecarCallersSummary(node, limit = 8) {
    const callers = [];
    if (!node) return callers;
    const ids = new Set([node.id]);
    if (isFileNodeKind(node.kind)) for (const s of state.fileSymbols.get(node.path) ?? []) ids.add(s.id);
    for (const tid of ids) {
        for (const e of state.wiringIn.get(tid) ?? []) {
            if (ids.has(e.source)) continue;
            const src = state.wiringById.get(e.source);
            callers.push(src ? `${src.name} (${src.path}:${src.span || "L1"})` : e.source);
            if (callers.length >= limit) return callers;
        }
    }
    return callers;
}

export function buildSidecarContextBundle() {
    const node = state.wiringById.get(state.selectedId) ?? state.nodeById.get(state.selectedId)?.raw;
    const loc = el.inspLoc.textContent || state.selectedRelFile || state.selectedId;
    const callers = collectSidecarCallersSummary(node, 8);
    const range = node ? parseSpanRange(node.span) : null;
    const issues = node
        ? getIssuesForNode({
              path: state.selectedRelFile || node.path,
              startLine: range?.start ?? null,
              endLine: range?.end ?? null,
          })
        : [];
    const lines = [
        `Symbol: \`${node?.name || loc}\` (${loc})`,
        callers.length > 0 ? `Callers: ${callers.join("; ")}` : "Callers: none",
    ];
    if (issues.length > 0) {
        lines.push("Open issues:");
        for (const iss of issues.slice(0, 8)) {
            const badge =
                [iss.tier || iss.severity || iss.category, iss.detector || iss.rule].filter(Boolean).join(" · ") ||
                "issue";
            lines.push(`- [${badge}] ${iss.span || "L1"}: ${iss.summary || iss.message || ""}`);
        }
    } else lines.push("Open issues: none");
    return lines.join("\n");
}
