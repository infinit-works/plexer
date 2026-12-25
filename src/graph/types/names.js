/**
 * The names that a file uses from elsewhere, read from its terms alone. This finds the users of a definition that is
 * gone from the index, so there is nothing left to resolve to.
 */
import { USE } from "./collect.js";

/** The name of the class that a term is a value of, as far as the term says it. */
function typeName(terms, index) {
    const [op, of, name] = terms[index] ?? [];
    if (op === "new" || op === "with") return typeName(terms, of);
    return op === "name" ? of : op === "get" ? name : undefined;
}

export function* outsideNames({ file, types: { terms, imports, uses } }) {
    for (const [suffix, list] of Object.entries(uses)) {
        for (let i = 0; i < list.length; i += 3) {
            const flags = list[i + 1], [op, of, member] = terms[list[i + 2]];
            if (op !== "name" && op !== "get") continue;
            const isMember = op === "get", receiver = isMember ? terms[of] : null;
            const imported = Object.hasOwn(imports, isMember ? receiver?.[1] : of) && (!isMember || receiver[0] === "name") ? imports[isMember ? receiver[1] : of] : null;
            yield {
                source: suffix ? `${file}#${suffix}` : file,
                relation: flags & USE.CALL ? "calls" : flags & USE.EXTENDS ? "extends" : flags & USE.IMPLEMENTS ? "implements" : "references",
                name: isMember ? member : imported?.name ?? of,
                typeOnly: Boolean(flags & USE.TYPE),
                ...(isMember ? { viaMember: true, recvType: typeName(terms, of) } : {}),
                ...(imported && (!isMember || imported.isNamespace) ? { specifier: imported.specifier, isDefault: imported.isDefault } : {}),
            };
        }
    }
}
