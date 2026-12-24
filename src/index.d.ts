export type NodeKind =
    | "file"
    | "manifest"
    | "workflow"
    | "web"
    | "asset"
    | "config"
    | "other"
    | "function"
    | "method"
    | "class"
    | "interface"
    | "trait"
    | "impl"
    | "field"
    | "doc"
    | "type"
    | "enum"
    | "struct"
    | "constant"
    | "variable"
    | "property"
    | "module"
    | "macro";

export type EdgeRelation =
    | "calls"
    | "imports"
    | "implements"
    | "extends"
    | "references"
    | "contains"
    | "types"
    | "interface_dispatch"
    | "reexports"
    | "overrides"
    | "instantiates"
    | "decorates"
    | "doc_link"
    | "manifest_link"
    | "workflow_link"
    | "asset_link"
    | "schema_link"
    | "dynamic_load"
    | "mount_link";

export interface GraphNode {
    id: string;
    name: string;
    kind: NodeKind;
    path: string;
    span: string;
    owner?: string;
    qualified?: string;
    origin?: string;
    chars?: number;
    exported?: boolean;
    signature?: string | null;
    summary?: string | null;
    summary_state?: string;
    crux?: string | null;
    body_hash?: string;
    body_text?: string;
}

export interface GraphEdge {
    source: string;
    target: string;
    relation: EdgeRelation;
    confidence?: "extracted" | "inferred" | "interface_dispatch" | "ambiguous" | "exact" | "heuristic" | "low";
    line?: number;
    sites?: number[];
    typeOnly?: boolean;
    broken?: boolean;
    rawRef?: string;
    refKind?: string;
    source_path?: string;
    target_path?: string;
}

export interface GraphScope {
    prefix: string;
    label?: string;
    markers?: string[];
    nodes?: number;
}

export interface WiringGraph {
    meta: {
        version?: number;
        nodeCount?: number;
        edgeCount?: number;
        root?: string;
        languages: string[];
        config_hash?: string;
        scopes?: GraphScope[];
    };
    nodes: GraphNode[];
    edges: GraphEdge[];
    _byId?: Map<string, GraphNode>;
    _nodesByPath?: Map<string, GraphNode[]>;
    _inEdges?: Map<string, GraphEdge[]>;
    _outEdges?: Map<string, GraphEdge[]>;
}

export interface BuildProgressEvent {
    phase: string;
    index: number;
    total: number;
    file: string;
}

/** Options controlling how `buildGraph` discovers, parses, and persists a repository graph. */
export interface BuildGraphOptions {
    contextDir?: string;
    extensions?: string[];
    reuse?: boolean;
    onlyDirs?: string[];
    cards?: boolean;
    graphOnly?: boolean;
    exportWiring?: boolean;
    includeFixtures?: boolean;
    includeDocs?: boolean;
    lockTimeoutMs?: number;
    semantic?: boolean;
    semanticModel?: string;
    semanticEndpoint?: string;
    onProgress?: (event: BuildProgressEvent) => void;
}

export interface BuildGraphResult {
    contextDir: string;
    graphPath: string;
    cards: number;
    files: number;
    parsed: number;
    reused: number;
    seededFrom?: string | null;
    nodes: number;
    edges: number;
    byKind: Record<string, number>;
    byRelation: Record<string, number>;
    languages: string[];
    errors: string[];
    skipped?: boolean;
    semantic?: {
        vectors?: number;
        model?: string;
        [key: string]: unknown;
    };
}

export interface CheckGraphOptions {
    contextDir?: string;
    extensions?: string[];
    strict?: boolean;
}

/** Result of comparing the indexed graph against current source files and config. */
export interface CheckGraphResult {
    ok: boolean;
    missing: boolean;
    configStale: boolean;
    added: string[];
    removed: string[];
    changed: string[];
    stale: string[];
    nodes: number;
}

/** Options controlling symbol retrieval, ranking, semantic hybrid scoring, and source inlining. */
export interface AskOptions {
    contextDir?: string;
    limit?: number;
    source?: boolean;
    full?: boolean;
    in?: string | string[];
    graphRank?: boolean;
    semantic?: boolean;
    semanticModel?: string;
    semanticEndpoint?: string;
    fileFirst?: boolean;
    fileComplement?: boolean;
    fileTopLock?: boolean;
    includeRankingMetadata?: boolean;
    seenPointers?: Set<string>;
    maxSourceBytes?: number;
    maxHitsToInline?: number;
    gitHistory?: boolean;
    suppressExploratorySource?: boolean;
}

export interface AskHit {
    kind: "symbol" | "caller" | "callee";
    title: string;
    pointer: string;
    snippet?: string;
    relation?: EdgeRelation;
    code?: string;
    score?: number;
    scope?: string;
    related?: string[];
    callSites?: string[];
    wantsCallSites?: boolean;
    otherSymbols?: string;
    pinned?: boolean;
    alreadySeen?: boolean;
    repoLabel?: string;
    repoDir?: string;
    literals?: string[];
    callerCount?: number;
    calleeCount?: number;
}

