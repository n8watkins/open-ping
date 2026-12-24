import { useFocusFirstField, useFocusReturn } from "../lib/useFormFocus";
import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  Loader2,
  Plus,
  Send,
  Pencil,
  Trash2,
  X,
  MessageSquare,
  Webhook,
  Mail,
  Smartphone,
  KeyRound,
  Power,
  PowerOff,
  CheckCircle2,
  XCircle,
  Bell,
  Hash,
  Users,
  Bot,
  ArrowRight,
} from "lucide-react";
import { useFetch } from "../lib/useFetch";
import { api, ApiError } from "../lib/api";
import { useBootstrap } from "../lib/bootstrap";
import { channelKindRefused, planLimitFromError, usePlan } from "../lib/plan-limits";
import { PlanLimitNotice } from "../components/PlanLimitNotice";
import type { PlanLimitBody } from "../../shared/hosted-contract";
import {
  isPushSupported,
  registerServiceWorker,
  subscribeToPush,
} from "../lib/push";
import { NotificationHelp } from "../components/NotificationHelp";
import { hasAppBridge } from "../lib/native-app";
import { enableAppPush } from "../lib/app-push";
import { Card, CardHeader, CardTitle } from "../components/ui/Card";
import { EmptyState } from "../components/ui/EmptyState";
import { useReloadOnUndoSettled, useUndo } from "../components/ui/UndoToast";
import { PageTitle } from "../components/ui/PageTitle";
import { formatRelativeTime } from "../lib/format";
import { cn } from "../lib/cn";
import {
  checkDiscordWebhookUrl,
  checkSlackWebhookUrl,
  checkTeamsWebhookUrl,
  checkTelegramBotToken,
  checkTelegramChatId,
  targetMessage,
} from "../../shared/channel-targets";

// ---------------------------------------------------------------------------
// Types (local - these mirror the server records but the client owns its view)
// ---------------------------------------------------------------------------

type ChannelType = "slack" | "teams" | "discord" | "telegram" | "email" | "webhook";

const CHANNEL_TYPES: readonly ChannelType[] = ["slack", "teams", "discord", "telegram", "email", "webhook"];

function isChannelType(t: string | undefined): t is ChannelType {
  return (CHANNEL_TYPES as readonly string[]).includes(t ?? "");
}

interface Channel {
  id: string;
  type: ChannelType | "push" | string;
  name: string | null;
  enabled: boolean;
  config: Record<string, unknown>;
  events: string[] | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
}

interface PushDevice {
  id: string;
  /** "fcm" for the OpenPing Android app (absent on an older Worker). */
  kind?: "webpush" | "fcm";
  label: string | null;
  userAgent: string | null;
  platform: string | null;
  createdAt: number;
  lastSuccessAt: number | null;
  disabled: boolean;
}

interface TestResult {
  state: "loading" | "done";
  ok?: boolean;
  error?: string;
}

const CHANNEL_META: Record<
  string,
  { label: string; icon: ReactNode }
> = {
  slack: { label: "Slack", icon: <Hash className="size-4" /> },
  teams: { label: "Microsoft Teams", icon: <Users className="size-4" /> },
  discord: { label: "Discord", icon: <MessageSquare className="size-4" /> },
  telegram: { label: "Telegram", icon: <Bot className="size-4" /> },
  webhook: { label: "Webhooks", icon: <Webhook className="size-4" /> },
  email: { label: "Email", icon: <Mail className="size-4" /> },
  push: { label: "Push", icon: <Bell className="size-4" /> },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function errMessage(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    const d = e.data as { error?: string; issues?: Array<{ message?: string }> } | null;
    // A validation failure carries a readable reason; show it, not "validation".
    const issue = d?.issues?.find((i) => typeof i.message === "string")?.message;
    if (issue) return issue;
    if (d && typeof d.error === "string") return d.error;
  }
  return e instanceof Error ? e.message : fallback;
}

/** Channel is healthy when it has never failed, or last success is newer. */
function channelHealthy(ch: Channel): boolean {
  if (ch.lastFailureAt == null) return true;
  if (ch.lastSuccessAt == null) return false;
  return ch.lastSuccessAt >= ch.lastFailureAt;
}

