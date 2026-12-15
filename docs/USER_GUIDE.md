# User guide

## Connect and find mail

Register, verify your email and sign in. Open **Mailboxes → Connect mailbox**.

- For personal Hotmail or Outlook.com, enable IMAP in Outlook.com settings, enter your email address in CMM and select **Sign in with Microsoft**. Your CMM server needs [Microsoft sign-in configured](../README.md#connect-a-personal-hotmail-or-outlookcom-mailbox) for the button to appear.
- For other compatible mail providers, enter the secure IMAP/SMTP settings supplied by your provider.

Use **Check Now** to import email. **Test connection** checks authentication without sending or importing email. Progress and results appear beneath the button.

Wait for the scheduled check, then use Inbox to search and read imported messages. The last/next check is shown in Mailboxes. Initial imports cover a bounded date window, so older messages may not appear. Pausing a mailbox stops its scheduled processing.

## Monitoring and replies

Create monitoring rules for relevant sender, recipient, subject or unread criteria. Matching messages generate alerts. Review drafted replies in Review queue, including recipients and attachments. Approve only after checking the final content. Editing invalidates approval. Failed or uncertain delivery requires review before any further attempt.

## ChatGPT

Connect the deployed MCP app as described in CHATGPT.md. Ask it to list mailboxes, search imported messages or read a selected email. Example: “Find emails about my booking.” The worker continues independently of ChatGPT. Access renews automatically for up to 90 days after connecting. Reconnect after that period, revocation or password reset.

## Navigation

Inbox: imported messages. Review queue: drafts and send status. Monitoring: rules and alerts. Mailboxes: connections, tests and scheduling. Team: workspace access. Activity: audit events. Settings: workspace preferences and connections. About: feature overview and getting started.


### Mailbox email counts

Each mailbox card shows **Imported emails**, the count of messages currently stored in Click Mail Monitor across its imported folders. It is not a full remote mailbox total outside the configured import/retention window. Counts refresh when mailbox data reloads.
