import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { contextDirFor } from "./node-file.js";
import { readJson } from "../util/state.js";

const WORKSPACE_FILE = "workspace.json";
export const workspacePath = (root, override) => join(contextDirFor(root, override), WORKSPACE_FILE);

function isSafeWorkspaceChild(root, child) {
    if (typeof child !== "string") return false;
    const c = child.trim();
    if (!c || c === "." || c === ".." || c.startsWith(".") || /[/\\:]/.test(c)) return false;
    const absRoot = resolve(root), absChild = resolve(absRoot, c);
    const rel = relative(absRoot, absChild);
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return false;
    if (!existsSync(absChild)) return true;
    try {
        if (lstatSync(absChild).isSymbolicLink()) return false;
        const realRel = relative(realpathSync(absRoot), realpathSync(absChild));
        return Boolean(realRel && realRel !== ".." && !realRel.startsWith("../") && !realRel.startsWith("..\\") && !isAbsolute(realRel));
    } catch { return false; }
}

export function readWorkspaceMeta(root, override) {
    const parsed = readJson(workspacePath(root, override));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.children)) return null;
    const children = parsed.children.map(String).filter((c) => isSafeWorkspaceChild(root, c));
    return children.length === 0 && parsed.children.length > 0 ? null : { version: 1, children };
}
