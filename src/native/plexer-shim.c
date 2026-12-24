/*
 * plexer-shim.c — Tiny zero-dependency C99 POSIX Unix-socket shim for Plexer.
 *
 * Accelerates Plexer CLI read-fast commands and coding-host hook RPCs against
 * a running `plexerd` daemon with 100% transparent Node.js fallback and
 * lossless stdin preservation.
 *
 * Strictly standard C99 + POSIX headers only.
 * Compiles cleanly with: cc -O2 -std=c99 -Wall -Wextra -Werror
 */

#ifndef _XOPEN_SOURCE
#define _XOPEN_SOURCE 700
#endif
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#endif

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <regex.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

#define STDIN_RPC_MAX_BYTES   (1536U * 1024U)       /* 1.5 MiB */
#define RPC_RESP_MAX_BYTES    (32U * 1024U * 1024U) /* 32 MiB */
#define JSON_MAX_DEPTH        128

#define CLI_CONNECT_TIMEOUT_MS   120
#define CLI_RPC_TIMEOUT_MS       15000
#define CLI_HEALTH_TIMEOUT_MS    30000
#define CLI_BATCH_TIMEOUT_MS     60000
#define HOOK_CONNECT_TIMEOUT_MS    120
#define HOOK_RPC_TIMEOUT_MS        7500
#define HOOK_TURN0_RPC_TIMEOUT_MS  12000
#define STDIN_POLL_TIMEOUT_MS      5000
#define MAX_UNIX_SOCK_BYTES        103U
#define TOKEN_MAX_BYTES            256U
#define WRITE_FD_TIMEOUT_MS        5000
#define REGEX_CACHE_MAX            16U

/* ------------------------------------------------------------------------- */
/* Growable byte buffer                                                      */
/* ------------------------------------------------------------------------- */

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} Buf;

static void buf_init(Buf *b) {
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static void buf_free(Buf *b) {
    free(b->data);
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static bool buf_reserve(Buf *b, size_t extra) {
    if (extra > SIZE_MAX - b->len - 1) return false;
    size_t need = b->len + extra + 1;
    if (need <= b->cap) return true;
    size_t ncap = b->cap ? b->cap : 256;
    while (ncap < need) {
        if (ncap > SIZE_MAX / 2) { ncap = need; break; }
        ncap *= 2;
    }
    char *p = (char *)realloc(b->data, ncap);
    if (!p) return false;
    b->data = p;
    b->cap = ncap;
    return true;
}

static bool buf_append(Buf *b, const void *src, size_t n) {
    if (n == 0) {
        if (!b->data) {
            if (!buf_reserve(b, 0)) return false;
            b->data[0] = '\0';
        }
        return true;
    }
    if (!buf_reserve(b, n)) return false;
    memcpy(b->data + b->len, src, n);
    b->len += n;
    b->data[b->len] = '\0';
    return true;
}

static bool buf_append_str(Buf *b, const char *s) {
    return buf_append(b, s, strlen(s));
}

static bool buf_append_char(Buf *b, char c) {
    return buf_append(b, &c, 1);
}

static bool buf_append_ll(Buf *b, long long v) {
    char tmp[32];
    int n = snprintf(tmp, sizeof(tmp), "%lld", v);
    if (n < 0 || (size_t)n >= sizeof(tmp)) return false;
    return buf_append(b, tmp, (size_t)n);
}

static bool buf_append_json_str_n(Buf *b, const char *s, size_t n) {
    static const char hex[] = "0123456789abcdef";
    if (!buf_append_char(b, '"')) return false;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
            case '"':  if (!buf_append(b, "\\\"", 2)) return false; break;
            case '\\': if (!buf_append(b, "\\\\", 2)) return false; break;
            case '\b': if (!buf_append(b, "\\b", 2))  return false; break;
            case '\f': if (!buf_append(b, "\\f", 2))  return false; break;
            case '\n': if (!buf_append(b, "\\n", 2))  return false; break;
            case '\r': if (!buf_append(b, "\\r", 2))  return false; break;
            case '\t': if (!buf_append(b, "\\t", 2))  return false; break;
            default:
                if (c < 0x20) {
                    char esc[6] = { '\\', 'u', '0', '0', hex[(c >> 4) & 0xF], hex[c & 0xF] };
                    if (!buf_append(b, esc, 6)) return false;
                } else {
                    if (!buf_append_char(b, (char)c)) return false;
                }
                break;
        }
    }
    return buf_append_char(b, '"');
}

static bool buf_append_json_str(Buf *b, const char *s) {
    return buf_append_json_str_n(b, s, strlen(s));
}

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

static bool env_eq(const char *name, const char *val) {
    const char *v = getenv(name);
    return v && strcmp(v, val) == 0;
}

static const char *env_nonempty(const char *name) {
    const char *v = getenv(name);
    return (v && v[0] != '\0') ? v : NULL;
}

static void trim_span(const char *s, const char **out_start, size_t *out_len) {
    if (!s) { *out_start = ""; *out_len = 0; return; }
    while (*s && isspace((unsigned char)*s)) s++;
    size_t len = strlen(s);
    while (len > 0 && isspace((unsigned char)s[len - 1])) len--;
    *out_start = s;
    *out_len = len;
}

static bool buf_eq_cstr(const Buf *b, const char *s) {
    if (!b || !s) return false;
    size_t slen = strlen(s);
    return b->len == slen && (slen == 0 || (b->data && memcmp(b->data, s, slen) == 0));
}

static bool buf_eq(const Buf *a, const Buf *b) {
    if (!a || !b || a->len != b->len) return false;
    return a->len == 0 || (a->data && b->data && memcmp(a->data, b->data, a->len) == 0);
}

static char *dup_cstr(const char *s) {
    size_t n = strlen(s);
    char *copy = (char *)malloc(n + 1);
    if (!copy) return NULL;
    memcpy(copy, s, n + 1);
    return copy;
}

static int64_t monotonic_ms(void);

static bool write_all_fd(int fd, const char *buf, size_t len) {
    size_t off = 0;
    int64_t deadline = monotonic_ms() + (int64_t)WRITE_FD_TIMEOUT_MS;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n > 0) {
            off += (size_t)n;
        } else if (n < 0 && errno == EINTR) {
            continue;
        } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            int64_t rem = deadline - monotonic_ms();
            if (rem <= 0) return false;
            struct pollfd pfd;
            pfd.fd = fd;
            pfd.events = POLLOUT;
            pfd.revents = 0;
            int wait_ms = rem < 50 ? (int)rem : 50;
            int pr = poll(&pfd, 1, wait_ms);
            if (pr < 0) {
                if (errno == EINTR) continue;
                return false;
            }
            if (pr > 0 && (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) && !(pfd.revents & POLLOUT)) {
                return false;
            }
        } else {
            return false;
        }
    }
    return true;
}

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static const char *resolve_node_bin(void) {
    const char *nb = env_nonempty("PLEXER_NODE_BIN");
    return nb ? nb : "node";
}

static const char *resolve_home_dir(void) {
    const char *h = env_nonempty("HOME");
    if (h) return h;
    struct passwd *pw = getpwuid(getuid());
    if (pw && pw->pw_dir && pw->pw_dir[0] != '\0') return pw->pw_dir;
    return NULL;
}

static bool file_exists(const char *path) {
    struct stat st;
    return stat(path, &st) == 0;
}

static bool read_file_all(const char *path, Buf *out, size_t max_bytes) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return false;
    char tmp[4096];
    for (;;) {
        ssize_t n = read(fd, tmp, sizeof(tmp));
        if (n > 0) {
            if (out->len + (size_t)n > max_bytes) {
                close(fd);
                return false;
            }
            if (!buf_append(out, tmp, (size_t)n)) {
                close(fd);
                return false;
            }
        } else if (n == 0) {
            break;
        } else if (errno == EINTR) {
            continue;
        } else {
            close(fd);
            return false;
        }
    }
    close(fd);
    return true;
}

static const char *hook_fallback_output(const char *event) {
    if (event && (strcmp(event, "agy-pre-tool") == 0 ||
                  strcmp(event, "agy-stop") == 0 ||
                  strcmp(event, "agy-post-cascade-response") == 0)) {
        return "{\"decision\":\"allow\"}\n";
    }
    return "{}\n";
}

/* ------------------------------------------------------------------------- */
/* Minimal RFC 8259 JSON lexer / parser / validator                          */
/* ------------------------------------------------------------------------- */

typedef struct {
    const char *s;
    size_t len;
    size_t pos;
} JsonCur;

static void json_skip_ws(JsonCur *c) {
    while (c->pos < c->len) {
        char ch = c->s[c->pos];
        if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') c->pos++;
        else break;
    }
}

static int hex_val(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return 10 + (ch - 'a');
    if (ch >= 'A' && ch <= 'F') return 10 + (ch - 'A');
    return -1;
}

static bool parse_hex4(JsonCur *c, uint32_t *out) {
    if (c->pos + 4 > c->len) return false;
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        int h = hex_val(c->s[c->pos + (size_t)i]);
        if (h < 0) return false;
        v = (v << 4) | (uint32_t)h;
    }
    c->pos += 4;
    *out = v;
    return true;
}

static bool buf_append_utf8(Buf *b, uint32_t cp) {
    char u[4];
    if (cp <= 0x7FU) {
        u[0] = (char)cp;
        return buf_append(b, u, 1);
    } else if (cp <= 0x7FFU) {
        u[0] = (char)(0xC0U | (cp >> 6));
        u[1] = (char)(0x80U | (cp & 0x3FU));
        return buf_append(b, u, 2);
    } else if (cp <= 0xFFFFU) {
        u[0] = (char)(0xE0U | (cp >> 12));
        u[1] = (char)(0x80U | ((cp >> 6) & 0x3FU));
        u[2] = (char)(0x80U | (cp & 0x3FU));
        return buf_append(b, u, 3);
    } else if (cp <= 0x10FFFFU) {
        u[0] = (char)(0xF0U | (cp >> 18));
        u[1] = (char)(0x80U | ((cp >> 12) & 0x3FU));
        u[2] = (char)(0x80U | ((cp >> 6) & 0x3FU));
        u[3] = (char)(0x80U | (cp & 0x3FU));
        return buf_append(b, u, 4);
    }
    return false;
}

static bool json_parse_unicode_escape(JsonCur *c, Buf *out) {
    uint32_t cp = 0;
    if (!parse_hex4(c, &cp)) return false;
    if (cp >= 0xD800U && cp <= 0xDBFFU) {
        /* High surrogate: check for low surrogate pair */
        if (c->pos + 6 <= c->len && c->s[c->pos] == '\\' && c->s[c->pos + 1] == 'u') {
            size_t saved = c->pos;
            c->pos += 2;
            uint32_t lo = 0;
            if (parse_hex4(c, &lo) && lo >= 0xDC00U && lo <= 0xDFFFU) {
                cp = 0x10000U + ((cp - 0xD800U) << 10) + (lo - 0xDC00U);
            } else {
                c->pos = saved;
                cp = 0xFFFDU;
            }
        } else {
            cp = 0xFFFDU;
        }
    } else if (cp >= 0xDC00U && cp <= 0xDFFFU) {
        cp = 0xFFFDU;
    }
    if (cp == 0 && out != NULL) return false; /* Reject NUL bytes in decoded JSON strings */
    return !out || buf_append_utf8(out, cp);
}

/* Parse a JSON string; if out != NULL, decode UTF-8 into out. */
static bool json_parse_string(JsonCur *c, Buf *out) {
    if (c->pos >= c->len || c->s[c->pos] != '"') return false;
    c->pos++;
    if (out) {
        out->len = 0;
        if (!buf_reserve(out, 0)) return false;
        out->data[0] = '\0';
    }
    while (c->pos < c->len) {
        unsigned char ch = (unsigned char)c->s[c->pos++];
        if (ch == '"') return true;
        if (ch < 0x20) return false; /* Unescaped control char invalid in RFC 8259 */
        if (ch != '\\') {
            if (out && !buf_append_char(out, (char)ch)) return false;
            continue;
        }
        if (c->pos >= c->len) return false;
        char esc = c->s[c->pos++];
        switch (esc) {
            case '"':  if (out && !buf_append_char(out, '"'))  return false; break;
            case '\\': if (out && !buf_append_char(out, '\\')) return false; break;
            case '/':  if (out && !buf_append_char(out, '/'))  return false; break;
            case 'b':  if (out && !buf_append_char(out, '\b')) return false; break;
            case 'f':  if (out && !buf_append_char(out, '\f')) return false; break;
            case 'n':  if (out && !buf_append_char(out, '\n')) return false; break;
            case 'r':  if (out && !buf_append_char(out, '\r')) return false; break;
            case 't':  if (out && !buf_append_char(out, '\t')) return false; break;
            case 'u':  if (!json_parse_unicode_escape(c, out)) return false; break;
            default:   return false;
        }
    }
    return false;
}

static bool json_parse_number(JsonCur *c, double *out_num) {
    size_t start = c->pos;
    if (c->pos < c->len && c->s[c->pos] == '-') c->pos++;
    if (c->pos >= c->len) return false;
    if (c->s[c->pos] == '0') {
        c->pos++;
    } else if (c->s[c->pos] >= '1' && c->s[c->pos] <= '9') {
        while (c->pos < c->len && c->s[c->pos] >= '0' && c->s[c->pos] <= '9') c->pos++;
    } else {
        return false;
    }
    if (c->pos < c->len && c->s[c->pos] == '.') {
        c->pos++;
        if (c->pos >= c->len || c->s[c->pos] < '0' || c->s[c->pos] > '9') return false;
        while (c->pos < c->len && c->s[c->pos] >= '0' && c->s[c->pos] <= '9') c->pos++;
    }
    if (c->pos < c->len && (c->s[c->pos] == 'e' || c->s[c->pos] == 'E')) {
        c->pos++;
        if (c->pos < c->len && (c->s[c->pos] == '+' || c->s[c->pos] == '-')) c->pos++;
        if (c->pos >= c->len || c->s[c->pos] < '0' || c->s[c->pos] > '9') return false;
        while (c->pos < c->len && c->s[c->pos] >= '0' && c->s[c->pos] <= '9') c->pos++;
    }
    if (out_num) {
        size_t n = c->pos - start;
        if (n >= 64) {
            *out_num = 0.0;
        } else {
            char tmp[64];
            memcpy(tmp, c->s + start, n);
            tmp[n] = '\0';
            *out_num = strtod(tmp, NULL);
        }
    }
    return true;
}

static bool json_skip_value(JsonCur *c, int depth);

