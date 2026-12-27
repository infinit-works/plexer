import { attachOwners } from "../../src/blast/owners.js";

/** The owners that a report names for these files. */
export function ownersOf(root, files, opts) {
    const report = { areas: [{ label: "area", files }], modules: [] };
    attachOwners(root, report, opts);
    return report.areas[0].owners;
}
