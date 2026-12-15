import { AutomationView } from "./automation.js";
import { draftAttachmentLimitBytes, draftAttachmentLimitMiB } from "../server/draft-attachment-limits.js";
import React, { useState, useEffect, useCallback, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  Mail,
  Inbox,
  Radio,
  FileCheck,
  Plug,
  Settings,
  Users,
  Activity,
  Search,
  Plus,
  ArrowUpRight,
  ArrowLeft,
  ChevronRight,
  Check,
  CheckCheck,
  Clock,
  ShieldCheck,
  LogOut,
  X,
  Paperclip,
  Send,
  RefreshCw,
  Pause,
  Play,
  Trash2,
  Menu,
  Sparkles,
  AlertCircle,
  Info,
} from "lucide-react";
import "./style.css";
let csrf = "";
const microsoftErrors: Record<string, string> = {
  expired: "Microsoft sign-in expired. Open Connect mailbox and try again.",
  cancelled: "Microsoft sign-in was cancelled or permission was declined.",
  imap: "Microsoft could not open this mailbox. Enable IMAP in Outlook.com and sign in with the email address you entered.",
  smtp: "Microsoft could not verify outgoing mail for this address. Try connecting again with the account’s primary email address.",
  duplicate: "This email address is already connected using another provider.",
  limit: "This workspace has reached its mailbox limit.",
  failed: "Microsoft sign-in could not finish. Try connecting again.",
};
async function api(path: string, method = "GET", body?: any) {
  const r = await fetch("/api" + path, {
    method,
    headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "Request failed.");
  return d;
}
const stamp = (v: string) =>
  new Date(v).toLocaleString("en-AU", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
const shortTime = (v: string) =>
  new Date(v).toLocaleTimeString("en-AU", {
    hour: "numeric",
    minute: "2-digit",
  });
const split = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const initials = (s: string) => s.slice(0, 2).toUpperCase();
const queueStatus = (d: any) => d.queue_status === "Approved" ? "Queued" : d.status;
const queueStatuses = [
  "Needs review", "Approved", "Queued", "Sending",
  "Accepted by mail server", "Failed", "Delivery uncertain",
];
type BulkResult = { id: string; label: string; message: string; failed: boolean; executionId?: string };
type TrashPreview = { ruleId: string; version: number; destination: string | null; mailbox: string };

async function queueExactTrash(id: string, preview: TrashPreview) {
  const { ruleId, version, destination } = preview;
  const result = await api("/automation/" + ruleId + "/trash-execute", "POST", {
    ids: [id], version, destination, confirmed: true, approveExact: true, runNow: true,
  });
  const outcome = result.results?.[0];
  if (!outcome?.execution_id || !["pending", "running", "moved_to_trash"].includes(outcome.status))
    throw new Error(outcome?.reason?.replaceAll("_", " ") || result.reason?.replaceAll("_", " ") ||
      "The move to Trash could not be verified. Check the provider’s Trash before retrying.");
  return outcome;
}

async function applyBulk<T extends { id: string }>(
  items: T[],
  label: (item: T) => string,
  action: (item: T) => Promise<string | { message: string; executionId: string }>,
) {
  const results: BulkResult[] = [];
  for (const item of items) {
    try {
      const outcome = await action(item);
      results.push({
        id: item.id, label: label(item), failed: false,
        ...(typeof outcome === "string" ? { message: outcome } : outcome),
      });
    } catch (error) {
      results.push({ id: item.id, label: label(item), message: error instanceof Error ? error.message : "Request failed.", failed: true });
    }
  }
  return results;
}

function useBulkSelection() {
  const [ids, setIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<BulkResult[]>([]);
  const toggle = (id: string) => setIds(previous =>
    previous.includes(id) ? previous.filter(value => value !== id) : [...previous, id],
  );
  const complete = (outcomes: BulkResult[]) => {
    setResults(outcomes);
    const succeeded = new Set(outcomes.filter(result => !result.failed).map(result => result.id));
    setIds(previous => previous.filter(id => !succeeded.has(id)));
  };
  return { ids, setIds, busy, setBusy, results, toggle, complete };
}

function BulkToolbar({ ids, selection, disabled, action }: {
  ids: string[];
  selection: ReturnType<typeof useBulkSelection>;
  disabled?: boolean;
  action: React.ReactNode;
}) {
  const count = ids.filter(id => selection.ids.includes(id)).length;
  const all = ids.length > 0 && count === ids.length;
  if (!ids.length) return null;
  return (
    <div className="bulk-toolbar">
      <label>
        <input type="checkbox" checked={all}
          ref={input => { if (input) input.indeterminate = count > 0 && !all; }}
          disabled={disabled || selection.busy}
          onChange={() => selection.setIds(all ? [] : ids)} />
        Select all on this page
      </label>
      <span aria-live="polite">{count} selected</span>
      {action}
    </div>
  );
}

function BulkResults({ results }: { results: BulkResult[] }) {
  if (!results.length) return null;
  const failed = results.filter(result => result.failed).length;
  const pending = results.filter(result => result.executionId).length;
  return (
    <details className="bulk-results" open={failed > 0 || pending > 0 || undefined}>
      <summary aria-live="polite">{results.length - failed - pending} succeeded · {failed} failed{pending > 0 && ` · ${pending} pending`}</summary>
      <ul>
        {results.map(result => <li key={result.id}><strong>{result.label}</strong> · {result.message}</li>)}
      </ul>
    </details>
  );
}
type Composer = {
  mailboxId: string;
  messageId?: string;
  to?: string;
  cc?: string;
  subject?: string;
  body?: string;
};
type MessageFields = { to: string; cc: string; bcc: string; subject: string; body: string };
const signature = (box: any) => box?.settings?.signature ? "\n\n" + box.settings.signature : "";
const addressLists = (content: MessageFields) => ({
  to: split(content.to),
  cc: split(content.cc),
  bcc: split(content.bcc),
});
function App() {
  const [cfg, setCfg] = useState<any>(null),
    [me, setMe] = useState<any>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [view, setView] = useState("inbox"),
    [inboxMailbox, setInboxMailbox] = useState(""),
    [boxes, setBoxes] = useState<any[]>([]),
    [drafts, setDrafts] = useState<any[]>([]),
    [alerts, setAlerts] = useState<any[]>([]),
    [wid, setWid] = useState(""),
    [connect, setConnect] = useState(false),
    [draft, setDraft] = useState<any>(null),
    [composer, setComposer] = useState<Composer | null>(null),
    [draftStatus, setDraftStatus] = useState(""),
    [mobile, setMobile] = useState(false);
  const [folderRequest, setFolderRequest] = useState<any>(null);
  const params = new URLSearchParams(location.search);
  const refresh = useCallback(async () => {
    const [b, d, a] = await Promise.all([
      api("/mailboxes"),
      api("/drafts"),
      api("/alerts"),
    ]);
    setBoxes(b);
    setDrafts(d);
    setAlerts(a);
  }, []);
  const login = useCallback(async () => {
    const user = await api("/me");
    csrf = user.csrf;
    setMe(user);
    setWid(user.workspaces[0]?.id || "");
    await refresh();
  }, [refresh]);
  useEffect(() => {
    const url = new URL(location.href);
    const google = url.searchParams.get("google");
    if (google) {
      const messages: Record<string, string> = {
        expired: "This Google sign-in request expired. Please start again.",
        cancelled: "Google sign-in was cancelled.",
        existing: "This email already has a CMM account. Sign in and link Google in Settings.",
        conflict: "This CMM or Google account is already linked to a different account.",
        verify_email: "Create a CMM account and verify your email first. Then link Google in Settings.",
        capacity: "Registration capacity reached.",
      };
      if (google === "linked") {
        setView("settings");
        setNotice("Google sign-in linked.");
      } else {
        setError(Object.hasOwn(messages, google) ? messages[google] : "Google sign-in failed. Please try again.");
      }
      url.searchParams.delete("google");
      history.replaceState(history.state, "", url);
    }
    api("/config")
      .then(setCfg)
      .catch((e) => setError(e.message));
    login()
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [login]);
  const run = useCallback(async (fn: () => Promise<void>) => {
    setError("");
    try {
      await fn();
    } catch (e: any) {
      setError(e.message);
    }
  }, []);
  useEffect(() => {
    if (!me) return;
    const did = new URLSearchParams(location.search).get("draft");
    if (did) void run(async () => setDraft(await api("/drafts/" + did)));
    const linked = new URLSearchParams(location.search);
    const folderId = linked.get("folderRequest");
    if (folderId && /^[a-f0-9]{64}$/.test(folderId)) void run(async () => {
      setFolderRequest(await api("/folder-requests/" + folderId));
      linked.delete("folderRequest");
      history.replaceState(null, "", location.pathname + (linked.size ? "?" + linked : ""));
    });
    const microsoft = linked.get("microsoft");
    if (microsoft) {
      const workspaceId = linked.get("workspace");
      if (me.workspaces.some((w: any) => w.id === workspaceId)) setWid(workspaceId!);
      setView("mailboxes");
      if (microsoft === "connected") setNotice("Microsoft mailbox connected. Use Check Now to import email.");
      else setError(Object.hasOwn(microsoftErrors, microsoft) ? microsoftErrors[microsoft] : microsoftErrors.failed);
      linked.delete("microsoft");
      linked.delete("workspace");
      const search = linked.toString();
      history.replaceState(null, "", location.pathname + (search ? "?" + search : "") + location.hash);
    }
    if (linked.has("automation") && me.workspaces.some((w: any) => w.id === linked.get("workspace"))) {
      setWid(linked.get("workspace")!);
      setView("automation");
    }
  }, [me]);
  useEffect(() => {
    if (!me) return;
    const timer = setInterval(() => {
      void refresh().catch(() => {});
    }, 10000);
    return () => clearInterval(timer);
  }, [me, refresh]);
  const work = me?.workspaces.find((w: any) => w.id === wid),
    workspaceBoxes = boxes.filter((b) => b.workspace_id === wid);
  const allowed = new Set(workspaceBoxes.map((b) => b.id));
  const workspaceDrafts = drafts.filter((d) => allowed.has(d.mailbox_id)),
    workspaceAlerts = alerts.filter((a) => allowed.has(a.mailbox_id));
  const filteredDrafts = workspaceDrafts.filter((d) => !draftStatus || queueStatus(d) === draftStatus);
  const sendBoxes = workspaceBoxes.filter((b) => b.can_send);
  const startCompose = (mailboxId = "") =>
    setComposer({ mailboxId: sendBoxes.find((b) => b.id === mailboxId)?.id ?? "" });
  const openDraft = async (d: any) => setDraft(await api("/drafts/" + d.id));
  if (loading)
    return (
      <div className="splash">
        <Mail size={36} />
        <p>Opening your workspace…</p>
      </div>
    );
  if (!me) return <Auth cfg={cfg} onLogin={login} error={error} run={run} />;
  return (
    <div className="shell">
      <aside className={"sidebar " + (mobile ? "open" : "")}>
        <a className="brand" href="/">
          <span className="brand-mark">
            <Mail size={23} />
          </span>
          <span>
            Click<span className="brand-light"> Mail Monitor</span>
          </span>
        </a>
        <div className="workspace-switch">
          <span className="workspace-icon">{initials(work?.name || "WS")}</span>
          <select
            aria-label="Workspace"
            value={wid}
            onChange={(e) => setWid(e.target.value)}
          >
            {me.workspaces.map((w: any) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>
        <p className="nav-label">YOUR WORKSPACE</p>
        <nav>
          {[
            ["inbox", "Inbox", Inbox],
            ["drafts", "Review queue", FileCheck],
            ["monitoring", "Monitoring", Radio],
            ["automation", "Automation & Permissions", ShieldCheck],
            ["mailboxes", "Mailboxes", Plug],
            ["members", "Team", Users],
            ["activity", "Activity", Activity],
            ["settings", "Settings", Settings],
            ["about", "About", Info],
          ].map(([key, label, Icon]: any) => (
            <button
              className={view === key ? "active" : ""}
              key={key}
              onClick={() => {
                if (key === "inbox") setInboxMailbox("");
                setView(key);
                setMobile(false);
              }}
            >
              <Icon size={19} />
              <span>{label}</span>
              {key === "drafts" &&
                workspaceDrafts.filter((d) => d.status === "Needs review")
                  .length > 0 && (
                  <b>
                    {
                      workspaceDrafts.filter((d) => d.status === "Needs review")
                        .length
                    }
                  </b>
                )}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="approval-note">
            <ShieldCheck size={22} />
            <strong>You have the final say.</strong>
            <p>Every reply is reviewed and approved by you.</p>
          </div>
          <button
            className="profile"
            onClick={() =>
              void run(async () => {
                await api("/auth/logout", "POST", {});
                setMe(null);
                csrf = "";
              })
            }
          >
            <span className="avatar">{initials(me.user.name)}</span>
            <span>
              <strong>{me.user.name}</strong>
              <small>Sign out</small>
            </span>
            <LogOut size={17} />
          </button>
        </div>
      </aside>
      <main>
        <header className="topbar">
          <button
            className="mobile-menu icon-btn"
            aria-label="Open navigation"
            onClick={() => setMobile(!mobile)}
          >
            <Menu />
          </button>
          <div className="breadcrumb">
            Workspace <ChevronRight size={14} />{" "}
            <strong>
              {
                (
                  {
                    inbox: "Inbox",
                    drafts: "Review queue",
                    monitoring: "Monitoring",
                    automation: "Automation & Permissions",
                    mailboxes: "Mailboxes",
                    members: "Team",
                    activity: "Activity",
                    settings: "Settings",
                    about: "About",
                  } as any
                )[view]
              }
            </strong>
          </div>
          <div className="top-status">
            <span className="status-dot" />
            {cfg?.demo ? "Demo workspace" : "Your connected workspace"}
          </div>
        </header>
        {cfg?.demo && (
          <div className="demo-banner">
            <Sparkles size={15} />
            <span>
              <strong>A little room to explore.</strong> This workspace uses
              synthetic messages. No real emails are connected or sent.
            </span>
            <span className="pill">DEMO</span>
          </div>
        )}
        <div className="content">
          {error && (
            <div role="alert" className="alert error">
              <AlertCircle size={18} />
              {error}
              <button aria-label="Dismiss error" onClick={() => setError("")}>
                <X size={16} />
              </button>
            </div>
          )}
          {notice && (
            <div role="status" className="alert success">
              <Check size={18} />
              {notice}
              <button aria-label="Dismiss notice" onClick={() => setNotice("")}>
                <X size={16} />
              </button>
            </div>
          )}
          {params.get("oauth") && (
            <OAuthConsent token={params.get("oauth")!} run={run} />
          )}{" "}
          {params.get("action") === "invite" && (
            <div className="panel">
              <h3>Join your team</h3>
              <p>
                Accept this invitation using the email address it was sent to.
              </p>
              <button
                className="primary"
                onClick={() =>
                  void run(async () => {
                    await api("/invitations/accept", "POST", {
                      token: params.get("token"),
                    });
                    history.replaceState({}, "", "/");
                    await login();
                    setNotice("Workspace invitation accepted.");
                  })
                }
              >
                Accept invitation
              </button>
            </div>
          )}
          {view === "inbox" && (
            <>
              <InboxView
                key={wid + ":" + inboxMailbox}
                onRefresh={refresh}
                wid={wid}
                boxes={workspaceBoxes}
                initialMailboxId={workspaceBoxes.some((b) => b.id === inboxMailbox) ? inboxMailbox : ""}
                cfg={cfg}
                owner={work?.role === "owner"}
                canDelete={work?.role === "owner" || work?.role === "administrator"}
                run={run}
                onCompose={startCompose}
                onReply={setComposer}
                onConnect={() => setConnect(true)}
                queueCount={
                  workspaceDrafts.filter((d) => d.status === "Needs review")
                    .length
                }
                onQueue={() => setView("drafts")}
                onMailboxes={() => setView("mailboxes")}
                alertCount={
                  work?.settings.notifications === false
                    ? 0
                    : workspaceAlerts.filter((a) => !a.seen).length
                }
              />
            </>
          )}
          {view === "drafts" && (
            <>
              <PageTitle
                eyebrow="YOU’RE IN CONTROL"
                title="A thoughtful second look."
                text="Review the details. Make it yours. Send when you’re ready."
                action={sendBoxes.length > 0 && <button className="primary" onClick={() => startCompose()}>
                  <Plus size={17} /> Compose email
                </button>}
              />
              <div className="panel">
                <div className="panel-heading">
                  <h3>
                    Emails{" "}
                    <span className="count">{filteredDrafts.length}</span>
                  </h3>
                  <Field label="Email status">
                    <select value={draftStatus} onChange={(e) => setDraftStatus(e.target.value)}>
                      <option value="">All statuses</option>
                      {queueStatuses.map((status) => <option key={status}>{status}</option>)}
                    </select>
                  </Field>
                </div>
                <DraftRows key={JSON.stringify([wid, draftStatus])}
                  drafts={filteredDrafts} filtered={Boolean(draftStatus)}
                  outreachWorkspaceId={work?.role === "owner" ? wid : undefined}
                  sendBoxes={sendBoxes} open={d => void run(() => openDraft(d))}
                  refresh={() => run(refresh)} />
              </div>
            </>
          )}
          {view === "automation" && (
            <AutomationView key={wid} workspaceId={wid} boxes={workspaceBoxes} owner={work?.role === "owner"} api={api} run={run}
              initialMailboxId={params.get("mailbox") ?? undefined}
              initialRuleId={params.get("automation") ?? undefined} />
          )}
          {view === "monitoring" && (
            <Monitoring
              boxes={workspaceBoxes}
              alerts={workspaceAlerts}
              run={run}
              refresh={refresh}
            />
          )}
          {view === "mailboxes" && (
            <>
              <PageTitle
                eyebrow="KEEP YOUR EMAIL WHERE IT IS"
                title="All your mail. One place."
                text="Connect your existing mailboxes securely, without moving your email."
                action={
                  <button className="primary" onClick={() => setConnect(true)}>
                    <Plus size={17} />
                    Connect mailbox
                  </button>
                }
              />
              <div className="mailbox-grid">
                {workspaceBoxes.map((b) => (
                  <MailboxCard
                    key={b.id}
                    b={b}
                    run={run}
                    refresh={refresh}
                    canManage={work?.role !== "member"}
                    onOpenInbox={() => {
                      setInboxMailbox(b.id);
                      setView("inbox");
                    }}
                  />
                ))}
                {!workspaceBoxes.length && (
                  <Empty
                    title="Your first connection starts here"
                    text="Use the secure mail settings supplied by your hosting provider."
                  />
                )}
              </div>
              <div className="quiet-info">
                <ShieldCheck size={20} />
                <p>
                  Mailbox credentials are encrypted at rest. Connection tests
                  check authentication without sending a message.
                </p>
              </div>
            </>
          )}
          {view === "members" && (
            <Team
              wid={wid}
              role={work?.role}
              boxes={workspaceBoxes}
              run={run}
              setNotice={setNotice}
            />
          )}
          {view === "settings" && (
            <>
              {cfg?.googleEnabled && (
                <section className="panel">
                  <h2>Google sign-in</h2>
                  {me.googleLinked ? (
                    <p>Google sign-in is linked to your CMM account.</p>
                  ) : (
                    <button
                      className="secondary"
                      onClick={() => void run(async () => {
                        const { url } = await api("/auth/google/link", "POST", {});
                        location.assign(url);
                      })}
                    >
                      Link Google account
                    </button>
                  )}
                </section>
              )}
              <SettingsView
                work={work}
                boxes={workspaceBoxes}
                run={run}
                onSaved={async () => {
                  await login();
                  setNotice("Settings saved.");
                }}
                cfg={cfg}
              />
            </>
          )}
          {view === "activity" && (
            <ActivityView wid={wid} role={work?.role} run={run} />
          )}
          {view === "about" && (
            <>
              <PageTitle
                eyebrow="ABOUT CLICK MAIL MONITOR"
                title="Your email, connected to ChatGPT."
                text="Click Mail Monitor brings your existing mailboxes into one workspace so you can find messages, monitor new mail and prepare replies."
              />
              <div className="about-grid">
                <section className="panel">
                  <Mail size={24} />
                  <h2>Keep your existing email account</h2>
                  <p>Connect compatible IMAP mailboxes, including accounts from your web host or business domain. Your email stays with your provider; Click Mail Monitor imports messages for reading and searching.</p>
                </section>
                <section className="panel">
                  <Search size={24} />
                  <h2>Read and search with ChatGPT</h2>
                  <p>Once you connect the Click Mail Monitor app in ChatGPT, you can ask it to find imported emails, read a message, summarise a conversation or help draft a reply.</p>
                  <p className="muted">Try: “Find emails about my booking” or “Summarise my latest emails.”</p>
                </section>
                <section className="panel">
                  <Radio size={24} />
                  <h2>Monitor incoming messages</h2>
                  <p>Scheduled checks import new messages from enabled mailboxes. Monitoring rules can flag matching messages for your attention. See Mailboxes for the last and next scheduled check, or pause a mailbox when needed.</p>
                  <p className="muted">Use Check Now on a mailbox to check for new email immediately. Scheduled checks continue automatically.</p>
                </section>
                <section className="panel">
                  <ShieldCheck size={24} />
                  <h2>You approve replies</h2>
                  <p>Draft replies go to the Review queue, where you can check and edit them before approving a send. Connecting a mailbox or testing its connection does not send an email.</p>
                  <p className="muted">Mailbox credentials are encrypted at rest. Team access is controlled through workspace roles.</p>
                </section>
              </div>
              <section className="panel about-help">
                <h2>Getting started</h2>
                <ol>
                  <li>Open Mailboxes and connect your account using the secure settings from your email provider.</li>
                  <li>Use Test connection to check incoming mail (IMAP) and outgoing mail (SMTP) authentication. The results appear beneath the button.</li>
                  <li>Wait for the scheduled import, then open Inbox or ask ChatGPT to search your messages.</li>
                </ol>
                <p className="muted">Test connection checks your login only; it does not import messages. Older messages outside your mailbox’s initial import window will not appear in search.</p>
              </section>
            </>
          )}
        </div>
        <footer>
          Click Mail Monitor <span>Considered replies. Connected inboxes.</span>
        </footer>
      </main>
      {connect && (
        <ConnectModal
          wid={wid}
          cfg={cfg}
          onClose={() => setConnect(false)}
          onSave={async () => {
            setConnect(false);
            await refresh();
            setView("mailboxes");
            setNotice(
              "Mailbox saved. Test the connection to verify your settings.",
            );
          }}
          run={run}
        />
      )}{" "}
      {folderRequest && <Modal title="Review folder" subtitle={folderRequest.mailbox} onClose={() => setFolderRequest(null)}>
        <p>{folderRequest.path ? "Confirmed folder" : "New folder"} · <strong>{folderRequest.path || folderRequest.name}</strong></p>
        <div className="modal-actions">
          <button onClick={() => setFolderRequest(null)}>Close</button>
          {!folderRequest.path && <button className="primary" onClick={() => void run(async () => {
            setFolderRequest(await api("/folder-requests/" + folderRequest.requestId + "/approve", "POST", {}));
          })}>Approve and create folder</button>}
        </div>
      </Modal>}
      {composer && (
        <ComposeModal
          initial={composer}
          boxes={sendBoxes}
          onClose={() => setComposer(null)}
          onSaved={(saved: any) => {
            setComposer(null);
            setDraft(saved);
            void run(refresh);
          }}
        />
      )}
      {draft && (
        <DraftModal
          draft={draft}
          boxes={boxes}
          run={run}
          onClose={() => setDraft(null)}
          onRefresh={refresh}
          onChange={setDraft}
          cfg={cfg}
        />
      )}
    </div>
  );
}
function PageTitle({ eyebrow, title, text, action }: any) {
  return (
    <div className="page-title">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
        <p>{text}</p>
      </div>
      {action}
    </div>
  );
}
function Empty({ title, text }: any) {
  return (
    <div className="empty">
      <Mail size={32} />
      <h3>{title}</h3>
      <p>{text}</p>
    </div>
  );
}
function Badge({ text }: any) {
  return (
    <span
      className={
        "badge " +
        (/Connected|Accepted|Approved/.test(text)
          ? "good"
          : /Failed|uncertain/.test(text)
            ? "bad"
            : "")
      }
    >
      {text}
    </span>
  );
}
function Field({ label, children }: any) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
function Auth({ cfg, onLogin, error, run }: any) {
  const params = new URLSearchParams(location.search);
  const [mode, setMode] = useState(
      params.get("action") === "reset"
        ? "reset"
        : params.get("action") === "verify"
          ? "verify"
          : "login",
    ),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [showPassword, setShowPassword] = useState(false);
  const changeMode = (next: string) => {
    setShowPassword(false);
    setMessage("");
    setMode(next);
  };
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true);
    await run(async () => {
      if (mode === "login") {
        await api("/auth/login", "POST", data);
        await onLogin();
      } else {
        const r = await api("/auth/" + mode, "POST", {
          ...data,
          token: params.get("token"),
        });
        if (mode === "reset") {
          const url = new URL(location.href);
          url.searchParams.delete("action");
          url.searchParams.delete("token");
          history.replaceState(history.state, "", url);
          changeMode("login");
        }
        setMessage(r.message);
      }
    });
    setBusy(false);
  };
  return (
    <div className="auth-layout">
      <section className="auth-story">
        <div className="brand">
          <span className="brand-mark">
            <Mail />
          </span>
          Click Mail Monitor
        </div>
        <div>
          <p className="eyebrow">YOUR INBOX, IN HAND</p>
          <h1>
            More connected.
            <br />
            Less complicated.
          </h1>
          <p>
            A calm place to read, monitor and respond to your email. Your
            hosting stays the same. You stay in control.
          </p>
          <div className="auth-feature">
            <ShieldCheck />
            Your approval. Every reply.
          </div>
          <div className="auth-feature">
            <Radio />
            Monitoring that keeps working.
          </div>
          <div className="auth-feature">
            <Plug />
            Your existing mailboxes, connected.
          </div>
        </div>
        <small>Built for thoughtful work.</small>
      </section>
      <section className="auth-form">
        <div>
          <p className="eyebrow">WELCOME TO YOUR WORKSPACE</p>
          <h2>
            {
              (
                {
                  login: "Good to see you.",
                  register: "Make room for better email.",
                  forgot: "Let’s get you back in.",
                  reset: "A fresh start.",
                  verify: "Verify your email.",
                  resend: "Request a new link.",
                } as any
              )[mode]
            }
          </h2>
          <p className="muted">
            {mode === "login"
              ? "Sign in to bring your inboxes together."
              : mode === "forgot"
                ? "Enter your account email to request a password reset link."
                : mode === "reset"
                  ? "Choose a new password for your account."
                  : "Follow the steps below to continue."}
          </p>
          {error && (
            <div className="alert error" role="alert">
              {error}
            </div>
          )}
          {message && (
            <div className="alert success" role="status">
              {message}
            </div>
          )}
          <form onSubmit={submit}>
            {mode === "register" && (
              <>
                <Field label="Your name">
                  <input name="name" required autoComplete="name" />
                </Field>
                <Field label="Workspace name">
                  <input name="workspace" required />
                </Field>
              </>
            )}
            {!["reset", "verify"].includes(mode) && (
              <Field label="Email address">
                <input
                  type="email"
                  name="email"
                  required
                  autoComplete="email"
                />
              </Field>
            )}
            {["login", "register", "reset"].includes(mode) && (
              <div className="field" key={mode}>
                <label htmlFor="auth-password">
                  {mode === "reset" ? "New password" : "Password"}
                </label>
                <div className="auth-password">
                  <input
                    id="auth-password"
                    type={showPassword ? "text" : "password"}
                    name="password"
                    required
                    minLength={mode === "login" ? 1 : 12}
                    autoComplete={
                      mode === "login" ? "current-password" : "new-password"
                    }
                  />
                  <button
                    type="button"
                    className="secondary"
                    aria-controls="auth-password"
                    onClick={() => setShowPassword((visible) => !visible)}
                  >
                    {showPassword ? "Hide password" : "Show password"}
                  </button>
                </div>
                {mode !== "login" && <small>At least 12 characters.</small>}
              </div>
            )}
            <button className="primary wide" disabled={busy}>
              {busy
                ? "Please wait…"
                : mode === "login"
                  ? "Sign in"
                  : mode === "verify"
                    ? "Verify email"
                    : mode === "forgot"
                      ? "Send reset link"
                      : mode === "reset"
                        ? "Reset password"
                        : "Continue"}
              <ArrowUpRight size={18} />
            </button>
          </form>
          {cfg?.googleEnabled && ["login", "register"].includes(mode) && (
            <button
              className="secondary wide auth-google"
              disabled={busy}
              onClick={() => {
                const google = new URL("/api/auth/google/start", location.origin);
                const pending = params.get("oauth");
                if (pending) google.searchParams.set("oauth", pending);
                location.assign(google);
              }}
            >
              Sign in with Google
            </button>
          )}
          <div className="auth-links">
            <button
              disabled={busy}
              onClick={() => changeMode(mode === "login" ? "register" : "login")}
            >
              {mode === "login" ? "Create an account" : "Back to sign in"}
            </button>
            {mode !== "forgot" && (
              <button disabled={busy} onClick={() => changeMode("forgot")}>
                Forgot password?
              </button>
            )}
            <button disabled={busy} onClick={() => changeMode("resend")}>
              Resend verification
            </button>
          </div>
          {cfg?.demo && (
            <div className="demo-login">
              <strong>Take a look around</strong>
              <p>
                Explore a working demo with synthetic emails. No real mail is
                sent.
              </p>
              <button
                className="secondary wide"
                onClick={() =>
                  void run(async () => {
                    await api("/auth/login", "POST", {
                      email: "demo@example.invalid",
                      password: "Demo-mail-only-2026",
                    });
                    await onLogin();
                  })
                }
              >
                Open demo workspace <ArrowUpRight size={17} />
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
function DraftRows({ drafts, filtered, sendBoxes, open, refresh, outreachWorkspaceId }: {
  drafts: any[];
  filtered: boolean;
  sendBoxes: any[];
  open: (draft: any) => void;
  refresh: () => Promise<unknown>;
  outreachWorkspaceId?: string;
}) {
  const bulk = useBulkSelection();
  const eligible = new Set(drafts.filter(d =>
    ["Needs review", "Failed"].includes(queueStatus(d)) &&
    sendBoxes.some(b => b.id === d.mailbox_id),
  ).map(d => d.id + ":" + d.version));
  const picked = drafts
    .map(draft => ({ id: draft.id + ":" + draft.version, draft }))
    .filter(item => eligible.has(item.id) && bulk.ids.includes(item.id));
  const [sendConfirmation, setSendConfirmation] = useState<typeof picked | null>(null);
  const [sending, setSending] = useState(false);
  const [outreach, setOutreach] = useState(false);
  const [checks, setChecks] = useState({ sender: false, history: false });
  const [consent, setConsent] = useState<Record<string, string>>({});
  const [outreachError, setOutreachError] = useState("");
  const [showOptOut, setShowOptOut] = useState(false);
  const [optOutAddress, setOptOutAddress] = useState("");
  const [optOutStatus, setOptOutStatus] = useState("");
  const [savingOptOut, setSavingOptOut] = useState(false);

  async function saveOptOut() {
    setSavingOptOut(true);
    setOptOutStatus("");
    try {
      const result = await api("/workspaces/" + outreachWorkspaceId + "/outreach/opt-outs", "POST", { recipient: optOutAddress });
      setOptOutStatus(result.recipient + " added to the workspace do-not-contact list.");
      setOptOutAddress("");
    } catch (error) {
      setOptOutStatus(error instanceof Error ? error.message : "Could not record the opt-out.");
    } finally {
      setSavingOptOut(false);
    }
  }

  function reviewSend(asOutreach: boolean) {
    setOutreach(asOutreach);
    setChecks({ sender: false, history: false });
    setConsent({});
    setOutreachError("");
    setSendConfirmation(picked);
  }

  async function sendOutreach() {
    if (!outreachWorkspaceId || !sendConfirmation || bulk.busy) return;
    bulk.setBusy(true);
    setSending(true);
    setOutreachError("");
    try {
      const { confirmations } = await api("/outreach/approve", "POST", {
        workspaceId: outreachWorkspaceId,
        verifiedSenderAndUnsubscribe: checks.sender,
        checkedOptOutsAndCorrespondence: checks.history,
        drafts: sendConfirmation.map(({ id, draft }) => ({
          id: draft.id, version: draft.version, consentReference: consent[id],
        })),
      });
      const byDraft = new Map<string, any>(confirmations.map((receipt: any) => [receipt.draftId, receipt]));
      bulk.complete(await applyBulk(sendConfirmation, ({ draft }) => draft.content.subject || "(No subject)", async ({ draft }) => {
        const receipt = byDraft.get(draft.id);
        if (receipt?.queued) return "Approved for outreach and queued";
        if (receipt?.state === "smtp_accepted") return "Accepted by mail server";
        if (receipt?.state === "processing") return "Sending";
        if (receipt?.state === "simulated") return "Simulated send completed";
        throw new Error(receipt?.reason || "Check the send receipt in the Review queue.");
      }));
      setSendConfirmation(null);
      await refresh();
    } catch (error) {
      setOutreachError(error instanceof Error ? error.message : "Could not approve outreach.");
    } finally {
      bulk.setBusy(false);
      setSending(false);
    }
  }
  async function approveSelected() {
    const items = sendConfirmation;
    if (!items?.length || bulk.busy) return;
    setSending(true);
    bulk.setBusy(true);
    try {
      bulk.complete(await applyBulk(items, ({ draft }) => draft.content.subject || "(No subject)", async ({ draft }) => {
        const result = await api("/drafts/" + draft.id + "/approve", "POST", { version: draft.version, execute: true });
        if (result.queued) return "Approved and queued for sending";
        if (result.state === "simulated") return "Simulated send completed";
        if (result.state === "processing") return "Sending";
        if (result.state === "smtp_accepted") return "Accepted by mail server";
        if (result.executionId) throw new Error(result.reason || result.status || "Check the existing send in the Review queue.");
        throw new Error("The server did not confirm a queued send.");
      }));
      setSendConfirmation(null);
      await refresh();
    } finally {
      bulk.setBusy(false);
      setSending(false);
    }
  }
  return (
    <>
      <BulkToolbar ids={[...eligible]} selection={bulk} action={
        <>
          <button className="primary" disabled={!picked.length || bulk.busy} onClick={() => reviewSend(false)}>
            <Send size={16} /> Approve and send selected
          </button>
          {outreachWorkspaceId && <button className="secondary" disabled={!picked.length || picked.length > 25 || bulk.busy} onClick={() => reviewSend(true)}>
            Review outreach batch
          </button>}
        </>
      } />
      {outreachWorkspaceId && <button className="secondary" onClick={() => { setOptOutStatus(""); setShowOptOut(true); }}>Record outreach opt-out</button>}
      {showOptOut && <Modal title="Record outreach opt-out" onClose={() => { if (!savingOptOut) setShowOptOut(false); }}>
        <form onSubmit={(event) => { event.preventDefault(); void saveOptOut(); }}>
          <Field label="Email address">
            <input type="email" value={optOutAddress} onChange={(event) => setOptOutAddress(event.target.value)}
              required maxLength={254} disabled={savingOptOut} />
          </Field>
          <p role="status">{optOutStatus}</p>
          <button className="primary" disabled={savingOptOut}>Add to do-not-contact list</button>
        </form>
      </Modal>}
      <BulkResults results={bulk.results} />
      {sendConfirmation && <Modal
        title={outreach ? "Review outreach batch" : `Approve and send ${sendConfirmation.length} ${sendConfirmation.length === 1 ? "draft" : "drafts"}?`}
        subtitle={outreach ? "Review each message and record consent for every recipient in the draft." : "Check the recipients below. Confirming queues these exact draft versions for sending."}
        onClose={() => { if (!bulk.busy) setSendConfirmation(null); }}
        wide
      >
        <ul className="bulk-send-list">
          {sendConfirmation.map(({ id, draft }) => (
            <li key={id}>
              <strong>{draft.content.subject || "(No subject)"}</strong>
              <div>From {draft.email}{sendBoxes.some(box => box.id === draft.mailbox_id && box.demo) && " · Simulated send"}</div>
              <div>To {draft.content.to.join(", ")}</div>
              {draft.content.cc?.length > 0 && <div>Cc {draft.content.cc.join(", ")}</div>}
              {draft.content.bcc?.length > 0 && <div>Bcc {draft.content.bcc.join(", ")}</div>}
              {draft.content.attachments?.length > 0 && <div>
                Attachments {draft.content.attachments.map((attachment: { filename: string }) => attachment.filename).join(", ")}
              </div>}
              {!draft.content.attachments?.length && <div>Attachments · None</div>}
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{draft.content.body}</div>
              {outreach && <>
                <Field label="Recipient consent evidence reference">
                  <input maxLength={2000} value={consent[id] ?? ""} disabled={bulk.busy}
                    onChange={event => setConsent({ ...consent, [id]: event.target.value })} />
                </Field>
              </>}
            </li>
          ))}
        </ul>
        {outreach && <>
          <label><input type="checkbox" checked={checks.sender} disabled={bulk.busy}
            onChange={event => setChecks({ ...checks, sender: event.target.checked })} />
            I verified the sender identity, contact details, and working unsubscribe instructions in every message.
          </label>
          <label><input type="checkbox" checked={checks.history} disabled={bulk.busy}
            onChange={event => setChecks({ ...checks, history: event.target.checked })} />
            I checked current opt-outs and prior correspondence, including records outside CMM.
          </label>
          {outreachError && <p role="alert">{outreachError}</p>}
        </>}
        <div className="modal-actions">
          <button className="secondary" disabled={bulk.busy} onClick={() => setSendConfirmation(null)}>Cancel</button>
          <button className="primary" disabled={bulk.busy || (outreach && (
            !checks.sender || !checks.history || sendConfirmation.some(({ id }) => !consent[id]?.trim())
          ))} onClick={() => void (outreach ? sendOutreach() : approveSelected())}>
            <Send size={16} /> {sending ? "Queuing…" : "Approve and send"}
          </button>
        </div>
      </Modal>}
      {drafts.map(d => {
        const key = d.id + ":" + d.version;
        const subject = d.content.subject || "(No subject)";
        return (
          <div className="bulk-row" key={d.id}>
            {eligible.has(key) && <input type="checkbox" aria-label={"Select draft " + subject}
              checked={bulk.ids.includes(key)} disabled={bulk.busy} onChange={() => bulk.toggle(key)} />}
            <button className="draft-row" disabled={bulk.busy} onClick={() => open(d)}>
              <span className="round-icon"><FileCheck size={21} /></span>
              <span className="grow">
                <strong>{subject}</strong>
                <small>{d.email} → {d.content.to.join(", ")}</small>
                <p>{d.content.body.slice(0, 120)}</p>
                {d.result && <small>{d.result}</small>}
              </span>
              <Badge text={queueStatus(d)} />
              <ChevronRight size={18} />
            </button>
          </div>
        );
      })}
      {!drafts.length && <Empty
        title={filtered ? "No matching emails" : "No drafts yet"}
        text={filtered ? "Choose another status or view all statuses." : "Compose an email or reply to a message to create a draft."}
      />}
    </>
  );
}

type MoveSelection = { id: string; subject: string; folder: string };
type FolderAction = {
  mailboxId: string;
  messageId?: string;
  messages?: MoveSelection[];
  destinations?: { path: string }[];
};

function InboxView({
  onRefresh,
  wid,
  boxes,
  initialMailboxId,
  cfg,
  owner,
  canDelete,
  run,
  onCompose,
  onReply,
  onConnect,
  queueCount,
  onQueue,
  onMailboxes,
  alertCount,
}: any) {
  const [messages, setMessages] = useState<any[]>([]),
    [selected, setSelected] = useState<any>(null),
    [q, setQ] = useState(""),
    [filter, setFilter] = useState(initialMailboxId),
    [folder, setFolder] = useState("inbox"),
    [folders, setFolders] = useState<any[]>([]),
    [page, setPage] = useState(0),
    [busy, setBusy] = useState(false),
    [conversation, setConversation] = useState<any[]>([]);
  const [trashConfirm, setTrashConfirm] = useState<any>(null);
  const [trashing, setTrashing] = useState(false);
  const [rowTrashing, setRowTrashing] = useState("");
  const [trashNotice, setTrashNotice] = useState("");
  const [trashExecution, setTrashExecution] = useState("");
  const [folderAction, setFolderAction] = useState<FolderAction | null>(null);
  const [folderValue, setFolderValue] = useState("");
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderNotice, setFolderNotice] = useState("");
  const [folderRevision, setFolderRevision] = useState(0);
  const [preparingReply, setPreparingReply] = useState(false);
  const bulk = useBulkSelection();
  const [bulkPreview, setBulkPreview] = useState<any[] | null>(null);
  const [loadedScope, setLoadedScope] = useState("");
  const loadSequence = useRef(0);
  const scope = JSON.stringify([wid, q, filter, folder, page, boxes.map((b: any) => b.id).sort()]);
  const bulkReady = loadedScope === scope && !busy && !trashing && !folderAction;
  const eligible = canDelete && loadedScope === scope ? messages.filter(m => !m.in_trash) : [];
  const picked = eligible.filter(m => bulk.ids.includes(m.id));
  const pickedMailbox = picked[0]?.mailbox_id;
  const mixedMailboxes = picked.some(m => m.mailbox_id !== pickedMailbox);
  const rowTrashDisabled = !bulkReady || !!trashConfirm || bulk.busy || !!bulkPreview;
  const folderLabel = folder === "inbox" ? "Inbox" : folder === "sent" ? "Sent" : folder.startsWith("path:") ? folder.slice(5) : "All messages";
  useEffect(() => {
    bulk.setIds([]);
    setBulkPreview(null);
  }, [scope]);
  const replyMailbox = boxes.find((b: any) => b.id === selected?.mailbox_id && b.can_send);
  const trashFromRow = async (messageId: string) => {
    if (!canDelete || rowTrashDisabled) return;
    setTrashing(true);
    setRowTrashing(messageId);
    setTrashNotice("");
    setTrashExecution("");
    try {
      const target = await api("/messages/" + messageId);
      const preview = await api("/messages/" + messageId + "/trash-preview", "POST", {});
      setSelected(target);
      setConversation([]);
      setTrashConfirm({ ...target, preview });
    } finally {
      setRowTrashing("");
      setTrashing(false);
    }
  };
  const trashSelected = async () => {
    if (!trashConfirm || trashing) return;
    setTrashing(true);
    try {
      const outcome = await queueExactTrash(trashConfirm.id, trashConfirm.preview);
      setTrashExecution(outcome.execution_id);
      setTrashNotice(outcome.status === "moved_to_trash" ? "Email moved to Trash." : "Check Trash status before retrying.");
      setSelected(null);
      setTrashConfirm(null);
      setConversation([]);
      await load();
      await onRefresh();
    } finally { setTrashing(false); }
  };
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkProgress, setCheckProgress] = useState("");
  const [checkResults, setCheckResults] = useState<{ email: string; message: string; failed: boolean }[]>([]);
  const checkAll = async () => {
    if (checkingAll) return;
    const liveBoxes = boxes.filter((b: any) => !b.demo);
    if (!liveBoxes.length) return;
    setCheckingAll(true);
    setCheckResults([]);
    try {
      for (const [index, b] of liveBoxes.entries()) {
        setCheckProgress(`Checking ${index + 1} of ${liveBoxes.length}: ${b.email}`);
        try {
          const result = await api("/mailboxes/" + b.id + "/check", "POST", {});
          setCheckResults(previous => [...previous, { email: b.email, message: result.imported ? `${result.imported} new message${result.imported === 1 ? "" : "s"} imported` : "No new messages", failed: false }]);
        } catch (error) {
          setCheckResults(previous => [...previous, { email: b.email, message: error instanceof Error ? error.message : "Check failed. Please try again.", failed: true }]);
        }
      }
      setCheckProgress("Mailbox checks finished. Results below.");
      await onRefresh();
    } catch {
      setCheckProgress("Checks finished, but the inbox could not refresh. Use Refresh messages to reload it.");
    } finally {
      setCheckingAll(false);
    }
  };
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setBusy(true);
    try {
      const data = await api(
        "/messages?" +
          new URLSearchParams({
            q,
            workspaceId: wid,
            mailboxId: filter,
            folder: folder.startsWith("path:") ? folder.slice(5) : "",
            folderView: folder === "inbox" || folder === "sent" ? folder : "",
            page: String(page),
          }),
      );
      const allowed = new Set(boxes.map((b: any) => b.id));
      if (sequence === loadSequence.current) {
        setMessages(data.filter((m: any) => allowed.has(m.mailbox_id)));
        setLoadedScope(scope);
      }
    } finally {
      if (sequence === loadSequence.current) setBusy(false);
    }
  }, [q, filter, folder, page, boxes, wid, scope]);
  useEffect(() => {
    const t = setTimeout(() => void run(load), 250);
    return () => clearTimeout(t);
  }, [load, folderRevision]);
  useEffect(() => {
    setSelected(null);
    setTrashConfirm(null);
    setFolderAction(null);
  }, [boxes.map((b: any) => b.id).join(",")]);
  useEffect(() => {
    let current = true;
    setFolders([]);
    if (filter) void run(async () => {
      const paths = await api("/mailboxes/" + filter + "/folders");
      if (current) setFolders(paths);
    });
    return () => { current = false; };
  }, [filter, folderRevision]);
  async function openMove(
    target: FolderAction,
    sourceFolders: string[],
  ) {
    setFolderValue("");
    setFolderNotice("");
    setFolderAction(target);
    try {
      const paths = await api("/mailboxes/" + target.mailboxId + "/folders");
      setFolderAction(current => current === target ? {
        ...target,
        destinations: paths.filter((f: { path: string; special_use: string | null }) =>
          f.special_use !== "\\Trash" && !sourceFolders.every(path => path === f.path)),
      } : current);
    } catch (error) {
      setFolderAction(current => current === target ? null : current);
      throw error;
    }
  }
  async function saveFolderAction() {
    if (!folderAction || folderSaving) return;
    const { mailboxId, messageId, messages: batch } = folderAction;
    const value = messageId || batch ? folderValue : folderValue.trim();
    if (!value) return;
    setFolderSaving(true);
    try {
      if (batch) {
        const outcomes = await applyBulk(batch, m => m.subject || "(No subject)", async m => {
          if (m.folder === value) return `Already in ${value}.`;
          const result = await api("/messages/" + m.id + "/move", "POST", { mailboxId, path: value });
          return `Moved to ${result.destination}.`;
        });
        bulk.complete([...bulk.results.filter(result => !batch.some(m => m.id === result.id)), ...outcomes]);
        if (outcomes.some(result => result.id === selected?.id && !result.failed)) {
          setSelected(null);
          setConversation([]);
        }
      } else if (messageId) {
        const result = await api("/messages/" + messageId + "/move", "POST", { mailboxId, path: value });
        setFolderNotice(`Email moved to ${result.destination}.`);
        setSelected(null);
        setConversation([]);
        bulk.setIds([]);
      } else {
        const result = await api("/mailboxes/" + mailboxId + "/folders", "POST", { name: value });
        setFolderNotice(result.created ? `Created folder ${result.path}.` : `Folder ${result.path} already exists.`);
        setFilter(mailboxId);
        setFolder(result.path.toUpperCase() === "INBOX" ? "inbox" : "path:" + result.path);
        setPage(0);
        setSelected(null);
      }
      setFolderAction(null);
      setFolderRevision(previous => previous + 1);
    } finally {
      setFolderSaving(false);
    }
  }
  const moveForm = folderAction && (folderAction.messageId || folderAction.messages) && (
    <form className={`folder-actions${folderAction.messageId ? " reader-folder-actions" : ""}`} onSubmit={e => {
      e.preventDefault();
      void run(saveFolderAction);
    }}>
      <label>Destination folder
        <select value={folderValue} disabled={folderSaving || !folderAction.destinations?.length}
          onChange={e => setFolderValue(e.target.value)}>
          <option value="">{!folderAction.destinations ? "Loading folders…" : folderAction.destinations.length ? "Choose a folder" : "No other folders available"}</option>
          {folderAction.destinations?.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
        </select>
      </label>
      <button type="submit" disabled={folderSaving || !folderValue}>
        {folderSaving ? "Moving…" : folderAction.messages ? `Move ${folderAction.messages.length} selected` : "Move email"}
      </button>
      <button type="button" className="secondary" disabled={folderSaving} onClick={() => setFolderAction(null)}>Cancel</button>
    </form>
  );
  async function select(id: string) {
    if (trashing || folderAction) return;
    setTrashConfirm(null);
    setSelected(await api("/messages/" + id));
    setConversation(await api("/messages/" + id + "/conversation"));
  }
  async function prepareBulkTrash() {
    if (!owner || !bulkReady || !picked.length || bulk.busy) return;
    setTrashConfirm(null);
    bulk.setBusy(true);
    try {
      const previews: any[] = [];
      const rejected = await applyBulk(picked, m => m.subject || "(No subject)", async m => {
        const preview = owner ? await api("/messages/" + m.id + "/trash-preview", "POST", {}) : null;
        if (owner && !preview?.destination) throw new Error("Trash destination unavailable.");
        previews.push({ ...m, preview });
        return "";
      });
      bulk.complete(rejected.filter(result => result.failed));
      if (previews.length) setBulkPreview(previews);
    } finally {
      bulk.setBusy(false);
    }
  }
  async function executeBulkTrash() {
    if (!canDelete || !bulkPreview || bulk.busy) return;
    bulk.setBusy(true);
    try {
      const outcomes = await applyBulk(bulkPreview, m => m.subject || "(No subject)", async m => {

        const outcome = await queueExactTrash(m.id, m.preview);
        if (outcome.status === "moved_to_trash") return "Moved to Trash";
        return {
          message: "Move to Trash pending",
          executionId: outcome.execution_id,
        };
      });
      bulk.complete([...bulk.results, ...outcomes]);
      if (outcomes.some(result => result.id === selected?.id && !result.failed && !result.executionId)) {
        setSelected(null);
        setConversation([]);
      }
      setBulkPreview(null);
      await load();
      await onRefresh();
    } finally {
      bulk.setBusy(false);
    }
  }
  async function refreshBulkTrash() {
    bulk.setBusy(true);
    try {
      const results = await Promise.all(bulk.results.map(async result => {
        if (!result.executionId) return result;
        const execution = await api("/automation/executions/" + result.executionId);
        if (["queued", "processing"].includes(execution.state)) return result;
        const moved = execution.status === "moved_to_trash";
        return {
          ...result, executionId: undefined, failed: !moved,
          message: moved ? "Moved to Trash" : execution.reason?.replaceAll("_", " ") || "The move to Trash could not be verified.",
        };
      }));
      bulk.complete(results);
      if (results.some(result => result.id === selected?.id && !result.failed && !result.executionId)) {
        setSelected(null);
        setConversation([]);
      }
      await load();
    } finally {
      bulk.setBusy(false);
    }
  }
  async function reply(all = false, ai = false) {
    const b = replyMailbox;
    if (!b || preparingReply) return;
    const to = selected.headers.replyTo
      ?.map((x: any) => x.address)
      .filter(Boolean);
    const recipients = to?.length ? to : [selected.sender];
    const seen = new Set([b.email, ...recipients].map((address: string) => address.toLowerCase()));
    const cc: string[] = [];
    if (all) {
      for (const { address } of [...selected.recipients.to, ...selected.recipients.cc]) {
        if (!address || seen.has(address.toLowerCase())) continue;
        seen.add(address.toLowerCase());
        cc.push(address);
      }
    }
    setPreparingReply(true);
    try {
      const body = ai
        ? (await api("/messages/" + selected.id + "/suggest", "POST", {})).body
        : signature(b);
      onReply({
        mailboxId: b.id,
        messageId: selected.id,
        to: recipients.join(", "),
        cc: cc.join(", "),
        subject: /^re:/i.test(selected.subject) ? selected.subject : "Re: " + selected.subject,
        body,
      });
    } finally {
      setPreparingReply(false);
    }
  }
  return (
    <>
      <PageTitle
        eyebrow="A CLEARER VIEW OF YOUR DAY"
        title="Your inbox, in hand."
        text="A little less checking. A little more getting things done."
        action={
          <div className="inbox-page-actions">
            {boxes.some((b: any) => b.can_send) && (
              <button className="primary" disabled={preparingReply} onClick={() => onCompose(filter)}>
                <Plus size={17} /> Compose email
              </button>
            )}
            <button className="secondary" disabled={checkingAll || !boxes.some((b: any) => !b.demo)} aria-busy={checkingAll} onClick={() => void checkAll()}>
              <RefreshCw size={17} />{checkingAll ? "Checking all…" : "Check All Now"}
            </button>
            <button className="secondary" onClick={onConnect}>
              <Plus size={17} />Connect mailbox
            </button>
          </div>
        }
      />
      {checkProgress && <div className="connection-test-result check-all-results" role="status" aria-live="polite">
        <strong>{checkProgress}</strong>
        <p>Checks all live mailboxes in this workspace, including paused mailboxes. Scheduled pause settings stay unchanged.</p>
        {checkResults.map(result => <p key={result.email} className={result.failed ? "connection-test-error" : ""}><strong>{result.email}</strong>: {result.message}</p>)}
      </div>}
      <div className="stats">
        <button onClick={onMailboxes}>
          <span className="stat-icon mint">
            <Inbox />
          </span>
          <span>
            <strong>{boxes.length}</strong>
            <small>Connected mailboxes{cfg?.demo ? " · demo" : ""}</small>
          </span>
          <ArrowUpRight className="stat-arrow" size={20} />
        </button>
        <button onClick={onQueue}>
          <span className="stat-icon peach">
            <FileCheck />
          </span>
          <span>
            <strong>{queueCount}</strong>
            <small>Replies awaiting review</small>
          </span>
          <ArrowUpRight className="stat-arrow" size={20} />
        </button>
        <div>
          <span className="stat-icon lilac">
            <Radio />
          </span>
          <span>
            <strong>{alertCount}</strong>
            <small>New monitoring alerts</small>
          </span>
          <span className="stat-foot">Rule matches</span>
        </div>
      </div>
      <div className="inbox-panel">
        <div className="inbox-toolbar">
          <h3>
            {boxes.find((b: any) => b.id === filter)?.email ?? folderLabel}{" "}
            <span className="count">{loadedScope === scope ? messages.length : 0}</span>
          </h3>
          <div className="search">
            <Search size={16} />
            <input
              aria-label="Search messages"
              placeholder="Search messages…"
              value={q}
              disabled={bulk.busy || !!bulkPreview}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(0);
              }}
            />
          </div>
          <select
            aria-label="Filter mailbox"
            value={filter}
            disabled={!!folderAction || bulk.busy || !!bulkPreview}
            onChange={(e) => {
              setFilter(e.target.value);
              if (folder.startsWith("path:")) setFolder("inbox");
              setSelected(null);
              setTrashConfirm(null);
              setPage(0);
            }}
          >
            <option value="">All mailboxes</option>
            {boxes.map((b: any) => (
              <option key={b.id} value={b.id}>
                {b.email}
              </option>
            ))}
          </select>
          <select
            aria-label="Folder"
            value={folder}
            disabled={!!folderAction || bulk.busy || !!bulkPreview}
            onChange={(e) => {
              setFolder(e.target.value);
              setPage(0);
              setSelected(null);
              setTrashConfirm(null);
            }}
          >
            <option value="inbox">Inbox</option>
            <option value="sent">Sent</option>
            <option value="all">All folders</option>
            {folders.filter(f => f.path.toUpperCase() !== "INBOX" && (f.special_use !== "\\Sent" || folder === "path:" + f.path)).map(f => (
              <option key={f.path} value={"path:" + f.path}>{f.path}</option>
            ))}
          </select>
          <button
            className="icon-btn"
            aria-label="Refresh messages"
            disabled={bulk.busy || !!bulkPreview}
            onClick={() => void run(load)}
          >
            <RefreshCw size={17} />
          </button>
        </div>
        {canDelete && boxes.length > 0 && <div className="folder-actions">
          <button className="secondary" disabled={!!folderAction || !!trashConfirm || trashing || bulk.busy || !!bulkPreview}
            onClick={() => {
              setFolderValue("");
              setFolderNotice("");
              setFolderAction({ mailboxId: filter || selected?.mailbox_id || boxes[0].id });
            }}>
            <Plus size={16} /> New folder
          </button>
          {folderNotice && <span role="status">{folderNotice}</span>}
        </div>}
        {folderAction && !folderAction.messageId && !folderAction.messages && <form className="folder-actions" onSubmit={e => {
          e.preventDefault();
          void run(saveFolderAction);
        }}>
          <label>Mailbox
            <select value={folderAction.mailboxId} disabled={folderSaving}
              onChange={e => setFolderAction({ mailboxId: e.target.value })}>
              {boxes.map((b: any) => <option key={b.id} value={b.id}>{b.email}</option>)}
            </select>
          </label>
          <label>Folder name
            <input value={folderValue} maxLength={255} required disabled={folderSaving}
              onChange={e => setFolderValue(e.target.value)} />
          </label>
          <button type="submit" disabled={folderSaving || !folderValue.trim()}>
            {folderSaving ? "Creating…" : "Create folder"}
          </button>
          <button type="button" className="secondary" disabled={folderSaving} onClick={() => setFolderAction(null)}>Cancel</button>
        </form>}
        <BulkToolbar ids={eligible.map(m => m.id)} selection={bulk} disabled={!bulkReady || !!bulkPreview} action={
          <>
            <button className="secondary" disabled={!bulkReady || !picked.length || mixedMailboxes || !!trashConfirm || bulk.busy || !!bulkPreview}
              onClick={() => void run(() => openMove({
                mailboxId: pickedMailbox,
                messages: picked.map(m => ({ id: m.id, subject: m.subject, folder: m.folder })),
              }, picked.map(m => m.folder)))}>
              Move selected
            </button>
            {mixedMailboxes && <span>Select emails from one mailbox to move them together.</span>}
            <button className="secondary danger" disabled={!owner || !bulkReady || !picked.length || bulk.busy || !!bulkPreview}
              onClick={() => void run(prepareBulkTrash)}>
              <Trash2 size={16} /> Delete selected
            </button>
          </>
        } />
        {folderAction?.messages && moveForm}
        <BulkResults results={bulk.results} />
        {bulk.results.some(result => result.executionId) && <button className="secondary bulk-results"
          disabled={bulk.busy || !!bulkPreview} onClick={() => void run(refreshBulkTrash)}>
          Refresh bulk Trash status
        </button>}
        {bulkPreview && <section className="alert error bulk-confirm" aria-label="Confirm bulk delete">
          <strong>Move {bulkPreview.length} selected {bulkPreview.length === 1 ? "email" : "emails"} to Trash?</strong>
          <p>This moves the emails to your provider’s Trash and affects your other email apps.</p>
          <ul>
            {bulkPreview.map(m => <li key={m.id}>
              <strong>{m.subject || "(No subject)"}</strong>
              {" · "}{m.sender}{" · "}{m.preview?.mailbox ?? boxes.find((b: any) => b.id === m.mailbox_id)?.email}
              {" · "}{m.folder}{" → "}{m.preview?.destination ?? "Trash"}
            </li>)}
          </ul>
          <button className="secondary danger" disabled={bulk.busy || !canDelete} onClick={() => void run(executeBulkTrash)}>
            {bulk.busy ? "Processing…" : owner ? "Approve and move to Trash" : "Move to Trash"}
          </button>
          <button className="secondary" disabled={bulk.busy} onClick={() => setBulkPreview(null)}>Cancel</button>
        </section>}
        {trashNotice && <div className="alert success" role="status">
          {trashNotice}
          {trashExecution && <button onClick={() => void run(async () => {
            const execution = await api("/automation/executions/" + trashExecution);
            setTrashNotice(`Trash execution ${execution.id} · ${execution.state}${execution.reason ? " · " + execution.reason : ""}`);
            await load();
          })}>Refresh Trash status</button>}
        </div>}
        <div className={"inbox-split " + (selected ? "has-selection" : "")}>
          <div className="message-list">
            {(busy || loadedScope !== scope) && <p className="loading">Updating messages…</p>}
            {loadedScope === scope && messages.map((m) => (
              <div className={"bulk-row" + (canDelete && !m.in_trash ? " has-row-trash" : "")} key={m.id}>
                {canDelete && !m.in_trash && <input type="checkbox"
                  aria-label={"Select email " + (m.subject || "(No subject)") + " from " + m.sender}
                  checked={loadedScope === scope && bulk.ids.includes(m.id)}
                  disabled={!bulkReady || bulk.busy || !!bulkPreview}
                  onChange={() => bulk.toggle(m.id)} />}
                <button
                  className={
                    "message-row " + (selected?.id === m.id ? "selected" : "")
                  }
                  onClick={() => void run(() => select(m.id))}
                >
                  <span className={"sender-avatar tone-" + (m.sender.length % 4)}>
                    {initials(m.sender)}
                  </span>
                  <div className="message-summary">
                    <div>
                      <strong>{m.sender.split("@")[0]}</strong>
                      <time>{shortTime(m.received_at)}</time>
                    </div>
                    <h4>{m.subject}</h4>
                    <p>{m.preview}</p>
                    <small>
                      {boxes.find((b: any) => b.id === m.mailbox_id)?.email}
                    </small>
                  </div>
                  {m.unread && <span className="unread-dot" />}
                </button>
                {owner && !m.in_trash && (
                  <button type="button"
                    className="message-trash"
                    title="Move to Trash"
                    aria-label={"Move to Trash: " + (m.subject || "(No subject)") + " from " + m.sender}
                    aria-busy={rowTrashing === m.id}
                    disabled={rowTrashDisabled}
                    onClick={() => void run(() => trashFromRow(m.id))}
                  >
                    {rowTrashing === m.id ? <RefreshCw size={17} /> : <Trash2 size={17} />}
                  </button>
                )}
              </div>
            ))}
            {loadedScope === scope && !messages.length && !busy && (
              <Empty
                title={folder === "sent" ? "No sent messages" : "No messages"}
                text={folder === "sent" && !q ? "Sent copies appear here when your mailbox syncs." : "Try a different search or filter, or check for new messages."}
              />
            )}
            <div className="pagination">
              <button
                className="text-btn"
                disabled={!page || bulk.busy || !!bulkPreview}
                onClick={() => setPage(page - 1)}
              >
                Previous
              </button>
              <span>Page {page + 1}</span>
              <button
                className="text-btn"
                disabled={loadedScope !== scope || messages.length < 40 || bulk.busy || !!bulkPreview}
                onClick={() => setPage(page + 1)}
              >
                Next
              </button>
            </div>
          </div>
          <div className="message-reader">
            {selected ? (
              <>
                <div className="reader-top">
                  <button
                    className="text-btn"
                    disabled={!!folderAction}
                    onClick={() => setSelected(null)}
                  >
                    <ArrowLeft size={15} />
                    Back
                  </button>
                  <span className="muted">
                    {selected.folder} · {stamp(selected.received_at)}
                  </span>
                </div>
                <div className="reply-actions">
                  {canDelete && <button className="secondary" disabled={!!folderAction || !!trashConfirm || trashing || bulk.busy || !!bulkPreview}
                    onClick={() => void run(() => openMove({
                      mailboxId: selected.mailbox_id, messageId: selected.id,
                    }, [selected.folder]))}>
                    Move to folder
                  </button>}
                  {owner && selected.can_delete && <button className="secondary danger" disabled={!!folderAction || trashing || bulk.busy || !!bulkPreview}
                    onClick={() => void run(async () => {
                      setTrashNotice("");
                      setTrashExecution("");
                      const preview = await api("/messages/" + selected.id + "/trash-preview", "POST", {});
                      setTrashConfirm({ ...selected, preview });
                    })}>
                    <Trash2 size={16} /> Delete email
                  </button>}
                </div>
                {folderAction?.messageId === selected.id && moveForm}
                {trashConfirm && (
                  <div className="alert error" role="alert">
                    <strong>Move this email to Trash?</strong>
                    <p>{trashConfirm.subject} — {trashConfirm.sender}</p>
                    {trashConfirm.preview && <p>
                      {trashConfirm.preview.mailbox} · Message ID {trashConfirm.id} · {trashConfirm.folder}
                      {" → "}{trashConfirm.preview.destination ?? "Trash destination unavailable"}
                    </p>}
                    <p>This moves the email to your provider’s Trash and affects your other email apps.</p>
                    <button className="danger" disabled={trashing || bulk.busy || !!bulkPreview || (owner && !trashConfirm.preview?.destination)} onClick={() => void run(trashSelected)}>
                      {trashing ? "Moving…" : owner ? "Approve and move to Trash" : "Move to Trash"}
                    </button>
                    <button disabled={trashing} onClick={() => setTrashConfirm(null)}>Keep email</button>
                  </div>
                )}
                <h2>{selected.subject}</h2>
                <div className="sender-line">
                  <span className="sender-avatar">
                    {initials(selected.sender)}
                  </span>
                  <div>
                    <strong>{selected.sender}</strong>
                    <small>
                      To{" "}
                      {selected.recipients.to
                        .map((x: any) => x.address)
                        .join(", ")}
                    </small>
                  </div>
                </div>
                <div className="message-body">
                  {selected.body || (
                    <div dangerouslySetInnerHTML={{ __html: selected.html }} />
                  )}
                </div>
                {selected.attachments.length > 0 && (
                  <div className="attachment-list">
                    {selected.attachments.map((a: any) => (
                      <a
                        key={a.index}
                        href={
                          "/api/messages/" +
                          selected.id +
                          "/attachments/" +
                          a.index
                        }
                      >
                        <Paperclip size={15} />
                        {a.filename} · {Math.ceil(a.size / 1024)} KB
                      </a>
                    ))}
                  </div>
                )}
                {replyMailbox && (
                  <>
                    <div className="reply-actions">
                      <button
                        className="primary"
                        disabled={preparingReply}
                        onClick={() => void run(() => reply())}
                      >
                        <Mail size={17} />
                        Write a reply
                      </button>
                      <button
                        className="secondary"
                        disabled={preparingReply}
                        onClick={() => void run(() => reply(true))}
                      >
                        Reply all
                      </button>
                      {cfg?.aiEnabled && (
                        <button
                          className="secondary"
                          disabled={preparingReply}
                          onClick={() => void run(() => reply(false, true))}
                        >
                          <Sparkles size={16} />
                          {preparingReply ? "Preparing…" : "Suggest a reply"}
                        </button>
                      )}
                    </div>
                    <p className="reader-note">
                      <ShieldCheck size={14} />
                      Save your reply as a draft and approve it before sending.
                    </p>
                  </>
                )}
                {conversation.length > 1 && (
                  <details>
                    <summary>
                      {conversation.length} messages in this conversation
                    </summary>
                    {conversation.map((m) => (
                      <div key={m.id} className="thread-message">
                        <strong>{m.sender}</strong>
                        <p>{m.body}</p>
                      </div>
                    ))}
                  </details>
                )}
              </>
            ) : (
              <div className="reader-empty">
                <div className="envelope-art">
                  <Mail size={55} strokeWidth={1} />
                  <span>
                    <CheckCheck size={22} />
                  </span>
                </div>
                <p className="eyebrow">A LITTLE SPACE TO FOCUS</p>
                <h2>
                  Good things start
                  <br />
                  with a conversation.
                </h2>
                <p>
                  Select a message to read it here.
                  <br />
                  We’ll keep everything else in view.
                </p>
                <div className="reader-note">
                  <ShieldCheck size={15} />
                  Your email stays with your provider
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="below-inbox">
        <span>
          <span className="status-dot" />{" "}
          {cfg?.demo
            ? "Demo data · no live connections"
            : "Monitoring runs independently of this page"}
        </span>
        <span>
          <Clock size={14} />
          Your time is better spent elsewhere.
        </span>
      </div>
    </>
  );
}
function Modal({ title, subtitle, onClose, children, wide = false }: any) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={"modal " + (wide ? "wide-modal" : "")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2>{title}</h2>
            <p>{subtitle}</p>
          </div>
          <button
            className="icon-btn"
            onClick={onClose}
            aria-label="Close dialog"
          >
            <X />
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}
function ConnectModal({ wid, cfg, onClose, onSave }: any) {
  const provider = "generic";
  const [busy, setBusy] = useState(false),
    [localError, setLocalError] = useState("");
  async function connectMicrosoft(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = new FormData(e.currentTarget).get("microsoftEmail");
    setBusy(true);
    setLocalError("");
    try {
      const { url } = await api("/mailboxes/microsoft/start", "POST", { workspaceId: wid, email });
      location.assign(url);
    } catch (error: any) {
      setLocalError(error.message);
      setBusy(false);
    }
  }
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true);
    setLocalError("");
    try {
      const connection = (kind: string) => ({
        host: f[kind + "Host"],
        port: Number(f[kind + "Port"]),
        tls: f[kind + "Tls"],
        username: f[kind + "Username"] || f.email,
      });
      await api("/mailboxes", "POST", {
        workspaceId: wid,
        email: f.email,
        provider,
        imap: connection("imap"),
        smtp: connection("smtp"),
        password: f.password,
        smtpPassword: f.smtpPassword || undefined,
        importDays: Number(f.importDays),
        pollSeconds: Number(f.pollSeconds),
        retentionDays: Number(f.retentionDays),
        signature: "",
        tone: "Friendly and professional",
        serverSavesSent: f.serverSavesSent === "on",
      });
      await onSave();
    } catch (error: any) {
      setLocalError(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Connect your mailbox"
      subtitle="Your email address and hosting stay exactly where they are."
      onClose={onClose}
      wide
    >
      {localError && (
        <div className="alert error" role="alert">
          {localError}
        </div>
      )}
      {cfg?.microsoftEnabled && (
        <form className="form-section" onSubmit={connectMicrosoft}>
          <Field label="Outlook.com or Hotmail email address">
            <input name="microsoftEmail" type="email" autoComplete="email" required />
          </Field>
          <p className="muted">Enable IMAP in your Outlook.com mail settings before connecting. Enter the same address again to reconnect a mailbox.</p>
          <button className="primary" disabled={busy || !wid}>Sign in with Microsoft</button>
        </form>
      )}
      <form onSubmit={submit}>
        <div className="info-strip">
          Other email (IMAP/SMTP) — includes OrangeHost, VentraIP and other email hosts. Use the secure server settings supplied by your provider.
        </div>
        {cfg?.demo && (
          <div className="alert">
            Live connections are disabled in this demo. Use a configured
            production instance to add a real mailbox.
          </div>
        )}
        <Field label="Mailbox email address">
          <input
            name="email"
            type="email"
            required
            placeholder="hello@yourdomain.com.au"
          />
        </Field>
        <div className="form-columns">
          {["imap", "smtp"].map((kind) => (
            <section key={kind} className="form-section">
              <h3>
                {kind === "imap"
                  ? "Incoming mail · IMAP"
                  : "Outgoing mail · SMTP"}
              </h3>
              <Field label="Server hostname">
                <input
                  name={kind + "Host"}
                  required
                  placeholder="From your hosting control panel"
                />
              </Field>
              <div className="form-columns">
                <Field label="Port">
                  <select name={kind + "Port"}>
                    {(kind === "imap" ? [993, 143] : [465, 587]).map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Encryption">
                  <select name={kind + "Tls"}>
                    <option value="tls">TLS</option>
                    <option value="starttls">STARTTLS</option>
                  </select>
                </Field>
              </div>
              <Field label="Username (defaults to email)">
                <input name={kind + "Username"} autoComplete="off" />
              </Field>
              <Field
                label={
                  kind === "imap"
                    ? "Mailbox password"
                    : "SMTP password (if different)"
                }
              >
                <input
                  name={kind === "imap" ? "password" : "smtpPassword"}
                  type="password"
                  required={kind === "imap"}
                  autoComplete="new-password"
                />
              </Field>
            </section>
          ))}
        </div>
        <div className="form-columns three">
          <Field label="Initial import">
            <select name="importDays">
              <option value="7">Last 7 days</option>
              <option value="14">Last 14 days</option>
              <option value="30">Last 30 days</option>
            </select>
          </Field>
          <Field label="Check interval">
            <select name="pollSeconds">
              {[300, 900, 1200, 1800, 3600]
                .filter((s) => s >= cfg.minPollSeconds)
                .map((s) => (
                  <option key={s} value={s}>
                    {s / 60} minutes
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Keep local copies">
            <select name="retentionDays">
              <option value="30">30 days</option>
              <option value="90">90 days</option>
            </select>
          </Field>
        </div>
        <label className="checkbox">
          <input name="serverSavesSent" type="checkbox" />
          My provider automatically saves SMTP messages to Sent
        </label>
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || cfg?.demo}>
            {busy ? "Connecting…" : "Save mailbox"}
            <ChevronRight size={17} />
          </button>
        </div>
      </form>
    </Modal>
  );
}
function ComposeModal({ initial, boxes, onClose, onSaved }: {
  initial: Composer;
  boxes: any[];
  onClose: () => void;
  onSaved: (draft: any) => void;
}) {
  const [mailboxId, setMailboxId] = useState(initial.mailboxId);
  const box = boxes.find((b) => b.id === mailboxId);
  const [content, setContent] = useState<MessageFields>({
    to: initial.to ?? "",
    cc: initial.cc ?? "",
    bcc: "",
    subject: initial.subject ?? "",
    body: initial.body ?? signature(box),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !box || !split(content.to).length) return;
    setBusy(true);
    setError("");
    try {
      onSaved(await api("/drafts", "POST", {
        mailboxId,
        messageId: initial.messageId,
        content: { ...content, ...addressLists(content), attachments: [] },
      }));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={initial.messageId ? "Reply to email" : "New email"}
      subtitle="Save your message as a draft to review and approve it."
      onClose={() => { if (!busy) onClose(); }} wide>
      <form onSubmit={(e) => void save(e)}>
        {error && <div className="alert error" role="alert">{error}</div>}
        {!box && <div className="alert error" role="alert">Choose a mailbox with permission to send.</div>}
        <fieldset disabled={busy}>
          <Field label="From">
            <select value={box ? mailboxId : ""} disabled={Boolean(initial.messageId)}
              onChange={(e) => {
                const nextBox = boxes.find((b) => b.id === e.target.value);
                setMailboxId(e.target.value);
                setContent((previous) => previous.body === signature(box)
                  ? { ...previous, body: signature(nextBox) }
                  : previous);
              }}>
              {!box && <option value="">Select a mailbox</option>}
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.email}</option>)}
            </select>
          </Field>
          <ComposeFields content={content} update={(key, value) => setContent({ ...content, [key]: value })} />
        </fieldset>
        <div className="modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || !box || !split(content.to).length}>
            {busy ? "Saving…" : "Save draft"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
function ComposeFields({ content, update }: {
  content: MessageFields;
  update: (key: keyof MessageFields, value: string) => void;
}) {
  return (
    <>
      <div className="form-columns">
        <Field label="To">
          <input value={content.to} onChange={(e) => update("to", e.target.value)}
            placeholder="Separate addresses with commas" />
        </Field>
        <Field label="Cc">
          <input value={content.cc} onChange={(e) => update("cc", e.target.value)} />
        </Field>
      </div>
      <Field label="Bcc">
        <input value={content.bcc} onChange={(e) => update("bcc", e.target.value)} />
      </Field>
      <Field label="Subject">
        <input value={content.subject} onChange={(e) => update("subject", e.target.value)} />
      </Field>
      <Field label="Message">
        <textarea className="compose-body" value={content.body} onChange={(e) => update("body", e.target.value)} />
      </Field>
    </>
  );
}
function DraftModal({ draft, boxes, onClose, onRefresh, onChange, cfg }: any) {
  const [content, setContent] = useState<any>({
      ...draft.content,
      to: draft.content.to.join(", "),
      cc: draft.content.cc.join(", "),
      bcc: draft.content.bcc.join(", "),
    }),
    [dirty, setDirty] = useState(false),
    [busy, setBusy] = useState(false),
    [localError, setLocalError] = useState("");
  useEffect(() => {
    setContent({
      ...draft.content,
      to: draft.content.to.join(", "),
      cc: draft.content.cc.join(", "),
      bcc: draft.content.bcc.join(", "),
    });
    setDirty(false);
  }, [draft.id, draft.version]);
  const locked = [
    "Sending",
    "Accepted by mail server",
    "Delivery uncertain",
    "Superseded",
  ].includes(draft.status) || draft.receipt?.queued ||
    !boxes.some((b: any) => b.id === draft.mailbox_id && b.can_send);
  const update = (key: string, value: any) => {
    setDirty(true);
    setContent({ ...content, [key]: value });
  };
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setLocalError("");
    try {
      await fn();
      await onRefresh();
    } catch (e: any) {
      setLocalError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    const d = await api("/drafts/" + draft.id, "PUT", {
      version: draft.version,
      content: {
        ...content,
        ...addressLists(content),
      },
    });
    onChange(d);
    setDirty(false);
  }
  return (
    <Modal
      title="Make it yours."
      subtitle="Review the message and every recipient before approving."
      onClose={onClose}
      wide
    >
      <div className="draft-meta">
        <Badge text={draft.receipt?.queued ? "Queued" : draft.status} />
        {draft.content.purpose && <strong>{draft.content.purpose.replaceAll("_", " ")}</strong>}
        <span>Version {draft.version}</span>
        {draft.connectorId && <span>Connector {draft.connectorId}</span>}
        <span>
          From:{" "}
          <strong>
            {boxes.find((b: any) => b.id === draft.mailbox_id)?.email}
          </strong>
        </span>
      </div>
      {localError && (
        <div className="alert error" role="alert">
          {localError}
        </div>
      )}
      {draft.content.inReplyTo && <p>In reply to {draft.content.inReplyTo}</p>}
      {draft.content.source && <p>
        {draft.content.action === "forward" ? "Forward of" : "Original thread"}{" "}
        {draft.content.source.subject} · {draft.content.source.messageId ?? draft.content.source.id}
      </p>}
      {draft.receipt?.executionId && (
        <div>
          <p>Execution {draft.receipt.executionId}. {draft.receipt.reason}</p>
          {draft.receipt.evidence && (
            <ul>
              <li>SMTP {draft.receipt.evidence.smtp.status.replaceAll("_", " ")}
                {draft.receipt.evidence.smtp.acceptedCount > 0 &&
                  ` (${draft.receipt.evidence.smtp.acceptedCount} accepted, ${draft.receipt.evidence.smtp.rejectedCount} rejected)`}
              </li>
              {draft.receipt.evidence.smtp.rejected?.length > 0 && <li>Rejected {draft.receipt.evidence.smtp.rejected.join(", ")}</li>}
              <li>Sent copy {draft.receipt.evidence.sent.status.replaceAll("_", " ")}</li>
              {draft.receipt.evidence.nextSentCheckAt && <li>Sent copy check scheduled</li>}
              <li>Recipient delivery {draft.receipt.evidence.delivery.status}</li>
            </ul>
          )}
          <button className="secondary" disabled={busy} onClick={() =>
            void action(async () => onChange(await api("/drafts/" + draft.id)))
          }>Refresh status</button>
        </div>
      )}
      <fieldset disabled={locked || busy}>
        <ComposeFields content={content} update={update} />
        <label className="attachment-input">
          <Paperclip size={16} />
          Attach files ({draftAttachmentLimitMiB} MB total)
          <input
            type="file"
            multiple
            onChange={(e) =>
              void action(async () => {
                const files = Array.from(e.target.files || []);
                const existingBytes = content.attachments.reduce((total: number, attachment: { base64: string }) => {
                  const padding = attachment.base64.endsWith("==") ? 2 : attachment.base64.endsWith("=") ? 1 : 0;
                  return total + attachment.base64.length * 3 / 4 - padding;
                }, 0);
                if (existingBytes + files.reduce((total, file) => total + file.size, 0) > draftAttachmentLimitBytes) {
                  e.target.value = "";
                  throw new Error(`Attachments must total at most ${draftAttachmentLimitMiB} MB.`);
                }
                const attachments = await Promise.all(
                  files.map(async (f) => ({
                    filename: f.name,
                    contentType: f.type || "application/octet-stream",
                    base64: await new Promise<string>((resolve, reject) => {
                      const reader = new FileReader();
                      reader.onload = () =>
                        resolve(String(reader.result).split(",")[1]);
                      reader.onerror = reject;
                      reader.readAsDataURL(f);
                    }),
                  })),
                );
                update("attachments", [...content.attachments, ...attachments]);
              })
            }
          />
        </label>
        {!content.attachments.length && <strong>Attachments · None</strong>}
        {content.attachments.map((a: any, i: number) => (
          <div className="attachment-chip" key={i}>
            <Paperclip size={14} />
            {a.filename} · {atob(a.base64).length} bytes
            <button
              aria-label={"Remove " + a.filename}
              onClick={() =>
                update(
                  "attachments",
                  content.attachments.filter((_: any, j: number) => i !== j),
                )
              }
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </fieldset>
      <div className="info-strip">
        <ShieldCheck size={18} />
        {dirty
          ? "Your edits need saving. Saving removes any previous approval."
          : draft.status === "Approved"
            ? "This version is approved. You can now queue it for sending."
            : "Approval applies only to this exact version, including recipients and attachments."}
      </div>
      <div className="modal-actions">
        <button className="secondary" onClick={onClose}>
          Close
        </button>
        {!locked && (
          <>
            <button
              className="secondary"
              disabled={busy || !dirty}
              onClick={() => void action(save)}
            >
              Save changes
            </button>
            {!draft.connectorId && draft.status !== "Approved" && (
              <button
                className="secondary"
                disabled={busy || dirty}
                onClick={() =>
                  void action(async () => {
                    await api("/drafts/" + draft.id + "/approve", "POST", {
                      version: draft.version,
                    });
                    onChange(await api("/drafts/" + draft.id));
                  })
                }
              >
                <Check size={17} />
                Approve for review only
              </button>
            )}
              <button
                className="primary"
                disabled={busy || dirty}
                onClick={() =>
                  void action(async () => {
                    await api("/drafts/" + draft.id + "/approve", "POST", {
                      version: draft.version,
                      execute: true,
                    });
                    onChange(await api("/drafts/" + draft.id));
                  })
                }
              >
                <Send size={17} />
                {cfg?.demo ? "Approve and simulate send" : "Approve and send"}
              </button>
          </>
        )}
      </div>
    </Modal>
  );
}
function MailboxCard({ b, run, refresh, canManage, onOpenInbox }: any) {
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState("");
  const [checkError, setCheckError] = useState("");
  const checkNow = async () => {
    if (checking) return;
    setChecking(true);
    setCheckResult("");
    setCheckError("");
    try {
      const result = await api("/mailboxes/" + b.id + "/check", "POST", {});
      setCheckResult(result.imported ? `Check completed: ${result.imported} new message${result.imported === 1 ? "" : "s"} imported.` : "Check completed: no new messages found.");
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : "Mailbox check failed. Please try again.");
    } finally {
      setChecking(false);
      await refresh().catch(() => setCheckError("Could not refresh mailbox details. Reload the page to see the latest status."));
    }
  };
  const [confirm, setConfirm] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ imap: string; smtp: string } | null>(null);
  const [testError, setTestError] = useState("");
  const testConnection = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    setTestError("");
    try {
      setTestResult(await api("/mailboxes/" + b.id + "/test", "POST", {}));
    } catch (error) {
      setTestError(error instanceof Error ? error.message : "Connection test failed. Please try again.");
    } finally {
      setTesting(false);
    }
  };
  return (
    <section className="panel mailbox-card">
      <div className="mailbox-card-top">
        <span className="round-icon">
          <Mail size={24} />
        </span>
        <Badge
          text={
            b.demo ? "Demo mailbox" : b.paused ? "Paused" : b.status
          }
        />
      </div>
      <h3>{b.email}</h3>
      <p className="muted">
        {b.provider === "orangehost"
          ? "OrangeHost"
          : b.provider === "ventraip"
            ? "VentraIP"
            : b.provider === "microsoft"
              ? "Microsoft (Outlook.com / Hotmail)"
            : "IMAP / SMTP"}
      </p>
      <div className="mailbox-details">
        <span>
          Imported emails
          <strong>{Number(b.email_count ?? 0).toLocaleString()}</strong>
        </span>
        <span>
          Last successful check
          <strong>
            {b.last_check ? stamp(b.last_check) : "Not checked yet"}
          </strong>
        </span>
        <span>
          Sync result
          <strong>{b.checkResult?.replaceAll("_", " ") ?? "Unknown"}</strong>
          {b.syncError && <small>{b.syncError}</small>}
          {b.coverage && <details><summary>Folder coverage</summary>
            <p>{b.coverage.importDays} days · {b.coverage.messagePageSize} messages per page</p>
            {b.coverage.missing.length > 0 && <p>Missing {b.coverage.missing.join(", ")}</p>}
            {b.coverage.folders.map((f: any) => <p key={f.path}>{f.path} · UID {f.lastUid} · {f.remaining} remaining · {f.skippedOversize} oversized</p>)}
          </details>}
        </span>
        <span>
          Check interval
          <strong>{Math.round(b.settings.pollSeconds / 60)} minutes</strong>
        </span>
        <span>
          Next check
          <strong>
            {b.paused ? "Paused" : b.demo ? "Simulated" : stamp(b.next_check)}
          </strong>
        </span>
      </div>
      <div className="card-actions">
        <button className="primary" onClick={onOpenInbox} aria-label={`View inbox for ${b.email}`}>
          <Inbox size={15} /> View inbox
        </button>
        <button className="secondary" disabled={checking || b.demo} aria-busy={checking} onClick={() => void checkNow()}>
          <RefreshCw size={15} />{checking ? "Checking…" : "Check Now"}
        </button>
        {canManage && <>
          <button
            className="secondary"
            onClick={() => void testConnection()}
            disabled={testing}
            aria-busy={testing}
          >
            <Plug size={15} />
            {testing ? "Testing…" : "Test connection"}
          </button>
          <button
            className="secondary"
            onClick={() =>
              void run(async () => {
                await api("/mailboxes/" + b.id, "PATCH", { paused: !b.paused });
                await refresh();
              })
            }
          >
            {b.paused ? <Play size={15} /> : <Pause size={15} />}{" "}
            {b.paused ? "Resume" : "Pause"}
          </button>
          <button
            className="icon-btn danger"
            aria-label="Disconnect mailbox"
            onClick={() => setConfirm(true)}
          >
            <Trash2 size={16} />
          </button>
        </>}
      </div>
      <div className="connection-test-result" role="status" aria-live="polite" aria-atomic="true">
        {checking && <p>Checking for new email… Keep this page open for the result.</p>}
        {checkResult && <p>{checkResult}</p>}
        {checkError && <p className="connection-test-error">{checkError}</p>}
      </div>
      {b.paused && <p className="muted">Check Now runs once; scheduled monitoring stays paused.</p>}
      <div className="connection-test-result" role="status" aria-live="polite" aria-atomic="true">
        {testing && <p>Checking incoming mail (IMAP) and outgoing mail (SMTP)…</p>}
        {testResult && (
          <>
            <strong>Connection test completed</strong>
            <p>Incoming mail (IMAP): {testResult.imap}</p>
            <p>Outgoing mail (SMTP): {testResult.smtp}</p>
          </>
        )}
        {testError && <p className="connection-test-error">{testError}</p>}
      </div>
      {canManage && <p className="muted">Tests your mailbox login without sending email. Use Check Now to import messages immediately, or wait for a scheduled check.</p>}
      {confirm && (
        <div className="alert error">
          <p>
            Disconnect this mailbox and delete its stored messages, drafts and
            credentials?
          </p>
          <button
            className="danger"
            onClick={() =>
              void run(async () => {
                await api("/mailboxes/" + b.id, "DELETE");
                await refresh();
              })
            }
          >
            Disconnect and delete
          </button>
          <button onClick={() => setConfirm(false)}>Keep mailbox</button>
        </div>
      )}
    </section>
  );
}
function Monitoring({ boxes, alerts, run, refresh }: any) {
  const [rules, setRules] = useState<any[]>([]),
    [show, setShow] = useState(false);
  const load = useCallback(async () => {
    const data = await api("/rules");
    setRules(
      data.filter((r: any) => boxes.some((b: any) => b.id === r.mailbox_id)),
    );
  }, [boxes]);
  useEffect(() => {
    void run(load);
  }, [load]);
  return (
    <>
      <PageTitle
        eyebrow="LESS CHECKING, MORE KNOWING"
        title="Keep an eye on what matters."
        text="Choose the signals. We’ll bring matching messages to your attention."
        action={
          <button
            className="primary"
            onClick={() => setShow(true)}
            disabled={!boxes.length}
          >
            <Plus size={17} />
            Create a rule
          </button>
        }
      />
      <div className="monitor-grid">
        <section className="panel">
          <div className="panel-heading">
            <h3>Latest alerts</h3>
            <Badge text="Rule-based matches" />
          </div>
          {alerts.length ? (
            alerts.map((a: any) => (
              <div className={"alert-row " + (a.seen ? "seen" : "")} key={a.id}>
                <span className="round-icon">
                  <Radio size={18} />
                </span>
                <div className="grow">
                  <strong>{a.subject}</strong>
                  <p>{a.sender}</p>
                  <small>
                    {a.rule_name} · {stamp(a.created_at)}
                  </small>
                </div>
                {!a.seen && (
                  <button
                    className="text-btn"
                    onClick={() =>
                      void run(async () => {
                        await api("/alerts/" + a.id, "PATCH", {});
                        await refresh();
                      })
                    }
                  >
                    Mark seen
                  </button>
                )}
              </div>
            ))
          ) : (
            <Empty
              title="Nothing needs your attention"
              text="Matching emails will appear here as the worker checks your mailboxes."
            />
          )}
        </section>
        <section className="panel">
          <div className="panel-heading">
            <h3>Your rules</h3>
            <span className="count">{rules.length}</span>
          </div>
          {rules.map((r) => (
            <div className="rule-row" key={r.id}>
              <Radio size={18} />
              <div className="grow">
                <strong>{r.name}</strong>
                <p>
                  {Object.entries(r.criteria)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(" · ") || "All incoming messages"}
                </p>
                <small>
                  {boxes.find((b: any) => b.id === r.mailbox_id)?.email}
                </small>
              </div>
              <button
                className="icon-btn"
                aria-label={"Delete " + r.name}
                onClick={() =>
                  void run(async () => {
                    await api("/rules/" + r.id, "DELETE");
                    await load();
                  })
                }
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
          {!rules.length && (
            <Empty
              title="Start with one useful rule"
              text="Watch a sender, domain, recipient or subject keyword."
            />
          )}
        </section>
      </div>
      {show && (
        <Modal
          title="Create a monitoring rule"
          subtitle="All conditions must match. These are deterministic rules, not AI urgency scores."
          onClose={() => setShow(false)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = Object.fromEntries(new FormData(e.currentTarget));
              void run(async () => {
                const criteria: any = {};
                for (const key of ["sender", "domain", "recipient", "subject"])
                  if (f[key]) criteria[key] = f[key];
                if (f.unread === "on") criteria.unread = true;
                await api("/rules", "POST", {
                  mailboxId: f.mailboxId,
                  name: f.name,
                  criteria,
                });
                await load();
                setShow(false);
              });
            }}
          >
            <Field label="Rule name">
              <input name="name" required />
            </Field>
            <Field label="Mailbox">
              <select name="mailboxId">
                {boxes.map((b: any) => (
                  <option value={b.id} key={b.id}>
                    {b.email}
                  </option>
                ))}
              </select>
            </Field>
            {[
              ["sender", "Exact sender email"],
              ["domain", "Sender domain"],
              ["recipient", "Recipient email"],
              ["subject", "Subject contains"],
            ].map(([k, l]) => (
              <Field key={k} label={l}>
                <input name={k} />
              </Field>
            ))}
            <label className="checkbox">
              <input type="checkbox" name="unread" />
              Unread messages only
            </label>
            <div className="modal-actions">
              <button className="primary">Create rule</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
function Team({ wid, role, boxes, run, setNotice }: any) {
  const [members, setMembers] = useState<any[]>([]),
    [permissions, setPermissions] = useState<any>({});
  const load = useCallback(async () => {
    if (role === "member") return;
    setMembers(await api("/workspaces/" + wid + "/members"));
    const p: any = {};
    for (const b of boxes)
      p[b.id] = await api("/mailboxes/" + b.id + "/permissions");
    setPermissions(p);
  }, [wid, role, boxes]);
  useEffect(() => {
    void run(load);
  }, [load]);
  if (role === "member")
    return (
      <Empty
        title="Your team is managed by your administrator"
        text="Ask a workspace owner or administrator to change team access."
      />
    );
  return (
    <>
      <PageTitle
        eyebrow="A PLACE FOR YOUR PEOPLE"
        title="Better email, together."
        text="Give each person access to the mailboxes they need."
      />
      <div className="panel padded">
        <h3>Invite a teammate</h3>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            const data = Object.fromEntries(new FormData(e.currentTarget));
            void run(async () => {
              const r = await api(
                "/workspaces/" + wid + "/invite",
                "POST",
                data,
              );
              setNotice(r.message);
            });
          }}
        >
          <input
            aria-label="Invite email"
            name="email"
            type="email"
            placeholder="colleague@company.com.au"
            required
          />
          <select aria-label="Role" name="role">
            <option value="member">Member</option>
            <option value="administrator">Administrator</option>
          </select>
          <button className="primary">
            Send invitation
            <ArrowUpRight size={16} />
          </button>
        </form>
      </div>
      <div className="panel">
        {members.map((m) => (
          <div className="team-row" key={m.id}>
            <div className="team-person">
              <span className="avatar">{initials(m.name)}</span>
              <div className="grow">
                <strong>{m.name}</strong>
                <small>{m.email}</small>
              </div>
              <Badge text={m.role} />
              {m.role !== "owner" && role === "owner" && (
                <>
                  <button
                    className="text-btn"
                    onClick={() =>
                      void run(async () => {
                        await api(
                          "/workspaces/" + wid + "/members/" + m.id,
                          "PATCH",
                          {
                            role:
                              m.role === "member" ? "administrator" : "member",
                          },
                        );
                        await load();
                      })
                    }
                  >
                    Make {m.role === "member" ? "administrator" : "member"}
                  </button>
                  <button
                    className="text-btn danger"
                    onClick={() =>
                      void run(async () => {
                        await api(
                          "/workspaces/" + wid + "/members/" + m.id,
                          "DELETE",
                        );
                        await load();
                      })
                    }
                  >
                    Remove
                  </button>
                </>
              )}
            </div>
            {m.role === "member" &&
              boxes.map((b: any) => {
                const p = permissions[b.id]?.find(
                  (p: any) => p.user_id === m.id,
                );
                return (
                  <div className="permission-row" key={b.id}>
                    <span>{b.email}</span>
                    <select
                      aria-label={"Access to " + b.email + " for " + m.name}
                      value={!p ? "none" : p.can_send ? "send" : "read"}
                      onChange={(e) => {
                        const v = e.target.value;
                        void run(async () => {
                          await api(
                            "/mailboxes/" + b.id + "/permissions/" + m.id,
                            "PUT",
                            { access: v !== "none", canSend: v === "send" },
                          );
                          await load();
                        });
                      }}
                    >
                      <option value="none">No access</option>
                      <option value="read">Read and monitor</option>
                      <option value="send">Read, draft and approve</option>
                    </select>
                  </div>
                );
              })}
          </div>
        ))}
      </div>
    </>
  );
}
function SettingsView({ work, boxes, run, onSaved, cfg }: any) {
  const [connections, setConnections] = useState<any[]>([]);
  useEffect(() => {
    void run(async () => setConnections(await api("/connections")));
  }, []);
  return (
    <>
      <PageTitle
        eyebrow="MAKE YOURSELF AT HOME"
        title="The way you work."
        text="Fine-tune your replies, local retention and connected tools."
      />
      {work?.role !== "member" && (
        <>
          <section className="panel padded">
            <h3>Workspace preferences</h3>
            <form
              key={work.id}
              onSubmit={(e) => {
                e.preventDefault();
                const f = Object.fromEntries(new FormData(e.currentTarget));
                void run(async () => {
                  await api("/workspaces/" + work.id, "PATCH", {
                    referenceMaterial: f.referenceMaterial,
                    aiDailyLimit: Number(f.aiDailyLimit),
                    notifications: f.notifications === "on",
                  });
                  await onSaved();
                });
              }}
            >
              <Field label="Reference material for suggested replies">
                <textarea
                  name="referenceMaterial"
                  defaultValue={work.settings.referenceMaterial || ""}
                  placeholder="Add confirmed policies and background information. Avoid secrets."
                />
              </Field>
              <div className="form-columns">
                <Field label="Daily AI draft limit">
                  <input
                    type="number"
                    min="1"
                    max="100"
                    name="aiDailyLimit"
                    defaultValue={work.settings.aiDailyLimit || 20}
                  />
                </Field>
                <Field label="AI provider status">
                  <span>
                    {cfg.aiEnabled
                      ? "Configured on the server"
                      : "Not configured — manual replies are available"}
                  </span>
                </Field>
              </div>
              <label className="checkbox">
                <input
                  type="checkbox"
                  name="notifications"
                  defaultChecked={work.settings.notifications !== false}
                />
                Show in-app monitoring indicators
              </label>
              <button className="primary">Save preferences</button>
            </form>
          </section>
          {boxes.map((b: any) => (
            <section className="panel padded" key={b.id}>
              <h3>{b.email}</h3>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = Object.fromEntries(new FormData(e.currentTarget));
                  void run(async () => {
                    await api("/mailboxes/" + b.id, "PATCH", {
                      signature: f.signature,
                      tone: f.tone,
                      retentionDays: Number(f.retentionDays),
                      pollSeconds: Number(f.pollSeconds),
                    });
                    await onSaved();
                  });
                }}
              >
                <Field label="Signature">
                  <textarea
                    name="signature"
                    defaultValue={b.settings.signature}
                  />
                </Field>
                <Field label="Reply tone">
                  <input name="tone" defaultValue={b.settings.tone} />
                </Field>
                <div className="form-columns">
                  <Field label="Retain local messages (days)">
                    <input
                      type="number"
                      name="retentionDays"
                      min="1"
                      max="365"
                      defaultValue={b.settings.retentionDays}
                    />
                  </Field>
                  <Field label="Check interval (seconds)">
                    <input
                      type="number"
                      name="pollSeconds"
                      min={cfg.minPollSeconds}
                      max="86400"
                      defaultValue={b.settings.pollSeconds}
                    />
                  </Field>
                </div>
                <p className="muted">
                  Retention removes local copies only. It does not delete
                  messages from your mail provider.
                </p>
                <button className="primary">Save mailbox preferences</button>
              </form>
            </section>
          ))}
        </>
      )}
      <section className="panel padded">
        <h3>ChatGPT connection</h3>
        <p>
          Connect ChatGPT to your authorised mailboxes using this server’s MCP
          endpoint.
        </p>
        <code className="endpoint">{location.origin}/mcp</code>
        <p className="muted">
          The deployed service must use HTTPS. Sign in and grant access during
          connection. Replies still need approval here.
        </p>
        {connections.map((c) => (
          <div key={c.client_id} className="connection-row">
            <span>{c.name || "Connected application"}</span>
            <button
              className="secondary"
              onClick={() =>
                void run(async () => {
                  await api("/connections/" + c.client_id, "DELETE");
                  setConnections(await api("/connections"));
                })
              }
            >
              Revoke access
            </button>
          </div>
        ))}
        {!connections.length && (
          <p className="muted">No active ChatGPT connections.</p>
        )}
      </section>
    </>
  );
}
function ActivityView({ wid, role, run }: any) {
  const [items, setItems] = useState<any[]>([]);
  useEffect(() => {
    if (role !== "member")
      void run(async () =>
        setItems(await api("/workspaces/" + wid + "/audit")),
      );
  }, [wid, role]);
  return (
    <>
      <PageTitle
        eyebrow="A CLEAR RECORD"
        title="Know what happened."
        text="A minimal activity trail, without storing email content in logs."
      />
      <section className="panel">
        {items.map((a, i) => (
          <div className="activity-row" key={i}>
            <Activity size={18} />
            <strong className="grow">{a.action.replaceAll(".", " · ")}</strong>
            <time>{stamp(a.created_at)}</time>
          </div>
        ))}
        {!items.length && (
          <Empty
            title="No activity to show"
            text={
              role === "member"
                ? "Activity logs are available to workspace administrators."
                : "Connections, approvals and sends will appear here."
            }
          />
        )}
      </section>
    </>
  );
}
function OAuthConsent({ token, run }: any) {
  const [pending, setPending] = useState<any>(null);
  useEffect(() => {
    void run(async () =>
      setPending(
        await api("/oauth/pending?token=" + encodeURIComponent(token)),
      ),
    );
  }, [token]);
  if (!pending) return null;
  return (
    <section className="panel padded">
      <h2>Connect {pending.clientName}?</h2>
      <p>
        This application can read your authorised mailboxes and prepare drafts.
        Sending requires your approval in Click Mail Monitor.
      </p>
      <p>Access renews automatically for up to 90 days. You can revoke this connection in Settings at any time. Password reset also revokes access.</p>
      <p className="muted">Return address: {pending.redirectUri}</p>
      <div className="card-actions">
        {[false, true].map((allow) => (
          <button
            key={String(allow)}
            className={allow ? "primary" : "secondary"}
            onClick={() =>
              void run(async () => {
                const r = await api("/oauth/consent", "POST", { token, allow });
                location.assign(r.redirect);
              })
            }
          >
            {allow ? "Allow connection" : "Cancel"}
          </button>
        ))}
      </div>
    </section>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
