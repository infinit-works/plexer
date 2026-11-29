#include "store.h"
static int double_val(int v) { return v * 2; }
int run_app(void) {
    // decoy_put(1)
    MemStore *s = create_store();
    int x = apply_cb(3, double_val);
    return store_put(s, x);
}
