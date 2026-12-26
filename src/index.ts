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
 * launch a campaign (or send a draft), import a list or turn an automation on
 * from here. Those reach many people at once and belong in the dashboard or
 * the CLI, where a person sees the audience and confirms. Nothing deletes
 * either. An agent can read all of it, change one contact at a time, suppress
 * an address, write templates and campaign drafts, and move or share one email.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const VERSION = "1.5.0";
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
  replyTo: z
    .union([z.string(), z.array(z.string()).min(1).max(10)])
    .optional()
    .describe("Reply-To address, or up to 10."),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe('Up to 12 of your own email headers, e.g. { "X-Entity-Ref-ID": "order-123" }. Headers Quolle sets (From, To, Subject, List-Unsubscribe…) are refused.'),
  topicId: z.string().optional().describe("The topic this email is about: contacts who opted out of it are skipped (see list_topics)."),
  scheduledAt: z.string().optional().describe("ISO 8601 time to send later, e.g. 2026-12-25T09:00:00Z."),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Your own key/values, echoed back in webhooks."),
};

// Copies: send_email only (a batch refuses them).
const copyFields = {
  cc: z.union([z.string(), z.array(z.string()).min(1)]).optional().describe("Copies, seen by everyone. to, cc and bcc together take at most 50 addresses."),
  bcc: z.union([z.string(), z.array(z.string()).min(1)]).optional().describe("Blind copies, not seen by the other recipients. Counted in the same 50."),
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
      ...copyFields,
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
      "Send up to 100 emails in one all-or-nothing request (no attachments, cc or bcc in a batch). Each item takes the same fields as send_email.",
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

// ── reschedule_email ──────────────────────────────────────────────────────────
server.registerTool(
  "reschedule_email",
  {
    title: "Move a scheduled email",
    description:
      "Change when a scheduled email goes out. Same rules as scheduling: in the future, at most 90 days ahead. Only an email still scheduled can be moved (409 otherwise).",
    inputSchema: {
      id: z.string().describe("The scheduled email's id."),
      scheduledAt: z.string().describe("New ISO 8601 time with an offset or Z, e.g. 2027-01-05T09:00:00Z."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, scheduledAt }) => result(await api("PATCH", `/v1/emails/${encodeURIComponent(id)}`, { scheduledAt })),
);

// ── get_email_attachments ─────────────────────────────────────────────────────
server.registerTool(
  "get_email_attachments",
  {
    title: "What an email carried",
    description: "The attachments an email was sent with: file name, type and size. Quolle keeps the record, not the files themselves.",
    inputSchema: { id: z.string().describe("The email's id.") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ id }) => result(await api("GET", `/v1/emails/${encodeURIComponent(id)}/attachments`)),
);

// ── share_email ───────────────────────────────────────────────────────────────
server.registerTool(
  "share_email",
  {
    title: "Share a link to an email",
    description:
      "Make a link that shows an email as it was sent, for someone without access to the account (support, a colleague). Anyone with the link can view it until it expires, and it can't be withdrawn early, so only make one when asked.",
    inputSchema: {
      id: z.string().describe("The email's id."),
      expiresInHours: z.number().int().min(1).max(168).optional().describe("Default 24."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ id, expiresInHours }) =>
    result(await api("POST", `/v1/emails/${encodeURIComponent(id)}/share`, expiresInHours ? { expiresInHours } : {})),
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
const OFFER_TAGS =
  " Each recipient's code shows where the message has {{offerCode}}; {{offerName}}, {{offerDescription}} and {{offerExpires}} are available too.";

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
    description:
      "One page of a list's contacts, newest first, with subscription status. Page by number, or pass the last contact's id as `after`." + FULL_ACCESS,
    inputSchema: {
      listId: z.string().describe("The list's id (see list_contact_lists)."),
      page: z.number().int().min(1).optional().describe("Default 1."),
      limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
      after: z.string().optional().describe("The last contact id you have, for the next page."),
    },
    annotations: READ,
  },
  async ({ listId, page, limit, after }) => result(await api("GET", `/v1/contacts/${enc(listId)}${qs({ page, limit, after })}`)),
);

server.registerTool(
  "find_contacts",
  {
    title: "Find contacts in the account",
    description:
      "Contacts across the whole account (a contact exists once per address; lists group them), newest first. Filter by part of an address, by list, or by whether they unsubscribed. `has_more` says there is another page: pass the last id as `after`." +
      FULL_ACCESS,
    inputSchema: {
      email: z.string().optional().describe("Part of an address, e.g. a domain."),
      listId: z.string().optional().describe("Only contacts on this list."),
      unsubscribed: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
      after: z.string().optional().describe("The last contact id you have, for the next page."),
    },
    annotations: READ,
  },
  async (q) => result(await api("GET", `/v1/contacts${qs(q)}`)),
);

server.registerTool(
  "get_contact",
  {
    title: "Get a contact",
    description: "One contact by id or email address: name, phone, custom fields, which lists it's on, and the topics it opted out of." + FULL_ACCESS,
    inputSchema: { contact: z.string().describe("The contact's id, or its email address.") },
    annotations: READ,
  },
  async ({ contact }) => result(await api("GET", `/v1/contacts/${enc(contact)}`)),
);

server.registerTool(
  "add_contact",
  {
    title: "Add a contact",
    description:
      "Add one person, for example someone who just signed up: to one list (`listId`), to several (`listIds`), or to the account on no list. If a list has double opt-in, a new contact gets a confirmation email and stays pending until they click it. An address already there is left as it is and comes back as { duplicate: true, contact }. A likely mistyped address (gamil.com) is still added, with a `warning` whose `suggestion` you can offer the user. Only add people who asked to hear from this sender." +
      FULL_ACCESS,
    inputSchema: {
      listId: z.string().optional().describe("Add to this list (see list_contact_lists)."),
      listIds: z.array(z.string()).max(20).optional().describe("Or add to these lists, up to 20. Not with listId."),
      email: z.string().describe("The contact's email address."),
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      phone: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional().describe("Custom fields, usable in segments and merge tags."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ listId, listIds, ...contact }) => {
    if (listId && listIds) {
      return result({ ok: false, status: 0, data: { code: "invalid_input", error: "Give listId or listIds, not both." } });
    }
    // One list: the list route (also how double opt-in confirmations go out).
    if (listId) return result(await api("POST", `/v1/contacts/${enc(listId)}`, contact));
    return result(await api("POST", "/v1/contacts", listIds ? { ...contact, listIds } : contact));
  },
);

server.registerTool(
  "update_contact",
  {
    title: "Update a contact",
    description:
      "Change one contact, by id or email address. `metadata` is merged: keys given replace those keys and a null removes one. A null name or phone clears it. `unsubscribed` can only be set to true, when the person asked to stop getting marketing mail; opting back in is theirs to do. Custom fields declared with a type (see list_contact_fields) must match it." +
      FULL_ACCESS,
    inputSchema: {
      contact: z.string().describe("The contact's id, or its email address."),
      firstName: z.string().nullable().optional(),
      lastName: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      unsubscribed: z.literal(true).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ contact, ...fields }) => result(await api("PATCH", `/v1/contacts/${enc(contact)}`, fields)),
);

server.registerTool(
  "add_contact_to_list",
  {
    title: "Put a contact on a list",
    description: "Put an existing contact on another list. `added` is false if it was already there. Only for people who asked to hear about it." + FULL_ACCESS,
    inputSchema: {
      contact: z.string().describe("The contact's id, or its email address."),
      listId: z.string().describe("The list's id (see list_contact_lists)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ contact, listId }) => result(await api("POST", `/v1/contacts/${enc(contact)}/lists/${enc(listId)}`)),
);

server.registerTool(
  "get_contact_segments",
  {
    title: "Segments a contact is in",
    description: "The saved segments a contact matches right now." + FULL_ACCESS,
    inputSchema: { contact: z.string().describe("The contact's id, or its email address.") },
    annotations: READ,
  },
  async ({ contact }) => result(await api("GET", `/v1/contacts/${enc(contact)}/segments`)),
);

server.registerTool(
  "list_contact_fields",
  {
    title: "List typed contact fields",
    description:
      "Custom contact fields declared with a type (string, number, boolean or date). Values written through the API must match a declared field's type; undeclared fields are stored as given." +
      FULL_ACCESS,
    inputSchema: {},
    annotations: READ,
  },
  async () => result(await api("GET", "/v1/contacts/properties")),
);

server.registerTool(
  "list_contact_imports",
  {
    title: "List CSV imports",
    description:
      "Past CSV imports, newest first, with how many contacts each imported, updated and skipped. Importing itself is done in the dashboard or CLI." +
      FULL_ACCESS,
    inputSchema: {
      id: z.string().optional().describe("One import, with its full summary."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 50."),
      after: z.string().optional().describe("The last import id you have, for the next page."),
    },
    annotations: READ,
  },
  async ({ id, limit, after }) =>
    result(await api("GET", id ? `/v1/contacts/imports/${enc(id)}` : `/v1/contacts/imports${qs({ limit, after })}`)),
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
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe("Default 50."),
      after: z.string().optional().describe("The last campaign id you have, for the next page (when has_more is true)."),
    },
    annotations: READ,
  },
  async ({ limit, after }) => result(await api("GET", `/v1/broadcasts${qs({ limit, after })}`)),
);

server.registerTool(
  "get_campaign",
  {
    title: "Get a campaign's results",
    description:
      "One campaign: its stats (delivered, opened, clicked, bounced, unsubscribed), who was and wasn't mailed and why, per-recipient activity, the saved template it started from, and `hold` if it's held (see list_campaigns). A draft also carries `draft`: its saved list, sender, subject and HTML. `offer` is its coupon offer, and `revenue` what it earned: orders, buyers, revenue per currency, how many came by code or by click, and buyers as a percentage of delivered." +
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
      offerId: z.string().optional().describe("Its coupon offer, if any: the offer's tags are then filled, and an offer that can't be used is reported."),
    },
    annotations: READ,
  },
  async ({ listId, topicId, segmentId, offerId, ...message }) => {
    const audience = { listId, ...(topicId ? { topicId } : {}), ...(segmentId ? { segmentId } : {}) };
    const [preflight, reach] = await Promise.all([
      api("POST", "/v1/broadcasts/preflight", { ...audience, ...(offerId ? { offerId } : {}), ...message }),
      api("POST", "/v1/broadcasts/preview", audience),
    ]);
    if (!preflight.ok) return result(preflight);
    if (!reach.ok) return result(reach);
    return result({ ok: true, status: 200, data: { ...preflight.data, audience: reach.data } });
  },
);

server.registerTool(
  "save_campaign_draft",
  {
    title: "Save a campaign draft",
    description:
      "Create a campaign draft, or change one by id. Every field is optional; a null clears one. Saving sends nothing: a person reviews the audience and sends it from the dashboard or with `quolle campaigns send-draft`. Use check_campaign to see who it would reach and what needs fixing." +
      FULL_ACCESS,
    inputSchema: {
      id: z.string().optional().describe("Change this draft. Omit to create a new one."),
      name: z.string().nullable().optional().describe("Internal name."),
      listId: z.string().nullable().optional().describe("The contact list it goes to."),
      from: z.string().optional().describe('Sender, e.g. "Acme <news@mail.acme.com>".'),
      replyTo: z.string().nullable().optional(),
      subject: z.string().optional(),
      html: z.string().optional(),
      topicId: z.string().nullable().optional().describe("Leaves out people who opted out of this topic."),
      segmentId: z.string().nullable().optional().describe("Only the list's contacts matching this segment."),
      templateId: z.string().nullable().optional().describe("Start from a saved template (id or slug)."),
      offerId: z
        .string()
        .nullable()
        .optional()
        .describe(`A coupon offer (see list_offers): every recipient gets their own code.${OFFER_TAGS}`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ id, ...fields }) =>
    result(id ? await api("PATCH", `/v1/broadcasts/${enc(id)}`, fields) : await api("POST", "/v1/broadcasts/drafts", fields)),
);

server.registerTool(
  "duplicate_campaign",
  {
    title: "Copy a campaign into a new draft",
    description: "Copy any campaign, sent or not, into a new draft with no recipients or results, to reuse it. Sends nothing." + FULL_ACCESS,
    inputSchema: { id: z.string().describe("The campaign's id (see list_campaigns).") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ id }) => result(await api("POST", `/v1/broadcasts/${enc(id)}/duplicate`)),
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
  "publish_template",
  {
    title: "Publish a draft template",
    description: "Make a draft template sendable. Changes nothing else and writes no version." + FULL_ACCESS,
    inputSchema: { id: z.string().describe("The template's id (see list_templates).") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id }) => result(await api("POST", `/v1/templates/${enc(id)}/publish`)),
);

server.registerTool(
  "duplicate_template",
  {
    title: "Copy a template",
    description:
      "Copy a template to change it without touching the original. The copy is a draft with its own history; slug defaults to the original's plus -copy." +
      FULL_ACCESS,
    inputSchema: {
      id: z.string().describe("The template's id (see list_templates)."),
      slug: z.string().regex(/^[a-z0-9-]+$/).optional(),
      name: z.string().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ id, ...copy }) => result(await api("POST", `/v1/templates/${enc(id)}/duplicate`, copy)),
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

server.registerTool(
  "check_domain_dns",
  {
    title: "Check a domain's DNS records",
    description:
      "Look up a sending domain's DNS records now: each record's status (ok, missing or wrong), the value found, and whether they are all published. Use it to tell someone exactly which record to fix." +
      FULL_ACCESS,
    inputSchema: { id: z.string().describe("The domain's id (see list_domains).") },
    annotations: READ,
  },
  async ({ id }) => result(await api("GET", `/v1/domains/${enc(id)}/records?check=true`)),
);

server.registerTool(
  "list_request_logs",
  {
    title: "List API requests",
    description:
      "Requests made with the account's API keys in the last 30 days, newest first: method, path, status, time taken, and for an error the code and message returned. Use it to find out why a call failed. Bodies aren't recorded." +
      FULL_ACCESS,
    inputSchema: {
      id: z.string().optional().describe("One request, by id."),
      status: z.string().optional().describe('An exact status ("422") or a class ("4xx", "5xx").'),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
      apiKeyId: z.string().optional().describe("Only requests made with this key."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 50."),
      after: z.string().optional().describe("The last request id you have, for the next page."),
    },
    annotations: READ,
  },
  async ({ id, ...q }) => result(await api("GET", id ? `/v1/request-logs/${enc(id)}` : `/v1/request-logs${qs(q)}`)),
);

// ── Offers and purchases ─────────────────────────────────────────────────────
// Looking up offers, codes and orders, creating an offer, adding codes and
// recording an order. Spending a code, refunding an order and withdrawing an
// offer change what customers can do at a checkout, so they're done in the
// dashboard, CLI or SDKs, not here.

server.registerTool(
  "list_offers",
  {
    title: "List coupon offers",
    description:
      "The account's coupon offers: each gives every campaign recipient their own code. Shows, per offer, how many codes were given out, used, and are left (null left means Quolle makes codes as needed)." +
      FULL_ACCESS,
    inputSchema: { includeArchived: z.boolean().optional().describe("Include withdrawn offers.") },
    annotations: READ,
  },
  async ({ includeArchived }) => result(await api("GET", `/v1/offers${qs({ includeArchived: includeArchived || undefined })}`)),
);

server.registerTool(
  "get_offer",
  {
    title: "Get an offer and its codes",
    description:
      "One coupon offer with its counts, and optionally a page of its codes: who each was given to, in which campaign, and whether and on which order it was used." +
      FULL_ACCESS,
    inputSchema: {
      id: z.string().describe("The offer's id (see list_offers)."),
      codes: z.enum(["all", "available", "assigned", "redeemed"]).optional().describe("Also list its codes with this status."),
      limit: z.number().int().min(1).max(200).optional().describe("Codes per page. Default 50."),
      after: z.string().optional().describe("The last code id you have, for the next page."),
    },
    annotations: READ,
  },
  async ({ id, codes, limit, after }) => {
    const offer = await api("GET", `/v1/offers/${enc(id)}`);
    if (!offer.ok || !codes) return result(offer);
    const page = await api("GET", `/v1/offers/${enc(id)}/codes${qs({ status: codes, limit, after })}`);
    if (!page.ok) return result(page);
    return result({ ok: true, status: 200, data: { ...offer.data, codes: page.data } });
  },
);

server.registerTool(
  "check_offer_code",
  {
    title: "Check a coupon code",
    description:
      "Whether a coupon code can be used, and if not why (redeemed, expired, archived), which offer it's from, who it was given to and in which campaign. Checking doesn't spend it." +
      FULL_ACCESS,
    inputSchema: { code: z.string().describe("The code, e.g. XMAS-7KQ2MP4D. Case doesn't matter.") },
    annotations: READ,
  },
  async ({ code }) => result(await api("GET", `/v1/offers/codes/${enc(code.trim())}`)),
);

server.registerTool(
  "create_offer",
  {
    title: "Create a coupon offer",
    description:
      "Create a coupon offer. kind \"generated\": Quolle makes a unique code per recipient (prefix \"XMAS\" gives XMAS-7KQ2MP4D). kind \"uploaded\": the business's own codes, one per recipient — pass them in codes or add them with upload_offer_codes. Creating sends nothing; attach it to a campaign draft with save_campaign_draft's offerId." +
      OFFER_TAGS +
      FULL_ACCESS,
    inputSchema: {
      name: z.string().max(80).describe('Internal name, e.g. "Christmas gift".'),
      kind: z.enum(["generated", "uploaded"]),
      description: z.string().max(200).optional().describe('What the code gets them, shown in the email: "15% off your next order".'),
      prefix: z.string().max(12).optional().describe("Generated codes only: letters and digits put in front of each code."),
      expiresAt: z.string().optional().describe("ISO 8601: after this the codes stop working."),
      codes: z.array(z.string()).max(10_000).optional().describe("Uploaded offers: the codes, up to 10,000."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (params) => result(await api("POST", "/v1/offers", params)),
);

server.registerTool(
  "upload_offer_codes",
  {
    title: "Add codes to an offer",
    description:
      "Add the business's own codes to an uploaded offer, up to 10,000 per call. Codes already in the account are skipped and reported as duplicates; unusable ones (not 3–64 letters, digits, - or _) are listed as invalid." +
      FULL_ACCESS,
    inputSchema: {
      id: z.string().describe("The offer's id (see list_offers)."),
      codes: z.array(z.string()).min(1).max(10_000),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, codes }) => result(await api("POST", `/v1/offers/${enc(id)}/codes`, { codes })),
);

server.registerTool(
  "list_purchases",
  {
    title: "List purchases",
    description:
      "Orders the business has recorded, newest first: amount, buyer, the coupon code used, and the campaign credited — by its code, or as the last campaign the buyer clicked in the 7 days before buying. For what a whole campaign earned, get_campaign's revenue is quicker." +
      FULL_ACCESS,
    inputSchema: {
      campaignId: z.string().optional().describe("Only orders credited to this campaign."),
      email: z.string().optional().describe("Only this buyer's orders."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 50."),
      after: z.string().optional().describe("The last purchase id you have, for the next page (when has_more is true)."),
    },
    annotations: READ,
  },
  async (q) => result(await api("GET", `/v1/purchases${qs(q)}`)),
);

server.registerTool(
  "get_purchase",
  {
    title: "Get a purchase",
    description: "One recorded order, by the business's order id: amount, buyer, code, the campaign credited and why, and whether it was refunded." + FULL_ACCESS,
    inputSchema: { orderId: z.string().describe("The business's own order number.") },
    annotations: READ,
  },
  async ({ orderId }) => result(await api("GET", `/v1/purchases/${enc(orderId)}`)),
);

server.registerTool(
  "report_purchase",
  {
    title: "Record a purchase",
    description:
      "Record a paid order so the campaign that brought the buyer is credited: the one whose coupon code was used, else the last campaign they clicked in the 7 days before. Safe to retry: the same orderId is recorded once (duplicate: true). A Quolle offer code passed as code is marked used. Works with a sending-only key too.",
    inputSchema: {
      orderId: z.string().describe("The business's own order number."),
      amount: z.number().nonnegative().describe("Total paid, in major units: 15000.5 is ₦15,000.50."),
      currency: z.string().length(3).optional().describe("Three letters. Default NGN."),
      email: z.string().optional().describe("The buyer's address. Or give contactId."),
      contactId: z.string().optional(),
      code: z.string().optional().describe("The coupon code used, if any."),
      occurredAt: z.string().optional().describe("ISO 8601: when it was paid. Default now; not in the future."),
      metadata: z.record(z.string(), z.unknown()).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (params) => result(await api("POST", "/v1/purchases", params)),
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
