# Standing approvals and automation

## Deploy

1. Back up the database using the existing deployment procedure. Install dependencies, build, and run `npm run migrate` (or `npm run migrate:prod` against the built release). Migration 4 adds the automation schema. Migration 5 records provider arrival times for incoming monitoring. These migrations add no approvals and change no existing mailbox permission or individual draft approval.
2. Start the web service and the existing worker against the same database and `CREDENTIAL_KEY`. Use `npm run worker:prod` under the service manager. The `npm run worker:once` cron path also works. Each iteration claims at most one ready automation job. A long cron interval increases dispatch and retry latency.
3. Set `AUTOMATION_BOOKING_INTEGRATIONS` on **both** services when using the signed booking webhook. The default is an empty object. Keep `AUTOMATION_ASSISTANT_SEND_ENABLED` unset or false for the initial live pilot. After the pilot, the deployment operator can enable fixed-template OAuth send, reply and forward with `true` on both services. Each action still needs an owner grant and any host confirmation. Demo deliveries are simulated.
4. In **Automation & Permissions**, confirm the worker's last-seen value and check the mailbox's last and next poll. The worker uses the existing mailbox interval, mailbox leases, timeouts and polling backoff. If an approver loses ownership or an OAuth client loses mailbox access or its access token, queued actions stop qualifying.

No new process or credentials are required for automated Trash. The signed webhook requires a separate random 32-byte HMAC key per trusted integration.

## Owner workflow

Select the mailbox in **Automation & Permissions**. Use a template to create a proposal, or review an existing proposal submitted through MCP. The editor exposes the full scope as JSON. Review the template, recipient policy, trigger, limits and dates before activating the displayed version. Use **Find OAuth connection IDs** for the current OAuth client and user IDs. Roles and mailbox access are still checked separately.

Every edit makes a new pending version and removes the superseded version from use. Duplication saves a new pending rule. The owner can view historical versions, pause or resume a rule or mailbox, pause workspace automation, pause sending and Trash separately, or type `REVOKE ALL` to revoke approvals across the workspace. An action already entering provider dispatch may finish. Explicit owner restores can still be requested after pausing or revoking automation.

Limits are rolling hour, day and week windows. Use `startsAt` and `expiresAt` as timezone-qualified ISO timestamps. `utcHours` uses integer UTC hours and an exclusive end. For example, `{"start":22,"end":4}` crosses midnight. Reporting and CSV export support mailbox, period, action, rule and status. The list shows up to 200 rows and CSV exports up to 10,000 for the selected interval. Narrow the interval for larger exports.

## Standing read, monitoring and draft grants

In **Automation & Permissions**, select the mailbox and choose **Read messages**, **Monitor incoming mail**, or **Create unsent drafts**. Set the OAuth client and user IDs, review the limits and optional schedule, then approve that rule version. Each capability needs its own approval in each mailbox.

- **Read messages** allows one cached message by ID from explicitly listed folders, optionally limited to specified sender addresses. Provider Trash is excluded. Reading preserves the message's unread status.
- **Monitor incoming mail** uses the regular sync schedule for the selected mailbox. With `ongoing: true`, the background worker records newly arrived messages in approved folders after each successful sync, even when the assistant is offline. It uses the IMAP server arrival time and starts at approval or the later scheduled start. An optional `alertRuleIds` list further restricts matches. The MCP tool returns up to 100 incoming matches, scoped existing alerts, and sync status, without message bodies. Mailbox polling must be enabled. To extend a previously approved alert-view rule, edit it to set `ongoing: true` and approve the new version.
- **Create unsent drafts** uses the approved subject, body and exact recipient list. Repeating the same idempotency key returns the original draft reference. Approval to create the draft leaves it in **Needs review** and creates no outbox item.

Completed uses and incoming matches appear in activity. Incoming matches and assistant requests have separate counters with the same configured rolling limits. When capacity becomes available, the worker can catch up from mail still retained in the approved scope. The worker rechecks the current grant, mailbox and workspace pauses, mailbox access, and the assigned OAuth connection. Monitoring requires migration 5 and a running worker. Neither live pilot needs to be activated.

## Puzzle Path pilot

