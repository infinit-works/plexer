const DEPTH_EXTENSIONS = [
    { ext: ".tsx", grammar: "tsx", label: "tsx" },
    { ext: ".jsx", grammar: "tsx", label: "jsx" },
    { ext: ".mts", grammar: "typescript", label: "typescript" },
    { ext: ".cts", grammar: "typescript", label: "typescript" },
    { ext: ".ts", grammar: "typescript", label: "typescript" },
    { ext: ".mjs", grammar: "typescript", label: "javascript" },
    { ext: ".cjs", grammar: "typescript", label: "javascript" },
    { ext: ".js", grammar: "typescript", label: "javascript" },
    { ext: ".pyi", grammar: "python", label: "python" },
    { ext: ".py", grammar: "python", label: "python" },
    { ext: ".go", grammar: "go", label: "go" },
    { ext: ".java", grammar: "java", label: "java" },
    { ext: ".kt", grammar: "kotlin", label: "kotlin" },
    { ext: ".kts", grammar: "kotlin", label: "kotlin" },
    { ext: ".swift", grammar: "swift", label: "swift" },
    { ext: ".php", grammar: "php", label: "php" },
    { ext: ".r", grammar: "r", label: "r" },
];

const GENERIC_LANGS = [
    { name: "rust", exts: [".rs"] },
    { name: "c", exts: [".c", ".h"] },
    {
        name: "cpp",
        exts: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h++", ".c++", ".inl", ".ipp", ".tpp", ".ixx"],
    },
    { name: "ruby", exts: [".rb"] },
    { name: "c_sharp", exts: [".cs"] },
    { name: "scala", exts: [".scala", ".sc"] },
    { name: "elixir", exts: [".ex", ".exs"] },
    { name: "solidity", exts: [".sol"] },
    { name: "ocaml", exts: [".ml"] },
    { name: "ocaml_interface", exts: [".mli"] },
    { name: "zig", exts: [".zig"] },
    { name: "dart", exts: [".dart"] },
    { name: "clojure", exts: [".clj", ".cljs", ".cljc", ".bb"] },
    { name: "nix", exts: [".nix"] },
    { name: "lua", exts: [".lua"] },
    { name: "luau", exts: [".luau"] },
    { name: "bash", exts: [".sh", ".bash", ".zsh"] },
    { name: "sql", exts: [".sql"] },
    { name: "hcl", exts: [".tf", ".tfvars", ".hcl"] },
    { name: "proto", exts: [".proto"] },
    { name: "graphql", exts: [".graphql", ".gql"] },
    { name: "objc", exts: [".m", ".mm"] },
    { name: "haskell", exts: [".hs"] },
    { name: "gleam", exts: [".gleam"] },
    { name: "cuda", exts: [".cu", ".cuh"] },
];

export const CONTAINER_LANGS = [
    { name: "vue", exts: [".vue"] },
    { name: "svelte", exts: [".svelte"] },
    { name: "astro", exts: [".astro"] },
];

const GENERIC_EXTS_SORTED = GENERIC_LANGS.flatMap((l) => l.exts.map((e) => [e, l])).sort(
    (a, b) => b[0].length - a[0].length,
);
const CONTAINER_EXTS = CONTAINER_LANGS.flatMap((l) => l.exts.map((e) => [e, l]));
const FAMILY_OF = new Map(
    [
        ["typescript", "tsx"],
        ["java", "kotlin", "scala", "clojure"],
        ["c", "cpp", "objc", "cuda"],
        ["lua", "luau"],
        ["ocaml", "ocaml_interface"],
    ].flatMap((g) => g.map((l) => [l, g[0]])),
);

const depthEntryFor = (path) => {
    const p = path.toLowerCase();
    return DEPTH_EXTENSIONS.find((e) => p.endsWith(e.ext));
};
export const depthExtensions = () => DEPTH_EXTENSIONS.map((e) => e.ext);
export const languageOf = (path) => depthEntryFor(path)?.grammar ?? null;
export const genericLangOf = (path) => {
    const l = path.toLowerCase();
    return GENERIC_EXTS_SORTED.find(([e]) => l.endsWith(e))?.[1] ?? null;
};
export const genericExtensions = () => GENERIC_LANGS.flatMap((l) => l.exts);
export const containerLangOf = (path) => {
    const l = path.toLowerCase();
    return CONTAINER_EXTS.find(([e]) => l.endsWith(e))?.[1] ?? null;
};
export const containerExtensions = () => CONTAINER_LANGS.flatMap((l) => l.exts);

export function languageLabelOf(path) {
    const label = depthEntryFor(path)?.label ?? containerLangOf(path)?.name;
    if (label != null) return label;
    const gen = genericLangOf(path)?.name;
    return gen === "ocaml_interface" ? "ocaml" : (gen ?? null);
}

function familyOf(path) {
    const lang = languageOf(path) ?? (containerLangOf(path) && "typescript") ?? genericLangOf(path)?.name ?? null;
    return lang ? (FAMILY_OF.get(lang) ?? lang) : null;
}

export function reachable(file, candidatePath) {
    const from = familyOf(file);
    if (from === null) return true;
    const to = familyOf(candidatePath);
    return to === null || from === to;
}
