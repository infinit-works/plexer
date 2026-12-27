/** Frozen answers for Luau, asked from luau-lsp one definition at a time. Same rules as scip.js. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CACHE } from "../corpus.js";
import { LanguageServer } from "./lsp.js";
import { freeze, USE } from "./scip.js";

const KIND = { 11: "type", 12: "function", 13: "value" };
const SETTINGS = { "luau-lsp": { index: { enabled: true, maxFiles: 10000 }, platform: { type: "standard" } } };

export async function luauServer(root, files) {
    const server = new LanguageServer(join(CACHE, "tools", "luau", "luau-lsp"), ["lsp"], root, SETTINGS);
    await server.start({
        workspace: { configuration: true },
        textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
    });
    for (const file of files) server.open(file, "luau");
    return server;
}

export async function luauAnswers(root, files) {
    files = [...files].sort();
    const server = await luauServer(root, files);
    const lines = files.map((file) => readFileSync(join(root, file), "utf8").split(/\r?\n/));
    const scopes = {},
        definitions = new Map(),
        uses = [],
        aliases = [];
    const document = (file) => ({ uri: server.uri(files[file]) });
    const fileOf = (uri) => files.indexOf(decodeURIComponent(uri.slice(server.uri("").length)).replace(/^\//, ""));
    const seen = new Set(),
        bases = new Map();
    const at = (file, position) => `${file}:${position.line}:${position.character}`;

    for (let file = 0; file < files.length; file++) {
        const functions = [];
        const visit = async (symbol, nested) => {
            const kind = KIND[symbol.kind];
            const name = symbol.name.split(/[.:]/).at(-1);
            const { start } = symbol.selectionRange;
            if (kind === "function")
                functions.push([symbol.range.start.line + 1, symbol.range.end.line + 1, start.line + 1]);
            if (kind && !(nested && kind === "value") && /^[A-Za-z_]\w*$/.test(name)) {
                // The server selects `Module` in `function Module.name`, so step to the member itself.
                const position = { line: start.line, character: start.character + symbol.name.length - name.length };
                const id = at(file, position);
                definitions.set(id, { file, name, kind, lines: [start.line + 1] });
                seen.add(id);
                const found = await server.request("textDocument/references", {
                    textDocument: document(file),
                    position,
                    context: { includeDeclaration: false },
                });
                for (const { uri, range } of found ?? []) {
                    const used = fileOf(uri);
                    if (used < 0 || seen.has(at(used, range.start))) continue;
                    seen.add(at(used, range.start));
                    // `Api.name = Module.name` re-exports it, so a use of `Api.name` is "via" the original.
                    const alias = /^(\s*(?:[\w.]+\.)?)([A-Za-z_]\w*)\s*=\s*[\w.]+\s*(?:::.*)?[,;]?\s*$/.exec(
                        lines[used][range.start.line],
                    );
                    if (alias && range.start.character > alias[0].indexOf("="))
                        aliases.push({
                            of: id,
                            file: used,
                            position: { line: range.start.line, character: alias[1].length },
                        });
                    const exported =
                        Boolean(alias) ||
                        /^\s*export type \w+(?:<[^>]*>)?\s*=\s*[\w.]+(?:<[^>]*>)?\s*$/.test(
                            lines[used][range.start.line],
                        );
                    const after = lines[used][range.start.line].slice(range.end.character);
                    uses.push({
                        symbol: id,
                        name,
                        file: used,
                        line: range.start.line + 1,
                        use: exported ? USE.import : /^\s*[("'{]/.test(after) ? USE.call : USE.other,
                    });
                }
            }
            for (const child of symbol.children ?? []) await visit(child, true);
        };
        for (const symbol of await server.request("textDocument/documentSymbol", { textDocument: document(file) }))
            await visit(symbol, false);
        scopes[files[file]] = { functions, imports: [] };
    }

    for (const alias of aliases) {
        const id = at(alias.file, alias.position);
        bases.set(alias.of, [...(bases.get(alias.of) ?? []), id]);
        const found = await server.request("textDocument/references", {
            textDocument: document(alias.file),
            position: alias.position,
            context: { includeDeclaration: false },
        });
        for (const { uri, range } of found ?? []) {
            const used = fileOf(uri);
            if (used < 0) continue;
            const name = lines[used][range.start.line].slice(range.start.character, range.end.character);
            uses.push({ symbol: id, name, file: used, line: range.start.line + 1 });
            seen.add(at(used, range.start));
        }
    }

    // A same-named identifier that resolves to something else shows a wrong link. One that resolves to nothing is unknown.
    const names = new Set([...definitions.values()].map((d) => d.name));
    for (let file = 0; file < files.length; file++) {
        for (const [index, text] of lines[file].entries()) {
            const elsewhere = new Set(),
                unknown = new Set();
            for (const match of text.replace(/--.*$/, "").matchAll(/[A-Za-z_]\w*/g)) {
                const position = { line: index, character: match.index };
                if (!names.has(match[0]) || seen.has(at(file, position))) continue;
                const target = await server.request("textDocument/definition", {
                    textDocument: document(file),
                    position,
                });
                ([target].flat().some(Boolean) ? elsewhere : unknown).add(match[0]);
            }
            // `enum = Codecs.enum`: when the server cannot follow one of two same names, the line stays unknown.
            for (const name of elsewhere)
                if (!unknown.has(name)) uses.push({ symbol: null, name, file, line: index + 1 });
        }
    }
    server.stop();
    return freeze({ files, definitions, uses, bases, scopes });
}
