// Drives the built server the way an MCP client (Claude Desktop, Cursor) does:
// over stdio, with the official client, against a local stand-in for the API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = new URL("../dist/index.js", import.meta.url).pathname;
let api, client;
let seen = [];
let routes = {};

before(async () => {
  api = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ line: `${req.method} ${req.url}`, body: raw ? JSON.parse(raw) : undefined });
      const [status, body] = routes[`${req.method} ${req.url.split("?")[0]}`] ?? [200, {}];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      env: { ...process.env, QUOLLE_API_KEY: "qle_test", QUOLLE_BASE_URL: `http://127.0.0.1:${api.address().port}` },
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await client?.close();
  api.close();
});

async function call(name, args = {}) {
  seen = [];
  const r = await client.callTool({ name, arguments: args });
  return { isError: Boolean(r.isError), data: JSON.parse(r.content[0].text) };
}

test("lists every tool, with read-only lookups marked as such", async () => {
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const name of [
    "send_email", "send_batch", "get_email", "list_emails", "cancel_email", "list_domains",
    "list_contact_lists", "list_contacts", "add_contact", "list_segments", "list_topics",
    "list_campaigns", "get_campaign", "get_campaign_links", "check_campaign", "list_automations", "get_automation",
    "list_automation_runs", "list_templates", "get_template", "save_template",
    "list_suppressions", "suppress_address",
    "reschedule_email", "get_email_attachments", "share_email", "find_contacts", "get_contact", "update_contact",
    "add_contact_to_list", "get_contact_segments", "list_contact_fields", "list_contact_imports",
    "save_campaign_draft", "duplicate_campaign", "publish_template", "duplicate_template", "check_domain_dns", "list_request_logs",
    "list_offers", "get_offer", "check_offer_code", "create_offer", "upload_offer_codes",
    "list_purchases", "get_purchase", "report_purchase",
  ]) assert.ok(byName[name], `missing ${name}`);
  for (const name of [
    "list_contacts", "get_campaign", "get_campaign_links", "check_campaign", "get_automation", "list_suppressions",
    "get_email_attachments", "find_contacts", "get_contact", "get_contact_segments", "list_contact_fields",
    "list_contact_imports", "check_domain_dns", "list_request_logs",
    "list_offers", "get_offer", "check_offer_code", "list_purchases", "get_purchase",
  ]) {
    assert.equal(byName[name].annotations?.readOnlyHint, true, name);
  }
  assert.equal(byName.add_contact.annotations?.readOnlyHint, false);
});

test("no tool can launch a campaign, send a draft, import a list, enable an automation or delete", async () => {
  const { tools } = await client.listTools();
  // Reading import history is fine; no tool that changes anything may do these.
  const writes = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name).join(" ");
  assert.doesNotMatch(writes, /send_campaign|send_draft|create_campaign|resume|import|enable|delete|remove|unsuppress/);
  // Nor spend a code, refund an order or withdraw an offer: those change what
  // customers can do at a checkout.
  assert.doesNotMatch(writes, /redeem|refund|withdraw|archive/);
  assert.ok(tools.every((t) => !t.annotations?.destructiveHint || t.name === "cancel_email"));
});

test("lookups hit the right routes", async () => {
  routes = { "GET /v1/contacts/lists": [200, { lists: [{ id: "l1", contactCount: 3 }] }] };
  const r = await call("list_contact_lists");
  assert.equal(r.data.lists[0].contactCount, 3);
  assert.deepEqual(seen.map((s) => s.line), ["GET /v1/contacts/lists"]);

  await call("list_contacts", { listId: "l1", page: 2, limit: 50 });
  assert.equal(seen[0].line, "GET /v1/contacts/l1?page=2&limit=50");
  await call("get_campaign", { id: "b1" });
  assert.equal(seen[0].line, "GET /v1/broadcasts/b1");
  await call("get_campaign_links", { id: "b1" });
  assert.equal(seen[0].line, "GET /v1/broadcasts/b1/links");
  await call("list_automation_runs", { id: "a1", status: "failed" });
  assert.equal(seen[0].line, "GET /v1/automations/a1/runs?status=failed");
  await call("list_suppressions", { email: "x@acme.com" });
  assert.equal(seen[0].line, "GET /v1/suppressions?email=x%40acme.com");
});