export interface AskResult {
    query: string;
    mode: "lexical" | "structural" | "empty";
    hits: AskHit[];
    coverage?: number;
    coverageStrong?: number;
    rawTopPointer?: string | null;
    rawTopScore?: number;
    usedSourceBytes?: number;
    scopes?: {
        federated: string[];
        alsoMatched: Array<{ scope: string; bestId?: string; topScore?: number }>;
    };
    coEditPointers?: string[];
    isEditPrompt?: boolean;
    editEnvelope?: boolean;
    multiRoot?: boolean;
    federatedRepos?: string[];
    confidenceTier?: "high" | "exploratory";
    candidateMap?: AskHit[];
    note?: string;
}

export interface SkeletonOptions {
    contextDir?: string;
    allMatches?: boolean;
}

export interface SkeletonEntry {
    file?: string;
    name: string;
    kind: NodeKind;
    span: string;
    exported: boolean;
    signature?: string | null;
    summary?: string | null;
}

export interface SkeletonResult {
    file?: string;
    files?: string[];
    entries: SkeletonEntry[];
    note?: string;
    error?: string;
}

export interface ReadOptions {
    contextDir?: string;
    full?: boolean;
    raw?: boolean;
    maxBytes?: number;
    callers?: boolean;
    hashes?: boolean;
    limit?: number;
    graph?: WiringGraph;
    seenSpans?: Record<string, Array<[number, number]>>;
    allowSeenStub?: boolean;
    readSnapshots?: Record<string, unknown> | Map<string, unknown>;
    sessionTurn?: number;
    maxTurnGap?: number;
    contextLines?: number;
    maxDeltaRatio?: number;
    snapshotKeyPrefix?: string;
}

export interface ReadSpanBlock {
    spec: string;
    file?: string;
    warning?: string;
    span?: string;
    startLine?: number;
    endLine?: number;
    totalLines?: number;
    truncated?: boolean;
    alreadySeen?: boolean;
    continues?: { name: string; start: number; end: number };
    callers?: string[];
    isDelta?: boolean;
    deltaPrevTurn?: number;
    delta?: boolean | { code: string; prevTurn?: number };
    code?: string;
    error?: string;
}

export interface ReadSpansResult {
    blocks: ReadSpanBlock[];
}

export interface GrepOptions {
    contextDir?: string;
    in?: string | string[];
    ignoreCase?: boolean;
    fixed?: boolean;
    wordRegexp?: boolean;
    ext?: string | string[];
    maxCount?: number;
    maxHits?: number;
    maxHitsPerSymbol?: number;
    context?: number;
    beforeContext?: number;
    afterContext?: number;
    filesWithMatches?: boolean;
    countOnly?: boolean;
    source?: boolean;
    full?: boolean;
    maxLines?: number;
    maxBytes?: number;
}

export interface GrepLineHit {
    line: number;
    text: string;
}

export interface GrepGroup {
    symbol: {
        id: string;
        name: string;
        kind: NodeKind;
        path: string;
        span: string;
    } | null;
    path: string;
    inDegree: number;
    hits: GrepLineHit[];
    omittedHits: number;
    contextBlocks?: Array<{ start: number; end: number; lines: Array<{ line: number; text: string; isMatch: boolean }> }>;
}

export interface GrepResult {
    pattern: string;
    groups: GrepGroup[];
    files?: Array<{ path: string; hits: number; inDegree: number }>;
    totalHits: number;
    filesSearched: number;
    truncated: {
        files: number;
        hits: number;
    };
    ignoredDirs?: string[];
    zeroHitHint?: string;
}

export interface EdgeWalkHit {
    id: string;
    node?: GraphNode | null;
    relation: EdgeRelation;
    depth: number;
    via?: GraphNode | string;
    line?: number;
}

/** Options for caller/callee graph traversal. */
export interface CallersOptions {
    contextDir?: string;
    direction?: "in" | "out";
    depth?: number | "all" | string;
    in?: string;
    includeTests?: boolean;
    links?: boolean;
    seenSpans?: Record<string, Array<[number, number]>> | null;
    shownTargetSpans?: Array<{ file: string; start: number; end: number }>;
}

export interface CallersMatch {
    repo?: string;
    symbol: GraphNode;
    hits: EdgeWalkHit[];
    tests?: Array<{ path: string; confidence: "high" | "medium" | "low"; reason?: string }>;
}

export interface RepoMapOptions {
    contextDir?: string;
    maxDirs?: number;
    hubsPerDir?: number;
    hotspots?: number;
    churn?: boolean;
    since?: string;
    includeCoupling?: boolean;
    includeClusters?: boolean;
    gitHistory?: Record<string, unknown>;
}

export interface SubsystemCommunity {
    id: string;
    label: string;
    size: number;
    files: string[];
    hubs: string[];
    cohesion: number;
    internalWeight: number;
    externalWeight: number;
}

export interface SubsystemBridge {
    from: string;
    to: string;
    weight: number;
}

export interface SubsystemCommunitiesResult {
    clusters: SubsystemCommunity[];
    bridges: SubsystemBridge[];
    totalClusteredFiles: number;
}

export interface RepoMapHub {
    name: string;
    kind: NodeKind;
    path: string;
    span: string;
    inDegree: number;
    churnCommits?: number;
    churnScore?: number;
}

