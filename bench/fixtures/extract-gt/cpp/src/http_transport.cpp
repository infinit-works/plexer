#include "http_transport.hpp"
namespace acme {
bool HttpTransport::send(int code) {
    return code > 0;
}
bool FluentTarget::commit(int id) {
    return id > 0;
}
Builder& Builder::with_retry(int n) {
    return *this;
}
FluentTarget Builder::build() {
    return FluentTarget();
}
Builder Builder::create() {
    return Builder();
}
}
