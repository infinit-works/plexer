import { enclosingContainerDef, walkBreadth } from "./shared.js";
import { calledName, modulesIn } from "../types/elixir.js";

/** `alias App.{Repo, User}` and the like. */
export function extractElixirImports(node, specs) {
    if (node.type === "call" && /^(?:alias|import|require|use)$/.test(calledName(node))) specs.push(...modulesIn(node));
}

/** The struct that a module defines has no name of its own. */
export function extractElixirStructs(root, defs, mkDef) {
    walkBreadth(root, (node) => {
        const [, name] = /^def(struct|exception)$/.exec(node.type === "call" ? calledName(node) : "") ?? [];
        if (name) mkDef(name, "struct", node, enclosingContainerDef(defs, node.startIndex)?.name ?? null);
    });
}
