import { backfillOptOuts } from "./outreach-policy.js";
import { migrateAutomation, migrateIncomingMonitoring } from "./automation-schema.js";
import { migrateContactSync } from "./contact-sync.js";
import { mysqlSchema } from "./mysql-schema.js";
import type { DB } from "./db.js";
// Additive, idempotent initial migration. Future changes belong in numbered migrations.
export const schema = `
CREATE TABLE IF NOT EXISTS users(id text PRIMARY KEY,email text UNIQUE NOT NULL,password text NOT NULL,name text NOT NULL,verified boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workspaces(id text PRIMARY KEY,name text NOT NULL,settings jsonb NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS members(workspace_id text REFERENCES workspaces ON DELETE CASCADE,user_id text REFERENCES users ON DELETE CASCADE,role text NOT NULL CHECK(role IN ('owner','administrator','member')),PRIMARY KEY(workspace_id,user_id));
CREATE TABLE IF NOT EXISTS sessions(hash text PRIMARY KEY,user_id text REFERENCES users ON DELETE CASCADE,csrf text NOT NULL,expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS tokens(hash text PRIMARY KEY,user_id text REFERENCES users ON DELETE CASCADE,kind text NOT NULL,payload jsonb NOT NULL DEFAULT '{}',expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS mailboxes(id text PRIMARY KEY,workspace_id text NOT NULL REFERENCES workspaces ON DELETE CASCADE,email text NOT NULL,provider text NOT NULL,settings jsonb NOT NULL,secret text NOT NULL,paused boolean NOT NULL DEFAULT false,demo boolean NOT NULL DEFAULT false,status text NOT NULL DEFAULT 'Not checked',last_check timestamptz,next_check timestamptz NOT NULL DEFAULT now(),failures int NOT NULL DEFAULT 0,lease_until timestamptz,lease_owner text,UNIQUE(workspace_id,email));
CREATE TABLE IF NOT EXISTS mailbox_permissions(mailbox_id text REFERENCES mailboxes ON DELETE CASCADE,user_id text REFERENCES users ON DELETE CASCADE,can_send boolean NOT NULL DEFAULT false,PRIMARY KEY(mailbox_id,user_id));
CREATE TABLE IF NOT EXISTS folders(mailbox_id text REFERENCES mailboxes ON DELETE CASCADE,path text NOT NULL,special_use text,uidvalidity text NOT NULL,last_uid bigint NOT NULL DEFAULT 0,PRIMARY KEY(mailbox_id,path));
CREATE TABLE IF NOT EXISTS messages(id text PRIMARY KEY,mailbox_id text NOT NULL REFERENCES mailboxes ON DELETE CASCADE,folder text NOT NULL,uidvalidity text NOT NULL,uid bigint NOT NULL,message_id text,thread_key text NOT NULL,subject text NOT NULL,sender text NOT NULL,recipients jsonb NOT NULL,received_at timestamptz NOT NULL,unread boolean NOT NULL,body text NOT NULL,html text NOT NULL,attachments jsonb NOT NULL DEFAULT '[]',headers jsonb NOT NULL DEFAULT '{}',UNIQUE(mailbox_id,folder,uidvalidity,uid));
CREATE INDEX IF NOT EXISTS messages_listing ON messages(mailbox_id,received_at DESC);
CREATE TABLE IF NOT EXISTS rules(id text PRIMARY KEY,mailbox_id text NOT NULL REFERENCES mailboxes ON DELETE CASCADE,name text NOT NULL,criteria jsonb NOT NULL,enabled boolean NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS alerts(id text PRIMARY KEY,mailbox_id text NOT NULL REFERENCES mailboxes ON DELETE CASCADE,rule_id text REFERENCES rules ON DELETE CASCADE,message_id text REFERENCES messages ON DELETE CASCADE,created_at timestamptz NOT NULL DEFAULT now(),seen boolean NOT NULL DEFAULT false,UNIQUE(rule_id,message_id));
CREATE TABLE IF NOT EXISTS drafts(id text PRIMARY KEY,mailbox_id text NOT NULL REFERENCES mailboxes ON DELETE CASCADE,message_id text REFERENCES messages ON DELETE SET NULL,author_id text REFERENCES users,version int NOT NULL DEFAULT 1,content jsonb NOT NULL,status text NOT NULL DEFAULT 'Needs review',approved_hash text,approved_by text REFERENCES users,approved_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS outbox(id text PRIMARY KEY,draft_id text UNIQUE REFERENCES drafts ON DELETE CASCADE,version int NOT NULL,content_hash text NOT NULL,status text NOT NULL DEFAULT 'Approved',started_at timestamptz,completed_at timestamptz,result text);
CREATE TABLE IF NOT EXISTS audit(id text PRIMARY KEY,workspace_id text REFERENCES workspaces ON DELETE CASCADE,user_id text,action text NOT NULL,entity_id text,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS oauth_clients(id text PRIMARY KEY,metadata jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_codes(hash text PRIMARY KEY,client_id text NOT NULL,user_id text REFERENCES users ON DELETE CASCADE,redirect_uri text NOT NULL,challenge text NOT NULL,resource text NOT NULL,expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_tokens(hash text PRIMARY KEY,client_id text NOT NULL,user_id text REFERENCES users ON DELETE CASCADE,resource text NOT NULL,expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS ai_usage(workspace_id text REFERENCES workspaces ON DELETE CASCADE,day date NOT NULL DEFAULT CURRENT_DATE,count int NOT NULL,PRIMARY KEY(workspace_id,day));
CREATE TABLE IF NOT EXISTS migration_versions(version int PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now());
INSERT INTO migration_versions(version) VALUES(1) ON CONFLICT DO NOTHING;
`;
export async function migrate(db: DB) {
  for (const statement of (db.dialect === "mysql" ? mysqlSchema : schema)
    .split(";")
    .filter((x) => x.trim()))
    await db.query(statement);
  await db.query(db.dialect === "mysql"
    ? "CREATE TABLE IF NOT EXISTS oauth_refresh_tokens(hash varchar(64) PRIMARY KEY,client_id varchar(64) NOT NULL,user_id varchar(64) NOT NULL,resource longtext NOT NULL,family_id varchar(64) NOT NULL,access_hash varchar(64) NOT NULL,expires_at datetime(3) NOT NULL,used_at datetime(3),INDEX oauth_refresh_family(family_id),INDEX oauth_refresh_user(user_id,client_id),FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
    : "CREATE TABLE IF NOT EXISTS oauth_refresh_tokens(hash text PRIMARY KEY,client_id text NOT NULL,user_id text NOT NULL REFERENCES users ON DELETE CASCADE,resource text NOT NULL,family_id text NOT NULL,access_hash text NOT NULL,expires_at timestamptz NOT NULL,used_at timestamptz)");
  await db.query("INSERT INTO migration_versions(version) VALUES(2) ON CONFLICT DO NOTHING");
  await migrateContactSync(db);
  await migrateAutomation(db);
  await migrateIncomingMonitoring(db);
  const key = db.dialect === "mysql" ? "varchar(64)" : "text";
  const time = db.dialect === "mysql" ? "datetime(3)" : "timestamptz";
  const options = db.dialect === "mysql" ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin" : "";
  await db.query(`CREATE TABLE IF NOT EXISTS google_identities(
    subject ${db.dialect === "mysql" ? "varchar(255)" : "text"} PRIMARY KEY,
    user_id ${key} NOT NULL UNIQUE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS draft_connections(
    draft_id ${key} PRIMARY KEY, workspace_id ${key} NOT NULL,
    client_id ${key} NOT NULL, family_id ${key} NOT NULL,
    FOREIGN KEY (draft_id) REFERENCES drafts(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS send_evidence(
    execution_id ${key} PRIMARY KEY, evidence text NOT NULL, next_check ${time},
    FOREIGN KEY (execution_id) REFERENCES outbox(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS send_receipt_history(
    execution_id ${key} PRIMARY KEY, draft_id ${key} NOT NULL, receipt text NOT NULL,
    FOREIGN KEY (draft_id) REFERENCES drafts(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS move_evidence(
    execution_id ${key} PRIMARY KEY, evidence text NOT NULL,
    FOREIGN KEY (execution_id) REFERENCES automation_jobs(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_send_evidence(
    execution_id ${key} PRIMARY KEY, evidence text NOT NULL,
    FOREIGN KEY (execution_id) REFERENCES automation_jobs(id) ON DELETE CASCADE)${options}`);
  await db.query("INSERT INTO migration_versions(version) VALUES(6) ON CONFLICT DO NOTHING");
  await db.query(`CREATE TABLE IF NOT EXISTS outreach_approvals(
    execution_id ${key} PRIMARY KEY, draft_id ${key} NOT NULL, evidence text NOT NULL,
    FOREIGN KEY (draft_id) REFERENCES drafts(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS outreach_register_rows(
    target_id ${key} NOT NULL, execution_id ${key} NOT NULL, row_number int NOT NULL, synced_at ${time},
    PRIMARY KEY(target_id,execution_id), UNIQUE(target_id,row_number),
    FOREIGN KEY (execution_id) REFERENCES outreach_approvals(execution_id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS outreach_opt_outs(
    workspace_id ${key} NOT NULL, recipient_key ${key} NOT NULL, recipient text NOT NULL,
    recorded_by ${key} NOT NULL, recorded_at ${time} NOT NULL DEFAULT now(),
    PRIMARY KEY(workspace_id,recipient_key),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS mailbox_coverage(
    mailbox_id ${key} PRIMARY KEY, checked_at ${time} NOT NULL, report text NOT NULL,
    FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS draft_requests(
    request_key ${key} PRIMARY KEY, request_hash ${key} NOT NULL, draft_id ${key} NOT NULL,
    FOREIGN KEY (draft_id) REFERENCES drafts(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS recipient_bounces(
    execution_id ${key} NOT NULL, recipient_key ${key} NOT NULL, recipient text NOT NULL,
    report_id ${key} NOT NULL, observed_at ${time} NOT NULL DEFAULT now(),
    PRIMARY KEY(execution_id,recipient_key),
    FOREIGN KEY (execution_id) REFERENCES outbox(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS folder_requests(
    id ${key} PRIMARY KEY, mailbox_id ${key} NOT NULL, owner_id ${key} NOT NULL,
    name text NOT NULL, confirmed_path text, confirmed_at ${time},
    FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE)${options}`);
  await db.query(`CREATE TABLE IF NOT EXISTS folder_import_gaps(
    mailbox_id ${key} NOT NULL, folder ${db.dialect === "mysql" ? "varchar(512)" : "text"} NOT NULL,
    uidvalidity ${key} NOT NULL, uid bigint NOT NULL, checked_at ${time} NOT NULL DEFAULT now(),
    PRIMARY KEY(mailbox_id,folder,uidvalidity,uid),
    FOREIGN KEY (mailbox_id,folder) REFERENCES folders(mailbox_id,path) ON DELETE CASCADE)${options}`);
  await backfillOptOuts(db);
  // The old cursor skipped large UIDs without recording them. Reconcile the
  // import window once, retaining indexed messages and their original IDs.
  if (!(await db.query("SELECT version FROM migration_versions WHERE version=11")).rows.length) {
    await db.transaction(async tx => {
      await tx.query("UPDATE folders SET last_uid=0 WHERE last_uid>0");
      await tx.query("DELETE FROM mailbox_coverage");
      await tx.query("INSERT INTO migration_versions(version) VALUES(11) ON CONFLICT DO NOTHING");
    });
  }
  await db.query("INSERT INTO migration_versions(version) VALUES(9) ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO migration_versions(version) VALUES(7) ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO migration_versions(version) VALUES(3) ON CONFLICT DO NOTHING");
  if (db.dialect === "mysql") {
    const indexes = await db.query(
      "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='messages' AND INDEX_NAME='messages_listing'",
    );
    if (!indexes.rows.length)
      await db.query(
        "CREATE INDEX messages_listing ON messages(mailbox_id,received_at DESC)",
      );
  }
}
