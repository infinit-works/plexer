#include "store.h"
MemStore *create_store(void) {
    static MemStore inst = {0};
    return &inst;
}
int store_put(MemStore *s, int v) {
    s->count += v;
    return s->count;
}
int apply_cb(int x, TransformFn cb) {
    return cb(x);
}
