import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JsonlDecoder } from "../src/rpc/jsonl-decoder.ts";

describe("JsonlDecoder", () => {
  it("decodes LF and CRLF JSONL records across arbitrary chunk boundaries", () => {
    const decoder = new JsonlDecoder();

    assert.deepEqual(decoder.push(Buffer.from('{"a":1}\r\n{"b":')), [{ a: 1 }]);
    assert.deepEqual(decoder.push(Buffer.from('2}\n\n{"c":3}')), [{ b: 2 }]);
    assert.deepEqual(decoder.push(Buffer.from("\n")), [{ c: 3 }]);
    assert.deepEqual(decoder.flush(), []);
  });

  it("preserves U+2028 and U+2029 inside JSON strings without splitting", () => {
    const decoder = new JsonlDecoder();
    const payload = {
      type: "message_update",
      text: "line1\u2028line2\u2029line3",
    };
    // Deliberately use raw UTF-8 U+2028 and U+2029 bytes (not \u2028 escapes)
    const rawJson = `{"type":"message_update","text":"line1\u2028line2\u2029line3"}\n`;
    const buf = Buffer.from(rawJson, "utf8");

    // Split mid-UTF-8-sequence right inside U+2028
    const splitAt = buf.indexOf(0xe2) + 1;
    assert.deepEqual(decoder.push(buf.subarray(0, splitAt)), []);
    assert.deepEqual(decoder.push(buf.subarray(splitAt)), [payload]);
  });

  it("reports malformed JSON lines without throwing away subsequent valid records", () => {
    const errors: string[] = [];
    const decoder = new JsonlDecoder((line) => errors.push(line));

    const records = decoder.push(Buffer.from('not-json\n{"ok":true}\n'));
    assert.deepEqual(records, [{ ok: true }]);
    assert.deepEqual(errors, ["not-json"]);
  });
});