export interface RepoMapEntry {
    path: string;
    files: number;
    symbols: number;
    languages: string[];
    hubs: RepoMapHub[];
    isFile: boolean;
}

export interface RepoMapResult {
    totals: {
        files: number;
        symbols: number;
        edges: number;
        languages: string[];
    };
    dirs: RepoMapEntry[];
    scopes?: Array<{
        scope: string;
        dirs: RepoMapEntry[];
        dropped: number;
    }>;
    hotspots: RepoMapHub[];
    dropped: number;
    churnHotspots?: Array<{ path: string; commits: number; churnCommits: number; churnScore: number; inDegree: number; score: number }>;
    coupling?: Array<{ a: string; b: string; weight: number }>;
    communities?: SubsystemCommunitiesResult;
}

export type LayerRuleInput =
    | string
    | {
          from?: string;
          source?: string;
          to?: string | string[];
          target?: string | string[];
          forbid?: string | string[];
          disallow?: string | string[];
          allowTypeOnly?: boolean;
          allow_type_only?: boolean;
          reason?: string | null;
          message?: string | null;
      };

export interface BlastOptions {
    contextDir?: string;
    base?: string;
    depth?: number | "all" | string;
    includeHistory?: boolean;
    since?: string;
    layerRules?: LayerRuleInput[];
    gitHistory?: Record<string, unknown>;
}

export interface BlastSeed {
    id: string;
    name: string;
    kind: NodeKind;
    path: string;
    span: string;
    wholeFile?: boolean;
}

export interface BlastChangedFile {
    path: string;
    status: string;
    ranges: Array<{ start: number; end: number }>;
    hunks?: Array<{ start: number; count: number; lines: string[] }>;
}

export interface BlastImpactedSymbol {
    id: string;
    name: string;
    kind: NodeKind;
    path: string;
    span: string;
    relation: EdgeRelation;
    depth: number;
    siteCount?: number;
    confidence?: "extracted" | "inferred" | "interface_dispatch" | "ambiguous";
    behavioral?: boolean;
    typeOnly?: boolean;
}

export interface BlastModuleGroup {
    label: string;
    labelSource: "concept" | "symbol";
    key: string;
    files: string[];
    symbols: BlastImpactedSymbol[];
    from: string[];
}

export interface BlastArea {
    label: string;
    labelSource: "concept" | "symbol";
    key: string;
    files: string[];
    seeds: number;
    tests: "na" | "changed" | "stale" | "none" | "covered" | "untouched";
    companionTestFiles?: string[];
    testFiles: string[];
    changedTestFiles: string[];
    reached: number;
    behavioural: number;
    unreached: string[];
    seedNames: string[];
}

export interface BlastCoChange {
    file?: string;
    with?: string;
    path?: string;
    partner?: string;
    count?: number;
    weight?: number;
    confidence?: number;
}

export interface BlastTestLink {
    sourceFile?: string;
    testFile: string;
    confidence: "high" | "medium" | "low";
    reason?: string;
}

export interface BlastLayerViolation {
    sourceFile: string;
    targetFile: string;
    relation: EdgeRelation;
    ruleFrom: string;
    ruleTo: string;
    reason: string | null;
}

export interface BlastHealthHotspot {
    file: string;
    role: "changed" | "impacted";
    count: number;
    max_tier: string;
    issues: Array<{
        id: string;
        detector: string;
        tier?: string;
        severity?: string;
        span?: string | null;
        summary?: string;
    }>;
}

export interface BlastRisk {
    score: number;
    level: "low" | "medium" | "high" | "critical";
    siteCount: number;
    confidenceWeightedSites: number;
    directDependents: number;
    transitiveDependents: number;
    impactedFiles: number;
    untestedAreas: number;
    staleAreas: number;
    layerViolations: number;
    coChanges: number;
}

/** Blast-radius analysis report for a git diff or explicit set of changed files. */
export interface BlastResult {
    basis: string;
    depth: number;
    changed: BlastChangedFile[];
    unindexed: string[];
    deleted: string[];
    seeds: BlastSeed[];
    impacted: BlastImpactedSymbol[];
    modules: BlastModuleGroup[];
    testModules: BlastModuleGroup[];
    areas: BlastArea[];
    artifactLinks?: Array<Record<string, unknown>>;
    contractBreaks?: Array<Record<string, unknown>>;
    confidenceTiers?: ConfidenceTiers;
    risk?: BlastRisk;
    owners?: Array<{ name: string; commits: number }>;
    coChanges?: BlastCoChange[];
    untouchedCoChanges?: BlastCoChange[];
    testLinks?: BlastTestLink[];
    layerViolations?: BlastLayerViolation[];
    healthHotspots?: BlastHealthHotspot[];
    reviewers?: Array<{ name: string; email?: string; commits: number; score?: number }>;
    history?: Record<string, unknown>;
}

export type VizTab = "context" | "code" | "files" | "modules" | "symbols" | "outline" | "treemap";

export interface VizServerOptions {
    root?: string;
    contextDir: string;
    viewerDir?: string;
    port?: number;
    repoName?: string;
}