static bool json_skip_container(JsonCur *c, int depth, char open_ch, char close_ch) {
    if (depth > JSON_MAX_DEPTH) return false;
    if (c->pos >= c->len || c->s[c->pos] != open_ch) return false;
    c->pos++;
    json_skip_ws(c);
    if (c->pos < c->len && c->s[c->pos] == close_ch) { c->pos++; return true; }
    for (;;) {
        if (open_ch == '{') {
            json_skip_ws(c);
            if (!json_parse_string(c, NULL)) return false;
            json_skip_ws(c);
            if (c->pos >= c->len || c->s[c->pos] != ':') return false;
            c->pos++;
        }
        if (!json_skip_value(c, depth + 1)) return false;
        json_skip_ws(c);
        if (c->pos >= c->len) return false;
        if (c->s[c->pos] == ',') { c->pos++; continue; }
        if (c->s[c->pos] == close_ch) { c->pos++; return true; }
        return false;
    }
}

static bool json_skip_value(JsonCur *c, int depth) {
    if (depth > JSON_MAX_DEPTH) return false;
    json_skip_ws(c);
    if (c->pos >= c->len) return false;
    char ch = c->s[c->pos];
    if (ch == '"') return json_parse_string(c, NULL);
    if (ch == '{') return json_skip_container(c, depth + 1, '{', '}');
    if (ch == '[') return json_skip_container(c, depth + 1, '[', ']');
    if (ch == 't') {
        if (c->pos + 4 <= c->len && memcmp(c->s + c->pos, "true", 4) == 0) { c->pos += 4; return true; }
        return false;
    }
    if (ch == 'f') {
        if (c->pos + 5 <= c->len && memcmp(c->s + c->pos, "false", 5) == 0) { c->pos += 5; return true; }
        return false;
    }
    if (ch == 'n') {
        if (c->pos + 4 <= c->len && memcmp(c->s + c->pos, "null", 4) == 0) { c->pos += 4; return true; }
        return false;
    }
    if (ch == '-' || (ch >= '0' && ch <= '9')) return json_parse_number(c, NULL);
    return false;
}

/* Validate raw JSON and compact outside-string \r/\n to spaces into out. */
static bool json_validate_and_compact(const char *raw, size_t len, Buf *out) {
    JsonCur cur = { raw, len, 0 };
    if (!json_skip_value(&cur, 0)) return false;
    json_skip_ws(&cur);
    if (cur.pos != cur.len) return false;

    if (!buf_reserve(out, len)) return false;
    bool in_str = false;
    bool esc = false;
    for (size_t i = 0; i < len; i++) {
        char ch = raw[i];
        if (in_str) {
            if (!buf_append_char(out, ch)) return false;
            if (esc) {
                esc = false;
            } else if (ch == '\\') {
                esc = true;
            } else if (ch == '"') {
                in_str = false;
            }
        } else {
            if (ch == '"') {
                in_str = true;
                if (!buf_append_char(out, ch)) return false;
            } else if (ch == '\r' || ch == '\n') {
                if (!buf_append_char(out, ' ')) return false;
            } else {
                if (!buf_append_char(out, ch)) return false;
            }
        }
    }
    return true;
}

/* Extract top-level string field `target_key` from a JSON object. */
static bool json_extract_top_string(const char *raw, size_t len, const char *target_key, Buf *out_val) {
    JsonCur c = { raw, len, 0 };
    json_skip_ws(&c);
    if (c.pos >= c.len || c.s[c.pos] != '{') return false;
    c.pos++;
    json_skip_ws(&c);
    if (c.pos < c.len && c.s[c.pos] == '}') return false;
    Buf key;
    buf_init(&key);
    bool found = false;
    for (;;) {
        json_skip_ws(&c);
        if (!json_parse_string(&c, &key)) break;
        json_skip_ws(&c);
        if (c.pos >= c.len || c.s[c.pos] != ':') break;
        c.pos++;
        json_skip_ws(&c);
        if (buf_eq_cstr(&key, target_key) && c.pos < c.len && c.s[c.pos] == '"') {
            if (json_parse_string(&c, out_val)) found = true;
            break;
        }
        if (!json_skip_value(&c, 1)) break;
        json_skip_ws(&c);
        if (c.pos >= c.len || c.s[c.pos] != ',') break;
        c.pos++;
    }
    buf_free(&key);
    return found;
}

/* Extract first string element of top-level `workspacePaths` array if present. */
static bool json_extract_first_workspace_path(const char *raw, size_t len, Buf *out_val) {
    JsonCur c = { raw, len, 0 };
    json_skip_ws(&c);
    if (c.pos >= c.len || c.s[c.pos] != '{') return false;
    c.pos++;
    json_skip_ws(&c);
    if (c.pos < c.len && c.s[c.pos] == '}') return false;
    Buf key;
    buf_init(&key);
    bool found = false;
    for (;;) {
        json_skip_ws(&c);
        if (!json_parse_string(&c, &key)) break;
        json_skip_ws(&c);
        if (c.pos >= c.len || c.s[c.pos] != ':') break;
        c.pos++;
        json_skip_ws(&c);
        if (buf_eq_cstr(&key, "workspacePaths") && c.pos < c.len && c.s[c.pos] == '[') {
            c.pos++;
            json_skip_ws(&c);
            if (c.pos < c.len && c.s[c.pos] == '"' && json_parse_string(&c, out_val)) {
                found = true;
            }
            break;
        }
        if (!json_skip_value(&c, 1)) break;
        json_skip_ws(&c);
        if (c.pos >= c.len || c.s[c.pos] != ',') break;
        c.pos++;
    }
    buf_free(&key);
    return found;
}

/* ------------------------------------------------------------------------- */
/* Daemon response parsing                                                   */
/* ------------------------------------------------------------------------- */

typedef struct {
    bool ok;
    bool has_ok;
    bool unauthorized;
    int exit_code;
    bool has_exit_code;
    bool restart_required;
    Buf out;
    Buf err;
    Buf version;
    Buf code_stamp;
} DaemonResp;

static void daemon_resp_init(DaemonResp *r) {
    memset(r, 0, sizeof(*r));
    buf_init(&r->out);
    buf_init(&r->err);
    buf_init(&r->version);
    buf_init(&r->code_stamp);
}

static void daemon_resp_free(DaemonResp *r) {
    buf_free(&r->out);
    buf_free(&r->err);
    buf_free(&r->version);
    buf_free(&r->code_stamp);
}

static bool parse_json_bool(JsonCur *c, bool *val) {
    if (c->pos + 4 <= c->len && memcmp(c->s + c->pos, "true", 4) == 0) {
        c->pos += 4;
        *val = true;
        return true;
    }
    if (c->pos + 5 <= c->len && memcmp(c->s + c->pos, "false", 5) == 0) {
        c->pos += 5;
        *val = false;
        return true;
    }
    return false;
}

static bool parse_daemon_response(const char *line, size_t len, DaemonResp *r) {
    JsonCur c = { line, len, 0 };
    json_skip_ws(&c);
    if (c.pos >= c.len || c.s[c.pos] != '{') return false;
    c.pos++;
    json_skip_ws(&c);
    if (c.pos < c.len && c.s[c.pos] == '}') { c.pos++; return true; }

    Buf key;
    buf_init(&key);
    bool ok = false;
    for (;;) {
        json_skip_ws(&c);
        if (!json_parse_string(&c, &key)) goto done;
        json_skip_ws(&c);
        if (c.pos >= c.len || c.s[c.pos] != ':') goto done;
        c.pos++;
        json_skip_ws(&c);
        if (c.pos >= c.len) goto done;

        char ch = c.s[c.pos];
        if (buf_eq_cstr(&key, "ok") && (ch == 't' || ch == 'f')) {
            if (!parse_json_bool(&c, &r->ok)) goto done;
            r->has_ok = true;
        } else if (buf_eq_cstr(&key, "restartRequired") && (ch == 't' || ch == 'f')) {
            if (!parse_json_bool(&c, &r->restart_required)) goto done;
        } else if (buf_eq_cstr(&key, "unauthorized") && (ch == 't' || ch == 'f')) {
            if (!parse_json_bool(&c, &r->unauthorized)) goto done;
        } else if (buf_eq_cstr(&key, "exitCode") && (ch == '-' || (ch >= '0' && ch <= '9'))) {
            double num = 0.0;
            if (!json_parse_number(&c, &num)) goto done;
            r->exit_code = (int)num;
            r->has_exit_code = true;
        } else if (buf_eq_cstr(&key, "stdout") && ch == '"') {
            if (!json_parse_string(&c, &r->out)) goto done;
        } else if (buf_eq_cstr(&key, "stderr") && ch == '"') {
            if (!json_parse_string(&c, &r->err)) goto done;
        } else if (buf_eq_cstr(&key, "version") && ch == '"') {
            if (!json_parse_string(&c, &r->version)) goto done;
        } else if (buf_eq_cstr(&key, "codeStamp") && ch == '"') {
            if (!json_parse_string(&c, &r->code_stamp)) goto done;
        } else {
            if (!json_skip_value(&c, 1)) goto done;
        }

        json_skip_ws(&c);
        if (c.pos >= c.len) goto done;
        if (c.s[c.pos] == ',') { c.pos++; continue; }
        if (c.s[c.pos] == '}') { c.pos++; ok = true; break; }
        goto done;
    }

done:
    buf_free(&key);
    return ok;
}

/* ------------------------------------------------------------------------- */
/* Package root, socket path, version, and codeStamp                         */
/* ------------------------------------------------------------------------- */

static bool is_pkg_root(const char *dir) {
    Buf p1, p2;
    buf_init(&p1);
    buf_init(&p2);
    bool ok = buf_append_str(&p1, dir) && buf_append_str(&p1, "/package.json") &&
              buf_append_str(&p2, dir) && buf_append_str(&p2, "/bin/plexer.js") &&
              file_exists(p1.data) && file_exists(p2.data);
    buf_free(&p1);
    buf_free(&p2);
    return ok;
}

