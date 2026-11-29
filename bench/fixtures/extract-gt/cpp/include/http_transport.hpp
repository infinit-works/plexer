#pragma once
#include "contracts.hpp"
namespace acme {
class HttpTransport : public Transport {
public:
    [[nodiscard]] bool send(int code) override;
};
class FluentTarget {
public:
    bool commit(int id);
};
class Builder {
public:
    Builder& with_retry(int n);
    FluentTarget build();
    static Builder create();
};
}
