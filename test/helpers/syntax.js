import { inspectSyntaxErrorsSync } from "../../src/graph/ast-guard.js";
import { warmGrammars } from "../../src/graph/grammars.js";

/** The syntax errors of a text, also when its grammar isn't loaded yet. */
export async function syntaxErrors(path, text) {
    await warmGrammars([path]);
    return inspectSyntaxErrorsSync(path, text);
}
