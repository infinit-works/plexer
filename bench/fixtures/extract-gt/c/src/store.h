#ifndef STORE_H
#define STORE_H
typedef struct MemStore MemStore;
typedef int (*TransformFn)(int);
struct MemStore {
    int count;
};
MemStore *create_store(void);
int store_put(MemStore *s, int v);
int apply_cb(int x, TransformFn cb);
#endif
