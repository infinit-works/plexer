using System;
using Acme.Contracts;
using Acme.Impl;
namespace Acme.App;
public class Runner {
    public string FormatKey(string k) => k.Trim();
    public void ApplyCb(string v, Func<string, string> fn) { fn(v); }
    public bool Execute(IStore store) {
        // DecoyStore.Put("ignored")
        var box = new Box<BoxTarget>(new BoxTarget());
        box.Unwrap().Deliver("box");
        StoreBuilder.Create().WithTag("v1").Build().Commit("fluent");
        ApplyCb("x", s => FormatKey(s));
        return store.Put("cha");
    }
}