function cfgStr(config: Record<string, unknown>, key: string): string {
  const v = config[key];
  return typeof v === "string" ? v : "";
}

function metaFor(type: string) {
  return CHANNEL_META[type] ?? { label: type, icon: <Webhook className="size-4" /> };
}

function deviceName(d: PushDevice): string {
  if (d.label) return d.label;
  if (d.kind === "fcm") return "OpenPing app";
  if (d.platform) return d.platform;
  return "Unknown device";
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Integrations() {
  const { csrf } = useBootstrap();

  const {
    data: chData,
    loading: chLoading,
    error: chError,
    reload: reloadChannels,
  } = useFetch<{ channels: Channel[] }>("/api/channels");

  const { deleteLater, isPending } = useUndo();
  useReloadOnUndoSettled(reloadChannels);
  const channels = (chData?.channels ?? []).filter((ch) => !isPending(`channel:${ch.id}`));

  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const focusRoot = useFocusReturn<HTMLDivElement>(adding ? "new" : editingId);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [rowBusy, setRowBusy] = useState<Record<string, boolean>>({});

  async function testChannel(id: string) {
    setTestResults((m) => ({ ...m, [id]: { state: "loading" } }));
    try {
      const res = await api<{ ok: boolean; error?: string }>(
        `/api/channels/${id}/test`,
        { method: "POST", csrf: csrf ?? undefined },
      );
      setTestResults((m) => ({
        ...m,
        [id]: { state: "done", ok: res.ok, error: res.error },
      }));
    } catch (e) {
      setTestResults((m) => ({
        ...m,
        [id]: { state: "done", ok: false, error: errMessage(e, "Test failed") },
      }));
    }
  }

  async function toggleChannel(ch: Channel) {
    setRowBusy((m) => ({ ...m, [ch.id]: true }));
    try {
      await api(`/api/channels/${ch.id}`, {
        method: "PUT",
        csrf: csrf ?? undefined,
        json: { enabled: !ch.enabled },
      });
      await reloadChannels();
    } catch {
      /* surfaced on next load; keep UI responsive */
    } finally {
      setRowBusy((m) => ({ ...m, [ch.id]: false }));
    }
  }

  // Gone at once with an Undo toast; the server delete is sent when the toast closes.
  function deleteChannel(ch: Channel) {
    const name = ch.name ?? ch.type;
    deleteLater({
      keys: [`channel:${ch.id}`],
      message: `Channel “${name}” deleted`,
      commit: (keepalive) => api(`/api/channels/${ch.id}`, { method: "DELETE", csrf: csrf ?? undefined, keepalive }),
      failure: `Couldn't delete the channel “${name}”, so it's back. Try again.`,
    });
  }

  // Group channels by type, preserving a stable order.
  const groups = new Map<string, Channel[]>();
  for (const ch of channels) {
    const arr = groups.get(ch.type) ?? [];
    arr.push(ch);
    groups.set(ch.type, arr);
  }

  return (
    <div ref={focusRoot} className="mx-auto max-w-6xl">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <PageTitle description="Where OpenPing sends alerts: chat, email, webhooks and the devices you get push on.">
          Alerts
        </PageTitle>
        <Link
          to="/developers/webhooks"
          className="group inline-flex shrink-0 items-center gap-1.5 self-start text-sm text-ink-muted transition-colors hover:text-ink sm:self-auto"
        >
          Webhook payload and signatures
          <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
        </Link>
      </div>

      {/* ---- Notification channels --------------------------------------- */}
      <section className="mt-6 animate-enter">
        <Card>
          <CardHeader>
            <CardTitle as="h2">Notification channels</CardTitle>
            {!adding && (
              <button
                type="button"
                data-opens="new"
                onClick={() => {
                  setAdding(true);
                  setEditingId(null);
                }}
                className="inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-canvas transition-colors hover:bg-accent-hover"
              >
                <Plus className="size-4" />
                Add channel
              </button>
            )}
          </CardHeader>

          {adding && (
            <div className="mb-4">
              <ChannelForm
                existing={null}
                csrf={csrf ?? undefined}
                onSaved={() => {
                  setAdding(false);
                  void reloadChannels();
                }}
                onCancel={() => setAdding(false)}
              />
            </div>
          )}

          {chLoading && !chData ? (
            <ListSkeleton />
          ) : chError ? (
            <p className="rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down">
              Could not load channels: {chError}
            </p>
          ) : channels.length === 0 && !adding ? (
            <EmptyState
              icon={<Bell className="size-6 text-accent" />}
              title="No channels yet"
              description="Add a Slack, Microsoft Teams, Discord, Telegram, email or webhook channel to start receiving incident notifications."
            />
          ) : (
            <div className="space-y-5">
              {[...groups.entries()].map(([type, list]) => {
                const meta = metaFor(type);
                return (
                  <div key={type}>
                    <div className="mb-2 flex items-center gap-2 text-xs font-medium text-ink-muted">
                      {meta.icon}
                      {meta.label}
                    </div>
                    <div className="divide-y divide-line overflow-hidden rounded-lg border border-line">
                      {list.map((ch) =>
                        editingId === ch.id ? (
                          <div key={ch.id} className="p-3">
                            <ChannelForm
                              existing={ch}
                              csrf={csrf ?? undefined}
                              onSaved={() => {
                                setEditingId(null);
                                void reloadChannels();
                              }}
                              onCancel={() => setEditingId(null)}
                            />
                          </div>
                        ) : (
                          <ChannelRow
                            key={ch.id}
                            channel={ch}
                            busy={!!rowBusy[ch.id]}
                            test={testResults[ch.id]}
                            onTest={() => void testChannel(ch.id)}
                            onToggle={() => void toggleChannel(ch)}
                            onEdit={() => {
                              setEditingId(ch.id);
                              setAdding(false);
                            }}
                            onDelete={() => deleteChannel(ch)}
                          />
                        ),
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </section>

      {/* ---- Push devices ------------------------------------------------ */}
      <section className="mt-6 animate-enter [animation-delay:60ms]">
        <PushDevices csrf={csrf ?? undefined} />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Channel row
// ---------------------------------------------------------------------------

function ChannelRow({
  channel,
  busy,
  test,
  onTest,
  onToggle,
  onEdit,
  onDelete,
}: {
  channel: Channel;
  busy: boolean;
  test: TestResult | undefined;
  onTest: () => void;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const healthy = channelHealthy(channel);
  const chatId = cfgStr(channel.config, "chatId");
  const target =
    cfgStr(channel.config, "to") ||
    (channel.type === "email"
      ? ""
      : channel.type === "telegram" && chatId
        ? `Chat ${chatId}`
        : "Destination stored securely");

  return (
    <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-start gap-3">
        <span
          className={cn(
            "mt-1.5 size-2 shrink-0 rounded-full",
            !channel.enabled ? "bg-paused" : healthy ? "bg-up" : "bg-down",
          )}
          title={
            !channel.enabled
              ? "Disabled"
              : healthy
                ? "Healthy"
                : channel.lastError ?? "Failing"
          }
        />
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">
              {channel.name ?? metaFor(channel.type).label}
            </span>
            {!channel.enabled && (
              <span className="rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[10px] text-ink-faint">
                Disabled
              </span>
            )}
          </div>
          {target && (
            <div className="truncate text-xs text-ink-faint">{target}</div>
          )}
          {channel.enabled && !healthy && channel.lastError && (
            <div className="mt-0.5 truncate text-xs text-down">
              {channel.lastError}
            </div>
          )}
          {test?.state === "done" && (
            <div
              className={cn(
                "mt-1 flex items-center gap-1.5 text-xs",
                test.ok ? "text-up" : "text-down",
              )}
            >
              {test.ok ? (
                <CheckCircle2 className="size-3.5" />
              ) : (
                <XCircle className="size-3.5" />
              )}
              {test.ok ? "Test delivered" : test.error ?? "Test failed"}
            </div>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <IconButton title="Send test" onClick={onTest} disabled={busy}>
          {test?.state === "loading" ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Send className="size-4" />
          )}
        </IconButton>
        <IconButton
          title={channel.enabled ? "Disable" : "Enable"}
          onClick={onToggle}
          disabled={busy}
        >
          {channel.enabled ? (
            <PowerOff className="size-4" />
          ) : (
            <Power className="size-4" />
          )}
        </IconButton>
        <span data-opens={channel.id} className="contents">
          <IconButton title="Edit" onClick={onEdit} disabled={busy}>
            <Pencil className="size-4" />
          </IconButton>
        </span>
        <IconButton title={`Delete ${channel.name ?? channel.type}`} onClick={onDelete} disabled={busy} danger>
          <Trash2 className="size-4" />
        </IconButton>
      </div>
    </div>
  );
}

function IconButton({
  children,
  title,
  onClick,
  disabled,
  danger,
}: {
  children: ReactNode;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "grid size-8 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-40",
        danger && "hover:text-down",
      )}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Add / edit channel form
// ---------------------------------------------------------------------------

function ChannelForm({
  existing,
  csrf,
  onSaved,
  onCancel,
}: {
  existing: Channel | null;
  csrf: string | undefined;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const isEdit = existing != null;
  const formRef = useFocusFirstField<HTMLDivElement>();
  // Hosted mode: a new channel starts on a kind the plan includes.
  const plan = usePlan();
  const initialType: ChannelType = isChannelType(existing?.type)
    ? existing.type
    : (CHANNEL_TYPES.find((t) => !channelKindRefused(plan, t)) ?? "slack");

  const [type, setType] = useState<ChannelType>(initialType);
  const [name, setName] = useState(existing?.name ?? "");
  const [url, setUrl] = useState(existing ? cfgStr(existing.config, "url") : "");
  const [secret, setSecret] = useState(
    existing ? cfgStr(existing.config, "secret") : "",
  );
  const [botToken, setBotToken] = useState("");
  const [chatId, setChatId] = useState(existing ? cfgStr(existing.config, "chatId") : "");
  const [to, setTo] = useState(existing ? cfgStr(existing.config, "to") : "");
  const [from, setFrom] = useState(
    existing ? cfgStr(existing.config, "from") : "",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A kind the plan doesn't include: known when it's picked, or answered by the server (402).
  const [refused, setRefused] = useState<PlanLimitBody | null>(null);
  const kindLimit = isEdit ? null : (refused ?? channelKindRefused(plan, type));

  function buildConfig(): Record<string, unknown> {
    if (type === "discord" || type === "slack" || type === "teams") return { url: url.trim() };
    // A blank token on edit keeps the stored one.
    if (type === "telegram") return { botToken: botToken.trim(), chatId: chatId.trim() };
    if (type === "webhook")
      return secret.trim()
        ? { url: url.trim(), secret: secret.trim() }
        : { url: url.trim() };
    return from.trim() ? { to: to.trim(), from: from.trim() } : { to: to.trim() };
  }

  /** The same destination checks the server runs, for an instant answer. */
  function localProblem(): string | null {
    const u = url.trim();
    if (type === "discord" && u) return targetMessage(checkDiscordWebhookUrl(u));
    if (type === "slack" && u) return targetMessage(checkSlackWebhookUrl(u));
    if (type === "teams" && u) return targetMessage(checkTeamsWebhookUrl(u));
    if (type === "telegram") {
      const t = botToken.trim();
      return (t ? targetMessage(checkTelegramBotToken(t)) : null) ?? targetMessage(checkTelegramChatId(chatId.trim()));
    }
    return null;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = localProblem();
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const config = buildConfig();
      const trimmedName = name.trim();
      if (isEdit && existing) {
        await api(`/api/channels/${existing.id}`, {
          method: "PUT",
          csrf,
          json: { name: trimmedName || undefined, config },
        });
      } else {
        await api("/api/channels", {
          method: "POST",
          csrf,
          json: { type, name: trimmedName || undefined, config },
        });
      }
      onSaved();
    } catch (err) {
      const limit = planLimitFromError(err);
      if (limit) setRefused(limit);
      else setError(errMessage(err, "Could not save channel."));
    } finally {
      setSaving(false);
    }
  }

  const formClass = "space-y-3 rounded-lg border border-line bg-surface-2/40 p-4";
  const head = (
    <div className="flex items-center justify-between">
      <h3 className="text-sm font-medium">
        {isEdit ? "Edit channel" : "Add channel"}
      </h3>
      <button
        type="button"
        onClick={onCancel}
        className="grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-surface-2 hover:text-ink"
        aria-label="Cancel"
      >
        <X className="size-4" />
      </button>
    </div>
  );
  const typeField = !isEdit && (
    <Field label="Type">
      <select
        name="type"
        value={type}
        onChange={(e) => {
          setType(e.target.value as ChannelType);
          setError(null);
          setRefused(null);
        }}
        className="input"
      >
        {CHANNEL_TYPES.map((t) => (
          <option key={t} value={t}>
            {t === "webhook" ? "Webhook" : metaFor(t).label}
            {channelKindRefused(plan, t) ? " (upgrade)" : ""}
          </option>
        ))}
      </select>
    </Field>
  );

  // Hosted mode, a kind the plan doesn't include: the way to it, not a form that can't be saved.
  if (kindLimit) {
    return (
      <div ref={formRef}>
        <div className={formClass}>
          {head}
          {typeField}
          <PlanLimitNotice limit={kindLimit} />
        </div>
      </div>
    );
  }

  return (
    <div ref={formRef}>
    <form onSubmit={submit} className={formClass}>
      {head}

      {typeField}

      <Field label="Name">
        <input
          name="name"
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={`e.g. On-call ${type === "webhook" || type === "email" ? "alerts" : metaFor(type).label}`}
          className="input"
        />
      </Field>

      {type === "discord" && (
        <Field label="Discord webhook URL">
          <input
            name="url"
            autoComplete="off"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={
              isEdit
                ? "Leave blank to keep the current URL"
                : "https://discord.com/api/webhooks/..."
            }
            type="url"
            required={!isEdit}
            className="input"
          />
        </Field>
      )}

      {type === "slack" && (
        <>
          <SetupSteps title="How to get a Slack webhook URL">
            <li>
              Open <ExternalLink href="https://api.slack.com/apps">api.slack.com/apps</ExternalLink>,
              choose <b>Create New App</b>, then <b>From scratch</b>, and pick your workspace.
            </li>
            <li>
              Open <b>Incoming Webhooks</b> and turn on <b>Activate Incoming Webhooks</b>.
            </li>
            <li>
              Click <b>Add New Webhook</b>, choose the channel for alerts and click <b>Allow</b>.
            </li>
            <li>Copy the webhook URL and paste it below.</li>
          </SetupSteps>
          <Field label="Slack webhook URL">
            <input
              name="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={
                isEdit
                  ? "Leave blank to keep the current URL"
                  : "https://hooks.slack.com/services/..."
              }
              type="url"
              required={!isEdit}
              autoComplete="off"
              spellCheck={false}
              className="input"
            />
          </Field>
        </>
      )}

      {type === "teams" && (
        <>
          <SetupSteps title="How to get a Teams Workflows URL">
            <li>
              In Teams, open the channel, click <b>...</b> next to its name and choose <b>Workflows</b>.
            </li>
            <li>
              Pick the template <b>Send webhook alerts to a channel</b> (or{" "}
              <b>Post to a channel when a webhook request is received</b>).
            </li>
            <li>Name it, confirm the team and channel, and click <b>Add workflow</b>.</li>
            <li>
              Copy the URL it shows and paste it below. Its address is on{" "}
              <code className="font-mono">environment.api.powerplatform.com</code>{" "}
              (or <code className="font-mono">logic.azure.com</code> for an Azure Logic App).
              Old Office 365 connector URLs (<code className="font-mono">webhook.office.com</code>) are retired and won't work.
            </li>
          </SetupSteps>
          <Field label="Workflows webhook URL">
            <input
              name="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={
                isEdit
                  ? "Leave blank to keep the current URL"
                  : "https://....environment.api.powerplatform.com/..."
              }
              type="url"
              required={!isEdit}
              autoComplete="off"
              spellCheck={false}
              className="input"
            />
          </Field>
        </>
      )}

      {type === "telegram" && (
        <>
          <SetupSteps title="How to get a bot token and chat id">
            <li>
              In Telegram, message <ExternalLink href="https://t.me/BotFather">@BotFather</ExternalLink>,
              send <code className="font-mono">/newbot</code> and follow the prompts. It replies with the bot token.
            </li>
            <li>
              Add the bot to your group, or as an administrator to your channel. For a private chat, open the bot and press <b>Start</b>.
            </li>
            <li>
              Send a message there, then open{" "}
              <code className="font-mono [overflow-wrap:anywhere]">https://api.telegram.org/bot&lt;token&gt;/getUpdates</code>{" "}
              in your browser. The chat id is the number in{" "}
              <code className="font-mono">"chat":{"{"}"id": ...{"}"}</code>.
              Groups are negative and channels start with -100. A public channel can use its @name instead.
            </li>
          </SetupSteps>
          <Field label="Bot token">
            <input
              name="botToken"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={isEdit ? "Leave blank to keep the current token" : "123456789:AA..."}
              type="password"
              required={!isEdit}
              autoComplete="off"
              spellCheck={false}
              className="input"
            />
          </Field>
          <Field label="Chat id">
            <input
              name="chatId"
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
              placeholder="-1001234567890 or @channelname"
              required
              autoComplete="off"
              spellCheck={false}
              className="input"
            />
          </Field>
        </>
      )}

      {type === "webhook" && (
        <>
          <Field label="Webhook URL">
            <input
              name="url"
              autoComplete="off"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={
                isEdit
                  ? "Leave blank to keep the current URL"
                  : "https://example.com/hooks/openping"
              }
              type="url"
              required={!isEdit}
              className="input"
            />
          </Field>
          <Field label="Signing secret (optional)">
            <input
              name="secret"
              autoComplete="off"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="Used to sign the payload (HMAC)"
              className="input"
            />
          </Field>
        </>
      )}

      {type === "email" && (
        <>
          <Field label="Recipient address">
            <input
              name="to"
              autoComplete="off"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              placeholder="alerts@example.com"
              type="email"
              required
              className="input"
            />
          </Field>
          {/* OpenPing Hosted sends from its own verified address. */}
          {!plan && (
            <Field label="From address (optional)">
              <input
                name="from"
                autoComplete="off"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                placeholder="openping@example.com"
                type="email"
                className="input"
              />
            </Field>
          )}
        </>
      )}

      {error && (
        <p className="rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down">
          {error}
        </p>
      )}

      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-lg bg-accent px-3.5 py-2 text-sm font-medium text-canvas transition-colors hover:bg-accent-hover disabled:opacity-60"
        >
          {saving && <Loader2 className="size-4 animate-spin" />}
          {isEdit ? "Save changes" : "Add channel"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg px-3 py-2 text-sm text-ink-muted transition-colors hover:text-ink"
        >
          Cancel
        </button>
      </div>
    </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Push devices
// ---------------------------------------------------------------------------

function PushDevices({ csrf }: { csrf: string | undefined }) {
  const {
    data: vapidData,
    loading: vapidLoading,
    reload: reloadVapid,
  } = useFetch<{ publicKey: string | null }>("/api/push/vapid-public-key");
  const {
    data: devData,
    loading: devLoading,
    error: devListError,
    reload: reloadDevices,
  } = useFetch<{ devices: PushDevice[] }>("/api/push/devices");

  const publicKey = vapidData?.publicKey ?? null;
  const { deleteLater, isPending } = useUndo();
  useReloadOnUndoSettled(reloadDevices);
  const devices = (devData?.devices ?? []).filter((d) => !isPending(`device:${d.id}`));
  const supported = isPushSupported();
  // Inside the Android app the web view has no Web Push; the app's own
  // notifications (FCM) take its place, when this install can send them.
  const inApp = hasAppBridge();
  const { data: fcm } = useFetch<{ available: boolean; projectId: string | null }>(inApp ? "/api/push/fcm" : null);

  const [vapidBusy, setVapidBusy] = useState(false);
  const [enableBusy, setEnableBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rowBusy, setRowBusy] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});

  async function generateVapid() {
    setVapidBusy(true);
    setError(null);
    try {
      await api("/api/push/generate-vapid", {
        method: "POST",
        csrf,
      });
      await reloadVapid();
    } catch (e) {
      setError(errMessage(e, "Could not generate VAPID keys."));
    } finally {
      setVapidBusy(false);
    }
  }

  async function enableThisDevice() {
    setEnableBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (!supported) {
        setError("Push notifications aren't supported in this browser.");
        return;
      }
      if (!publicKey) {
        setError("Generate VAPID keys before enabling push.");
        return;
      }
      const reg = await registerServiceWorker();
      if (!reg) {
        setError("Could not register the service worker.");
        return;
      }
      const sub = await subscribeToPush(publicKey);
      if (!sub) {
        setError("Push permission was denied or unavailable.");
        return;
      }
      await api("/api/push/subscribe", {
        method: "POST",
        csrf,
        json: { endpoint: sub.endpoint, keys: sub.keys },
      });
      setNotice("This device is now subscribed to push notifications.");
      await reloadDevices();
    } catch (e) {
      setError(errMessage(e, "Could not enable push on this device."));
    } finally {
      setEnableBusy(false);
    }
  }

  async function enableInApp() {
    setEnableBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await enableAppPush(csrf);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setNotice("This phone now gets OpenPing alerts as notifications from the app.");
      await reloadDevices();
    } finally {
      setEnableBusy(false);
    }
  }

  async function testDevice(id: string) {
    setTestResults((m) => ({ ...m, [id]: { state: "loading" } }));
    try {
      const res = await api<{ ok: boolean; error?: string }>(
        `/api/push/devices/${id}/test`,
        { method: "POST", csrf },
      );
      setTestResults((m) => ({
        ...m,
        [id]: { state: "done", ok: res.ok, error: res.error },
      }));
      await reloadDevices();
    } catch (e) {
      setTestResults((m) => ({
        ...m,
        [id]: { state: "done", ok: false, error: errMessage(e, "Test failed") },
      }));
    }
  }

  async function toggleDevice(d: PushDevice) {
    setRowBusy((m) => ({ ...m, [d.id]: true }));
    try {
      await api(`/api/push/devices/${d.id}/${d.disabled ? "enable" : "disable"}`, {
        method: "POST",
        csrf,
      });
      await reloadDevices();
    } catch (e) {
      setError(errMessage(e, "Could not update device."));
    } finally {
      setRowBusy((m) => ({ ...m, [d.id]: false }));
    }
  }

  // Gone at once with an Undo toast; the device is removed when the toast closes.
  function removeDevice(d: PushDevice) {
    setError(null);
    deleteLater({
      keys: [`device:${d.id}`],
      message: `“${deviceName(d)}” removed`,
      commit: (keepalive) => api(`/api/push/devices/${d.id}`, { method: "DELETE", csrf, keepalive }),
      failure: `Couldn't remove “${deviceName(d)}”, so it's back. Try again.`,
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">Push devices</CardTitle>
        <div className="flex items-center gap-2">
          {inApp && (
            <button
              type="button"
              onClick={() => void enableInApp()}
              disabled={enableBusy || !fcm?.available}
              className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-canvas transition-colors hover:bg-accent-hover disabled:opacity-60"
            >
              {enableBusy ? <Loader2 className="size-4 animate-spin" /> : <Smartphone className="size-4" />}
              Turn on for this phone
            </button>
          )}
          {!inApp && publicKey == null && !vapidLoading && (
            <button
              type="button"
              onClick={() => void generateVapid()}
              disabled={vapidBusy}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-canvas transition-colors hover:bg-accent-hover disabled:opacity-60"
            >
              {vapidBusy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <KeyRound className="size-4" />
              )}
              Enable push / generate keys
            </button>
          )}
          {!inApp && publicKey != null && (
            <button
              type="button"
              onClick={() => void enableThisDevice()}
              disabled={enableBusy || !supported}
              title={supported ? undefined : "Not supported in this browser"}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-canvas transition-colors hover:bg-accent-hover disabled:opacity-60"
            >
              {enableBusy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Smartphone className="size-4" />
              )}
              Enable on this device
            </button>
          )}
        </div>
      </CardHeader>

      {error && (
        <p
          role="alert"
          className="mb-3 rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down"
        >
          {error}
        </p>
      )}
      {notice && (
        <p
          role="status"
          className="mb-3 rounded-lg border border-up/40 bg-up/10 px-3 py-2 text-sm text-up"
        >
          {notice}
        </p>
      )}
      {inApp ? (
        <p className="mb-4 text-sm leading-relaxed text-ink-muted">
          {fcm && !fcm.available
            ? "This OpenPing can't send notifications to the Android app yet: its owner adds a Firebase service account (FCM_SERVICE_ACCOUNT, see docs/ANDROID.md). Alerts by email, chat and webhook work as usual."
            : "The OpenPing app shows this OpenPing's alerts as Android notifications. Tap one to open what it's about. You can turn them off here or in Android's settings."}
        </p>
      ) : (
        <NotificationHelp />
      )}

      {devLoading && !devData ? (
        <ListSkeleton />
      ) : devListError ? (
        <p className="rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down">
          Could not load devices: {devListError}
        </p>
      ) : devices.length === 0 ? (
        <EmptyState
          icon={<Smartphone className="size-6 text-accent" />}
          title="No push devices"
          description="Enable push on this device to receive incident notifications even when OpenPing isn't open."
        />
      ) : (
        <div className="divide-y divide-line overflow-hidden rounded-lg border border-line">
          {devices.map((d) => {
            const test = testResults[d.id];
            return (
              <div
                key={d.id}
                className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">
                      {deviceName(d)}
                    </span>
                    {d.disabled && (
                      <span className="rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[10px] text-ink-faint">
                        Disabled
                      </span>
                    )}
                  </div>
                  {d.userAgent && (
                    <div className="truncate text-xs text-ink-faint">
                      {d.userAgent}
                    </div>
                  )}
                  <div className="mt-0.5 text-xs text-ink-faint">
                    Added {formatRelativeTime(d.createdAt)}
                    {d.lastSuccessAt
                      ? ` · last push ${formatRelativeTime(d.lastSuccessAt)}`
                      : ""}
                  </div>
                  {test?.state === "done" && (
                    <div
                      className={cn(
                        "mt-1 flex items-center gap-1.5 text-xs",
                        test.ok ? "text-up" : "text-down",
                      )}
                    >
                      {test.ok ? (
                        <CheckCircle2 className="size-3.5" />
                      ) : (
                        <XCircle className="size-3.5" />
                      )}
                      {test.ok ? "Test delivered" : test.error ?? "Test failed"}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <IconButton
                    title="Send test"
                    onClick={() => void testDevice(d.id)}
                    disabled={!!rowBusy[d.id]}
                  >
                    {test?.state === "loading" ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Send className="size-4" />
                    )}
                  </IconButton>
                  <IconButton
                    title={d.disabled ? "Enable" : "Disable"}
                    onClick={() => void toggleDevice(d)}
                    disabled={!!rowBusy[d.id]}
                  >
                    {d.disabled ? (
                      <Power className="size-4" />
                    ) : (
                      <PowerOff className="size-4" />
                    )}
                  </IconButton>
                  <IconButton
                    title="Remove"
                    onClick={() => removeDevice(d)}
                    disabled={!!rowBusy[d.id]}
                    danger
                  >
                    <Trash2 className="size-4" />
                  </IconButton>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Shared field wrapper
// ---------------------------------------------------------------------------

function ListSkeleton() {
  return (
    <div className="space-y-2" aria-busy="true" aria-label="Loading">
      {[0, 1, 2].map((i) => (
        <div key={i} className="skeleton h-14" style={{ opacity: 1 - i * 0.2 }} />
      ))}
    </div>
  );
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="font-medium text-accent hover:underline">
      {children}
    </a>
  );
}

/** Collapsible setup instructions shown above a provider's fields. */
function SetupSteps({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="rounded-lg border border-line bg-surface px-3 py-2 text-xs leading-relaxed text-ink-muted" open>
      <summary className="cursor-pointer select-none font-medium text-ink">{title}</summary>
      <ol className="mt-2 list-decimal space-y-1.5 pl-4">{children}</ol>
    </details>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-ink-muted">
        {label}
      </span>
      {children}
    </label>
  );
}
