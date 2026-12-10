import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLAUDE_DIR = join(PKG_ROOT, 'src', 'claude');

export function packageRootDir() {
    return PKG_ROOT;
}
export function claudeDistDir() {
    return CLAUDE_DIR;
}
export function claudeScriptPath(name) {
    return join(CLAUDE_DIR, name);
}
