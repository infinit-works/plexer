using Acme.Contracts;
namespace Acme.Impl;
[Audited]
public class MemStore : IStore {
    public bool Put(string key) => key.Length > 0;
}
public class FluentTarget {
    public bool Commit(string tag) => tag.Length > 0;
}
public class StoreBuilder {
    public StoreBuilder WithTag(string tag) => this;
    public FluentTarget Build() => new FluentTarget();
    public static StoreBuilder Create() => new StoreBuilder();
}
