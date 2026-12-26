import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultOutputGuard } from "../src/output-guard.js";

function inspect(text: string, ok = true) {
  return defaultOutputGuard.inspect("bash", ok ? { ok: true, output: text } : { ok: false, error: text });
}

test("redacts known secret shapes in output and in errors", () => {
  const anthropic = inspect("key sk-ant-abcdefghijklmnopqrstuvwxyz1234");
  assert.equal(anthropic.result.ok, true);
  if (anthropic.result.ok) {
    assert.match(anthropic.result.output, /\[REDACTED:anthropic\]/);
    assert.doesNotMatch(anthropic.result.output, /sk-ant-abcdefghijklmnopqrstuvwxyz1234/);
    assert.match(anthropic.result.output, /Do not echo or re-read the secret/);
  }
  assert.equal(anthropic.redactions.count, 1);

  const openai = inspect("OPENAI sk-abcdefghijklmnopqrstuvwxyz123456", false);
  assert.equal(openai.result.ok, false);
  if (!openai.result.ok) {
    assert.match(openai.result.error, /\[REDACTED:openai\]/);
    assert.doesNotMatch(openai.result.error, /sk-abcdefghijklmnopqrstuvwxyz123456/);
  }

  const github = inspect("token ghp_abcdefghijklmnopqrstuvwxyz1234 and github_pat_abcdefghijklmnopqrstuv");
  assert.ok(github.redactions.rules.includes("github"));
  assert.ok(github.redactions.count >= 2);

  const aws = inspect("AKIAIOSFODNN7EXAMPLE");
  assert.equal(aws.redactions.rules[0], "aws");

  const pem = inspect("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----");
  assert.equal(pem.redactions.rules[0], "pem");
  if (pem.result.ok) assert.doesNotMatch(pem.result.output, /BEGIN PRIVATE KEY/);

  const bearer = inspect("Authorization: Bearer abcdefghijklmnopqrstuvwxyz");
  if (bearer.result.ok) {
    assert.match(bearer.result.output, /Authorization: Bearer \[REDACTED:bearer\]/);
  }

  const jwt = inspect("tok eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturexx");
  assert.ok(jwt.redactions.rules.includes("jwt"));

  const assigned = inspect("OPENAI_API_KEY=sk-not-a-real-key-value\nPASSWORD=supersecret");
  assert.ok(assigned.redactions.rules.includes("assignment") || assigned.redactions.rules.includes("openai"));
});

test("leaves short placeholders and bare variable names alone", () => {
  const clean = inspect("OPENAI_API_KEY\nPASSWORD=short\nTOKEN=changeme\nuse $API_KEY");
  assert.equal(clean.redactions.count, 0);
  assert.deepEqual(clean.result, { ok: true, output: "OPENAI_API_KEY\nPASSWORD=short\nTOKEN=changeme\nuse $API_KEY" });
});

test("redacts a truncated PEM block that has no footer", () => {
  const truncated = inspect("-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASC");
  assert.equal(truncated.redactions.count, 1);
  assert.deepEqual(truncated.redactions.rules, ["pem"]);
  assert.equal(truncated.result.ok, true);
  if (truncated.result.ok) {
    assert.match(truncated.result.output, /\[REDACTED:pem\]/);
    assert.doesNotMatch(truncated.result.output, /BEGIN PRIVATE KEY/);
    assert.doesNotMatch(truncated.result.output, /MIIEvAIBADANBgkqhkiG9w0BAQEFAASC/);
  }
});

test("assignment does not recount a value already redacted by a more specific rule", () => {
  const assigned = inspect("TEST_API_KEY=sk-ant-abcdefghijklmnopqrstuvwxyz1234");
  assert.equal(assigned.redactions.count, 1);
  assert.deepEqual(assigned.redactions.rules, ["anthropic"]);
  assert.equal(assigned.result.ok, true);
  if (assigned.result.ok) {
    assert.match(assigned.result.output, /TEST_API_KEY=\[REDACTED:anthropic\]/);
    assert.doesNotMatch(assigned.result.output, /\[REDACTED:assignment\]/);
  }
});
