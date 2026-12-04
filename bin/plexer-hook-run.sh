#!/bin/sh
set -u

if [ "${PLEXER_DISABLED:-}" = "1" ] || [ "${PLEXER_DISABLE_HOOKS:-}" = "1" ]; then
  case "${2:-hook}" in
    agy-pre-tool|agy-stop|agy-post-cascade-response)
      printf '%s\n' '{"decision":"allow"}'
      ;;
    *)
      printf '{}\n'
      ;;
  esac
  exit 0
fi

if [ $# -eq 0 ]; then
  printf '%s\n' "[plexer-hook] ERROR: missing script path" >&2
  exit 2
fi

script_path="$1"
event="${2:-hook}"

has_payload=0
payload=""

is_fast_event=0
case "$event" in
  agy-pre-tool|pre-tool-use|claude-pre-tool|codex-pre-tool|gemini-before-tool|agy-post-tool|post-tool-use|post-tool|codex-post-tool|gemini-after-tool)
    is_fast_event=1
    ;;
esac

# Determine whether zero-Node socat IPC to live `plexerd` is available.
can_socat=0
sock_path=""
script_dir=""
pkg_root=""
pkg_ver=""
if [ "${PLEXER_NO_DAEMON:-}" != "1" ] && [ "${PLEXER_NO_SOCAT:-}" != "1" ] && [ -z "${PLEXER_TEST_STDIN+x}" ] && [ -z "${AGENT_HOOK_NODE:-}" ] \
   && command -v socat >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
  is_socat_script=0
  case "$script_path" in
    *plexer-hook-client.cjs)
      is_socat_script=1
      script_dir=$(CDPATH= cd -- "$(dirname -- "$script_path")" 2>/dev/null && pwd -P)
      pkg_root=$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd -P)
      ;;
    *plexer-hooks.cjs)
      _home_norm=$(CDPATH= cd -- "${HOME:-/}" 2>/dev/null && pwd -P)
      case "$script_path" in
        "$_home_norm/.claude/helpers/"*|"$_home_norm/.gemini/hooks/plexer/"*|"$_home_norm/.codex/hooks/plexer/"*)
          is_socat_script=0
          ;;
        *)
          is_socat_script=1
          script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd -P)
          pkg_root=$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd -P)
          ;;
      esac
      ;;
  esac
  if [ "$is_socat_script" -eq 1 ]; then
    if [ -n "${PLEXER_DAEMON_SOCK:-}" ]; then
      sock_path="$PLEXER_DAEMON_SOCK"
    elif [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -d "$XDG_RUNTIME_DIR" ] && [ -w "$XDG_RUNTIME_DIR" ]; then
      sock_path="$XDG_RUNTIME_DIR/plexer-daemon.sock"
    else
      sock_path="${HOME:-/tmp}/.cache/plexer/daemon.sock"
    fi
    if [ -S "$sock_path" ]; then
      can_socat=1
      if [ -f "$pkg_root/package.json" ]; then
        while IFS= read -r _line; do
          case "$_line" in
            *'"version"'*)
              _v=${_line#*'"version"'}
              _v=${_v#*'"'}
              pkg_ver=${_v%%'"'*}
              break
              ;;
          esac
        done < "$pkg_root/package.json"
      fi
    fi
  fi
fi

# Single fused `jq` pass: evaluates fast-bypass for PreToolUse/PostToolUse across AGY, Claude,
# Codex, and Gemini, AND constructs the `plexerd` RPC envelope in one fork when delegating.
if [ -z "${PLEXER_TEST_STDIN+x}" ] && command -v jq >/dev/null 2>&1 && { [ "$is_fast_event" -eq 1 ] || [ "$can_socat" -eq 1 ]; }; then
  payload=$(cat)
  has_payload=1

  # Preserve repo `.agents/hooks.json` deduplication for plugin-mounted Antigravity hooks
  # (walk parent directories up to depth 25, stopping at $HOME or filesystem root).
  dedupe_skip=0
  if [ -z "$script_dir" ]; then
    script_dir=$(CDPATH= cd -- "$(dirname -- "$script_path")" 2>/dev/null && pwd -P || printf '')
  fi
  case "$event:$script_path:$script_dir" in
    agy-*:*/.gemini/config/plugins/*)
      proj_hint=""
      if [ -n "${ANTIGRAVITY_PROJECT_DIR:-}" ]; then
        proj_hint="$ANTIGRAVITY_PROJECT_DIR"
      else
        case "$payload" in
          *'"workspacePaths"'*)
            _wp=${payload#*'"workspacePaths"'}
            _wp=${_wp#*'['}
            case "$_wp" in
              *'"'*)
                _wp=${_wp#*'"'}
                proj_hint=${_wp%%'"'*}
                ;;
            esac
            ;;
        esac
        if [ -z "$proj_hint" ]; then
          case "$payload" in
            *'"cwd"'*)
              _cw=${payload#*'"cwd"'}
              _cw=${_cw#*':'}
              case "$_cw" in
                *'"'*)
                  _cw=${_cw#*'"'}
                  proj_hint=${_cw%%'"'*}
                  ;;
              esac
              ;;
          esac
        fi
      fi
      if [ -n "$proj_hint" ]; then
        _home_dir=$(CDPATH= cd -- "${HOME:-/}" 2>/dev/null && pwd -P || printf '%s' "${HOME:-/}")
        _cur=$(CDPATH= cd -- "$proj_hint" 2>/dev/null && pwd -P || printf '%s' "$proj_hint")
        _depth=0
        while [ "$_depth" -lt 25 ] && [ -n "$_cur" ] && [ "$_cur" != "$_home_dir" ]; do
          if [ -f "$_cur/.agents/hooks.json" ] && grep -q 'plexer' "$_cur/.agents/hooks.json" 2>/dev/null; then
            dedupe_skip=1
            break
          fi
          _parent=$(dirname -- "$_cur")
          if [ "$_parent" = "$_cur" ]; then
            break
          fi
          _cur="$_parent"
          _depth=$((_depth + 1))
        done
      fi
      ;;
  esac

  if [ "$dedupe_skip" -eq 1 ]; then
    case "$event" in
      agy-pre-tool|agy-stop|agy-post-cascade-response) printf '%s\n' '{"decision":"allow"}' ;;
      *) printf '{}\n' ;;
    esac
    exit 0
  fi

  jq_out=$(printf '%s' "$payload" | jq -rc \
    --arg event "$event" \
    --arg ver "$pkg_ver" \
    --arg pluginRoot "${PLUGIN_ROOT:-$pkg_root}" \
    --arg callerCwd "$(pwd)" \
    --argjson wantReq "$can_socat" \
    '
    def norm_cmd($a):
      ($a.CommandLine // $a.command // "") |
      if type == "string" then .
      elif type == "array" then
        (if length == 3 and (.[1] | type == "string") and (.[1] | test("^-[a-z]*c$"; "i")) then (.[2] // "") else (map(tostring) | join(" ")) end)
      else "" end;
    def fast_decision:
      ((.toolCall.name // .tool_name // .toolName // "") | sub("^\\s+"; "") | sub("\\s+$"; "")) as $t |
      if ($event == "agy-pre-tool" or $event == "pre-tool-use" or $event == "claude-pre-tool" or $event == "codex-pre-tool" or $event == "gemini-before-tool") then
        if $t == "" then
          "delegate"
        elif ($t | test("^(?:read_file|view_file|Read|read|run_command|Bash|run_shell_command|shell|grep_search|Grep|find_by_name|Glob)$"; "i") | not) then
          (if $event == "agy-pre-tool" then "allow" else "noop" end)
        elif ($t | test("^(?:run_command|Bash|run_shell_command|shell)$"; "i")) then
          (.toolCall.args // .tool_input // .args // {}) as $a |
          norm_cmd($a) as $c |
          if ($c | type == "string") and ($c | test("(?:^|[\\s;/\\\\\"\u0027`])plexer\\b")) then
            "delegate"
          elif ($a.IsDaemon // false) == true then
            (if $event == "agy-pre-tool" then "allow" else "noop" end)
          elif ($c | type == "string") and (($c | test("(?:^|[\\s;/\\\\\"\u0027`])(?:plexer|cat|head|tail|sed|nl|e?grep|fgrep|rg|find|fd|tree|node|npm|pnpm|yarn|bun|npx|pytest|python3?|vitest|jest|go|cargo|tsc|eslint|biome|ruff|mypy|pyright|selene|luau-lsp|luau|lune|stylua|flake8|studio|gh|perl|ruby|tee|awk|set|make|cmake|mvn|gradle|dotnet|uv|poetry|docker|kubectl|terraform)\\b|\\bgit\\s+(?:-C\\s+\\S+\\s+)?(?:grep|diff|log|show|blame)\\b|>{1,2}|\\n"; "i")) | not) then
            (if $event == "agy-pre-tool" then "allow" else "noop" end)
          else
            "delegate"
          end
        else
          "delegate"
        end
      elif ($event == "agy-post-tool" or $event == "post-tool-use" or $event == "post-tool" or $event == "codex-post-tool" or $event == "gemini-after-tool") then
        if ($t | test("^(?:run_command|Bash|run_shell_command|shell)$"; "i")) then
          (.toolCall.args // .tool_input // .args // {}) as $a |
          norm_cmd($a) as $c |
          if ($c | type == "string") and (($c | test("\\bgit\\s+(?:checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash\\s+(?:pop|apply))\\b|(?:^|[\\s;/\\\\\"\u0027`])(?:sed|perl)\\s+-i|\\b(?:python3?|node)\\s+-[ce]\\b|\\b(?:tee|mv|rm|cp)\\s+|>{1,2}|\\b(?:plexer\\s+exec|node\\s+--test|npm\\s+(?:run\\s+)?(?:test|build|lint|typecheck|check|install|ci)|pnpm\\s+(?:test|build|lint|install)|yarn\\s+(?:test|build|lint)|bun\\s+test|pytest|python3?\\s+-m\\s+(?:pytest|unittest)|vitest|jest|mocha|ava|go\\s+(?:test|build|vet)|cargo\\s+(?:test|check|clippy|build)|tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|selene|stylua|luau-lsp|lune|studio\\s+run|make|cmake|mvn|gradle|dotnet)\\b"; "i")) | not) then
            "noop"
          else
            "delegate"
          end
        else
          "delegate"
        end
      else
        "delegate"
      end;
    fast_decision as $d |
    if $d == "allow" then
      "ALLOW"
    elif $d == "noop" then
      "NOOP"
    elif $wantReq == 1 then
      "REQ " + ({
        id: 1,
        type: "hook",
        close: true,
        event: $event,
        version: $ver,
        input: (if type == "object" then . else {} end),
        envFlags: ({
          pluginRoot: $pluginRoot,
          callerCwd: $callerCwd,
          disableHooks: (if $ENV.PLEXER_DISABLE_HOOKS == "1" or $ENV.PLEXER_DISABLED == "1" then true else null end),
          enableBenchHooks: (if $ENV.PLEXER_ENABLE_BENCH_HOOKS == "1" then true elif $ENV.PLEXER_ENABLE_BENCH_HOOKS == "0" then false else null end),
          antigravityAgent: (if $ENV.ANTIGRAVITY_AGENT == "1" then true elif $ENV.ANTIGRAVITY_AGENT == "0" then false else null end),
          enableUserMarkdown: (if $ENV.PLEXER_AGY_USER_MARKDOWN == "1" then true elif $ENV.PLEXER_AGY_USER_MARKDOWN == "0" then false else null end),
          noExecCompress: (if $ENV.PLEXER_NO_EXEC_COMPRESS == "1" then true else null end),
          noSyntaxGuard: (if $ENV.PLEXER_NO_SYNTAX_GUARD == "1" then true else null end),
          noCompactGuard: (if $ENV.PLEXER_NO_COMPACT_GUARD == "1" then true else null end),
          noDossier: (if $ENV.PLEXER_NO_DOSSIER == "1" then true else null end),
          noTurn2Starvation: (if $ENV.PLEXER_NO_TURN2_STARVATION == "1" then true else null end),
          noAntiDoublePay: (if $ENV.PLEXER_NO_ANTI_DOUBLE_PAY == "1" then true else null end),
          noExecCache: (if $ENV.PLEXER_NO_EXEC_CACHE == "1" then true else null end),
          terse: (if $ENV.PLEXER_NO_TERSE == "1" then false elif $ENV.PLEXER_TERSE == "1" then true elif $ENV.PLEXER_TERSE == "0" then false else null end),
          execMaxBytes: (if ($ENV.PLEXER_EXEC_MAX_BYTES // "") != "" then ($ENV.PLEXER_EXEC_MAX_BYTES | tonumber? // null) else null end),
          compactWarnTokens: (if ($ENV.PLEXER_COMPACT_WARN_TOKENS // "") != "" then ($ENV.PLEXER_COMPACT_WARN_TOKENS | tonumber? // null) else null end),
          claudeProjectDir: ($ENV.CLAUDE_PROJECT_DIR // null),
          codexProjectDir: ($ENV.CODEX_PROJECT_DIR // null),
          geminiProjectDir: ($ENV.GEMINI_PROJECT_DIR // null),
          antigravityProjectDir: ($ENV.ANTIGRAVITY_PROJECT_DIR // null),
          cursorProjectDir: ($ENV.CURSOR_PROJECT_DIR // null),
          plexerSessionId: ($ENV.PLEXER_SESSION_ID // null),
          antigravityConversationId: ($ENV.ANTIGRAVITY_CONVERSATION_ID // null),
          claudeSessionId: ($ENV.CLAUDE_SESSION_ID // null),
          cursorTraceId: ($ENV.CURSOR_TRACE_ID // null)
        } | with_entries(select(.value != null and .value != "")))
      } | tojson)
    else
      "DELEGATE"
    end
    ' 2>/dev/null || true)

  case "$jq_out" in
    ALLOW)
      printf '%s\n' '{"decision":"allow"}'
      exit 0
      ;;
    NOOP)
      printf '{}\n'
      exit 0
      ;;
    "REQ "*)
      req_json=${jq_out#REQ }
      case "$event" in
        agy-pre-invocation|user-prompt-submit|prompt|gemini-before-agent|cursor-before-submit) rpc_sec="12" ;;
        *) rpc_sec="7.5" ;;
      esac
      resp_line=$(printf '%s\n' "$req_json" | socat -t "$rpc_sec" -T "$rpc_sec" STDIO "UNIX-CONNECT:$sock_path" 2>/dev/null | head -n 1 || true)
      if [ -n "$resp_line" ]; then
        fast_out=$(printf '%s' "$resp_line" | jq -er --arg ver "$pkg_ver" '
          if .ok == true and (.restartRequired != true) and ($ver == "" or (.version // "") == "" or .version == $ver) then
            (.stdout // "")
          else
            error("fallback")
          end
        ' 2>/dev/null)
        if [ $? -eq 0 ]; then
          if [ -n "$fast_out" ]; then
            printf '%s\n' "$fast_out"
          else
            case "$event" in
              agy-pre-tool|agy-stop|agy-post-cascade-response) printf '%s\n' '{"decision":"allow"}' ;;
              *) printf '{}\n' ;;
            esac
          fi
          exit 0
        fi
      fi
      ;;
  esac
fi

if [ -n "${AGENT_HOOK_NODE:-}" ]; then
  node_bin="$AGENT_HOOK_NODE"
  explicit_override=1
  used_agent_node=0
elif [ -x "${XDG_DATA_HOME:-$HOME/.local/share}/agent-node/current/bin/node" ]; then
  node_bin="${XDG_DATA_HOME:-$HOME/.local/share}/agent-node/current/bin/node"
  explicit_override=0
  used_agent_node=1
else
  node_bin="node"
  explicit_override=0
  used_agent_node=0
fi

resolved="$(command -v "$node_bin" 2>/dev/null || true)"
if [ -n "$resolved" ]; then
  if [ "$has_payload" -eq 1 ]; then
    printf '%s' "$payload" | "$resolved" "$@"
  else
    "$resolved" "$@"
  fi
  rc=$?
else
  rc=127
fi

if [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then
  if [ "$explicit_override" -eq 0 ] && [ "$used_agent_node" -eq 1 ]; then
    sys_node="$(command -v node 2>/dev/null || true)"
    if [ -n "$sys_node" ] && [ "$sys_node" != "$resolved" ]; then
      if [ "$has_payload" -eq 1 ]; then
        printf '%s' "$payload" | "$sys_node" "$@"
      else
        "$sys_node" "$@"
      fi
      rc=$?
    fi
  fi
  if [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then
    printf '%s\n' "[plexer-hook] warning: node runtime failed to launch (exit $rc); failing open for $event" >&2
    case "$event" in
      agy-pre-tool|agy-stop|agy-post-cascade-response)
        printf '%s\n' '{"decision":"allow"}'
        ;;
      *)
        printf '%s\n' '{}'
        ;;
    esac
    exit 0
  fi
fi

exit "$rc"
