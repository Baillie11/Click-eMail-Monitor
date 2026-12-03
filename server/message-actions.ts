import { type DB, one } from "./db.js";
import { mailbox, workspace, audit } from "./access.js";
import { readMessage } from "./mail-service.js";
import { imapClient } from "./providers.js";
import { HttpError, id } from "./security.js";

async function withMailboxLease<T>(
  db: DB,
  user: string,
  mailboxId: string,
  makeClient: typeof imapClient,
  operation: (
    box: Awaited<ReturnType<typeof mailbox>>,
    owner: string,
    client?: Awaited<ReturnType<typeof imapClient>>,
  ) => Promise<T>,
) {
  const box = await mailbox(db, user, mailboxId);
  await workspace(db, user, box.workspace_id, true);
  const owner = id();
  await db.transaction(async (tx) => {
    const current = await one(
      tx,
      "SELECT id FROM mailboxes WHERE id=$1 FOR UPDATE",
      [box.id],
    );
    if (!current) throw new HttpError(404, "Mailbox not found.");
    const busy = await one(
      tx,
      "SELECT id FROM mailboxes WHERE id=$1 AND lease_until>now()",
      [box.id],
    );
    if (busy)
      throw new HttpError(
        409,
        "This mailbox is busy. Please try again shortly.",
      );
    await tx.query(
      "UPDATE mailboxes SET lease_until=now()+interval '2 minutes',lease_owner=$1 WHERE id=$2",
      [owner, box.id],
    );
  });
  const heartbeat = setInterval(() => {
    void db
      .query(
        "UPDATE mailboxes SET lease_until=now()+interval '2 minutes' WHERE id=$1 AND lease_owner=$2",
        [box.id, owner],
      )
      .catch(() => {});
  }, 20000);
  let client: Awaited<ReturnType<typeof imapClient>> | undefined;
  try {
    await workspace(db, user, box.workspace_id, true);
    if (!box.demo) {
      client = await makeClient(box);
      await client.connect();
    }
    return await operation(box, owner, client);
  } finally {
    clearInterval(heartbeat);
    if (client) await client.logout().catch(() => client?.close());
    await db.query(
      "UPDATE mailboxes SET lease_until=NULL,lease_owner=NULL WHERE id=$1 AND lease_owner=$2",
      [box.id, owner],
    );
  }
}

async function assertMailboxLease(db: DB, mailboxId: string, owner: string) {
  const active = await one(
    db,
    "SELECT id FROM mailboxes WHERE id=$1 AND lease_owner=$2 AND lease_until>now()",
    [mailboxId, owner],
  );
  if (!active)
    throw new HttpError(
      409,
      "The mailbox operation expired. Please try again.",
    );
}

export function createEmailFolder(
  db: DB,
  user: string,
  mailboxId: string,
  name: string,
  makeClient = imapClient,
) {
  if (/\p{Cc}/u.test(name))
    throw new HttpError(400, "Folder names cannot contain control characters.");
  return withMailboxLease(
    db,
    user,
    mailboxId,
    makeClient,
    async (box, owner, client) => {
      await assertMailboxLease(db, box.id, owner);
      if (client) {
        const result = await client.mailboxCreate([name]);
        const entry = (await client.list()).find(
          (f) => f.path === result?.path && !f.flags.has("\\Noselect"),
        );
        if (!entry)
          throw new HttpError(
            409,
            "The provider did not confirm a selectable folder. Check your webmail.",
          );
        if (result.created)
          await audit(db, box.workspace_id, user, "folder.created", box.id);
        return {
          mailboxId,
          path: entry.path,
          created: result.created,
          demo: false,
        };
      }
      return db.transaction(async (tx) => {
        const existing = await one(
          tx,
          "SELECT path FROM folders WHERE mailbox_id=$1 AND path=$2",
          [box.id, name],
        );
        if (!existing) {
          await tx.query(
            "INSERT INTO folders(mailbox_id,path,uidvalidity) VALUES($1,$2,$3)",
            [box.id, name, "demo-folder"],
          );
          await audit(tx, box.workspace_id, user, "folder.created", box.id);
        }
        return { mailboxId, path: name, created: !existing, demo: true };
      });
    },
  );
}

export function trashMessage(
  db: DB,
  user: string,
  messageId: string,
  makeClient = imapClient,
) {
  return moveEmail(db, user, messageId, undefined, makeClient);
}

