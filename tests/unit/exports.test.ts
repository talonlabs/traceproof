import { describe, expect, it } from "vitest";
import * as api from "../../packages/traceproof/src/index.js";

describe("public exports", () => {
  it("exposes the programmatic TypeScript API", () => {
    expect(typeof api.sealReceipt).toBe("function");
    expect(typeof api.diffContracts).toBe("function");
    expect(typeof api.replayCassette).toBe("function");
    expect(typeof api.compareCassettes).toBe("function");
    expect(typeof api.auditCassette).toBe("function");
    expect(typeof api.convertVtbTrace).toBe("function");
    expect(typeof api.convertToolCallTrace).toBe("function");
    expect(typeof api.redactSecrets).toBe("function");
    expect(typeof api.captureContractSnapshot).toBe("function");
    expect(typeof api.runChaosProxy).toBe("function");
    expect(typeof api.probeContract).toBe("function");
    expect(typeof api.verifyChaosIdempotency).toBe("function");
    expect(typeof api.injectObservation).toBe("function");
    expect(typeof api.mulberry32).toBe("function");
    expect(typeof api.formatJunit).toBe("function");
    expect(typeof api.formatMarkdownReport).toBe("function");
    expect(typeof api.formatCompareMarkdown).toBe("function");
    expect(typeof api.summarizeCompare).toBe("function");
    expect(api.DEFAULT_MAX_SCHEMA_BYTES).toBe(24576);
  });
});
