package com.acme;
import java.util.List;
public class Runner {
    private final Notifier notifier;
    public Runner(Notifier notifier) { this.notifier = notifier; }
    public boolean formatTag(String s) { return s.length() > 0; }
    public void run(List<String> items) {
        // DecoyNotifier.send("ignored")
        Holder<BoxTarget> h = new Holder<>(new BoxTarget());
        h.get().deliver("box");
        Builder.create().withTag("v1").build().commit("fluent");
        items.forEach(this::formatTag);
        this.notifier.send("cha");
    }
}
