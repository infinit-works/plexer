import { truncateUtf8Bytes } from '../../util/truncate.js';

const ensureWorkingSet = (agyState) => (
    agyState.workingSet = agyState.workingSet && typeof agyState.workingSet === 'object'
        ? agyState.workingSet : { editedFiles: [], symbols: [], lastCheck: null }
);

export function recordWorkingSetEdit(agyState, relFile, symbolName = null) {
    if (!agyState || typeof agyState !== 'object' || !relFile) return;
    const ws = ensureWorkingSet(agyState);
    ws.editedFiles = Array.isArray(ws.editedFiles) ? ws.editedFiles : [];
    ws.symbols = Array.isArray(ws.symbols) ? ws.symbols : [];
    if (!ws.editedFiles.includes(relFile)) { ws.editedFiles.push(relFile); if (ws.editedFiles.length > 8) ws.editedFiles.shift(); }
    if (symbolName && !ws.symbols.includes(symbolName)) { ws.symbols.push(symbolName); if (ws.symbols.length > 10) ws.symbols.shift(); }
}

export function recordWorkingSetCheck(agyState, cmdSummary, exitCode) {
    if (!agyState || typeof agyState !== 'object' || !cmdSummary) return;
    ensureWorkingSet(agyState).lastCheck = { cmd: String(cmdSummary).slice(0, 72), exitCode: Number(exitCode) || 0, at: Date.now() };
}

export function formatWorkingSetAnchor(agyState, maxBytes = 550) {
    const ws = agyState?.workingSet;
    if (!ws || typeof ws !== 'object') return null;
    const parts = [
        ws.editedFiles?.length && `edited: ${ws.editedFiles.join(', ')}`,
        ws.symbols?.length && `symbols: ${ws.symbols.join(', ')}`,
        ws.lastCheck && `last check: \`${ws.lastCheck.cmd}\` (exit ${ws.lastCheck.exitCode})`,
    ].filter(Boolean);
    return parts.length ? truncateUtf8Bytes(`[plexer working-set] ${parts.join(' · ')}`, maxBytes) : null;
}
