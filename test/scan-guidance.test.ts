import { describe, expect, test } from "bun:test";
import { ToolError } from "../src/kernel/errors";
import { HttpTransport } from "../src/kernel/http";
import { ServiceClient } from "../src/service/api";
import { MAX_GUIDANCE_BYTES, buildJobRequest, validateGuidance } from "../src/service/jobs";

const commit = "a".repeat(40);
const serviceUrl = "https://fixture.invalid";

function refusal(run: () => unknown): ToolError {
  try {
    run();
  } catch (error) {
    if (error instanceof ToolError) return error;
    throw error;
  }
  throw new Error("expected a ToolError");
}

describe("validateGuidance", () => {
  test("absent, empty and whitespace-only guidance is left out", () => {
    expect(validateGuidance(undefined)).toBeUndefined();
    expect(validateGuidance("")).toBeUndefined();
    expect(validateGuidance(" \n\t ")).toBeUndefined();
  });

  test("text is returned as given, untrimmed", () => {
    expect(validateGuidance("  admin is trusted\n")).toBe("  admin is trusted\n");
  });

  test("exactly 16384 UTF-8 bytes is accepted", () => {
    const text = "é".repeat(8192);
    expect(Buffer.byteLength(text, "utf8")).toBe(MAX_GUIDANCE_BYTES);
    expect(validateGuidance(text)).toBe(text);
  });

  for (const [name, text] of [
    ["ASCII", "x".repeat(16385)],
    ["two-byte", "é".repeat(8192) + "x"],
    ["four-byte", "🔒".repeat(4096) + "x"],
    ["whitespace", " ".repeat(16385)],
  ] as const) {
    test(`16385 bytes of ${name} text is refused with the byte count and without the text`, () => {
      const error = refusal(() => validateGuidance(text));
      expect(error.code).toBe("invalid_argument");
      expect(error.message).toBe("the guidance is 16385 bytes and at most 16384 are accepted, shorten it");
    });
  }

  test("a NUL character is refused", () => {
    const error = refusal(() => validateGuidance("trusted\u0000caller"));
    expect(error.code).toBe("invalid_argument");
    expect(error.message).toBe("the guidance contains a NUL character, remove it");
  });

  test("the subject of the message can be named", () => {
    expect(refusal(() => validateGuidance("x".repeat(16385), "the guidance file /tmp/g.md")).message)
      .toBe("the guidance file /tmp/g.md is 16385 bytes and at most 16384 are accepted, shorten it");
  });
});

describe("guidance in request bodies", () => {
  async function fixtureFetch(input: RequestInfo | URL): Promise<Response> {
    const url = new URL(String(input));
    if (url.href === "https://github.com/acme/example/info/refs?service=git-upload-pack") {
      const line = commit + " HEAD\n";
      return new Response((line.length + 4).toString(16).padStart(4, "0") + line + "0000", {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      });
    }
    if (url.pathname === "/portal/v1/company") return Response.json({ company: { id: "account-a", name: "Acme" } });
    if (url.pathname === "/portal/v1/company/units") return Response.json({ units: [] });
    throw new Error("Unexpected test request: " + url);
  }
  const fetchFn = Object.assign(fixtureFetch, { preconnect: fetch.preconnect }) as typeof fetch;
  const service = () => new ServiceClient(new HttpTransport({ baseUrl: serviceUrl, fetchImplementation: fetchFn, retryBudgetMs: 0 }));
  const guidance = "  The admin role is trusted.\n";

  test("the scan request carries the guidance untrimmed as options.documentation", async () => {
    const request = await buildJobRequest(service(), { repository: "acme/example", guidance }, "scan", fetchFn);
    expect(request.options.documentation).toBe(guidance);
  });

  test("the estimate request never carries the guidance", async () => {
    const request = await buildJobRequest(service(), { repository: "acme/example", guidance }, "estimate", fetchFn);
    expect(request.options).not.toHaveProperty("documentation");
  });

  test("a scan request without guidance has no documentation", async () => {
    const request = await buildJobRequest(service(), { repository: "acme/example" }, "scan", fetchFn);
    expect(request.options).not.toHaveProperty("documentation");
  });
});
