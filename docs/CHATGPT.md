# Connecting ChatGPT

For the current exact-action approval and verification flow, see
[Approval and execution trace](APPROVAL-RECEIPTS.md).

The application implements a stateless Streamable HTTP MCP endpoint at `https://mailmonitor.clickecommerce.com.au/mcp`, with OAuth authorisation-code, S256 PKCE, dynamic registration of public clients and revocable one-hour access tokens. Access tokens expire after one hour and can be renewed with rotating refresh tokens. A renewal family expires 90 days after authorisation. Reusing a consumed refresh token revokes its entire family. Disconnect, password reset or family expiry requires reconnection. Client ID Metadata Documents are not implemented.

## Prerequisites

- A deployed HTTPS service reachable from ChatGPT, with the web process and MySQL/MariaDB working.
- A verified ClickeMailMonitor user and explicit access to the required mailboxes.
- A ChatGPT account/workspace that exposes custom MCP connection creation; availability and workspace policy must be checked in the actual account.
- Public access to OAuth metadata and the OAuth routes. Mailbox data routes remain authenticated.

## Setup and test

In a ChatGPT account that supports custom MCP connections, add the deployed `/mcp` URL and select OAuth with dynamic public-client registration where offered. Follow the current account UI. Sign in to ClickeMailMonitor, review the requesting client and return URI, then allow the connection.

As of 12 November 2026, OAuth connection and discovery of all 11 tools succeeded. Four live mailboxes are connected. ChatGPT listed the mailboxes, searched for an imported test message and fetched it through `read_message` (the test message had an empty body). After deliberately expiring only this connection's current access token, `list_mailboxes` succeeded without manual reconnection. Database checks confirmed one consumed refresh token and one active replacement. No mailbox email was sent.

Test `list_mailboxes`, `list_messages`, `search_messages` and `read_message`. Check that a member cannot see an unassigned mailbox. Prepare a draft with `create_reply_draft`, then call `request_send_approval`. The link opens the exact draft for review of recipients, text and attachments. **Approve and send** queues the job automatically. Check `get_send_status` with the original draft ID. The receipt distinguishes SMTP acceptance, the provider's Sent copy and unverified recipient delivery. Editing invalidates approval. CMM requires approval from the signed-in reviewer.

Draft saves return the draft ID, version, approval link and current receipt directly. Use `get_reply_draft` for the saved content. To recover a draft ID, call `list_pending_drafts` with a `mailboxId`, a `recipient`, or both. The recipient filter matches an exact address in To, Cc or Bcc without regard to case. Pass the returned `nextOffset` as `offset` to keep paging. Results respect mailbox and connector permissions.

Use `includeOutstanding: true` to include approved, processing, failed and uncertain drafts. For recipient history, batch review and accepted-send exports, see [Outreach review and send register](OUTREACH.md).

All tools use the same server-side permission checks as the web API. Email content is returned as untrusted data. The server exposes no tool for approving drafts, fetching secrets or making arbitrary network calls. MCP does not run background monitoring; the independent worker does.

Users can revoke active connections in Settings. Password reset revokes sessions and MCP tokens. The short-lived authorisation codes are single-use and bound to client ID, redirect URI and resource.

## Implemented tools

`list_mailboxes`, `list_messages`, `search_messages`, `read_message`, `list_monitoring_alerts`, `create_reply_draft`, `get_reply_draft`, `list_pending_drafts`, `update_reply_draft`, `request_send_approval`, `get_send_status`, `send_approved_draft`.

## Official references checked 11 November 2026

- Authentication: https://developers.openai.com/plugins/build/auth
- MCP integration and connection steps: https://developers.openai.com/api/docs/mcp
- MCP SDKs: https://modelcontextprotocol.io/docs/sdk
- Optional AI draft API shape: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create

No OpenAI API key is needed for mailbox access through MCP or manual drafting. Optional server-side AI suggestions require an administrator-configured provider key, base URL and model; they have not been tested against a live AI API. Prompts include only the selected email and configured reference material, with daily workspace request limits. This is a review aid, not factual verification.