static bool resolve_exe_path(const char *argv0, char *out, size_t out_cap) {
#if defined(__APPLE__)
    char raw[PATH_MAX];
    uint32_t sz = (uint32_t)sizeof(raw);
    if (_NSGetExecutablePath(raw, &sz) == 0) {
        if (realpath(raw, out)) return true;
        if (strlen(raw) < out_cap) { strcpy(out, raw); return true; }
    }
#else
    char raw[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", raw, sizeof(raw) - 1);
    if (n > 0) {
        raw[n] = '\0';
        if (realpath(raw, out)) return true;
        if ((size_t)n < out_cap) { memcpy(out, raw, (size_t)n + 1); return true; }
    }
#endif
    if (argv0 && argv0[0] != '\0' && realpath(argv0, out)) return true;
    return false;
}

static bool resolve_pkg_root(const char *argv0, Buf *out) {
    const char *env_root = env_nonempty("PLEXER_PKG_ROOT");
    if (env_root) {
        const char *st = NULL;
        size_t sl = 0;
        trim_span(env_root, &st, &sl);
        if (sl > 0) {
            Buf cand;
            buf_init(&cand);
            bool valid = buf_append(&cand, st, sl) && is_pkg_root(cand.data);
            if (valid) {
                bool ok = buf_append(out, cand.data, cand.len);
                buf_free(&cand);
                return ok;
            }
            buf_free(&cand);
        }
    }
#ifdef PLEXER_PKG_ROOT
    if (PLEXER_PKG_ROOT[0] != '\0' && is_pkg_root(PLEXER_PKG_ROOT)) {
        return buf_append_str(out, PLEXER_PKG_ROOT);
    }
#endif
    char exe[PATH_MAX];
    if (resolve_exe_path(argv0, exe, sizeof(exe))) {
        char cur[PATH_MAX];
        strncpy(cur, exe, sizeof(cur) - 1);
        cur[sizeof(cur) - 1] = '\0';
        for (int i = 0; i < 8; i++) {
            char *slash = strrchr(cur, '/');
            if (!slash) break;
            if (slash == cur) cur[1] = '\0';
            else *slash = '\0';
            if (is_pkg_root(cur)) return buf_append_str(out, cur);
            if (strcmp(cur, "/") == 0) break;
        }
    }
    return false;
}

static void fnv1a64_hex(const char *s, size_t len, char out[17]) {
    uint64_t h = UINT64_C(0xcbf29ce484222325);
    const uint64_t prime = UINT64_C(0x100000001b3);
    for (size_t i = 0; i < len; i++) {
        h ^= (uint64_t)(unsigned char)s[i];
        h *= prime;
    }
    (void)snprintf(out, 17, "%016llx", (unsigned long long)h);
}

static bool shorten_long_unix_socket_path(Buf *out) {
    if (out->len <= MAX_UNIX_SOCK_BYTES) return true;
    char hex[17];
    fnv1a64_hex(out->data, out->len, hex);
    char short_path[96];
    int n = snprintf(short_path, sizeof(short_path), "/tmp/plexer-%lu/%s.sock", (unsigned long)getuid(), hex);
    if (n <= 0 || (size_t)n >= sizeof(short_path)) return false;
    out->len = 0;
    return buf_append(out, short_path, (size_t)n);
}

/* Exact parity with resolveSocketPath() in src/util/ipc.cjs */
static bool resolve_socket_path(Buf *out) {
    const char *sock_env = getenv("PLEXER_DAEMON_SOCK");
    if (sock_env) {
        const char *st = NULL;
        size_t sl = 0;
        trim_span(sock_env, &st, &sl);
        if (sl > 0) return buf_append(out, st, sl);
    }
    const char *xdg = env_nonempty("XDG_RUNTIME_DIR");
    if (xdg && file_exists(xdg) && access(xdg, W_OK) == 0) {
        size_t xl = strlen(xdg);
        while (xl > 1 && xdg[xl - 1] == '/') xl--;
        if (!buf_append(out, xdg, xl)) return false;
        if (xl == 1 && xdg[0] == '/') {
            if (!buf_append_str(out, "plexer-daemon.sock")) return false;
        } else {
            if (!buf_append_str(out, "/plexer-daemon.sock")) return false;
        }
        return shorten_long_unix_socket_path(out);
    }
    const char *home = resolve_home_dir();
    if (!home) return false;
    size_t hl = strlen(home);
    while (hl > 1 && home[hl - 1] == '/') hl--;
    if (!buf_append(out, home, hl)) return false;
    if (hl == 1 && home[0] == '/') {
        if (!buf_append_str(out, ".cache/plexer/daemon.sock")) return false;
    } else {
        if (!buf_append_str(out, "/.cache/plexer/daemon.sock")) return false;
    }
    return shorten_long_unix_socket_path(out);
}

static bool resolve_token_path(const char *sock_path, Buf *out) {
    if (!sock_path || sock_path[0] == '\0') return false;
    const char *slash = strrchr(sock_path, '/');
    if (!slash) return buf_append_str(out, "daemon.token");
    if (slash == sock_path) return buf_append_str(out, "/daemon.token");
    return buf_append(out, sock_path, (size_t)(slash - sock_path)) && buf_append_str(out, "/daemon.token");
}

static bool read_daemon_token(const char *sock_path, Buf *out) {
    Buf tok_path, raw;
    buf_init(&tok_path);
    buf_init(&raw);
    bool ok = false;
    if (resolve_token_path(sock_path, &tok_path)) {
        struct stat st;
        if (lstat(tok_path.data, &st) == 0 && S_ISREG(st.st_mode) &&
            st.st_uid == getuid() && st.st_size > 0 && st.st_size <= (off_t)TOKEN_MAX_BYTES &&
            read_file_all(tok_path.data, &raw, TOKEN_MAX_BYTES) && raw.data) {
            const char *ts = NULL;
            size_t tl = 0;
            trim_span(raw.data, &ts, &tl);
            if (tl > 0) ok = buf_append(out, ts, tl);
        }
    }
    buf_free(&tok_path);
    buf_free(&raw);
    return ok;
}

static bool read_pkg_version(const char *pkg_root, Buf *ver_out) {
    Buf pkg_path, raw;
    buf_init(&pkg_path);
    buf_init(&raw);
    bool ok = false;
    if (buf_append_str(&pkg_path, pkg_root) &&
        buf_append_str(&pkg_path, "/package.json") &&
        read_file_all(pkg_path.data, &raw, 512U * 1024U)) {
        ok = json_extract_top_string(raw.data, raw.len, "version", ver_out);
    }
    buf_free(&pkg_path);
    buf_free(&raw);
    return ok;
}

/*
 * Compute microseconds matching Node's `Math.round(st.mtimeMs * 1000)` where
 * libuv computes `mtimeMs = tv_sec * 1000.0 + tv_nsec / 1e6` in IEEE-754 double.
 */
static long long stat_mtime_us(const struct stat *st) {
#if defined(__APPLE__)
    double sec = (double)st->st_mtimespec.tv_sec;
    double nsec = (double)st->st_mtimespec.tv_nsec;
#else
    double sec = (double)st->st_mtim.tv_sec;
    double nsec = (double)st->st_mtim.tv_nsec;
#endif
    volatile double ms_sec = sec * 1000.0;
    volatile double ms_ns = nsec / 1000000.0;
    volatile double mtime_ms = ms_sec + ms_ns;
    double v = mtime_ms * 1000.0 + 0.5;
    long long iv = (long long)v;
    if ((double)iv > v) iv -= 1;
    return iv;
}

typedef struct {
    dev_t dev;
    ino_t ino;
} DirId;

typedef struct {
    long long count;
    long long size;
    long long max_mtime;
    DirId *visited;
    size_t visited_len;
    size_t visited_cap;
} StampAcc;

static bool stamp_visit_dir(StampAcc *acc, const struct stat *st) {
    for (size_t i = 0; i < acc->visited_len; i++) {
        if (acc->visited[i].dev == st->st_dev && acc->visited[i].ino == st->st_ino) return false;
    }
    if (acc->visited_len == acc->visited_cap) {
        size_t ncap = acc->visited_cap ? acc->visited_cap * 2 : 64;
        DirId *np = (DirId *)realloc(acc->visited, ncap * sizeof(DirId));
        if (!np) return false;
        acc->visited = np;
        acc->visited_cap = ncap;
    }
    acc->visited[acc->visited_len].dev = st->st_dev;
    acc->visited[acc->visited_len].ino = st->st_ino;
    acc->visited_len++;
    return true;
}

static void add_stamp_file(const char *path, StampAcc *acc) {
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return;
    acc->count += 1;
    acc->size += (long long)st.st_size;
    long long m = stat_mtime_us(&st);
    if (m > acc->max_mtime) acc->max_mtime = m;
}

static void walk_stamp_tree(const char *dir, StampAcc *acc) {
    struct stat dst;
    if (stat(dir, &dst) != 0 || !S_ISDIR(dst.st_mode)) return;
    if (!stamp_visit_dir(acc, &dst)) return;
    DIR *dp = opendir(dir);
    if (!dp) return;
    struct dirent *ent;
    Buf child;
    buf_init(&child);
    while ((ent = readdir(dp)) != NULL) {
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
        child.len = 0;
        if (!buf_append_str(&child, dir) || !buf_append_char(&child, '/') || !buf_append_str(&child, name)) continue;
        struct stat lst;
        if (lstat(child.data, &lst) != 0) continue;
        if (S_ISDIR(lst.st_mode)) {
            walk_stamp_tree(child.data, acc);
        } else if (S_ISREG(lst.st_mode) || S_ISLNK(lst.st_mode)) {
            add_stamp_file(child.data, acc);
        }
    }
    buf_free(&child);
    closedir(dp);
}

/* Exact parity with computeCodeStamp(pkgRoot) in src/util/ipc.cjs */
static bool compute_code_stamp(const char *pkg_root, Buf *ver_out, Buf *stamp_out) {
    StampAcc acc = { 0, 0, 0, NULL, 0, 0 };
    Buf pkg_path, raw, sub_dir;
    buf_init(&pkg_path);
    buf_init(&raw);
    buf_init(&sub_dir);

    if (buf_append_str(&pkg_path, pkg_root) && buf_append_str(&pkg_path, "/package.json")) {
        struct stat pkg_st;
        if (read_file_all(pkg_path.data, &raw, 512U * 1024U) && stat(pkg_path.data, &pkg_st) == 0) {
            (void)json_extract_top_string(raw.data, raw.len, "version", ver_out);
            acc.count += 1;
            acc.size += (long long)pkg_st.st_size;
            acc.max_mtime = stat_mtime_us(&pkg_st);
        }
    }

    static const char *const trees[] = { "/bin", "/src", "/grammars" };
    for (size_t i = 0; i < sizeof(trees) / sizeof(trees[0]); i++) {
        sub_dir.len = 0;
        if (buf_append_str(&sub_dir, pkg_root) && buf_append_str(&sub_dir, trees[i])) {
            walk_stamp_tree(sub_dir.data, &acc);
        }
    }
    sub_dir.len = 0;
    if (buf_append_str(&sub_dir, pkg_root) && buf_append_str(&sub_dir, "/hooks.json")) {
        add_stamp_file(sub_dir.data, &acc);
    }

    bool ok = buf_append_str(stamp_out, ver_out->data ? ver_out->data : "") &&
              buf_append_char(stamp_out, ':') &&
              buf_append_ll(stamp_out, acc.count) &&
              buf_append_char(stamp_out, ':') &&
              buf_append_ll(stamp_out, acc.size) &&
              buf_append_char(stamp_out, ':') &&
              buf_append_ll(stamp_out, acc.max_mtime);

    free(acc.visited);
    buf_free(&pkg_path);
    buf_free(&raw);
    buf_free(&sub_dir);
    return ok;
}

/* ------------------------------------------------------------------------- */
/* Non-blocking Unix socket connect & deadline-bounded NDJSON RPC            */
/* ------------------------------------------------------------------------- */

static int connect_unix_timeout(const char *sock_path, int timeout_ms) {
    struct sockaddr_un addr;
    size_t plen = strlen(sock_path);
    if (plen == 0 || plen >= sizeof(addr.sun_path)) return -1;

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;

    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) {
        close(fd);
        return -1;
    }
    int fdfl = fcntl(fd, F_GETFD, 0);
    if (fdfl >= 0) (void)fcntl(fd, F_SETFD, fdfl | FD_CLOEXEC);

    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, sock_path, plen + 1);

    int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
    if (rc == 0) return fd;
    if (errno != EINPROGRESS && errno != EAGAIN) {
        int saved_err = errno;
        close(fd);
        errno = saved_err;
        return -1;
    }

    int64_t deadline = monotonic_ms() + (int64_t)timeout_ms;
    for (;;) {
        int64_t rem = deadline - monotonic_ms();
        if (rem <= 0) { close(fd); errno = ETIMEDOUT; return -1; }
        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = POLLOUT;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, (int)rem);
        if (pr > 0) {
            int so_err = 0;
            socklen_t slen = sizeof(so_err);
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &slen) != 0 || so_err != 0) {
                int saved_err = so_err ? so_err : errno;
                close(fd);
                errno = saved_err;
                return -1;
            }
            return fd;
        }
        if (pr < 0 && errno == EINTR) continue;
        int saved_err = errno;
        close(fd);
        errno = saved_err;
        return -1;
    }
}

static bool sock_wait_ready(int fd, short events, int64_t deadline_ms) {
    int64_t rem = deadline_ms - monotonic_ms();
    if (rem <= 0) return false;
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = events;
    pfd.revents = 0;
    int pr = poll(&pfd, 1, (int)rem);
    if (pr > 0) return true;
    if (pr < 0 && errno == EINTR) return true;
    return false;
}

static bool sock_write_all_timeout(int fd, const char *data, size_t len, int64_t deadline_ms) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, data + off, len - off);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            if (sock_wait_ready(fd, POLLOUT, deadline_ms)) continue;
            return false;
        }
        return false;
    }
    return true;
}

static bool sock_read_line_timeout(int fd, Buf *out, size_t max_bytes, int64_t deadline_ms, bool *timed_out) {
    char tmp[8192];
    if (timed_out) *timed_out = false;
    for (;;) {
        ssize_t n = read(fd, tmp, sizeof(tmp));
        if (n > 0) {
            const char *nl = (const char *)memchr(tmp, '\n', (size_t)n);
            size_t take = nl ? (size_t)(nl - tmp) : (size_t)n;
            if (out->len + take > max_bytes) return false;
            if (!buf_append(out, tmp, take)) return false;
            if (nl) return true;
            continue;
        }
        if (n == 0) return false; /* EOF before newline */
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            if (sock_wait_ready(fd, POLLIN, deadline_ms)) continue;
            if (timed_out && monotonic_ms() >= deadline_ms) *timed_out = true;
            return false;
        }
        return false;
    }
}

/* ------------------------------------------------------------------------- */
/* Lossless stdin read & unlinked-mkstemp rewind for fallback                */
/* ------------------------------------------------------------------------- */

static bool read_stdin_limited(Buf *out, size_t max_bytes, bool *exceeded) {
    *exceeded = false;
    char tmp[8192];
    int64_t deadline = monotonic_ms() + (int64_t)STDIN_POLL_TIMEOUT_MS;
    for (;;) {
        ssize_t n = read(STDIN_FILENO, tmp, sizeof(tmp));
        if (n > 0) {
            if (!buf_append(out, tmp, (size_t)n)) return false;
            if (out->len > max_bytes) {
                *exceeded = true;
                return true;
            }
        } else if (n == 0) {
            return true;
        } else if (errno == EINTR) {
            continue;
        } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
            if (sock_wait_ready(STDIN_FILENO, POLLIN, deadline)) continue;
            return false;
        } else {
            return false;
        }
    }
}

/*
 * Rewind previously read `buf` (and if `drain_rest` is true, any remaining bytes
 * still unread on STDIN_FILENO) onto fd 0 using an unlinked temp file.
 */
static bool rewind_stdin(const Buf *buf, bool drain_rest) {
    const char *tmpdir = env_nonempty("TMPDIR");
    if (!tmpdir) tmpdir = "/tmp";
    Buf tmpl;
    buf_init(&tmpl);
    size_t tl = strlen(tmpdir);
    while (tl > 1 && tmpdir[tl - 1] == '/') tl--;
    if (!buf_append(&tmpl, tmpdir, tl) || !buf_append_str(&tmpl, "/plexer-stdin-XXXXXX")) {
        buf_free(&tmpl);
        return false;
    }
    int tmpfd = mkstemp(tmpl.data);
    if (tmpfd < 0) {
        buf_free(&tmpl);
        return false;
    }
    (void)unlink(tmpl.data);
    buf_free(&tmpl);

    if (buf->len > 0 && !write_all_fd(tmpfd, buf->data, buf->len)) {
        close(tmpfd);
        return false;
    }
    if (drain_rest) {
        char chunk[8192];
        int64_t deadline = monotonic_ms() + (int64_t)STDIN_POLL_TIMEOUT_MS;
        for (;;) {
            ssize_t n = read(STDIN_FILENO, chunk, sizeof(chunk));
            if (n > 0) {
                if (!write_all_fd(tmpfd, chunk, (size_t)n)) {
                    close(tmpfd);
                    return false;
                }
            } else if (n == 0) {
                break;
            } else if (errno == EINTR) {
                continue;
            } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
                if (sock_wait_ready(STDIN_FILENO, POLLIN, deadline)) continue;
                close(tmpfd);
                return false;
            } else {
                close(tmpfd);
                return false;
            }
        }
    }
    if (lseek(tmpfd, 0, SEEK_SET) < 0) {
        close(tmpfd);
        return false;
    }
    if (dup2(tmpfd, STDIN_FILENO) < 0) {
        close(tmpfd);
        return false;
    }
    if (tmpfd != STDIN_FILENO) close(tmpfd);
    return true;
}

/* ------------------------------------------------------------------------- */
/* Exec fallback helpers                                                     */
/* ------------------------------------------------------------------------- */

static void exec_node_script(const char *script_path, int extra_argc, char **extra_argv) {
    const char *node_bin = resolve_node_bin();
    char *node_copy = dup_cstr(node_bin);
    char *script_copy = dup_cstr(script_path);
    size_t count = (size_t)extra_argc + 3;
    char **nargv = (char **)malloc(count * sizeof(char *));
    if (!node_copy || !script_copy || !nargv) {
        free(node_copy);
        free(script_copy);
        free(nargv);
        _exit(127);
    }
    nargv[0] = node_copy;
    nargv[1] = script_copy;
    for (int i = 0; i < extra_argc; i++) nargv[2 + i] = extra_argv[i];
    nargv[2 + extra_argc] = NULL;
    execvp(node_copy, nargv);
    int err = errno;
    free(nargv);
    free(node_copy);
    free(script_copy);
    _exit(err == EACCES ? 126 : 127);
}

static void exec_node_cli(const char *pkg_root, int argc, char **argv) {
    Buf script;
    buf_init(&script);
    if (!buf_append_str(&script, pkg_root) || !buf_append_str(&script, "/bin/plexer.js")) {
        _exit(127);
    }
    exec_node_script(script.data, argc > 1 ? argc - 1 : 0, argc > 1 ? argv + 1 : NULL);
}

/* ------------------------------------------------------------------------- */
/* Mode A — CLI fast-path                                                    */
/* ------------------------------------------------------------------------- */

static bool is_read_fast_sub(const char *sub) {
    static const char *const subs[] = {
        "read", "view", "ask", "callers", "callees", "impact", "skeleton",
        "grep", "map", "tree", "ls", "files", "overview", "outline", "symbols", "trace",
        "blast", "diff", "explore", "pack", "diag", "dossier", "batch", "_batch", "status",
        "check", "health"
    };
    for (size_t i = 0; i < sizeof(subs) / sizeof(subs[0]); i++) {
        if (strcmp(sub, subs[i]) == 0) return true;
    }
    return false;
}

