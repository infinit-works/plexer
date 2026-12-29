/*
 * Asks the running background process for hooks and quick commands, without starting Node.js.
 *
 * It only copies bytes: src/daemon/native-client.js describes the exchange and makes every decision. When there is no
 * answer to be had, Node.js does the work. When an answer got lost, the work may have been done, so it is not repeated.
 *
 *   plexer-shim <command> …             a command; starts Node.js itself when needed
 *   plexer-shim --hook <event> <script> a hook; exits with 125 and its input unread when Node.js is needed
 */
#define _XOPEN_SOURCE 700
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE
#endif

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

/* Set by src/util/shim.js. */
#ifndef PLEXER_PKG_ROOT
#define PLEXER_PKG_ROOT ""
#endif
#ifndef PLEXER_CLIENT_HASH
#define PLEXER_CLIENT_HASH ""
#endif

#define CONNECT_TIMEOUT_MS 120
#define CLI_TIMEOUT_MS 15000
#define CLI_HEALTH_TIMEOUT_MS 30000
#define CLI_BATCH_TIMEOUT_MS 60000
#define HOOK_TIMEOUT_MS 7500
#define HOOK_PROMPT_TIMEOUT_MS 12000
#define STALLED_PIPE_MS 5000
#define USE_NODE 125

/* The rest of the environment stays here. Every PLEXER_ and AGY_ variable is sent as well. */
static const char *const SENT_VARIABLES[] = {
    "HOME", "PLUGIN_ROOT", "CODEX_HOME", "CLAUDE_PROJECT_DIR", "CODEX_PROJECT_DIR", "GEMINI_PROJECT_DIR",
    "CURSOR_PROJECT_DIR", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_PROJECT_DIR", "ANTIGRAVITY_WORKSPACE_PATHS",
    "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_TRAJECTORY_ID", "ANTIGRAVITY_ROOT_CONVERSATION_ID",
    "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CURSOR_TRACE_ID", NULL,
};
/* The same as QUICK_COMMANDS in src/cli/daemon-rules.js. */
static const char *const QUICK_COMMANDS[] = {
    "read", "view", "explore", "callers", "callees", "impact", "grep", "map", "tree", "ls", "files", "overview",
    "blast", "diff", "batch", "_batch", "status", "check", "health", "diag", NULL,
};

extern char **environ;

typedef struct {
    char *data;
    size_t len, cap;
} Bytes;

static char *room(Bytes *b, size_t extra) {
    if (b->len + extra > b->cap) {
        b->cap = (b->len + extra) * 2;
        b->data = realloc(b->data, b->cap);
        if (!b->data) _exit(USE_NODE);
    }
    return b->data + b->len;
}

static void add(Bytes *b, const char *data, size_t len) {
    memcpy(room(b, len), data, len);
    b->len += len;
}

/* With its zero byte. */
static void add_string(Bytes *b, const char *text) { add(b, text, strlen(text) + 1); }

static const char *setting(const char *name) {
    const char *value = getenv(name);
    return value && *value ? value : NULL;
}

static bool one_of(const char *text, const char *const *list) {
    for (; *list; list++)
        if (strcmp(text, *list) == 0) return true;
    return false;
}

/* A caller's pipe may be non-blocking. For the socket, "again" means that the time is up. */
static bool may_retry(int fd, short event) {
    if (errno == EINTR) return true;
    struct pollfd wait = {fd, event, 0};
    return (errno == EAGAIN || errno == EWOULDBLOCK) && fd <= STDERR_FILENO && poll(&wait, 1, STALLED_PIPE_MS) > 0;
}

static bool write_all(int fd, const char *data, size_t len) {
    while (len > 0) {
        ssize_t n = write(fd, data, len);
        if (n < 0 && !may_retry(fd, POLLOUT)) return false;
        if (n > 0) data += n, len -= (size_t)n;
    }
    return true;
}

/* Up to `len` bytes: fewer at the end of the input, -1 after an error. */
static ssize_t read_up_to(int fd, char *data, size_t len) {
    size_t have = 0;
    while (have < len) {
        ssize_t n = read(fd, data + have, len - have);
        if (n == 0) break;
        if (n < 0 && !may_retry(fd, POLLIN)) return -1;
        if (n > 0) have += (size_t)n;
    }
    return (ssize_t)have;
}

