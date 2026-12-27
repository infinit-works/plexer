/** Kinds of nodes and links that several parts need to tell apart. */
import { NON_CODE_FILE_NODE_KINDS } from "./fs.js";

export const WALK_RELATIONS = new Set([
    "calls",
    "references",
    "imports",
    "dynamic_load",
    "implements",
    "extends",
    "reexports",
    "interface_dispatch",
    "schema_link",
]);
export const ARTIFACT_LINK_RELATIONS = new Set([
    "doc_link",
    "manifest_link",
    "workflow_link",
    "asset_link",
    "mount_link",
    "schema_link",
]);
export const NON_SCHEMA_ARTIFACT_LINK_RELATIONS = new Set([
    "doc_link",
    "manifest_link",
    "workflow_link",
    "asset_link",
    "mount_link",
]);

/** A file that is not source code, such as a document or a setting. */
export const isArtifactNode = (node) =>
    Boolean(node && (node.artifact === true || NON_CODE_FILE_NODE_KINDS.has(node.kind)));
export const isInterfaceDispatchEdge = (edge) =>
    Boolean(edge && (edge.relation === "interface_dispatch" || edge.confidence === "interface_dispatch"));
/** A test loads, mounts and configures files all the time, so such a link from an edited test is not worth a note. */
export const isIgnoredTestLink = (isTestEdited, relation, refKind) =>
    isTestEdited &&
    (["dynamic_load", "mount_link", "manifest_link"].includes(relation) ||
        String(refKind ?? "").startsWith("dynamic_import"));

/** `Owner.name`, or just the name. */
export function qualifiedName(node) {
    if (!node) return "";
    if (typeof node.qualified === "string" && node.qualified) return node.qualified;
    const name = typeof node.name === "string" ? node.name : "";
    const owner = typeof node.owner === "string" ? node.owner : "";
    if (owner && name && !name.startsWith(`${owner}.`)) return `${owner}.${name}`;
    return name || owner;
}