static bool is_mutating_health_cli(int argc, char **argv) {
    const char *verb = NULL;
    bool stateless = false;
    for (int i = 2; i < argc; i++) {
        const char *a = argv[i];
        if (strcmp(a, "--") == 0) break;
        if (strcmp(a, "--apply") == 0 || strcmp(a, "--import") == 0 ||
            strncmp(a, "--import=", 9) == 0 || strcmp(a, "--save") == 0) {
            return true;
        }
        if (strcmp(a, "--stateless") == 0 || strcmp(a, "--no-save") == 0) {
            stateless = true;
            continue;
        }
        if (!verb && a[0] != '-') verb = a;
    }
    if (stateless || (verb && (strcmp(verb, "trend") == 0 || strcmp(verb, "next") == 0))) {
        return false;
    }
    return true;
}

static bool cli_is_daemon_eligible(int argc, char **argv) {
    if (argc < 2) return false;
    const char *sub = argv[1];
    if (!is_read_fast_sub(sub)) return false;
    if (env_eq("PLEXER_NO_DAEMON", "1")) return false;
    if (env_nonempty("PLEXER_DIR") != NULL) return false;
    bool is_health = (strcmp(sub, "health") == 0);
    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        if (strcmp(a, "--") == 0) break;
        if (strcmp(a, "--dir") == 0 || strncmp(a, "--dir=", 6) == 0 || strcmp(a, "--no-daemon") == 0 ||
            strcmp(a, "--help") == 0 || strcmp(a, "-h") == 0) {
            return false;
        }
    }
    if (is_health && is_mutating_health_cli(argc, argv)) return false;
    return true;
}

static bool is_flag_in_list(const char *tok, const char *const *list, size_t count, bool match_eq) {
    const char *eq = match_eq ? strchr(tok, '=') : NULL;
    size_t len = eq ? (size_t)(eq - tok) : strlen(tok);
    if (match_eq && !eq) return false;
    for (size_t i = 0; i < count; i++) {
        if (strlen(list[i]) == len && memcmp(tok, list[i], len) == 0) return true;
    }
    return false;
}

static bool is_batch_flag_op(const char *tok, bool match_eq) {
    static const char *const ops[] = {
        "--read", "--view", "--grep", "--skeleton", "--callers", "--ask", "--blast", "--files"
    };
    return is_flag_in_list(tok, ops, sizeof(ops) / sizeof(ops[0]), match_eq);
}

static bool is_batch_value_flag(const char *tok, bool match_eq) {
    static const char *const flags[] = {
        "--max-bytes", "--max-lines", "--session", "--dir",
        "--read", "--view", "--grep", "--skeleton", "--callers", "--ask", "--blast", "--files"
    };
    return is_flag_in_list(tok, flags, sizeof(flags) / sizeof(flags[0]), match_eq);
}

/* Exact parity with batchNeedsStdin(argv) in bin/plexer.js */
static bool batch_needs_stdin(int argc, char **argv) {
    bool has_positional = false;
    bool explicit_stdin = false;
    for (int i = 2; i < argc; i++) {
        const char *tok = argv[i];
        if (strcmp(tok, "--") == 0) {
            if (i + 1 < argc) has_positional = true;
            break;
        }
        if (strcmp(tok, "--stdin") == 0) { explicit_stdin = true; continue; }
        if (is_batch_flag_op(tok, false)) { has_positional = true; i++; continue; }
        if (is_batch_flag_op(tok, true)) { has_positional = true; continue; }
        if (is_batch_value_flag(tok, false)) { i++; continue; }
        if (is_batch_value_flag(tok, true)) continue;
        if (tok[0] == '-') continue;
        has_positional = true;
    }
    return explicit_stdin || (!has_positional && !isatty(STDIN_FILENO));
}

static const char *resolve_env_session_id(void) {
    const char *v;
    if ((v = env_nonempty("PLEXER_SESSION_ID")) != NULL) return v;
    if ((v = env_nonempty("ANTIGRAVITY_CONVERSATION_ID")) != NULL) return v;
    if ((v = env_nonempty("CLAUDE_CODE_SESSION_ID")) != NULL) return v;
    if ((v = env_nonempty("CLAUDE_SESSION_ID")) != NULL) return v;
    if ((v = env_nonempty("CODEX_THREAD_ID")) != NULL) return v;
    if ((v = env_nonempty("CODEX_SESSION_ID")) != NULL) return v;
    if ((v = env_nonempty("CURSOR_TRACE_ID")) != NULL) return v;
    return NULL;
}

typedef struct {
    Buf buf;
    bool read;
    bool exceeded;
} CliStdinState;

typedef struct {
    int argc;
    char **argv;
    const char *ver;
    const char *code_stamp;
    const char *token;
    const char *cwd;
    const char *sid;
    const CliStdinState *stdin_st;
} CliReqCtx;

static bool is_cli_version_arg(int argc, const char *sub) {
    return argc == 2 && (strcmp(sub, "version") == 0 || strcmp(sub, "-v") == 0 ||
                         strcmp(sub, "-V") == 0 || strcmp(sub, "--version") == 0);
}

static bool try_cli_fast_version(const char *pkg_root, const char *sub) {
    Buf ver;
    buf_init(&ver);
    bool printed = false;
    if (read_pkg_version(pkg_root, &ver) && ver.len > 0) {
        Buf out;
        buf_init(&out);
        bool ok = true;
        if (strcmp(sub, "version") == 0) ok = buf_append_str(&out, "plexer ");
        if (ok && buf_append(&out, ver.data, ver.len) && buf_append_char(&out, '\n')) {
            (void)write_all_fd(STDOUT_FILENO, out.data, out.len);
            printed = true;
        }
        buf_free(&out);
    }
    buf_free(&ver);
    return printed;
}

static bool maybe_read_batch_stdin(const char *sub, int argc, char **argv, CliStdinState *st) {
    if ((strcmp(sub, "batch") != 0 && strcmp(sub, "_batch") != 0) || !batch_needs_stdin(argc, argv)) {
        return true;
    }
    st->read = true;
    return read_stdin_limited(&st->buf, STDIN_RPC_MAX_BYTES, &st->exceeded) && !st->exceeded;
}

static bool build_cli_request(Buf *req, const CliReqCtx *ctx) {
    bool ok = buf_append_str(req, "{\"id\":1,\"type\":\"cli\",\"close\":true,\"version\":") &&
              buf_append_json_str(req, ctx->ver ? ctx->ver : "") &&
              buf_append_str(req, ",\"codeStamp\":") &&
              buf_append_json_str(req, ctx->code_stamp ? ctx->code_stamp : "");
    if (ok && ctx->token && ctx->token[0] != '\0') {
        ok = buf_append_str(req, ",\"token\":") && buf_append_json_str(req, ctx->token);
    }
    if (ok) ok = buf_append_str(req, ",\"argv\":[");
    for (int i = 1; ok && i < ctx->argc; i++) {
        if (i > 1) ok = buf_append_char(req, ',');
        if (ok) ok = buf_append_json_str(req, ctx->argv[i]);
    }
    if (!ok) return false;
    ok = buf_append_str(req, "],\"cwd\":") &&
         buf_append_json_str(req, ctx->cwd) &&
         buf_append_str(req, ",\"sessionId\":");
    if (ok) ok = ctx->sid ? buf_append_json_str(req, ctx->sid) : buf_append_str(req, "null");
    if (ok && ctx->stdin_st->read) {
        ok = buf_append_str(req, ",\"stdinText\":") &&
             buf_append_json_str_n(req, ctx->stdin_st->buf.data ? ctx->stdin_st->buf.data : "", ctx->stdin_st->buf.len);
    }
    return ok && buf_append_str(req, "}\n");
}

static bool try_dispatch_cli_response(const Buf *resp_line, const Buf *ver, const Buf *code_stamp, int *exit_code, bool *stale) {
    DaemonResp res;
    daemon_resp_init(&res);
    bool handled = false;
    if (parse_daemon_response(resp_line->data, resp_line->len, &res)) {
        bool ver_mismatch = (ver->len > 0 && res.version.len > 0 && !buf_eq(&res.version, ver));
        bool stamp_mismatch = (code_stamp->len > 0 && res.code_stamp.len > 0 && !buf_eq(&res.code_stamp, code_stamp));
        *stale = res.restart_required || res.unauthorized || ver_mismatch || stamp_mismatch || (res.has_ok && !res.ok && !res.has_exit_code);
        if (!*stale && res.has_exit_code) {
            if (res.out.len > 0) (void)write_all_fd(STDOUT_FILENO, res.out.data, res.out.len);
            if (res.err.len > 0) (void)write_all_fd(STDERR_FILENO, res.err.data, res.err.len);
            *exit_code = res.exit_code;
            handled = true;
        }
    }
    daemon_resp_free(&res);
    return handled;
}

static bool parse_opt_int(const char *raw, long long *out);
static bool regex_match_icase(const char *pattern, const char *text);

static bool is_batch_bypass_sub(const char *tok, size_t len) {
    static const char *const bypass[] = {
        "patch", "edit", "rename", "move", "refactor", "test", "health"
    };
    const char *colon = (const char *)memchr(tok, ':', len);
    if (colon && colon > tok) len = (size_t)(colon - tok);
    for (size_t i = 0; i < sizeof(bypass) / sizeof(bypass[0]); i++) {
        size_t blen = strlen(bypass[i]);
        if (len == blen && memcmp(tok, bypass[i], blen) == 0) return true;
    }
    return false;
}

static bool batch_segment_bypasses_daemon(const char *s, size_t len) {
    size_t i = 0;
    while (i < len && isspace((unsigned char)s[i])) i++;
    if (i >= len || s[i] == '#') return false;
    size_t start = i;
    while (i < len && !isspace((unsigned char)s[i])) i++;
    size_t tok_len = i - start;
    if (tok_len == 6 && memcmp(s + start, "plexer", 6) == 0) {
        while (i < len && isspace((unsigned char)s[i])) i++;
        start = i;
        while (i < len && !isspace((unsigned char)s[i])) i++;
        tok_len = i - start;
    }
    return tok_len > 0 && is_batch_bypass_sub(s + start, tok_len);
}

static bool batch_cmd_line_bypasses_daemon(const char *s, size_t len) {
    if (!s || len == 0) return false;
    size_t seg_start = 0;
    bool seg_blank = true;
    char quote = '\0';
    for (size_t i = 0; i < len; ) {
        char ch = s[i];
        if (quote != '\0') {
            if (quote == '"' && ch == '\\' && i + 1 < len) {
                i += 2;
                continue;
            }
            if (ch == quote) quote = '\0';
            i++;
            continue;
        }
        if (ch == '\'' || ch == '"') {
            quote = ch;
            seg_blank = false;
            i++;
            continue;
        }
        if (ch == '\\' && i + 1 < len) {
            seg_blank = false;
            i += 2;
            continue;
        }
        if (ch == '#' && seg_blank) {
            while (i < len && s[i] != '\n') i++;
            if (i < len) i++;
            seg_start = i;
            seg_blank = true;
            continue;
        }
        if (ch == '\r' || ch == '\n') {
            if (batch_segment_bypasses_daemon(s + seg_start, i - seg_start)) return true;
            i++;
            seg_start = i;
            seg_blank = true;
            continue;
        }
        if (ch == ';' && i + 1 < len && s[i + 1] == ';') {
            if (batch_segment_bypasses_daemon(s + seg_start, i - seg_start)) return true;
            i += 2;
            seg_start = i;
            seg_blank = true;
            continue;
        }
        if (!isspace((unsigned char)ch)) seg_blank = false;
        i++;
    }
    if (seg_start < len && batch_segment_bypasses_daemon(s + seg_start, len - seg_start)) return true;
    return false;
}

static bool json_object_any_entry(
    JsonCur *c,
    int depth,
    bool (*key_pred)(const Buf *key),
    bool (*val_fn)(JsonCur *c, int depth, bool key_flag)
) {
    c->pos++;
    json_skip_ws(c);
    if (c->pos < c->len && c->s[c->pos] == '}') { c->pos++; return false; }
    Buf key;
    buf_init(&key);
    bool hit = false;
    for (;;) {
        json_skip_ws(c);
        if (!json_parse_string(c, &key)) break;
        json_skip_ws(c);
        if (c->pos >= c->len || c->s[c->pos] != ':') break;
        c->pos++;
        bool key_flag = key_pred(&key);
        if (val_fn(c, depth + 1, key_flag)) { hit = true; break; }
        json_skip_ws(c);
        if (c->pos >= c->len) break;
        if (c->s[c->pos] == ',') { c->pos++; continue; }
        if (c->s[c->pos] == '}') { c->pos++; break; }
        break;
    }
    buf_free(&key);
    return hit;
}

static bool batch_is_cmd_key(const Buf *key) {
    return buf_eq_cstr(key, "cmd") || buf_eq_cstr(key, "op") || buf_eq_cstr(key, "command") || buf_eq_cstr(key, "tool");
}

static bool batch_json_value_bypasses_daemon(JsonCur *c, int depth, bool expect_cmd_str) {
    if (depth > JSON_MAX_DEPTH) return false;
    json_skip_ws(c);
    if (c->pos >= c->len) return false;
    char ch = c->s[c->pos];
    if (ch == '"') {
        Buf val;
        buf_init(&val);
        bool ok = json_parse_string(c, expect_cmd_str ? &val : NULL);
        bool hit = ok && expect_cmd_str && val.data && batch_cmd_line_bypasses_daemon(val.data, val.len);
        buf_free(&val);
        return hit;
    }
    if (ch == '[') {
        c->pos++;
        json_skip_ws(c);
        if (c->pos < c->len && c->s[c->pos] == ']') { c->pos++; return false; }
        for (;;) {
            if (batch_json_value_bypasses_daemon(c, depth + 1, true)) return true;
            json_skip_ws(c);
            if (c->pos >= c->len) return false;
            if (c->s[c->pos] == ',') { c->pos++; continue; }
            if (c->s[c->pos] == ']') { c->pos++; return false; }
            return false;
        }
    }
    if (ch == '{') return json_object_any_entry(c, depth, batch_is_cmd_key, batch_json_value_bypasses_daemon);
    (void)json_skip_value(c, depth + 1);
    return false;
}

static int b64url_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return 26 + (c - 'a');
    if (c >= '0' && c <= '9') return 52 + (c - '0');
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
}

