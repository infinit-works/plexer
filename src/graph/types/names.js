/**
 * The names that a file uses from elsewhere, read from its terms alone. This finds the users of a definition that is
 * gone from the index, so there is nothing left to resolve to.
 */
import { USE } from "./collect.js";
import { own } from "./evaluate.js";

/** The name of the class that a term is a value of, as far as the term says it. */
function typeName(terms, index) {
    const [op, of, name] = terms[index] ?? [];
    if (op === "new" || op === "with") return typeName(terms, of);
    return op === "name" ? of : op === "global" ? lastName(of) : op === "get" ? name : undefined;
}

const lastName = (path) => path.slice(path.lastIndexOf(".") + 1);

const ADDS = new Set(["given", "with", "constant", "otherwise"]);
/**
 * The term without what a call adds to it. A bare name that can also be a member of the class around it ends with the
 * name itself.
 */
const plain = (terms, term) =>
    term?.[0] === "first"
        ? plain(terms, terms[term[1].at(-1)])
        : ADDS.has(term?.[0])
          ? plain(terms, terms[term[1]])
          : term;

export function* outsideNames({ file, lang, types: { terms, imports, uses } }) {
    for (const [suffix, list] of Object.entries(uses)) {
        for (let i = 0; i < list.length; i += 3) {
            const flags = list[i + 1],
                [op, of, member] = plain(terms, terms[list[i + 2]]);
            if (op !== "name" && op !== "get" && op !== "global") continue;
            const isMember = op === "get",
                receiver = isMember ? plain(terms, terms[of]) : null;
            const start = !isMember ? of : receiver?.[0] === "name" ? receiver[1] : null;
            // In Rust, a module is named by its place in the crate, not by a path to its file.
            const imported =
                receiver?.[0] === "module" && lang !== "rust"
                    ? { specifier: receiver[1], isNamespace: true }
                    : own(imports, start);
            yield {
                source: suffix ? `${file}#${suffix}` : file,
                relation:
                    flags & USE.CALL
                        ? "calls"
                        : flags & USE.EXTENDS
                          ? "extends"
                          : flags & USE.IMPLEMENTS
                            ? "implements"
                            : "references",
                name: isMember ? member : (imported?.name ?? lastName(of)),
                typeOnly: Boolean(flags & USE.TYPE),
                ...(isMember ? { viaMember: true, recvType: typeName(terms, of) } : {}),
                ...(imported && (!isMember || imported.isNamespace)
                    ? { specifier: imported.specifier, isDefault: imported.isDefault }
                    : {}),
            };
        }
    }
}
