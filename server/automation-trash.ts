import { z } from "zod";
import type { DB } from "./db.js";
import { imapClient } from "./providers.js";
import { HttpError } from "./security.js";

const bounded = z.string().trim().min(1).max(250);
export const trashCriteria = z
  .object({
    sender: z.email().max(254),
    senderDomain: z
      .string()
      .regex(/^[a-z0-9.-]{1,253}$/)
      .optional(),
    listId: z.string().regex(/^[a-z0-9._-]{1,253}$/i),
    subjectContains: bounded,
    subjectPrefix: bounded.optional(),
    minAgeDays: z.number().int().min(1).max(3650),
    unread: z.boolean(),
    folders: z.array(bounded).min(1).max(20),
    excludeSenders: z.array(z.email()).max(50).default([]),
    excludeSubjects: z.array(bounded).max(50).default([]),
    maxPerExecution: z.number().int().min(1).max(25),
  })
  .strict();
export type TrashCriteria = z.infer<typeof trashCriteria>;

const protectedWords =
  /\b(booking|reservation|invoice|receipt|payment|transaction|employment|recruitment|interview|salary|security|password|authenticat\w*|verification|fraud|legal|contract|government|tax|complaint|refund|cancell?ation|overdue|important)\b/iu;

export function hasProtectedContent(message: Record<string, unknown>) {
  return protectedWords.test(
    [
      message.sender,
      message.subject,
      message.body,
      String(message.html ?? "").replace(/<[^>]*>/g, " "),
    ].join("\n"),
  );
}

export function isPuzzlePathBooking(message: Record<string, unknown>) {
  const content = [
    message.sender,
    message.subject,
    message.body,
    String(message.html ?? "").replace(/<[^>]*>/g, " "),
  ].join("\n");
  return /\bpuzzle[\s._-]*path\b/iu.test(content) &&
    /\b(bookings?|reservations?|confirm(?:ation|ed))\b/iu.test(content);
}

export function hasProtectedFlags(flags?: Set<string>) {
  return [...(flags ?? [])].some((flag) =>
    /flagged|important|protected|deleted/i.test(flag),
  );
}

export function matchesTrash(criteria: TrashCriteria, message: any) {
  const sender = String(message.sender).toLowerCase();
  const subject = String(message.subject).toLowerCase();
  return (
    criteria.folders.includes(message.folder) &&
    (message.special_use == null || message.special_use === "\\Inbox") &&
    sender === criteria.sender.toLowerCase() &&
    (!criteria.senderDomain ||
      sender.split("@").at(-1) === criteria.senderDomain) &&
    message.headers?.listIdentifier?.toLowerCase() ===
      criteria.listId.toLowerCase() &&
    subject.includes(criteria.subjectContains.toLowerCase()) &&
    (!criteria.subjectPrefix ||
      subject.startsWith(criteria.subjectPrefix.toLowerCase())) &&
    Boolean(message.unread) === criteria.unread &&
    Date.parse(message.received_at) <=
      Date.now() - criteria.minAgeDays * 86400000 &&
    typeof message.body === "string" &&
    message.body.trim().length > 0 &&
    message.body.length < 200000 &&
    !message.headers?.important &&
    !Number(message.protected_flags) &&
    !message.attachments?.length &&
    !hasProtectedContent(message) &&
    !isPuzzlePathBooking(message) &&
    !criteria.excludeSenders.some(
      (address) => address.toLowerCase() === sender,
    ) &&
    !criteria.excludeSubjects.some((term) =>
      subject.includes(term.toLowerCase()),
    )
  );
}

export async function previewTrash(
  db: DB,
  mailboxId: string,
  criteria: TrashCriteria,
  scheduling = false,
) {
  let count = 0;
  const matches = [];
  let cursor = "";
  while (true) {
    const rows = (
      await db.query(
        `SELECT m.id,m.mailbox_id,m.folder,m.uidvalidity,m.uid,m.message_id,
      m.sender,m.subject,m.received_at,m.unread,m.protected_flags,m.body,m.html,m.attachments,m.headers,f.special_use
      FROM messages m JOIN folders f ON f.mailbox_id=m.mailbox_id AND f.path=m.folder AND f.uidvalidity=m.uidvalidity
      WHERE m.mailbox_id=$1 AND m.folder=ANY($2::text[]) AND m.id>$3 ORDER BY m.id LIMIT 200`,
        [mailboxId, criteria.folders, cursor],
      )
    ).rows;
    for (const message of rows) {
      if (!matchesTrash(criteria, message)) continue;
      if (scheduling && (await alreadyQueued(db, message))) continue;
      count++;
      if (matches.length < criteria.maxPerExecution) {
        const {
          id,
          folder,
          uidvalidity,
          uid,
          message_id,
          sender,
          subject,
          received_at,
        } = message;
        matches.push({
          id,
          folder,
          uidvalidity,
          uid: Number(uid),
          message_id,
          sender,
          subject,
          received_at,
          reason:
            "Exact sender and mailing list, subject match, age, folder and read status",
          proposedAction: "move_to_trash",
        });
        if (scheduling && matches.length >= criteria.maxPerExecution)
          return { count, matches };
      }
    }
    if (rows.length < 200) break;
    cursor = rows.at(-1).id;
  }
  return { count, matches };
}

