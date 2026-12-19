import test from "node:test";
import assert from "node:assert/strict";
import {
  buildOtlpSpan,
  buildOtlpTracesPayload,
  isoToUnixNano,
  otlpAttribute,
  postOtlpTraces,
  redactLangfuseSecrets,
  redactOtlpPayloadSecrets,
} from "../src/otlp.mjs";
import { OTLP_PATH, reply, startServer } from "./helpers.mjs";

const PUBLIC_KEY = "pk-lf-otlp";
const SECRET_KEY = "sk-lf-otlp-secret";
const BASIC_TOKEN = Buffer.from(`${PUBLIC_KEY}:${SECRET_KEY}`, "utf8").toString("base64");
const PAYLOAD = { resourceSpans: [] };

function configFor(server) {
  return { baseUrl: server.baseUrl, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, timeoutMs: 3000 };
}

function assertNoSecrets(message, label) {
  for (const secret of [PUBLIC_KEY, SECRET_KEY, BASIC_TOKEN]) {
    assert.equal(message.includes(secret), false, `${label}: secret leaked in "${message}"`);
  }
}

test("postOtlpTraces POSTs OTLP/HTTP JSON to the Langfuse v4 traces endpoint with Basic auth", async (t) => {
  const server = await startServer(t);
  const payload = { resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [] }] };

  await postOtlpTraces({ ...configFor(server), baseUrl: `${server.baseUrl}/` }, payload);

  assert.equal(server.requests.length, 1);
  const [req] = server.requests;
  assert.equal(req.method, "POST");
  assert.equal(req.url, OTLP_PATH);
  assert.equal(req.headers.authorization, `Basic ${BASIC_TOKEN}`);
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers["x-langfuse-ingestion-version"], "4");
  assert.deepEqual(req.body, payload);
});

test("postOtlpTraces redacts the configured keys from whatever payload it is given", async (t) => {
  const server = await startServer(t);
  const span = buildOtlpSpan({
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    name: `tool ${SECRET_KEY}`,
    attributes: { "langfuse.observation.input": `${PUBLIC_KEY} ${BASIC_TOKEN}` },
    status: { code: 2, message: `failed for ${SECRET_KEY}` },
  });

  await postOtlpTraces(configFor(server), buildOtlpTracesPayload([span]));

  const [req] = server.requests;
  assertNoSecrets(req.raw, "POST body");
  const [sent] = req.body.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(sent.name, "tool [REDACTED]");
  assert.equal(sent.status.message, "failed for [REDACTED]");
});

test("postOtlpTraces accepts only an empty body or a clean JSON acknowledgement", async (t) => {
  const server = await startServer(t);
  const config = configFor(server);

  const accepted = [
    "",
    "{}",
    JSON.stringify({ errors: [] }),
    JSON.stringify({ error: null, partialSuccess: null }),
    JSON.stringify({ error: false }),
    JSON.stringify({ partialSuccess: {} }),
    JSON.stringify({ partialSuccess: { rejectedSpans: 0, errorMessage: "" } }),
    JSON.stringify({ partialSuccess: { rejectedSpans: "0", errorMessage: "  " } }),
  ];
  for (const body of accepted) {
    server.setHandler(reply(200, body));
    await postOtlpTraces(config, PAYLOAD);
  }

  const rejected = [
    [200, "   \n"],
    // A UTF-8 BOM alone must not decode to "" and pass as an empty acknowledgement.
    [200, Buffer.from([0xef, 0xbb, 0xbf])],
    [200, Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d])],
    [200, `not json ${SECRET_KEY}`],
    [200, "null"],
    [200, "[]"],
    [200, "42"],
    [200, JSON.stringify({ error: `bad payload for ${SECRET_KEY}` })],
    [200, JSON.stringify({ error: 0 })],
    [200, JSON.stringify({ errors: null })],
    [200, JSON.stringify({ errors: [{ message: `rejected ${PUBLIC_KEY}` }] })],
    [200, JSON.stringify({ errors: { message: "bad" } })],
    [200, JSON.stringify({ partialSuccess: "partial" })],
    [200, JSON.stringify({ partialSuccess: [] })],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: 1 } })],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: "3" } })],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: -1 } })],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: 1.5 } })],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: "abc" } })],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: true } })],
    [200, JSON.stringify({ partialSuccess: { errorMessage: 42 } })],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: 0, errorMessage: `quota exceeded ${SECRET_KEY}` } })],
    [207, JSON.stringify({ successes: [], errors: [{ status: 400, message: `Basic ${BASIC_TOKEN}` }] })],
  ];
  for (const [status, body] of rejected) {
    server.setHandler(reply(status, body));
    const label = `HTTP ${status} ${JSON.stringify(String(body))}`;
    await assert.rejects(
      postOtlpTraces(config, PAYLOAD),
      (err) => {
        assert.match(err.message, new RegExp(`HTTP ${status}`), label);
        assertNoSecrets(err.message, label);
        return true;
      },
      label,
    );
  }
});

test("postOtlpTraces errors give status and a fixed reason but never the response body", async (t) => {
  const server = await startServer(t);
  const config = configFor(server);
  const marker = "UPSTREAM-BODY-MARKER";

  const cases = [
    [500, `${marker} ${SECRET_KEY}`, /failed with HTTP 500/],
    [401, `${marker} unauthorized`, /failed with HTTP 401/],
    [200, JSON.stringify({ error: marker }), /HTTP 200; error field/],
    [200, JSON.stringify({ partialSuccess: { rejectedSpans: 2, errorMessage: marker } }), /HTTP 200; 2 rejected span\(s\)/],
    [200, `${marker} not json`, /non-JSON HTTP 200/],
    // {"a":"<0xff>"}: lenient decoding would turn 0xff into U+FFFD and accept a valid-looking object.
    [200, Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]), /invalid UTF-8 HTTP 200/],
  ];
  for (const [status, body, expected] of cases) {
    server.setHandler(reply(status, body));
    await assert.rejects(postOtlpTraces(config, PAYLOAD), (err) => {
      assert.match(err.message, expected);
      assert.equal(err.message.includes(marker), false, `body echoed: ${err.message}`);
      assertNoSecrets(err.message, `HTTP ${status}`);
      return true;
    });
  }
});

