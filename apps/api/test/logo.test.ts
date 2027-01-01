// Organisation logos: upload (type from the bytes, size and dimension limits, metadata removed),
// serving (members only, cache headers, nosniff), removal, the public enquiry-form logo, permissions,
// tenant isolation and audit entries.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { crc32, deflateSync } from "node:zlib";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanLogo } from "../src/modules/crm/logo.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.75.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;

type Result = { status: number; body: any; text: string; headers: Headers; bytes: Buffer };
async function call(who: { cookie: string } | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, { method, headers: { ...(who ? { cookie: who.cookie } : {}), [IP_HEADER]: freshIp(), ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString("utf8");
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text, headers: response.headers, bytes };
}

// ---------- Test images, built byte by byte ----------
function pngChunk(type: string, data: Buffer) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}
function png(side = 16, extra: Buffer[] = []) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(side, 0); ihdr.writeUInt32BE(side, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((side * 3 + 1) * side, 0x7f);
  for (let y = 0; y < side; y++) raw[y * (side * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), ...extra, pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}
const seg = (marker: number, data: Buffer) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(data.length + 2, 2); return Buffer.concat([h, data]); };
function jpeg() {
  const sof = Buffer.from([8, 0, 20, 0, 24, 1, 1, 0x11, 0]); // 8-bit, 20 high, 24 wide, one component
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")),
    seg(0xe1, Buffer.from("Exif\0\0GPS 18.5204N 73.8567E secret", "latin1")), seg(0xfe, Buffer.from("taken by someone", "latin1")),
    seg(0xc0, sof), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56]), Buffer.from([0xff, 0xd9])]);
}
function riffChunk(fourcc: string, data: Buffer) {
  const h = Buffer.alloc(8); h.write(fourcc, 0, "latin1"); h.writeUInt32LE(data.length, 4);
  return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
function webp(flags = 0x08) {
  const x = Buffer.alloc(10); x[0] = flags; x.writeUIntLE(31, 4, 3); x.writeUIntLE(39, 7, 3); // 32 x 40
  const l = Buffer.alloc(5); l[0] = 0x2f; l.writeUInt32LE((31) | (39 << 14), 1);
  const body = Buffer.concat([riffChunk("VP8X", x), riffChunk("VP8L", l), riffChunk("EXIF", Buffer.from("GPS secret", "latin1"))]);
  const head = Buffer.alloc(12); head.write("RIFF", 0, "latin1"); head.writeUInt32LE(body.length + 4, 4); head.write("WEBP", 8, "latin1");
  return Buffer.concat([head, body]);
}
const b64 = (b: Buffer) => b.toString("base64");
const logo = (t: Tenant) => `/organisations/${t.organisationId}/logo`;

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("logo files", () => {
  test("PNG keeps its image and loses text and EXIF chunks", () => {
    const input = png(16, [pngChunk("tEXt", Buffer.from("Comment\0GPS secret", "latin1")), pngChunk("eXIf", Buffer.from("GPS secret", "latin1"))]);
    const out = cleanLogo(input);
    assert.equal(out.contentType, "image/png");
    assert.deepEqual([out.width, out.height], [16, 16]);
    assert.ok(!out.data.includes("GPS secret"));
    assert.ok(out.data.includes(Buffer.from("IDAT")) && out.data.includes(Buffer.from("IEND")));
    assert.equal(cleanLogo(out.data).data.length, out.data.length, "cleaning twice changes nothing");
  });
  test("JPEG loses EXIF and comments, keeps JFIF and the image data", () => {
    const out = cleanLogo(jpeg());
    assert.equal(out.contentType, "image/jpeg");
    assert.deepEqual([out.width, out.height], [24, 20]);
    assert.ok(!out.data.includes("GPS") && !out.data.includes("taken by"));
    assert.ok(out.data.includes("JFIF") && out.data.includes(Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56])));
  });
  test("WebP loses its EXIF chunk and flag", () => {
    const out = cleanLogo(webp());
    assert.equal(out.contentType, "image/webp");
    assert.deepEqual([out.width, out.height], [32, 40]);
    assert.ok(!out.data.includes("GPS secret"));
    assert.equal((out.data[20] ?? 0) & 0x08, 0);
    assert.equal(out.data.readUInt32LE(4), out.data.length - 8, "RIFF size matches");
  });
  test("SVG, HTML, animations, tiny and damaged images are refused", () => {
    const code = (b: Buffer) => { try { cleanLogo(b); return "accepted"; } catch (e) { return (e as { code?: string }).code; } };
    assert.equal(code(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), "LOGO_INVALID");
    assert.equal(code(Buffer.from("<html><body>hi</body></html>")), "LOGO_INVALID");
    assert.equal(code(png(16, [pngChunk("acTL", Buffer.alloc(8))])), "LOGO_INVALID");
    assert.equal(code(webp(0x02)), "LOGO_INVALID");
    assert.equal(code(png(8)), "LOGO_DIMENSIONS");
    assert.equal(code(png(16).subarray(0, 40)), "LOGO_INVALID");
    assert.equal(code(Buffer.alloc(600 * 1024)), "LOGO_TOO_LARGE");
  });
});

