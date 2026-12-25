-- package.json --
{
  "name": "readme-only",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/client.test.js"
  }
}
-- README.md --
# Client

When a transient timeout occured during handshake, retry with a seperate backoff window.
-- src/client.js --
export function pingClient() { return 'pong'; }
-- test/client.test.js --
import assert from "node:assert/strict";
import { test } from "node:test";
import { pingClient } from "../src/client.js";
test("pingClient responds", () => { assert.equal(pingClient(), "pong"); });
