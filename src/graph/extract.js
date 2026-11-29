/**
 * Tier-1 extraction facade: preserves all exports while delegating to
 * `src/graph/extract/core.js` and per-language modules.
 */
import { fileResidual, mintId, searchBody } from "../util/id.js";
import { extractLeadingSummary } from "./extract/ast.js";
import { createDepthExtractor, warmDepthGrammars } from "./extract/core.js";
import { goSpec } from "./extract/go.js";
import { javaSpec } from "./extract/java.js";
import { kotlinSpec } from "./extract/kotlin.js";
import { phpSpec } from "./extract/php.js";
import { pythonSpec } from "./extract/python.js";
import { rSpec } from "./extract/r.js";
import { swiftSpec } from "./extract/swift.js";
import { tsJsSpec } from "./extract/ts-js.js";
import { cCppExported, isNodeExported, rustExported } from "./extract/visibility.js";
import { depthExtensions, languageLabelOf, languageOf } from "./languages.js";

export {
    cCppExported,
    depthExtensions,
    extractLeadingSummary,
    fileResidual,
    isNodeExported,
    languageLabelOf,
    languageOf,
    mintId,
    rustExported,
    searchBody,
    warmDepthGrammars,
};

const LANG_SPECS = {
    typescript: tsJsSpec,
    tsx: tsJsSpec,
    python: pythonSpec,
    go: goSpec,
    java: javaSpec,
    kotlin: kotlinSpec,
    swift: swiftSpec,
    php: phpSpec,
    r: rSpec,
};

export const extractFile = createDepthExtractor(LANG_SPECS);
