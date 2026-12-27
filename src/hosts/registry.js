import { existsSync } from "node:fs";
import { join } from "node:path";
import { instructionBody, cursorRule, kiroSteering, windsurfRule } from "./instructions.js";
import { skillTemplate } from "../claude/shim-template.js";
import { dirExists } from "../util/fs.js";
import { codexHome } from "../util/paths.js";

const hasAnyDir = (...paths) => paths.some(dirExists);
const hasAnyFile = (...paths) => paths.some(existsSync);

export const HOSTS = [
    {
        id: "agents",
        name: "AGENTS.md hosts (Codex-style CLIs, editors that read AGENTS.md)",
        kind: "section",
        relPath: "AGENTS.md",
        content: instructionBody,
        detect: (home) => hasAnyDir(codexHome(home), join(home, ".config", "agents")),
    },
    {
        id: "adal",
        name: "AdaL",
        kind: "owned",
        relPath: join(".adal", "skills", "plexer", "SKILL.md"),
        content: skillTemplate,
        detect: (home, repo) => hasAnyDir(join(home, ".adal"), join(repo, ".adal")),
    },
    {
        id: "cursor",
        name: "Cursor",
        kind: "owned",
        relPath: join(".cursor", "rules", "plexer.mdc"),
        content: cursorRule,
        detect: (home, repo) => hasAnyDir(join(home, ".cursor"), join(repo, ".cursor")),
    },
    {
        id: "gemini",
        name: "Gemini CLI",
        kind: "section",
        relPath: "GEMINI.md",
        content: instructionBody,
        detect: (home, repo) =>
            hasAnyFile(
                join(home, ".gemini", "settings.json"),
                join(home, ".gemini", "oauth_creds.json"),
                join(repo, ".gemini", "settings.json"),
            ),
    },
    {
        id: "grok",
        name: "Grok (xAI)",
        kind: "owned",
        relPath: join(".grok", "skills", "plexer", "SKILL.md"),
        content: skillTemplate,
        detect: (home, repo) => hasAnyDir(join(home, ".grok"), join(repo, ".grok")),
    },
    {
        id: "hermes",
        name: "Hermes Agent (Nous Research)",
        kind: "section",
        relPath: "AGENTS.md",
        content: instructionBody,
        detect: (home, repo) =>
            hasAnyDir(join(home, ".hermes"), join(home, "AppData", "Local", "hermes"), join(repo, ".hermes")),
    },
    {
        id: "antigravity",
        name: "Google Antigravity",
        kind: "section",
        relPath: "AGENTS.md",
        content: instructionBody,
        detect: (home, repo) =>
            hasAnyDir(
                join(home, ".gemini", "config"),
                join(home, ".gemini", "antigravity"),
                join(home, ".gemini", "antigravity-cli"),
                join(repo, ".agents"),
            ),
    },
    {
        id: "opencode",
        name: "OpenCode",
        kind: "section",
        relPath: "AGENTS.md",
        content: instructionBody,
        detect: (home, repo) => dirExists(join(home, ".config", "opencode")) || existsSync(join(repo, "opencode.json")),
    },
    {
        id: "copilot",
        name: "GitHub Copilot",
        kind: "section",
        relPath: join(".github", "copilot-instructions.md"),
        content: instructionBody,
        detect: (_home, repo) => existsSync(join(repo, ".github", "copilot-instructions.md")),
    },
    {
        id: "kiro",
        name: "Kiro",
        kind: "owned",
        relPath: join(".kiro", "steering", "plexer.md"),
        content: kiroSteering,
        detect: (home, repo) => hasAnyDir(join(home, ".kiro"), join(repo, ".kiro")),
    },
    {
        id: "windsurf",
        name: "Windsurf",
        kind: "owned",
        relPath: join(".windsurf", "rules", "plexer.md"),
        content: windsurfRule,
        detect: (home, repo) => hasAnyDir(join(home, ".codeium", "windsurf"), join(repo, ".windsurf")),
    },
];

export const allHostIds = () => [...HOSTS.map((h) => h.id), "claude"];
export const detectClaude = (home, repo) => hasAnyDir(join(home, ".claude"), join(repo, ".claude"));
export const detectHosts = (home, repo) => HOSTS.filter((h) => h.detect(home, repo));