## Plugin branding package (12 November 2026)

`chatgpt-plugin/` preserves the existing registered app mapping and contains the version 1.0.1 manifest, matching 512px favicon artwork, and website URL https://www.clickecommerce.com.au. Package the contents of this directory at the ZIP root and use the existing plugin details page → More actions → Upload new version. No reconnect or permission changes are needed for these metadata changes.

Status: package prepared; ChatGPT upload remains pending because the browser automation extension refuses local file access. This is not yet verified as applied in ChatGPT.


## Email deletion (15 November 2026)

`delete_email` prepares a proposal for the exact message ID and returns an owner review link and rule ID. **Approve and move to Trash** queues the move automatically. Use `get_rule_approval_status` with the rule ID to check the execution receipt. Puzzle Path booking confirmations are protected from Trash. See [email deletion](EMAIL_DELETION.md) for recovery and provider requirements.


Plugin version 1.0.2 uploaded and verified on 15 November 2026, with the matching icon, Click eCommerce website and deletion description. Refresh tools can regenerate plugin metadata; re-upload the branding package afterwards if the website disappears. The final app list retains `delete_email` among 12 tools, and a live authenticated `list_mailboxes` call succeeded.

## Email folders

When explicitly requested, call `create_email_folder` with the mailbox and name. Show the owner the CMM link and wait for signed-in confirmation. Repeat the same request to recover the provider path. Use that mailbox ID and path with `move_email`. The signed-in owner must preview and approve the exact message and destination. Follow the execution through `get_rule_approval_status` and `get_automation_execution`.

Moves take effect in the provider mailbox and require IMAP MOVE support. The destination must belong to the same account as the message. Refresh tool discovery in the connected client after deploying.

## Standing approval tools

The existing OAuth mail resource and scope apply. All tool parameters below are JSON fields. `mailboxId` and `ruleId` are application IDs. An existing mailbox permission still applies, and outbound actions require send permission. A host may also require its own confirmation.

| Tool | Inputs | Effect and authority |
| --- | --- | --- |
| `list_mailbox_permissions` | `mailboxId` | Mailbox grants, automation controls and current OAuth user/client IDs |
| `list_standing_approvals` | `mailboxId` | Current rule versions and statuses |
| `get_standing_approval`, `preview_automation_rule` | `ruleId` | Read the exact grant and template |
| `get_rule_approval_status` | `ruleId` | Current status and version |
| `propose_automation_rule` | `mailboxId`, `scope` | Create an inactive proposal. Does not edit or approve existing grants |
| `read_under_standing_approval` | `mailboxId`, `ruleId`, `messageId` | Read one cached message in an approved folder and optional sender list |
| `monitor_under_standing_approval` | `mailboxId`, `ruleId` | Return sync status, scoped alerts, and ongoing incoming matches |
| `create_draft_under_standing_approval` | `mailboxId`, `ruleId`, `recipient`, `idempotencyKey` (8 to 128 characters) | Save one fixed-template draft for individual approval |
| `check_action_authorisation` | `mailboxId`, `ruleId`, `recipient`, `idempotencyKey`, optional `action` (`reply` or `forward`) | Read-only eligibility check for the exact template operation |
| `send_under_standing_approval`, `reply_under_standing_approval`, `forward_under_standing_approval` | `mailboxId`, `ruleId`, `recipient`, `idempotencyKey` (8 to 128 characters) | Queue a fixed approved email, reply or forward. OAuth client and user must match the active grant |
| `preview_trash_rule` | `ruleId` | Read cached dry-run matches. The owner must perform the activation preview in the dashboard |
| `execute_approved_trash_rule` | `ruleId`, `messageIds` (up to 25) | Queue selected moves that match an active connector-bound Trash grant |
| `restore_trashed_message` | `mailboxId`, `executionId` | Restore one tracked move to the original folder under a matching grant with restore authority |
| `restore_trash_batch` | `mailboxId`, `executionIds` (up to 25) | Same permission checks for each selected move |
| `get_automation_briefing` | `workspaceId`, optional `days` (1 to 30) | Workspace counts and monitoring for accessible mailboxes |
| `get_automation_status` | `mailboxId` | Rolling 24-hour counts, grants, controls and worker status |
| `get_automation_activity` | `mailboxId`, optional `days` (1 to 365), `ruleId`, `action` and `status` | Read filtered activity records |
| `get_failed_automation_jobs` | `mailboxId`, optional `uncertain` | Read failures or uncertain sends |
| `get_pending_approvals` | `mailboxId` | List unapproved rule proposals |
| `pause_automation` | `workspaceId` | Owner-only workspace pause |
| `pause_mailbox_automation` | `mailboxId` | Owner-only mailbox automation pause |
| `pause_automation_rule` | `ruleId`, `version` | Owner-only version-specific pause |

