#!/bin/sh
set -u

if [ $# -eq 0 ]; then
  printf '%s\n' "[plexer-hook] ERROR: missing script path" >&2
  exit 2
fi

script_path="$1"
event="${2:-hook}"

if [ "${PLEXER_DISABLE_HOOKS:-}" = "1" ]; then
  case "$event" in
    agy-pre-tool|agy-stop|agy-post-cascade-response)
      printf '%s\n' '{"decision":"allow"}'
      ;;
    *)
      printf '{}\n'
      ;;
  esac
  exit 0
fi

has_payload=0
payload=""
if [ "$event" = "agy-pre-tool" ] && [ -z "${PLEXER_TEST_STDIN+x}" ] && command -v jq >/dev/null 2>&1; then
  payload=$(cat)
  has_payload=1
  fast=$(printf '%s' "$payload" | jq -er '
    ((.toolCall.name // .tool_name // .toolName // "") | sub("^\\s+"; "") | sub("\\s+$"; "")) as $t |
    if $t == "" then
      "delegate"
    elif ($t | test("^(?:read_file|view_file|Read|read|run_command|Bash|run_shell_command|grep_search|Grep|find_by_name|Glob)$"; "i") | not) then
      "allow"
    elif ($t | test("^(?:run_command|Bash|run_shell_command)$"; "i")) then
      (.toolCall.args // .tool_input // .args // {}) as $a |
      ($a.CommandLine // $a.command // "") as $c |
      if ($c | type == "string") and (($c | test("(?:^|[\\s;/\\\\\"\u0027`])(?:plexer|cat|head|tail|sed|nl|e?grep|fgrep|rg|find)\\b|\\bgit\\s+(?:grep|diff|log)\\b")) | not) then
        "allow"
      else
        "delegate"
      end
    else
      "delegate"
    end
  ' 2>/dev/null) || fast="delegate"
  if [ "$fast" = "allow" ]; then
    printf '%s\n' '{"decision":"allow"}'
    exit 0
  fi
fi

# Portable zero-Node fast IPC path to live `plexerd` when `socat` and `jq` are available.
# Falls back to Node (`plexer-hook-client.cjs`) if daemon needs spawning, restarts, or on any error.
if [ "${PLEXER_NO_DAEMON:-}" != "1" ] && [ "${PLEXER_NO_SOCAT:-}" != "1" ] && [ -z "${PLEXER_TEST_STDIN+x}" ] && [ -z "${AGENT_HOOK_NODE:-}" ] \
   && command -v socat >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
  case "$script_path" in
    *plexer-hook-client.cjs)
      if [ -n "${PLEXER_DAEMON_SOCK:-}" ]; then
        sock_path="$PLEXER_DAEMON_SOCK"
      elif [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -d "$XDG_RUNTIME_DIR" ] && [ -w "$XDG_RUNTIME_DIR" ]; then
        sock_path="$XDG_RUNTIME_DIR/plexer-daemon.sock"
      else
        sock_path="${HOME:-/tmp}/.cache/plexer/daemon.sock"
      fi

      if [ -S "$sock_path" ]; then
        if [ "$has_payload" -eq 0 ]; then
          payload=$(cat)
          has_payload=1
        fi
        script_dir=$(CDPATH= cd -- "$(dirname -- "$script_path")" 2>/dev/null && pwd -P)
        pkg_root=$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd -P)
        pkg_ver=""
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

        # Preserve repo `.agents/hooks.json` deduplication for plugin-mounted Antigravity hooks
        dedupe_skip=0
        case "$event:$script_path:$script_dir" in
          agy-*:*/.gemini/config/plugins/*)
            if [ -n "${ANTIGRAVITY_PROJECT_DIR:-}" ]; then
              proj_hint="$ANTIGRAVITY_PROJECT_DIR"
            else
              proj_hint=""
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
            fi
            if [ -n "$proj_hint" ] && [ -f "$proj_hint/.agents/hooks.json" ] && grep -q 'plexer' "$proj_hint/.agents/hooks.json" 2>/dev/null; then
              dedupe_skip=1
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

        case "$event" in
          agy-pre-invocation|user-prompt-submit|gemini-before-agent|cursor-before-submit) rpc_sec="12" ;;
          *) rpc_sec="7.5" ;;
        esac

        req_json=$(printf '%s' "$payload" | jq -c \
          --arg event "$event" \
          --arg ver "$pkg_ver" \
          --arg pluginRoot "${PLUGIN_ROOT:-$pkg_root}" \
          --arg callerCwd "$(pwd)" \
          '
          {
            id: 1,
            type: "hook",
            close: true,
            event: $event,
            version: $ver,
            input: (if type == "object" then . else {} end),
            envFlags: ({
              pluginRoot: $pluginRoot,
              callerCwd: $callerCwd,
              disableHooks: (if $ENV.PLEXER_DISABLE_HOOKS == "1" then true else null end),
              enableBenchHooks: (if $ENV.PLEXER_ENABLE_BENCH_HOOKS == "1" then true elif $ENV.PLEXER_ENABLE_BENCH_HOOKS == "0" then false else null end),
              antigravityAgent: (if $ENV.ANTIGRAVITY_AGENT == "1" then true elif $ENV.ANTIGRAVITY_AGENT == "0" then false else null end),
              enableUserMarkdown: (if $ENV.PLEXER_AGY_USER_MARKDOWN == "1" then true elif $ENV.PLEXER_AGY_USER_MARKDOWN == "0" then false else null end),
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
          }
          ' 2>/dev/null || true)

        if [ -n "$req_json" ]; then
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
        fi
      fi
      ;;
  esac
fi

if [ -n "${AGENT_HOOK_NODE:-}" ]; then
  if [ -x "$AGENT_HOOK_NODE" ]; then
    if [ "$has_payload" -eq 1 ]; then
      printf '%s' "$payload" | "$AGENT_HOOK_NODE" "$@"
      exit $?
    else
      exec "$AGENT_HOOK_NODE" "$@"
    fi
  fi
  node_bin="$AGENT_HOOK_NODE"
  explicit_override=1
  used_agent_node=0
elif [ -x "${XDG_DATA_HOME:-$HOME/.local/share}/agent-node/current/bin/node" ]; then
  agent_node="${XDG_DATA_HOME:-$HOME/.local/share}/agent-node/current/bin/node"
  if [ "$has_payload" -eq 1 ]; then
    printf '%s' "$payload" | "$agent_node" "$@"
    exit $?
  else
    exec "$agent_node" "$@"
  fi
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
