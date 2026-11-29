/**
 * Security rules, language traps, Luau/Roblox quality checks, and function-scoped
 * dict/unreachable/async checks for `src/health/source-checks.js`.
 */
import { spanRange } from "../util/span.js";
import { mintIssueId } from "./state.js";
import { consumeQuotedOnLine, hasInlineSuppression, stripCodeStringsAndComments } from "./zones.js";
import {
    isClientRobloxPath,
    isLuauContinuationLine,
    levenshtein,
    mintAnchoredSourceId,
} from "./source-helpers.js";

const SECRET_TOKEN_PATTERNS = [
    { label: "Anthropic API secret key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
    { label: "OpenAI/API secret key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
    { label: "GitHub personal access token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
    { label: "AWS access key ID", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
    { label: "Stripe live secret key", re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/ },
    { label: "Slack access token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
    { label: "PEM private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const PLACEHOLDER_SECRET_RE =
    /^(?:xxx+|test\w*|dummy\w*|example\w*|sample\w*|placeholder\w*|your_?\w*|change_?me\w*|none|null|todo\w*|<[^>]+>|\$\{[^}]+\})$/i;

const CLIENT_SERVER_SERVICE_ACCESS_RE =
    /\bgame\s*(?::\s*GetService\s*\(\s*["'](ServerScriptService|ServerStorage|DataStoreService|MemoryStoreService|MessagingService)["']\s*\)|\.\s*(ServerScriptService|ServerStorage|DataStoreService|MemoryStoreService|MessagingService)\b(?!\s*=))/;

const CLIENT_SERVER_API_ACCESS_RE =
    /\b(?:(HttpService\s*:\s*(?:GetAsync|PostAsync|RequestAsync))|(TeleportService\s*:\s*ReserveServer)|(InsertService\s*:\s*LoadAsset)|(BadgeService\s*:\s*AwardBadge))\s*\(|\b(MarketplaceService\.ProcessReceipt)\s*=/;

const LUAU_SCHEDULER_NAMES = new Set(["wait", "spawn", "delay"]);

const UI_SECRET_VAR_SUFFIX_RE =
    /(?:label|title|text|msg|message|error|err|warn|warning|hint|help|prompt|placeholder|description|desc|tooltip|header|column|col|field|name|path|url|route|pattern|regex|schema|type|kind|env|var)$/i;

function checkLuauSecurityOnLine(relPath, lines, i, lineNum, trimmed, tracker, issues) {
    const symName = tracker.enclosingOf(lineNum);
    if (
        isClientRobloxPath(relPath) &&
        !trimmed.startsWith("--") &&
        !hasInlineSuppression(lines, lineNum, "roblox_security")
    ) {
        const rawLine = lines[i] || trimmed;
        const noComment = rawLine.replace(/--.*$/, "");
        const codeOnly = stripCodeStringsAndComments(rawLine, true, false);
        const svcMatch = /\bgame\b/.test(codeOnly) ? CLIENT_SERVER_SERVICE_ACCESS_RE.exec(noComment) : null;
        const apiMatch = !svcMatch ? CLIENT_SERVER_API_ACCESS_RE.exec(codeOnly) : null;
        if (svcMatch || apiMatch) {
            const targetLabel = svcMatch
                ? svcMatch[1] || svcMatch[2]
                : (apiMatch[1] || apiMatch[2] || apiMatch[3] || apiMatch[4] || apiMatch[5] || "server API").replace(
                      /\s+/g,
                      "",
                  );
            issues.push({
                id: mintAnchoredSourceId("roblox_security", relPath, symName, `client_server_${targetLabel}`, tracker),
                detector: "roblox_security",
                category: "security",
                dimension: "security",
                tier: "T2",
                confidence: "high",
                severity: "high",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `client_server_boundary_L${lineNum}`,
                summary: `Client script/module \`${relPath}\` accesses server-only Roblox service/API (\`${targetLabel}\`) on L${lineNum}.`,
                suggestion: `Keep \`${targetLabel}\` logic inside \`ServerScriptService\` and communicate from the client via validated \`RemoteEvent\` / \`RemoteFunction\` calls.`,
            });
        }
    }

    const remoteMatch =
        /\.(?:OnServerEvent:Connect|OnServerInvoke\s*=)\s*\(?\s*function\s*\(\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*:\s*[^,)]+)?\s*,\s*([^)]+)\)/.exec(
            trimmed,
        );
    if (remoteMatch && !hasInlineSuppression(lines, lineNum, "roblox_security")) {
        const payloadParams = remoteMatch[1]
            .split(",")
            .map((p) => p.split(":")[0].trim())
            .filter(Boolean);
        const allIgnoredParams = payloadParams.length > 0 && payloadParams.every((p) => /^_[A-Za-z0-9_]*$/.test(p));
        const bodyWindow = lines
            .slice(i + 1, Math.min(lines.length, i + 23))
            .map((l) => stripCodeStringsAndComments(l, true, false))
            .join("\n");
        if (
            !allIgnoredParams &&
            !/\b(?:typeof|type|tonumber|tostring|assert|validate|check|schema|sanitize)\b|\bt\.[A-Za-z_]/i.test(bodyWindow)
        ) {
            issues.push({
                id: mintAnchoredSourceId("roblox_security", relPath, symName, `unvalidated_remote_${trimmed}`, tracker),
                detector: "roblox_security",
                category: "security",
                dimension: "security",
                tier: "T2",
                confidence: "high",
                severity: "high",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: Math.min(lines.length, lineNum + 5),
                span: `L${lineNum}-L${Math.min(lines.length, lineNum + 5)}`,
                identifier: `remote_handler_L${lineNum}`,
                summary: `Server remote handler on L${lineNum} accepts client payload \`(${remoteMatch[1].trim()})\` without \`typeof\`/\`type\` validation in the entry guard.`,
                suggestion: `Validate every client argument with \`typeof(arg)\`, bounds/NaN checks (\`n == n\`), and server-side authority guards before acting on it.`,
            });
        }
    }
}

function tryOpenLuauLongBracket(line, i) {
    const ch = line[i];
    if (ch === "-" && line[i + 1] === "-") {
        const lb = /^--\[(=*)\[/.exec(line.slice(i));
        return lb ? { comment: true, len: lb[0].length, close: `]${lb[1]}]` } : { comment: true };
    }
    if (ch === "[") {
        const lb = /^\[(=*)\[/.exec(line.slice(i));
        return lb ? { len: lb[0].length, close: `]${lb[1]}]` } : null;
    }
    return null;
}

export function stripLuauLongBracketsOnLine(line, state) {
    let out = "";
    let i = 0;
    while (i < line.length) {
        if (state.longClose) {
            const idx = line.indexOf(state.longClose, i);
            if (idx === -1) return out;
            i = idx + state.longClose.length;
            state.longClose = null;
            out += " ";
            continue;
        }
        const bracket = tryOpenLuauLongBracket(line, i);
        if (bracket) {
            if (!bracket.close) break;
            state.longClose = bracket.close;
            i += bracket.len;
            if (!bracket.comment) out += '""';
            continue;
        }
        const ch = line[i];
        if (ch === '"' || ch === "'" || ch === "`") {
            i = consumeQuotedOnLine(line, i, ch);
            out += '""';
            continue;
        }
        out += ch;
        i += 1;
    }
    return out;
}

function addMatchingSchedulerNames(paramList, shadowed) {
    for (const part of paramList.split(",")) {
        const ident = part.split(":")[0].trim();
        if (LUAU_SCHEDULER_NAMES.has(ident)) shadowed.add(ident);
    }
}

export function collectShadowedLuauSchedulerNames(lines) {
    const shadowed = new Set();
    const longState = { longClose: null };
    for (const raw of lines) {
        const code = stripLuauLongBracketsOnLine(raw || "", longState);
        if (!code.trim()) continue;

        for (const m of code.matchAll(/\blocal\s+function\s+(wait|spawn|delay)\b/g)) {
            shadowed.add(m[1]);
        }
        const localStmt = /^\s*local\s+(.+?)(?:=|$)/.exec(code);
        if (localStmt && !/^function\b/.test(localStmt[1].trim())) {
            addMatchingSchedulerNames(localStmt[1], shadowed);
        }
        for (const m of code.matchAll(/\bfunction(?:\s+[A-Za-z0-9_.:]+)?\s*\(([^)]*)\)/g)) {
            addMatchingSchedulerNames(m[1], shadowed);
        }
    }
    return shadowed;
}

export function stepLuauFnBlockStack(stack, code) {
    const re = /(?:^|[;])\s*\b(if)\b|\b(function|do|repeat|until|end)\b/g;
    let m;
    while ((m = re.exec(code)) !== null) {
        const tok = m[1] || m[2];
        if (tok === "function") stack.push("fn");
        else if (tok === "if" || tok === "do") stack.push("block");
        else if (tok === "repeat") stack.push("repeat");
        else if (tok === "until") {
            for (let idx = stack.length - 1; idx >= 0; idx--) {
                if (stack[idx] === "repeat") {
                    stack.splice(idx, 1);
                    break;
                }
            }
        } else if (tok === "end") {
            if (stack.length > 0) stack.pop();
        }
    }
}

export function checkLuauSecurityAndTrapsOnLine(relPath, lines, i, lineNum, trimmed, flags, stateTracker, issues) {
    if (!flags.isLuau) return;
    const codeOnly = (stateTracker?.luauLineCode ?? stripCodeStringsAndComments(lines[i] || trimmed, true, false)).trim();
    if (!codeOnly) return;

    if (flags.allowSecurity) {
        checkLuauSecurityOnLine(relPath, lines, i, lineNum, trimmed, stateTracker, issues);
    }

    if (flags.allowTraps && !trimmed.startsWith("--")) {
        const symName = stateTracker.enclosingOf(lineNum);
        const schedMatch = /(?:^|[^.\w:])(wait|spawn|delay)\s*\(/.exec(codeOnly);
        if (schedMatch && !hasInlineSuppression(lines, lineNum, "luau_quality")) {
            const fnName = schedMatch[1];
            const isShadowed =
                stateTracker?.shadowedLuauSchedulers?.has(fnName) ||
                new RegExp(`\\bfunction\\s+(?:[A-Za-z0-9_.]+[.:])?${fnName}\\s*\\(`).test(codeOnly);
            if (!isShadowed) {
                issues.push({
                    id: mintAnchoredSourceId("luau_quality", relPath, symName, `legacy_${fnName}_${codeOnly}`, stateTracker),
                    detector: "luau_quality",
                    category: "traps",
                    dimension: "code_quality",
                    tier: "T1",
                    confidence: "high",
                    severity: "medium",
                    file: relPath,
                    symbol: symName,
                    line: lineNum,
                    end_line: lineNum,
                    span: `L${lineNum}-L${lineNum}`,
                    identifier: `${fnName}_L${lineNum}`,
                    fixer: "luau-task-scheduler",
                    summary: `Legacy Roblox scheduler global \`${fnName}(...)\` on L${lineNum} throttles at 30Hz; use \`task.${fnName}(...)\`.`,
                    suggestion: `Replace \`${fnName}(...)\` with \`task.${fnName}(...)\` (or run \`plexer health autofix luau-task-scheduler\`).`,
                });
            }
        }
        if (
            /\bInstance\.new\s*\(\s*["'][^"']+["']\s*,/.test(trimmed) &&
            !hasInlineSuppression(lines, lineNum, "luau_quality")
        ) {
            issues.push({
                id: mintAnchoredSourceId("luau_quality", relPath, symName, `instance_new_parent_${trimmed}`, stateTracker),
                detector: "luau_quality",
                category: "traps",
                dimension: "code_quality",
                tier: "T2",
                confidence: "high",
                severity: "medium",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `Instance.new_L${lineNum}`,
                summary: `\`Instance.new(className, parent)\` 2-argument call on L${lineNum} parents the instance before properties are assigned, causing extra replication/layout passes.`,
                suggestion: `Call \`Instance.new(className)\` with 1 argument, assign all properties first, and set \`.Parent\` last.`,
            });
        }
        const fnDepthBeforeLine = stateTracker?.luauFnDepthBeforeLine ?? 0;
        if (
            fnDepthBeforeLine > 0 &&
            /^(?:local\s+_(?:\s*,\s*_)*\s*=\s*)?[A-Za-z0-9_.:[\]()\"']+:Connect\s*\(/.test(codeOnly) &&
            !isLuauContinuationLine(lines, i) &&
            !hasInlineSuppression(lines, lineNum, "luau_quality")
        ) {
            issues.push({
                id: mintAnchoredSourceId("luau_quality", relPath, symName, `untracked_connect_${codeOnly}`, stateTracker),
                detector: "luau_quality",
                category: "traps",
                dimension: "code_quality",
                tier: "T2",
                confidence: "medium",
                severity: "medium",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `Connect_L${lineNum}`,
                summary: `Bare \`:Connect(...)\` statement on L${lineNum} discards the returned \`RBXScriptConnection\`, risking a connection/memory leak.`,
                suggestion: `Store the connection in a cleanup scope/trove/table and disconnect it on teardown.`,
            });
        }
    }
}

function checkJsTsTrapsOnLine(relPath, lines, lineNum, trimmed, flags, stateTracker, issues) {
    if (!flags.isJsTs || trimmed.startsWith("//")) return;
    const symName = stateTracker.enclosingOf(lineNum);
    const codeLine = stateTracker.strippedLines[lineNum - 1] ?? trimmed.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""');
    if (/\.forEach\s*\(\s*async\b/.test(codeLine) && !hasInlineSuppression(lines, lineNum, "language_traps")) {
        issues.push({
            id: mintAnchoredSourceId("language_traps", relPath, symName, `foreach_async_${trimmed}`, stateTracker),
            detector: "language_traps",
            category: "traps",
            dimension: "code_quality",
            tier: "T2",
            confidence: "high",
            severity: "high",
            file: relPath,
            symbol: symName,
            line: lineNum,
            end_line: lineNum,
            span: `L${lineNum}-L${lineNum}`,
            identifier: `forEach_async_L${lineNum}`,
            summary: `\`.forEach(async ...)\` on L${lineNum} does not await returned promises and swallows unhandled rejections.`,
            suggestion: `Use \`for (const item of items) { await ... }\` or \`await Promise.all(items.map(async ...))\`.`,
        });
    }
    if (flags.isReact && /\buseState\s*\(\s*(?:true|false)\s*\)/.test(trimmed)) {
        if (stateTracker.booleanStateCount === 0) stateTracker.firstBooleanStateLine = lineNum;
        stateTracker.booleanStateCount += 1;
    }
    if (
        flags.wantTraps &&
        /(?:\b(?:numbers|nums|scores|counts|values|ranks|weights|ages|prices|amounts|timestamps|totals)\b|\.\s*map\s*\(\s*(?:Number|parseInt|parseFloat)\s*\))\s*\.sort\s*\(\s*\)/.test(
            trimmed,
        ) &&
        !hasInlineSuppression(lines, lineNum, "language_traps")
    ) {
        issues.push({
            id: mintAnchoredSourceId("language_traps", relPath, symName, `sort_no_comparator_${trimmed}`, stateTracker),
            detector: "language_traps",
            category: "traps",
            dimension: "code_quality",
            tier: "T2",
            confidence: "high",
            severity: "medium",
            file: relPath,
            symbol: symName,
            line: lineNum,
            end_line: lineNum,
            span: `L${lineNum}-L${lineNum}`,
            identifier: `sort_L${lineNum}`,
            summary: `JS/TS \`.sort()\` without a comparator on L${lineNum} coerces elements to strings and sorts lexicographically (\`10 < 2\`).`,
            suggestion: `Pass an explicit numeric comparator \`.sort((a, b) => a - b)\`.`,
        });
    }
}

function stepGoLoopBlockStack(goStack, codeLine) {
    let inForHeader = /\bfor\b/.test(codeLine);
    let inFuncHeader = /\bfunc\b/.test(codeLine);
    for (let k = 0; k < codeLine.length; k++) {
        const ch = codeLine[k];
        if (ch === "{") {
            if (inFuncHeader) {
                goStack.push("func");
                inFuncHeader = false;
            } else if (inForHeader) {
                goStack.push("for");
                inForHeader = false;
            } else {
                goStack.push("block");
            }
        } else if (ch === "}" && goStack.length > 0) {
            goStack.pop();
        }
    }
}

function isInsideGoLoopNotInnerFunc(goStack) {
    for (let k = goStack.length - 1; k >= 0; k--) {
        if (goStack[k] === "func") return false;
        if (goStack[k] === "for") return true;
    }
    return false;
}

export function checkLanguageTrapsOnLine(relPath, lines, i, lineNum, trimmed, flags, stateTracker, issues) {
    const symName = stateTracker.enclosingOf(lineNum);
    if (flags.isPy && !trimmed.startsWith("#")) {
        if (
            /\bdef\s+[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*=\s*(?:\[\]|\{\}|set\(\))/.test(trimmed) &&
            !hasInlineSuppression(lines, lineNum, "language_traps")
        ) {
            issues.push({
                id: mintAnchoredSourceId("language_traps", relPath, symName, `py_mutable_default_${trimmed}`, stateTracker),
                detector: "language_traps",
                category: "traps",
                dimension: "code_quality",
                tier: "T2",
                confidence: "high",
                severity: "high",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `mutable_default_L${lineNum}`,
                summary: `Python mutable default argument (\`=[]\` / \`={}\`) on L${lineNum} is shared across all calls.`,
                suggestion: `Default the parameter to \`None\` and initialize a fresh container inside the function body.`,
            });
        }
    }

    checkJsTsTrapsOnLine(relPath, lines, lineNum, trimmed, flags, stateTracker, issues);

    if (flags.isGo) {
        const codeLine = stateTracker.strippedLines[i] || "";
        const deferMatch = /\bdefer\s+/.exec(codeLine);
        if (deferMatch) {
            stepGoLoopBlockStack(stateTracker.goStack, codeLine.slice(0, deferMatch.index));
            if (isInsideGoLoopNotInnerFunc(stateTracker.goStack) && !hasInlineSuppression(lines, lineNum, "language_traps")) {
                issues.push({
                    id: mintAnchoredSourceId("language_traps", relPath, symName, `go_defer_loop_${trimmed}`, stateTracker),
                    detector: "language_traps",
                    category: "traps",
                    dimension: "code_quality",
                    tier: "T2",
                    confidence: "medium",
                    severity: "medium",
                    file: relPath,
                    symbol: symName,
                    line: lineNum,
                    end_line: lineNum,
                    span: `L${lineNum}-L${lineNum}`,
                    identifier: `defer_loop_L${lineNum}`,
                    summary: `Go \`defer\` inside a \`for\` loop at L${lineNum} delays cleanup until the enclosing function exits.`,
                    suggestion: `Extract the loop body into a helper function or close the resource explicitly at the end of each iteration.`,
                });
            }
            stepGoLoopBlockStack(stateTracker.goStack, codeLine.slice(deferMatch.index));
        } else {
            stepGoLoopBlockStack(stateTracker.goStack, codeLine);
        }
    }
}

function looksLikeHumanUiString(val) {
    const s = String(val || "").trim();
    if (!s) return true;
    if (/\s/.test(s)) {
        const words = s.split(/\s+/).filter(Boolean);
        if (words.length >= 2) return true;
    }
    if (/^[a-z0-9_]+(?:\.[a-z0-9_]+){2,}$/i.test(s)) return true;
    return false;
}

function checkHardcodedSecretsOnLine(relPath, lines, lineNum, trimmed, tracker, issues) {
    const symName = tracker.enclosingOf(lineNum);
    for (const pat of SECRET_TOKEN_PATTERNS) {
        if (
            pat.re.test(trimmed) &&
            !/\bre\s*:\s*\//.test(trimmed) &&
            !trimmed.includes("RegExp") &&
            !hasInlineSuppression(lines, lineNum, "security_traps")
        ) {
            issues.push({
                id: mintAnchoredSourceId("security_traps", relPath, symName, `hardcoded_secret_${pat.label}`, tracker),
                detector: "security_traps",
                category: "security",
                dimension: "security",
                tier: "T2",
                confidence: "high",
                severity: "high",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `secret_L${lineNum}`,
                summary: `Hardcoded ${pat.label} detected on L${lineNum}.`,
                suggestion: `Move the secret to an environment variable or secret store and rotate the exposed credential.`,
            });
            break;
        }
    }

    const secretVarMatch =
        /\b([A-Za-z0-9_]*(?:api_?key|secret_?access_?key|secret_?key|client_?secret|access_?token|private_?key|password|passwd|auth_?token))\s*[:=]\s*["']([^"']{8,})["']/i.exec(
            trimmed,
        );
    if (
        secretVarMatch &&
        !UI_SECRET_VAR_SUFFIX_RE.test(secretVarMatch[1]) &&
        !/\b(?:os\.environ|os\.getenv|process\.env|env\.|GetSecret)/i.test(trimmed) &&
        !PLACEHOLDER_SECRET_RE.test(secretVarMatch[2].trim()) &&
        !looksLikeHumanUiString(secretVarMatch[2]) &&
        !hasInlineSuppression(lines, lineNum, "security_traps")
    ) {
        issues.push({
            id: mintAnchoredSourceId("security_traps", relPath, symName, `secret_var_${secretVarMatch[1]}`, tracker),
            detector: "security_traps",
            category: "security",
            dimension: "security",
            tier: "T2",
            confidence: "high",
            severity: "high",
            file: relPath,
            symbol: symName,
            line: lineNum,
            end_line: lineNum,
            span: `L${lineNum}-L${lineNum}`,
            identifier: `${secretVarMatch[1]}_L${lineNum}`,
            summary: `Hardcoded secret assigned to \`${secretVarMatch[1]}\` on L${lineNum}.`,
            suggestion: `Load \`${secretVarMatch[1]}\` from environment configuration or a secrets manager.`,
        });
    }
}

function pushSecurityTrapIssue(relPath, lines, lineNum, symName, anchorKey, identifier, confidence, summary, suggestion, tracker, issues) {
    if (hasInlineSuppression(lines, lineNum, "security_traps")) return;
    issues.push({
        id: mintAnchoredSourceId("security_traps", relPath, symName, anchorKey, tracker),
        detector: "security_traps",
        category: "security",
        dimension: "security",
        tier: "T2",
        confidence,
        severity: "medium",
        file: relPath,
        symbol: symName,
        line: lineNum,
        end_line: lineNum,
        span: `L${lineNum}-L${lineNum}`,
        identifier,
        summary,
        suggestion,
    });
}

function checkCryptoAndLoggingSecurityRules(relPath, lines, lineNum, symName, trimmed, codeOnly, tracker, issues) {
    if (
        /\b(?:Math\.random|random\.random|random\.randint|math\.random)\s*\(/.test(codeOnly) &&
        /\b(?:token|secret|nonce|password|salt|auth|session_?id|api_?key|csrf|[A-Za-z0-9_]*(?:token|secret|nonce|password|salt|csrf))\b/i.test(codeOnly)
    ) {
        pushSecurityTrapIssue(
            relPath, lines, lineNum, symName, `insecure_random_${codeOnly}`, `insecure_random_L${lineNum}`, "medium",
            `Non-cryptographic RNG used in a security/token context on L${lineNum}.`,
            `Use \`crypto.randomBytes\` / \`crypto.randomUUID\` (Node/JS) or \`secrets.token_hex\` (Python).`,
            tracker, issues,
        );
    }

    if (
        /\b(?:hashlib\.(?:md5|sha1)\s*\(|crypto\.createHash\s*\(\s*["'](?:md5|sha1)["']\s*\))/.test(trimmed) &&
        !/\b(?:usedforsecurity\s*=\s*False|fingerprint|etag|checksum|cache)/i.test(trimmed)
    ) {
        pushSecurityTrapIssue(
            relPath, lines, lineNum, symName, `weak_crypto_${trimmed}`, `weak_crypto_L${lineNum}`, "medium",
            `Weak cryptographic digest (\`md5\` / \`sha1\`) used on L${lineNum}.`,
            `Use \`sha256\` (or \`scrypt\`/\`argon2\` for passwords) for security-sensitive hashing.`,
            tracker, issues,
        );
    }

    if (
        /\b(?:console\.(?:log|info|debug|warn|error)|logger\.(?:info|debug|warning|error)|logging\.(?:info|debug|warning|error)|print)\s*\(/.test(codeOnly) &&
        /\b[A-Za-z0-9_]*(?:password|passwd|secret_?access_?key|secret_?key|client_?secret|api_?key|access_?token|auth_?token|private_?key|bearer_?token|secret|bearer)\b/i.test(codeOnly) &&
        !trimmed.includes("REDACTED") &&
        !trimmed.includes("***")
    ) {
        pushSecurityTrapIssue(
            relPath, lines, lineNum, symName, `sensitive_log_${codeOnly}`, `sensitive_log_L${lineNum}`, "medium",
            `Log statement on L${lineNum} may expose sensitive credential/token data.`,
            `Redact or omit secrets, passwords, and tokens before logging.`,
            tracker, issues,
        );
    }
}

export function checkUniversalSecurityRulesOnLine(relPath, lines, i, lineNum, trimmed, flags, tracker, issues) {
    if (!flags.allowSecurity || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
        return;
    }

    const symName = tracker.enclosingOf(lineNum);
    const codeOnly =
        tracker.strippedLines[i] ?? stripCodeStringsAndComments(lines[i] || trimmed, flags.isLuau, flags.isPy, relPath);

    if (flags.isPy && /\bsubprocess\.(?:run|call|check_call|check_output)\s*\(/.test(trimmed)) {
        const callWindow = lines.slice(i, Math.min(lines.length, i + 6)).join(" ");
        if (!/\btimeout\s*=/.test(callWindow)) {
            pushSecurityTrapIssue(
                relPath, lines, lineNum, symName, `subprocess_timeout_${trimmed}`, `subprocess_L${lineNum}`, "high",
                `\`subprocess\` call at L${lineNum} has no \`timeout=\` guard and can hang indefinitely.`,
                `Pass an explicit \`timeout=<seconds>\` argument to the \`subprocess\` call.`,
                tracker, issues,
            );
        }
    }

    if (flags.isRust && /\bunsafe\s*\{/.test(trimmed)) {
        const prevWindow = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
        if (!/\/\/\s*SAFETY:/i.test(prevWindow)) {
            pushSecurityTrapIssue(
                relPath, lines, lineNum, symName, `rust_unsafe_${trimmed}`, `unsafe_L${lineNum}`, "high",
                `Rust \`unsafe\` block at L${lineNum} lacks a preceding \`// SAFETY:\` invariant comment.`,
                `Document the safety invariants above L${lineNum} with a \`// SAFETY:\` comment.`,
                tracker, issues,
            );
        }
    }

    checkHardcodedSecretsOnLine(relPath, lines, lineNum, trimmed, tracker, issues);
    checkCryptoAndLoggingSecurityRules(relPath, lines, lineNum, symName, trimmed, codeOnly, tracker, issues);
}

function checkPyMutableLruCacheTraps(relPath, lines, fileSymbols, issues) {
    const mutableGlobals = new Set();
    for (const rawLine of lines) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:\{|\[|dict\(|list\(|set\()/.exec(rawLine);
        if (m) {
            const varName = m[1];
            if (!/^[A-Z0-9_]+$/.test(varName) || /(?:STATE|CACHE|STORE|REGISTRY|MUT|MAP|TABLE)/i.test(varName)) {
                mutableGlobals.add(varName);
            }
        }
    }
    if (mutableGlobals.size === 0) return;
    for (const sym of fileSymbols) {
        if (sym.kind !== "function") continue;
        const range = spanRange(sym.span);
        if (!range) continue;
        const decoWindow = lines.slice(Math.max(0, range.start - 4), range.start + 1).join("\n");
        if (!/@(?:functools\.)?(?:lru_cache|cache)\b/.test(decoWindow)) continue;
        const bodyText = lines.slice(range.start, range.end).join("\n");
        for (const gName of mutableGlobals) {
            if (new RegExp(`\\b${gName}\\b`).test(bodyText)) {
                issues.push({
                    id: mintIssueId("language_traps", relPath, `lru_cache_global_${sym.name}`),
                    detector: "language_traps",
                    category: "traps",
                    dimension: "code_quality",
                    tier: "T3",
                    confidence: "high",
                    severity: "high",
                    file: relPath,
                    line: range.start,
                    end_line: range.end,
                    span: sym.span,
                    identifier: sym.name,
                    summary: `\`@lru_cache\` function \`${sym.name}\` reads mutable module-level container \`${gName}\`, serving stale cached outputs when \`${gName}\` mutates.`,
                    suggestion: `Pass state explicitly into \`${sym.name}\`, invalidate the cache on mutation, or remove \`@lru_cache\`.`,
                });
                break;
            }
        }
    }
}

function checkLuauSymbolGetServiceTraps(relPath, lines, sym, seenGetServiceLines, tracker, issues) {
    if (sym.aliasOf || (sym.kind !== "function" && sym.kind !== "method")) return;
    const range = spanRange(sym.span);
    if (!range) return;
    const startLineTrim = (lines[range.start - 1] || "").trim();
    if (/^return\s+function\b/.test(startLineTrim)) return;
    for (let ln = range.start; ln <= range.end && ln <= lines.length; ln++) {
        if (seenGetServiceLines.has(ln)) continue;
        const codeText = tracker.strippedLines[ln - 1] ?? stripCodeStringsAndComments(lines[ln - 1] || "", true, false);
        if (!/\bgame:GetService\s*\(/.test(codeText) || hasInlineSuppression(lines, ln, "luau_quality")) continue;
        const guardWindow = lines
            .slice(Math.max(range.start - 1, ln - 6), ln)
            .map((l) => stripCodeStringsAndComments(l, true, false))
            .join("\n");
        if (/\bpcall\s*\(|\bRunService\s*:\s*Is[A-Z]\w*\s*\(|\bIS_(?:SERVER|CLIENT|STUDIO)\b/.test(guardWindow)) {
            continue;
        }
        seenGetServiceLines.add(ln);
        issues.push({
            id: mintAnchoredSourceId("luau_quality", relPath, sym.name, `service_in_fn_${codeText.trim()}`, tracker),
            detector: "luau_quality",
            category: "traps",
            dimension: "code_quality",
            tier: "T2",
            confidence: "high",
            severity: "low",
            file: relPath,
            symbol: sym.name,
            line: ln,
            end_line: ln,
            span: `L${ln}-L${ln}`,
            identifier: `GetService_L${ln}`,
            summary: `\`game:GetService(...)\` called inside ${sym.kind} \`${sym.name}\` on L${ln} instead of hoisted at module top-level.`,
            suggestion: `Hoist \`local Service = game:GetService(...)\` to the top of \`${relPath}\`.`,
        });
    }
}

export function checkLuauAndPySymbolTraps(relPath, lines, fileSymbols, flags, stateTracker, issues) {
    if (flags.isLuau && flags.allowTraps) {
        const seenGetServiceLines = new Set();
        for (const sym of fileSymbols) {
            checkLuauSymbolGetServiceTraps(relPath, lines, sym, seenGetServiceLines, stateTracker, issues);
        }
    }
    if (flags.isPy && flags.allowTraps) checkPyMutableLruCacheTraps(relPath, lines, fileSymbols, issues);
    if (flags.isReact && stateTracker.booleanStateCount >= 5 && flags.wantTraps) {
        const ln = stateTracker.firstBooleanStateLine;
        issues.push({
            id: mintIssueId("language_traps", relPath, "react_boolean_state"),
            detector: "language_traps",
            category: "traps",
            dimension: "code_quality",
            tier: "T3",
            confidence: "medium",
            severity: "medium",
            file: relPath,
            line: ln,
            end_line: ln,
            span: `L${ln}-L${ln}`,
            identifier: "boolean_state_explosion",
            summary: `Component in \`${relPath}\` declares ${stateTracker.booleanStateCount} separate boolean \`useState\` flags, creating impossible state combinations.`,
            suggestion: `Consolidate the ${stateTracker.booleanStateCount} boolean flags into a single discriminated status union or \`useReducer\`.`,
        });
    }
}

function countNetBracketDelta(line) {
    const code = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
    let delta = 0;
    for (let i = 0; i < code.length; i++) {
        const c = code[i];
        if (c === "(" || c === "[" || c === "{") delta += 1;
        else if (c === ")" || c === "]" || c === "}") delta -= 1;
    }
    return delta;
}

function isUnreachableTerminatorLine(tLine) {
    return (
        /^(?:return(?:\s+[^?:]+)?|break|continue|throw\s+.+|raise(?:\s+.+)?|error\s*\(.+\))\s*;?$/.test(tLine) &&
        !/[+,\-*/|&?:({\[]\s*$/.test(tLine) &&
        !/\b(?:if|unless|when)\b/.test(tLine)
    );
}

function findNextNonContinuationLineIdx(fnLines, startIdx, initTrim) {
    let bracketDepth = Math.max(0, countNetBracketDelta(initTrim));
    let prevTrim = initTrim;
    let nextIdx = startIdx;
    while (nextIdx < fnLines.length) {
        const nl = fnLines[nextIdx].trim();
        if (!nl || nl.startsWith("//") || nl.startsWith("#") || nl.startsWith("--") || nl.startsWith("/*") || nl.startsWith("*")) {
            nextIdx += 1;
            continue;
        }
        const prevContinues = bracketDepth > 0 || /[+,\-*/|&?:=({\[\\]$|\.\.$|\b(?:and|or)\s*$/.test(prevTrim);
        const curContinues = /^(?:\.|\?|:|&&|\|\|)/.test(nl) || (bracketDepth > 0 && /^[)\]}]/.test(nl));
        if (!prevContinues && !curContinues) break;
        bracketDepth = Math.max(0, bracketDepth + countNetBracketDelta(nl));
        prevTrim = nl;
        nextIdx += 1;
    }
    return nextIdx;
}

function checkUnreachableInFunction(relPath, lines, sym, range, fnLines, isJsTs, tracker, issues) {
    for (let idx = 1; idx < fnLines.length - 1; idx++) {
        const rawLine = fnLines[idx];
        const tLine = rawLine.trim();
        if (!tLine || tLine.startsWith("//") || tLine.startsWith("#") || tLine.startsWith("--")) continue;
        if (!isUnreachableTerminatorLine(tLine)) continue;
        const nextIdx = findNextNonContinuationLineIdx(fnLines, idx + 1, tLine);
        if (nextIdx >= fnLines.length) break;
        const termIndent = rawLine.match(/^\s*/)[0].length;
        const nextRaw = fnLines[nextIdx];
        const nextTrim = nextRaw.trim();
        const nextIndent = nextRaw.match(/^\s*/)[0].length;
        const closesBlock = /^(?:[})\]]|end\b|else\b|elseif\b|elif\b|except\b|catch\b|finally\b|case\b|default\b|when\b|#\[|@)/.test(
            nextTrim,
        );
        const isHoistedJsFunction = isJsTs && /^(?:async\s+)?function\b/.test(nextTrim);
        if (nextIndent === termIndent && termIndent > 0 && !closesBlock && !isHoistedJsFunction) {
            const absLine = range.start + nextIdx;
            if (!hasInlineSuppression(lines, absLine, "language_traps")) {
                issues.push({
                    id: mintAnchoredSourceId("language_traps", relPath, sym.name, `unreachable_${nextTrim}`, tracker),
                    detector: "language_traps",
                    category: "traps",
                    dimension: "code_quality",
                    tier: "T2",
                    confidence: "high",
                    severity: "medium",
                    file: relPath,
                    symbol: sym.name,
                    line: absLine,
                    end_line: absLine,
                    span: `L${absLine}-L${absLine}`,
                    identifier: `unreachable_L${absLine}`,
                    summary: `Unreachable statement on L${absLine} in \`${sym.name}\` after unconditional \`${tLine.split(/\s+/)[0]}\`.`,
                    suggestion: `Remove the dead code on L${absLine} or fix the preceding control-flow guard.`,
                });
            }
            break;
        }
    }
}

function ensureTrackedDictEntry(tracked, vName) {
    let entry = tracked.get(vName);
    if (!entry) {
        entry = { writes: new Map(), reads: new Map(), initLocal: false };
        tracked.set(vName, entry);
    }
    return entry;
}

function recordDictRegexMatches(tracked, t, ln, re, bucket, swapGroups = false, requireExistingVar = false) {
    let m;
    while ((m = re.exec(t)) !== null) {
        const varName = swapGroups ? m[2] : m[1];
        const keyName = swapGroups ? m[1] : m[2];
        if (requireExistingVar && !tracked.has(varName)) continue;
        const map = ensureTrackedDictEntry(tracked, varName)[bucket];
        if (!map.has(keyName)) map.set(keyName, ln);
    }
}

function collectTrackedDictKeys(range, fnLines) {
    const tracked = new Map();
    for (let idx = 0; idx < fnLines.length; idx++) {
        const ln = range.start + idx;
        const t = fnLines[idx].trim();
        if (!t || t.startsWith("//") || t.startsWith("#") || t.startsWith("--")) continue;
        const initMatch =
            /^(?:(?:local|const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:\{\s*\}|dict\(\s*\))\s*;?$/.exec(
                t,
            );
        if (initMatch) ensureTrackedDictEntry(tracked, initMatch[1]).initLocal = true;
        recordDictRegexMatches(
            tracked,
            t,
            ln,
            /\b([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*["']([A-Za-z0-9_.-]+)["']\s*\]\s*=(?!=)/g,
            "writes",
        );
        recordDictRegexMatches(
            tracked,
            t,
            ln,
            /\b([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*["']([A-Za-z0-9_.-]+)["']\s*\](?!\s*=(?!=))/g,
            "reads",
        );
        recordDictRegexMatches(
            tracked,
            t,
            ln,
            /\b([A-Za-z_][A-Za-z0-9_]*)\.get\s*\(\s*["']([A-Za-z0-9_.-]+)["']/g,
            "reads",
        );
        recordDictRegexMatches(
            tracked,
            t,
            ln,
            /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?:=[^=]|\())/g,
            "reads",
            false,
            true,
        );
        const destructMatch = /^(?:const|let|var|local)\s*\{([^}]+)\}\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\b/.exec(t);
        if (destructMatch && tracked.has(destructMatch[2])) {
            const td = ensureTrackedDictEntry(tracked, destructMatch[2]);
            for (const rawKey of destructMatch[1].split(",")) {
                const key = rawKey.split(":")[0].split("=")[0].trim();
                if (key && !td.reads.has(key)) td.reads.set(key, ln);
            }
        }
        recordDictRegexMatches(
            tracked,
            t,
            ln,
            /["']([A-Za-z0-9_.-]+)["']\s+(?:not\s+)?in\s+([A-Za-z_][A-Za-z0-9_]*)\b/g,
            "reads",
            true,
        );
    }
    return tracked;
}

function reportDictKeyIssuesForVar(relPath, lines, sym, varName, td, escapes, tracker, issues) {
    for (const [rKey, rLine] of td.reads.entries()) {
        if (td.writes.has(rKey)) continue;
        const nearMatch = [...td.writes.keys()].find(
            (wKey) => wKey.length >= 4 && rKey.length >= 4 && levenshtein(rKey, wKey) > 0 && levenshtein(rKey, wKey) <= 2,
        );
        if (nearMatch && !hasInlineSuppression(lines, rLine, "dict_keys")) {
            issues.push({
                id: mintAnchoredSourceId("dict_keys", relPath, sym.name, `drift_${varName}_${rKey}`, tracker),
                detector: "dict_keys",
                category: "types",
                dimension: "code_quality",
                tier: "T3",
                confidence: "high",
                severity: "high",
                file: relPath,
                symbol: sym.name,
                line: rLine,
                end_line: rLine,
                span: `L${rLine}-L${rLine}`,
                identifier: `drift:${varName}.${rKey}`,
                summary: `Dict/table key schema drift in \`${sym.name}\`: reads \`${varName}["${rKey}"]\` on L${rLine}, which was never written (did you mean \`"${nearMatch}"\`?).`,
                suggestion: `Align the key name on L${rLine} with \`"${nearMatch}"\` or define a typed struct/interface.`,
            });
        }
    }
    if (escapes) return;
    for (const [wKey, wLine] of td.writes.entries()) {
        if (!td.reads.has(wKey) && !hasInlineSuppression(lines, wLine, "dict_keys")) {
            issues.push({
                id: mintAnchoredSourceId("dict_keys", relPath, sym.name, `dead_write_${varName}_${wKey}`, tracker),
                detector: "dict_keys",
                category: "types",
                dimension: "code_quality",
                tier: "T3",
                confidence: "medium",
                severity: "medium",
                file: relPath,
                symbol: sym.name,
                line: wLine,
                end_line: wLine,
                span: `L${wLine}-L${wLine}`,
                identifier: `dead_write:${varName}.${wKey}`,
                summary: `Dead dict/table write in \`${sym.name}\`: \`${varName}["${wKey}"]\` is written on L${wLine} but never read before \`${varName}\` goes out of scope.`,
                suggestion: `Remove the unused \`${varName}["${wKey}"]\` write or read the key where intended.`,
            });
        }
    }
}

function doesDictVarEscape(strippedFnText, varName) {
    const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const directEscapeRe = new RegExp(
        `(?:\\breturn\\b[^;\\n]*\\b${esc}\\b(?!\\s*[\\[.])|\\.\\.\\.${esc}\\b|\\bfor\\b[^\\n]*\\b${esc}\\b|[=:,\\[]\\s*\\b${esc}\\b(?!\\s*[\\[.])|[{,]\\s*\\b${esc}\\b\\s*[,}])`,
    );
    if (directEscapeRe.test(strippedFnText)) return true;

    const identRe = new RegExp(`(?<![A-Za-z0-9_$.])\\b${esc}\\b(?!\\s*[\\[.])`, "g");
    let m;
    while ((m = identRe.exec(strippedFnText)) !== null) {
        let parenDepth = 0;
        for (let k = m.index - 1; k >= 0; k--) {
            const ch = strippedFnText[k];
            if (ch === ")") parenDepth += 1;
            else if (ch === "(") {
                if (parenDepth === 0) {
                    const beforeParen = strippedFnText.slice(Math.max(0, k - 40), k);
                    if (/[A-Za-z0-9_.\]]\s*$/.test(beforeParen)) return true;
                    break;
                }
                parenDepth -= 1;
            }
        }
    }
    return false;
}

function checkDictKeysInFunction(relPath, lines, sym, range, fnLines, strippedFnLines, potentials, tracker, issues) {
    potentials.dict_keys += 1;
    const tracked = collectTrackedDictKeys(range, fnLines);
    const fullFnText = strippedFnLines.join("\n");
    for (const [varName, td] of tracked.entries()) {
        if (!td.initLocal || td.writes.size < 2 || td.reads.size < 1) continue;
        reportDictKeyIssuesForVar(relPath, lines, sym, varName, td, doesDictVarEscape(fullFnText, varName), tracker, issues);
    }
}

function checkAsyncFunctionMissingAwait(relPath, lines, sym, range, fnLines, issues) {
    if (sym.exported || range.end - range.start < 2) return;
    if (!/\basync\s+(?:function\b|[A-Za-z0-9_$]+\s*\()/.test(fnLines[0] || "")) return;
    const bodyJoined = fnLines.slice(1).join("\n");
    if (/\b(?:await|Promise|import\s*\(|throw\s+new\s+Error)\b/.test(bodyJoined)) return;
    if (hasInlineSuppression(lines, range.start, "language_traps")) return;
    issues.push({
        id: mintIssueId("language_traps", relPath, `async_no_await_${sym.name}`),
        detector: "language_traps",
        category: "traps",
        dimension: "code_quality",
        tier: "T2",
        confidence: "medium",
        severity: "low",
        file: relPath,
        line: range.start,
        end_line: range.end,
        span: sym.span,
        identifier: sym.name,
        summary: `\`async\` ${sym.kind} \`${sym.name}\` contains no \`await\` expression and wraps its return value in an unnecessary Promise.`,
        suggestion: `Remove the \`async\` keyword from \`${sym.name}\` or \`await\` the intended asynchronous operation.`,
    });
}

export function checkFunctionScopedTrapsAndDictKeys(relPath, lines, fileSymbols, flags, potentials, tracker, issues) {
    if (!flags.allowTraps && !flags.allowTypes) return;
    for (const sym of fileSymbols) {
        if (sym.kind !== "function" && sym.kind !== "method") continue;
        const range = spanRange(sym.span);
        if (!range || range.end <= range.start) continue;
        const fnLines = lines.slice(range.start - 1, range.end);
        const strippedFnLines = tracker.strippedLines.slice(range.start - 1, range.end);
        if (flags.allowTraps && flags.isJsTs) checkAsyncFunctionMissingAwait(relPath, lines, sym, range, fnLines, issues);
        if (flags.allowTraps) checkUnreachableInFunction(relPath, lines, sym, range, fnLines, flags.isJsTs, tracker, issues);
        if (flags.allowTypes && (flags.isPy || flags.isJsTs || flags.isLuau)) {
            checkDictKeysInFunction(relPath, lines, sym, range, fnLines, strippedFnLines, potentials, tracker, issues);
        }
    }
}