test("postOtlpTraces never follows redirects, so the redirect target never sees credentials or spans", async (t) => {
  const target = await startServer(t);
  const redirector = await startServer(t);

  for (const status of [302, 307]) {
    redirector.setHandler(reply(status, "", { Location: `${target.baseUrl}${OTLP_PATH}` }));
    await assert.rejects(postOtlpTraces(configFor(redirector), PAYLOAD), new RegExp(`HTTP ${status}`));
  }
  assert.equal(redirector.requests.length, 2);
  assert.equal(target.requests.length, 0);
});

test("postOtlpTraces fails when a 2xx body stream breaks before it is fully read", async (t) => {
  const server = await startServer(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "64" });
    res.write('{"partial', () => res.socket.destroy());
  });

  await assert.rejects(postOtlpTraces(configFor(server), PAYLOAD), /HTTP 200 response body could not be read/);
});

test("redactLangfuseSecrets removes raw, URI-encoded, base64 and Basic-auth forms of the keys", () => {
  const raw = `auth ${PUBLIC_KEY} ${SECRET_KEY} Basic ${BASIC_TOKEN} ${Buffer.from(SECRET_KEY).toString("base64")}`;
  const redacted = redactLangfuseSecrets(raw, { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY });
  assertNoSecrets(redacted, "redactLangfuseSecrets");
  assert.equal(redacted.includes(Buffer.from(SECRET_KEY).toString("base64")), false);

  const secret = "sk/needs+encoding";
  assert.equal(
    redactLangfuseSecrets(`x ${encodeURIComponent(secret)} y`, { publicKey: "pk-x", secretKey: secret }),
    "x [REDACTED] y",
  );
});

test("non-empty string arrays become OTLP arrayValues; other arrays stay JSON strings", () => {
  assert.deepEqual(otlpAttribute("langfuse.trace.tags", ["skill:a", "skill:b"]), {
    key: "langfuse.trace.tags",
    value: { arrayValue: { values: [{ stringValue: "skill:a" }, { stringValue: "skill:b" }] } },
  });
  assert.deepEqual(otlpAttribute("x", []), { key: "x", value: { stringValue: "[]" } });
  assert.deepEqual(otlpAttribute("x", ["a", 1]), { key: "x", value: { stringValue: '["a",1]' } });
});

test("redactOtlpPayloadSecrets redacts attribute strings, names and status messages without touching IDs or its input", () => {
  const config = { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY };
  const span = buildOtlpSpan({
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    name: `tool_${SECRET_KEY}`,
    startTime: "2026-12-18T12:00:00Z",
    attributes: { text: `cat ${SECRET_KEY}`, tags: [`skill:${PUBLIC_KEY}`, "skill:ok"], count: 5 },
    status: { code: 2, message: `failed with Basic ${BASIC_TOKEN}` },
  });
  const payload = buildOtlpTracesPayload([span]);
  const before = JSON.stringify(payload);

  const redacted = redactOtlpPayloadSecrets(payload, config);
  assert.equal(JSON.stringify(payload), before, "the input must not be mutated");
  assertNoSecrets(JSON.stringify(redacted), "redacted payload");
  const [out] = redacted.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(out.traceId, span.traceId);
  assert.equal(out.spanId, span.spanId);
  assert.equal(out.startTimeUnixNano, span.startTimeUnixNano);
  assert.equal(out.name, "tool_[REDACTED]");
  assert.deepEqual(out.attributes, [
    { key: "text", value: { stringValue: "cat [REDACTED]" } },
    { key: "tags", value: { arrayValue: { values: [{ stringValue: "skill:[REDACTED]" }, { stringValue: "skill:ok" }] } } },
    { key: "count", value: { intValue: "5" } },
  ]);
  assert.deepEqual(out.status, { code: 2, message: "failed with Basic [REDACTED]" });
});

test("isoToUnixNano emits uint64 decimal nanoseconds and falls back for invalid or out-of-range input", () => {
  const UINT64_MAX = 2n ** 64n - 1n;
  assert.equal(isoToUnixNano("2026-12-18T12:00:00.123Z"), `${Date.parse("2026-12-18T12:00:00.123Z")}000000`);
  assert.equal(isoToUnixNano("not-a-date", 1234), "1234000000");
  assert.equal(isoToUnixNano(-1, 1234), "1234000000");
  // Year 3000 is valid ISO-8601 but its nanoseconds exceed OTLP fixed64.
  assert.equal(isoToUnixNano("3000-01-01T00:00:00Z", 1234), "1234000000");
  // The largest representable millisecond still fits; one more does not.
  const maxMs = Number(UINT64_MAX / 1_000_000n);
  assert.ok(BigInt(isoToUnixNano(maxMs, 1)) <= UINT64_MAX);
  assert.equal(isoToUnixNano(maxMs + 1, 1), "1000000");
  // An out-of-range fallback falls back to "now".
  const before = BigInt(Date.now()) * 1_000_000n;
  const nowFallback = BigInt(isoToUnixNano("3000-01-01T00:00:00Z", Number.MAX_SAFE_INTEGER));
  assert.ok(nowFallback >= before && nowFallback <= UINT64_MAX);
});
