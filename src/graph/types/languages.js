/** The languages whose types and uses `collect.js` reads, by the name that `../languages.js` gives them. */
import { c } from "./c.js";
import { cpp } from "./cpp.js";
import { csharp } from "./csharp.js";
import { elixir } from "./elixir.js";
import { go } from "./go.js";
import { java } from "./java.js";
import { kotlin } from "./kotlin.js";
import { luau } from "./luau.js";
import { php } from "./php.js";
import { python } from "./python.js";
import { r } from "./r.js";
import { ruby } from "./ruby.js";
import { rust } from "./rust.js";
import { swift } from "./swift.js";
import { typescript } from "./typescript.js";

export const TYPE_LANGUAGES = {
    c,
    cpp,
    c_sharp: csharp,
    elixir,
    go,
    java,
    kotlin,
    luau,
    php,
    python,
    r,
    ruby,
    rust,
    swift,
    typescript,
    tsx: typescript,
    javascript: typescript,
    cuda: cpp,
};
