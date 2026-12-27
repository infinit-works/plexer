import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SKILL_MD_URL = new URL("../../SKILL.md", import.meta.url);
let cachedSkill = null;
export function skillTemplate() {
    if (cachedSkill === null) cachedSkill = readFileSync(SKILL_MD_URL, "utf8");
    return cachedSkill;
}

function buildShimInvokeBlock(entryFile, call, preferHookClient) {
    if (!preferHookClient) {
        return `import(pathToFileURL(entry(${JSON.stringify(entryFile)})).href).then((m) => ${call}).catch(() => {});`;
    }
    return `function runClient(p) {
  if (!p || !fs.existsSync(p)) return false;
  const c = require(p);
  if (c && typeof c.main === 'function') { c.main({ script: __filename }).then(() => process.exit(0), () => process.exit(0)); return true; }
  return false;
}
if (!runClient(BAKED_CLIENT)) {
  const claudeTarget = entry(${JSON.stringify(entryFile)});
  const clientTarget = path.resolve(path.dirname(claudeTarget), '..', '..', 'bin', 'plexer-hook-client.cjs');
  if (!runClient(clientTarget)) import(pathToFileURL(claudeTarget).href).then((m) => ${call}).catch(() => { process.stdout.write('{}\\n'); process.exit(0); });
}`;
}

function shim(entryFile, call, bakedDir, preferHookClient = false) {
    const bakedClient =
        preferHookClient && bakedDir ? resolve(bakedDir, "..", "..", "bin", "plexer-hook-client.cjs") : "";
    return `#!/usr/bin/env node
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const BAKED = ${JSON.stringify(bakedDir)};
const BAKED_CLIENT = ${JSON.stringify(bakedClient)};
function entry(name) {
  if (BAKED && fs.existsSync(path.join(BAKED, name))) return path.join(BAKED, name);
  const home = os.homedir();
  const tryReal = (p) => { try { return fs.existsSync(p) ? fs.realpathSync(p) : null; } catch (e) { if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; return null; } };
  const realBin = tryReal(path.join(home, '.local', 'bin', 'plexer'));
  const skillLinks = ['.agents', '.claude', '.gemini'].map((d) => path.join(home, d, 'skills', 'plexer'));
  const candidates = [
    BAKED,
    realBin ? path.resolve(path.dirname(realBin), '..', 'src', 'claude') : null,
    ...skillLinks.map((s) => path.join(s, 'src', 'claude')),
    ...skillLinks.map((s) => { const r = tryReal(s); return r ? path.join(r, 'src', 'claude') : null; }),
  ];
  for (const d of candidates) if (d && fs.existsSync(path.join(d, name))) return path.join(d, name);
  return path.join(BAKED, name);
}
${buildShimInvokeBlock(entryFile, call, preferHookClient)}
`;
}

export const statuslineShim = (bakedDir) => shim("statusline.js", "m.main()", bakedDir);
export const hooksShim = (bakedDir) => shim("hooks.js", "m.main(process.argv[2])", bakedDir, true);
