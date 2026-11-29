// Generates the tiny `.cjs` shims installed into `.claude/helpers/` or `~/.codex/hooks/plexer/`.
// Their job is to locate the installed `plexer` skill's `src/claude/<entry>.js` and call into it.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SKILL_MD_URL = new URL("../../SKILL.md", import.meta.url);
let cachedSkill = null;

export function skillTemplate() {
    if (cachedSkill === null) {
        cachedSkill = readFileSync(SKILL_MD_URL, "utf8");
    }
    return cachedSkill;
}

function buildShimLocalHookHelperSnippet() {
    return `const homeResolved = path.resolve(os.homedir());
function hasLocalPlexerHook(startDir, relConfigPath, checkFile) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 25 && cur && cur !== homeResolved; i++) {
    const cfg = path.join(cur, relConfigPath);
    try {
      if ((!checkFile || fs.existsSync(path.join(cur, checkFile))) && fs.existsSync(cfg) && fs.readFileSync(cfg, 'utf8').includes('plexer')) {
        return true;
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT' && err.code !== 'EISDIR' && err.code !== 'EACCES' && err.code !== 'ENOTDIR') throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}
`;
}

const SHIM_GLOBAL_DEDUP_TARGETS = [
    { varName: 'globalClaudeHelpers', envVar: 'CLAUDE_PROJECT_DIR', cfgExpr: "path.join('.claude', 'settings.json')", checkExpr: ", path.join('.claude', 'helpers', 'plexer-hooks.cjs')" },
    { varName: 'globalGeminiHooks', envVar: 'GEMINI_PROJECT_DIR', cfgExpr: "path.join('.gemini', 'settings.json')", checkExpr: ", path.join('.gemini', 'helpers', 'plexer-hooks.cjs')" },
    { varName: 'globalGeminiHelpers', envVar: 'ANTIGRAVITY_PROJECT_DIR', cfgExpr: "path.join('.agents', 'hooks.json')", checkExpr: '' },
    { varName: 'globalCodexHooks', envVar: 'CODEX_PROJECT_DIR', cfgExpr: "path.join('.codex', 'hooks.json')", checkExpr: '' },
];

function buildShimDedupBlock() {
    const branches = SHIM_GLOBAL_DEDUP_TARGETS.map((t, idx) => {
        const kw = idx === 0 ? 'if' : '} else if';
        return `${kw} (__filename.startsWith(${t.varName})) {\n`
            + `  if (hasLocalPlexerHook(process.env.${t.envVar} || process.cwd(), ${t.cfgExpr}${t.checkExpr})) {\n`
            + `    process.stdout.write(dedupOut);\n`
            + `    process.exit(0);\n`
            + `  }`;
    }).join('\n');
    return buildShimLocalHookHelperSnippet()
        + `const ev = process.argv[2] || '';\n`
        + `const dedupOut = (ev === 'agy-pre-tool' || ev === 'agy-stop' || ev === 'agy-post-cascade-response')\n`
        + `  ? '{"decision":"allow"}\\n'\n`
        + `  : '{}\\n';\n`
        + `const globalClaudeHelpers = path.join(homeResolved, '.claude', 'helpers') + path.sep;\n`
        + `const globalGeminiHooks = path.join(homeResolved, '.gemini', 'hooks', 'plexer') + path.sep;\n`
        + `const globalGeminiHelpers = path.join(homeResolved, '.gemini', 'config', 'helpers') + path.sep;\n`
        + `const globalCodexHooks = path.join(homeResolved, '.codex', 'hooks', 'plexer') + path.sep;\n`
        + `${branches}\n}\n`;
}

function buildShimInvokeBlock(entryFile, call, preferHookClient) {
    if (!preferHookClient) {
        return `import(pathToFileURL(entry(${JSON.stringify(entryFile)})).href).then((m) => ${call}).catch(() => { /* plexer unavailable — no-op */ });`;
    }
    return `if (BAKED_CLIENT && fs.existsSync(BAKED_CLIENT)) {
  const client = require(BAKED_CLIENT);
  if (client && typeof client.main === 'function') {
    client.main().then(() => process.exit(0), () => process.exit(0));
  }
} else {
  const claudeTarget = entry(${JSON.stringify(entryFile)});
  const clientTarget = path.resolve(path.dirname(claudeTarget), '..', '..', 'bin', 'plexer-hook-client.cjs');
  if (fs.existsSync(clientTarget)) {
    const client = require(clientTarget);
    if (client && typeof client.main === 'function') {
      client.main().then(() => process.exit(0), () => process.exit(0));
    }
  } else {
    import(pathToFileURL(claudeTarget).href).then((m) => ${call}).catch(() => { /* plexer unavailable — no-op */ });
  }
}`;
}

function buildShimEntryBlock() {
    return `function entry(name) {
  if (BAKED) {
    const bakedFile = path.join(BAKED, name);
    if (fs.existsSync(bakedFile)) return bakedFile;
  }
  const home = os.homedir();
  let binClaudeDir = null;
  const binLink = path.join(home, '.local', 'bin', 'plexer');
  if (fs.existsSync(binLink)) {
    try {
      const realBin = fs.realpathSync(binLink);
      binClaudeDir = path.resolve(path.dirname(realBin), '..', 'src', 'claude');
    } catch (err) {
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    }
  }
  const skillLinks = [
    path.join(home, '.agents', 'skills', 'plexer'),
    path.join(home, '.claude', 'skills', 'plexer'),
    path.join(home, '.gemini', 'skills', 'plexer'),
  ];
  const realSkillDirs = [];
  for (const s of skillLinks) {
    if (!fs.existsSync(s)) continue;
    try {
      realSkillDirs.push(path.join(fs.realpathSync(s), 'src', 'claude'));
    } catch (err) {
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    }
  }
  const candidates = [
    BAKED,
    binClaudeDir,
    ...skillLinks.map((s) => path.join(s, 'src', 'claude')),
    ...realSkillDirs,
  ];
  for (const d of candidates) {
    if (d && fs.existsSync(path.join(d, name))) return path.join(d, name);
  }
  return path.join(BAKED, name);
}`;
}

function shim(entryFile, call, bakedDir, dedupGlobalHooks = false, preferHookClient = false) {
    const dedupBlock = dedupGlobalHooks ? buildShimDedupBlock() : '';
    const invokeBlock = buildShimInvokeBlock(entryFile, call, preferHookClient);
    const bakedClient = preferHookClient && bakedDir ? resolve(bakedDir, '..', '..', 'bin', 'plexer-hook-client.cjs') : '';
    return `#!/usr/bin/env node
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const BAKED = ${JSON.stringify(bakedDir)};
const BAKED_CLIENT = ${JSON.stringify(bakedClient)};
${dedupBlock}
${buildShimEntryBlock()}

${invokeBlock}
`;
}
export function statuslineShim(bakedDir) { return shim('statusline.js', 'm.main()', bakedDir); }
export function hooksShim(bakedDir) { return shim('hooks.js', 'm.main(process.argv[2])', bakedDir, true, true); }