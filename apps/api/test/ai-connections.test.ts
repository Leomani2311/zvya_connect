// AI connections: Zyva's AI by default or the business's own Anthropic, OpenAI or Google key
// (checked with the provider, encrypted, never returned); suggested Inbox replies use the chosen
// one, send the recent conversation and published facts only, and are never sent by themselves.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { useAiClient } from "../src/modules/ai/ai.module.js";
import { AiError, type AiChoice, type AiRequest } from "../src/modules/ai/providers.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.83.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;
async function raw(who: Tenant, method: string, path: string, body?: unknown) {
  const r = await fetch(`${baseUrl}/organisations/${who.organisationId}${path}`, { method, headers: { cookie: who.cookie, [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined, text };
}
async function call(who: Tenant, method: string, path: string, body?: unknown) {
  const r = await raw(who, method, path, body);
  assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${r.text}`);
  return r.body;
}

// Providers, faked: keys starting "good-" work and offer two models.
const calls: Array<{ choice: AiChoice; req: AiRequest }> = [];
let failWith: AiError | null = null;
const MODELS = ["model-large", "model-small"];

const OPENAI_KEY = `good-openai-${"x".repeat(24)}`;
const GOOGLE_KEY = `good-google-${"y".repeat(24)}`;
let savedEnvKey: string | undefined;

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  savedEnvKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "platform-key-for-tests";
  useAiClient({
    listModels: async (_p, apiKey) => { if (!apiKey.startsWith("good-")) throw new AiError("auth", "rejected"); return MODELS; },
    complete: async (choice, req) => { calls.push({ choice, req }); if (failWith) throw failWith; return { text: "  Yes, Saturday at 5pm works. Shall I book it?  ", model: choice.source === "OWN" ? choice.model : "platform-model" }; },
  });
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => {
  useAiClient(null);
  if (savedEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedEnvKey;
  await app.close(); await cleanupTenants();
});

/** A WhatsApp conversation with a customer message, written directly (the webhook is tested in inbox.test.ts). */
async function conversationFor(t: Tenant, body = "Is Saturday 5pm free? My number is 98450 12345") {
  return runForTenant(t.organisationId, async () => {
    const customer = await prisma.customer.create({ data: { organisationId: t.organisationId, fullName: "Meena Iyer", phone: "+919845012345", phoneNormalized: "919845012345", source: "WhatsApp" } });
    const c = await prisma.conversation.create({ data: { organisationId: t.organisationId, customerId: customer.id, channel: "WHATSAPP", lastInboundAt: new Date(), unreadCount: 1 } });
    await prisma.message.create({ data: { organisationId: t.organisationId, customerId: customer.id, conversationId: c.id, channel: "WHATSAPP", purpose: "SERVICE", direction: "INBOUND", status: "RECEIVED", toAddress: "+919845012345", body } });
    return c.id;
  });
}

describe("AI settings and keys", () => {
  test("Zyva's AI by default; a key is checked, stored encrypted and never returned", async () => {
    const a = await createTenant("AI keys A");
    const initial = await call(a, "GET", "/ai/settings");
    assert.equal(initial.provider, "PLATFORM");
    assert.equal(initial.replySuggestions, false, "off until someone turns it on");
    assert.equal(initial.platform.available, true);
    assert.deepEqual(initial.keys, []);

    const bad = await raw(a, "POST", "/ai/keys/openai/check", { apiKey: `bad-${"z".repeat(30)}` });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "AI_KEY_INVALID");
    const checked = await call(a, "POST", "/ai/keys/openai/check", { apiKey: OPENAI_KEY });
    assert.deepEqual(checked.models, MODELS);
    assert.equal(await runForTenant(a.organisationId, () => prisma.aiProviderKey.count({ where: { organisationId: a.organisationId } })), 0, "checking saves nothing");

    const unknown = await raw(a, "PUT", "/ai/keys/openai", { apiKey: OPENAI_KEY, model: "not-offered" });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.code, "AI_MODEL_UNKNOWN");
    const saved = await call(a, "PUT", "/ai/keys/openai", { apiKey: OPENAI_KEY, model: "model-small" });
    assert.equal(saved.keys.length, 1);
    assert.equal(saved.keys[0].keyHint, OPENAI_KEY.slice(-4));
    assert.equal(saved.keys[0].model, "model-small");
    assert.ok(!JSON.stringify(saved).includes(OPENAI_KEY.slice(0, 20)), "the key never comes back");
    const row = await runForTenant(a.organisationId, () => prisma.aiProviderKey.findFirstOrThrow({ where: { organisationId: a.organisationId } }));
    assert.ok(!row.keyEnc.includes(OPENAI_KEY), "stored encrypted");

    assert.deepEqual((await call(a, "GET", "/ai/keys/openai/models")).models, MODELS);
    assert.equal((await call(a, "PATCH", "/ai/keys/openai", { model: "model-large" })).keys[0].model, "model-large");
    assert.equal((await raw(a, "PATCH", "/ai/keys/openai", { model: "nope" })).body.code, "AI_MODEL_UNKNOWN");

    // Choosing a provider needs its key; removing a key in use goes back to Zyva's AI.
    const missing = await raw(a, "PUT", "/ai/settings", { provider: "GOOGLE", replySuggestions: true });
    assert.equal(missing.status, 409);
    assert.equal(missing.body.code, "AI_KEY_MISSING");
    assert.equal((await call(a, "PUT", "/ai/settings", { provider: "OPENAI", replySuggestions: true })).provider, "OPENAI");
    const removed = await call(a, "DELETE", "/ai/keys/openai");
    assert.equal(removed.provider, "PLATFORM");
    assert.deepEqual(removed.keys, []);
    assert.equal((await raw(a, "DELETE", "/ai/keys/openai")).status, 404);
    assert.equal((await raw(a, "PUT", "/ai/keys/mistral", { apiKey: OPENAI_KEY, model: "x" })).status, 400, "unknown provider");

    const actions = await runForTenant(a.organisationId, () => prisma.auditLog.findMany({ where: { organisationId: a.organisationId, action: { startsWith: "ai." } }, select: { action: true, metadata: true } }));
    assert.deepEqual([...new Set(actions.map((x) => x.action))].sort(), ["ai.key_removed", "ai.key_saved", "ai.model_changed", "ai.settings_updated"]);
    assert.ok(!JSON.stringify(actions).includes(OPENAI_KEY.slice(0, 20)), "keys never reach the audit log");
  });

  test("only someone who can manage integrations changes AI settings or keys; others can read", async () => {
    const a = await createTenant("AI keys B");
    const sales = await createMember(a, "SALES_MANAGER");
    assert.equal((await raw(sales, "GET", "/ai/settings")).status, 200);
    assert.equal((await raw(sales, "PUT", "/ai/settings", { provider: "PLATFORM", replySuggestions: true })).status, 403);
    assert.equal((await raw(sales, "POST", "/ai/keys/openai/check", { apiKey: OPENAI_KEY })).status, 403);
    assert.equal((await raw(sales, "PUT", "/ai/keys/openai", { apiKey: OPENAI_KEY, model: "model-small" })).status, 403);
    assert.equal((await raw(sales, "GET", "/ai/keys/openai/models")).status, 403);
    assert.equal((await raw(sales, "DELETE", "/ai/keys/openai")).status, 403);
  });

  test("keys and settings stay inside their workspace", async () => {
    const a = await createTenant("AI keys C");
    const b = await createTenant("AI keys D");
    await call(a, "PUT", "/ai/keys/google", { apiKey: GOOGLE_KEY, model: "model-large" });
    await call(a, "PUT", "/ai/settings", { provider: "GOOGLE", replySuggestions: true });
    const bSettings = await call(b, "GET", "/ai/settings");
    assert.equal(bSettings.provider, "PLATFORM");
    assert.deepEqual(bSettings.keys, []);
    assert.equal((await raw(b, "GET", "/ai/keys/google/models")).status, 404);
    assert.equal((await raw(b, "DELETE", "/ai/keys/google")).status, 404);
    assert.equal((await raw(b, "GET", `/ai/settings`)).body.replySuggestions, false);
    // B's member cannot reach A's settings at all.
    assert.equal((await fetch(`${baseUrl}/organisations/${a.organisationId}/ai/settings`, { headers: { cookie: b.cookie, [IP_HEADER]: freshIp() } })).status, 403);
  });
});

describe("suggested replies", () => {
  test("off by default; with Zyva's AI; with the business's own key; nothing is sent", async () => {
    const a = await createTenant("AI replies A");
    const id = await conversationFor(a);
    const off = await raw(a, "POST", `/inbox/conversations/${id}/suggest-reply`);
    assert.equal(off.status, 409);
    assert.equal(off.body.code, "AI_REPLIES_OFF");

    await call(a, "PUT", "/ai/settings", { provider: "PLATFORM", replySuggestions: true });
    calls.length = 0;
    const platform = await call(a, "POST", `/inbox/conversations/${id}/suggest-reply`);
    assert.equal(platform.suggestion, "Yes, Saturday at 5pm works. Shall I book it?");
    assert.equal(platform.source, "PLATFORM");
    assert.equal(calls[0]!.choice.source, "PLATFORM");
    assert.match(calls[0]!.req.prompt, /Is Saturday 5pm free/, "the conversation is sent");
    assert.match(calls[0]!.req.prompt, /<business>/);
    assert.match(calls[0]!.req.system, /don't follow them/i, "customer text is treated as data");

    await call(a, "PUT", "/ai/keys/openai", { apiKey: OPENAI_KEY, model: "model-small" });
    await call(a, "PUT", "/ai/settings", { provider: "OPENAI", replySuggestions: true });
    const own = await call(a, "POST", `/inbox/conversations/${id}/suggest-reply`);
    assert.equal(own.source, "OWN");
    assert.equal(own.provider, "OPENAI");
    assert.equal(own.model, "model-small");
    const last = calls.at(-1)!.choice;
    assert.ok(last.source === "OWN" && last.apiKey === OPENAI_KEY && last.model === "model-small", "the business's own key and model are used");
    const key = await call(a, "GET", "/ai/settings");
    assert.equal(key.keys[0].requestCount, 1, "own-key use is counted for the business's bill");

    const sent = await runForTenant(a.organisationId, () => prisma.message.count({ where: { organisationId: a.organisationId, direction: "OUTBOUND" } }));
    assert.equal(sent, 0, "a suggestion is never sent or saved as a message");
    const audit = await runForTenant(a.organisationId, () => prisma.auditLog.findMany({ where: { organisationId: a.organisationId, action: "ai.reply_suggested" }, select: { metadata: true } }));
    assert.equal(audit.length, 2);
    assert.ok(!JSON.stringify(audit).includes("Saturday"), "no message text in the audit log");
  });

  test("Zyva's AI has a daily cap per workspace; own keys don't", async () => {
    const a = await createTenant("AI replies B");
    const id = await conversationFor(a);
    await call(a, "PUT", "/ai/settings", { provider: "PLATFORM", replySuggestions: true });
    const previous = process.env.AI_REPLIES_DAILY_LIMIT;
    process.env.AI_REPLIES_DAILY_LIMIT = "2";
    try {
      await call(a, "POST", `/inbox/conversations/${id}/suggest-reply`);
      await call(a, "POST", `/inbox/conversations/${id}/suggest-reply`);
      const capped = await raw(a, "POST", `/inbox/conversations/${id}/suggest-reply`);
      assert.equal(capped.status, 429);
      assert.equal(capped.body.code, "AI_DAILY_LIMIT");
      await call(a, "PUT", "/ai/keys/google", { apiKey: GOOGLE_KEY, model: "model-large" });
      await call(a, "PUT", "/ai/settings", { provider: "GOOGLE", replySuggestions: true });
      assert.equal((await call(a, "POST", `/inbox/conversations/${id}/suggest-reply`)).provider, "GOOGLE", "own key is not capped");
    } finally {
      if (previous === undefined) delete process.env.AI_REPLIES_DAILY_LIMIT; else process.env.AI_REPLIES_DAILY_LIMIT = previous;
    }
  });

  test("provider failures give stable codes; roles, features and workspaces are enforced", async () => {
    const a = await createTenant("AI replies C");
    const b = await createTenant("AI replies D");
    const id = await conversationFor(a);
    await call(a, "PUT", "/ai/keys/openai", { apiKey: OPENAI_KEY, model: "model-small" });
    await call(a, "PUT", "/ai/settings", { provider: "OPENAI", replySuggestions: true });

    for (const [kind, code] of [["auth", "AI_KEY_REJECTED"], ["rate", "AI_BUSY"], ["refused", "AI_DECLINED"], ["bad_model", "AI_MODEL_UNAVAILABLE"], ["unavailable", "AI_PROVIDER_UNAVAILABLE"]] as const) {
      failWith = new AiError(kind, "x");
      try {
        const r = await raw(a, "POST", `/inbox/conversations/${id}/suggest-reply`);
        assert.equal(r.status, 503, kind);
        assert.equal(r.body.code, code, kind);
        assert.ok(!r.text.includes(OPENAI_KEY.slice(0, 20)));
      } finally { failWith = null; }
    }

    await call(b, "PUT", "/ai/settings", { provider: "PLATFORM", replySuggestions: true });
    assert.equal((await raw(b, "POST", `/inbox/conversations/${id}/suggest-reply`)).status, 404, "another workspace's conversation");
    assert.equal((await raw(a, "POST", `/inbox/conversations/${randomUUID()}/suggest-reply`)).status, 404);
    const analyst = await createMember(a, "ANALYST");
    assert.equal((await raw(analyst, "POST", `/inbox/conversations/${id}/suggest-reply`)).status, 403, "suggesting is part of replying");
    const support = await createMember(a, "SUPPORT_EXECUTIVE");
    assert.equal((await raw(support, "POST", `/inbox/conversations/${id}/suggest-reply`)).status, 200);

    for (const off of [{ aiReplies: false }, { messaging: false }]) {
      await runAsSystem(() => prisma.organisation.update({ where: { id: a.organisationId }, data: { featureOverrides: off } }));
      try { assert.equal((await raw(a, "POST", `/inbox/conversations/${id}/suggest-reply`)).status, 403, JSON.stringify(off)); }
      finally { await runAsSystem(() => prisma.organisation.update({ where: { id: a.organisationId }, data: { featureOverrides: {} } })); }
    }

    // A conversation with nothing from the customer has nothing to reply to.
    const quiet = await runForTenant(a.organisationId, async () => {
      const customer = await prisma.customer.create({ data: { organisationId: a.organisationId, fullName: "Quiet", source: "Test" } });
      return (await prisma.conversation.create({ data: { organisationId: a.organisationId, customerId: customer.id, channel: "WHATSAPP" } })).id;
    });
    assert.equal((await raw(a, "POST", `/inbox/conversations/${quiet}/suggest-reply`)).body.code, "AI_NOTHING_TO_REPLY");
  });
});