export interface ExportVizOptions {
    contextDir: string;
    rootDir?: string;
    viewerDir?: string;
    outDir: string;
    repoName?: string;
    subtitle?: string;
    tabs?: VizTab[];
    contextGraph?: {
        nodes: unknown[];
        edges: unknown[];
        meta?: Record<string, unknown>;
    };
}

export interface ExportVizResult {
    file: string;
    bytes: number;
    contextNodes: number;
    codeNodes: number;
    hasTreemap: boolean;
    defaultTab: string;
    tabs: VizTab[];
}

export type HealthDimensionId =
    | "architecture"
    | "dead_code"
    | "duplication"
    | "slop_correctness"
    | "integrity_tests";

export type HealthSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface HealthFinding {
    id?: string;
    rule: string;
    category: HealthDimensionId | string;
    severity: HealthSeverity | string;
    file: string;
    line: number;
    endLine?: number;
    symbol?: string | null;
    message: string;
    waived?: boolean;
    waiverReason?: string | null;
    [key: string]: unknown;
}

export interface HealthDimensionScore {
    id?: HealthDimensionId | string;
    label?: string;
    weight?: number;
    score: number;
    lenientScore?: number;
    weightedDebt?: number;
    totalCount?: number;
    activeCount: number;
    waivedCount: number;
    bySeverity?: Record<string, number>;
}

export interface HealthScore {
    objective: number;
    strict?: number;
    lenient?: number;
    waiverGap?: number;
    grade: "A" | "B" | "C" | "D" | "F" | string;
    prodFileCount?: number;
    totalCount?: number;
    activeCount: number;
    waivedCount: number;
    bySeverity?: Record<string, number>;
    activeBySeverity?: Record<string, number>;
    dimensions: Record<string, HealthDimensionScore>;
}

export interface HealthFailCheck {
    threshold: string | null;
    failed: boolean;
    breaches: number;
    invalid?: boolean;
}

/** Options for a full 5-dimension codebase health scan. */
export interface HealthScanOptions {
    contextDir?: string;
    diff?: boolean | string;
    base?: string;
    in?: string | string[];
    path?: string;
    only?: string | string[];
    failOn?: HealthSeverity | string;
    save?: boolean;
    stateless?: boolean;
    noGit?: boolean;
    noCache?: boolean;
    ratchet?: boolean;
    newOnly?: boolean;
    editGen?: number | string | null;
}

/** Options for a fast diff-scoped codebase health gate. */
export interface HealthCheckOptions {
    contextDir?: string;
    base?: string;
    in?: string | string[];
    only?: string | string[];
    failOn?: HealthSeverity | string;
    noCache?: boolean;
    noGit?: boolean;
    stateless?: boolean;
    ratchet?: boolean;
    newOnly?: boolean;
    editGen?: number | string | null;
}

export interface HealthTreeOptions {
    contextDir?: string;
    dir?: string;
    fresh?: boolean;
    stateless?: boolean;
    noGit?: boolean;
}

/** Options for deterministic AST health autofixers. */
export interface HealthFixOptions {
    contextDir?: string;
    in?: string | string[];
    rule?: string | null;
    apply?: boolean;
    test?: boolean;
    rollbackOnFail?: boolean;
}

/** Options for preparing or importing a decoupled 5-lens qualitative health review. */
export interface HealthReviewOptions {
    contextDir?: string;
    diff?: boolean | string;
    base?: string;
    prepare?: boolean;
    importFile?: string | null;
    importFromStdin?: boolean;
    importIsPayload?: boolean;
    lenses?: string[] | null;
    top?: number;
}

export interface HealthRatchetResult {
    active: boolean;
    passed: boolean;
    reasons?: string[];
    [key: string]: unknown;
}

/** Result returned by `runHealthScan`. */
export interface HealthScanResult {
    mode: "scan";
    scope: string;
    runId: number | null;
    durationMs: number;
    score: HealthScore;
    findings: HealthFinding[];
    review: HealthReviewResult | null;
    failCheck: HealthFailCheck;
    previousScore?: Record<string, unknown> | null;
}

/** Result returned by `runHealthCheck`. */
export interface HealthCheckResult {
    mode: "check";
    scope: "diff";
    basis: string;
    changedFilesCount: number;
    changedFiles: string[];
    durationMs: number;
    score: HealthScore;
    findings: HealthFinding[];
    introducedFindings: HealthFinding[];
    introducedCount: number;
    preExistingCount: number;
    ratchet: HealthRatchetResult;
    failCheck: HealthFailCheck;
}

export interface HealthTreemapNode {
    name: string;
    path: string;
    kind: "dir" | "file";
    loc: number;
    file_count?: number;
    open_issues: number;
    waived_issues?: number;
    fan_in?: number;
    fan_out?: number;
    total_churn?: number;
    children?: HealthTreemapNode[];
    [key: string]: unknown;
}

export interface HealthTreeResult {
    mode: "tree";
    version: number;
    meta: {
        scanned: boolean;
        scope: string;
        file_count: number;
        loc: number;
        open_issues: number;
        waived_issues: number;
    };
    scores: {
        scanned: boolean;
        objective: number;
        grade: string;
        waived_count: number;
        active_count: number;
        dimensions: Record<string, number>;
    };
    tree: HealthTreemapNode;
}