describe("logo API", () => {
  test("upload, serve with safe headers, replace, cache and remove", async () => {
    const t = await createTenant("logo-owner");
    assert.equal((await call(t, "GET", logo(t))).status, 404);
    const up = await call(t, "PUT", logo(t), { image: `data:image/png;base64,${b64(png(16, [pngChunk("tEXt", Buffer.from("GPS secret", "latin1"))]))}` });
    assert.equal(up.status, 200, up.text);
    assert.equal(up.body.version, 1); assert.equal(up.body.contentType, "image/png");

    const got = await call(t, "GET", `${logo(t)}?v=1`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.match(got.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.match(got.headers.get("cache-control") ?? "", /private, max-age=31536000, immutable/);
    assert.ok(!got.bytes.includes("GPS secret"), "metadata removed before storing");
    const again = await call(t, "GET", logo(t), undefined, { "if-none-match": got.headers.get("etag") ?? "" });
    assert.equal(again.status, 304);
    assert.match((await call(t, "GET", logo(t))).headers.get("cache-control") ?? "", /no-cache/);

    const replaced = await call(t, "PUT", logo(t), { image: b64(jpeg()) });
    assert.equal(replaced.body.version, 2);
    assert.equal((await call(t, "GET", logo(t))).headers.get("content-type"), "image/jpeg");
    const workspace = await call(t, "GET", `/organisations/${t.organisationId}/workspace`);
    assert.equal(workspace.body.logoVersion, 2);

    assert.equal((await call(t, "DELETE", logo(t))).status, 204);
    assert.equal((await call(t, "GET", logo(t))).status, 404);
    assert.equal((await call(t, "DELETE", logo(t))).status, 204, "removing twice is fine");
    assert.equal((await call(t, "GET", `/organisations/${t.organisationId}/workspace`)).body.logoVersion, null);

    const audit = await runAsSystem(() => prisma.auditLog.findMany({ where: { organisationId: t.organisationId, action: { startsWith: "organisation.logo" } }, orderBy: { createdAt: "asc" } }));
    assert.deepEqual(audit.map((a) => a.action), ["organisation.logo_updated", "organisation.logo_updated", "organisation.logo_removed"]);
    assert.ok(!JSON.stringify(audit).includes("base64"), "audit holds no image data");
  });

  test("refusals have stable codes and change nothing", async () => {
    const t = await createTenant("logo-refuse");
    const svg = await call(t, "PUT", logo(t), { image: b64(Buffer.from("<svg><script>alert(1)</script></svg>")) });
    assert.equal(svg.status, 400); assert.equal(svg.body.code, "LOGO_INVALID");
    const small = await call(t, "PUT", logo(t), { image: b64(png(8)) });
    assert.equal(small.body.code, "LOGO_DIMENSIONS");
    const big = await call(t, "PUT", logo(t), { image: b64(Buffer.alloc(560 * 1024, 1)) });
    assert.equal(big.body.code, "LOGO_TOO_LARGE");
    const junk = await call(t, "PUT", logo(t), { image: "not base64 at all!" });
    assert.equal(junk.body.code, "LOGO_INVALID");
    assert.equal((await call(t, "PUT", logo(t), { image: b64(png()), contentType: "image/svg+xml" })).status, 400, "unknown fields refused");
    assert.equal((await call(t, "GET", logo(t))).status, 404);
  });

  test("members see the logo; only settings managers change it; other organisations get nothing", async () => {
    const t = await createTenant("logo-perm");
    const other = await createTenant("logo-other");
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "PUT", logo(t), { image: b64(png()) })).status, 403);
    ok(await call(t, "PUT", logo(t), { image: b64(png()) }));
    assert.equal((await call(agent, "GET", logo(t))).status, 200);
    assert.equal((await call(agent, "DELETE", logo(t))).status, 403);
    assert.equal((await call(other, "GET", logo(t))).status, 403);
    assert.equal((await call(other, "PUT", logo(t), { image: b64(png()) })).status, 403);
    assert.equal((await call(other, "GET", logo(other))).status, 404, "their own organisation still has none");
    assert.equal((await call(null, "GET", logo(t))).status, 401);
  });

  test("the public enquiry form shows the logo while the form is on", async () => {
    const t = await createTenant("logo-public");
    const { publicLeadKey } = await runAsSystem(() => prisma.organisation.findUniqueOrThrow({ where: { id: t.organisationId }, select: { publicLeadKey: true } }));
    assert.equal((await call(null, "GET", `/public/lead-capture/${publicLeadKey}`)).body.logoVersion, null);
    assert.equal((await call(null, "GET", `/public/lead-capture/${publicLeadKey}/logo`)).status, 404);
    ok(await call(t, "PUT", logo(t), { image: b64(webp()) }));
    assert.equal((await call(null, "GET", `/public/lead-capture/${publicLeadKey}`)).body.logoVersion, 1);
    const pub = await call(null, "GET", `/public/lead-capture/${publicLeadKey}/logo?v=1`);
    assert.equal(pub.status, 200);
    assert.equal(pub.headers.get("content-type"), "image/webp");
    assert.equal(pub.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.match(pub.headers.get("cache-control") ?? "", /^public/);
    assert.equal((await call(null, "GET", `/public/lead-capture/${randomUUID()}/logo`)).status, 404);
    assert.equal((await call(null, "GET", `/public/lead-capture/not-a-key/logo`)).status, 404);
    await runAsSystem(() => prisma.organisation.update({ where: { id: t.organisationId }, data: { featureOverrides: { leadCapture: false } } }));
    assert.equal((await call(null, "GET", `/public/lead-capture/${publicLeadKey}/logo`)).status, 404, "a switched-off form shows nothing");
  });
});

function ok(result: Result) {
  assert.ok(result.status >= 200 && result.status < 300, `${result.status} ${result.text}`);
  return result.body;
}
