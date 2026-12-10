/**
 * Repository walk-config derivation merging persisted `config.json` with manifest mounts.
 */
import { resolve } from "node:path";
import { normalizeWalkIncludes } from "../util/fs.js";
import { readBuildConfig, readFollowNestedRepos, readFollowSubmodules, readIncludeDirs } from "../util/state.js";
import { discoverManifestMounts } from "./manifest-mounts.js";

/** Read `plexer/.cache/config.json` once and derive all walk options (merged with manifest mounts) for `walkDir`. */
export function readWalkConfig(d, override) {
    const absRoot = resolve(d);
    const cfg = readBuildConfig(absRoot, override);
    const manualIncludes = readIncludeDirs(absRoot, cfg);
    const manifestMounts = discoverManifestMounts(absRoot);
    const mergedRaw = [
        ...(manualIncludes ? [...manualIncludes] : []),
        ...(manifestMounts.includePrefixes ?? []),
    ];
    const hasExact = (manifestMounts.exactFiles?.length ?? 0) > 0;
    const includeDirs = mergedRaw.length > 0 || hasExact
        ? normalizeWalkIncludes(mergedRaw, manifestMounts.exactFiles)
        : undefined;
    return {
        includeDirs,
        manualIncludeDirs: manualIncludes,
        manifestMounts,
        followSubmodules: readFollowSubmodules(absRoot, cfg, manifestMounts),
        followNestedRepos: readFollowNestedRepos(absRoot, cfg),
        includeFixtures: Boolean(cfg?.includeFixtures),
    };
}