export interface HealthFixChange {
    file: string;
    rules: string[];
    edits: number;
    written: boolean;
}

export interface HealthFixResult {
    mode: "fix";
    ok: boolean;
    applied: boolean;
    dryRun: boolean;
    fixers: string[];
    filesChanged: number;
    totalEdits: number;
    changes: HealthFixChange[];
    skippedSyntaxErrors?: Array<{
        file: string;
        rules: string[];
        line?: number;
        snippet?: string;
    }>;
    error?: string;
}

export interface HealthReviewResult {
    ok?: boolean;
    mode?: string;
    lenses?: Array<{ id: string; label: string; focus: string }>;
    findings?: Array<Record<string, unknown>>;
    prompt?: string;
    [key: string]: unknown;
}

export interface HealthNextOptions {
    contextDir?: string;
    in?: string | string[];
    only?: string | string[];
    limit?: number;
    noRefresh?: boolean;
    noCache?: boolean;
    noGit?: boolean;
}

export interface HealthNextItem {
    file: string;
    span: string;
    maxSeverity: HealthSeverity | string;
    topRule: string;
    autofixable: boolean;
    count: number;
    roi: number;
    findings: HealthFinding[];
}

export interface HealthNextResult {
    mode: "next";
    score: HealthScore;
    totalActive: number;
    items: HealthNextItem[];
}

export interface HealthTrendOptions {
    contextDir?: string;
    scope?: string | null;
    limit?: number;
}

export interface HealthTrendRun {
    id: number;
    createdAt?: string | number;
    gitSha?: string | null;
    scope?: string;
    objectiveScore?: number;
    dimScores?: Record<string, number>;
    findingsCount?: number;
    waivedCount?: number;
    [key: string]: unknown;
}

export interface HealthTrendResult {
    mode: "trend";
    scope: string | null;
    runs: HealthTrendRun[];
    latest: HealthTrendRun | null;
    previous: HealthTrendRun | null;
    scoreDelta: number;
    findingsDelta: number;
    direction: string;
}

export type HealthOptions = HealthScanOptions;
export type HealthResult = HealthScanResult | HealthCheckResult;

export interface WorkspaceSpec {
    version: 1;
    children: string[];
}

export interface LoadedWorkspaceGraphs {
    loaded: Array<{ child: string; graph: WiringGraph }>;
    missing: string[];
}

export interface CodeWorkspaceFolder {
    label: string;
    dir: string;
}

export interface CodeWorkspaceSpec {
    file: string;
    repos: CodeWorkspaceFolder[];
}

export interface FederatedCheckResult {
    text: string;
    ok: boolean;
    repos: Record<string, CheckGraphResult | null>;
    missing: string[];
}

export interface FederatedMapJsonResult {
    repos: Array<RepoMapResult & { repo: string }>;
    missing: string[];
    note?: string;
}

export interface PlexerConfig {
    contextDir?: string;
}

/** High-level programmatic facade over a single repository or federated workspace graph. */
export class Plexer {
    readonly cfg: PlexerConfig;
    constructor(config?: PlexerConfig);
    check(dir: string, opts?: CheckGraphOptions): Promise<CheckGraphResult | FederatedCheckResult>;
    checkGraph(dir: string, opts?: CheckGraphOptions): Promise<CheckGraphResult | FederatedCheckResult>;
    graph(dir: string, opts?: BuildGraphOptions): Promise<BuildGraphResult>;
    ask(dir: string, query: string, opts?: AskOptions): AskResult;
    ask(dir: string, query: string[], opts?: AskOptions): AskResult[];
    ask(dir: string, query: string | string[], opts?: AskOptions): AskResult | AskResult[];
    skeleton(dir: string, file: string, opts?: SkeletonOptions): SkeletonResult;
    skeleton(dir: string, file: string[], opts?: SkeletonOptions): SkeletonResult[];
    skeleton(dir: string, file: string | string[], opts?: SkeletonOptions): SkeletonResult | SkeletonResult[];
    read(dir: string, spans: string | string[], opts?: ReadOptions): ReadSpansResult;
    blast(dir: string, opts?: BlastOptions): BlastResult;
    grep(dir: string, pattern: string, opts?: GrepOptions): GrepResult;
    grep(dir: string, pattern: string[], opts?: GrepOptions): GrepResult[];
    grep(dir: string, pattern: string | string[], opts?: GrepOptions): GrepResult | GrepResult[];
    callers(dir: string, symbol: string | string[], opts?: Omit<CallersOptions, "links" | "seenSpans" | "shownTargetSpans">): CallersMatch[];
    map(dir: string, opts: RepoMapOptions & { json: true }): RepoMapResult | FederatedMapJsonResult;
    map(dir: string, opts?: RepoMapOptions & { json?: false }): RepoMapResult | string;
    map(dir: string, opts?: RepoMapOptions & { json?: boolean }): RepoMapResult | FederatedMapJsonResult | string;
    health(dir: string, opts?: HealthScanOptions): Promise<HealthScanResult | HealthCheckResult>;
    healthCheck(dir: string, opts?: HealthCheckOptions): Promise<HealthCheckResult>;
}

