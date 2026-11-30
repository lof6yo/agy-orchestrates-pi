import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { PiRpcClient } from "../src/rpc/pi-rpc-client.ts";

const LIVE_PI_BIN = "/home/luyao/.local/bin/pi";

describe("Live Pi offline RPC smoke test", () => {
  it("completes an offline get_state handshake against the installed pi binary", async (t) => {
    if (!fs.existsSync(LIVE_PI_BIN)) {
      t.skip(`Skipping live pi smoke test: ${LIVE_PI_BIN} is not accessible in this environment`);
      return;
    }

    const client = PiRpcClient.spawn({
      cwd: os.tmpdir(),
      piBin: LIVE_PI_BIN,
      ephemeral: true,
      offline: true,
    });

    try {
      const response = await client.sendCommand({ type: "get_state" }, 10_000);
      assert.equal(response.type, "response");
      assert.equal(response.command, "get_state");
      assert.equal(response.success, true);
      if (response.success) {
        const state = response.data as
          | { sessionId?: unknown; isStreaming?: unknown }
          | undefined;
        assert.ok(state);
        assert.equal(typeof state.sessionId, "string");
        assert.equal(typeof state.isStreaming, "boolean");
      }
    } finally {
      await client.close();
    }
  });
});
