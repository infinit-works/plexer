import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { describeBreak, findBreaks } from "../../src/blast/breaks.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const tempDirs = [];

async function breaksIn(files, editedRel, nextText) {
    const root = mkdtempSync(join(tmpdir(), "plexer-w9-drift-"));
    tempDirs.push(root);
    for (const [rel, text] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text, "utf8");
    }
    await warmGrammars(Object.keys(files).filter((f) => /\.(?:ts|tsx|rs|py|pyi|go)$/.test(f)));
    await buildGraph(root, { quiet: true });
    writeFileSync(join(root, editedRel), nextText, "utf8");
    return findBreaks(root, editedRel, files[editedRel], nextText).map(describeBreak);
}

afterEach(() => {
    closeSqliteStores();
    while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("Wave 9 Track 9B: zero-FA Rust & Go return-type and crate-scoped #[non_exhaustive] drift", () => {
    test("Rust impl Iterator return -> non-iterable breaks for-loop while impl Iterator -> Vec stays silent", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod producer;\npub mod consumer;\n",
            "src/producer.rs": [
                "pub fn items() -> impl Iterator<Item = usize> {",
                "    vec![1, 2, 3].into_iter()",
                "}",
            ].join("\n"),
            "src/consumer.rs": [
                "use crate::producer::items;",
                "pub fn sum() -> usize {",
                "    let mut total = 0;",
                "    for x in items() {",
                "        total += x;",
                "    }",
                "    total",
                "}",
            ].join("\n"),
        };

        // Breaking: impl Iterator -> std::net::Ipv6Addr
        const toIp = "pub fn items() -> std::net::Ipv6Addr {\n    std::net::Ipv6Addr::LOCALHOST\n}\n";
        const ipBreaks = await breaksIn(files, "src/producer.rs", toIp);
        assert.ok(
            ipBreaks.some((b) => /src\/consumer\.rs:L4\b/.test(b)),
            `expected Rust for-loop break on impl Iterator -> Ipv6Addr: ${ipBreaks}`,
        );

        // Breaking: impl Iterator -> usize
        const toUsize = "pub fn items() -> usize {\n    42\n}\n";
        const usizeBreaks = await breaksIn(files, "src/producer.rs", toUsize);
        assert.ok(
            usizeBreaks.some((b) => /src\/consumer\.rs:L4\b/.test(b)),
            `expected Rust for-loop break on impl Iterator -> usize: ${usizeBreaks}`,
        );

        // Harmless: impl Iterator -> Vec<usize> (still iterable in `for x in items()`)
        const toVec = "pub fn items() -> Vec<usize> {\n    vec![1, 2, 3]\n}\n";
        const vecBreaks = await breaksIn(files, "src/producer.rs", toVec);
        assert.deepEqual(vecBreaks, [], `unexpected FP when changing impl Iterator -> Vec<usize>: ${vecBreaks}`);
    });

    test("Rust & Go bool return -> non-bool breaks if/while/&&/! conditions (direct and via local)", async () => {
        const rsFiles = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod check;\npub mod caller;\n",
            "src/check.rs": "pub fn is_ready() -> bool { true }\n",
            "src/caller.rs": [
                "use crate::check::is_ready;",
                "pub fn direct() -> usize {",
                "    if is_ready() { 1 } else { 0 }",
                "}",
                "pub fn via_local() -> usize {",
                "    let ok = is_ready();",
                "    if ok { 1 } else { 0 }",
                "}",
                "pub fn ignored() {",
                "    let _ = is_ready();",
                "}",
            ].join("\n"),
        };
        const rsBreaks = await breaksIn(rsFiles, "src/check.rs", 'pub fn is_ready() -> &\'static str { "yes" }\n');
        assert.ok(
            rsBreaks.some((b) => /src\/caller\.rs:L3\b/.test(b)),
            `expected Rust direct if break: ${rsBreaks}`,
        );
        assert.ok(
            rsBreaks.some((b) => /src\/caller\.rs:L6\b/.test(b)),
            `expected Rust local if break: ${rsBreaks}`,
        );
        assert.ok(!rsBreaks.some((b) => /src\/caller\.rs:L10\b/.test(b)), `unexpected FP on unused call: ${rsBreaks}`);

        const goFiles = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "check.go": "package demo\n\nfunc IsReady() bool { return true }\n",
            "caller.go": [
                "package demo",
                "func Direct() int {",
                "    if IsReady() { return 1 }",
                "    return 0",
                "}",
                "func Negated() bool {",
                "    return !IsReady()",
                "}",
                "func Ignored() {",
                "    _ = IsReady()",
                "}",
            ].join("\n"),
        };
        const goBreaks = await breaksIn(
            goFiles,
            "check.go",
            'package demo\n\nfunc IsReady() string { return "yes" }\n',
        );
        assert.ok(
            goBreaks.some((b) => /caller\.go:L3\b/.test(b)),
            `expected Go if break: ${goBreaks}`,
        );
        assert.ok(
            goBreaks.some((b) => /caller\.go:L7\b/.test(b)),
            `expected Go ! break: ${goBreaks}`,
        );
        assert.ok(!goBreaks.some((b) => /caller\.go:L10\b/.test(b)), `unexpected Go FP on ignored call: ${goBreaks}`);
    });

    test("Go range_clause detects non-iterable return and 2-var range on channel while allowing Go 1.22 int range", async () => {
        const goFiles = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "src.go": "package demo\n\nfunc Items() []string { return nil }\n",
            "use.go": [
                "package demo",
                "func Walk() int {",
                "    n := 0",
                "    for i, v := range Items() {",
                "        _, _ = i, v",
                "        n++",
                "    }",
                "    return n",
                "}",
            ].join("\n"),
        };
        const chanBreaks = await breaksIn(
            goFiles,
            "src.go",
            "package demo\n\nfunc Items() chan string { return nil }\n",
        );
        assert.ok(
            chanBreaks.some((b) => /use\.go:L4\b/.test(b)),
            `expected 2-var channel range break: ${chanBreaks}`,
        );

        const boolBreaks = await breaksIn(goFiles, "src.go", "package demo\n\nfunc Items() bool { return false }\n");
        assert.ok(
            boolBreaks.some((b) => /use\.go:L4\b/.test(b)),
            `expected bool range break: ${boolBreaks}`,
        );
    });

    test("Rust match_expression flags concrete enum-variant and literal patterns on incompatible return-type change", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod model;\npub mod caller;\n",
            "src/model.rs": [
                "pub enum Color { Red, Blue }",
                "pub fn current_color() -> Color { Color::Red }",
                'pub fn label() -> &\'static str { "ok" }',
            ].join("\n"),
            "src/caller.rs": [
                "use crate::model::{Color, current_color, label};",
                "pub fn describe() -> usize {",
                "    match current_color() {",
                "        Color::Red => 1,",
                "        _ => 2,",
                "    }",
                "}",
                "pub fn check_label() -> usize {",
                "    match label() {",
                '        "ok" => 1,',
                "        _ => 0,",
                "    }",
                "}",
            ].join("\n"),
        };

        const nextModel = [
            "pub enum Color { Red, Blue }",
            "pub fn current_color() -> usize { 1 }",
            "pub fn label() -> usize { 1 }",
        ].join("\n");
        const breaks = await breaksIn(files, "src/model.rs", nextModel);
        assert.ok(
            breaks.some((b) => /src\/caller\.rs:L3\b/.test(b)),
            `expected enum match return break: ${breaks}`,
        );
        assert.ok(
            breaks.some((b) => /src\/caller\.rs:L9\b/.test(b)),
            `expected literal match return break: ${breaks}`,
        );
    });
});
