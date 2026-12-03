import type { DB } from "./db.js";

export async function migrateAutomation(db: DB) {
  const mysql = db.dialect === "mysql";
  const protectedFlagColumn = mysql
    ? (
        await db.query(
          "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='messages' AND COLUMN_NAME='protected_flags'",
        )
      ).rows.length > 0
    : false;
  if (!protectedFlagColumn) {
    try {
      await db.query(
        `ALTER TABLE messages ADD COLUMN ${mysql ? "" : "IF NOT EXISTS "}protected_flags boolean NOT NULL DEFAULT false`,
      );
    } catch (error: any) {
      if (!mysql || error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
  const key = mysql ? "varchar(64)" : "text";
  const time = mysql ? "datetime(3)" : "timestamptz";
  const json = mysql ? "json" : "jsonb";
  const options = mysql
    ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
    : "";
  await db.query(`CREATE TABLE IF NOT EXISTS automation_runtime(
    id int PRIMARY KEY, last_seen ${time} NOT NULL)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_controls(
    workspace_id ${key} PRIMARY KEY, paused boolean NOT NULL DEFAULT false,
    sending_paused boolean NOT NULL DEFAULT false, trash_paused boolean NOT NULL DEFAULT false,
    FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_mailboxes(
    mailbox_id ${key} PRIMARY KEY, paused boolean NOT NULL DEFAULT false,
    FOREIGN KEY(mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_rules(
    id ${key} PRIMARY KEY, mailbox_id ${key} NOT NULL, version int NOT NULL,
    status ${key} NOT NULL, created_by ${key} NOT NULL,
    FOREIGN KEY(mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_versions(
    rule_id ${key} NOT NULL, version int NOT NULL, payload ${json} NOT NULL,
    created_by ${key} NOT NULL, created_at ${time} NOT NULL DEFAULT now(),
    approved_by ${key}, approved_at ${time}, previewed_at ${time}, PRIMARY KEY(rule_id,version),
    FOREIGN KEY(rule_id) REFERENCES automation_rules(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_jobs(
    id ${key} PRIMARY KEY, mailbox_id ${key} NOT NULL, rule_id ${key} NOT NULL,
    version int NOT NULL, idempotency_key ${key} NOT NULL UNIQUE,
    request_hash ${key}, actor ${key} NOT NULL, user_id ${key}, token_hash ${key}, entity_id ${key} NOT NULL,
    secret ${mysql ? "longtext" : "text"}, action ${key} NOT NULL DEFAULT 'send', status ${key} NOT NULL, reason ${key},
    created_at ${time} NOT NULL DEFAULT now(), available_at ${time} NOT NULL DEFAULT now(),
    attempts int NOT NULL DEFAULT 0, started_at ${time}, completed_at ${time},
    FOREIGN KEY(mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE,
    FOREIGN KEY(rule_id,version) REFERENCES automation_versions(rule_id,version) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_restores(
    trash_job_id ${key} PRIMARY KEY, payload ${json} NOT NULL,
    restored_at ${time}, FOREIGN KEY(trash_job_id) REFERENCES automation_jobs(id) ON DELETE CASCADE)${options}`);
  const indexes = [
    ["automation_dispatch", "status,available_at"],
    ["automation_mailbox_history", "mailbox_id,created_at"],
    ["automation_rule_usage", "rule_id,started_at"],
  ];
  for (const [name, columns] of indexes) {
    if (
      mysql &&
      (
        await db.query(
          `SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='automation_jobs' AND INDEX_NAME=$1`,
          [name],
        )
      ).rows.length
    )
      continue;
    try {
      await db.query(
        `CREATE INDEX ${mysql ? "" : "IF NOT EXISTS "}${name} ON automation_jobs(${columns})`,
      );
    } catch (error: any) {
      if (!mysql || error.code !== "ER_DUP_KEYNAME") throw error;
    }
  }
  await db.query(
    "INSERT INTO migration_versions(version) VALUES(4) ON CONFLICT DO NOTHING",
  );
}

export async function migrateIncomingMonitoring(db: DB) {
  const mysql = db.dialect === "mysql";
  const exists =
    mysql &&
    (
      await db.query(
        "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='messages' AND COLUMN_NAME='incoming_at'",
      )
    ).rows.length > 0;
  if (!exists) {
    try {
      await db.query(
        `ALTER TABLE messages ADD COLUMN ${mysql ? "" : "IF NOT EXISTS "}incoming_at ${mysql ? "datetime(3)" : "timestamptz"}`,
      );
    } catch (error: any) {
      if (!mysql || error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
  const indexed =
    mysql &&
    (
      await db.query(
        "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='messages' AND INDEX_NAME='messages_incoming'",
      )
    ).rows.length > 0;
  if (!indexed) {
    try {
      await db.query(
        `CREATE INDEX ${mysql ? "" : "IF NOT EXISTS "}messages_incoming ON messages(mailbox_id,incoming_at)`,
      );
    } catch (error: any) {
      if (!mysql || error.code !== "ER_DUP_KEYNAME") throw error;
    }
  }
  await db.query(
    "INSERT INTO migration_versions(version) VALUES(5) ON CONFLICT DO NOTHING",
  );
}