/** Builds or incrementally updates the SQLite code graph for a repository. */
export function buildGraph(dir: string, opts?: BuildGraphOptions): Promise<BuildGraphResult>;
export function listSourceFiles(root: string, outDir: string, repoFiles?: string[], onlyDirs?: Set<string>, extensions?: string[], opts?: { includeFixtures?: boolean; followNestedRepos?: boolean }): string[];
/** Verifies that the indexed graph matches current source files and config on disk. */
export function checkGraph(dir: string, opts?: CheckGraphOptions): Promise<CheckGraphResult>;
export function formatGraphCheckReport(report: CheckGraphResult): string;
export function readCodeWorkspace(dirOrFile: string): CodeWorkspaceSpec | null;
export function readWorkspace(root: string, override?: string): WorkspaceSpec | null;
export function loadWorkspaceGraphs(root: string, override?: string): LoadedWorkspaceGraphs;
export function federateAsk(root: string, override: string | undefined, query: string, opts?: AskOptions): AskResult;
export function federateSkeleton(root: string, override: string | undefined, file: string, opts?: SkeletonOptions): SkeletonResult;
export function federateGrep(root: string, override: string | undefined, pattern: string, opts?: GrepOptions): { result: GrepResult; coverage: string };
export function federateCallers(root: string, override: string | undefined, symbol: string | string[], opts?: CallersOptions & { source?: boolean; full?: boolean }): { text: string; found: boolean; matches: Array<Record<string, unknown>>; coverage: string };
export function federateRead(root: string, override: string | undefined, spanSpecs: string | string[], opts?: ReadOptions): ReadSpansResult;
export function federateMap(root: string, override: string | undefined, opts?: RepoMapOptions & { json?: false; analyzeGitHistory?: (root: string, contextDir?: string, opts?: { since?: string }) => Record<string, unknown> }): string;
export function federateMap(root: string, override: string | undefined, opts: RepoMapOptions & { json: true; analyzeGitHistory?: (root: string, contextDir?: string, opts?: { since?: string }) => Record<string, unknown> }): FederatedMapJsonResult;
export function federateCheck(root: string, override?: string, opts?: CheckGraphOptions): Promise<FederatedCheckResult>;
/** Synchronously retrieves ranked symbol hits and optional inline source for a query. */
export function ask(dir: string, query: string, opts?: AskOptions): AskResult;
export interface ExploreOptions {
    /** Hard cap on `text`, in UTF-8 bytes. Defaults to 8000. */
    budgetBytes?: number;
    /** Index directory. Defaults to `<dir>/plexer`. */
    contextDir?: string;
    /** Limits question matching to these path prefixes. */
    in?: string | string[];
}
export interface ExploreResult {
    ok: boolean;
    /** `symbol` for one name, `path` for several names, `flow` for a question, `empty` when nothing matched. */
    mode: "symbol" | "path" | "flow" | "empty";
    query: string;
    /** Symbols shown, callers before the code they call. */
    symbols: Array<{ name: string; kind: string; file: string; span: string }>;
    /** Match strength, comparable between repositories for the same query. */
    score: number;
    /** In `flow` mode, whether the question clearly describes code in this repository. */
    confident?: boolean;
    /** Ready-to-print answer with line-numbered source. */
    text: string;
}
/**
 * Answers "how does X work", "how does X reach Y", or "what is X" in one call.
 * @example explore(".", "how does an upload get retried").text
 */
