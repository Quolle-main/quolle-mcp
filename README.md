# Quolle MCP Server

Let AI agents — Claude Desktop, Cursor, and any [Model Context Protocol](https://modelcontextprotocol.io) client — send transactional email through [Quolle](https://quolle.com), and look up your contacts, campaigns, automations and templates.

The agent can do things like *"email the new signup their verification code"*, *"how did Tuesday's newsletter do?"*, *"which automations have failing runs?"* or *"draft a welcome template and show me"*, using your Quolle account.

## Tools

| Tool | What it does |
|---|---|
| `send_email` | Send one email (OTP, receipt, notification). Supports HTML or templates, cc/bcc, several reply-to addresses, your own headers, a topic, scheduling, and idempotency. |
| `send_batch` | Send up to 100 emails in one all-or-nothing request. |
| `get_email` | Check an email's delivery status and open/click counts by ID. |
| `list_emails` | List recent sends, filtered by status or recipient. |
| `cancel_email` | Cancel a scheduled email before it sends. |
| `reschedule_email` | Move a scheduled email to another time. |
| `get_email_attachments` | What an email carried: file names, types and sizes. |
| `share_email` | A view-only link to an email as sent, for someone without account access (expires; 1–168 hours). |
| `list_domains` | List your sending domains + verification status (to find a valid `from`). |
| `check_domain_dns` | Look up a domain's DNS records now: which are ok, missing or wrong, and the value found. |
| `list_contact_lists` | Contact lists, with contact counts and double opt-in. |
| `list_contacts` | A page of a list's contacts. |
| `find_contacts`, `get_contact` | Contacts across the account, and one contact by id or email: its lists, fields and topic opt-outs. |
| `add_contact` | Add one person to a list, to several, or to the account (double opt-in applies). |
| `update_contact`, `add_contact_to_list` | Change one contact (merge its fields, unsubscribe it), or put it on another list. |
| `get_contact_segments`, `list_contact_fields`, `list_contact_imports` | Which segments a contact matches, the typed contact fields, and past CSV imports. |
| `list_segments`, `list_topics` | Saved audiences, and the topics people can opt out of. |
| `list_campaigns`, `get_campaign`, `get_campaign_links` | Campaigns and their results: delivered, opened, clicked, bounced, who wasn't mailed and why, what people clicked, and why a campaign is held. |
| `check_campaign` | Check a draft campaign without sending: how many it would reach, and any problems to fix. |
| `save_campaign_draft`, `duplicate_campaign` | Write or change a campaign draft (with a coupon offer if you like), or copy any campaign into a new one. A person sends it. |
| `list_offers`, `get_offer`, `check_offer_code` | Coupon offers with how many codes were given, used and left; an offer's codes and who got them; whether a code can be used. |
| `create_offer`, `upload_offer_codes` | Create an offer (Quolle makes a code per recipient, or uses your own), and add your own codes to one. |
| `list_purchases`, `get_purchase`, `report_purchase` | Orders and the campaign each is credited to; record an order (safe to retry, works with a sending-only key). `get_campaign` shows what a campaign earned. |
| `list_automations`, `get_automation`, `list_automation_runs` | Automations, results per step, and who is where (and any errors). |
| `list_templates`, `get_template`, `save_template` | Read templates, and create or update one (as a draft if you like). |
| `duplicate_template`, `publish_template` | Copy a template as a draft to change safely, and publish a draft so it can be sent. |
| `list_suppressions`, `suppress_address` | Check why an address isn't being mailed, or stop mailing one. |
| `list_request_logs` | Requests made with your API keys in the last 30 days, with the error code and message for each failure. |

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`), so clients can auto-approve the read-only ones and ask before a send or cancel.

**No bulk sending.** An agent can't send marketing mail, launch a campaign or send a draft, import a list or turn an automation on: those reach many people at once, so they stay in the dashboard or the [CLI](https://github.com/Quolle-main/quolle-cli), where a person sees the audience and confirms. Nor can it delete anything, take a contact off a list, or opt anyone back in. Nor can it spend a coupon code, refund an order or withdraw an offer, which change what customers can do at a checkout. It can read all of it, change one contact at a time, suppress an address, write templates, campaign drafts and offers, record an order, and move or share one email.

**Use a sending-only key if the agent only sends** (Dashboard → API Keys → scope "Sending"). It can send, look up and cancel emails, and record orders with `report_purchase`. Every other tool needs a full-access key; a sending-only key gets `restricted_api_key` from them. You can also restrict a key to specific sending domains.

**Errors keep the API's `code`** (for example `domain_not_verified`, `rate_limit_exceeded`), so the agent can tell "fix the request" from "wait and retry". Rate-limited calls are retried automatically.

## Install

Once published, no install step is needed; point your client at `npx -y @quolle/mcp` (below). To run from source instead:

```bash
npm install
npm run build
# then use "command": "node", "args": ["/absolute/path/to/quolle-mcp/dist/index.js"]
```

## Configure your MCP client

You need a Quolle API key (starts with `qle_`) from your [dashboard](https://app.quolle.com) → API Keys.

### Claude Desktop

Add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "quolle": {
      "command": "npx",
      "args": ["-y", "@quolle/mcp"],
      "env": {
        "QUOLLE_API_KEY": "qle_your_sending_key"
      }
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` in your project (or global settings):

```json
{
  "mcpServers": {
    "quolle": {
      "command": "npx",
      "args": ["-y", "@quolle/mcp"],
      "env": { "QUOLLE_API_KEY": "qle_your_sending_key" }
    }
  }
}
```

Once published to npm, you can skip the local build and use `npx`:

```json
{
  "mcpServers": {
    "quolle": {
      "command": "npx",
      "args": ["-y", "@quolle/mcp"],
      "env": { "QUOLLE_API_KEY": "qle_your_api_key" }
    }
  }
}
```

## Try it

After restarting your MCP client, ask the agent:

> "Using Quolle, send a test email from hello@mail.mydomain.com to me@example.com with the subject 'Hello from my agent' and a short HTML body."

The agent calls `send_email` (and, with a full-access key, may first call `list_domains` to confirm a verified sender).

## Environment

- `QUOLLE_API_KEY` — **required.** Your Quolle API key.
- `QUOLLE_BASE_URL` — optional, defaults to `https://api.quolle.com`.

## Safety

Sends go through your real Quolle account and count against your quota. To test agent flows without touching your reputation, point the agent at Quolle's reserved test addresses: `delivered@test.quolle.com`, `bounced@test.quolle.com`, `complained@test.quolle.com`.

## License

MIT
