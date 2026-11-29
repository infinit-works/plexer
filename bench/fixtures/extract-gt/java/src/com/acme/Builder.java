package com.acme;
public class Builder {
    public Builder withTag(String tag) { return this; }
    public FluentTarget build() { return new FluentTarget(); }
    public static Builder create() { return new Builder(); }
}