static bool try_base64url_decode_json(const char *s, size_t len, Buf *out) {
    if (len < 2 || len > STDIN_RPC_MAX_BYTES) return false;
    while (len > 0 && s[len - 1] == '=') len--;
    if (len < 2) return false;
    uint32_t acc = 0;
    int bits = 0;
    for (size_t i = 0; i < len; i++) {
        int v = b64url_val((unsigned char)s[i]);
        if (v < 0) { out->len = 0; return false; }
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            char byte = (char)((acc >> bits) & 0xFFU);
            if (!buf_append_char(out, byte)) { out->len = 0; return false; }
        }
    }
    return out->len > 0;
}

static bool batch_text_bypasses_daemon(const char *p, size_t len) {
    if (!p || len == 0) return false;
    size_t ws = 0;
    while (ws < len && isspace((unsigned char)p[ws])) ws++;
    if (ws >= len) return false;
    size_t end = len;
    while (end > ws && isspace((unsigned char)p[end - 1])) end--;
    size_t tlen = end - ws;
    if (p[ws] != '{' && p[ws] != '[' &&
        memchr(p + ws, ' ', tlen) == NULL && memchr(p + ws, '\n', tlen) == NULL) {
        Buf decoded;
        buf_init(&decoded);
        if (try_base64url_decode_json(p + ws, tlen, &decoded)) {
            size_t dws = 0;
            while (dws < decoded.len && isspace((unsigned char)decoded.data[dws])) dws++;
            if (dws < decoded.len && (decoded.data[dws] == '{' || decoded.data[dws] == '[')) {
                JsonCur dcur = { decoded.data, decoded.len, dws };
                bool hit = batch_json_value_bypasses_daemon(&dcur, 0, false);
                buf_free(&decoded);
                if (hit) return true;
            } else {
                buf_free(&decoded);
            }
        } else {
            buf_free(&decoded);
        }
    }
    if (p[ws] == '{' || p[ws] == '[') {
        JsonCur cur = { p, len, ws };
        if (batch_json_value_bypasses_daemon(&cur, 0, false)) return true;
        json_skip_ws(&cur);
        if (cur.pos < len) {
            Buf slice;
            buf_init(&slice);
            bool hit = false;
            if (buf_append(&slice, p + ws, len - ws) && memchr(slice.data, '\0', slice.len) == NULL) {
                hit = regex_match_icase("\"(cmd|op|command|tool)\"[[:space:]]*:[[:space:]]*\"([^\"[:cntrl:]]*;;)?[[:space:]]*(plexer[[:space:]]+)?(patch|edit|rename|move|refactor|test|health)([^[:alnum:]_]|$)", slice.data);
            }
            buf_free(&slice);
            if (hit) return true;
            if (batch_cmd_line_bypasses_daemon(p + ws, len - ws)) return true;
        }
        return false;
    }
    return batch_cmd_line_bypasses_daemon(p + ws, len - ws);
}

static bool batch_payload_bypasses_daemon(const char *sub, int argc, char **argv, const CliStdinState *stdin_st) {
    if (strcmp(sub, "batch") != 0 && strcmp(sub, "_batch") != 0) return false;
    bool after_dd = false;
    for (int i = 2; i < argc; i++) {
        const char *tok = argv[i];
        if (!after_dd) {
            if (strcmp(tok, "--") == 0) { after_dd = true; continue; }
            if (is_batch_value_flag(tok, false)) { i++; continue; }
            if (is_batch_value_flag(tok, true)) continue;
            if (tok[0] == '-') continue;
        }
        if (batch_text_bypasses_daemon(tok, strlen(tok))) return true;
    }
    if (stdin_st && stdin_st->read && stdin_st->buf.data && stdin_st->buf.len > 0) {
        if (batch_text_bypasses_daemon(stdin_st->buf.data, stdin_st->buf.len)) return true;
    }
    return false;
}

static int run_cli_mode(const char *pkg_root, int argc, char **argv) {
    const char *sub = (argc >= 2) ? argv[1] : "";

    /* Internal subcommands bypass disabled gate just like bin/plexer.js */
    if (strcmp(sub, "_hook") == 0 || strcmp(sub, "_daemon") == 0) {
        exec_node_cli(pkg_root, argc, argv);
    }

    /* Disabled check (exact parity with bin/plexer.js) */
    if (env_eq("PLEXER_DISABLED", "1")) {
        const char msg[] = "plexer: command not available in this environment\n";
        (void)write_all_fd(STDERR_FILENO, msg, sizeof(msg) - 1);
        return 127;
    }

    /* Fast-path version / -v / -V / --version */
    if (is_cli_version_arg(argc, sub)) {
        if (try_cli_fast_version(pkg_root, sub)) return 0;
        exec_node_cli(pkg_root, argc, argv);
    }

    if (!cli_is_daemon_eligible(argc, argv)) {
        exec_node_cli(pkg_root, argc, argv);
    }

    Buf sock_path;
    buf_init(&sock_path);
    if (!resolve_socket_path(&sock_path)) {
        buf_free(&sock_path);
        exec_node_cli(pkg_root, argc, argv);
    }

    /* Connect BEFORE touching stdin */
    errno = 0;
    int fd = connect_unix_timeout(sock_path.data, CLI_CONNECT_TIMEOUT_MS);
    int conn_err = errno;
    if (fd < 0) {
        buf_free(&sock_path);
        if (conn_err == EACCES || conn_err == EPERM || conn_err == EROFS || conn_err == ENOTSUP) {
            (void)setenv("PLEXER_NO_DAEMON", "1", 1);
        }
        exec_node_cli(pkg_root, argc, argv);
    }

    CliStdinState stdin_st = { { NULL, 0, 0 }, false, false };
    if (!maybe_read_batch_stdin(sub, argc, argv, &stdin_st)) {
        close(fd);
        buf_free(&sock_path);
        bool rewind_ok = rewind_stdin(&stdin_st.buf, stdin_st.exceeded);
        buf_free(&stdin_st.buf);
        if (!rewind_ok) {
            const char msg[] = "plexer: failed to rewind stdin for CLI fallback\n";
            (void)write_all_fd(STDERR_FILENO, msg, sizeof(msg) - 1);
            return 1;
        }
        exec_node_cli(pkg_root, argc, argv);
    }

    if (batch_payload_bypasses_daemon(sub, argc, argv, &stdin_st)) {
        close(fd);
        buf_free(&sock_path);
        bool rewind_ok = !stdin_st.read || rewind_stdin(&stdin_st.buf, false);
        buf_free(&stdin_st.buf);
        if (!rewind_ok) {
            const char msg[] = "plexer: failed to rewind stdin for CLI fallback\n";
            (void)write_all_fd(STDERR_FILENO, msg, sizeof(msg) - 1);
            return 1;
        }
        exec_node_cli(pkg_root, argc, argv);
    }

    Buf ver, code_stamp, token, req, resp_line;
    buf_init(&ver);
    buf_init(&code_stamp);
    buf_init(&token);
    buf_init(&req);
    buf_init(&resp_line);

    (void)read_daemon_token(sock_path.data, &token);
    buf_free(&sock_path);

    char cwd_buf[PATH_MAX];
    const char *cwd = getcwd(cwd_buf, sizeof(cwd_buf)) ? cwd_buf : "";
    bool ok = compute_code_stamp(pkg_root, &ver, &code_stamp);
    if (ok) {
        CliReqCtx req_ctx = { argc, argv, ver.data, code_stamp.data, token.data, cwd, resolve_env_session_id(), &stdin_st };
        ok = build_cli_request(&req, &req_ctx);
    }

    int rpc_timeout = (strcmp(sub, "batch") == 0 || strcmp(sub, "_batch") == 0)
        ? CLI_BATCH_TIMEOUT_MS
        : ((strcmp(sub, "health") == 0 || strcmp(sub, "diag") == 0) ? CLI_HEALTH_TIMEOUT_MS : CLI_RPC_TIMEOUT_MS);
    long long custom_cli_rt = 0;
    if (parse_opt_int(getenv("PLEXER_CLI_RPC_TIMEOUT_MS"), &custom_cli_rt) && custom_cli_rt >= 50 && custom_cli_rt <= 120000) {
        rpc_timeout = (int)custom_cli_rt;
    }
    int64_t deadline = monotonic_ms() + (int64_t)rpc_timeout;
    bool req_sent = false;
    bool read_timed_out = false;
    if (ok) {
        req_sent = sock_write_all_timeout(fd, req.data, req.len, deadline);
        ok = req_sent;
    }
    if (ok) ok = sock_read_line_timeout(fd, &resp_line, RPC_RESP_MAX_BYTES, deadline, &read_timed_out);
    close(fd);

    int exit_code = 0;
    bool stale = false;
    bool handled = ok && try_dispatch_cli_response(&resp_line, &ver, &code_stamp, &exit_code, &stale);

    buf_free(&resp_line);
    buf_free(&req);
    buf_free(&token);
    buf_free(&code_stamp);
    buf_free(&ver);

    if (handled) {
        buf_free(&stdin_st.buf);
        return exit_code;
    }

    /* Only a complete newline-terminated request can execute. Stale daemons reject it before dispatch. */
    if (req_sent && !stale) {
        const char *reason = read_timed_out ? "timed out" : "failed";
        fprintf(stderr, "plexer: daemon RPC %s while request was in flight; not re-executing locally to prevent duplicate side effects (re-run with --no-daemon or PLEXER_NO_DAEMON=1)\n", reason);
        buf_free(&stdin_st.buf);
        return read_timed_out ? 124 : 1;
    }

    bool rewind_ok = !stdin_st.read || rewind_stdin(&stdin_st.buf, false);
    buf_free(&stdin_st.buf);
    if (!rewind_ok) {
        const char msg[] = "plexer: failed to rewind stdin for CLI fallback\n";
        (void)write_all_fd(STDERR_FILENO, msg, sizeof(msg) - 1);
        return 1;
    }
    exec_node_cli(pkg_root, argc, argv);
    return 127; /* unreachable */
}

/* ------------------------------------------------------------------------- */
/* Mode B — Hook fast-path (--hook <event> [hook-client-path])               */
/* ------------------------------------------------------------------------- */

static int parse_opt_bool(const char *raw) {
    if (!raw || raw[0] == '\0') return -1;
    const char *st = NULL;
    size_t sl = 0;
    trim_span(raw, &st, &sl);
    if (sl == 0 || sl > 8) return -1;
    char low[16];
    for (size_t i = 0; i < sl; i++) low[i] = (char)tolower((unsigned char)st[i]);
    low[sl] = '\0';
    if (strcmp(low, "1") == 0 || strcmp(low, "true") == 0 || strcmp(low, "yes") == 0 || strcmp(low, "on") == 0) return 1;
    if (strcmp(low, "0") == 0 || strcmp(low, "false") == 0 || strcmp(low, "no") == 0 || strcmp(low, "off") == 0) return 0;
    return -1;
}

static bool parse_opt_int(const char *raw, long long *out) {
    if (!raw || raw[0] == '\0') return false;
    const char *st = NULL;
    size_t sl = 0;
    trim_span(raw, &st, &sl);
    if (sl == 0) { *out = 0; return true; }
    if (sl >= 64) return false;
    char tmp[64];
    memcpy(tmp, st, sl);
    tmp[sl] = '\0';
    char *end = NULL;
    double d = strtod(tmp, &end);
    if (end != tmp + sl) return false;
    /* Reject NaN / Inf / out-of-range */
    if ((d != d) || ((d - d) != 0.0)) return false;
    if (d < -9e18 || d > 9e18) return false;
    long long iv = (long long)d;
    if ((double)iv > d) iv -= 1;
    *out = iv;
    return true;
}

static int strict_01(const char *v) {
    if (!v) return -1;
    if (strcmp(v, "1") == 0) return 1;
    if (strcmp(v, "0") == 0) return 0;
    return -1;
}

static int tri_state(const char *dis_key, const char *en_key) {
    if (parse_opt_bool(getenv(dis_key)) == 1) return 0;
    return parse_opt_bool(getenv(en_key));
}

static int no_flag(const char *key) {
    return parse_opt_bool(getenv(key)) == 1 ? 1 : -1;
}

static bool append_env_bool_field(Buf *b, bool *first, const char *key, int val) {
    if (val < 0) return true;
    if (!*first && !buf_append_char(b, ',')) return false;
    *first = false;
    return buf_append_json_str(b, key) && buf_append_char(b, ':') &&
           buf_append_str(b, val ? "true" : "false");
}

static bool append_env_int_field(Buf *b, bool *first, const char *key, const char *env_key) {
    long long v = 0;
    if (!parse_opt_int(getenv(env_key), &v)) return true;
    if (!*first && !buf_append_char(b, ',')) return false;
    *first = false;
    return buf_append_json_str(b, key) && buf_append_char(b, ':') && buf_append_ll(b, v);
}

static bool append_env_str_field(Buf *b, bool *first, const char *key, const char *val) {
    if (!val || val[0] == '\0') return true;
    if (!*first && !buf_append_char(b, ',')) return false;
    *first = false;
    return buf_append_json_str(b, key) && buf_append_char(b, ':') && buf_append_json_str(b, val);
}

static bool hooks_is_cmd_key(const Buf *key) {
    return buf_eq_cstr(key, "command") || buf_eq_cstr(key, "args");
}

static bool json_hooks_references_plexer(JsonCur *c, int depth, bool in_command_key) {
    if (depth > JSON_MAX_DEPTH) return false;
    json_skip_ws(c);
    if (c->pos >= c->len) return false;
    char ch = c->s[c->pos];
    if (ch == '"') {
        Buf val;
        buf_init(&val);
        bool ok = json_parse_string(c, in_command_key ? &val : NULL);
        bool hit = ok && in_command_key && val.data &&
                   (strstr(val.data, "plexer-hook-run") != NULL ||
                    strstr(val.data, "plexer-hooks") != NULL ||
                    strstr(val.data, "plexer _hook") != NULL ||
                    strstr(val.data, "plexer-hook-client") != NULL ||
                    strstr(val.data, "/plexer") != NULL ||
                    strstr(val.data, "\\plexer") != NULL);
        buf_free(&val);
        return hit;
    }
    if (ch == '[') {
        c->pos++;
        json_skip_ws(c);
        if (c->pos < c->len && c->s[c->pos] == ']') { c->pos++; return false; }
        for (;;) {
            if (json_hooks_references_plexer(c, depth + 1, in_command_key)) return true;
            json_skip_ws(c);
            if (c->pos >= c->len) return false;
            if (c->s[c->pos] == ',') { c->pos++; continue; }
            if (c->s[c->pos] == ']') { c->pos++; return false; }
            return false;
        }
    }
    if (ch == '{') return json_object_any_entry(c, depth, hooks_is_cmd_key, json_hooks_references_plexer);
    (void)json_skip_value(c, depth + 1);
    return false;
}