export type MoveIdentity = {
  folder: string;
  uidvalidity: string;
  uid: number;
  message_id: string | null;
};
export class MoveNotStarted extends Error {
  constructor(public readonly reason: string) {
    super(reason);
  }
}
export async function moveAutomationMessage(
  box: any,
  source: MoveIdentity,
  originalFolder: string | undefined,
  recheck: (flags: Set<string>, internalDate?: Date | string) => Promise<void>,
  makeClient = imapClient,
  expectedDestination?: string,
  folderMove = false,
  db?: DB,
): Promise<MoveIdentity | null> {
  if (box.demo) {
    await recheck(new Set());
    return {
      ...source,
      folder: originalFolder ?? expectedDestination ?? "Trash",
      uidvalidity: "demo-automation",
    };
  }
  const client = await makeClient(box, db).catch(() => {
    throw new MoveNotStarted("provider_unavailable");
  });
  let started = false;
  try {
    await client.connect();
    const folders = await client.list();
    const trash = folders.filter(
      (folder) =>
        folder.specialUse === "\\Trash" && !folder.flags.has("\\Noselect"),
    );
    if ((!folderMove && trash.length !== 1) || !client.capabilities.has("MOVE"))
      throw new MoveNotStarted("safe_move_unavailable");
    const target = folderMove ? expectedDestination : originalFolder ?? trash[0].path;
    if (!target) throw new MoveNotStarted("destination_changed");
    if (expectedDestination && target !== expectedDestination)
      throw new MoveNotStarted("destination_changed");
    if (
      source.folder === target ||
      (folderMove && !folders.some((folder) => folder.path === target &&
        !folder.flags.has("\\Noselect") && folder.specialUse !== "\\Trash")) ||
      (originalFolder &&
        (source.folder !== trash[0].path ||
          !folders.some(
            (folder) =>
              folder.path === target &&
              !folder.flags.has("\\Noselect") &&
              folder.specialUse !== "\\Trash",
          )))
    )
      throw new MoveNotStarted("folder_changed");
    const lock = await client.getMailboxLock(source.folder);
    let destination: MoveIdentity;
    try {
      if (
        !client.mailbox ||
        String(client.mailbox.uidValidity) !== source.uidvalidity
      )
        throw new MoveNotStarted("folder_identity_changed");
      const current = await client.fetchOne(
        source.uid,
        { uid: true, flags: true, envelope: true, internalDate: true },
        { uid: true },
      );
      if (
        !current || current.uid !== source.uid ||
        (source.message_id && current.envelope?.messageId !== source.message_id)
      )
        throw new MoveNotStarted("message_identity_changed");
      await recheck(current.flags ?? new Set(), current.internalDate);
      started = true;
      const moved = await client.messageMove(String(source.uid), target, {
        uid: true,
      });
      if (!moved) throw new Error("Provider move outcome unknown.");
      const uid = moved.uidMap?.get(source.uid);
      if (!moved.uidValidity || !uid) return null;
      destination = {
        folder: target,
        uidvalidity: String(moved.uidValidity),
        uid,
        message_id: source.message_id,
      };
    } finally {
      lock.release();
    }
    const targetLock = await client.getMailboxLock(target);
    try {
      if (!client.mailbox || String(client.mailbox.uidValidity) !== destination.uidvalidity)
        return null;
      const found = await client.fetchOne(destination.uid, { uid: true, envelope: true }, { uid: true });
      if (!found || found.uid !== destination.uid || (source.message_id && found.envelope?.messageId !== source.message_id))
        return null;
      return destination;
    } finally {
      targetLock.release();
    }
  } catch (error) {
    if (
      started ||
      error instanceof MoveNotStarted ||
      error instanceof HttpError
    )
      throw error;
    throw new MoveNotStarted("provider_unavailable");
  } finally {
    await client.logout().catch(() => client.close());
  }
}

async function alreadyQueued(db: DB, message: any) {
  return (
    (
      await db.query(
        "SELECT id FROM automation_jobs WHERE mailbox_id=$1 AND entity_id=$2 AND action='trash' LIMIT 1",
        [message.mailbox_id, message.id],
      )
    ).rows.length > 0
  );
}
