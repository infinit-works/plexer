import { createHash } from "node:crypto";
import { spanRange } from "./spans.js";

export const contentHash = (input) => createHash("sha256").update(input).digest("hex");
export const stripOrdinals = (idTail) => idTail.replace(/~\d+(?=\.|$)/g, "");

export function mintId(base, minted) {
    let id = base, k = 2;
    while (minted.has(id)) id = `${base}~${k++}`;
    minted.add(id);
    return id;
}

export function stripNodeOrdinals(n) {
    if (n._strippedId !== undefined) return n._strippedId;
    const lowerId = n.id.toLowerCase();
    const hashIdx = lowerId.indexOf("#");
    const stripped = hashIdx === -1 ? lowerId : lowerId.slice(0, hashIdx + 1) + stripOrdinals(lowerId.slice(hashIdx + 1));
    Object.defineProperty(n, "_strippedId", { value: stripped, enumerable: false, configurable: true, writable: true });
    return stripped;
}

export function searchBody(text, max = 5000) {
    const norm = text.replace(/\s+/g, " ").trim();
    return norm.length > max ? norm.slice(0, max) : norm;
}

export function fileResidual(source, symbols) {
    const lines = source.split("\n");
    const covered = new Uint8Array(lines.length + 2);
    for (const s of symbols) {
        const r = spanRange(s.span);
        if (r) for (let i = r.start; i <= r.end && i < covered.length; i++) covered[i] = 1;
    }
    return searchBody(lines.filter((_, i) => !covered[i + 1]).join(" "), 16000);
}

export const GENERIC_MEMBER_NAMES = new Set([
    "get", "set", "has", "add", "delete", "clear", "run", "start", "stop", "open", "close",
    "read", "write", "send", "emit", "on", "off", "once", "map", "filter", "reduce", "find",
    "some", "every", "includes", "indexof", "push", "pop", "shift", "unshift", "slice", "splice",
    "concat", "join", "split", "trim", "replace", "match", "exec", "test", "tostring", "valueof",
    "clone", "copy", "equals", "hash", "init", "new", "load", "save", "update", "create", "remove",
    "parse", "format", "render", "build", "call", "apply", "bind", "then", "catch", "finally",
    "next", "done", "error", "warn", "info", "debug", "trace", "log", "check", "reset", "flush",
    "dispose", "destroy", "disconnect", "connect", "wait", "cancel", "abort", "keys", "values",
    "entries", "size", "length", "count", "sort", "reverse", "peek", "poll", "put", "patch",
    "post", "head", "options", "fetch", "query", "execute", "commit", "rollback", "lock", "unlock",
    "acquire", "release", "subscribe", "unsubscribe", "notify", "handle", "process", "visit",
    "accept", "encode", "decode", "serialize", "deserialize", "tojson", "fromjson", "validate",
    "verify", "resolve", "reject", "waitforchild", "findfirstchild", "findfirstchildofclass",
    "findfirstchildwhichisa", "findfirstancestor", "getchildren", "getdescendants", "getattribute",
    "setattribute", "getpropertychangedsignal", "isa", "isdescendantof", "fireserver", "fireclient",
    "fireallclients", "invokeserver", "invokeclient",
]);

export const isCompoundIdentifierName = (name) =>
    typeof name === "string" && name.length >= 6 && (/[a-z0-9][A-Z]/.test(name) || /[A-Z]{2,}[a-z]/.test(name) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(name));

export function ensureMapSet(map, key) {
    let set = map.get(key);
    if (!set) { set = new Set(); map.set(key, set); }
    return set;
}
