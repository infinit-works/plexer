#pragma once
namespace acme {
class Transport {
public:
    virtual ~Transport() = default;
    virtual bool send(int code) = 0;
};
class BoxTarget {
public:
    bool deliver(int msg) { return msg > 0; }
};
template<typename T>
class Box {
    T item;
public:
    explicit Box(T v) : item(v) {}
    T unwrap() { return item; }
};
}
