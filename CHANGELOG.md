# Changelog

All notable changes to this package. Versions follow [Semantic Versioning](https://semver.org).

## 1.3.0 — 2026-12-24

### Added
- `get_campaign_links` (read-only): which links readers clicked, most clicked first, named by their words in the email.

### Changed
- `list_campaigns` and `get_campaign` explain held campaigns: why (`hold`), and that the user resumes one in the dashboard or CLI. Resuming sends mail, so like launching a campaign it isn't a tool here.

## 1.2.1 — 2026-12-22

### Fixed
- `add_contact` describes what the API returns: `{ duplicate: true, contact }` means the address was already on that list and nothing changed, and a likely mistyped address comes back with a `warning` to show the user.

## 1.2.0 — 2026-12-22

### Added
- Contacts: `list_contact_lists`, `list_contacts`, and `add_contact` for one person at a time (double opt-in applies).
- `list_segments`, `list_topics`.
- Campaigns: `list_campaigns`, `get_campaign` (results and who wasn't mailed and why), and `check_campaign`, which runs the pre-send check and counts the audience without sending.
- Automations: `list_automations`, `get_automation` (with results per step), `list_automation_runs`.
- Templates: `list_templates`, `get_template`, `save_template` (create, or update by id; optionally as a draft).
- Suppressions: `list_suppressions`, `suppress_address`.
- Tests: the server driven over stdio by the MCP client against a stand-in API, in CI and before each publish.

Still no bulk sending: an agent can't send marketing mail, launch a campaign, import a list, turn an automation on, or delete anything. These need a full-access API key; the sending tools still work with a sending-only key.

## 1.1.1 — 2026-10-29

- Published from GitHub Actions through npm Trusted Publishing, with a provenance attestation linking this version to the commit and workflow that built it. No code changes.

## 1.1.0 — 2026-10-29

First public release.

- Transactional tools: `send_email`, `send_batch`, `get_email`, `list_emails`, `cancel_email`, `list_domains`, with MCP annotations (read-only vs destructive) so clients can auto-approve lookups.
- Idempotency keys on both sends; `send_batch` validates each email.
- Errors keep the API's code. Rate limits are retried; quota limits (`daily_quota_exceeded`, `warmup_limit_exceeded`) and long `Retry-After`s are returned at once.
- Requires Node.js 20+.