test("check_campaign combines the pre-send check with the audience, and sends nothing", async () => {
  routes = {
    "POST /v1/broadcasts/preflight": [200, { ok: true, issues: [] }],
    "POST /v1/broadcasts/preview": [200, { recipientCount: 1234, sample: ["a@acme.com"] }],
  };
  const r = await call("check_campaign", { listId: "l1", from: "news@mail.acme.com", subject: "Hi", html: "<p>Hi</p>", segmentId: "s1" });
  assert.equal(r.isError, false);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.audience.recipientCount, 1234);
  assert.deepEqual(seen.map((s) => s.line).sort(), ["POST /v1/broadcasts/preflight", "POST /v1/broadcasts/preview"]);
  assert.deepEqual(seen.find((s) => s.line.endsWith("preview")).body, { listId: "l1", segmentId: "s1" });
});

test("get_automation includes per-step results", async () => {
  routes = {
    "GET /v1/automations/a1": [200, { id: "a1", name: "Welcome", steps: [] }],
    "GET /v1/automations/a1/stats": [200, { steps: { hello: { reached: 10 } } }],
  };
  const r = await call("get_automation", { id: "a1" });
  assert.equal(r.data.name, "Welcome");
  assert.equal(r.data.stats.steps.hello.reached, 10);
});

test("the writes: one contact, one suppression, a template", async () => {
  routes = { "POST /v1/contacts/l1": [201, { id: "c1", email: "ada@acme.com" }] };
  await call("add_contact", { listId: "l1", email: "ada@acme.com", firstName: "Ada" });
  assert.deepEqual(seen[0], { line: "POST /v1/contacts/l1", body: { email: "ada@acme.com", firstName: "Ada" } });

  await call("suppress_address", { email: "stop@acme.com" });
  assert.deepEqual(seen[0], { line: "POST /v1/suppressions", body: { email: "stop@acme.com" } });

  await call("save_template", { slug: "welcome", name: "Welcome", subject: "Hi {{name}}", body: "<p>Hi</p>", draft: true });
  assert.deepEqual(seen[0], { line: "POST /v1/templates", body: { slug: "welcome", name: "Welcome", subject: "Hi {{name}}", body: "<p>Hi</p>", draft: true } });

  await call("save_template", { id: "tp1", subject: "Welcome, {{name}}" });
  assert.deepEqual(seen[0], { line: "PUT /v1/templates/tp1", body: { subject: "Welcome, {{name}}" } });
});

test("save_template says what a new template is missing, without calling the API", async () => {
  const r = await call("save_template", { slug: "welcome" });
  assert.equal(r.isError, true);
  assert.equal(r.data.code, "missing_required_field");
  assert.match(r.data.error, /name, subject, body/);
  assert.equal(seen.length, 0);
});

test("API errors reach the agent with their code", async () => {
  routes = { "GET /v1/broadcasts": [403, { code: "restricted_api_key", error: "This API key can only send email." }] };
  const r = await call("list_campaigns");
  assert.equal(r.isError, true);
  assert.equal(r.data.code, "restricted_api_key");
  assert.equal(r.data.status, 403);
});

test("send_email takes copies, several reply-to addresses, headers and a topic", async () => {
  routes = { "POST /v1/emails/send": [200, { id: "e1" }] };
  await call("send_email", {
    from: "hi@mail.acme.com", to: "ada@acme.com", subject: "Hi", html: "<p>Hi</p>",
    cc: ["a@acme.com"], bcc: "audit@acme.com", replyTo: ["s@acme.com", "t@acme.com"],
    headers: { "X-Ref": "order-1" }, topicId: "t1",
  });
  assert.deepEqual(seen[0].body, {
    from: "hi@mail.acme.com", to: "ada@acme.com", subject: "Hi", html: "<p>Hi</p>",
    cc: ["a@acme.com"], bcc: "audit@acme.com", replyTo: ["s@acme.com", "t@acme.com"],
    headers: { "X-Ref": "order-1" }, topicId: "t1",
  });
  const { tools } = await client.listTools();
  const batch = tools.find((t) => t.name === "send_batch");
  const item = batch.inputSchema.properties.emails.items.properties;
  assert.ok(item.headers && item.topicId && !item.cc && !item.bcc);
});

