#!/usr/bin/env node
/**
 * Quolle MCP server — lets AI agents (Claude Desktop, Cursor, and other MCP
 * clients) send transactional email through Quolle, and look up contacts,
 * campaigns, automations and templates.
 *
 * Auth: set QUOLLE_API_KEY in the client's MCP server config (env). A
 * sending-only key is enough for the sending tools, and is the safer thing to
 * hand an agent; everything else needs a full-access key.
 * Transport: stdio (the standard for local MCP servers).
 *
 * Deliberately no bulk sending: there is no way to set `type: "marketing"`,
 * launch a campaign, import a list or turn an automation on from here. Those
 * reach many people at once and belong in the dashboard or the CLI, where a
 * person sees the audience and confirms. An agent can read all of it, add one
 * contact, suppress an address, and write templates.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const VERSION = "1.3.0";
const BASE_URL = process.env.QUOLLE_BASE_URL?.replace(/\/+$/, "") || "https://api.quolle.com";
const API_KEY = process.env.QUOLLE_API_KEY;
const MAX_RETRIES = 3;

type ApiResult = { ok: boolean; status: number; data: Record<string, unknown> };

// ── Authenticated fetch to the Quolle API ─────────────────────────────────────
// Same retry rules as the SDKs: a 429 was never processed, so it is retried
// (honouring Retry-After) unless it is a quota limit; a 5xx or network error is retried only for
// GET/DELETE or when an Idempotency-Key makes the POST safe to repeat.
async function api(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<ApiResult> {
  if (!API_KEY) {
    return {
      ok: false,
      status: 0,
      data: { code: "missing_api_key", error: "QUOLLE_API_KEY is not set in this MCP server's environment." },
    };
  }
  const safeToRepeat = method === "GET" || method === "DELETE" || Boolean(headers?.["Idempotency-Key"]);

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
          "User-Agent": `quolle-mcp/${VERSION}`,
          ...(headers ?? {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (safeToRepeat && attempt < MAX_RETRIES) {
        await sleep(backoffMs(attempt));
        continue;
      }
      return { ok: false, status: 0, data: { error: `Network error: ${(err as Error).message}` } };
    }

    const text = await res.text();
    let data: Record<string, unknown> = {};
    let parsed = true;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      parsed = false;
      data = { error: "Unexpected non-JSON response from the Quolle API", raw: text.slice(0, 500) };
    }

    // A quota 429 resets at midnight UTC or the next period, and a Retry-After
    // over a minute means "not soon": hand the agent the code at once so it can
    // tell the user, rather than stalling the tool call.
    const code = typeof data.code === "string" ? data.code : "";
    const wait = retryAfterMs(res.headers.get("retry-after"));
    const retryable =
      (res.status === 429 && !NO_RETRY_CODES.has(code)) || (res.status >= 500 && res.status <= 504 && safeToRepeat);
    if (retryable && attempt < MAX_RETRIES && (wait === null || wait <= MAX_RETRY_WAIT_MS)) {
      await sleep(wait ?? backoffMs(attempt));
      continue;
    }
    if (!parsed) return { ok: false, status: res.status, data };
    return { ok: res.ok, status: res.status, data };
  }
}

function backoffMs(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8000) + Math.floor(Math.random() * 250);
}
function retryAfterMs(h: string | null): number | null {
  const secs = h ? Number(h) : NaN;
  return Number.isFinite(secs) ? Math.max(0, secs * 1000) : null;
}
const NO_RETRY_CODES = new Set(["daily_quota_exceeded", "warmup_limit_exceeded", "monthly_quota_exceeded"]);
const MAX_RETRY_WAIT_MS = 60_000;
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Uniform tool result: JSON the agent can read and act on. On failure the API's
// `code` (e.g. "domain_not_verified", "rate_limit_exceeded") is kept, so the
// agent can tell "fix the input" from "wait" from "stop".
function result(r: ApiResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(r.ok ? r.data : { status: r.status, ...r.data }, null, 2) }],
    isError: !r.ok,
  };
}

// ── Shared email fields (mirrors POST /v1/emails/send) ────────────────────────
const attachment = z.object({
  filename: z.string().describe('Attachment file name, e.g. "invoice.pdf".'),
  content: z.string().optional().describe("File bytes, base64-encoded (use this OR path)."),
  path: z.string().url().optional().describe("HTTPS URL Quolle fetches at send time (use this OR content)."),
  contentType: z.string().optional().describe('MIME type, e.g. "application/pdf".'),
  contentId: z.string().optional().describe('Set to embed inline via <img src="cid:the-id">.'),
});

const emailFields = {
  from: z.string().describe('Sender, e.g. "Acme <hello@mail.acme.com>". Its domain must be verified (see list_domains).'),
  to: z.union([z.string(), z.array(z.string()).min(1).max(50)]).describe("Recipient address, or up to 50 addresses."),
  subject: z.string().optional().describe("Subject line (required when sending html)."),
  html: z.string().optional().describe("HTML body. Use html OR template, not both."),
  text: z.string().optional().describe("Optional plain-text body (generated from html if omitted)."),
  template: z.string().optional().describe("Slug of a saved template. Use template OR html, not both."),
  variables: z.record(z.string(), z.unknown()).optional().describe("Template variables."),
  replyTo: z.string().optional().describe("Reply-To address."),
  scheduledAt: z.string().optional().describe("ISO 8601 time to send later, e.g. 2026-12-25T09:00:00Z."),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Your own key/values, echoed back in webhooks."),
};

const server = new McpServer({ name: "quolle", version: VERSION });

// ── send_email ────────────────────────────────────────────────────────────────
server.registerTool(
  "send_email",
  {
    title: "Send email",
    description:
      "Send one transactional email (OTP, receipt, notification, verification). Provide `html` with `subject`, or a `template` slug with `variables`. The `from` domain must be verified. Pass an `idempotencyKey` (e.g. the order or user id plus purpose) so that if you retry, the email is not sent twice.",
    inputSchema: {
      ...emailFields,
      attachments: z.array(attachment).max(20).optional().describe("Up to 20 files, 10 MB total."),
      idempotencyKey: z.string().optional().describe("Same key = same result, never a second send. Strongly recommended."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ idempotencyKey, ...payload }) =>
    result(await api("POST", "/v1/emails/send", payload, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined)),
);

// ── send_batch ────────────────────────────────────────────────────────────────
server.registerTool(
  "send_batch",
  {
    title: "Send a batch of emails",
    description:
      "Send up to 100 emails in one all-or-nothing request (no attachments in a batch). Each item takes the same fields as send_email.",
    inputSchema: {
      emails: z.array(z.object(emailFields)).min(1).max(100).describe("The emails to send."),
      idempotencyKey: z.string().optional().describe("Same key = same result, never a second send."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ emails, idempotencyKey }) =>
    result(await api("POST", "/v1/emails/batch", { emails }, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined)),
);

// ── get_email ─────────────────────────────────────────────────────────────────
server.registerTool(
  "get_email",
  {
    title: "Get email status",
    description: "Look up one email by id: status (queued, sent, delivered, bounced, complained, failed…) and open/click counts.",
    inputSchema: { id: z.string().describe("The email id returned by send_email.") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ id }) => result(await api("GET", `/v1/emails/${encodeURIComponent(id)}`)),
);

// ── list_emails ───────────────────────────────────────────────────────────────
server.registerTool(
  "list_emails",
  {
    title: "List recent emails",
    description: "List recent sends, newest first, optionally filtered by status or recipient. Needs a full-access API key.",
    inputSchema: {
      status: z.string().optional().describe("e.g. delivered, bounced, failed, queued."),
      recipient: z.string().optional().describe("Only emails to this address."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 20."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ status, recipient, limit }) => {
    const q = new URLSearchParams();
    if (status) q.set("status", status);
    if (recipient) q.set("recipient", recipient);
    q.set("limit", String(limit ?? 20));
    return result(await api("GET", `/v1/logs?${q}`));
  },
);

// ── cancel_email ──────────────────────────────────────────────────────────────
server.registerTool(
  "cancel_email",
  {
    title: "Cancel a scheduled email",
    description: "Cancel a scheduled email that has not been sent yet.",
    inputSchema: { id: z.string().describe("The scheduled email's id.") },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ id }) => result(await api("DELETE", `/v1/emails/${encodeURIComponent(id)}/cancel`)),
);

// ── list_domains ──────────────────────────────────────────────────────────────
server.registerTool(
  "list_domains",
  {
    title: "List sending domains",
    description:
      "List the account's sending domains and whether each is verified. Use it to pick a valid `from` before sending. Needs a full-access API key.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => result(await api("GET", "/v1/domains")),
);

// ── Contacts, campaigns, automations, templates ─────────────────────────────
// Lookups are read-only. The writes are one contact, one suppression, or a
// template: nothing here mails a list.

const enc = encodeURIComponent;
const READ = { readOnlyHint: true, openWorldHint: false } as const;
const FULL_ACCESS = " Needs a full-access API key.";

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

server.registerTool(
  "list_contact_lists",
  {
    title: "List contact lists",
    description: "The account's contact lists, with how many contacts each has and whether double opt-in is on." + FULL_ACCESS,
    inputSchema: {},
    annotations: READ,
  },
  async () => result(await api("GET", "/v1/contacts/lists")),
);

server.registerTool(
  "list_contacts",
  {
    title: "List contacts on a list",
    description: "One page of a list's contacts, newest first, with subscription status." + FULL_ACCESS,
    inputSchema: {
      listId: z.string().describe("The list's id (see list_contact_lists)."),
      page: z.number().int().min(1).optional().describe("Default 1."),
      limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
    },
    annotations: READ,
  },
  async ({ listId, page, limit }) => result(await api("GET", `/v1/contacts/${enc(listId)}${qs({ page, limit })}`)),
);

server.registerTool(
  "add_contact",
  {
    title: "Add a contact to a list",
    description:
      "Add one person to a contact list, for example someone who just signed up. If the list has double opt-in, a new contact gets a confirmation email and stays pending until they click it. An address already on this list is left as it is and comes back as { duplicate: true, contact }. A likely mistyped address (gamil.com) is still added, with a `warning` whose `suggestion` you can offer the user. Only add people who asked to hear from this sender." +
      FULL_ACCESS,
    inputSchema: {
      listId: z.string().describe("The list's id (see list_contact_lists)."),
      email: z.string().describe("The contact's email address."),
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional().describe("Custom fields, usable in segments and merge tags."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ listId, ...contact }) => result(await api("POST", `/v1/contacts/${enc(listId)}`, contact)),
);

server.registerTool(
  "list_segments",
  {
    title: "List segments",
    description: "Saved audience rules, each with how many contacts it matches now." + FULL_ACCESS,
    inputSchema: {},
    annotations: READ,
  },
  async () => result(await api("GET", "/v1/segments")),
);

server.registerTool(
  "list_topics",
  {
    title: "List topics",
    description: "Kinds of mail a contact can opt out of one at a time, each with how many people opted out." + FULL_ACCESS,
    inputSchema: {},
    annotations: READ,
  },
  async () => result(await api("GET", "/v1/topics")),
);

server.registerTool(
  "list_campaigns",
  {
    title: "List campaigns",
    description:
      "Marketing campaigns, newest first, with status and delivery, bounce and open counts." +
      ` A campaign stopped part-way through has status "held", with \`hold\` saying why (and a due scheduled one that can't start yet shows \`hold\` too). If \`hold.resumable\` is true, the account stopped it (an unpaid or lapsed plan, a plan limit, a sending domain that stopped verifying) and the user can resume it in the dashboard or with \`quolle campaigns resume\` once that's dealt with; otherwise Quolle stopped it and support resumes it. Resuming sends mail, so it isn't a tool here.` +
      FULL_ACCESS,
    inputSchema: {},
    annotations: READ,
  },
  async () => result(await api("GET", "/v1/broadcasts")),
);

server.registerTool(
  "get_campaign",
  {
    title: "Get a campaign's results",
    description:
      "One campaign: its stats (delivered, opened, clicked, bounced, unsubscribed), who was and wasn't mailed and why, per-recipient activity, the saved template it started from, and `hold` if it's held (see list_campaigns)." +
      FULL_ACCESS,
    inputSchema: { id: z.string().describe("The campaign's id (see list_campaigns).") },
    annotations: READ,
  },
  async ({ id }) => result(await api("GET", `/v1/broadcasts/${enc(id)}`)),
);

server.registerTool(
  "get_campaign_links",
  {
    title: "What people clicked in a campaign",
    description:
      "Each link in a campaign with how many people clicked it and the total clicks, most clicked first, named by its words in the email (\"Apply for a loan\") where they can be found. A link is counted without its query string, so utm tags don't split it." +
      FULL_ACCESS,
    inputSchema: { id: z.string().describe("The campaign's id (see list_campaigns).") },
    annotations: READ,
  },
  async ({ id }) => result(await api("GET", `/v1/broadcasts/${enc(id)}/links`)),
);

server.registerTool(
  "check_campaign",
  {
    title: "Check a campaign before it is sent",
    description:
      "Check a draft campaign without sending anything: how many people it would actually reach after unsubscribes, bounces and opt-outs, and any problems (an unverified From domain, an unknown merge tag) with how to fix them. Sending is done in the Quolle dashboard or CLI, not here." +
      FULL_ACCESS,
    inputSchema: {
      listId: z.string().describe("The contact list it would go to."),
      from: z.string().describe('Sender, e.g. "Acme <news@mail.acme.com>".'),
      subject: z.string(),
      html: z.string(),
      topicId: z.string().optional().describe("Leaves out people who opted out of this topic."),
      segmentId: z.string().optional().describe("Only the list's contacts matching this segment."),
    },
    annotations: READ,
  },
  async ({ listId, topicId, segmentId, ...message }) => {
    const audience = { listId, ...(topicId ? { topicId } : {}), ...(segmentId ? { segmentId } : {}) };
    const [preflight, reach] = await Promise.all([
      api("POST", "/v1/broadcasts/preflight", { ...audience, ...message }),
      api("POST", "/v1/broadcasts/preview", audience),
    ]);
    if (!preflight.ok) return result(preflight);
    if (!reach.ok) return result(reach);
    return result({ ok: true, status: 200, data: { ...preflight.data, audience: reach.data } });
  },
);

server.registerTool(
  "list_automations",
  {
    title: "List automations",
    description: "Automations and how many runs are running, completed and failed." + FULL_ACCESS,
    inputSchema: {},
    annotations: READ,
  },
  async () => result(await api("GET", "/v1/automations")),
);

server.registerTool(
  "get_automation",
  {
    title: "Get an automation",
    description: "One automation: its status, steps and how they connect, and results per step." + FULL_ACCESS,
    inputSchema: { id: z.string().describe("The automation's id (see list_automations).") },
    annotations: READ,
  },
  async ({ id }) => {
    const [automation, stats] = await Promise.all([
      api("GET", `/v1/automations/${enc(id)}`),
      api("GET", `/v1/automations/${enc(id)}/stats`),
    ]);
    if (!automation.ok) return result(automation);
    return result({ ok: true, status: 200, data: { ...automation.data, stats: stats.ok ? stats.data : null } });
  },
);

server.registerTool(
  "list_automation_runs",
  {
    title: "List an automation's runs",
    description: "Who is going through an automation, which step each person is on, and any error." + FULL_ACCESS,
    inputSchema: {
      id: z.string().describe("The automation's id."),
      status: z.enum(["running", "completed", "failed", "cancelled"]).optional(),
      limit: z.number().int().min(1).max(200).optional().describe("Default 50."),
    },
    annotations: READ,
  },
  async ({ id, status, limit }) => result(await api("GET", `/v1/automations/${enc(id)}/runs${qs({ status, limit })}`)),
);

server.registerTool(
  "list_templates",
  {
    title: "List templates",
    description: "Saved email templates (slug, name, subject). Send one with send_email's `template`." + FULL_ACCESS,
    inputSchema: {},
    annotations: READ,
  },
  async () => result(await api("GET", "/v1/templates")),
);

server.registerTool(
  "get_template",
  {
    title: "Get a template",
    description: "One template with its HTML body, plain-text body and layout." + FULL_ACCESS,
    inputSchema: { id: z.string().describe("The template's id (see list_templates).") },
    annotations: READ,
  },
  async ({ id }) => result(await api("GET", `/v1/templates/${enc(id)}`)),
);

server.registerTool(
  "save_template",
  {
    title: "Create or update a template",
    description:
      "Create a template, or update one by id (each save keeps the previous version). The body is Handlebars ({{name}}) and is checked when saved, so a broken one can't reach a send. Set draft: true to save work in progress that can't be sent yet." +
      FULL_ACCESS,
    inputSchema: {
      id: z.string().optional().describe("Update this template. Omit to create a new one."),
      slug: z.string().regex(/^[a-z0-9-]+$/).optional().describe("Lower-case letters, digits and dashes; what you send with. Required to create."),
      name: z.string().optional().describe("Required to create."),
      subject: z.string().optional().describe("Required to create."),
      body: z.string().optional().describe("Handlebars HTML. Required to create."),
      textBody: z.string().optional().describe("Optional plain-text version."),
      draft: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ id, ...fields }) => {
    if (id) return result(await api("PUT", `/v1/templates/${enc(id)}`, fields));
    const missing = (["slug", "name", "subject", "body"] as const).filter((k) => !fields[k]);
    if (missing.length) {
      return result({ ok: false, status: 0, data: { code: "missing_required_field", error: `To create a template, also give: ${missing.join(", ")}.` } });
    }
    return result(await api("POST", "/v1/templates", fields));
  },
);

server.registerTool(
  "list_suppressions",
  {
    title: "List suppressed addresses",
    description: "Addresses Quolle won't mail and why (bounce, complaint, unsubscribed, manual). Filter by email to check one address." + FULL_ACCESS,
    inputSchema: {
      email: z.string().optional().describe("Only this address."),
      reason: z.enum(["manual", "bounce", "validation", "complaint", "unsubscribed"]).optional(),
      limit: z.number().int().min(1).max(100).optional().describe("Default 50."),
      cursor: z.string().optional().describe("nextCursor from the previous page."),
    },
    annotations: READ,
  },
  async (q) => result(await api("GET", `/v1/suppressions${qs(q)}`)),
);

server.registerTool(
  "suppress_address",
  {
    title: "Stop mailing an address",
    description:
      "Add an address to the suppression list, so Quolle never mails it, for example when someone asks to be removed. Undoing it is limited, so only use it when that is what was asked for." +
      FULL_ACCESS,
    inputSchema: { email: z.string().describe("The address to stop mailing.") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ email }) => result(await api("POST", "/v1/suppressions", { email })),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is the MCP protocol channel; log to stderr.
  console.error(`Quolle MCP server v${VERSION} running (base: ${BASE_URL})`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
