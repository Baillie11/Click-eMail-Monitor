import { mailboxCoverage } from "../server/access.js";
import { recheckOutreach } from "../server/outreach.js";
import { testDatabase } from "./database.js";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { one, type DB } from "../server/db.js";
import { migrate } from "../server/schema.js";
import { seed } from "../server/seed.js";
import { config } from "../server/config.js";
import { syncMailbox, leasedDatabase, sendNext } from "../server/worker.js";
import {
  createDraft,
  approveDraft,
  queueDraft,
  getDraft,
} from "../server/mail-service.js";
let db: DB, box: any, user: string;
beforeAll(async () => {
  config.key = "ab".repeat(32);
  config.demo = true;
  db = await testDatabase();
  await migrate(db);
  await seed(db);
  box = await one(db, "SELECT * FROM mailboxes WHERE provider='orangehost'");
  user = (
    await one(db, "SELECT id FROM users WHERE email='demo@example.invalid'")
  ).id;
}, 30000);
afterAll(async () => db.close());
function fakeImap(validity: bigint, uids: number[]) {
  const source = (uid: number) =>
    Buffer.from(
      `From: Sender <sender@example.invalid>\r\nTo: hello@studio.example\r\nSubject: Project ${uid}\r\nMessage-ID: <${uid}@example.invalid>\r\n\r\nSynthetic email.`,
    );
  return {
    connect: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    list: vi
      .fn()
      .mockResolvedValue([
        { path: "INBOX", flags: new Set(), specialUse: null },
      ]),
    mailbox: { uidValidity: validity },
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    search: vi.fn().mockResolvedValue(uids),
    fetchOne: vi.fn(async (uid: number, fields: any) =>
      fields.source
        ? { uid, source: source(uid) }
        : { uid, size: source(uid).length, flags: new Set() },
    ),
    fetch: async function* (batch: number[]) {
      for (const uid of batch)
        if (uids.includes(uid))
          yield { uid, flags: new Set(uid === 1 ? ["\\Seen"] : []) };
    },
  };
}
it("resets UIDVALIDITY safely, imports out-of-order UIDs in order and refreshes read flags", async () => {
  const client = fakeImap(99n, [2, 1]);
  await syncMailbox(db, box, async () => client as any);
  const messages = (
    await db.query(
      "SELECT uid,uidvalidity,unread FROM messages WHERE mailbox_id=$1 ORDER BY uid",
      [box.id],
    )
  ).rows;
  expect(messages).toHaveLength(2);
  expect(messages[0]).toMatchObject({
    uid: 1,
    uidvalidity: "99",
    unread: false,
  });
  expect(messages[1].unread).toBe(true);
  expect(
    (
      await one(db, "SELECT last_uid FROM folders WHERE mailbox_id=$1", [
        box.id,
      ])
    ).last_uid,
  ).toBe(2);
  expect(client.logout).toHaveBeenCalled();
  expect(client.fetchOne.mock.calls.every((c) => !("markSeen" in c[1]))).toBe(
    true,
  );
});
it("does not duplicate messages on repeated sync and reflects provider deletion", async () => {
  await syncMailbox(db, box, async () => fakeImap(99n, [2, 1]) as any);
  expect(
    (
      await one(
        db,
        "SELECT count(*)::int AS n FROM messages WHERE mailbox_id=$1",
        [box.id],
      )
    ).n,
  ).toBe(2);
  await syncMailbox(db, box, async () => fakeImap(99n, [2]) as any);
  expect(
    (await db.query("SELECT uid FROM messages WHERE mailbox_id=$1", [box.id]))
      .rows,
  ).toEqual([{ uid: 2 }]);
});
it("rejects stale-worker database writes after lease replacement", async () => {
  await db.query(
    "UPDATE mailboxes SET lease_owner='new-worker',lease_until=now()+interval '1 minute' WHERE id=$1",
    [box.id],
  );
  const stale = leasedDatabase(db, box.id, "old-worker");
  await expect(
    stale.query("UPDATE mailboxes SET status='stale overwrite' WHERE id=$1", [
      box.id,
    ]),
  ).rejects.toThrow("lease");
  expect(
    (await one(db, "SELECT status FROM mailboxes WHERE id=$1", [box.id]))
      .status,
  ).not.toBe("stale overwrite");
});
it("retries a definitive failure only after fresh human approval", async () => {
  const d = await createDraft(db, user, box.id, {
    to: ["recipient@example.invalid"],
    subject: "Failure test",
    body: "Synthetic",
    cc: [],
    bcc: [],
    attachments: [],
  });
  await approveDraft(db, user, d.id, 1);
  await queueDraft(db, user, d.id);
  await sendNext(db, async () => {
    throw Object.assign(new Error("Rejected"), { code: "EAUTH" });
  });
  expect((await getDraft(db, user, d.id)).status).toBe("Failed");
  const success = vi.fn().mockResolvedValue("SMTP accepted");
  await sendNext(db, success);
  expect(success).not.toHaveBeenCalled();
  await approveDraft(db, user, d.id, 1);
  await queueDraft(db, user, d.id);
  await sendNext(db, success);
  expect(success).toHaveBeenCalledTimes(1);
  expect((await getDraft(db, user, d.id)).status).toBe(
    "Accepted by mail server",
  );
});