/** Move precisely one authorised message using the provider's native UID MOVE. */
export async function moveEmail(
  db: DB,
  user: string,
  messageId: string,
  folder: { mailboxId: string; path: string } | undefined,
  makeClient = imapClient,
) {
  const original = await readMessage(db, user, messageId);
  if (folder && folder.mailboxId !== original.mailbox_id)
    throw new HttpError(
      409,
      "The destination must be in the message's mailbox.",
    );
  return withMailboxLease(
    db,
    user,
    original.mailbox_id,
    makeClient,
    async (box, owner, client) => {
      const message = await readMessage(db, user, messageId);
      let destination = folder?.path ?? "Trash";
      let specialUse: string | null = folder ? null : "\\Trash";
      let validity = "demo-trash";
      let uid = 0;
      if (client) {
        const folders = (await client.list()).filter(
          (f) => !f.flags.has("\\Noselect"),
        );
        const matches = folders.filter((f) =>
          folder ? f.path === folder.path : f.specialUse === "\\Trash",
        );
        if (matches.length !== 1)
          throw new HttpError(
            409,
            folder
              ? "The destination folder is unavailable in this mailbox."
              : "The provider has not identified a unique Trash folder. No message was moved.",
          );
        destination = matches[0].path;
        specialUse = matches[0].specialUse || null;
        if (folder && specialUse === "\\Trash")
          throw new HttpError(
            409,
            "Use delete_email to move a message to Trash.",
          );
        if (message.folder === destination)
          throw new HttpError(
            409,
            folder
              ? "This message is already in the destination folder."
              : "This message is already in Trash. Permanent deletion is not supported.",
          );
        if (!client.capabilities.has("MOVE"))
          throw new HttpError(
            409,
            "This provider does not support safe message moves. Move this message in your provider's webmail.",
          );
        const lock = await client.getMailboxLock(message.folder);
        try {
          if (
            !client.mailbox ||
            String(client.mailbox.uidValidity) !== message.uidvalidity
          )
            throw new HttpError(
              409,
              "The folder changed. Check this mailbox before trying again.",
            );
          const current = await client.fetchOne(
            Number(message.uid),
            { uid: true, envelope: true },
            { uid: true },
          );
          if (
            !current ||
            (message.message_id &&
              current.envelope?.messageId !== message.message_id)
          )
            throw new HttpError(
              409,
              "The message changed or is no longer in this folder. Check the mailbox before trying again.",
            );
          await assertMailboxLease(db, box.id, owner);
          const moved = await client.messageMove(
            String(message.uid),
            destination,
            { uid: true },
          );
          if (!moved)
            throw new HttpError(
              409,
              "The provider did not confirm moving the message. Check the mailbox before trying again.",
            );
          validity = moved.uidValidity ? String(moved.uidValidity) : "";
          uid = Number(moved.uidMap?.get(Number(message.uid)) || 0);
        } finally {
          lock.release();
        }
      } else {
        if (folder) {
          const target = await one(
            db,
            "SELECT uidvalidity,special_use FROM folders WHERE mailbox_id=$1 AND path=$2",
            [box.id, destination],
          );
          if (!target)
            throw new HttpError(
              409,
              "The destination folder is unavailable in this mailbox.",
            );
          if (target.special_use === "\\Trash" || destination === "Trash")
            throw new HttpError(
              409,
              "Use delete_email to move a message to Trash.",
            );
          validity = target.uidvalidity;
        }
        if (message.folder === destination)
          throw new HttpError(
            409,
            folder
              ? "This message is already in the destination folder."
              : "This message is already in Trash.",
          );
        uid =
          Number(
            (
              await one(
                db,
                "SELECT max(uid) AS highest FROM messages WHERE mailbox_id=$1 AND folder=$2",
                [box.id, destination],
              )
            )?.highest || 0,
          ) + 1;
      }
      await db.transaction(async (tx) => {
        const held = await one(
          tx,
          "SELECT lease_owner FROM mailboxes WHERE id=$1 FOR UPDATE",
          [box.id],
        );
        if (held?.lease_owner !== owner)
          throw new HttpError(
            409,
            "The mailbox operation expired. Check the destination in webmail and refresh this mailbox before retrying.",
          );
        if (uid && validity) {
          await tx.query(
            "UPDATE messages SET folder=$1,uidvalidity=$2,uid=$3 WHERE id=$4",
            [destination, validity, uid, message.id],
          );
          await tx.query(
            "INSERT INTO folders(mailbox_id,path,special_use,uidvalidity) VALUES($1,$2,$3,$4) ON CONFLICT(mailbox_id,path) DO NOTHING",
            [box.id, destination, specialUse, validity],
          );
          await tx.query(
            "UPDATE folders SET special_use=$1 WHERE mailbox_id=$2 AND path=$3",
            [specialUse, box.id, destination],
          );
        } else {
          // UID mapping is optional in IMAP: the next sync imports the destination copy.
          await tx.query("DELETE FROM messages WHERE id=$1", [message.id]);
        }
        if (!folder)
          await tx.query("DELETE FROM alerts WHERE message_id=$1", [
            message.id,
          ]);
        await audit(
          tx,
          box.workspace_id,
          user,
          folder ? "message.moved" : "message.moved_to_trash",
          message.id,
        );
      });
      return {
        ok: true,
        id: messageId,
        destination,
        demo: Boolean(box.demo),
        message: folder
          ? "Message moved to the destination folder."
          : box.demo
            ? "Demo message moved to Trash."
            : "Moved to your provider's Trash. Restore it in webmail before your provider empties Trash.",
      };
    },
  );
}
