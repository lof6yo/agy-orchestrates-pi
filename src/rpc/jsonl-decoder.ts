const LF_BYTE = 0x0a;
const CR_BYTE = 0x0d;

/**
 * Strict byte-level LF (`\n`) JSONL stream decoder.
 *
 * Splits solely on LF (stripping an optional preceding CR) instead of using
 * Node's `readline`, because `readline` treats Unicode U+2028 and U+2029 as
 * line boundaries even though they are valid inside JSON string literals.
 */
export class JsonlDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly onMalformedLine?: (line: string, error: unknown) => void;

  constructor(onMalformedLine?: (line: string, error: unknown) => void) {
    this.onMalformedLine = onMalformedLine;
  }

  /** Feed a raw stdout chunk and return all complete parsed JSON records. */
  push(chunk: Buffer | string): unknown[] {
    const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (incoming.length === 0) {
      return [];
    }

    this.buffer =
      this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);

    const records: unknown[] = [];
    let start = 0;

    while (true) {
      const nlIndex = this.buffer.indexOf(LF_BYTE, start);
      if (nlIndex === -1) {
        break;
      }

      const lineEnd =
        nlIndex > start && this.buffer[nlIndex - 1] === CR_BYTE
          ? nlIndex - 1
          : nlIndex;
      const line = this.buffer.subarray(start, lineEnd).toString("utf8");
      start = nlIndex + 1;

      const parsed = this.parseLine(line);
      if (parsed !== undefined) {
        records.push(parsed);
      }
    }

    this.buffer = start > 0 ? this.buffer.subarray(start) : this.buffer;
    return records;
  }

  /** Flush any trailing partial buffer on stream end. */
  flush(): unknown[] {
    if (this.buffer.length === 0) {
      return [];
    }
    const lineEnd =
      this.buffer[this.buffer.length - 1] === CR_BYTE
        ? this.buffer.length - 1
        : this.buffer.length;
    const line = this.buffer.subarray(0, lineEnd).toString("utf8");
    this.buffer = Buffer.alloc(0);
    const parsed = this.parseLine(line);
    return parsed !== undefined ? [parsed] : [];
  }

  private parseLine(line: string): unknown | undefined {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(trimmed) as unknown;
    } catch (error) {
      this.onMalformedLine?.(trimmed, error);
      return undefined;
    }
  }
}