export function explore(dir: string, query: string, opts?: ExploreOptions): ExploreResult;
/** Asynchronously retrieves ranked symbol hits with optional loopback semantic embedding lookup. */
export function askAsync(dir: string, query: string, opts?: AskOptions & { semanticQueryVector?: number[] | Float32Array; embedFn?: (texts: string[], opts?: Record<string, unknown>) => Promise<Array<number[] | Float32Array>>; fallbackOnUnavailable?: boolean }): Promise<AskResult>;
export function formatAsk(result: AskResult): string;
/** Returns the indexed symbol outline for a file path or filename query. */
export function skeleton(dir: string, file: string, opts?: SkeletonOptions): SkeletonResult;
export function formatSkeleton(result: SkeletonResult, opts?: { compact?: boolean; summaryOnly?: boolean }): string;
/** Reads one or more `<file:sym>` or `<file:Lx-Ly>` spans from disk. */
export function readSpans(dir: string, spanSpecs: string | string[], opts?: ReadOptions): ReadSpansResult;
export function formatReadSpans(result: ReadSpansResult): string;
/** Searches indexed files in memory and groups hits by enclosing symbol. */
export function grepGraph(graph: WiringGraph, root: string, pattern: string, opts?: GrepOptions): GrepResult;
export function formatGrepResult(result: GrepResult, opts?: { maxBytes?: number; contextCapBytes?: number; explicitContext?: boolean; context?: number; beforeContext?: number; afterContext?: number; filesWithMatches?: boolean; countOnly?: boolean; maxLines?: number; seenSpans?: Record<string, Array<[number, number]>> | null }): string;
export function runGrepCommand(pattern: string | string[], dir: string, opts?: GrepOptions & { globalDir?: string; json?: boolean; sessionId?: string | null; seenSpans?: Record<string, Array<[number, number]>> | null; skipIgnoredScan?: boolean }): void;
export function resolveSymbol(graph: WiringGraph, query: string, opts?: { in?: string }): GraphNode[];
/** Walks incoming or outgoing graph edges from a node up to `maxDepth` hops (defaults to `"in"`, `1`). */
export function edgeWalk(graph: WiringGraph, start: GraphNode, direction?: "in" | "out", maxDepth?: number): EdgeWalkHit[];
export function runCallersCommand(query: string | string[], dir: string, opts?: CallersOptions & { globalDir?: string; json?: boolean; source?: boolean; full?: boolean }): void;
export function buildRepoMap(graph: WiringGraph, opts?: RepoMapOptions): RepoMapResult;
export function formatRepoMap(map: RepoMapResult): string;
/** Computes deterministic weighted label-propagation subsystem communities and cross-cluster bridges. */
export function computeSubsystemCommunities(
    graph: WiringGraph,
    opts?: { maxClusters?: number; maxIterations?: number; minFiles?: number },
): SubsystemCommunitiesResult;
export interface TraceFlowStep {
    id: string;
    name: string;
    kind: string;
    path: string;
    span: string | null;
    label: string;
}
export interface TraceFlowChain {
    terminalRole: string;
    hops: number;
    relations: string[];
    steps: TraceFlowStep[];
}
export interface TraceFlowMatch {
    target: TraceFlowStep;
    upstream: TraceFlowChain[];
    downstream: TraceFlowChain[];
}
export interface TraceFlowResult {
    ok: boolean;
    query: string;
    direction: "both" | "up" | "down" | string;
    depth: number;
    matches: TraceFlowMatch[];
    error?: string;
}
/** Traces bidirectional execution flows from upstream entrypoints through a symbol or file to downstream sinks. */
export function traceExecutionFlow(
    graph: WiringGraph,
    rawTarget: string,
    opts?: { direction?: "both" | "up" | "down"; depth?: number; maxPaths?: number },
): TraceFlowResult;
/** Formats a `TraceFlowResult` as indented text chains. */
export function formatTraceText(res: TraceFlowResult): string;
export interface ConfidenceTierEntry {
    tier: "WILL BREAK" | "LIKELY" | "MAY";
    target: string;
    path: string;
    line?: number;
    reason: string;
    kind: string;
}
export interface ConfidenceTiers {
    willBreak: ConfidenceTierEntry[];
    likely: ConfidenceTierEntry[];
    may: ConfidenceTierEntry[];
    counts: { willBreak: number; likely: number; may: number };
}
/** Classifies impacted callers, artifact links, contract breaks, and tests into `WILL BREAK`, `LIKELY`, and `MAY` tiers. */
export function buildConfidenceTiers(opts?: {
    impacted?: unknown[];
    artifactLinks?: unknown[];
    contractBreaks?: unknown[];
    tests?: unknown[];
    changedFiles?: string[];
}): ConfidenceTiers;
/** Formats a `ConfidenceTiers` summary into compact CLI text lines. */
export function formatConfidenceTiersText(tiers: ConfidenceTiers, opts?: { maxPerTier?: number; indent?: string }): string[];
/** Queries a warm or auto-warmed LSP server for exact references and implementations of a symbol. */
export function fuseLspReferencesForSymbol(opts?: {
    lspPool?: unknown;
    repoRoot?: string;
    graph?: WiringGraph;
    symbol?: GraphNode;
    forceWarm?: boolean;
    timeoutMs?: number;
}): Promise<{ used: boolean; langId: string | null; references: unknown[]; implementations: unknown[]; hits: unknown[] }>;
/** Merges LSP-verified reference hits into static graph caller hits without duplicating targets. */
export function mergeLspHitsIntoCallers<T extends { node?: { id?: string }; lspVerified?: boolean; confidence?: string; sites?: number[] }>(
    staticHits: T[],
    lspHits: T[],
): T[];
/** Computes diff-based blast radius from a repository directory. */
export function blastRadius(dir: string, opts?: BlastOptions): BlastResult;
/** Computes blast radius against an explicit list of changed files in a loaded graph. */
export function blastRadius(
    graph: WiringGraph,
    changed: BlastChangedFile[],
    basis?: string,
    opts?: { depth?: number | "all" | string; modules?: unknown; layerRules?: LayerRuleInput[]; gitHistory?: Record<string, unknown>; contractBreaks?: Array<Record<string, unknown>> },
): BlastResult;
/** Options for `blastRadiusIn`. */
export interface BlastInOptions {
    basis?: string;
    depth?: number | "all" | string;
    rootDir?: string;
    baseRef?: string;
    contractBreaks?: Array<Record<string, unknown>>;
    layerRules?: LayerRuleInput[];
    gitHistory?: Record<string, unknown>;
    includeHistory?: boolean;
    since?: string;
}