1. In the owner dashboard, select the intended `bookings@puzzlepath.com.au` mailbox and create an inactive **Booking pilot template** proposal. Review and personalise the exact acknowledgement. Select only the necessary variables. The integration, mailbox and rule ID in server configuration must match the proposal.
2. Have the booking system or an authorised adapter verify the authoritative booking, confirm its customer address and eligible status, and atomically reserve acknowledgement ownership for Click before sending a confirmed event. The adapter must suppress any equivalent Puzzle Path or Rezdy acknowledgement. Make the reservation and webhook delivery recoverable together, such as with a transactional outbox in the adapter. Establish a persistent stable booking ID that is identical for duplicate events across systems.
3. Configure the web and worker environments. Example shape with placeholders:

   ```json
   {
     "puzzle-path": {
       "workspaceId": "WORKSPACE_ID",
       "mailboxId": "MAILBOX_ID",
       "ruleId": "INACTIVE_RULE_ID",
       "secret": "64 lowercase hexadecimal characters"
     }
   }
   ```

4. Verify the adapter and the absence of duplicate outbound notices in a designated test mailbox. Only then approve the pilot rule in the dashboard with the final copy. If the adapter cannot verify bookings, coordinate competing acknowledgements or propagate cancellations and refunds, leave the live rule inactive.

### Signed webhook contract

Send the event as raw UTF-8 JSON to `POST /webhooks/automation/booking/{integration}` over HTTPS. Set `Content-Type: application/json`, `X-Booking-Timestamp` to Unix seconds, and `X-Booking-Signature` to lowercase hex HMAC-SHA-256 over the byte sequence `timestamp + "." + integration + "." + raw_request_body`. Decode the configured hex secret into key bytes. The request timestamp must be within five minutes. Retry with a fresh signature and the same booking ID and payload. The endpoint accepts at most 32 KB.

```json
{
  "bookingId": "booking-123",
  "status": "confirmed",
  "acknowledgement": "reserved_for_click",
  "customerEmail": "customer@example.invalid",
  "values": {
    "customer_first_name": "Jamie",
    "booking_reference": "QLD-123",
    "quest_name": "River Quest"
  }
}
```

The supported fields are `customer_first_name`, `booking_reference`, `quest_name`, `booking_date` (YYYY-MM-DD), `participants` (a positive integer as a string), `access_link` (approved HTTPS origin), `business_name`, and `support_email`. Map fields from the verified booking record. Subjects are single-line, and templates produce plain-text messages. The booking's verified address is the only envelope recipient.

For cancellation or refund, send `{"bookingId":"booking-123","status":"cancelled"}` or the same envelope with `"refunded"`. The decision is terminal for that ID. A confirmed event received later cannot revive it. A late event cannot recall a message already being submitted. The adapter must order or forward changes promptly. Click authenticates the adapter's claims and has no live Puzzle Path or Rezdy verification API in this release.

A `202` response can represent queued, duplicate, cancelled or previously terminal work. Record the execution ID and inspect activity for the eventual result. A `409` response indicates an unmet rule or a conflicting idempotent request. An ordinary email, reported booking claim, or OAuth call cannot authenticate a booking event.

## Test-mailbox Trash pilot

1. Choose a designated test mailbox. The application creates no mailbox or Trash rule automatically. Use **Trash pilot template** and configure the exact newsletter sender, exact List-ID without brackets, subject text or prefix, minimum age, read status, allowed folders and per-run limit. Add sender or subject exclusions as needed.
2. Select **Preview Trash matches**. Inspect the sender, subject, received date, folder and reason, or open **Inspect message**. The preview counts cached matches and presents up to the rule's per-run limit. It leaves provider messages untouched. Preview the new version after each edit and approve it explicitly.
3. Start with selected preview matches. Alternatively choose `onPoll: true` before approval to schedule a batch after successful background sync. A manually queued rule can optionally bind both OAuth IDs for MCP execution. For that connector to restore results, set `allowRestore: true` in the reviewed scope.
4. Refresh activity after the worker runs. Select retained **moved to Trash** entries and choose **Restore selected messages** for an individual or batch recovery. Provider replies must supply the destination UID and UIDVALIDITY for in-app restoration. Without that mapping, restore through provider webmail. The provider may purge Trash independently.

The worker requires a uniquely identified selectable Trash folder, native IMAP MOVE, the original folder's UIDVALIDITY and matching message UID. It rechecks live flags and provider receipt age before moving. Subject, sender, List-ID and stored plaintext must match. Messages with attachments, important/protected flags, unsuitable folders, protected-category indicators or unavailable plaintext are excluded. The filter uses conservative text patterns and can miss a protected category, especially in another language. Preview using the designated test mailbox before permitting polling. A move is never retried after dispatch becomes uncertain. There is no permanent delete.

