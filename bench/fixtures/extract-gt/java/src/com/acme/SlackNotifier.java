package com.acme;
@Audited("slack")
public class SlackNotifier implements Notifier {
    @Override
    public boolean send(String msg) { return msg.length() > 0; }
}
