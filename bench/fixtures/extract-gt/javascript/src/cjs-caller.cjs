const { createPipeline } = require("./cjs-barrel.cjs");
const { normalizeKey } = require("./esm-helper.mjs");
function runCjsEntry(key) {
    const p = createPipeline();
    p.send(normalizeKey(key));
}
module.exports = { runCjsEntry };
