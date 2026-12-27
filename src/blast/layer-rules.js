import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonc } from "../util/jsonc.js";
import { globToRegExp } from "../util/paths.js";

/**
 * Which files must not import which, from `layerRules` in `plexer.json`:
 *
 *     { "layerRules": [{ "from": "src/client/**", "to": "src/server/**", "reason": "the client runs in a browser" }] }
 *
 * `to` can be a list. Imports of types alone are allowed.
 */
export function loadLayerRules(root) {
    try {
        return compileLayerRules(parseJsonc(readFileSync(join(root, "plexer.json"), "utf8")).layerRules);
    } catch {
        return [];
    }
}

export function compileLayerRules(rules) {
    if (!Array.isArray(rules)) return [];
    return rules
        .filter((rule) => rule?.from && rule.to?.length)
        .flatMap(({ from, to, reason }) =>
            [to].flat().map((target) => {
                const [source, forbidden] = [globToRegExp(from), globToRegExp(target)];
                return {
                    from,
                    to: target,
                    reason: reason ?? `${from} must not import ${target}`,
                    forbids: (file, imported) => source.test(file) && forbidden.test(imported),
                };
            }),
        );
}