static bool read_line(int fd, char *line, size_t cap) {
    errno = 0;
    for (size_t i = 0; i + 1 < cap; i++) {
        if (read_up_to(fd, line + i, 1) != 1) return false;
        if (line[i] == '\n') {
            line[i] = '\0';
            return true;
        }
    }
    line[cap - 1] = '\0';
    return true;
}

static bool read_input(Bytes *input) {
    ssize_t n;
    do {
        n = read_up_to(STDIN_FILENO, room(input, 65536), 65536);
        if (n > 0) input->len += (size_t)n;
    } while (n == 65536);
    return n >= 0;
}

/* As resolveSocketPath() in src/util/ipc.cjs. It shortens a path that does not fit; Node.js deals with those. */
static bool socket_path(char *out, size_t cap) {
    const char *given = setting("PLEXER_DAEMON_SOCK"), *run = setting("XDG_RUNTIME_DIR"), *home = setting("HOME");
    int n = given                            ? snprintf(out, cap, "%s", given)
            : run && access(run, W_OK) == 0 ? snprintf(out, cap, "%s/plexer-daemon.sock", run)
            : home                          ? snprintf(out, cap, "%s/.cache/plexer/daemon.sock", home)
                                            : -1;
    return n > 0 && (size_t)n < cap && n <= 103;
}

/* The secret next to the socket. Only this user's own file counts. */
static bool read_token(const char *socket_file, char *token, size_t cap) {
    char file[PATH_MAX];
    const char *slash = strrchr(socket_file, '/');
    int dir = slash ? (int)(slash - socket_file) + 1 : 0;
    snprintf(file, sizeof(file), "%.*sdaemon.token", dir, socket_file);
    int fd = open(file, O_RDONLY | O_NOFOLLOW);
    struct stat st;
    ssize_t n = fd >= 0 && fstat(fd, &st) == 0 && st.st_uid == getuid() ? read_up_to(fd, token, cap - 1) : -1;
    if (fd >= 0) close(fd);
    token[n > 0 ? n : 0] = '\0';
    token[strcspn(token, " \r\n")] = '\0';
    return *token != '\0';
}

static void limit_waiting(int sock, int ms) {
    struct timeval time = {ms / 1000, (ms % 1000) * 1000};
    (void)setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &time, sizeof(time));
    (void)setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &time, sizeof(time));
}

static int connect_to(const char *path) {
    struct sockaddr_un address = {0};
    address.sun_family = AF_UNIX;
    memcpy(address.sun_path, path, strlen(path) + 1); /* socket_path() checked the length. */
    int sock = socket(AF_UNIX, SOCK_STREAM, 0);
    if (sock < 0) return -1;
    (void)fcntl(sock, F_SETFD, FD_CLOEXEC);
    limit_waiting(sock, CONNECT_TIMEOUT_MS);
    if (connect(sock, (struct sockaddr *)&address, sizeof(address)) == 0) return sock;
    close(sock);
    return -1;
}

static int answer_timeout(bool hook, const char *name) {
    const char *custom = setting(hook ? "PLEXER_HOOK_RPC_TIMEOUT_MS" : "PLEXER_CLI_RPC_TIMEOUT_MS");
    int ms = custom ? atoi(custom) : 0;
    if (ms >= 50 && ms <= 120000) return ms;
    if (hook) {
        bool prompt = strstr(name, "prompt") || strstr(name, "invocation") || strstr(name, "before-agent") ||
                      strstr(name, "before-submit");
        return prompt ? HOOK_PROMPT_TIMEOUT_MS : HOOK_TIMEOUT_MS;
    }
    if (strstr(name, "batch")) return CLI_BATCH_TIMEOUT_MS;
    return strcmp(name, "health") == 0 || strcmp(name, "diag") == 0 ? CLI_HEALTH_TIMEOUT_MS : CLI_TIMEOUT_MS;
}

static bool send_request(int sock, const char *token, const char *root, int argc, char **argv) {
    Bytes body = {0};
    char text[PATH_MAX];
    add_string(&body, token);
    add_string(&body, PLEXER_CLIENT_HASH);
    add_string(&body, root);
    add_string(&body, getcwd(text, sizeof(text)) ? text : "");
    add_string(&body, isatty(STDIN_FILENO) ? "1" : "0");
    snprintf(text, sizeof(text), "%d", argc - 1);
    add_string(&body, text);
    for (int i = 1; i < argc; i++) add_string(&body, argv[i]);
    for (char **entry = environ; *entry; entry++) {
        size_t name = strcspn(*entry, "=");
        if (name >= sizeof(text)) continue;
        memcpy(text, *entry, name);
        text[name] = '\0';
        if (strncmp(text, "PLEXER_", 7) == 0 || strncmp(text, "AGY_", 4) == 0 || one_of(text, SENT_VARIABLES))
            add_string(&body, *entry);
    }
    int n = snprintf(text, sizeof(text), "plexer-client 1 %zu\n", body.len);
    return write_all(sock, text, (size_t)n) && write_all(sock, body.data, body.len);
}