/* Parity with hasRepoAgentsHooksJson() in bin/plexer-hook-client.cjs */
static bool has_repo_agents_hooks_json(const char *start_dir) {
    if (!start_dir || start_dir[0] == '\0') return false;
    char cur[PATH_MAX];
    if (!realpath(start_dir, cur)) {
        if (strlen(start_dir) >= sizeof(cur)) return false;
        strcpy(cur, start_dir);
    }
    char home_res[PATH_MAX];
    home_res[0] = '\0';
    const char *home = resolve_home_dir();
    if (home) {
        if (!realpath(home, home_res)) {
            strncpy(home_res, home, sizeof(home_res) - 1);
            home_res[sizeof(home_res) - 1] = '\0';
        }
    }

    Buf cfg, content;
    buf_init(&cfg);
    buf_init(&content);
    bool found = false;
    for (int i = 0; i < 25 && cur[0] != '\0'; i++) {
        if (home_res[0] != '\0' && strcmp(cur, home_res) == 0) break;
        cfg.len = 0;
        content.len = 0;
        if (buf_append_str(&cfg, cur) && buf_append_str(&cfg, "/.agents/hooks.json") &&
            file_exists(cfg.data) && read_file_all(cfg.data, &content, 512U * 1024U) &&
            content.data && content.len > 0) {
            JsonCur jcur = { content.data, content.len, 0 };
            if (json_hooks_references_plexer(&jcur, 0, false)) {
                found = true;
                break;
            }
        }
        char *slash = strrchr(cur, '/');
        if (!slash) break;
        if (slash == cur) {
            if (cur[1] == '\0') break;
            cur[1] = '\0';
        } else {
            *slash = '\0';
        }
    }
    buf_free(&cfg);
    buf_free(&content);
    return found;
}

static bool build_hook_request(Buf *req, const char *event, const char *version, const char *token,
                               const char *pkg_root, const char *input_json, size_t input_len) {
    static const char *const mw_keys[] = {
        "PLEXER_NO_EXEC_COMPRESS", "PLEXER_EXEC_COMPRESS", "PLEXER_EXEC_MAX_BYTES",
        "PLEXER_NO_EXEC_CACHE", "PLEXER_EXEC_CACHE", "PLEXER_EXEC_CACHE_TTL_MS",
        "PLEXER_NO_SYNTAX_GUARD", "PLEXER_SYNTAX_GUARD", "PLEXER_NO_DOSSIER", "PLEXER_DOSSIER",
        "PLEXER_NO_TURN2_STARVATION", "PLEXER_TURN2_STARVATION", "PLEXER_NO_ANTI_DOUBLE_PAY",
        "PLEXER_ANTI_DOUBLE_PAY", "PLEXER_NO_TERSE", "PLEXER_TERSE",
        "PLEXER_QUALITY_PROFILE", "PLEXER_EXPLORE_EDIT_STAGE1_AT",
        "PLEXER_NO_MID_LOOP", "PLEXER_MID_LOOP",
        "PLEXER_NO_EXPLORE_GUARD", "PLEXER_EXPLORE_GUARD",
        "PLEXER_POST_EDIT_HUB_MIN_CALLERS"
    };

    if (!buf_append_str(req, "{\"id\":1,\"type\":\"hook\",\"close\":true,\"event\":") ||
        !buf_append_json_str(req, event) ||
        !buf_append_str(req, ",\"version\":") ||
        !buf_append_json_str(req, version ? version : "")) {
        return false;
    }
    if (token && token[0] != '\0') {
        if (!buf_append_str(req, ",\"token\":") || !buf_append_json_str(req, token)) return false;
    }
    if (!buf_append_str(req, ",\"input\":") ||
        !buf_append(req, input_json, input_len) ||
        !buf_append_str(req, ",\"envFlags\":{")) {
        return false;
    }

    bool first = true;
    int dis_hooks = (env_eq("PLEXER_DISABLE_HOOKS", "1") || env_eq("PLEXER_DISABLED", "1")) ? 1 : -1;
    if (!append_env_bool_field(req, &first, "disableHooks", dis_hooks)) return false;
    if (!append_env_bool_field(req, &first, "antigravityAgent", strict_01(getenv("ANTIGRAVITY_AGENT")))) return false;
    if (!append_env_bool_field(req, &first, "noCache", no_flag("PLEXER_NO_CACHE"))) return false;
    if (!append_env_bool_field(req, &first, "noRefresh", no_flag("PLEXER_NO_REFRESH"))) return false;
    if (!append_env_bool_field(req, &first, "noExecCompress", no_flag("PLEXER_NO_EXEC_COMPRESS"))) return false;
    if (!append_env_bool_field(req, &first, "noSyntaxGuard", no_flag("PLEXER_NO_SYNTAX_GUARD"))) return false;
    if (!append_env_bool_field(req, &first, "noDossier", no_flag("PLEXER_NO_DOSSIER"))) return false;
    if (!append_env_bool_field(req, &first, "noTurn2Starvation", no_flag("PLEXER_NO_TURN2_STARVATION"))) return false;
    if (!append_env_bool_field(req, &first, "noAntiDoublePay", no_flag("PLEXER_NO_ANTI_DOUBLE_PAY"))) return false;
    if (!append_env_bool_field(req, &first, "noExecCache", no_flag("PLEXER_NO_EXEC_CACHE"))) return false;
    if (!append_env_bool_field(req, &first, "execCompress", tri_state("PLEXER_NO_EXEC_COMPRESS", "PLEXER_EXEC_COMPRESS"))) return false;
    if (!append_env_bool_field(req, &first, "execCache", tri_state("PLEXER_NO_EXEC_CACHE", "PLEXER_EXEC_CACHE"))) return false;
    if (!append_env_int_field(req, &first, "execCacheTtlMs", "PLEXER_EXEC_CACHE_TTL_MS")) return false;
    if (!append_env_bool_field(req, &first, "syntaxGuard", tri_state("PLEXER_NO_SYNTAX_GUARD", "PLEXER_SYNTAX_GUARD"))) return false;
    if (!append_env_bool_field(req, &first, "dossier", tri_state("PLEXER_NO_DOSSIER", "PLEXER_DOSSIER"))) return false;
    if (!append_env_bool_field(req, &first, "turn2Starvation", tri_state("PLEXER_NO_TURN2_STARVATION", "PLEXER_TURN2_STARVATION"))) return false;
    if (!append_env_bool_field(req, &first, "antiDoublePayTurn0", tri_state("PLEXER_NO_ANTI_DOUBLE_PAY", "PLEXER_ANTI_DOUBLE_PAY"))) return false;
    if (!append_env_bool_field(req, &first, "terse", tri_state("PLEXER_NO_TERSE", "PLEXER_TERSE"))) return false;
    if (!append_env_int_field(req, &first, "execMaxBytes", "PLEXER_EXEC_MAX_BYTES")) return false;
    if (!append_env_str_field(req, &first, "qualityProfile", env_nonempty("PLEXER_QUALITY_PROFILE"))) return false;
    if (!append_env_int_field(req, &first, "exploreEditStage1At", "PLEXER_EXPLORE_EDIT_STAGE1_AT")) return false;
    if (!append_env_bool_field(req, &first, "midLoop", tri_state("PLEXER_NO_MID_LOOP", "PLEXER_MID_LOOP"))) return false;
    if (!append_env_bool_field(req, &first, "exploreGuard", tri_state("PLEXER_NO_EXPLORE_GUARD", "PLEXER_EXPLORE_GUARD"))) return false;
    if (!append_env_int_field(req, &first, "postEditHubMinCallers", "PLEXER_POST_EDIT_HUB_MIN_CALLERS")) return false;

    /* middlewareEnv */
    size_t mw_count = 0;
    for (size_t i = 0; i < sizeof(mw_keys) / sizeof(mw_keys[0]); i++) {
        if (env_nonempty(mw_keys[i]) != NULL) mw_count++;
    }
    if (mw_count > 0) {
        if (!first && !buf_append_char(req, ',')) return false;
        first = false;
        if (!buf_append_str(req, "\"middlewareEnv\":{")) return false;
        bool mw_first = true;
        for (size_t i = 0; i < sizeof(mw_keys) / sizeof(mw_keys[0]); i++) {
            const char *v = env_nonempty(mw_keys[i]);
            if (!v) continue;
            if (!mw_first && !buf_append_char(req, ',')) return false;
            mw_first = false;
            if (!buf_append_json_str(req, mw_keys[i]) ||
                !buf_append_char(req, ':') ||
                !buf_append_json_str(req, v)) {
                return false;
            }
        }
        if (!buf_append_char(req, '}')) return false;
    }

    const char *plugin_root = env_nonempty("PLUGIN_ROOT");
    if (!plugin_root) plugin_root = pkg_root;
    if (!append_env_str_field(req, &first, "pluginRoot", plugin_root)) return false;

    char cwd_buf[PATH_MAX];
    const char *cwd = getcwd(cwd_buf, sizeof(cwd_buf)) ? cwd_buf : "";
    if (!append_env_str_field(req, &first, "callerCwd", cwd)) return false;

    if (!append_env_str_field(req, &first, "claudeProjectDir", env_nonempty("CLAUDE_PROJECT_DIR"))) return false;
    if (!append_env_str_field(req, &first, "codexProjectDir", env_nonempty("CODEX_PROJECT_DIR"))) return false;
    if (!append_env_str_field(req, &first, "geminiProjectDir", env_nonempty("GEMINI_PROJECT_DIR"))) return false;
    if (!append_env_str_field(req, &first, "antigravityProjectDir", env_nonempty("ANTIGRAVITY_PROJECT_DIR"))) return false;
    if (!append_env_str_field(req, &first, "antigravityWorkspacePaths", env_nonempty("ANTIGRAVITY_WORKSPACE_PATHS"))) return false;
    if (!append_env_str_field(req, &first, "plexerDir", env_nonempty("PLEXER_DIR"))) return false;
    if (!append_env_str_field(req, &first, "cursorProjectDir", env_nonempty("CURSOR_PROJECT_DIR"))) return false;
    if (!append_env_str_field(req, &first, "plexerSessionId", env_nonempty("PLEXER_SESSION_ID"))) return false;
    if (!append_env_str_field(req, &first, "antigravityConversationId", env_nonempty("ANTIGRAVITY_CONVERSATION_ID"))) return false;
    const char *claude_sid = env_nonempty("CLAUDE_CODE_SESSION_ID");
    if (!append_env_str_field(req, &first, "claudeSessionId", claude_sid ? claude_sid : env_nonempty("CLAUDE_SESSION_ID"))) return false;
    if (!append_env_str_field(req, &first, "codexThreadId", env_nonempty("CODEX_THREAD_ID"))) return false;
    if (!append_env_str_field(req, &first, "codexSessionId", env_nonempty("CODEX_SESSION_ID"))) return false;
    if (!append_env_str_field(req, &first, "cursorTraceId", env_nonempty("CURSOR_TRACE_ID"))) return false;

    return buf_append_str(req, "}}\n");
}

static bool is_pre_bypass_event(const char *e) {
    return e && (strcmp(e, "agy-pre-tool") == 0 || strcmp(e, "pre-tool-use") == 0 ||
                 strcmp(e, "claude-pre-tool") == 0 || strcmp(e, "codex-pre-tool") == 0 ||
                 strcmp(e, "gemini-before-tool") == 0);
}

static bool is_post_bypass_event(const char *e) {
    return e && (strcmp(e, "agy-post-tool") == 0 || strcmp(e, "post-tool-use") == 0 ||
                 strcmp(e, "post-tool") == 0 || strcmp(e, "codex-post-tool") == 0 ||
                 strcmp(e, "codex-post-edit") == 0 || strcmp(e, "gemini-after-tool") == 0);
}

typedef struct {
    const char *pattern;
    regex_t re;
    bool valid;
} CachedRegex;

static bool regex_match_icase(const char *pattern, const char *text) {
    static CachedRegex cache[REGEX_CACHE_MAX];
    static size_t cache_len = 0;
    const regex_t *compiled = NULL;
    for (size_t i = 0; i < cache_len; i++) {
        if (strcmp(cache[i].pattern, pattern) == 0) {
            if (!cache[i].valid) return true;
            compiled = &cache[i].re;
            break;
        }
    }
    if (!compiled && cache_len < REGEX_CACHE_MAX) {
        CachedRegex *slot = &cache[cache_len++];
        slot->pattern = pattern;
        slot->valid = (regcomp(&slot->re, pattern, REG_EXTENDED | REG_ICASE | REG_NOSUB) == 0);
        if (!slot->valid) return true;
        compiled = &slot->re;
    }
    if (compiled) {
        return regexec(compiled, text ? text : "", 0, NULL, 0) == 0;
    }
    regex_t re;
    if (regcomp(&re, pattern, REG_EXTENDED | REG_ICASE | REG_NOSUB) != 0) return true;
    int rc = regexec(&re, text ? text : "", 0, NULL, 0);
    regfree(&re);
    return rc == 0;
}

static bool parse_cmd_value(JsonCur *c, Buf *cmd_out) {
    json_skip_ws(c);
    if (c->pos >= c->len) return false;
    if (c->s[c->pos] == '"') return json_parse_string(c, cmd_out);
    if (c->s[c->pos] != '[') return json_skip_value(c, 1);
    c->pos++;
    json_skip_ws(c);
    if (c->pos < c->len && c->s[c->pos] == ']') { c->pos++; return true; }
    Buf items[3];
    for (int i = 0; i < 3; i++) buf_init(&items[i]);
    Buf joined, cur;
    buf_init(&joined);
    buf_init(&cur);
    int count = 0;
    bool ok = false;
    for (;;) {
        json_skip_ws(c);
        cur.len = 0;
        if (c->pos < c->len && c->s[c->pos] == '"') {
            if (!json_parse_string(c, &cur)) goto done;
        } else {
            if (!json_skip_value(c, 1)) goto done;
        }
        if (count < 3 && cur.data) (void)buf_append(&items[count], cur.data, cur.len);
        if (count > 0) (void)buf_append_char(&joined, ' ');
        if (cur.data && cur.len > 0) (void)buf_append(&joined, cur.data, cur.len);
        count++;
        json_skip_ws(c);
        if (c->pos < c->len && c->s[c->pos] == ',') { c->pos++; continue; }
        if (c->pos < c->len && c->s[c->pos] == ']') { c->pos++; ok = true; break; }
        goto done;
    }
    if (ok) {
        if (count == 3 && items[1].data && regex_match_icase("^-[a-z]*c$", items[1].data)) {
            cmd_out->len = 0;
            if (items[2].data) (void)buf_append(cmd_out, items[2].data, items[2].len);
        } else {
            cmd_out->len = 0;
            if (joined.data) (void)buf_append(cmd_out, joined.data, joined.len);
        }
    }
done:
    for (int i = 0; i < 3; i++) buf_free(&items[i]);
    buf_free(&joined);
    buf_free(&cur);
    return ok;
}

