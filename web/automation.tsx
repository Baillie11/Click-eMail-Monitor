import { useEffect, useState } from "react";

type Rule = {
  id: string;
  version: number;
  status: string;
  email: string;
  payload: Record<string, unknown> & { name: string; trigger: string };
  approved_at?: string;
};
type Overview = {
  rules: Rule[];
  activity: {
    id: string;
    rule_id: string;
    status: string;
    reason?: string;
    created_at: string;
    restored_at?: string;
  }[];
  counts: { status: string; total: number }[];
  usage: {
    rule_id: string;
    meter: "incoming" | "requests";
    used_hour: number;
    used_day: number;
    used_week: number;
  }[];
  workerLastSeen?: string;
  controls?: {
    paused: boolean;
    sending_paused: boolean;
    trash_paused: boolean;
  };
  mailboxPaused: boolean;
  monitoring: {
    paused: boolean;
    status: string;
    last_check?: string;
    next_check?: string;
  };
};
type Props = {
  workspaceId: string;
  owner: boolean;
  boxes: { id: string; email: string }[];
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
  run: (operation: () => Promise<void>) => Promise<unknown>;
  initialMailboxId?: string;
  initialRuleId?: string;
};
const fixedTemplate = {
  name: "",
  trigger: "assistant",
  clientId: "",
  userId: "",
  recipients: [],
  subject: "",
  body: "",
  limits: { hour: 1, day: 5, week: 20 },
};
const messageTemplate = {
  name: "",
  trigger: "reply",
  clientId: "",
  userId: "",
  sourceId: "",
  recipient: "",
  subject: "",
  body: "",
  limits: { hour: 1, day: 1, week: 1 },
};
const bookingTemplate = {
  name: "Booking acknowledgement",
  trigger: "booking",
  integration: "puzzle-path",
  variables: ["customer_first_name", "booking_reference", "quest_name"],
  subject: "Your Puzzle Path booking is confirmed!",
  body: "Hi {{customer_first_name}},\n\nThank you for booking your Puzzle Path adventure!\n\nWe're looking forward to having you join us for {{quest_name}}.\n\nYour booking reference is {{booking_reference}}.\n\nHappy exploring!\n\nThe Puzzle Path Team",
  limits: { hour: 5, day: 20, week: 100 },
};
const exactTrashTemplate = {
  name: "",
  trigger: "trash",
  targetMessageId: "",
  clientId: "",
  userId: "",
  limits: { hour: 1, day: 1, week: 1 },
};
const trashTemplate = {
  name: "",
  trigger: "trash",
  limits: { hour: 10, day: 20, week: 50 },
  criteria: {
    sender: "",
    listId: "",
    subjectContains: "",
    minAgeDays: 30,
    unread: false,
    folders: ["INBOX"],
    maxPerExecution: 5,
  },
};
type TrashPreview = {
  ruleId: string;
  version: number;
  mailbox: string;
  destination: string | null;
  count: number;
  matches: {
    id: string;
    sender: string;
    subject: string;
    received_at: string;
    folder: string;
    reason: string;
  }[];
};
const prettier = (value: unknown) => JSON.stringify(value, null, 2);

