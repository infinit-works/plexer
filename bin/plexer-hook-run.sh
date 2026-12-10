#!/bin/sh
set -u

fallback_allow() {
  case "${1:-hook}" in
    agy-pre-tool|agy-stop|agy-post-cascade-response) printf '%s\n' '{"decision":"allow"}' ;;
    *) printf '{}\n' ;;
  esac
}

event="${2:-hook}"
if [ "${PLEXER_DISABLED:-}" = "1" ] || [ "${PLEXER_DISABLE_HOOKS:-}" = "1" ]; then
  fallback_allow "$event"
  exit 0
fi

if [ $# -eq 0 ]; then
  printf '%s\n' "[plexer-hook] ERROR: missing script path" >&2
  exit 2
fi

if [ -n "${AGENT_HOOK_NODE:-}" ]; then
  node_bin="$AGENT_HOOK_NODE"
else
  node_bin="node"
  case "$1" in
    *plexer-hook-client.cjs)
      shim_bin="${XDG_CACHE_HOME:-${HOME:+$HOME/.cache}}/plexer/bin/plexer-shim"
      if [ "${PLEXER_HOOK_NO_SHIM:-}" != "1" ] && [ -x "$shim_bin" ]; then
        _hook_pkg_root="${PLEXER_PKG_ROOT:-$(CDPATH= cd -- "$(dirname -- "$1")/.." 2>/dev/null && pwd -P || true)}"
        PLEXER_PKG_ROOT="$_hook_pkg_root" "$shim_bin" --hook "$event" "$1"
        rc=$?
        if [ "$rc" -eq 0 ]; then exit 0; fi
        if [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then
          printf '%s\n' "[plexer-hook] warning: node runtime failed to launch (exit $rc); failing open for $event" >&2
          fallback_allow "$event"; exit 0
        fi
        if [ "$rc" -ne 125 ]; then exit "$rc"; fi
      fi
      if [ "${PLEXER_HOOK_NO_BUN:-}" != "1" ]; then
        bun_bin="$(command -v bun 2>/dev/null || true)"
        if [ -n "$bun_bin" ] && [ -x "$bun_bin" ]; then
          "$bun_bin" "$@"; rc=$?
          if [ "$rc" -ne 126 ] && [ "$rc" -ne 127 ]; then exit "$rc"; fi
        fi
      fi
      ;;
  esac
fi

resolved="$(command -v "$node_bin" 2>/dev/null || true)"
if [ -n "$resolved" ]; then "$resolved" "$@"; rc=$?; else rc=127; fi
if [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then
  printf '%s\n' "[plexer-hook] warning: node runtime failed to launch (exit $rc); failing open for $event" >&2
  fallback_allow "$event"; exit 0
fi
exit "$rc"
