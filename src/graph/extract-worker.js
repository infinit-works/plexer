/** A process that extracts a part of the files of a repository. See `extract-files.js`. */
import { extractFromDisk } from "./extract-any.js";
import { warmGrammars } from "./grammars.js";
import { shareExtraction } from "./ast-cas.js";

process.once("disconnect", () => process.exit(0));
process.once("message", async ({ items, options }) => {
    try {
        await warmGrammars(
            items.map(({ rel }) => rel),
            items.some(({ isLuau }) => isLuau),
        );
        const results = items.map((item) => extractFromDisk(item, options));
        // The build does not have to wait until other checkouts can use the results.
        process.send({ results }, () => {
            if (options.writeStamp) {
                for (let i = 0; i < results.length; i++) {
                    results[i].words = undefined;
                    results[i].shingles = undefined;
                    results[i].encodedRawEdges = undefined;
                }
                shareExtraction(items, results, options);
            }
            process.exit(0);
        });
    } catch (error) {
        process.send({ fatal: error.stack ?? String(error) }, () => process.exit(1));
    }
});