static bool parse_args_object(JsonCur *c, Buf *cmd_out, bool *is_daemon_out) {
    json_skip_ws(c);
    if (c->pos >= c->len || c->s[c->pos] != '{') return json_skip_value(c, 1);
    c->pos++;
    json_skip_ws(c);
    if (c->pos < c->len && c->s[c->pos] == '}') { c->pos++; return true; }
    Buf key;
    buf_init(&key);
    bool ok = false;
    for (;;) {
        json_skip_ws(c);
        if (!json_parse_string(c, &key)) goto done;
        json_skip_ws(c);
        if (c->pos >= c->len || c->s[c->pos] != ':') goto done;
        c->pos++;
        json_skip_ws(c);
        const char *k = key.data ? key.data : "";
        if ((strcmp(k, "CommandLine") == 0 || strcmp(k, "command") == 0 || strcmp(k, "cmd") == 0) && cmd_out->len == 0) {
            if (!parse_cmd_value(c, cmd_out)) goto done;
        } else if (strcmp(k, "IsDaemon") == 0 && c->pos < c->len && (c->s[c->pos] == 't' || c->s[c->pos] == 'f')) {
            bool b = false;
            if (!parse_json_bool(c, &b)) goto done;
            if (b) *is_daemon_out = true;
        } else {
            if (!json_skip_value(c, 1)) goto done;
        }
        json_skip_ws(c);
        if (c->pos < c->len && c->s[c->pos] == ',') { c->pos++; continue; }
        if (c->pos < c->len && c->s[c->pos] == '}') { c->pos++; ok = true; break; }
        goto done;
    }
done:
    buf_free(&key);
    return ok;
}

static bool parse_tool_call_object(JsonCur *c, Buf *name_out, Buf *cmd_out, bool *is_daemon_out) {
    json_skip_ws(c);
    if (c->pos >= c->len || c->s[c->pos] != '{') return json_skip_value(c, 1);
    c->pos++;
    json_skip_ws(c);
    if (c->pos < c->len && c->s[c->pos] == '}') { c->pos++; return true; }
    Buf key;
    buf_init(&key);
    bool ok = false;
    for (;;) {
        json_skip_ws(c);
        if (!json_parse_string(c, &key)) goto done;
        json_skip_ws(c);
        if (c->pos >= c->len || c->s[c->pos] != ':') goto done;
        c->pos++;
        json_skip_ws(c);
        const char *k = key.data ? key.data : "";
        if (strcmp(k, "name") == 0 && c->pos < c->len && c->s[c->pos] == '"') {
            if (!json_parse_string(c, name_out)) goto done;
        } else if (strcmp(k, "args") == 0 && c->pos < c->len && c->s[c->pos] == '{') {
            if (!parse_args_object(c, cmd_out, is_daemon_out)) goto done;
        } else {
            if (!json_skip_value(c, 1)) goto done;
        }
        json_skip_ws(c);
        if (c->pos < c->len && c->s[c->pos] == ',') { c->pos++; continue; }
        if (c->pos < c->len && c->s[c->pos] == '}') { c->pos++; ok = true; break; }
        goto done;
    }
done:
    buf_free(&key);
    return ok;
}

static bool can_fast_bypass_tool(const char *event, const char *json, size_t len) {
    bool is_post = is_post_bypass_event(event);
    bool is_pre = is_pre_bypass_event(event);
    if (!is_post && !is_pre) return false;

    JsonCur c = { json, len, 0 };
    json_skip_ws(&c);
    if (c.pos >= c.len || c.s[c.pos] != '{') return false;
    c.pos++;
    json_skip_ws(&c);
    if (c.pos < c.len && c.s[c.pos] == '}') return is_post;

    Buf key, tool_name, cmd;
    buf_init(&key);
    buf_init(&tool_name);
    buf_init(&cmd);
    bool is_daemon = false;
    bool parsed = false;

    for (;;) {
        json_skip_ws(&c);
        if (!json_parse_string(&c, &key)) goto done;
        json_skip_ws(&c);
        if (c.pos >= c.len || c.s[c.pos] != ':') goto done;
        c.pos++;
        json_skip_ws(&c);
        const char *k = key.data ? key.data : "";
        if (strcmp(k, "toolCall") == 0 && c.pos < c.len && c.s[c.pos] == '{') {
            if (!parse_tool_call_object(&c, &tool_name, &cmd, &is_daemon)) goto done;
        } else if ((strcmp(k, "tool_name") == 0 || strcmp(k, "toolName") == 0) &&
                   tool_name.len == 0 && c.pos < c.len && c.s[c.pos] == '"') {
            if (!json_parse_string(&c, &tool_name)) goto done;
        } else if ((strcmp(k, "tool_input") == 0 || strcmp(k, "args") == 0) &&
                   cmd.len == 0 && c.pos < c.len && c.s[c.pos] == '{') {
            if (!parse_args_object(&c, &cmd, &is_daemon)) goto done;
        } else {
            if (!json_skip_value(&c, 1)) goto done;
        }
        json_skip_ws(&c);
        if (c.pos < c.len && c.s[c.pos] == ',') { c.pos++; continue; }
        if (c.pos < c.len && c.s[c.pos] == '}') { c.pos++; parsed = true; break; }
        goto done;
    }

done:
    buf_free(&key);
    bool bypass = false;
    if (parsed) {
        const char *tn = NULL;
        size_t tlen = 0;
        trim_span(tool_name.data ? tool_name.data : "", &tn, &tlen);
        Buf trimmed_tn;
        buf_init(&trimmed_tn);
        if (tlen > 0) (void)buf_append(&trimmed_tn, tn, tlen);
        const char *tstr = trimmed_tn.data ? trimmed_tn.data : "";
        const char *cstr = cmd.data ? cmd.data : "";

        if (is_pre && tlen == 0) {
            bypass = false;
        } else if (tlen > 0 && !regex_match_icase(
                       is_post
                           ? "^(read_file|view_file|Read|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|Edit|Write|MultiEdit|apply_patch|replace|run_command|Bash|run_shell_command|shell|exec_command|shell_command|local_shell|enter_plan_mode|EnterPlanMode|exit_plan_mode|ExitPlanMode)$"
                           : "^(read_file|view_file|Read|read|run_command|Bash|run_shell_command|shell|exec_command|shell_command|local_shell|grep_search|Grep|find_by_name|Glob)$",
                       tstr)) {
            bypass = true;
        } else if (!regex_match_icase("^(run_command|Bash|run_shell_command|shell|exec_command|shell_command|local_shell)$", tstr)) {
            bypass = false;
        } else if (is_post) {
            if ((strcmp(event, "agy-post-tool") == 0 && regex_match_icase("^plexer[[:space:]]", cstr)) ||
                regex_match_icase("(^|[^[:alnum:]_])plexer[[:space:]]+(exec|patch|edit|rename|move|refactor|build|health|init|uninstall|batch|_batch)([^[:alnum:]_]|$)", cstr)) {
                bypass = false;
            } else {
                bypass = !regex_match_icase(
                    "(^|[^[:alnum:]_])git[[:space:]]+(checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash[[:space:]]+(pop|apply))([^[:alnum:]_]|$)"
                    "|(^|[[:space:];/\\\\\"'`])(sed|perl)[[:space:]]+-i"
                    "|(^|[[:space:];/\\\\\"'`])(e?grep|fgrep|rg)([^[:alnum:]_]|$)"
                    "|(^|[^[:alnum:]_])git[[:space:]]+(-C[[:space:]]+[^[:space:]]+[[:space:]]+)?grep([^[:alnum:]_]|$)"
                    "|(^|[^[:alnum:]_])(python3?|node)[[:space:]]+-[ce]([^[:alnum:]_]|$)"
                    "|(^|[^[:alnum:]_])(tee|mv|rm|cp)[[:space:]]+"
                    "|>{1,2}"
                    "|(^|[^[:alnum:]_])(node[[:space:]]+--test|npm[[:space:]]+(run[[:space:]]+)?(test|build|lint|typecheck|check|install|ci)|pnpm[[:space:]]+(test|build|lint|install)|yarn[[:space:]]+(test|build|lint)|bun[[:space:]]+test|pytest|python3?[[:space:]]+-m[[:space:]]+(pytest|unittest)|vitest|jest|mocha|ava|go[[:space:]]+(test|build|vet)|cargo[[:space:]]+(test|check|clippy|build)|tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|selene|stylua|luau-lsp|lune|make|cmake|mvn|gradle|dotnet)([^[:alnum:]_]|$)",
                    cstr);
            }
        } else if (regex_match_icase("(^|[[:space:];/\\\\\"'`])plexer([^[:alnum:]_]|$)", cstr)) {
            bypass = false;
        } else if (is_daemon) {
            bypass = true;
        } else {
            bypass = !regex_match_icase(
                "(^|[[:space:];/\\\\\"'`])(plexer|cat|head|tail|sed|nl|e?grep|fgrep|rg|find|fd|tree|node|npm|pnpm|yarn|bun|npx|pytest|python3?|vitest|jest|go|cargo|tsc|eslint|biome|ruff|mypy|pyright|selene|stylua|luau-lsp|luau|lune|flake8|gh|perl|ruby|tee|awk|gawk|mawk|set|make|cmake|mvn|gradle|dotnet|uv|poetry|docker|kubectl|terraform)([^[:alnum:]_]|$)"
                "|(^|[^[:alnum:]_])git[[:space:]]+(-C[[:space:]]+[^[:space:]]+[[:space:]]+)?(grep|diff|log|show|blame)([^[:alnum:]_]|$)"
                "|>{1,2}|\n",
                cstr);
        }
        buf_free(&trimmed_tn);
    }
    buf_free(&tool_name);
    buf_free(&cmd);
    return bypass;
}

typedef struct {
    const char *pkg_root;
    const char *event;
    const char *hook_client_path;
    const char *fallback_out;
    const char *test_stdin;
    bool used_fd0;
    bool stdin_exceeded;
    bool stdin_loaded;
    Buf raw_stdin;
    Buf compact_json;
} HookSession;

static void hook_compact_stdin_json(HookSession *hs) {
    const char *st = NULL;
    size_t sl = 0;
    trim_span(hs->raw_stdin.data ? hs->raw_stdin.data : "", &st, &sl);
    if (sl == 0 || !json_validate_and_compact(st, sl, &hs->compact_json)) {
        hs->compact_json.len = 0;
        (void)buf_append_str(&hs->compact_json, "{}");
    }
}

static bool is_turn0_hook_event(const char *ev) {
    if (!ev) return false;
    return strcmp(ev, "prompt") == 0 ||
           strcmp(ev, "codex-prompt") == 0 ||
           strcmp(ev, "agy-pre-invocation") == 0 ||
           strcmp(ev, "user-prompt-submit") == 0 ||
           strcmp(ev, "gemini-before-agent") == 0 ||
           strcmp(ev, "cursor-before-submit") == 0;
}

static int hook_fallback_exec_or_125(HookSession *hs, bool allow_exec, bool exceeded) {
    bool needs_rewind = hs->used_fd0 && (hs->stdin_loaded || hs->raw_stdin.len > 0 || exceeded);
    bool rewind_ok = true;
    if (needs_rewind) {
        if (!allow_exec || !hs->hook_client_path) {
            rewind_ok = (lseek(STDIN_FILENO, 0, SEEK_SET) == 0) || rewind_stdin(&hs->raw_stdin, exceeded);
        } else {
            rewind_ok = rewind_stdin(&hs->raw_stdin, exceeded);
        }
    }
    if (allow_exec && hs->hook_client_path && rewind_ok) {
        char *ev_copy = dup_cstr(hs->event ? hs->event : "");
        buf_free(&hs->compact_json);
        buf_free(&hs->raw_stdin);
        if (ev_copy) {
            char *fargv[1] = { ev_copy };
            exec_node_script(hs->hook_client_path, 1, fargv);
            free(ev_copy);
        }
    }
    buf_free(&hs->compact_json);
    buf_free(&hs->raw_stdin);
    return 125;
}

static bool hook_try_fast_bypass(HookSession *hs, int *rc_out) {
    if (!is_pre_bypass_event(hs->event) && !is_post_bypass_event(hs->event)) return false;
    bool read_ok = hs->test_stdin != NULL
        ? buf_append_str(&hs->raw_stdin, hs->test_stdin)
        : (read_stdin_limited(&hs->raw_stdin, STDIN_RPC_MAX_BYTES, &hs->stdin_exceeded) && !hs->stdin_exceeded);
    if (!read_ok) {
        if (!hs->stdin_exceeded && hs->raw_stdin.len > 0) {
            /* Timeout or read error after partial stdin: fail open rather than feeding truncated JSON to Node. */
            buf_free(&hs->compact_json);
            buf_free(&hs->raw_stdin);
            (void)write_all_fd(STDOUT_FILENO, hs->fallback_out, strlen(hs->fallback_out));
            *rc_out = 0;
            return true;
        }
        *rc_out = hook_fallback_exec_or_125(hs, hs->used_fd0, hs->stdin_exceeded);
        return true;
    }
    hs->stdin_loaded = true;
    hook_compact_stdin_json(hs);
    if (can_fast_bypass_tool(hs->event, hs->compact_json.data, hs->compact_json.len)) {
        buf_free(&hs->compact_json);
        buf_free(&hs->raw_stdin);
        (void)write_all_fd(STDOUT_FILENO, hs->fallback_out, strlen(hs->fallback_out));
        *rc_out = 0;
        return true;
    }
    return false;
}

static int hook_connect_daemon(void) {
    if (env_eq("PLEXER_NO_DAEMON", "1")) return -1;
    Buf sock_path;
    buf_init(&sock_path);
    if (!resolve_socket_path(&sock_path)) {
        buf_free(&sock_path);
        return -1;
    }
    int connect_ms = HOOK_CONNECT_TIMEOUT_MS;
    long long custom_ct = 0;
    if (parse_opt_int(getenv("PLEXER_HOOK_CONNECT_TIMEOUT_MS"), &custom_ct) && custom_ct >= 10 && custom_ct <= 5000) {
        connect_ms = (int)custom_ct;
    }
    int fd = connect_unix_timeout(sock_path.data, connect_ms);
    buf_free(&sock_path);
    return fd;
}

static bool hook_ensure_stdin_loaded(HookSession *hs, int fd, int *rc_out) {
    if (hs->stdin_loaded) return true;
    if (hs->test_stdin != NULL) {
        if (!buf_append_str(&hs->raw_stdin, hs->test_stdin)) {
            close(fd);
            buf_free(&hs->compact_json);
            buf_free(&hs->raw_stdin);
            *rc_out = 125;
            return false;
        }
    } else if (!read_stdin_limited(&hs->raw_stdin, STDIN_RPC_MAX_BYTES, &hs->stdin_exceeded) || hs->stdin_exceeded) {
        close(fd);
        if (hs->hook_client_path && hs->stdin_exceeded) {
            (void)hook_fallback_exec_or_125(hs, true, true);
        }
        buf_free(&hs->compact_json);
        buf_free(&hs->raw_stdin);
        (void)write_all_fd(STDOUT_FILENO, hs->fallback_out, strlen(hs->fallback_out));
        *rc_out = 0;
        return false;
    }
    hs->stdin_loaded = true;
    hook_compact_stdin_json(hs);
    return true;
}

