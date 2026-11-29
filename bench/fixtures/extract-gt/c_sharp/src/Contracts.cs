using System;
namespace Acme.Contracts;
[AttributeUsage(AttributeTargets.Class)]
public sealed class AuditedAttribute : Attribute {}
public interface IStore {
    bool Put(string key);
}
public class BoxTarget {
    public bool Deliver(string msg) => msg.Length > 0;
}
public class Box<T> {
    private readonly T _item;
    public Box(T item) { _item = item; }
    public T Unwrap() => _item;
}
