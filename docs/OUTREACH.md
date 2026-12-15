# Outreach review and send register

DOT can use `list_pending_drafts` with `includeOutstanding: true` to page through accessible drafts in review, approved, processing, failed, or uncertain states. Filter by mailbox ID and exact recipient. `outreachApproved` indicates that the current execution went through outreach review. Older drafts remain discoverable without an outreach marker.

`check_recipient_correspondence` checks queued and previously accepted CMM drafts and retained copies in the mailbox's Sent folders. Check the returned mailbox sync timestamp and review external correspondence and suppression records before approving. Sent data is limited by retention, import history, and the provider's stored recipient fields. Consent requires its own evidence. [ACMA spam rules](https://www.acma.gov.au/avoid-sending-spam)

In **Review**, the workspace owner can select up to 25 drafts and choose **Review outreach batch**. Review the exact versions and recipients, enter consent evidence references, and verify the sender, unsubscribe mechanism, current opt-outs, and correspondence. CMM checks all selected recipients against each other and cached workspace correspondence. An invalid, changed, or duplicate item prevents the entire batch from being queued. Repeating an approved selection returns the existing execution receipts. Each execution has a unique SMTP Message-ID.

Use **Record outreach opt-out** in Review when an unsubscribe request arrives. The workspace shares the resulting do-not-contact entries across outreach batches. Migration 10 rechecks retained Inbox mail for clear requests throughout the new text, including after a greeting. It skips quoted replies and signature separators. Existing suppressions remain in place. The worker checks the register, suppression and prior correspondence again before submission. It holds outreach when a non-demo workspace mailbox is paused, failed, missing Inbox or Sent, behind on imports, or last checked over 30 minutes ago. History is limited to retained mail. Keep the Sponsorship Tracker separate. DOT can read the opt-out status using `check_recipient_correspondence`.

## Replacement drafts and coverage

Edits and sender replacements retain marketing restrictions from the original draft, including inferred outreach and prior batch approval. A conflicting purpose is rejected. The review receipt includes the saved purpose. New drafts still need the correct purpose. Wording checks alone cannot detect every marketing message.

The suppression list applies to individually approved drafts and standing sends, replies and forwards, including unlabelled messages. The dedicated booking-confirmation integration remains separate. New opt-outs are checked at approval and before submission.

Migration 11 resets sync cursors and invalidates older coverage reports once. The next polls reconcile the configured import window in pages, preserving existing message IDs. Wait for fresh, complete reports before considering outreach. Oversized messages remain recorded by mailbox, folder, UIDVALIDITY and UID. Each poll retries up to 20 outstanding gaps per folder in addition to its normal page. A successful import, verified provider absence or a retired folder identity clears the corresponding gap. A failed query or an empty page cannot clear it.

## Google Sheets configuration

The worker can copy fully SMTP-accepted outreach to one workspace's dedicated register tab. A dedicated tab can be part of the existing workbook. Create a header row in columns A through G with these exact labels, in order.

| Message ID | Accepted at (UTC) | Mailbox | Recipients | Subject | Draft ID | Execution ID |
| --- | --- | --- | --- | --- | --- | --- |

Use an already authorised private integration. If no such access exists, keep marketing on hold. Do not change sharing or substitute another workbook. Configure `OUTREACH_GOOGLE_REGISTER` on the worker using the fields in `.env.example`. Keep the service-account credentials in a private file readable by the worker. Allocate enough rows in the tab and keep the tab's physical row order intact. Use a separate view for manual sorting or edits.

For Puzzle Path, use the existing Partnership Register’s **CMM Sends** tab. Set the same mapping on the web service so outreach batch approval reads the category tabs for consent. Use the live CMM workspace ID and the path to the configured service-account credential file.

```json
{
  "workspaceId": "<Puzzle Path CMM workspace ID>",
  "spreadsheetId": "<existing private Partnership Register ID>",
  "tab": "CMM Sends",
  "credentialFile": "<private absolute path>",
  "consentTabs": [
    "Florists", "Restaurants", "Chocolatiers", "Accommodation",
    "Picnics and experiences", "Jewellers", "Day spas", "Gifts and hampers",
    "Wineries", "Cruise operators", "Wedding and proposal planners", "Photographers"
  ]
}
```

For each exact email address in column C, the workspace owner records the verified basis and evidence in column L using `Express: <evidence>` or `Inferred: <evidence>`. A consent register is required. CMM blocks a batch if a recipient is missing or any matching row has a blank or unverified basis. CMM records the rows and evidence used with the approval. The owner still verifies that the evidence applies to the proposed message and checks requests received at the unsubscribe address.

CMM reads the existing Message-ID column and reserves a row before writing. A retry uses the same row and can recognise an existing Message-ID after a lost response. The worker checks for an occupied row before writing and processes at most one receipt per iteration. The exported timestamp records SMTP acceptance. Simulated sends, uncertain outcomes, and partial acceptance are excluded.

DOT can also page through `list_accepted_outreach` and match records by `messageId` when reconciling a register. The API returns the execution and draft IDs alongside the mailbox ID, recipients, subject and SMTP acceptance timestamp.
