import { warmGrammars } from "../../src/graph/grammars.js";
import { containerExtensions, depthExtensions, genericExtensions } from "../../src/graph/languages.js";

export const warmAllGrammars = () => warmGrammars([...depthExtensions(), ...genericExtensions(), ...containerExtensions()].map((ext) => `x${ext}`));