/** Computes blast radius against an explicit list of changed files in an already-loaded graph. */
export function blastRadiusIn(
    graph: WiringGraph,
    contextDir: string,
    changed: BlastChangedFile[],
    opts?: BlastInOptions,
): BlastResult;
export function blastRadiusIn(
    graph: WiringGraph,
    contextDir: string,
    changed: BlastChangedFile[],
    basis?: string,
    depth?: number | "all" | string,
    opts?: BlastInOptions,
): BlastResult;
/** Renders a `BlastResult` as plain CLI text. */
export function textReport(blast: BlastResult): string;
/** Renders a `BlastResult` as a Markdown pull-request summary. */
export function markdownReport(blast: BlastResult, opts?: { root?: string }): string;
/** Renders a `BlastResult` as a Mermaid flowchart, or `null` when nothing is impacted. */
export function mermaidDiagram(blast: BlastResult): string | null;
/** Starts the local interactive HTTP visualization server for a codebase graph. */
export function startVizServer(opts: VizServerOptions): Promise<{ url: string; port: number; close: () => Promise<void> }>;
/** Writes a standalone self-contained HTML visualization bundle to `opts.outDir`. */
export function exportViz(opts: ExportVizOptions): ExportVizResult;
/** Starts the Plexer Model Context Protocol (MCP) server over stdio. */
export function startMcpServer(
    root?: string,
    dirOverride?: string,
    version?: string,
    opts?: { codeMode?: boolean; legacyTools?: boolean },
): void;
/** Runs a full 5-dimension deterministic codebase health scan. */
export function runHealthScan(repoRoot: string, opts?: HealthScanOptions): Promise<HealthScanResult | HealthCheckResult>;
/** Runs a fast diff-scoped anti-slop and integrity health gate. */
export function runHealthCheck(repoRoot: string, opts?: HealthCheckOptions): Promise<HealthCheckResult>;
/** Builds a directory/file hotspot tree for codebase health metrics. */
export function runHealthTree(repoRoot: string, opts?: HealthTreeOptions): Promise<HealthTreeResult>;
/** Previews or applies safe AST autofixers for supported health rules. */
export function runHealthFix(repoRoot: string, opts?: HealthFixOptions): Promise<HealthFixResult>;
/** Computes the highest-leverage stateless remediation cluster queue from an objective health scan. */
export function runHealthNext(repoRoot: string, opts?: HealthNextOptions): Promise<HealthNextResult>;
/** Prepares a bounded 5-lens qualitative review prompt or imports graph-verified findings. */
export function runHealthReview(repoRoot: string, opts?: HealthReviewOptions): Promise<HealthReviewResult | null>;
/** Returns objective score and finding-count trend across recent saved health runs. */
export function runHealthTrend(repoRoot: string, opts?: HealthTrendOptions): HealthTrendResult;
/** Formats a health scan or check result as CLI text. */
export function formatHealthText(report: HealthResult, opts?: { top?: number; summary?: boolean; groupBy?: string | null; includePreexisting?: boolean }): string;
/** Formats a health treemap result as CLI text. */
export function formatHealthTree(treemapPayload: HealthTreeResult, opts?: { depth?: number; sort?: string; detail?: boolean }): string;
/** Formats a `runHealthFix` result as CLI text. */
export function formatHealthFix(fixResult: HealthFixResult): string;
/** Formats a `runHealthReview` result as CLI text. */
export function formatHealthReview(reviewResult: HealthReviewResult | null): string;
/** Formats a `runHealthTrend` result as CLI text. */
export function formatHealthTrend(trend: HealthTrendResult): string;
/** Formats a stateless `runHealthNext` remediation queue as compact CLI text. */
export function formatHealthNext(report: HealthNextResult): string;
/** Formats a health result as JSON, optionally condensed to a grouped summary. */
export function formatHealthJson(report: HealthResult | HealthTreeResult | HealthFixResult | HealthNextResult | HealthReviewResult | HealthTrendResult | null, opts?: { summary?: boolean; groupBy?: string | null; top?: number }): string;
export function formatHealthSarif(report: HealthResult): string;

export interface GraphLearning {
    id: number;
    scope_path: string;
    symbol: string;
    kind: "invariant" | "pitfall" | "decision" | "note" | string;
    note: string;
    created_at?: number;
    updated_at?: number;
}

/** Stores or updates a graph-anchored local learning in SQLite (`kind` defaults to `"note"`). */
export function addGraphLearning(
    outDir: string,
    opts: { scopePath?: string; symbol?: string; kind?: string; note: string },
): { ok: boolean; learning?: GraphLearning; error?: string };
/** Lists stored local learnings filtered by optional scopePath or symbol. */
export function listGraphLearnings(
    outDir: string,
    opts?: { scopePath?: string; symbol?: string; limit?: number },
): GraphLearning[];
/** Removes a stored local learning by numeric ID. */
export function removeGraphLearning(outDir: string, id: number | string): { ok: boolean; removed: number };
/** Queries stored learnings matching the given repo-relative file paths or symbol names. */
export function queryMatchingLearnings(
    outDir: string,
    opts?: { files?: string[]; symbols?: string[]; limit?: number },
): GraphLearning[];
/** Formats matched local learnings as compact `[plexer note ...]` lines. */
export function formatLearningHints(rows: GraphLearning[]): string;

