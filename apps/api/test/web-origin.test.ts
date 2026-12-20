// Production refuses a WEB_ORIGIN that would break the session cookie or CORS (docs/DEPLOY_WEB.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { webOriginProblem } from "../src/modules/core/web-origin.js";

const prod = (WEB_ORIGIN?: string) => webOriginProblem({ NODE_ENV: "production", ...(WEB_ORIGIN === undefined ? {} : { WEB_ORIGIN }) });

test("a sibling https subdomain is accepted", () => {
  assert.equal(prod("https://app.example.com"), null);
  assert.equal(prod("https://app.example.co.in:8443"), null);
});

test("production rejects origins that would break cookies or CORS", () => {
  assert.match(prod() ?? "", /required/);
  assert.match(prod("app.example.com") ?? "", /not a URL/);
  assert.match(prod("http://app.example.com") ?? "", /https/);
  assert.match(prod("https://app.example.com/") ?? "", /no path or trailing slash/);
  assert.match(prod("https://app.example.com/login") ?? "", /no path/);
  assert.match(prod("https://d111111abcdef8.cloudfront.net") ?? "", /cloudfront/);
  assert.match(prod("https://localhost") ?? "", /public domain/);
  assert.match(prod("https://10.0.0.5") ?? "", /public domain/);
});

test("development is not checked", () => {
  assert.equal(webOriginProblem({ NODE_ENV: "development" }), null);
  assert.equal(webOriginProblem({}), null);
});