static bool has_local_plexer_hook_cfg(const char *start_dir, const char *rel_cfg,
                                      const char *rel_check, const char *skip_parent_dir) {
    if (!start_dir || start_dir[0] == '\0' || !rel_cfg) return false;
    char cur[PATH_MAX];
    if (!realpath(start_dir, cur)) {
        if (strlen(start_dir) >= sizeof(cur)) return false;
        strcpy(cur, start_dir);
    }
    char home_res[PATH_MAX];
    home_res[0] = '\0';
    const char *home = resolve_home_dir();
    if (home) {
        if (!realpath(home, home_res)) {
            strncpy(home_res, home, sizeof(home_res) - 1);
            home_res[sizeof(home_res) - 1] = '\0';
        }
    }

    Buf cfg, chk, content;
    buf_init(&cfg);
    buf_init(&chk);
    buf_init(&content);
    bool found = false;
    for (int i = 0; i < 25 && cur[0] != '\0'; i++) {
        if (home_res[0] != '\0' && strcmp(cur, home_res) == 0) break;
        cfg.len = 0;
        chk.len = 0;
        content.len = 0;
        if (buf_append_str(&cfg, cur) && buf_append_char(&cfg, '/') && buf_append_str(&cfg, rel_cfg)) {
            bool skip = false;
            if (skip_parent_dir && skip_parent_dir[0] != '\0') {
                const char *last_sl = strrchr(cfg.data, '/');
                if (last_sl) {
                    size_t dlen = (size_t)(last_sl - cfg.data);
                    if (strlen(skip_parent_dir) == dlen && strncmp(cfg.data, skip_parent_dir, dlen) == 0) skip = true;
                }
            }
            bool chk_ok = true;
            if (!skip && rel_check && rel_check[0] != '\0') {
                chk_ok = buf_append_str(&chk, cur) && buf_append_char(&chk, '/') &&
                         buf_append_str(&chk, rel_check) && file_exists(chk.data);
            }
            if (!skip && chk_ok && file_exists(cfg.data) &&
                read_file_all(cfg.data, &content, 512U * 1024U) &&
                content.data && strstr(content.data, "plexer-hooks.cjs") != NULL) {
                found = true;
                break;
            }
        }
        char *slash = strrchr(cur, '/');
        if (!slash) break;
        if (slash == cur) {
            if (cur[1] == '\0') break;
            cur[1] = '\0';
        } else {
            *slash = '\0';
        }
    }
    buf_free(&cfg);
    buf_free(&chk);
    buf_free(&content);
    return found;
}

static bool path_has_prefix_dir(const char *path, const char *dir_prefix) {
    if (!path || !dir_prefix || dir_prefix[0] == '\0') return false;
    size_t n = strlen(dir_prefix);
    return strncmp(path, dir_prefix, n) == 0 && (path[n] == '/' || (n > 0 && dir_prefix[n - 1] == '/'));
}

static bool hook_has_global_shim_dedup(const HookSession *hs) {
    if (!hs->hook_client_path || hs->test_stdin != NULL) return false;
    const char *base = strrchr(hs->hook_client_path, '/');
    if (strcmp(base ? base + 1 : hs->hook_client_path, "plexer-hooks.cjs") != 0) return false;

    char shim_res[PATH_MAX];
    if (!realpath(hs->hook_client_path, shim_res)) {
        if (strlen(hs->hook_client_path) >= sizeof(shim_res)) return false;
        strcpy(shim_res, hs->hook_client_path);
    }
    const char *home = resolve_home_dir();
    if (!home || home[0] == '\0') return false;
    char home_res[PATH_MAX];
    if (!realpath(home, home_res)) {
        if (strlen(home) >= sizeof(home_res)) return false;
        strcpy(home_res, home);
    }

    char skip_dir[PATH_MAX];
    skip_dir[0] = '\0';
    strncpy(skip_dir, shim_res, sizeof(skip_dir) - 1);
    skip_dir[sizeof(skip_dir) - 1] = '\0';
    for (int up = 0; up < 3; up++) {
        char *sl = strrchr(skip_dir, '/');
        if (sl && sl != skip_dir) *sl = '\0';
    }

    char cwd_buf[PATH_MAX];
    const char *cwd = getcwd(cwd_buf, sizeof(cwd_buf)) ? cwd_buf : "";
    Buf pfx;
    buf_init(&pfx);
    bool dedup = false;

    /* 1. ~/.claude/helpers/plexer-hooks.cjs */
    if (buf_append_str(&pfx, home_res) && buf_append_str(&pfx, "/.claude/helpers") &&
        path_has_prefix_dir(shim_res, pfx.data)) {
        const char *start = env_nonempty("CLAUDE_PROJECT_DIR");
        dedup = has_local_plexer_hook_cfg(start ? start : cwd, ".claude/settings.json", ".claude/helpers/plexer-hooks.cjs", skip_dir);
    }
    /* 2. ~/.gemini/hooks/plexer/plexer-hooks.cjs */
    if (!dedup) {
        pfx.len = 0;
        if (buf_append_str(&pfx, home_res) && buf_append_str(&pfx, "/.gemini/hooks/plexer") &&
            path_has_prefix_dir(shim_res, pfx.data)) {
            const char *start = env_nonempty("GEMINI_PROJECT_DIR");
            dedup = has_local_plexer_hook_cfg(start ? start : cwd, ".gemini/settings.json", ".gemini/helpers/plexer-hooks.cjs", skip_dir);
        }
    }
    /* 3. $CODEX_HOME/hooks/plexer/plexer-hooks.cjs */
    if (!dedup) {
        pfx.len = 0;
        const char *ch = env_nonempty("CODEX_HOME");
        char ch_res[PATH_MAX];
        if (ch) {
            if (!realpath(ch, ch_res)) {
                strncpy(ch_res, ch, sizeof(ch_res) - 1);
                ch_res[sizeof(ch_res) - 1] = '\0';
            }
            (void)(buf_append_str(&pfx, ch_res) && buf_append_str(&pfx, "/hooks/plexer"));
        } else {
            (void)(buf_append_str(&pfx, home_res) && buf_append_str(&pfx, "/.codex/hooks/plexer"));
        }
        if (pfx.len > 0 && path_has_prefix_dir(shim_res, pfx.data)) {
            const char *start = env_nonempty("CODEX_PROJECT_DIR");
            dedup = has_local_plexer_hook_cfg(start ? start : cwd, ".codex/hooks.json", NULL, skip_dir);
        }
    }

    buf_free(&pfx);
    return dedup;
}

static bool hook_has_repo_plugin_dedup(const HookSession *hs) {
    if (strncmp(hs->event, "agy-", 4) != 0 || hs->test_stdin != NULL ||
        !hs->hook_client_path || strstr(hs->hook_client_path, "/.gemini/config/plugins/") == NULL) {
        return false;
    }
    const char *start_dir = env_nonempty("ANTIGRAVITY_PROJECT_DIR");
    Buf ws_path;
    buf_init(&ws_path);
    char cwd_buf[PATH_MAX];
    if (!start_dir && json_extract_first_workspace_path(hs->compact_json.data, hs->compact_json.len, &ws_path) && ws_path.len > 0) {
        start_dir = ws_path.data;
    }
    if (!start_dir && getcwd(cwd_buf, sizeof(cwd_buf))) {
        start_dir = cwd_buf;
    }
    bool has_repo_cfg = has_repo_agents_hooks_json(start_dir);
    buf_free(&ws_path);
    return has_repo_cfg;
}

static bool hook_exchange_daemon_rpc(const HookSession *hs, int fd) {
    Buf ver, sock_path, token, req, resp_line;
    buf_init(&ver);
    buf_init(&sock_path);
    buf_init(&token);
    buf_init(&req);
    buf_init(&resp_line);
    (void)read_pkg_version(hs->pkg_root, &ver);
    if (resolve_socket_path(&sock_path)) {
        (void)read_daemon_token(sock_path.data, &token);
    }
    buf_free(&sock_path);

    bool ok = build_hook_request(&req, hs->event, ver.data ? ver.data : "", token.data, hs->pkg_root,
                                 hs->compact_json.data ? hs->compact_json.data : "{}",
                                 hs->compact_json.data ? hs->compact_json.len : 2);
    buf_free(&token);

    int rpc_ms = is_turn0_hook_event(hs->event) ? HOOK_TURN0_RPC_TIMEOUT_MS : HOOK_RPC_TIMEOUT_MS;
    long long custom_rt = 0;
    if (parse_opt_int(getenv("PLEXER_HOOK_RPC_TIMEOUT_MS"), &custom_rt) && custom_rt >= 50 && custom_rt <= 30000) {
        rpc_ms = (int)custom_rt;
    }

    int64_t deadline = monotonic_ms() + (int64_t)rpc_ms;
    bool sent = ok && sock_write_all_timeout(fd, req.data, req.len, deadline);
    bool write_timed_out = ok && !sent && monotonic_ms() >= deadline;
    bool received = sent && sock_read_line_timeout(fd, &resp_line, RPC_RESP_MAX_BYTES, deadline, NULL);
    close(fd);

    DaemonResp res;
    daemon_resp_init(&res);
    bool parsed = received && parse_daemon_response(resp_line.data, resp_line.len, &res);
    bool stale = parsed && (res.restart_required || (ver.len > 0 && res.version.len > 0 && !buf_eq(&res.version, &ver)));
    bool handled = write_timed_out || (sent && !stale);
    if (handled) {
        if (parsed && res.ok && res.out.len > 0) {
            (void)write_all_fd(STDOUT_FILENO, res.out.data, res.out.len);
            if (res.out.data[res.out.len - 1] != '\n') (void)write_all_fd(STDOUT_FILENO, "\n", 1);
        } else {
            (void)write_all_fd(STDOUT_FILENO, hs->fallback_out, strlen(hs->fallback_out));
        }
    }

    daemon_resp_free(&res);
    buf_free(&resp_line);
    buf_free(&req);
    buf_free(&ver);
    return handled;
}

static int run_hook_mode(const char *pkg_root, int argc, char **argv) {
    const char *event = (argc >= 3 && argv[2][0] != '\0') ? argv[2] : "agy-pre-invocation";
    const char *hook_client_path = (argc >= 4 && argv[3][0] != '\0') ? argv[3] : NULL;
    const char *fallback_out = hook_fallback_output(event);

    if (env_eq("PLEXER_DISABLED", "1") || env_eq("PLEXER_DISABLE_HOOKS", "1")) {
        (void)write_all_fd(STDOUT_FILENO, fallback_out, strlen(fallback_out));
        return 0;
    }

    const char *test_stdin = getenv("PLEXER_TEST_STDIN");
    HookSession hs = {
        pkg_root, event, hook_client_path, fallback_out, test_stdin,
        test_stdin == NULL, false, false, { NULL, 0, 0 }, { NULL, 0, 0 },
    };

    /* Global-vs-local plexer-hooks.cjs dedup (parity with src/claude/shim-template.js) */
    if (hook_has_global_shim_dedup(&hs)) {
        (void)write_all_fd(STDOUT_FILENO, hs.fallback_out, strlen(hs.fallback_out));
        return 0;
    }

    /* For pre/post tool events, check fast-bypass BEFORE connecting to the socket */
    int rc = 0;
    if (hook_try_fast_bypass(&hs, &rc)) return rc;

    int fd = hook_connect_daemon();
    if (fd < 0) return hook_fallback_exec_or_125(&hs, hs.stdin_loaded, false);

    /* Read stdin now if not already loaded during bypass check */
    if (!hook_ensure_stdin_loaded(&hs, fd, &rc)) return rc;

    /* Plugin-vs-repo .agents/hooks.json dedup (parity with bin/plexer-hook-client.cjs:284-289) */
    if (hook_has_repo_plugin_dedup(&hs)) {
        close(fd);
        buf_free(&hs.compact_json);
        buf_free(&hs.raw_stdin);
        (void)write_all_fd(STDOUT_FILENO, hs.fallback_out, strlen(hs.fallback_out));
        return 0;
    }

    bool handled = hook_exchange_daemon_rpc(&hs, fd);
    buf_free(&hs.compact_json);
    if (handled) {
        buf_free(&hs.raw_stdin);
        return 0;
    }

    /* Retry only a stale rejection or an unsent request. */
    if (hs.hook_client_path) {
        (void)hook_fallback_exec_or_125(&hs, true, false);
    }

    buf_free(&hs.raw_stdin);
    (void)write_all_fd(STDOUT_FILENO, hs.fallback_out, strlen(hs.fallback_out));
    return 0;
}

/* ------------------------------------------------------------------------- */
/* Entry point                                                               */
/* ------------------------------------------------------------------------- */

int main(int argc, char **argv) {
    (void)signal(SIGPIPE, SIG_IGN);

    /* Utility mode: --print-code-stamp [pkgRoot] */
    if (argc >= 2 && strcmp(argv[1], "--print-code-stamp") == 0) {
        Buf root, ver, stamp;
        buf_init(&root);
        buf_init(&ver);
        buf_init(&stamp);
        bool have_root = false;
        if (argc >= 3 && argv[2][0] != '\0') {
            have_root = buf_append_str(&root, argv[2]);
        } else {
            have_root = resolve_pkg_root(argv[0], &root);
        }
        if (!have_root || !compute_code_stamp(root.data, &ver, &stamp)) {
            buf_free(&root);
            buf_free(&ver);
            buf_free(&stamp);
            return 1;
        }
        (void)buf_append_char(&stamp, '\n');
        (void)write_all_fd(STDOUT_FILENO, stamp.data, stamp.len);
        buf_free(&root);
        buf_free(&ver);
        buf_free(&stamp);
        return 0;
    }

    Buf pkg_root;
    buf_init(&pkg_root);
    if (!resolve_pkg_root(argv[0], &pkg_root) || pkg_root.len == 0) {
        buf_free(&pkg_root);
        if (argc >= 2 && strcmp(argv[1], "--hook") == 0) return 125;
        return 127;
    }

    int rc;
    if (argc >= 2 && strcmp(argv[1], "--hook") == 0) {
        rc = run_hook_mode(pkg_root.data, argc, argv);
    } else {
        rc = run_cli_mode(pkg_root.data, argc, argv);
    }

    buf_free(&pkg_root);
    return rc;
}
