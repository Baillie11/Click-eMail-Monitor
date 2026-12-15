# Approval and execution trace

The pre-change regression used an authenticated dashboard API session, a fresh
test database, and a demo mailbox with an `example.invalid` recipient.
Posting approval returned `{"status":"Approved","version":1}` without queuing
an outbox row. The connector's `get_send_status` only queried outbox rows, so an
empty response carried no approval state. The worker polls outbox rows. SMTP
and Sent were downstream of the missing queue operation.

For connector drafts, **Approve and send** stores approval and queues the
outbox row in one transaction. Dashboard-created drafts also offer
**Approve for review only**. The connector can follow the send using the
original draft ID with `get_send_status` or the execution ID with
`get_send_execution`. Existing `get_send_status` responses remain arrays and
include the execution ID, processing timestamps and structured receipt for
existing rows. If a draft is edited before dispatch or after a definite
failure, its previous execution receipt remains available by ID.

A new connector draft stores its workspace and OAuth connection alongside the
draft. The signed-in workspace owner who created it through that connection
can approve the exact version. The worker checks the owner and connection
again at claim. Refreshing an access token preserves the connection;
disconnecting it invalidates outstanding approval. Older drafts without a
recorded connection can still be queued from the dashboard.

An isolated send starts with `state: "queued"` and an execution ID. Looking up
that same ID after the demo worker runs returns `state: "simulated"`.
The demo worker sends no mail.

The connector's `delete_email` and `move_email` tools return an inactive exact
proposal and a dashboard review link. The preview identifies the mailbox,
message ID, source and destination. **Approve and move to Trash** or
**Approve and move** records the owner decision and queues the job in the same
transaction. The per-message result supplies the execution ID. The connector
can use the original rule ID with `get_rule_approval_status` to retrieve the
execution receipt. Use the
execution view to restore a verified Trash move to its original folder.
Repeated requests for the same approved move or restore return its receipt.
Standing criteria remain a separate option.

Automation executions, including folder moves, Trash and restore, are readable by
ID through `get_automation_execution` or the authenticated dashboard API
`GET /api/automation/executions/:id`. A native UID MOVE is checked in the
destination folder using UIDVALIDITY, the mapped UID, and the original
Message-ID when available. If the destination cannot be verified, the worker
records an uncertain outcome. Demo outcomes are simulated. The inbox uses the
same preview-and-queue flow for owners. The pre-existing direct inbox Trash
endpoint still serves the administrator action.

Send receipts report SMTP acceptance separately from an exact Message-ID
lookup in the provider Sent folder. Recipient delivery stays `unverified`
because this installation has no authenticated delivery-event source.
`not_found` means the message was absent at the recorded check time. The
one-off send worker schedules bounded follow-up lookups for temporary
provider failures and delayed Sent copies.
When an SMTP outcome is ambiguous the worker attempts a Sent lookup without
appending a copy or retrying the submission. A Sent match alone does not
establish SMTP acceptance or recipient delivery.

Migration 6 adds connection, evidence and receipt-history tables. Apply it
with `npm run migrate:prod` after building, then restart staging web and worker
together. Refresh or reconnect the **staging** ChatGPT connector so that
`get_send_execution` and `get_automation_execution` appear. Keep production
standing-approval settings and booking integrations as configured.

The installed connector returned the connected Click eCommerce mailbox
`andrew@clickecommerce.com.au`. Its catalog did not expose the two new
execution tools. The patched approval flow was exercised locally using the
OAuth-protected MCP endpoint, a fresh demo database and disposable messages.
Before promotion, connect Dot to the patched staging endpoint. Use fresh
messages addressed only to the approved test address, then check one send,
one reply, one exact Trash move and restore. Compare each execution ID in Dot,
the dashboard and provider webmail. Treat a visible recipient copy as a
separate observation. The live connector and provider portions of that
check remain pending.
