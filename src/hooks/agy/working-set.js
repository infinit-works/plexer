import { contentHash } from '../../util/id.js';
import { truncateUtf8Bytes } from '../../util/truncate.js';

const ensureWorkingSet = (agyState) => (
    agyState.workingSet = agyState.workingSet && typeof agyState.workingSet === 'object'
        ? agyState.workingSet : { editedFiles: [], symbols: [], lastCheck: null }
);

function remember(list, value, limit) {
    return [...(list ?? []).filter((item) => item !== value), value].slice(-limit);
}

// Keep only graph identifiers. Prompt text and retrieved source stay out of the focus.
export function recordWorkingSetFocus(agyState, files, hits) {
    if (!files.length) return;
    const symbols = hits.flatMap((hit) => {
        const name = hit.kind === 'symbol' && /^([\w$.]+)(?:\s|$)/u.exec(hit.title ?? '')?.[1];
        return name ? [name] : [];
    });
    ensureWorkingSet(agyState).focus = { files: files.slice(0, 3), symbols: [...new Set(symbols)].slice(0, 3) };
}

export function recordWorkingSetEdit(agyState, relFile, symbolName = null) {
    if (!agyState || typeof agyState !== 'object' || !relFile) return;
    const ws = ensureWorkingSet(agyState);
    ws.editedFiles = remember(ws.editedFiles, relFile, 8);
    if (symbolName) ws.symbols = remember(ws.symbols, symbolName, 10);
    if (ws.focus) {
        ws.focus.files = remember(ws.focus.files, relFile, 3);
        if (symbolName) ws.focus.symbols = remember(ws.focus.symbols, symbolName, 3);
    }
}

export function recordWorkingSetCheck(agyState, cmdSummary, exitCode) {
    if (!agyState || typeof agyState !== 'object' || !cmdSummary) return;
    const ws = ensureWorkingSet(agyState);
    const key = contentHash(String(cmdSummary));
    const cmd = /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|lint|build|typecheck)|node --test|cargo test|go test|pytest)(?=\s|$)/.exec(cmdSummary)?.[0] ?? 'check';
    if (typeof exitCode === 'string' && /^-?\d+$/.test(exitCode.trim())) exitCode = Number(exitCode);
    ws.lastCheck = { cmd, exitCode: Number.isSafeInteger(exitCode) ? exitCode : null, at: Date.now() };
    if (ws.lastCheck.exitCode === null) return;
    const failures = (ws.failedChecks ?? []).filter((entry) => entry.key !== key);
    if (ws.lastCheck.exitCode) failures.push({ key, cmd });
    ws.failedChecks = failures.slice(-4);
}

export function formatWorkingSetAnchor(agyState, maxBytes = 550) {
    const ws = agyState?.workingSet;
    const roots = agyState?.workspaceIndexedDirs;
    const pending = [
        ...(agyState?.pendingContractChecks ?? [])
            .filter((item) => item?.file && (!item.root || !roots?.length || roots.includes(item.root)))
            .map((item) => (item.symbols?.length ? `${item.file}#${item.symbols.join(', ')}` : item.file)),
        ...(agyState?.pendingDriftChecks ?? [])
            .filter((item) => item?.artifactPath && (!item.root || !roots?.length || roots.includes(item.root)))
            .map((item) => `${item.artifactPath} (after ${item.file})`),
    ];
    if (!ws && !pending.length) return null;
    const failures = ws?.failedChecks?.slice(0, ws.lastCheck?.exitCode ? -1 : undefined);
    const files = ws?.focus?.files ?? ws?.editedFiles;
    const symbols = ws?.focus?.symbols ?? ws?.symbols;
    const parts = [
        pending.length && `verify: ${[...new Set(pending)].slice(0, 3).join(', ')}`,
        failures?.length && `unresolved: ${failures.map((entry) => entry.cmd).join(', ')}`,
        files?.length && `${ws.focus ? 'focus' : 'edited'}: ${files.join(', ')}`,
        symbols?.length && `symbols: ${symbols.join(', ')}`,
        ws?.lastCheck && `last check: \`${ws.lastCheck.cmd}\` (${ws.lastCheck.exitCode == null ? 'unverified' : 'exit ' + ws.lastCheck.exitCode})`,
    ].filter(Boolean);
    return parts.length ? truncateUtf8Bytes(`[plexer working-set] ${parts.join(' · ')}`, maxBytes) : null;
}
