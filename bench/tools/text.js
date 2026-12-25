/** Baseline with no graph: a whole-word text search for each definition's name. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const version = () => "whole-word search";
export const index = () => {};

export function graph(root, { files, names, definitions }) {
    const wanted = new Map();
    definitions.forEach(([file, name, , line]) => { const list = wanted.get(names[name]) ?? []; list.push({ file: files[file], line }); wanted.set(names[name], list); });
    const links = [];
    for (const file of files) {
        readFileSync(join(root, file), "utf8").split("\n").forEach((text, i) => {
            for (const name of new Set(text.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu))) {
                for (const target of wanted.get(name) ?? []) links.push({ name, file: target.file, start: target.line, end: target.line, by: { file, start: i + 1, end: i + 1 }, sites: [i + 1], tier: "text" });
            }
        });
    }
    return { nodes: [...wanted].flatMap(([name, places]) => places.map(({ file, line }) => ({ name, file, start: line, end: line }))), links };
}
