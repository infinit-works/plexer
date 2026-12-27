/** Rebuilds frozen answers: npm run bench:truth [project...]. Needs the network and the checkers listed in bench/README.md. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { CORPUS, fetchProject } from "../corpus.js";

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CORPUS);
for (const name of names) {
    await fetchProject(name);
    for (const suite of ["graph", "retrieval", "drift"].filter((s) => CORPUS[name].suites.includes(s))) {
        const { status } = spawnSync(
            process.execPath,
            ["--no-warnings", join(import.meta.dirname, `${suite}.js`), name],
            { stdio: "inherit" },
        );
        if (status) process.exit(status);
    }
}
