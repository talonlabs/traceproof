export type FramingMode = "ndjson" | "content-length";

export interface FramedMessage {
  payload: Buffer;
  mode: FramingMode;
}

function concatChunks(chunks: Buffer[], length: number): Buffer {
  if (chunks.length === 1) {
    const only = chunks[0];
    return only ?? Buffer.alloc(0);
  }
  return Buffer.concat(chunks, length);
}

function detectMode(buffer: Buffer): FramingMode | undefined {
  let offset = 0;
  while (offset < buffer.length) {
    const byte = buffer[offset];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a) {
      offset += 1;
      continue;
    }
    break;
  }
  if (offset >= buffer.length) {
    return undefined;
  }
  const slice = buffer.subarray(offset, Math.min(buffer.length, offset + 16)).toString("utf8");
  if (slice.startsWith("Content-Length:") || slice.startsWith("content-length:")) {
    return "content-length";
  }
  return "ndjson";
}

function findHeaderEnd(buffer: Buffer): { headerEnd: number; separator: number } | undefined {
  const crlf = buffer.indexOf("\r\n\r\n");
  const lf = buffer.indexOf("\n\n");
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
    return { headerEnd: crlf, separator: 4 };
  }
  if (lf >= 0) {
    return { headerEnd: lf, separator: 2 };
  }
  return undefined;
}

function parseContentLength(header: string): number {
  for (const line of header.split(/\r?\n/)) {
    const match = /^Content-Length:\s*(\d+)\s*$/i.exec(line);
    if (match?.[1]) {
      return Number(match[1]);
    }
  }
  throw new Error("Content-Length header is missing");
}

export class StdioFramer {
  private chunks: Buffer[] = [];
  private length = 0;
  private mode: FramingMode | undefined;

  get framingMode(): FramingMode | undefined {
    return this.mode;
  }

  push(chunk: Buffer): FramedMessage[] {
    if (chunk.length === 0) {
      return [];
    }
    this.chunks.push(chunk);
    this.length += chunk.length;
    return this.drain();
  }

  encode(payload: Buffer, mode: FramingMode = this.mode ?? "ndjson"): Buffer {
    if (mode === "content-length") {
      const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "utf8");
      return Buffer.concat([header, payload]);
    }
    return Buffer.concat([payload, Buffer.from("\n", "utf8")]);
  }

  private drain(): FramedMessage[] {
    const messages: FramedMessage[] = [];
    let buffer = concatChunks(this.chunks, this.length);
    if (!this.mode) {
      this.mode = detectMode(buffer);
      if (!this.mode) {
        return [];
      }
    }
    while (buffer.length > 0) {
      if (this.mode === "ndjson") {
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) {
          break;
        }
        let line = buffer.subarray(0, newline);
        if (line.length > 0 && line[line.length - 1] === 0x0d) {
          line = line.subarray(0, line.length - 1);
        }
        buffer = buffer.subarray(newline + 1);
        if (line.length === 0) {
          continue;
        }
        messages.push({ payload: Buffer.from(line), mode: "ndjson" });
        continue;
      }
      const headers = findHeaderEnd(buffer);
      if (!headers) {
        break;
      }
      const headerText = buffer.subarray(0, headers.headerEnd).toString("utf8");
      const contentLength = parseContentLength(headerText);
      const bodyStart = headers.headerEnd + headers.separator;
      if (buffer.length < bodyStart + contentLength) {
        break;
      }
      const payload = Buffer.from(buffer.subarray(bodyStart, bodyStart + contentLength));
      buffer = buffer.subarray(bodyStart + contentLength);
      messages.push({ payload, mode: "content-length" });
    }
    this.chunks = buffer.length > 0 ? [buffer] : [];
    this.length = buffer.length;
    return messages;
  }
}

export function encodePayload(payload: Buffer | string, mode: FramingMode): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  if (mode === "content-length") {
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]);
  }
  return Buffer.concat([body, Buffer.from("\n", "utf8")]);
}