test("one email: reschedule, attachments, share", async () => {
  await call("reschedule_email", { id: "e1", scheduledAt: "2027-01-05T09:00:00Z" });
  assert.deepEqual(seen[0], { line: "PATCH /v1/emails/e1", body: { scheduledAt: "2027-01-05T09:00:00Z" } });
  await call("get_email_attachments", { id: "e1" });
  assert.equal(seen[0].line, "GET /v1/emails/e1/attachments");
  await call("share_email", { id: "e1", expiresInHours: 4 });
  assert.deepEqual(seen[0], { line: "POST /v1/emails/e1/share", body: { expiresInHours: 4 } });
  await call("share_email", { id: "e1" });
  assert.deepEqual(seen[0].body, {});
});

test("account-wide contacts, by id or address", async () => {
  await call("find_contacts", { email: "acme", unsubscribed: false, limit: 50, after: "c9" });
  assert.equal(seen[0].line, "GET /v1/contacts?email=acme&unsubscribed=false&limit=50&after=c9");
  await call("get_contact", { contact: "ada@acme.com" });
  assert.equal(seen[0].line, "GET /v1/contacts/ada%40acme.com");
  await call("add_contact", { email: "bo@acme.com", listIds: ["l1", "l2"], phone: "+234" });
  assert.deepEqual(seen[0], { line: "POST /v1/contacts", body: { email: "bo@acme.com", phone: "+234", listIds: ["l1", "l2"] } });
  await call("add_contact", { email: "cy@acme.com" });
  assert.deepEqual(seen[0], { line: "POST /v1/contacts", body: { email: "cy@acme.com" } });
  const both = await call("add_contact", { email: "x@acme.com", listId: "l1", listIds: ["l2"] });
  assert.equal(both.isError, true);
  assert.equal(seen.length, 0);
  await call("update_contact", { contact: "c1", phone: null, metadata: { trial: null }, unsubscribed: true });
  assert.deepEqual(seen[0], { line: "PATCH /v1/contacts/c1", body: { phone: null, metadata: { trial: null }, unsubscribed: true } });
  // Opting someone back in isn't the sender's to do: the schema refuses it.
  seen = [];
  const optIn = await client.callTool({ name: "update_contact", arguments: { contact: "c1", unsubscribed: false } });
  assert.equal(optIn.isError, true);
  assert.equal(seen.length, 0);
  await call("add_contact_to_list", { contact: "c1", listId: "l2" });
  assert.equal(seen[0].line, "POST /v1/contacts/c1/lists/l2");
  await call("get_contact_segments", { contact: "c1" });
  assert.equal(seen[0].line, "GET /v1/contacts/c1/segments");
  await call("list_contact_fields");
  assert.equal(seen[0].line, "GET /v1/contacts/properties");
  await call("list_contact_imports", { limit: 5 });
  assert.equal(seen[0].line, "GET /v1/contacts/imports?limit=5");
  await call("list_contact_imports", { id: "i1" });
  assert.equal(seen[0].line, "GET /v1/contacts/imports/i1");
});

test("campaign drafts are saved and copied, never sent", async () => {
  routes = { "POST /v1/broadcasts/drafts": [201, { draft: { id: "d1" } }] };
  const r = await call("save_campaign_draft", { name: "Feb", listId: "l1" });
  assert.equal(r.data.draft.id, "d1");
  assert.deepEqual(seen[0], { line: "POST /v1/broadcasts/drafts", body: { name: "Feb", listId: "l1" } });
  await call("save_campaign_draft", { id: "d1", subject: "February", segmentId: null });
  assert.deepEqual(seen[0], { line: "PATCH /v1/broadcasts/d1", body: { subject: "February", segmentId: null } });
  await call("duplicate_campaign", { id: "b1" });
  assert.equal(seen[0].line, "POST /v1/broadcasts/b1/duplicate");
  await call("list_campaigns", { limit: 10, after: "b0" });
  assert.equal(seen[0].line, "GET /v1/broadcasts?limit=10&after=b0");
});

