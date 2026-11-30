import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PiRpcClient, resolvePiBinary } from "../src/rpc/pi-rpc-client.ts";

describe("Live Pi offline RPC smoke test", () => {
  it("completes an offline get_state handshake against the installed pi binary", async (t) => {
    const piBin = resolvePiBinary();
    if (piBin === "pi" || (piBin.includes(path.sep) && !fs.existsSync(piBin))) {
      t.skip(`Skipping live pi smoke test: resolved pi binary (${piBin}) is not accessible in this environment`);
      return;
    }

    const client = PiRpcClient.spawn({
      cwd: os.tmpdir(),
      piBin,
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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || msg.includes("ENOENT")) {
        t.skip(`Skipping live pi smoke test: ${piBin} is not executable (${msg})`);
        return;
      }
      throw err;
    } finally {
      await client.close();
    }
  });
});
