const test = require("node:test");
const assert = require("node:assert/strict");
const { friendlyGeminiError, errorDetail } = require("./gemini-client");

// Errors shaped like the ones generateContent throws ("Gemini <status> <STATUS>: <message>").
const apiError = (status, apiStatus, message) =>
  Object.assign(new Error(`Gemini ${status}${apiStatus ? ` ${apiStatus}` : ""}: ${message}`), { status, apiStatus });
const both = (err) => [
  friendlyGeminiError(err, { model: "gemini-x" }),
  friendlyGeminiError(err, { model: "gemini-x", filename: "a.jpg" }),
];

const OVERLOADED = [
  "Gemini is temporarily overloaded — try again in a moment.",
  "Gemini is temporarily overloaded for a.jpg — try again in a moment.",
];
const NETWORK = [
  "Could not reach Gemini — please check your internet connection and try again.",
  "Could not reach Gemini for a.jpg — please check your internet connection and try again.",
];

test("503, UNAVAILABLE and overloaded say Gemini is overloaded", () => {
  assert.deepEqual(both(apiError(503, "UNAVAILABLE", "The model is overloaded. Please try again later.")), OVERLOADED);
  assert.deepEqual(both(apiError(503, "", "Service down")), OVERLOADED);
  assert.deepEqual(both(new Error("UNAVAILABLE")), OVERLOADED);
  assert.deepEqual(both(new Error("The model is Overloaded right now")), OVERLOADED);
});

test("network failures still say Gemini could not be reached", () => {
  for (const message of [
    "fetch failed",
    "getaddrinfo ENOTFOUND generativelanguage.googleapis.com",
    "read ECONNRESET",
    "connect ECONNREFUSED 127.0.0.1:443",
    "getaddrinfo EAI_AGAIN generativelanguage.googleapis.com",
    "network is down",
    "Connection closed",
  ]) assert.deepEqual(both(new Error(message)), NETWORK, message);
});

test("the other mappings are unchanged", () => {
  assert.deepEqual(both(apiError(429, "RESOURCE_EXHAUSTED", "Quota exceeded")), [
    "Quota exceeded — gemini-x requires billing enabled. Go to aistudio.google.com to enable billing.",
    "Quota exceeded for a.jpg — gemini-x requires billing enabled on your Google account. Go to aistudio.google.com to enable billing.",
  ]);
  for (const err of [
    apiError(401, "UNAUTHENTICATED", "no"),
    apiError(403, "PERMISSION_DENIED", "no"),
    apiError(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key."),
  ]) assert.deepEqual(both(err), [
    "Invalid API key — check your Gemini API key in Settings.",
    "Invalid API key for a.jpg — check your Gemini API key in Settings.",
  ]);
  assert.deepEqual(both(apiError(404, "NOT_FOUND", "models/gemini-x is not found")), [
    "Model not available — check your API key has access to gemini-x.",
    "Model not available for a.jpg — check your API key has access to gemini-x.",
  ]);
  for (const err of [
    apiError(504, "DEADLINE_EXCEEDED", "slow"),
    Object.assign(new Error("Gemini request timed out after 300s"), { code: "ETIMEDOUT" }),
  ]) assert.deepEqual(both(err), [
    "Request timed out — try again or reduce the number of specimens.",
    "Timeout processing a.jpg — image may be too large. Try a smaller image.",
  ]);
  assert.deepEqual(both(apiError(500, "INTERNAL", "oops")), [
    "Gemini server error — please try again in a moment.",
    "Gemini server error for a.jpg — please try again in a moment.",
  ]);
  assert.equal(
    friendlyGeminiError(apiError(400, "INVALID_ARGUMENT", "Unable to process input image."), { filename: "a.jpg" }),
    "a.jpg — could not open image. File may be corrupted or in an unsupported format.",
  );
  assert.deepEqual(both(new Error("Gemini returned no text content (finishReason: SAFETY).")), [
    "Gemini API error: Gemini returned no text content (finishReason: SAFETY).",
    "Failed a.jpg: Gemini returned no text content (finishReason: SAFETY).",
  ]);
});

// A made-up key in Google's format ("AIza" + 35 characters).
const KEY = "AIzaSyD-fake_Key0123456789abcdefghijklm";

test("the raw detail keeps the service's message on one line", () => {
  assert.equal(
    errorDetail(apiError(503, "UNAVAILABLE", "The model is overloaded.\n  Please try again later.")),
    "Gemini 503 UNAVAILABLE: The model is overloaded. Please try again later.",
  );
  assert.equal(errorDetail("plain text"), "plain text");
  assert.equal(errorDetail(null), "");
  assert.equal(errorDetail(new Error("x".repeat(500))).length, 200);
});

test("the raw detail never contains an API key", () => {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/m:generateContent?key=${KEY}`;
  for (const message of [
    `request to ${url} failed`,
    `request to ${url}&alt=json failed`,
    `bad api_key=${KEY}`,
    `{"key": "${KEY}"}`,
    `Bearer ${KEY}`,
  ]) {
    const out = errorDetail(new Error(message));
    assert.ok(!out.includes("AIza"), out);
    assert.ok(out.includes("[redacted]"), out);
  }
  assert.equal(errorDetail(new Error(`request to ${url}&alt=json failed`)),
    "request to https://generativelanguage.googleapis.com/v1beta/models/m:generateContent?key=[redacted]&alt=json failed");
  assert.equal(errorDetail(new Error("key=abc123")), "key=[redacted]");
});

test("the raw detail removes the configured keys and tokens wherever they appear", () => {
  const token = "vv-token-0123456789";
  const out = errorDetail(new Error(`server echoed ${token} and ${KEY}`), [KEY, token, "", null]);
  assert.equal(out, "server echoed [redacted] and [redacted]");
});

test("a key cut by the 200-character limit is removed before the cut", () => {
  const out = errorDetail(new Error(`${"x".repeat(190)} ${KEY}`));
  assert.ok(!out.includes("AIza"), out);
  assert.ok(out.length <= 200);
  const out2 = errorDetail(new Error(`${"x".repeat(190)} key=${KEY}`));
  assert.ok(!/key=AIza/.test(out2), out2);
});
