/** The tree of a large file that is parsed from the last one equals one that is parsed from nothing. */
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { grammarNameOf, grammarOf, parseWasm, warmGrammars } from "../../src/graph/grammars.js";
import { keepLastTrees } from "../../src/graph/last-trees.js";
import { parseTreeWithTimeout } from "../../src/graph/parse-timeout.js";
import { parserFor } from "../../src/graph/syntax-tree.js";
import { damaged, randomNumbers, readProjects } from "../helpers/uses.js";

const files = readProjects()
    .flatMap(({ files }) => [...files])
    .filter(([path]) => grammarNameOf(path));
/** For each language, a file of at least 20 KB. */
const largeFiles = [...Map.groupBy(files, ([path]) => grammarNameOf(path))].map(([name, all]) => {
    const text = all.map(([, one]) => one).join("\n");
    return [name, text.repeat(Math.ceil(25_000 / text.length))];
});

before(async () => {
    await warmGrammars(files.map(([path]) => path));
    keepLastTrees();
});

/** An edit that leaves the file valid. */
function renamedWord(text, random) {
    const words = [...text.matchAll(/\b[a-z]\w{4,}/g)],
        { index, 0: word } = words[random(words.length)];
    return `${text.slice(0, index)}${word}Two${text.slice(index + word.length)}`;
}

function nodesOf(tree) {
    const cursor = tree.walk(),
        found = [];
    const visit = () => {
        found.push(
            [
                cursor.nodeType,
                cursor.currentFieldName,
                cursor.startIndex,
                cursor.endIndex,
                cursor.startPosition.row,
                cursor.startPosition.column,
            ].join(" "),
        );
        if (!cursor.gotoFirstChild()) return;
        do visit();
        while (cursor.gotoNextSibling());
        cursor.gotoParent();
    };
    visit();
    cursor.delete();
    return found;
}

for (const [name, original] of largeFiles) {
    test(name, () => {
        const first = parseWasm(grammarOf(name), original),
            isValid = !first.hasError;
        first._tree.delete();
        const random = randomNumbers(7),
            parser = parserFor(null, grammarOf(name)),
            parse = parser.parse;
        let reused = 0;
        parser.parse = function (text, old, ...rest) {
            const tree = parse.call(this, text, old, ...rest);
            if (old && tree && !tree.rootNode.hasError) reused++;
            return tree;
        };
        let text = original;
        for (let round = 0; round < 12; round++) {
            text = [renamedWord, damaged, () => original][round % 3](text, random);
            const root = parseWasm(grammarOf(name), text),
                { tree } = parseTreeWithTimeout(parser, text);
            assert.deepEqual(nodesOf(root._tree), nodesOf(tree), `round ${round}`);
            root._tree.delete();
            tree.delete();
        }
        parser.parse = parse;
        assert.ok(reused || !isValid, "at least one tree was made from the last one"); // Some files are not valid when they are joined.
    });
}