## Policy and recovery

- The MCP OAuth identity is the registered client ID plus connected user ID. An assistant can save a pending proposal. Approval, scope changes, resume and revoke are owner operations through the authenticated, CSRF-protected dashboard. Pause-only connector calls require the owner role.
- The database serialises rule changes and queue admission by workspace. Before external I/O the worker rechecks the active version, controls, owner and caller authority, mailbox lease where applicable, and limits. Jobs pin encrypted message payloads and erase them when terminal. The activity record retains IDs, result codes, policy reasons and attempt counts. Use the existing workspace audit for proposal changes and rejected requests with no valid grant.
- SMTP job IDs derive stable Message-IDs. Worker retries use backoff for known pre-submission failures and explicit temporary SMTP rejections. A connection loss after a possible submission or a stale running job goes to **delivery uncertain**. Use provider logs or Sent to reconcile. A crash around a native MOVE goes to **move uncertain**. Use provider webmail to confirm its current folder. The worker never retries an ambiguous external outcome.
- New-template sends accept the stored wording and listed recipient only. Replies and forwards are limited to an exact owner-reviewed, unchanged source and recipient. A reply uses the stored message's ID for threading and consumes one slot for the conversation. A forward uses the stored plaintext. Loop guards exclude recognised automated, bounce, mailing-list and own-mail triggers. CC, BCC, arbitrary content, attachments, automated AI-generated wording, broad content classification and unrestricted source-based reply rules are outside this release. Use the existing manual draft flow for sensitive or uncertain correspondence.
- OAuth dispatch revalidates the access token that queued it. If it expires or the connection is revoked before dispatch, the job is blocked. A request blocked before admission does not reserve its natural idempotency key. A job blocked after admission retains that key for reconciliation. An owner can handle such a booking manually after confirming it was never sent. Do not replay an uncertain action under a new key.
- Existing mailbox tools still use existing mailbox access and polling controls. Standing read, monitor and draft tools also require the corresponding owner-approved grant. The fixed-template pilots do not enable Mode C.

## Verification and next work

Synthetic tests cover owner approval, cross-tenant isolation, OAuth proposals and annotations, cancellation, SMTP retries and ambiguity, duplicate and concurrent workers, revocations and pauses, reply loop suppression, Trash preview and restoration, and missing provider MOVE. Existing manual send tests still apply. MySQL scenarios require a disposable local server via `MYSQL_TEST_URL`. Validate with the target production database and a designated test provider before enabling either pilot.

The next phase is a verified Puzzle Path/Rezdy adapter with reservations, reconciliation and test events, followed by provider acceptance tests and connector review. Evaluate per-capability access controls and AI-generated response policy independently after the pilots.

## Changed files

- Schema and backend: `server/schema.ts`, `server/automation-schema.ts`, `server/automation.ts`, `server/automation-http.ts`, `server/automation-integrations.ts`, `server/automation-trash.ts`, `server/app.ts`, `server/providers.ts`, `server/worker.ts`, `server/mcp.ts`.
- Dashboard: `web/automation.tsx`, `web/main.tsx`, `web/style.css`.
- Tests: `tests/automation.test.ts`.
- Documentation and deployment defaults: `.env.example`, `README.md`, `docs/CHATGPT.md`, `docs/AUTOMATION.md`.

### Approve one exact message for Trash

Use **Approve one message for Trash** in Automation & Permissions, or have Dot propose a Trash scope with `targetMessageId`, `clientId` and `userId` using `propose_automation_rule`. Dot can obtain the exact message ID through search or listing and its own connection identity from `list_mailbox_permissions`. Use the same mailbox selected in the proposal.

The workspace owner previews the one message and approves that version in the dashboard. Dot then calls `execute_approved_trash_rule` with that rule ID and the single approved message ID. A changed identity, mismatched connector, or another message ID cannot use the grant. This path supports individually reviewed bounces, messages with attachments, and other messages excluded by bulk criteria. It moves the message to provider Trash, uses native IMAP MOVE, and cannot run on a schedule. Existing bulk filters and provider restoration limits apply to the bulk workflow.