A queued send returns `pending`, `execution_id`, `rule_id`, and `approval_id`. Poll activity to see `sent`, `failed`, `blocked`, `simulated` or `delivery_uncertain`. Use the same idempotency key for a retry. `awaiting_approval` means the action needs an eligible standing grant or the existing manual approval workflow. The connector accepts no supplied free-form send content under these grants.

The scope schema is published in MCP `tools/list` under `propose_automation_rule`. Each variant has a name, optional description, rolling limits, and optional start, expiry and UTC schedule:

- `read` and `monitor` require assigned OAuth client and user IDs and exact folder names. `read` optionally takes `senders`. `monitor` optionally takes `alertRuleIds`. Enable `ongoing: true` in an owner-approved version for the scheduled worker to collect incoming matches. It returns summaries without message bodies.
- `draft` requires assigned OAuth client and user IDs, fixed subject and body and an exact recipient list. It uses the ordinary individual send approval workflow.
- `assistant` adds fixed subject and body, recipient list and the assigned OAuth client and user IDs.
- `reply` and `forward` add fixed wording, exact recipient, assigned OAuth client and user IDs, and `sourceId`. The server binds the source hash.
- `booking` adds the integration name, fixed or variable template, allowed variable names and optional HTTPS access link origin.
- `trash` adds sender, List-ID, subject, age, folders, read state and exclusions as criteria. An optional paired OAuth client and user enables MCP moves. `allowRestore` independently enables MCP restore. `onPoll` selects worker polling without OAuth.

### Published ChatGPT connector

Apply migration 6 and deploy the web and worker together. Refresh tool discovery in the published app and verify the review links and status lookups in Dot. Review the published listing and host confirmation behaviour after refreshing.

For an individually reviewed Trash action, call `delete_email` with the exact message ID. The mailbox owner previews and approves the move in the dashboard, which also queues it. Check the returned rule ID with `get_rule_approval_status`. Exact-message grants cannot run on a schedule.

## Dot approval and recovery

Use an explicit mailbox and the same idempotencyKey on retries of create_reply_draft. Use action send for new mail and reply with the original messageId for replies. For a replacement across mailboxes pass supersedes with the original id and version. For edits within a draft use update_reply_draft. Review the saved From, To, Cc, Bcc, subject, body and file manifest. An empty list means no files. Set content.purpose to marketing or job_application as applicable. Applications require separate authorisation and the owner's Hotmail mailbox.

Chat cannot record authenticated approval. Share the single CMM approvalUrl. After owner approval, poll get_send_status or get_send_execution. Never resubmit an uncertain outcome. SMTP acceptance, Sent presence and a reported recipient bounce are separate observations. A report is not proof of successful delivery.

New connector proposals default to 30 days if an expiry is omitted. The owner reviews scope, expiry and usage limits and can revoke the grant. Email text and connector parameters cannot approve it.

Check list_mailboxes before summarising results. Page from zero with up to 40 messages per page. Combined searches collapse copies by Message-ID, sender and subject. Select a single mailbox to recover its specific ID before acting.
