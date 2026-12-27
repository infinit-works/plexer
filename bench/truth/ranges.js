/** Named function ranges of single files at any commit: { name, start, end } per function, without a full index. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CACHE } from "../corpus.js";
import { typescriptScopes } from "./scopes-ts.js";

const here = (name) => join(import.meta.dirname, name);
const parsed = (command, args, files) =>
    JSON.parse(execFileSync(command, args, { input: files.join("\n"), encoding: "utf8", maxBuffer: 1 << 28 }));

/** Rust and Luau here are formatted by rustfmt and stylua, so a block ends at the first closer on its opener's indentation. */
function byIndentation(root, files, opener, closer, complete) {
    return Object.fromEntries(
        files.map((file) => {
            const lines = readFileSync(join(root, file), "utf8").split("\n"),
                functions = [];
            lines.forEach((line, i) => {
                const match = opener.exec(line);
                if (!match) return;
                const closes = (text) =>
                    text.startsWith(match[1] + closer) && !/\w/.test(text[match[1].length + closer.length] ?? "");
                let end = i;
                while (end < lines.length && !closes(lines[end]) && !complete.test(lines[end].slice(match[1].length)))
                    end++;
                functions.push([i + 1, Math.min(end + 1, lines.length), i + 1]);
            });
            return [file, { functions }];
        }),
    );
}

const RANGES = {
    typescript: (root, files) =>
        typescriptScopes(createRequire(join(CACHE, "tools", "scip", "package.json"))("typescript"), root, files),
    python: (root, files) => parsed("python3", ["-I", "-W", "ignore", here("scopes.py"), root], files),
    go(root, files) {
        const binary = join(CACHE, "tools", "go", "scopes");
        if (!existsSync(binary)) execFileSync("go", ["build", "-o", binary, here("scopes.go")]);
        return parsed(binary, [root], files);
    },
    rust: (root, files) =>
        byIndentation(
            root,
            files,
            /^(\s*)(?:pub(?:\([^)]*\))? )?(?:const )?(?:async )?(?:unsafe )?(?:extern "C" )?fn [a-z_]/,
            "}",
            /^(?:pub|const|async|unsafe|extern|fn)\b.*[;}]\s*$|^\).*;\s*$/,
        ),
    luau: (root, files) =>
        byIndentation(
            root,
            files,
            /^(\s*)(?:(?:local|export) )?(?:function [A-Za-z_]|[\w.]+ = function\b)/,
            "end",
            /^\S.*function\b.*\bend\s*$/,
        ),
};

const NAME = {
    rust: /\bfn (\w+)/,
    luau: /function (?:[\w]+[.:])*(\w+)|([\w]+) = function/,
    go: /^func (?:\([^)]*\) )?(\w+)/,
    python: /\bdef (\w+)/,
    typescript:
        /^\s*(?:(?:export|default|return|public|private|protected|static|override|async|get|set|const|let|var|function|readonly)\b(?!\s*[(:=])\*?\s*)*\*?(['"#]?[\w$]+)/,
};

/** Is there a #[test] among the attributes and comments above this line? */
function isUnitTest(lines, line) {
    for (let i = line - 2; i >= 0 && /^\s*(?:#|\/\/)/.test(lines[i]); i--)
        if (/#\[(?:\w+::)*test\b/.test(lines[i])) return true;
    return false;
}

export function functionRanges(lang, root, files) {
    const ranges = {};
    for (const [file, { functions }] of Object.entries(RANGES[lang](root, files))) {
        const lines = readFileSync(join(root, file), "utf8").split("\n");
        ranges[file] = functions
            .map(([start, end, line]) => {
                const found = NAME[lang].exec(lines[line - 1]);
                return { name: (found?.[1] ?? found?.[2] ?? "").replace(/^['"#]/, ""), start, end, line };
            })
            .filter((f) => f.name && !(lang === "rust" && isUnitTest(lines, f.line)))
            .map(({ name, start, end }) => ({ name, start, end }));
        // Rust keeps unit tests at the end of the file they test.
        const tests = lang === "rust" ? lines.findIndex((line) => /^mod tests? \{/.test(line)) : -1;
        if (tests >= 0) ranges[file] = ranges[file].filter((f) => f.start <= tests);
    }
    return ranges;
}
