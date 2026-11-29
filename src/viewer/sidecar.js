/**
 * Antigravity Sidecar host integration: theme sync, workspace switching,
 * file/conversation navigation, and revision polling.
 */
import {
  el,
  state,
  sidecarState,
  escapeHtml,
  parseSpanRange,
  getIssuesForNode,
  requestDraw,
} from "./state.js";
import { apiFetch } from "./transport.js";
import { syncTreemapFocus } from "./treemap.js";

let loadGraphsHandler = async () => {};

export function registerSidecarLoadGraphsHandler(fn) {
  loadGraphsHandler = typeof fn === "function" ? fn : async () => {};
}

export function applySidecarTheme() {
  if (!sidecarState.active) return;
  const root = document.documentElement;
  root.classList.add("sidecar-host");
  const style = getComputedStyle(root);
  const bg = style.getPropertyValue("--background").trim() || getComputedStyle(document.body).backgroundColor || "";
  let isLight = false;
  const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(bg);
  if (m) {
    const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
    isLight = lum > 0.55;
  } else if (/^#[0-9a-f]{6}$/i.test(bg)) {
    const r = parseInt(bg.slice(1, 3), 16);
    const g = parseInt(bg.slice(3, 5), 16);
    const b = parseInt(bg.slice(5, 7), 16);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    isLight = lum > 0.55;
  }
  root.classList.toggle("sidecar-light", isLight);
  syncTreemapFocus();
  requestDraw();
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

export async function pollSidecarRev() {
  if (!sidecarState.active || document.hidden || sidecarState.revInFlight) return;
  sidecarState.revInFlight = true;
  try {
    const res = await apiFetch("/api/rev");
    if (!res?.ok) return;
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
    // Sidecar polling is best-effort.
  } finally {
    sidecarState.revInFlight = false;
  }
}

export async function initSidecarIntegration() {
  if (!sidecarState.active) return;
  applySidecarTheme();
  if (typeof MutationObserver !== "undefined") {
    const mo = new MutationObserver(() => applySidecarTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  }
  try {
    const initialUris = await window.sidecar.getWorkspaceUris?.();
    renderWorkspaceSelectOptions(initialUris);
  } catch {
    // Ignore host workspace lookup failure.
  }
  if (typeof window.sidecar.onWorkspaceChange === "function") {
    window.sidecar.onWorkspaceChange((uris) => {
      renderWorkspaceSelectOptions(uris);
      if (!sidecarState.pinnedWs) {
        sidecarState.treemapLoadedKey = "";
        loadGraphsHandler(false);
      }
    });
  }
  await pollSidecarRev();
  if (!sidecarState.revTimer) {
    sidecarState.revTimer = setInterval(() => {
      pollSidecarRev();
    }, 2000);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollSidecarRev();
  });
  const stopRevTimer = () => {
    if (sidecarState.revTimer) {
      clearInterval(sidecarState.revTimer);
      sidecarState.revTimer = 0;
    }
  };
  window.addEventListener("beforeunload", stopRevTimer);
  window.addEventListener("pagehide", stopRevTimer);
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
  if (absPath && typeof window.sidecar?.openFile === "function") {
    window.sidecar.openFile(absPath, startLine);
  } else if (fileUri && window.sidecar?.ui?.toggleAuxPane) {
    window.sidecar.ui.toggleAuxPane({ tabType: "fileView", uri: fileUri, line: startLine });
  }
}

function collectSidecarCallersSummary(node, limit = 8) {
  const callers = [];
  if (!node) return callers;
  const ids = new Set([node.id]);
  if (node.kind === "file") {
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
