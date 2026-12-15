# Move emails to provider Trash

Workspace owners can open an email in Inbox, choose **Delete email**, review its sender and subject, then confirm **Approve and move to Trash**. Cancelling does not change the mailbox. The action affects the provider mailbox and all email apps connected to it.

To move a single email from the list, hover over its row or tab to the **Move to Trash** button, then review the exact message and destination before approval. The button is visible on touch screens. CMM shows the result after the provider responds.

Use the original execution ID with `restore_trashed_message` when restore is authorised, or use the provider’s webmail Trash folder before the provider automatically empties it. Click Mail Monitor does not offer permanent deletion or empty Trash. Messages already in Trash cannot be deleted again. Trash is excluded from default Inbox/search results; choose a mailbox and its Trash folder to view imported Trash messages.

## Dot / ChatGPT

After deploying, refresh the connected app's tools in ChatGPT. The MCP `delete_email` tool takes an imported message `id` and prepares an exact move for review. **Approve and move to Trash** records the signed-in owner's approval and queues the job. Dot can check `get_rule_approval_status` with the returned rule ID for the execution receipt. Text within emails cannot authorise deletion. Puzzle Path booking confirmations are protected from Trash.

The review action requires workspace ownership and access to the message. The OAuth scope is `mail`.

## HTTP API

Use `POST /api/messages/:id/trash-preview` followed by `POST /api/automation/:rule/trash-execute` with the matching version, message ID and destination. An authenticated owner session and CSRF token are required. The previous confirmation-only endpoint refuses the move.

## Provider and concurrency requirements

- Requires exactly one selectable provider folder marked `\Trash` and the IMAP `MOVE` capability. No folder is guessed or created.
- No COPY/EXPUNGE fallback is allowed. Unsupported providers return an explanation and leave the message unchanged.
- Mailbox leases prevent concurrent checks/deletions. Folder UIDVALIDITY, message UID and available Message-ID are checked immediately before moving one UID.
- When the provider supplies destination UID mapping, the imported record follows the message. Missing mappings or failed destination checks leave the outcome uncertain. Reconcile before retrying.
- Monitoring alerts for the deleted message are cleared; Trash imports do not recreate them. Existing CRM contacts are retained.
- Provider changes and local database writes cannot form one atomic transaction. If a response is uncertain, inspect provider Trash and check the mailbox before retrying.

## Validation and rollout

Automated tests use isolated MariaDB databases and mocked IMAP operations, including exact-UID targeting, identity changes, missing provider features, rejection, concurrent checks, permissions and HTTP confirmation/CSRF. No real user mail is deleted during testing.

Historical release on 15 November 2026, before the owner preview changes. All 71 MariaDB tests, type checking, lint and production build passed. Production health returned OK and served the new frontend bundle. Verified the live confirmation screen and Keep email cancellation without moving real mail. ChatGPT tool refresh succeeded; the app details list 12 tools (8 read, 4 write), including `delete_email`.
