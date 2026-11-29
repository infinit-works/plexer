package com.acme;
public class Holder<T> {
    private final T item;
    public Holder(T item) { this.item = item; }
    public T get() { return this.item; }
}
