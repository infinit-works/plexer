export const DEPTH_EXTENSIONS = [
    { ext: ".tsx", grammar: "tsx", label: "tsx" }, { ext: ".jsx", grammar: "tsx", label: "jsx" },
    { ext: ".mts", grammar: "typescript", label: "typescript" }, { ext: ".cts", grammar: "typescript", label: "typescript" },
    { ext: ".ts", grammar: "typescript", label: "typescript" }, { ext: ".mjs", grammar: "typescript", label: "javascript" },
    { ext: ".cjs", grammar: "typescript", label: "javascript" }, { ext: ".js", grammar: "typescript", label: "javascript" },
    { ext: ".pyi", grammar: "python", label: "python" }, { ext: ".py", grammar: "python", label: "python" },
    { ext: ".go", grammar: "go", label: "go" }, { ext: ".java", grammar: "java", label: "java" },
    { ext: ".kt", grammar: "kotlin", label: "kotlin" }, { ext: ".kts", grammar: "kotlin", label: "kotlin" },
    { ext: ".swift", grammar: "swift", label: "swift" }, { ext: ".php", grammar: "php", label: "php" },
    { ext: ".r", grammar: "r", label: "r" },
];

export const GENERIC_LANGS = [
    { name: "rust", exts: [".rs"], wasm: "rust" },
    { name: "c", exts: [".c", ".h"], wasm: "c" },
    { name: "cpp", exts: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h++", ".c++", ".inl", ".ipp", ".tpp", ".ixx"], wasm: "cpp" },
    { name: "ruby", exts: [".rb"], wasm: "ruby" }, { name: "c_sharp", exts: [".cs"], wasm: "c_sharp" },
    { name: "scala", exts: [".scala", ".sc"], wasm: "scala" }, { name: "elixir", exts: [".ex", ".exs"], wasm: "elixir" },
    { name: "solidity", exts: [".sol"], wasm: "solidity" }, { name: "ocaml", exts: [".ml"], wasm: "ocaml" },
    { name: "ocaml_interface", exts: [".mli"], wasm: "ocaml_interface" }, { name: "zig", exts: [".zig"], wasm: "zig" },
    { name: "dart", exts: [".dart"], wasm: "dart" }, { name: "clojure", exts: [".clj", ".cljs", ".cljc", ".bb"], wasm: "clojure" },
    { name: "nix", exts: [".nix"], wasm: "nix" }, { name: "lua", exts: [".lua"], wasm: "lua" },
    { name: "luau", exts: [".luau"], wasm: "luau" }, { name: "bash", exts: [".sh", ".bash", ".zsh"], wasm: "bash" },
    { name: "sql", exts: [".sql"], wasm: "sql" }, { name: "hcl", exts: [".tf", ".tfvars", ".hcl"], wasm: "hcl" },
    { name: "proto", exts: [".proto"], wasm: "proto" }, { name: "graphql", exts: [".graphql", ".gql"], wasm: "graphql" },
    { name: "objc", exts: [".m", ".mm"], wasm: "objc" }, { name: "haskell", exts: [".hs"], wasm: "haskell" },
    { name: "gleam", exts: [".gleam"], wasm: "gleam" }, { name: "cuda", exts: [".cu", ".cuh"], wasm: "cuda" },
];

export const CONTAINER_LANGS = [
    { name: "vue", exts: [".vue"], wasm: "vue", block: "script_element", body: "raw_text", inner: "typescript", warmInner: ["typescript", "tsx"] },
    { name: "svelte", exts: [".svelte"], wasm: "svelte", block: "script_element", body: "raw_text", inner: "typescript", warmInner: ["typescript", "tsx"] },
    { name: "astro", exts: [".astro"], wasm: "astro", block: "script_element", body: "raw_text", frontmatterBlock: "frontmatter", frontmatterBody: "frontmatter_js_block", inner: "typescript", warmInner: ["typescript", "tsx"] },
];

const GENERIC_EXTS_SORTED = GENERIC_LANGS.flatMap((l) => l.exts.map((e) => [e, l])).sort((a, b) => b[0].length - a[0].length);
const CONTAINER_EXTS = CONTAINER_LANGS.flatMap((l) => l.exts.map((e) => [e, l]));
const FAMILY_OF = new Map([
    ["typescript", "tsx"], ["java", "kotlin", "scala", "clojure"], ["c", "cpp", "objc", "cuda"], ["lua", "luau"], ["ocaml", "ocaml_interface"],
].flatMap((g) => g.map((l) => [l, g[0]])));

const depthEntryFor = (path) => { const p = path.toLowerCase(); return DEPTH_EXTENSIONS.find((e) => p.endsWith(e.ext)); };
export const depthExtensions = () => DEPTH_EXTENSIONS.map((e) => e.ext);
export const languageOf = (path) => depthEntryFor(path)?.grammar ?? null;
export const genericLangOf = (path) => { const l = path.toLowerCase(); return GENERIC_EXTS_SORTED.find(([e]) => l.endsWith(e))?.[1] ?? null; };
export const genericExtensions = () => GENERIC_LANGS.flatMap((l) => l.exts);
export const containerLangOf = (path) => { const l = path.toLowerCase(); return CONTAINER_EXTS.find(([e]) => l.endsWith(e))?.[1] ?? null; };
export const containerExtensions = () => CONTAINER_LANGS.flatMap((l) => l.exts);

export function languageLabelOf(path) {
    const label = depthEntryFor(path)?.label ?? containerLangOf(path)?.name;
    if (label != null) return label;
    const gen = genericLangOf(path)?.name;
    return gen === "ocaml_interface" ? "ocaml" : gen ?? null;
}

export function familyOf(path) {
    const lang = languageOf(path) ?? containerLangOf(path)?.inner ?? genericLangOf(path)?.name ?? null;
    return lang ? (FAMILY_OF.get(lang) ?? lang) : null;
}

export function reachable(file, candidatePath) {
    const from = familyOf(file);
    if (from === null) return true;
    const to = familyOf(candidatePath);
    return to === null || from === to;
}
