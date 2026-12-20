// Tests for the CloudFront viewer-request function (infra/cloudfront/web-viewer-request.js).
// Run: pnpm --filter @zyva/web test
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadViewerRequest } from "../scripts/viewer-request.mjs";

const handler = loadViewerRequest();
const run = (uri, querystring = {}) => handler({ request: { uri, querystring, headers: {} } });
const ID = "3f1c2a9e-8b7d-4c6e-9a1b-2d3e4f5a6b7c";

test("pages map to their .html file", () => {
  assert.equal(run("/").uri, "/index.html");
  assert.equal(run("/login").uri, "/login.html");
  assert.equal(run("/login/").uri, "/login.html");
  assert.equal(run("/customers/view").uri, "/customers/view.html");
  assert.equal(run("/settings/security").uri, "/settings/security.html");
});

test("the query string is kept (email links and the new id pages)", () => {
  const request = run("/verify-email", { token: { value: "abc" } });
  assert.equal(request.uri, "/verify-email.html");
  assert.deepEqual(request.querystring, { token: { value: "abc" } });
  assert.equal(run("/customers/view", { id: { value: ID } }).uri, "/customers/view.html");
});

test("files are served unchanged", () => {
  for (const uri of ["/_next/static/chunks/main-abc.js", "/favicon.ico", "/404.html", "/customers/view/__next._tree.txt", "/capture/__next.capture/__PAGE__.txt"]) {
    assert.equal(run(uri).uri, uri);
  }
});

test("old customer links redirect to the query-string page", () => {
  const response = run(`/customers/${ID}`);
  assert.equal(response.statusCode, 301);
  assert.equal(response.headers.location.value, `/customers/view?id=${ID}`);
  assert.equal(run(`/customers/${ID.toUpperCase()}/`).headers.location.value, `/customers/view?id=${ID}`);
});

test("old enquiry-form links (QR codes, iframes) redirect", () => {
  const response = run(`/capture/${ID}`);
  assert.equal(response.statusCode, 301);
  assert.equal(response.headers.location.value, `/capture?key=${ID}`);
});

test("static customer pages are not mistaken for ids", () => {
  assert.equal(run("/customers/duplicates").uri, "/customers/duplicates.html");
  assert.equal(run("/customers/import").uri, "/customers/import.html");
  assert.equal(run("/customers/not-a-uuid").uri, "/customers/not-a-uuid.html"); // missing file -> 404 page
  assert.equal(run(`/customers/${ID}/consents`).uri, `/customers/${ID}/consents.html`);
});
