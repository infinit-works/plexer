/** Extraction by file name, for every supported language. */
import { containerLangOf, extractContainer, warmContainerGrammars } from "./container.js";
import { extractFile, languageOf, warmDepthGrammars } from "./extract.js";
import { extractGeneric, genericLangOf, warmGenericGrammars } from "./generic.js";

/** Loads what `extractAnyFile` needs for these files. Without it, a file of a language that is not loaded yet has no definitions. */
export async function warmGrammarsFor(paths) {
    const containers = new Set(), depth = new Set(), generic = new Set();
    for (const path of paths) {
        const container = containerLangOf(path), language = container ? null : languageOf(path);
        if (container) containers.add(container.name);
        else if (language) depth.add(language);
        else if (genericLangOf(path)) generic.add(genericLangOf(path).name);
    }
    await Promise.all([
        containers.size && warmContainerGrammars([...containers]),
        depth.size && warmDepthGrammars([...depth]),
        generic.size && warmGenericGrammars([...generic]),
    ]);
}

/** The nodes and raw edges of a file, or null when no grammar covers it. */
export function extractAnyFile(path, source) {
    if (containerLangOf(path)) return extractContainer(path, source);
    if (languageOf(path)) return extractFile(path, source);
    if (genericLangOf(path)) return extractGeneric(path, source);
    return null;
}
