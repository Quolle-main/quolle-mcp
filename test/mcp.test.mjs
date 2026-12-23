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
  ]) assert.ok(byName[name], `missing ${name}`);
  for (const name of ["list_contacts", "get_campaign", "get_campaign_links", "check_campaign", "get_automation", "list_suppressions"]) {
    assert.equal(byName[name].annotations?.readOnlyHint, true, name);
  }
  assert.equal(byName.add_contact.annotations?.readOnlyHint, false);
});

test("no tool can launch a campaign, import a list, enable an automation or delete", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).join(" ");
  assert.doesNotMatch(names, /send_campaign|create_campaign|resume|import|enable|delete|remove/);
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
