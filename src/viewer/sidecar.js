/**
 * Antigravity Sidecar host integration: theme sync, workspace switching,
 * file/conversation navigation, and revision polling.
 */
import {
  el,
  state,
  sidecarState,
  isFileNodeKind,
  escapeHtml,
  parseSpanRange,
  getIssuesForNode,
  requestDraw,
} from "./state.js";
import { apiFetch } from "./transport.js";
import { resetTreemapCache } from "./treemap.js";

let loadGraphsHandler = async () => {};

export function registerSidecarLoadGraphsHandler(fn) {
  loadGraphsHandler = typeof fn === "function" ? fn : async () => {};
}

function parseCssColorLuminance(raw) {
  const bg = String(raw ?? "").trim().toLowerCase();
  if (!bg || bg === "transparent") return null;
  const rgba = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(bg);
  if (rgba) {
    if (rgba[4] !== undefined) {
      const a = rgba[4].endsWith("%") ? parseFloat(rgba[4]) / 100 : parseFloat(rgba[4]);
      if (Number.isFinite(a) && a <= 0.01) return null;
    }
    return (0.2126 * Number(rgba[1]) + 0.7152 * Number(rgba[2]) + 0.0722 * Number(rgba[3])) / 255;
  }
  const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(bg);
  if (hex6) {
    const h = hex6[1];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  const hex3 = /^#([0-9a-f]{3})$/i.exec(bg);
  if (hex3) {
    const h = hex3[1];
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  const hsl = /^hsla?\(\s*[\d.]+(?:deg)?[,\s]+[\d.]+%[,\s]+([\d.]+)%/i.exec(bg);
  if (hsl) return parseFloat(hsl[1]) / 100;
  const oklch = /^oklch\(\s*([\d.]+)(%?)/i.exec(bg);
  if (oklch) return oklch[2] === "%" ? parseFloat(oklch[1]) / 100 : parseFloat(oklch[1]);
  return null;
}

export function applySidecarTheme() {
  if (!sidecarState.active) return;
  const root = document.documentElement;
  root.classList.add("sidecar-host");
  const style = getComputedStyle(root);
  const bodyStyle = document.body ? getComputedStyle(document.body) : null;
  let lum = parseCssColorLuminance(style.getPropertyValue("--background"));
  if (lum === null && bodyStyle) lum = parseCssColorLuminance(bodyStyle.backgroundColor);
  let isLight = false;
  if (lum !== null) {
    isLight = lum > 0.55;
  } else if (root.dataset?.theme === "light" || root.classList.contains("light")) {
    isLight = true;
  } else if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    isLight = window.matchMedia("(prefers-color-scheme: light)").matches;
  }
  const prev = root.classList.contains("sidecar-light");
  root.classList.toggle("sidecar-light", isLight);
  if (el.btnTheme) {
    el.btnTheme.textContent = isLight ? "☾" : "☀";
  }
  if (prev !== isLight) requestDraw();
}

export function renderWorkspaceSelectOptions(uris) {
  if (!el.workspaceSelect) return;
  const list = Array.isArray(uris) ? uris.filter(Boolean) : [];
  sidecarState.workspaces = list;
  el.workspaceSelect.classList.toggle("hidden", list.length < 2);
  const activeName = state.contextGraph?.meta?.repoName || "active";
  const opts = [`<option value="">Auto (${escapeHtml(activeName)})</option>`];
  for (const uri of list) {
    const clean = String(uri).replace(/\/$/, "");
    const label = decodeURIComponent(clean.split("/").pop() || clean);
    const selected = sidecarState.pinnedWs === uri ? " selected" : "";
    opts.push(`<option value="${escapeHtml(uri)}"${selected}>${escapeHtml(label)}</option>`);
  }
  el.workspaceSelect.innerHTML = opts.join("");
  if (sidecarState.pinnedWs && !list.includes(sidecarState.pinnedWs)) {
    sidecarState.pinnedWs = "";
    el.workspaceSelect.value = "";
  }
}

export function resetWorkspaceScopedState() {
  sidecarState.treemapLoadedKey = "";
  sidecarState.lastRev = "";
  state.scopeFilter = "";
  state.legendFilter = null;
  state.selectedId = null;
  state.focusedClusterKey = null;
  state.highlightBroken = false;
  state.highlightCycles = false;
  state.sourceCache.clear();
  state.layoutCache.clear();
  state.collapsedDirs.clear();
  state.collapsedFiles.clear();
  state.filesCollapseInitialized = false;
  state.outlineCachedGraph = null;
  state.lastOutlineKey = "";
  resetTreemapCache();
}

let revErrorStreak = 0;

export async function pollSidecarRev() {
  if (!sidecarState.active || document.hidden || sidecarState.revInFlight) return;
  sidecarState.revInFlight = true;
  try {
    const res = await apiFetch("/api/rev");
    if (!res?.ok) {
      revErrorStreak = Math.min(5, revErrorStreak + 1);
      return;
    }
    revErrorStreak = 0;
    const data = await res.json();
    const rev = String(data?.rev ?? "");
    if (!rev) return;
    if (sidecarState.lastRev && rev !== sidecarState.lastRev) {
      sidecarState.lastRev = rev;
      sidecarState.treemapLoadedKey = "";
      await loadGraphsHandler(true);
    } else if (!sidecarState.lastRev) {
      sidecarState.lastRev = rev;
    }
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
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
    if (document.body) {
      mo.observe(document.body, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
    }
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener?.("change", () => applySidecarTheme());
  }
  try {
    const initialUris = await window.sidecar.getWorkspaceUris?.();
    renderWorkspaceSelectOptions(initialUris);
  } catch {
    renderWorkspaceSelectOptions([]);
  }
  if (typeof window.sidecar.onWorkspaceChange === "function") {
    window.sidecar.onWorkspaceChange((uris) => {
      renderWorkspaceSelectOptions(uris);
      if (!sidecarState.pinnedWs) {
        resetWorkspaceScopedState();
        loadGraphsHandler(true);
      }
    });
  }
  await pollSidecarRev();

  const startRevTimer = () => {
    if (sidecarState.revTimer) return;
    sidecarState.revTimer = setInterval(() => {
      if (revErrorStreak > 0 && Math.random() > 1 / (revErrorStreak + 1)) return;
      pollSidecarRev();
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

export function canOpenSidecarFile(relPath = "") {
  if (!sidecarState.active) return false;
  const repoRoot = (state.contextGraph?.meta?.repoRoot || "").replace(/\/$/, "");
  const cleanRel = String(relPath || state.selectedRelFile || "").replace(/^\//, "");
  if (repoRoot && cleanRel && typeof window.sidecar?.openFile === "function") return true;
  if ((state.selectedFileUri || (state.contextGraph?.meta?.repoUri && cleanRel)) && typeof window.sidecar?.ui?.toggleAuxPane === "function") return true;
  return false;
}

export function openSidecarFileAt(relPath, spanText = "") {
  const repoRoot = (state.contextGraph?.meta?.repoRoot || "").replace(/\/$/, "");
  const repoUri = (state.contextGraph?.meta?.repoUri || "").replace(/\/$/, "");
  const cleanRel = String(relPath || state.selectedRelFile || "").replace(/^\//, "");
  const absPath = repoRoot && cleanRel ? `${repoRoot}/${cleanRel}` : "";
  const fileUri = repoUri && cleanRel
    ? `${repoUri}/${cleanRel.split("/").map(encodeURIComponent).join("/")}`
    : state.selectedFileUri;
  const range = parseSpanRange(spanText || state.selectedSpan || "");
  const startLine = range?.start ?? 1;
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
  } catch {
    return false;
  }
}

function collectSidecarCallersSummary(node, limit = 8) {
  const callers = [];
  if (!node) return callers;
  const ids = new Set([node.id]);
  if (isFileNodeKind(node.kind)) {
    for (const s of state.fileSymbols.get(node.path) ?? []) ids.add(s.id);
  }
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
  const issues = node ? getIssuesForNode({
    path: state.selectedRelFile || node.path,
    startLine: parseSpanRange(node.span)?.start ?? null,
    endLine: parseSpanRange(node.span)?.end ?? null,
  }) : [];
  const lines = [`Symbol: \`${node?.name || loc}\` (${loc})`];
  lines.push(callers.length > 0 ? `Callers: ${callers.join("; ")}` : "Callers: none");
  if (issues.length > 0) {
    lines.push("Open issues:");
    for (const iss of issues.slice(0, 8)) {
      lines.push(`- [${iss.tier} · ${iss.detector}] ${iss.span || "L1"}: ${iss.summary}`);
    }
  } else {
    lines.push("Open issues: none");
  }
  return lines.join("\n");
}