export function AutomationView({ workspaceId, owner, boxes, api, run, initialMailboxId, initialRuleId }: Props) {
  const [selected, setSelected] = useState(initialMailboxId ?? "");
  const [openedLinkedRule, setOpenedLinkedRule] = useState(false);
  const [report, setReport] = useState<Record<string, Overview>>({});
  const [connections, setConnections] = useState<
    { clientId: string; userId: string; email: string; name?: string }[]
  >([]);
  const [days, setDays] = useState(1);
  const [statusFilter, setStatusFilter] = useState("");
  const [ruleFilter, setRuleFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [editor, setEditor] = useState(prettier(fixedTemplate));
  const [editing, setEditing] = useState<Rule>();
  const [review, setReview] = useState<Rule>();
  const [preview, setPreview] = useState<TrashPreview>();
  const [inspection, setInspection] = useState<{ id: string; body: string }>();
  const [moves, setMoves] = useState<string[]>([]);
  const [restores, setRestores] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<unknown>();
  const [receipt, setReceipt] = useState<{
    id: string;
    mailbox_id: string;
    entity_id: string;
    status: string;
    evidence?: { source: { folder: string }; destination: { folder: string } };
  }>();
  const [history, setHistory] = useState<unknown>();
  const [revoke, setRevoke] = useState("");
  const [revision, setRevision] = useState(0);
  const activeBox = boxes.find((box) => box.id === selected) ?? boxes[0];
  const base = activeBox && "/mailboxes/" + activeBox.id + "/automation";
  const workspacePath = "/workspaces/" + workspaceId + "/automation";
  const filters = new URLSearchParams({ days: String(days) });
  if (statusFilter) filters.set("status", statusFilter);
  if (ruleFilter) filters.set("ruleId", ruleFilter);
  if (actionFilter) filters.set("action", actionFilter);
  const query = filters.toString();
  const boxIds = boxes.map(({ id }) => id).join(",");
  useEffect(() => {
    let current = true;
    void run(async () => {
      const rows = await Promise.all(
        boxIds
          .split(",")
          .filter(Boolean)
          .map(async (id) => [
            id,
            await api(
              "/mailboxes/" +
                id +
                "/automation?" +
                (id === activeBox?.id ? query : "days=" + days),
            ),
          ]),
      );
      if (current) setReport(Object.fromEntries(rows));
    });
    return () => {
      current = false;
    };
  }, [activeBox?.id, api, boxIds, days, query, revision, run]);
  const overview = activeBox && report[activeBox.id];
  useEffect(() => {
    if (!owner || openedLinkedRule || !initialRuleId || activeBox?.id !== initialMailboxId) return;
    const linked = overview?.rules.find((rule) => rule.id === initialRuleId);
    if (!linked) return;
    setOpenedLinkedRule(true);
    setReview(linked);
    void run(async () => setPreview(await api("/automation/" + linked.id + "/trash-preview", "POST", {})));
  }, [owner, openedLinkedRule, initialRuleId, initialMailboxId, activeBox?.id, overview, run, api]);
  const control = overview?.controls;
  const refresh = () => setRevision((value) => value + 1);
  const readReceipt = (id: string) => void run(async () =>
    setReceipt(await api("/automation/executions/" + id)));
  const change = (path: string, method: string, body: unknown) =>
    void run(async () => {
      setOutcome(await api(path, method, body));
      refresh();
    });
  const action = (rule: Rule, verb: string) =>
    change("/automation/" + rule.id + "/" + verb, "POST", {
      version: rule.version,
      confirmed: true,
    });
  const useScope = (value: unknown, rule?: Rule) => {
    setEditor(prettier(value));
    setEditing(rule);
  };

  return (
    <section className="automation-view">
      <h2>Automation &amp; Permissions</h2>
      <AutomationBriefing key={workspaceId} workspaceId={workspaceId} api={api} />
      <p>
        Standing permissions apply to a single mailbox and version. Manual
        drafts can still be reviewed in the send queue.
      </p>
      <div className="panel">
        <h3>Workspace overview</h3>
        <label>
          Report period{" "}
          <select
            value={days}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            <option value={1}>Past 24 hours</option>
            <option value={7}>Past 7 days</option>
            <option value={30}>Past 30 days</option>
          </select>
        </label>
        <button onClick={refresh}>Refresh</button>
        {boxes.map((box) => {
          const snapshot = report[box.id];
          return (
            <p key={box.id}>
              <strong>{box.email}</strong> ·{" "}
              {snapshot
                ? snapshot.rules.filter((rule) => rule.status === "active")
                    .length +
                  " active rules · " +
                  snapshot.rules.filter((rule) => rule.status === "paused")
                    .length +
                  " paused rules · " +
                  snapshot.rules.filter((rule) => rule.status === "pending")
                    .length +
                  " pending approvals"
                : "Loading"}
            </p>
          );
        })}
        {overview?.workerLastSeen && (
          <p>
            Worker last seen{" "}
            {new Date(overview.workerLastSeen).toLocaleString()}.
          </p>
        )}
        {owner && overview && (
          <>
            <p>Pausing blocks future claims. A running send may finish.</p>
            <div className="button-row">
              <button
                onClick={() =>
                  change(workspacePath, "PATCH", { paused: !control?.paused })
                }
              >
                {control?.paused
                  ? "Resume workspace automation"
                  : "Pause workspace automation"}
              </button>
              <button
                onClick={() =>
                  change(workspacePath, "PATCH", {
                    trashPaused: !control?.trash_paused,
                  })
                }
              >
                {control?.trash_paused
                  ? "Resume automated Trash"
                  : "Pause automated Trash"}
              </button>
              <button
                onClick={() =>
                  change(workspacePath, "PATCH", {
                    sendingPaused: !control?.sending_paused,
                  })
                }
              >
                {control?.sending_paused
                  ? "Resume automated sending"
                  : "Pause automated sending"}
              </button>
            </div>
            <label>
              Type REVOKE ALL to revoke every standing approval{" "}
              <input
                value={revoke}
                onChange={(event) => setRevoke(event.target.value)}
              />
            </label>
            <button
              disabled={revoke !== "REVOKE ALL"}
              onClick={() => {
                change(workspacePath, "PATCH", {
                  revokeAll: true,
                  confirmation: revoke,
                });
                setRevoke("");
              }}
            >
              Revoke all standing approvals
            </button>
          </>
        )}
      </div>
      {activeBox && base && (
        <div className="panel">
          <h3>Mailbox</h3>
          <label>
            Mailbox{" "}
            <select
              value={activeBox.id}
              onChange={(event) => {
                setSelected(event.target.value);
                setReview(undefined);
                setHistory(undefined);
                setEditing(undefined);
                setRuleFilter("");
                setPreview(undefined);
                setInspection(undefined);
                setMoves([]);
                setRestores([]);
                setOutcome(undefined);
              }}
            >
              {boxes.map((box) => (
                <option key={box.id} value={box.id}>
                  {box.email}
                </option>
              ))}
            </select>
          </label>
          {overview && (
            <>
              <p>
                Monitoring{" "}
                {overview.monitoring.paused
                  ? "paused"
                  : overview.monitoring.status}
                . Last check{" "}
                {overview.monitoring.last_check
                  ? new Date(overview.monitoring.last_check).toLocaleString()
                  : "pending"}
                . Next check{" "}
                {overview.monitoring.next_check && !overview.monitoring.paused
                  ? new Date(overview.monitoring.next_check).toLocaleString()
                  : "unscheduled"}
                .
              </p>
              {owner && (
                <button
                  onClick={() =>
                    change(base, "PATCH", { paused: !overview.mailboxPaused })
                  }
                >
                  {overview.mailboxPaused
                    ? "Resume mailbox automation"
                    : "Pause mailbox automation"}
                </button>
              )}
              <h3>Standing approvals</h3>
              {overview.rules.length === 0 && (
                <p>No standing approvals for this mailbox.</p>
              )}
              {overview.rules.map((rule) => (
                <div key={rule.id} className="automation-rule">
                  <strong>{rule.payload.name}</strong> · {rule.status} · version{" "}
                  {rule.version}
                  <small>{formatRuleUsage(overview, rule, "requests")}</small>
                  <small>{rule.payload.expiresAt ? "Expires " + new Date(String(rule.payload.expiresAt)).toLocaleString() : "No automatic expiry"}</small>
                  {rule.payload.trigger === "monitor" &&
                    rule.payload.ongoing === true && (
                      <small>
                        Incoming matches{" "}
                        {formatRuleUsage(overview, rule, "incoming")}
                      </small>
                    )}
                  <div className="button-row">
                    <button
                      onClick={() => {
                        setReview(rule);
                        setHistory(undefined);
                        setInspection(undefined);
                      }}
                    >
                      Review scope
                    </button>
                    {rule.payload.trigger === "trash" && owner && (
                      <button
                        onClick={() =>
                          void run(async () => {
                            setPreview(
                              await api(
                                "/automation/" + rule.id + "/trash-preview",
                                "POST",
                                {},
                              ),
                            );
                            setReview(rule);
                            setMoves([]);
                            setInspection(undefined);
                          })
                        }
                      >
                        Preview Trash matches
                      </button>
                    )}
                    <button
                      onClick={() =>
                        void run(async () => {
                          setReview(rule);
                          setHistory(
                            await api("/automation/" + rule.id + "/history"),
                          );
                        })
                      }
                    >
                      History
                    </button>
                    {owner && (
                      <>
                        <button onClick={() => useScope(rule.payload)}>
                          Duplicate
                        </button>
                        {rule.status !== "revoked" && (
                          <button onClick={() => useScope(rule.payload, rule)}>
                            Edit
                          </button>
                        )}
                        {rule.status === "active" && (
                          <button onClick={() => action(rule, "pause")}>
                            Pause
                          </button>
                        )}
                        {rule.status === "paused" && (
                          <button onClick={() => action(rule, "resume")}>
                            Resume
                          </button>
                        )}
                        {rule.status !== "revoked" && (
                          <button onClick={() => action(rule, "revoke")}>
                            Revoke
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
              {review && (
                <div className="automation-rule">
                  <h4>{review.payload.name}</h4>
                  {review.payload.trigger === "read" ? (
                    <p>
                      Allow the specified OAuth connection to read cached
                      messages in the listed folders of {review.email}, subject
                      to the sender list when configured.
                    </p>
                  ) : review.payload.trigger === "monitor" ? (
                    <p>
                      Allow the specified OAuth connection to view sync status
                      and cached monitoring alerts from the listed folders of{" "}
                      {review.email}.
                      {review.payload.ongoing === true &&
                        " The worker will also track newly arriving messages after approval."}
                    </p>
                  ) : review.payload.trigger === "draft" ? (
                    <p>
                      Allow the specified OAuth connection to create unsent
                      drafts for the listed recipients in {review.email}. Each
                      send still requires individual approval.
                    </p>
                  ) : review.payload.trigger === "trash" ? (
                    <p>
                      {review.payload.targetMessageId
                        ? "Allow only the individually previewed message from "
                        : "Allow matching messages from "}
                      {review.email} to provider Trash. Your provider may purge
                      Trash on its own retention schedule.
                    </p>
                  ) : (
                    <p>
                      Allow {review.email} to send one plain-text email per
                      accepted request using the subject and body below.{" "}
                      {review.payload.trigger === "booking"
                        ? "The recipient comes from the configured signed booking integration."
                        : "Only the specified OAuth connection and listed recipients are eligible."}{" "}
                      CC, BCC and attachments are disabled.
                    </p>
                  )}
                  <pre>{prettier(review.payload)}</pre>
                  {owner && review.payload.trigger === "booking" && (
                    <details>
                      <summary>Booking integration identifiers</summary>
                      <pre>
                        {prettier({
                          workspaceId,
                          mailboxId: activeBox.id,
                          ruleId: review.id,
                        })}
                      </pre>
                    </details>
                  )}
                  {typeof review.payload.sourceId === "string" && (
                    <>
                      <button
                        onClick={() =>
                          void run(async () =>
                            setInspection(
                              await api("/messages/" + review.payload.sourceId),
                            ),
                          )
                        }
                      >
                        Review exact source message
                      </button>
                      {inspection?.id === review.payload.sourceId && (
                        <pre>{inspection?.body}</pre>
                      )}
                    </>
                  )}
                  {owner &&
                    review.status === "pending" &&
                    (typeof review.payload.sourceId !== "string" ||
                      inspection?.id === review.payload.sourceId) &&
                    (review.payload.trigger !== "trash" ||
                      (preview?.ruleId === review.id &&
                        preview.version === review.version)) && (
                      <button
                        className="primary"
                        onClick={() => {
                          action(review, "approve");
                          setReview(undefined);
                        }}
                      >
                        {review.payload.trigger === "trash" && review.payload.targetMessageId
                          ? "Approve for later execution"
                          : "Approve this version and activate"}
                      </button>
                    )}
                  {history !== undefined && (
                    <>
                      <h4>Version history</h4>
                      <pre>{prettier(history)}</pre>
                    </>
                  )}
                </div>
              )}
              {preview && (
                <div className="automation-rule">
                  <h4>Move preview for {preview.mailbox}</h4>
                  <p>
                    {preview.count} cached matches. Showing up to the rule's
                    per-execution limit.
                  </p>
                  {preview.matches.map((message) => (
                    <div key={message.id}>
                      <label>
                        <input
                          type="checkbox"
                          checked={moves.includes(message.id)}
                          onChange={(event) =>
                            setMoves(
                              event.target.checked
                                ? [...moves, message.id]
                                : moves.filter((id) => id !== message.id),
                            )
                          }
                        />
                        {message.subject} · {message.sender} ·{" "}
                        {new Date(message.received_at).toLocaleString()}
                      </label>
                      <p>
                        {message.folder} · {message.reason} · Message ID {message.id}
                        {preview.destination && ` · Destination ${preview.destination}`}
                      </p>
                      <button
                        onClick={() =>
                          void run(async () =>
                            setInspection(await api("/messages/" + message.id)),
                          )
                        }
                      >
                        Inspect message
                      </button>
                      {inspection?.id === message.id && (
                        <pre>{inspection.body}</pre>
                      )}
                    </div>
                  ))}
                  {owner && preview.destination && preview.matches.length === 1 &&
                    overview.rules.some((rule) => rule.id === preview.ruleId &&
                      rule.version === preview.version && ["pending", "active"].includes(rule.status) &&
                      rule.payload.targetMessageId === preview.matches[0].id) && (
                    <button className="primary" onClick={() =>
                      change("/automation/" + preview.ruleId + "/trash-execute", "POST", {
                        ids: [preview.matches[0].id],
                        version: preview.version,
                        destination: preview.destination,
                        confirmed: true,
                        approveExact: true,
                      })
                    }>{overview.rules.find((rule) => rule.id === preview.ruleId)?.payload.destinationFolder
                        ? "Approve and move" : "Approve and move to Trash"}</button>
                  )}
                  {overview.rules.some(
                    (rule) =>
                      rule.id === preview.ruleId &&
                      rule.version === preview.version &&
                      rule.status === "active" &&
                      !rule.payload.clientId,
                  ) && (
                    <button
                      disabled={!moves.length}
                      onClick={() => {
                        change(
                          "/automation/" + preview.ruleId + "/trash-execute",
                          "POST",
                          {
                            ids: moves,
                            version: preview.version,
                            confirmed: true,
                          },
                        );
                        setMoves([]);
                      }}
                    >
                      Queue selected moves to Trash
                    </button>
                  )}
                </div>
              )}
              {owner && (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void run(async () => {
                      const scope = JSON.parse(editor);
                      const rule = await api(
                        editing ? base + "/" + editing.id : base,
                        editing ? "PUT" : "POST",
                        editing
                          ? { scope, expectedVersion: editing.version }
                          : scope,
                      );
                      setReview(rule);
                      setEditing(undefined);
                      setHistory(undefined);
                      refresh();
                    });
                  }}
                >
                  <h3>
                    {editing
                      ? "Edit " + editing.payload.name
                      : "Create a proposal"}
                  </h3>
                  <div className="button-row">
                    <button
                      type="button"
                      onClick={() => useScope(fixedTemplate)}
                    >
                      Fixed template
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        useScope({
                          name: "",
                          trigger: "read",
                          clientId: "",
                          userId: "",
                          folders: ["INBOX"],
                          limits: fixedTemplate.limits,
                        })
                      }
                    >
                      Read messages
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        useScope({
                          name: "",
                          trigger: "monitor",
                          ongoing: true,
                          clientId: "",
                          userId: "",
                          folders: ["INBOX"],
                          limits: fixedTemplate.limits,
                        })
                      }
                    >
                      Monitor incoming mail
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        useScope({ ...fixedTemplate, trigger: "draft" })
                      }
                    >
                      Create unsent drafts
                    </button>
                    <button
                      type="button"
                      onClick={() => useScope(messageTemplate)}
                    >
                      Reply template
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        useScope({ ...messageTemplate, trigger: "forward" })
                      }
                    >
                      Forward template
                    </button>
                    <button
                      type="button"
                      onClick={() => useScope(bookingTemplate)}
                    >
                      Booking pilot template
                    </button>
                    <button
                      type="button"
                      onClick={() => useScope(trashTemplate)}
                    >
                      Trash pilot template
                    </button>
                    <button
                      type="button"
                      onClick={() => useScope(exactTrashTemplate)}
                    >
                      Approve one message for Trash
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void run(async () =>
                          setConnections(
                            await api(workspacePath + "/connections"),
                          ),
                        )
                      }
                    >
                      Find OAuth connection IDs
                    </button>
                  </div>
                  {connections.map((connection) => (
                    <p key={connection.clientId + connection.userId}>
                      {connection.name || connection.email}
                      <br />
                      Client {connection.clientId}
                      <br />
                      User {connection.userId}
                    </p>
                  ))}
                  <label>
                    Scope and approved template (JSON)
                    <textarea
                      rows={16}
                      value={editor}
                      onChange={(event) => setEditor(event.target.value)}
                    />
                  </label>
                  <button type="submit" className="primary">
                    Save inactive proposal
                  </button>
                </form>
              )}
              <h3>Activity</h3>
              <label>
                Rule{" "}
                <select
                  value={ruleFilter}
                  onChange={(event) => setRuleFilter(event.target.value)}
                >
                  <option value="">All rules</option>
                  {overview.rules.map((rule) => (
                    <option key={rule.id} value={rule.id}>
                      {rule.payload.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Action{" "}
                <select
                  value={actionFilter}
                  onChange={(event) => setActionFilter(event.target.value)}
                >
                  <option value="">All actions</option>
                  <option value="read">Read message</option>
                  <option value="monitor">Read monitoring results</option>
                  <option value="monitor_match">Incoming mail match</option>
                  <option value="draft">Create draft</option>
                  <option value="send">Send</option>
                  <option value="reply">Reply</option>
                  <option value="forward">Forward</option>
                  <option value="trash">Move to Trash</option>
                  <option value="move">Move to folder</option>
                  <option value="restore">Restore</option>
                </select>
              </label>
              <label>
                Status{" "}
                <select
                  value={statusFilter}
                  onChange={(event) => setStatusFilter(event.target.value)}
                >
                  <option value="">All statuses</option>
                  {[
                    "completed",
                    "pending",
                    "running",
                    "sent",
                    "simulated",
                    "blocked",
                    "failed",
                    "delivery_uncertain",
                    "moved_to_trash",
                    "restored",
                    "move_uncertain",
                    "cancelled",
                  ].map((status) => (
                    <option key={status}>{status}</option>
                  ))}
                </select>
              </label>
              <p>
                {overview.counts
                  .map(({ status, total }) => status + " " + total)
                  .join(" · ") || "No activity in this period."}
              </p>
              <a href={"/api" + base + ".csv?" + query}>Export activity CSV</a>
              {outcome !== undefined && (
                <details>
                  <summary>Last request result</summary>
                  <pre>{prettier(outcome)}</pre>
                </details>
              )}
              {receipt && receipt.mailbox_id === activeBox.id && (
                <div>
                  <h4>Execution {receipt.id}</h4>
                  <pre>{prettier(receipt)}</pre>
                  <button onClick={() => readReceipt(receipt.id)}>Refresh execution</button>
                  {owner && receipt.status === "moved_to_trash" && receipt.evidence && (
                    <button onClick={() => change(base + "/restore", "POST", {
                      ids: [receipt.id], confirmed: true,
                    })}>
                      Restore {receipt.entity_id} to {receipt.evidence.source.folder}
                    </button>
                  )}
                </div>
              )}
              {owner && (
                <button
                  disabled={!restores.length || restores.length > 25}
                  onClick={() => {
                    change(base + "/restore", "POST", {
                      ids: restores,
                      confirmed: true,
                    });
                    setRestores([]);
                  }}
                >
                  Restore selected messages
                </button>
              )}
              <ul>
                {overview.activity.map((job) => (
                  <li key={job.id}>
                    {owner &&
                      job.status === "moved_to_trash" &&
                      !job.restored_at &&
                      !job.reason && (
                        <label>
                          <input
                            type="checkbox"
                            checked={restores.includes(job.id)}
                            onChange={(event) =>
                              setRestores(
                                event.target.checked
                                  ? [...restores, job.id]
                                  : restores.filter((id) => id !== job.id),
                              )
                            }
                          />
                          Select for restore
                        </label>
                      )}
                    {new Date(job.created_at).toLocaleString()} ·{" "}
                    {overview.rules.find((rule) => rule.id === job.rule_id)
                      ?.payload.name || job.rule_id}{" "}
                    · {job.status} {job.reason}
                    <button onClick={() => readReceipt(job.id)}>View execution</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
}

type Briefing = {
  activity: { action: string; status: string; total: number }[];
  activeRules: number;
  pausedRules: number;
  pendingRules: number;
  monitoredMailboxes: number;
  lastCheck?: string;
  nextCheck?: string;
};
function AutomationBriefing({
  workspaceId,
  api,
}: Pick<Props, "workspaceId" | "api">) {
  const [summary, setSummary] = useState<Briefing>();
  useEffect(() => {
    let current = true;
    const refresh = () =>
      void api("/workspaces/" + workspaceId + "/automation/summary")
        .then((data) => {
          if (current) setSummary(data);
        })
        .catch(() => {});
    if (!workspaceId) return;
    refresh();
    const timer = setInterval(refresh, 60000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [workspaceId, api]);
  if (
    !summary ||
    !(
      summary.activeRules ||
      summary.pausedRules ||
      summary.pendingRules ||
      summary.activity.length
    )
  )
    return null;
  const count = (status: string, action?: string) =>
    summary.activity.reduce(
      (total, row) =>
        row.status === status && (!action || row.action === action)
          ? total + Number(row.total)
          : total,
      0,
    );
  return (
    <section
      className="panel automation-briefing"
      aria-label="Automation summary"
    >
      <h3>Workspace activity summary</h3>
      <p>
        Past 24 hours · {count("sent", "send") + count("sent", "forward")} sent
        · {count("sent", "reply")} replied · {count("moved_to_trash")} trashed ·{" "}
        {count("restored")} restored · {count("blocked")} blocked ·{" "}
        {count("failed") +
          count("delivery_uncertain") +
          count("move_uncertain")}{" "}
        need attention
      </p>
      <p>
        {summary.activeRules} active · {summary.pausedRules} paused ·{" "}
        {summary.pendingRules} pending rule approvals ·{" "}
        {summary.monitoredMailboxes} monitored mailboxes
      </p>
      {summary.lastCheck && (
        <small>
          Last check {new Date(summary.lastCheck).toLocaleString()}.{" "}
        </small>
      )}
      {summary.nextCheck && (
        <small>
          Next check {new Date(summary.nextCheck).toLocaleString()}.
        </small>
      )}
    </section>
  );
}

function formatRuleUsage(
  overview: Overview,
  rule: Rule,
  meter: "incoming" | "requests",
) {
  const usage = overview.usage.find(
    (row) => row.rule_id === rule.id && row.meter === meter,
  );
  const limits = rule.payload.limits as Record<string, number>;
  return (["hour", "day", "week"] as const)
    .map(
      (unit) =>
        (usage?.[`used_${unit}`] ?? 0) + "/" + limits[unit] + " per " + unit,
    )
    .join(" · ");
}
