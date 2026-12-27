/** Baseline with no graph: a whole-word text search for each definition's name. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { functionRanges } from "../truth/ranges.js";

export const version = () => "whole-word search";
export const index = () => {};

export function graph(root, { files, names, definitions }) {
    const wanted = new Map();
    definitions.forEach(([file, name, , line]) => {
        const list = wanted.get(names[name]) ?? [];
        list.push({ file: files[file], line });
        wanted.set(names[name], list);
    });
    const links = [];
    for (const file of files) {
        readFileSync(join(root, file), "utf8")
            .split("\n")
            .forEach((text, i) => {
                for (const name of new Set(text.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu))) {
                    for (const target of wanted.get(name) ?? [])
                        links.push({
                            name,
                            file: target.file,
                            start: target.line,
                            end: target.line,
                            by: { file, start: i + 1, end: i + 1 },
                            sites: [i + 1],
                            tier: "text",
                        });
                }
            });
    }
    return {
        nodes: [...wanted].flatMap(([name, places]) =>
            places.map(({ file, line }) => ({ name, file, start: line, end: line })),
        ),
        links,
    };
}

const terms = (text) =>
    text
        .replace(/([a-z\d])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .match(/[a-z][a-z\d]+/g) ?? [];

/** Ranks functions by BM25 over their words. No graph, no history, no tuning. */
function ranked(root, question, { lang, files }) {
    const functions = Object.entries(functionRanges(lang, root, files)).flatMap(([file, list]) => {
        const lines = readFileSync(join(root, file), "utf8").split("\n");
        return list.map((f) => ({
            ...f,
            file,
            lines: lines.slice(f.start - 1, f.end),
            words: terms(`${file} ${lines.slice(f.start - 1, f.end).join(" ")}`),
        }));
    });
    const average = functions.reduce((sum, f) => sum + f.words.length, 0) / functions.length;
    const wanted = [...new Set(terms(question))],
        holders = new Map(wanted.map((word) => [word, functions.filter((f) => f.words.includes(word)).length]));
    for (const f of functions) {
        f.score = wanted.reduce((sum, word) => {
            const count = f.words.filter((w) => w === word).length,
                rarity = Math.log(1 + (functions.length - holders.get(word) + 0.5) / (holders.get(word) + 0.5));
            return sum + (rarity * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * f.words.length) / average));
        }, 0);
    }
    return functions.filter((f) => f.score > 0).sort((a, b) => b.score - a.score);
}

const heading = (f) => `${f.file}:${f.start}-${f.end} ${f.name}`;
/** The second search spends its answer on source code, as Plexer and codegraph do, so it shows what the ranking alone is worth. */
export const searches = {
    "word ranking": (...ask) =>
        ranked(...ask)
            .slice(0, 200)
            .map((f) => `${heading(f)} ${f.lines[0].trim()}`)
            .join("\n"),
    "word ranking, with source": (...ask) =>
        ranked(...ask)
            .slice(0, 20)
            .map((f) => [heading(f), ...f.lines.map((line, i) => `${f.start + i}: ${line}`)].join("\n"))
            .join("\n\n"),
};
export const defaultSearch = "word ranking";