it("keeps unresolved oversized UIDs visible across polls, paging and a restart", async () => {
  const other = await one(db, "SELECT * FROM mailboxes WHERE id<>$1 LIMIT 1", [
    box.id,
  ]);
  const client = fakeImap(111n, [888]);
  let path = "";
  let large = true;
  let inbox = [888];
  client.list.mockResolvedValue(
    ["INBOX", "Sent", "Trash"].map((name) => ({
      path: name,
      specialUse: name === "INBOX" ? null : "\\" + name,
      flags: new Set(),
    })),
  );
  client.getMailboxLock.mockImplementation(async (name: string) => {
    path = name;
    return { release() {} };
  });
  client.search.mockImplementation(async () => (path === "INBOX" ? inbox : []));
  const normal = client.fetchOne.getMockImplementation()!;
  client.fetchOne.mockImplementation(async (uid: number, fields: any) => {
    if (uid === 888 && large) {
      expect(fields.source).toBeUndefined();
      return {
        uid,
        flags: new Set<string>(),
        size: config.maxMessageBytes + 1,
      };
    }
    return normal(uid, fields);
  });
  client.fetch = async function* (batch: number[]) {
    for (const uid of batch) yield { uid, flags: new Set<string>() };
  };
  const poll = async () => {
    await syncMailbox(db, other, async () => client as any);
    return (await mailboxCoverage(db, user)).find((b) => b.id === other.id);
  };
  await db.query(
    "UPDATE mailboxes SET demo=false,status='Connected',last_check=now() WHERE id=$1",
    [other.id],
  );
  try {
    const first = await poll();
    expect(first.checkResult).toBe("partial");
    expect(first.coverage.folders[0]).toMatchObject({
      lastUid: 888,
      skippedOversize: 1,
    });
    await migrate(db);
    inbox = [];
    expect((await poll()).checkResult).toBe("partial");
    inbox = [889];
    const advanced = await poll();
    expect(advanced.coverage.folders[0]).toMatchObject({
      lastUid: 889,
      skippedOversize: 1,
    });
    expect(advanced.coverage.imported).toBe(1);
    await expect(
      recheckOutreach(
        db,
        other.workspace_id,
        { to: ["sink@example.invalid"], body: "Reply Unsubscribe to opt out." },
        "fixture",
      ),
    ).rejects.toThrow("Unresolved mailbox import gap");
    large = false;
    inbox = [];
    const resolved = await poll();
    expect(resolved.coverage.folders[0]).toMatchObject({
      lastUid: 889,
      skippedOversize: 0,
    });
    expect(resolved.checkResult).toBe("imported");
    expect((await poll()).checkResult).toBe("no_new_mail");
    expect(
      (
        await db.query(
          "SELECT uid FROM messages WHERE mailbox_id=$1 ORDER BY uid",
          [other.id],
        )
      ).rows,
    ).toEqual([{ uid: 888 }, { uid: 889 }]);
  } finally {
    await db.query("UPDATE mailboxes SET demo=true WHERE id=$1", [other.id]);
  }
});

it("reconciles old high-water marks once without replacing indexed messages", async () => {
  const client = fakeImap(333n, [12]);
  const sync = () => syncMailbox(db, box, async () => client as any);
  await sync();
  const original = await one(db, "SELECT id FROM messages WHERE mailbox_id=$1 AND uid=12", [box.id]);
  await db.query("UPDATE folders SET last_uid=999 WHERE mailbox_id=$1", [box.id]);
  await db.query("DELETE FROM migration_versions WHERE version=11");
  await migrate(db);
  expect(await one(db, "SELECT report FROM mailbox_coverage WHERE mailbox_id=$1", [box.id])).toBeUndefined();
  expect(await sync()).toBe(0);
  expect(await one(db, "SELECT id FROM messages WHERE mailbox_id=$1 AND uid=12", [box.id])).toEqual(original);
  await migrate(db);
  expect(await one(db, "SELECT last_uid FROM folders WHERE mailbox_id=$1", [box.id])).toMatchObject({ last_uid: 12 });
});