/* `used` is input that was already read. */
static int use_node(bool hook, const char *root, char **argv, const Bytes *used) {
    if (hook) return USE_NODE;
    if (used->data) {
        FILE *copy = tmpfile();
        if (!copy || !write_all(fileno(copy), used->data, used->len) || lseek(fileno(copy), 0, SEEK_SET) != 0 ||
            dup2(fileno(copy), STDIN_FILENO) < 0) {
            fputs("plexer: cannot hand the input to Node.js\n", stderr);
            return 1;
        }
    }
    char script[PATH_MAX];
    snprintf(script, sizeof(script), "%s/bin/plexer.js", root);
    const char *node = setting("PLEXER_NODE_BIN") ? setting("PLEXER_NODE_BIN") : "node";
    /* The program's own name makes room for the script. */
    int argc = 0;
    while (argv[argc]) argc++;
    char **args = calloc((size_t)argc + 2, sizeof(*args));
    if (!args) return 127;
    args[0] = (char *)node;
    args[1] = script;
    for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
    execvp(node, args);
    return errno == EACCES ? 126 : 127;
}

/* The request was sent and no answer came. */
static int lost(bool hook, const char *event, bool timed_out) {
    if (hook) {
        bool decides = strcmp(event, "agy-pre-tool") == 0 || strcmp(event, "agy-stop") == 0 ||
                       strcmp(event, "agy-post-cascade-response") == 0;
        puts(decides ? "{\"decision\":\"allow\"}" : "{}");
        return 0;
    }
    fprintf(stderr,
            "plexer: daemon RPC %s while request was in flight; not re-executing locally to prevent duplicate side "
            "effects (re-run with --no-daemon or PLEXER_NO_DAEMON=1)\n",
            timed_out ? "timed out" : "failed");
    return timed_out ? 124 : 1;
}

int main(int argc, char **argv) {
    (void)signal(SIGPIPE, SIG_IGN);
    const char *root = setting("PLEXER_PKG_ROOT") ? setting("PLEXER_PKG_ROOT") : PLEXER_PKG_ROOT;
    bool hook = argc >= 3 && strcmp(argv[1], "--hook") == 0;
    const char *name = hook ? argv[2] : argc >= 2 ? argv[1] : "";
    const char *off = setting("PLEXER_NO_DAEMON");
    char path[PATH_MAX], token[256], line[80];
    Bytes input = {0}, answer = {0};

    int sock = -1;
    if ((hook || one_of(name, QUICK_COMMANDS)) && !(off && strcmp(off, "1") == 0) &&
        socket_path(path, sizeof(path)) && read_token(path, token, sizeof(token)))
        sock = connect_to(path);
    if (sock < 0) return use_node(hook, root, argv, &input);

    limit_waiting(sock, answer_timeout(hook, name));
    bool sent = send_request(sock, token, root, argc, argv);
    while (sent && read_line(sock, line, sizeof(line))) {
        int code;
        size_t out, err;
        if (strcmp(line, "need-input") == 0) {
            if (!read_input(&input)) return lost(hook, name, false);
            int n = snprintf(line, sizeof(line), "%zu\n", input.len);
            sent = write_all(sock, line, (size_t)n) && write_all(sock, input.data, input.len);
        } else if (sscanf(line, "done %d %zu %zu", &code, &out, &err) == 3) {
            if (read_up_to(sock, room(&answer, out + err), out + err) != (ssize_t)(out + err)) break;
            (void)write_all(STDOUT_FILENO, answer.data, out);
            (void)write_all(STDERR_FILENO, answer.data + out, err);
            return code;
        } else {
            /* "use-node", or a background process that does not know this exchange. */
            close(sock);
            return use_node(hook, root, argv, &input);
        }
    }
    return lost(hook, name, errno == EAGAIN || errno == EWOULDBLOCK);
}
