import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../util/fs.js';

export const PLEXER_START = '<!-- plexer:start -->';
export const PLEXER_END = '<!-- plexer:end -->';
export const hasSection = (text) => text.includes(PLEXER_START);

function fencedBlock(body, eol = '\n') {
    const block = `${PLEXER_START}\n${body.replace(/\r/g, '').replace(/\s+$/, '')}\n${PLEXER_END}`;
    return eol === '\n' ? block : block.replace(/\n/g, '\r\n');
}

export function upsertSection(filePath, body) {
    if (!existsSync(filePath)) {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileAtomic(filePath, `${fencedBlock(body, '\n')}\n`);
        return { action: 'created' };
    }
    const text = readFileSync(filePath, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r\n|\n/);
    const s = lines.findIndex((l) => l.trim() === PLEXER_START);
    const e = s === -1 ? -1 : lines.findIndex((l, i) => i > s && l.trim() === PLEXER_END);
    const block = fencedBlock(body, eol);
    if (s !== -1) {
        if (e !== -1 && lines.slice(s, e + 1).join('\n') === fencedBlock(body, '\n')) return { action: 'unchanged' };
        const end = e !== -1 ? e + 1 : s + 1;
        writeFileAtomic(filePath, [...lines.slice(0, s), ...block.split(eol), ...lines.slice(end)].join(eol));
        return { action: 'replaced' };
    }
    const doubleEol = eol + eol;
    const sep = text.endsWith(doubleEol) ? '' : text.endsWith(eol) ? eol : doubleEol;
    writeFileAtomic(filePath, `${text}${sep}${block}${eol}`);
    return { action: 'appended' };
}
