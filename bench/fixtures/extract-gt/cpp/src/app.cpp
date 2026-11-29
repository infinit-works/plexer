#include "http_transport.hpp"
using namespace acme;
int format_code(int c) { return c + 1; }
template<typename F>
int apply_fn(int v, F fn) { return fn(v); }
bool run_app(Transport* t) {
    // DecoyTransport().send(0)
    Box<BoxTarget> b(BoxTarget{});
    b.unwrap().deliver(1);
    Builder::create().with_retry(2).build().commit(3);
    apply_fn(4, [](int x) { return format_code(x); });
    return t->send(5);
}
