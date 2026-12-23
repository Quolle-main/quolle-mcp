# Quolle MCP Server

Let AI agents — Claude Desktop, Cursor, and any [Model Context Protocol](https://modelcontextprotocol.io) client — send transactional email through [Quolle](https://quolle.com), and look up your contacts, campaigns, automations and templates.

The agent can do things like *"email the new signup their verification code"*, *"how did Tuesday's newsletter do?"*, *"which automations have failing runs?"* or *"draft a welcome template and show me"*, using your Quolle account.

## Tools

| Tool | What it does |
|---|---|
| `send_email` | Send one email (OTP, receipt, notification). Supports HTML or templates, scheduling, and idempotency. |
| `send_batch` | Send up to 100 emails in one all-or-nothing request. |
| `get_email` | Check an email's delivery status and open/click counts by ID. |
| `list_emails` | List recent sends, filtered by status or recipient. |
| `cancel_email` | Cancel a scheduled email before it sends. |
| `list_domains` | List your sending domains + verification status (to find a valid `from`). |
| `list_contact_lists` | Contact lists, with contact counts and double opt-in. |
| `list_contacts` | A page of a list's contacts. |
| `add_contact` | Add one person to a list (double opt-in applies). |
| `list_segments`, `list_topics` | Saved audiences, and the topics people can opt out of. |
| `list_campaigns`, `get_campaign`, `get_campaign_links` | Campaigns and their results: delivered, opened, clicked, bounced, who wasn't mailed and why, what people clicked, and why a campaign is held. |
| `check_campaign` | Check a draft campaign without sending: how many it would reach, and any problems to fix. |
| `list_automations`, `get_automation`, `list_automation_runs` | Automations, results per step, and who is where (and any errors). |
| `list_templates`, `get_template`, `save_template` | Read templates, and create or update one (as a draft if you like). |
| `list_suppressions`, `suppress_address` | Check why an address isn't being mailed, or stop mailing one. |

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`), so clients can auto-approve the read-only ones and ask before a send or cancel.

**No bulk sending.** An agent can't send marketing mail, launch a campaign, import a list or turn an automation on: those reach many people at once, so they stay in the dashboard or the [CLI](https://github.com/Quolle-main/quolle-cli), where a person sees the audience and confirms. Nor can it delete anything. It can read all of it, add one contact, suppress an address, and write templates.

**Use a sending-only key if the agent only sends** (Dashboard → API Keys → scope "Sending"). It can send, look up and cancel emails. Every other tool needs a full-access key; a sending-only key gets `restricted_api_key` from them. You can also restrict a key to specific sending domains.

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
