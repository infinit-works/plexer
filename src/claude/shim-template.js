import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SKILL_MD_URL = new URL("../../SKILL.md", import.meta.url);
let cachedSkill = null;
export function skillTemplate() {
    if (cachedSkill === null) cachedSkill = readFileSync(SKILL_MD_URL, "utf8");
    return cachedSkill;
}

const DEDUP_TARGETS = [
    [
        ".claude/helpers",
        "CLAUDE_PROJECT_DIR",
        "path.join('.claude', 'settings.json')",
        ", path.join('.claude', 'helpers', 'plexer-hooks.cjs')",
    ],
    [
        ".gemini/hooks/plexer",
        "GEMINI_PROJECT_DIR",
        "path.join('.gemini', 'settings.json')",
        ", path.join('.gemini', 'helpers', 'plexer-hooks.cjs')",
    ],
    [".codex/hooks/plexer", "CODEX_PROJECT_DIR", "path.join('.codex', 'hooks.json')", ""],
];

function buildShimDedupBlock() {
    const checks = DEDUP_TARGETS.map(([dir, env, cfg, chk], idx) => {
        const prefixExpr =
            env === "CODEX_PROJECT_DIR"
                ? "path.resolve(process.env.CODEX_HOME || path.join(homeResolved, '.codex'), 'hooks', 'plexer') + path.sep"
                : `path.join(homeResolved, ${dir
                      .split("/")
                      .map((s) => `'${s}'`)
                      .join(", ")}) + path.sep`;
        return `${idx === 0 ? "if" : "} else if"} (__filename.startsWith(${prefixExpr})) {\n  if (hasLocalPlexerHook(process.env.${env} || process.cwd(), ${cfg}${chk})) { process.stdout.write(dedupOut); process.exit(0); }`;
    }).join("\n");
    return `const homeResolved = path.resolve(os.homedir());
function hasLocalPlexerHook(startDir, relConfigPath, checkFile) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 25 && cur && cur !== homeResolved; i++) {
    const cfg = path.join(cur, relConfigPath);
    try {
      if (path.dirname(cfg) !== path.resolve(__dirname, '..', '..') && (!checkFile || fs.existsSync(path.join(cur, checkFile))) && fs.existsSync(cfg) && fs.readFileSync(cfg, 'utf8').includes('plexer-hooks.cjs')) return true;
    } catch (err) {
      if (err && !['ENOENT', 'EISDIR', 'EACCES', 'ENOTDIR'].includes(err.code)) throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}
const ev = process.argv[2] || '';
const dedupOut = ['agy-pre-tool', 'agy-stop', 'agy-post-cascade-response'].includes(ev) ? '{"decision":"allow"}\\n' : '{}\\n';
${checks}
}
`;
}

function buildShimInvokeBlock(entryFile, call, preferHookClient) {
    if (!preferHookClient) {
        return `import(pathToFileURL(entry(${JSON.stringify(entryFile)})).href).then((m) => ${call}).catch(() => {});`;
    }
    return `function runClient(p) {
  if (!p || !fs.existsSync(p)) return false;
  const c = require(p);
  if (c && typeof c.main === 'function') { c.main().then(() => process.exit(0), () => { process.stdout.write(dedupOut); process.exit(0); }); return true; }
  return false;
}
if (!runClient(BAKED_CLIENT)) {
  const claudeTarget = entry(${JSON.stringify(entryFile)});
  const clientTarget = path.resolve(path.dirname(claudeTarget), '..', '..', 'bin', 'plexer-hook-client.cjs');
  if (!runClient(clientTarget)) import(pathToFileURL(claudeTarget).href).then((m) => ${call}).catch(() => { process.stdout.write(dedupOut); process.exit(0); });
}`;
}

function shim(entryFile, call, bakedDir, dedupGlobalHooks = false, preferHookClient = false) {
    const bakedClient =
        preferHookClient && bakedDir ? resolve(bakedDir, "..", "..", "bin", "plexer-hook-client.cjs") : "";
    return `#!/usr/bin/env node
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const BAKED = ${JSON.stringify(bakedDir)};
const BAKED_CLIENT = ${JSON.stringify(bakedClient)};
${dedupGlobalHooks ? buildShimDedupBlock() : ""}function entry(name) {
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
export const hooksShim = (bakedDir) => shim("hooks.js", "m.main(process.argv[2])", bakedDir, true, true);
