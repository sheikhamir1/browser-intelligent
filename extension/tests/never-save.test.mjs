/**
 * Never-save host matcher tests (U-EXT-03).
 * Run: node --test extension/tests/
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { isNeverSaveHost, neverSavePatterns } from "../shared/defaults.js";

test("exact host matches, with or without www", () => {
  assert.equal(isNeverSaveHost("https://example.com/path", "example.com"), true);
  assert.equal(isNeverSaveHost("https://www.example.com/path", "example.com"), true);
  assert.equal(isNeverSaveHost("https://other.example.net/path", "example.com"), false);
});

test("wildcard subdomain matches subdomains and the bare host", () => {
  assert.equal(isNeverSaveHost("https://app.example.com/", "*.example.com"), true);
  assert.equal(isNeverSaveHost("https://example.com/", "*.example.com"), true);
  assert.equal(isNeverSaveHost("https://notexample.com/", "*.example.com"), false);
});

test("parsing accepts comma/newline lists and full URLs", () => {
  const patterns = neverSavePatterns("https://bank.example.com/login, internal.example.com\n*.secret.example");
  assert.deepEqual(patterns, ["bank.example.com", "internal.example.com", "*.secret.example"]);
  assert.equal(isNeverSaveHost("https://bank.example.com/accounts", patterns), true);
});

test("empty configuration never blocks", () => {
  assert.equal(isNeverSaveHost("https://example.com/", ""), false);
  assert.equal(isNeverSaveHost("https://example.com/", undefined), false);
  assert.equal(isNeverSaveHost("not a url", "example.com"), false);
});
