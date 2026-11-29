import cjsBarrel from "./cjs-barrel.cjs";
import { normalizeKey, makeQuery } from "./esm-helper.mjs";
function mapWith(xs, fn) {
    return xs.map((x) => fn(x));
}
export async function runEsmEntry(items, unknownObj) {
    // DecoyClient.send("ignored")
    const client = cjsBarrel.createPipeline();
    client.send("esm");
    makeQuery().where("a").execute();
    mapWith(items, normalizeKey);
    const plugin = await import("./lazy-plugin.mjs");
    plugin.initPlugin("p");
    unknownObj.send("trap");
    unknownObj.execute();
}
