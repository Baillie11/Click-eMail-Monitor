import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import nodemailer from "nodemailer";
import { vi } from "vitest";
import type { DB } from "../server/db.js";
import * as providers from "../server/providers.js";
import { sendNext } from "../server/worker.js";

// Local sink only. A lost final 250 models an accepted DATA transaction
// whose result the sender cannot know. Never print the captured MIME.
export async function loopbackSend(db: DB, mailboxId: string, loseAck = false) {
  const accepted: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.write("220 localhost ESMTP\r\n");
    let buffer = "";
    let data = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.includes("\r\n")) {
        if (data) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          accepted.push(
            Buffer.from(buffer.slice(0, end).replace(/^\.\./gm, ".")),
          );
          buffer = buffer.slice(end + 5);
          data = false;
          if (!loseAck) socket.write("250 OK\r\n");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line === "DATA") {
          data = true;
          socket.write("354 Send data\r\n");
        } else if (line === "QUIT") socket.end("221 Bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Local SMTP fixture unavailable");
  const smtp = vi
    .spyOn(providers, "smtpClient")
    .mockImplementation(async () =>
      nodemailer.createTransport({
        host: "127.0.0.1",
        port: address.port,
        secure: false,
        ignoreTLS: true,
        socketTimeout: 800,
      }),
    );
  const imap = vi
    .spyOn(providers, "imapClient")
    .mockRejectedValue(new Error("No remote IMAP"));
  try {
    await db.query("UPDATE mailboxes SET demo=false WHERE id=$1", [mailboxId]);
    await sendNext(db);
    await sendNext(db);
    if (accepted.length !== 1)
      throw new Error("Expected exactly one SMTP transaction");
    return await providers.parseMessage(accepted[0]);
  } finally {
    smtp.mockRestore();
    imap.mockRestore();
    for (const socket of sockets) socket.destroy();
    server.close();
    await db.query("UPDATE mailboxes SET demo=true WHERE id=$1", [mailboxId]);
  }
}