test("templates, domain DNS and request logs", async () => {
  await call("publish_template", { id: "tp1" });
  assert.equal(seen[0].line, "POST /v1/templates/tp1/publish");
  await call("duplicate_template", { id: "tp1", slug: "welcome-v2" });
  assert.deepEqual(seen[0], { line: "POST /v1/templates/tp1/duplicate", body: { slug: "welcome-v2" } });
  await call("duplicate_template", { id: "tp1" });
  assert.deepEqual(seen[0].body, {});
  await call("check_domain_dns", { id: "d1" });
  assert.equal(seen[0].line, "GET /v1/domains/d1/records?check=true");
  await call("list_request_logs", { status: "4xx", method: "POST", apiKeyId: "k1" });
  assert.equal(seen[0].line, "GET /v1/request-logs?status=4xx&method=POST&apiKeyId=k1");
  await call("list_request_logs", { id: "r1" });
  assert.equal(seen[0].line, "GET /v1/request-logs/r1");
});

test("offers and purchases: lookups, creating an offer, adding codes, recording an order", async () => {
  routes = {
    "GET /v1/offers/of_1": [200, { offer: { id: "of_1", codes: { total: 3, assigned: 1, redeemed: 0, available: 2 } } }],
    "GET /v1/offers/of_1/codes": [200, { data: [{ code: "SHIP-1" }], has_more: false }],
    "POST /v1/purchases": [201, { purchase: { orderId: "1001", campaignId: "bc_1", attributedBy: "code" }, duplicate: false }],
  };
  await call("list_offers");
  assert.equal(seen[0].line, "GET /v1/offers");
  await call("list_offers", { includeArchived: true });
  assert.equal(seen[0].line, "GET /v1/offers?includeArchived=true");

  let r = await call("get_offer", { id: "of_1" });
  assert.deepEqual(seen.map((s) => s.line), ["GET /v1/offers/of_1"]);
  r = await call("get_offer", { id: "of_1", codes: "available", limit: 10 });
  assert.deepEqual(seen.map((s) => s.line), ["GET /v1/offers/of_1", "GET /v1/offers/of_1/codes?status=available&limit=10"]);
  assert.equal(r.data.offer.codes.available, 2);
  assert.equal(r.data.codes.data[0].code, "SHIP-1");

  await call("check_offer_code", { code: " xmas-7kq2mp4d " });
  assert.equal(seen[0].line, "GET /v1/offers/codes/xmas-7kq2mp4d");

  await call("create_offer", { name: "Xmas", kind: "generated", prefix: "XMAS", description: "15% off" });
  assert.deepEqual(seen[0], { line: "POST /v1/offers", body: { name: "Xmas", kind: "generated", prefix: "XMAS", description: "15% off" } });
  await call("upload_offer_codes", { id: "of_1", codes: ["SHIP-1", "SHIP-2"] });
  assert.deepEqual(seen[0], { line: "POST /v1/offers/of_1/codes", body: { codes: ["SHIP-1", "SHIP-2"] } });

  r = await call("report_purchase", { orderId: "1001", amount: 15000, email: "ada@acme.com", code: "XMAS-7KQ2MP4D" });
  assert.deepEqual(seen[0].body, { orderId: "1001", amount: 15000, email: "ada@acme.com", code: "XMAS-7KQ2MP4D" });
  assert.equal(r.data.purchase.attributedBy, "code");

  await call("list_purchases", { campaignId: "bc_1", limit: 5 });
  assert.equal(seen[0].line, "GET /v1/purchases?campaignId=bc_1&limit=5");
  await call("get_purchase", { orderId: "order #7" });
  assert.equal(seen[0].line, "GET /v1/purchases/order%20%237");
});

test("campaign drafts and the pre-send check carry the offer", async () => {
  routes = {
    "POST /v1/broadcasts/preflight": [200, { ok: true, issues: [] }],
    "POST /v1/broadcasts/preview": [200, { recipientCount: 2 }],
  };
  await call("save_campaign_draft", { id: "d1", offerId: "of_1" });
  assert.deepEqual(seen[0], { line: "PATCH /v1/broadcasts/d1", body: { offerId: "of_1" } });
  await call("save_campaign_draft", { id: "d1", offerId: null });
  assert.deepEqual(seen[0].body, { offerId: null });

  await call("check_campaign", { listId: "l1", from: "a@acme.com", subject: "Gift", html: "{{offerCode}}", offerId: "of_1" });
  const preflight = seen.find((s) => s.line === "POST /v1/broadcasts/preflight");
  const preview = seen.find((s) => s.line === "POST /v1/broadcasts/preview");
  assert.equal(preflight.body.offerId, "of_1");
  assert.deepEqual(preview.body, { listId: "l1" });
});
