#!/usr/bin/env node
/**
 * Hard 116-Query De-Leaked Retrieval & Adversarial Negative-Control Suite (`bench/hard-retrieval.js`).
 *
 * Tests 5 adversarial retrieval buckets on a self-contained deterministic polyglot corpus:
 *   1. Ambiguous symbol disambiguation (24 symptom/synonym paraphrased queries across 8 domains)
 *   2. Python class signals/attributes & cross-file .connect() callers (20 paraphrased queries)
 *   3. CommonJS dotted namespaces & multi-hop ESM barrel re-exports (20 paraphrased queries)
 *   4. Cross-language multi-hop callers & modern languages/templates (32 paraphrased queries)
 *   5. Adversarial near-miss negative queries sharing repo vocabulary (20 queries)
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ask, buildGraph } from "../src/index.js";
import { relevantRetrieval } from "../src/claude/format.js";
import { queryPromptContext } from "../src/claude/hooks.js";

function buildHardCorpus(dir) {
    const write = (rel, content) => {
        const p = join(dir, rel);
        mkdirSync(join(p, ".."), { recursive: true });
        writeFileSync(p, content, "utf8");
    };

    const queries = [];

    // 1. Ambiguous symbol disambiguation: 8 domains × 3 methods (validate, dispatch, connect) = 24 queries
    // Queries use symptom/synonym phrasing rather than verbatim docstrings.
    const domains = [
        {
            slug: "invoice_tax",
            ext: "ts",
            topic: "invoice GST VAT tax ledger rounding reconciliation",
            qValidate: "why are VAT invoice rounding checks rejecting sub-cent tax totals",
            qDispatch: "which invoice tax module enqueues reconciliation batches",
            qConnect: "how does the GST tax ledger open its remote settlement channel",
        },
        {
            slug: "tls_cert",
            ext: "ts",
            topic: "TLS certificate chain pinning SPKI fingerprint expiry",
            qValidate: "where do expired pinned TLS SPKI fingerprints get rejected",
            qDispatch: "which certificate pinning routine dispatches chain renewal checks",
            qConnect: "where does pinned TLS certificate transport dial an upstream host",
        },
        {
            slug: "ws_frame",
            ext: "js",
            topic: "websocket opcode frame masking payload continuation",
            qValidate: "which websocket frame parser verifies masked continuation opcodes",
            qDispatch: "how are decoded websocket payload frames forwarded downstream",
            qConnect: "where does the websocket framing layer open a peer socket",
        },
        {
            slug: "k8s_affinity",
            ext: "go",
            topic: "kubernetes pod topology affinity taint scheduler",
            qValidate: "which Go scheduler checks kubernetes pod taints and topology constraints",
            qDispatch: "where are kubernetes pod placement jobs dispatched across nodes",
            qConnect: "how does the kubernetes affinity scheduler establish its control plane link",
        },
        {
            slug: "oauth_pkce",
            ext: "ts",
            topic: "OAuth PKCE code verifier SHA256 challenge nonce",
            qValidate: "where does OAuth PKCE check SHA256 code challenge mismatches",
            qDispatch: "which PKCE auth handler dispatches nonce verification steps",
            qConnect: "how does the OAuth PKCE client bind to an authorization endpoint",
        },
        {
            slug: "graphql_depth",
            ext: "js",
            topic: "GraphQL AST selection query depth complexity limiter",
            qValidate: "which GraphQL query guard rejects overly deep AST selection trees",
            qDispatch: "where are GraphQL complexity checks dispatched before execution",
            qConnect: "how does the GraphQL depth limiter attach to an endpoint",
        },
        {
            slug: "cron_jitter",
            ext: "py",
            topic: "cron expression deterministic backoff jitter window",
            qValidate: "which Python cron scheduler checks backoff jitter windows for syntax errors",
            qDispatch: "where does the jittered cron runner fire scheduled retries",
            qConnect: "how does the Python cron backoff module connect to its queue broker",
        },
        {
            slug: "stripe_idem",
            ext: "ts",
            topic: "payment idempotency ledger dedupe lock key",
            qValidate: "which payment dedupe guard checks idempotency lock keys for duplicates",
            qDispatch: "where are deduplicated payment idempotency requests routed",
            qConnect: "how does the payment idempotency lock store connect to its backing store",
        },
    ];
    for (const d of domains) {
        const file = `src/ambig/${d.slug}.${d.ext}`;
        if (d.ext === "go") {
            write(
                file,
                `package ${d.slug}\n` +
                    `type Engine struct{}\n` +
                    `// Checks ${d.topic}.\nfunc (e *Engine) Validate(input string) bool { return len(input) > 0 }\n` +
                    `// Dispatches ${d.topic} tasks.\nfunc (e *Engine) Dispatch(job string) bool { return e.Validate(job) }\n` +
                    `// Opens ${d.topic} transport.\nfunc (e *Engine) Connect(addr string) bool { return addr != "" }\n`
            );
        } else if (d.ext === "py") {
            write(
                file,
                `class Engine:\n` +
                    `    def validate(self, item):\n        """Validate ${d.topic}."""\n        return bool(item)\n` +
                    `    def dispatch(self, item):\n        """Dispatch ${d.topic}."""\n        return self.validate(item)\n` +
                    `    def connect(self, endpoint):\n        """Connect ${d.topic}."""\n        return bool(endpoint)\n`
            );
        } else {
            write(
                file,
                `/** Handles ${d.topic}. */\n` +
                    `export function validate(v) { return Boolean(v); }\n` +
                    `/** Dispatches ${d.topic}. */\n` +
                    `export function dispatch(x) { return validate(x); }\n` +
                    `/** Connects ${d.topic}. */\n` +
                    `export function connect(u) { return String(u); }\n`
            );
        }
        queries.push({ cat: "ambiguous", query: d.qValidate, goldPath: file });
        queries.push({ cat: "ambiguous", query: d.qDispatch, goldPath: file });
        queries.push({ cat: "ambiguous", query: d.qConnect, goldPath: file });
    }

    // 2. Python signals & cross-file .connect() callers: 10 signal defs + 10 consumers = 20 queries
    const pySpecs = [
        [
            "download_queue",
            "bandwidth telemetry transfer stalled",
            "bytes_stalled",
            "which Python emitter defines the stalled download bandwidth signal",
            "which controller listener reacts when download transfers stall",
        ],
        [
            "tab_renderer",
            "chromium GPU process crash recovery",
            "gpu_crashed",
            "where is the chromium GPU process crash signal emitted",
            "which tab renderer subscriber handles GPU process crash callbacks",
        ],
        [
            "cookie_jar",
            "third party storage partition eviction",
            "cookies_evicted",
            "where is the cookie partition eviction signal declared",
            "which listener controller binds callbacks for evicted cookies",
        ],
        [
            "key_router",
            "chord sequence shortcut timeout reset",
            "chord_timed_out",
            "which Python emitter fires shortcut chord timeout events",
            "which key router handler subscribes to expired chord timeouts",
        ],
        [
            "spell_dict",
            "hunspell language dictionary reload",
            "dict_reloaded",
            "where is the hunspell dictionary reload signal defined",
            "which spellcheck listener hooks into reloaded dictionary notifications",
        ],
        [
            "history_wal",
            "sqlite WAL vacuum checkpoint trigger",
            "wal_checkpoint",
            "which emitter triggers sqlite WAL checkpoint notifications",
            "which history listener registers a handler for WAL checkpoints",
        ],
        [
            "proxy_pac",
            "PAC proxy autodetect resolver failure",
            "pac_failed",
            "where does the PAC autodetect resolver emit failure signals",
            "which proxy controller listens for PAC resolution failures",
        ],
        [
            "media_drm",
            "widevine CDM session license error",
            "cdm_errored",
            "where is the widevine CDM license failure signal declared",
            "which media DRM controller subscribes to CDM error callbacks",
        ],
        [
            "pdf_spool",
            "print spooler rasterizer page overflow",
            "spool_overflow",
            "which PDF spooler emitter defines the page overflow signal",
            "which print listener subscribes when the rasterizer spool overflows",
        ],
        [
            "ipc_socket",
            "local domain socket peer hangup event",
            "peer_hangup",
            "where is the unix domain socket hangup signal declared",
            "which IPC listener binds callbacks for remote peer hangups",
        ],
    ];
    for (const [slug, desc, sigName, qDef, qUse] of pySpecs) {
        const defFile = `py_signals/${slug}_emitter.py`;
        const useFile = `py_signals/${slug}_listener.py`;
        const cls = slug.replace(/(?:^|_)([a-z])/g, (_, c) => c.toUpperCase()) + "Process";
        write(
            defFile,
            `class Signal:\n    def connect(self, cb): pass\n` +
                `class ${cls}:\n` +
                `    """Handles ${desc}."""\n` +
                `    ${sigName} = Signal()\n` +
                `    def emit_event(self, payload):\n        self.${sigName}.connect(payload)\n`
        );
        write(
            useFile,
            `from .${slug}_emitter import ${cls}\n` +
                `class Controller_${slug}:\n` +
                `    def __init__(self):\n` +
                `        self._proc = ${cls}()\n` +
                `    def bind_${slug}_handlers(self):\n` +
                `        """Consumer subscribing to ${desc} events."""\n` +
                `        self._proc.${sigName}.connect(self._on_${sigName})\n` +
                `    def _on_${sigName}(self, detail):\n` +
                `        return detail\n`
        );
        queries.push({ cat: "python_signals", query: qDef, goldPath: defFile });
        queries.push({ cat: "python_signals", query: qUse, goldPath: useFile });
    }

    // 3. ESM barrels & CommonJS dotted namespaces: 10 ESM barrels + 10 CommonJS dotted = 20 queries
    const barrelSpecs = [
        ["ledger_export", "double entry accrual ledger CSV export", "where does accrual CSV export format double entry ledger rows"],
        ["cache_warmup", "cold tier cache hydration prefetch batch", "which core module prefetches cold tier cache batches on startup"],
        ["schema_migrate", "idempotent postgres advisory lock migration", "where are postgres advisory locks acquired for schema migrations"],
        ["audit_digest", "tamper evident SHA512 merkle audit chain", "which module builds the SHA512 merkle chain for audit digests"],
        ["rate_shield", "distributed token bucket burst quota shield", "where is burst token bucket rate limiting enforced"],
        ["tenant_shard", "consistent hash ring shard rebalance plan", "which function computes consistent hash ring shard rebalancing"],
        ["secret_rotate", "envelope KMS key rotation version bump", "where does KMS envelope secret rotation bump key versions"],
        ["webhook_hmac", "replay resistant webhook HMAC timestamp guard", "which verifier checks webhook HMAC timestamps against replays"],
        ["search_stem", "porter stemmer inverted bitmap posting merge", "where does the porter stemmer merge inverted posting bitmaps"],
        ["flag_rollout", "deterministic murmur percentage flag rollout", "which helper evaluates murmur percentage feature flag rollouts"],
    ];
    for (const [slug, desc, q] of barrelSpecs) {
        const impl = `barrels/${slug}/core.ts`;
        const idx = `barrels/${slug}/index.ts`;
        write(impl, `/** Implements ${desc}. */\nexport function execute_${slug}(input: string) { return input.trim(); }\n`);
        write(idx, `export { execute_${slug} } from "./core";\n`);
        queries.push({ cat: "barrels_cjs", query: q, goldPath: impl });
    }

    const cjsSpecs = [
        ["BillingCycle", "billing cycle prorated invoice settlement", "which CJS namespace handles prorated billing cycle settlements"],
        ["SessionVault", "encrypted session vault sliding renewal", "where are encrypted sessions renewed on a sliding window"],
        ["MailRelay", "SMTP bounce retry queue circuit trip", "which mail relay module handles SMTP bounce retries"],
        ["SearchIndexer", "incremental document vector shard flush", "where does the search indexer flush incremental vector shards"],
        ["AssetBundler", "content addressed static bundle manifest", "which bundler emits content addressed static asset manifests"],
        ["QuotaMeter", "tenant metering rollup counter commit", "where are tenant quota metering rollup counters committed"],
        ["WebhookSink", "outbound webhook circuit breaker trip", "which outbound webhook sink trips its circuit breaker on errors"],
        ["ConfigStore", "hot reload configuration schema snapshot", "where does the config store snapshot schemas during hot reload"],
        ["AuditTrail", "immutable compliance event ring buffer", "which audit trail namespace writes to the compliance ring buffer"],
        ["TokenIssuer", "short lived asymmetric bearer token mint", "where are short lived asymmetric bearer tokens minted"],
    ];
    for (const [ns, desc, q] of cjsSpecs) {
        const file = `cjs/${ns}.js`;
        write(
            file,
            `const ${ns} = module.exports;\n` +
                `${ns}.channel = {};\n` +
                `/** Handles ${desc}. */\n` +
                `${ns}.channel.send = async function (payload) { return payload; };\n`
        );
        queries.push({ cat: "barrels_cjs", query: q, goldPath: file });
    }

    // 4. Multi-hop & polyglot (TS, JS, Python, Go, Rust, Luau): 20 paraphrased queries
    const polySpecs = [
        ["poly/ts/auth_flow.ts", "export function verifySessionJwt(t: string) { return t.length > 0; } // JWT refresh rotation"],
        ["poly/ts/session_repo.ts", 'import { verifySessionJwt } from "./auth_flow";\nexport function attachAuth(t: string) { return verifySessionJwt(t); } // middleware guard'],
        ["poly/go/wal_writer.go", "package wal\n// AppendFrame encodes CRC32 write ahead log frame headers.\nfunc AppendFrame(b []byte) int { return len(b) }\n"],
        ["poly/go/compactor.go", "package wal\n// ReclaimTombstones compacts stale LSM SSTable delete markers.\nfunc ReclaimTombstones() int { return 0 }\n"],
        ["poly/rust/varint.rs", "/// Encodes unsigned LEB128 variable length integer into wire buffer.\npub fn encode_varint(n: u64) -> u8 { (n & 0x7f) as u8 }\n"],
        ["poly/rust/typecheck.rs", "/// Detects cyclic struct type references during schema resolution.\npub fn check_type_cycle(id: usize) -> bool { id > 0 }\n"],
        ["poly/luau/graph.luau", "-- Flush reactive signal graph and prune runaway ping pong effect loops.\nlocal function flushEffects() return true end\nreturn { flushEffects = flushEffects }\n"],
        ["poly/luau/history.luau", "-- Record undo and redo canvas snapshot transactions with pointer lock.\nlocal function pushUndoSnapshot() return true end\nreturn { pushUndoSnapshot = pushUndoSnapshot }\n"],
        ["poly/py/heap_sched.py", "def schedule_cron_heap(jobs):\n    \"\"\"Orders delayed cron tasks in a binary min heap by next run timestamp.\"\"\"\n    return sorted(jobs)\n"],
        ["poly/py/atomic_ckpt.py", "def write_checkpoint_atomic(path):\n    \"\"\"Flushes crash recovery state via tempfile fsync and atomic rename.\"\"\"\n    return path\n"],
        ["poly/ts/chunk_sync.ts", "export function replicatePartDeltas(p: number[]) { return p.length; } // incremental chunk replication"],
        ["poly/go/raft_vote.go", "package raft\n// RequestVote runs randomized election timer quorum ballots.\nfunc RequestVote(term int) bool { return term > 0 }\n"],
        ["poly/rust/emit_luau.rs", "/// Generates zero allocation Luau buffer pack serializer instructions.\npub fn emit_serializer() -> usize { 1 }\n"],
        ["poly/js/pool_retry.js", "// Persistent IPC pipe connection pool with exponential backoff jitter.\nexport function acquirePooledPipe() { return 1; }\n"],
        ["poly/py/latency_p99.py", "def compute_p99_bucket(samples):\n    \"\"\"Computes sliding histogram percentile latency p99 bucket counts.\"\"\"\n    return len(samples)\n"],
        ["poly/ts/bloom_probe.ts", "export function mayContainKey(h: number) { return (h & 7) === 0; } // probabilistic bloom filter lookup"],
        ["poly/go/tls_dial.go", "package netx\n// DialMutualTls enforces client X509 mutual authentication certificates.\nfunc DialMutualTls() bool { return true }\n"],
        ["poly/rust/lexer_span.rs", "/// Scans UTF8 source characters into lexical tokens and column byte spans.\npub fn scan_tokens(s: &str) -> usize { s.len() }\n"],
        ["poly/luau/spring.luau", "-- Computes critically damped spring harmonic velocity interpolation.\nlocal function stepSpringVelocity(v) return v end\nreturn { stepSpringVelocity = stepSpringVelocity }\n"],
        ["poly/js/csrf_double.js", "// Verifies stateless double submit CSRF cookie header signature mismatch.\nexport function verifyCsrfToken(a, b) { return a === b; }\n"],
    ];
    const polyQueries = [
        "where are rotated JWT refresh tokens verified for active sessions",
        "which auth middleware attaches session verification via verifySessionJwt",
        "where does the Go WAL writer encode CRC32 frame headers",
        "which LSM compactor purges obsolete SSTable deletion tombstones",
        "where does Rust pack unsigned LEB128 varints onto the wire",
        "which Rust schema pass catches recursive struct cycles",
        "where does Luau drain reactive effects and stop runaway signal loops",
        "which Luau history helper pushes undo redo canvas snapshots",
        "where does Python prioritize delayed cron jobs with a min heap",
        "which Python recovery helper persists checkpoints via fsync and atomic rename",
        "where are incremental part chunk deltas replicated in TypeScript",
        "which Go Raft routine collects randomized quorum election ballots",
        "where does Rust emit zero-alloc Luau buffer packing bytecode",
        "which JS module pools persistent IPC pipes with backoff retries",
        "where are p99 sliding latency histogram buckets tallied in Python",
        "which TypeScript helper probes keys against a probabilistic bloom filter",
        "where does Go enforce X509 client certificates during mutual TLS dials",
        "which Rust lexer scans UTF8 input into token column spans",
        "where does Luau step critically damped spring velocities",
        "which JS guard rejects mismatched double-submit CSRF cookies",
    ];
    for (let i = 0; i < polySpecs.length; i++) {
        write(polySpecs[i][0], polySpecs[i][1]);
        queries.push({ cat: "polyglot_multihop", query: polyQueries[i], goldPath: polySpecs[i][0] });
    }

    // 4b. Modern languages, JSX, SFC templates, C++ out-of-line & Rust pub-use (12 queries)
    const extSpecs = [
        ["ext/ui/BillingCard.tsx", "export function InvoiceBadge({ total }: { total: number }) { return <span>{total}</span>; }\nexport function BillingCard({ total }: { total: number }) { return <InvoiceBadge total={total} />; }\n", "which TSX card component displays an InvoiceBadge total", "ext/ui/BillingCard.tsx"],
        ["ext/vue/QuotaBanner.vue", "<template><QuotaMeter :limit=\"maxQuota\" /></template>\n<script setup lang=\"ts\">\nconst maxQuota = 500;\n</script>\n", "which Vue banner template binds maxQuota to QuotaMeter", "ext/vue/QuotaBanner.vue"],
        ["ext/svelte/TokenInput.svelte", "<script lang=\"ts\">\nexport function submitApiToken(tok: string) { return tok.trim(); }\n</script>\n<form on:submit|preventDefault={() => submitApiToken('x')}></form>\n", "where does the Svelte form invoke submitApiToken on submission", "ext/svelte/TokenInput.svelte"],
        ["ext/cpp/ring_buffer.cpp", "class RingBuffer { public: int pushFrame(int v); };\nint RingBuffer::pushFrame(int v) { return v + 1; }\n", "where is C++ RingBuffer::pushFrame implemented out of line", "ext/cpp/ring_buffer.cpp"],
        ["ext/kotlin/LedgerClient.kt", "interface LedgerTransport { fun sendBatch(n: Int): Int }\nclass HttpLedgerClient : LedgerTransport { override fun sendBatch(n: Int): Int = n }\n", "which Kotlin transport class overrides sendBatch for LedgerTransport", "ext/kotlin/LedgerClient.kt"],
        ["ext/rust/reexport_bus.rs", "pub mod inner { pub fn publish_metric(name: &str) -> usize { name.len() } }\npub use inner::publish_metric;\n", "which Rust module re-exports publish_metric from its inner submodule", "ext/rust/reexport_bus.rs"],
        ["ext/bash/deploy_canary.sh", "#!/usr/bin/env bash\nrollout_canary_Traffic() {\n  echo \"$1\"\n}\n", "which shell script defines rollout_canary_Traffic", "ext/bash/deploy_canary.sh"],
        ["ext/sql/ledger_views.sql", "CREATE TABLE invoice_entries (id BIGINT PRIMARY KEY, cents BIGINT NOT NULL);\nCREATE VIEW daily_invoice_totals AS SELECT id, cents FROM invoice_entries;\n", "where is the SQL view daily_invoice_totals defined over invoice_entries", "ext/sql/ledger_views.sql"],
        ["ext/hcl/eks_cluster.tf", "resource \"aws_eks_cluster\" \"primary_control_plane\" {\n  name = \"prod-control-plane\"\n}\n", "which Terraform file provisions primary_control_plane on EKS", "ext/hcl/eks_cluster.tf"],
        ["ext/proto/settlement.proto", "syntax = \"proto3\";\nmessage SettlementEnvelope { string ledger_id = 1; }\nservice SettlementService { rpc Commit(SettlementEnvelope) returns (SettlementEnvelope); }\n", "where is the protobuf Commit RPC defined on SettlementService", "ext/proto/settlement.proto"],
        ["ext/gql/billing_schema.graphql", "type InvoiceSummary { id: ID! totalCents: Int! }\ntype Query { invoiceSummary(id: ID!): InvoiceSummary }\n", "where is the GraphQL invoiceSummary query field declared", "ext/gql/billing_schema.graphql"],
        ["ext/astro/PricingHero.astro", "---\nimport PlanCard from './PlanCard.astro';\n---\n<PlanCard tier=\"enterprise\" />\n", "which Astro hero page mounts the enterprise PlanCard", "ext/astro/PricingHero.astro"],
    ];
    for (const [file, code, q, gold] of extSpecs) {
        write(file, code);
        queries.push({ cat: "modern_langs_templates", query: q, goldPath: gold });
    }

    // 5. Adversarial near-miss negative queries (20 queries):
    // Repo-phrased questions that deliberately share everyday repo vocabulary (invoice, TLS, OAuth,
    // GraphQL, webhook, cache, cron, cookie, SQLite, Raft, CSRF, Terraform, billing, Kubernetes, etc.)
    // while asking about non-existent features/integrations — must NOT trigger high-confidence injection.
    const adversarialNegatives = [
        "where does the PDF invoice renderer attach SendGrid email footers",
        "which Istio Envoy sidecar filter terminates mutual TLS ingress",
        "where are Apollo Federation subgraph Redis subscriptions configured",
        "which systemd unit file schedules weekly Postgres vacuum timers",
        "where does Stripe Radar evaluate chargeback fraud velocity scores",
        "which QUIC HTTP/3 congestion controller handles packet pacing",
        "where does the GDPR cookie consent banner persist user opt-in preferences",
        "which Postgres FTS5 trigram migration indexes full-text search vectors",
        "where does Paxos multi-decree proposer persist ballot sequence numbers",
        "which Datadog PagerDuty webhook posts SLO error budget burn alerts",
        "where does Terraform S3 backend acquire DynamoDB state locks",
        "which gRPC REST transcoding gateway maps JSON query parameters",
        "where does SAML 2.0 XML assertion signature validation run for enterprise SSO",
        "which Docker multi-stage build cache mounts GitHub Actions layer blobs",
        "where does Prometheus scrape OpenTelemetry histogram exemplar labels",
        "which HSM PKCS#11 driver signs hardware root attestation keys",
        "where are CloudEvents Kafka consumer group offsets committed",
        "which Redis PubSub adapter fans out WebSocket presence heartbeats",
        "where does Sentry sourcemap uploader resolve minified stack traces",
        "which Kubernetes HorizontalPodAutoscaler scales custom metric replicas",
    ];
    for (const q of adversarialNegatives) {
        queries.push({ cat: "negative_oob", query: q, goldPath: null });
    }

    return queries;
}

/**
 * Execute the de-leaked 116-query hard retrieval benchmark in an isolated temporary corpus.
 */
export async function runHardRetrievalSuite({ gate = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-hard-retrieval-"));
    try {
        const queries = buildHardCorpus(dir);
        await buildGraph(dir, { force: true, graphOnly: true });

        const positive = queries.filter((q) => q.cat !== "negative_oob");
        const negative = queries.filter((q) => q.cat === "negative_oob");
        const byCat = {};
        let hits1 = 0;
        let hits3 = 0;
        let rrSum = 0;
        const misses = [];

        for (const q of positive) {
            byCat[q.cat] = byCat[q.cat] || { total: 0, hits1: 0, hits3: 0, rrSum: 0 };
            byCat[q.cat].total += 1;
            const res = ask(dir, q.query, { limit: 5 });
            let rank = 0;
            for (let i = 0; i < (res.hits || []).length; i++) {
                const ptr = String(res.hits[i].pointer || "").toLowerCase();
                if (ptr.includes(q.goldPath.toLowerCase())) {
                    rank = i + 1;
                    break;
                }
            }
            if (rank === 1) {
                hits1 += 1;
                byCat[q.cat].hits1 += 1;
            } else {
                misses.push({ cat: q.cat, query: q.query, goldPath: q.goldPath, rank, top: res.hits?.[0]?.pointer || "none" });
            }
            if (rank > 0 && rank <= 3) {
                hits3 += 1;
                byCat[q.cat].hits3 += 1;
            }
            if (rank > 0) {
                rrSum += 1 / rank;
                byCat[q.cat].rrSum += 1 / rank;
            }
        }

        let negFalsePositives = 0;
        const negFpDetails = [];
        for (const nq of negative) {
            const ctxC = queryPromptContext(dir, nq.query, { geminiProfile: false });
            const rendC = ctxC ? relevantRetrieval(ctxC, {}, 4, { geminiProfile: false }) : null;
            const ctxG = queryPromptContext(dir, nq.query, { geminiProfile: true });
            const rendG = ctxG ? relevantRetrieval(ctxG, {}, 4, { geminiProfile: true }) : null;
            if (rendC || rendG) {
                negFalsePositives += 1;
                negFpDetails.push({ query: nq.query, claude: Boolean(rendC), gemini: Boolean(rendG) });
            }
        }

        const totalPos = positive.length;
        const recallAt1 = +(hits1 / totalPos).toFixed(3);
        const recallAt3 = +(hits3 / totalPos).toFixed(3);
        const mrr = +(rrSum / totalPos).toFixed(3);
        const negFalsePositiveRate = +(negFalsePositives / negative.length).toFixed(3);

        const categories = {};
        for (const [k, v] of Object.entries(byCat)) {
            categories[k] = {
                total: v.total,
                recallAt1: +(v.hits1 / v.total).toFixed(3),
                recallAt3: +(v.hits3 / v.total).toFixed(3),
                mrr: +(v.rrSum / v.total).toFixed(3),
            };
        }

        const passed = recallAt1 >= 0.90 && recallAt3 >= 0.97 && mrr >= 0.93 && negFalsePositiveRate <= 0.05;
        return {
            totalQueries: queries.length,
            positiveQueries: totalPos,
            negativeQueries: negative.length,
            recallAt1,
            recallAt3,
            mrr,
            negFalsePositives,
            negFalsePositiveRate,
            negFpDetails: negFpDetails.slice(0, 10),
            categories,
            misses: misses.slice(0, 12),
            gate: { enforced: gate, passed },
        };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const gate = process.argv.includes("--gate");
    const json = process.argv.includes("--json");
    const res = await runHardRetrievalSuite({ gate });
    if (json) {
        console.log(JSON.stringify(res, null, 2));
    } else {
        console.log(
            `Hard Retrieval (${res.totalQueries} queries: ${res.positiveQueries} pos, ${res.negativeQueries} neg): ` +
                `Recall@1=${(res.recallAt1 * 100).toFixed(1)}% Recall@3=${(res.recallAt3 * 100).toFixed(1)}% MRR=${res.mrr.toFixed(3)} NegFP=${(res.negFalsePositiveRate * 100).toFixed(1)}% (${res.gate.passed ? "PASS" : "FAIL"})`
        );
    }
    if (gate && !res.gate.passed) process.exit(1);
}
