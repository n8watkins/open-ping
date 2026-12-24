import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, LogOut, Smartphone, Terminal } from "lucide-react";
import { api } from "../../lib/api";
import { useBootstrap } from "../../lib/bootstrap";
import { useFetch } from "../../lib/useFetch";
import { Card, CardHeader, CardTitle } from "../../components/ui/Card";
import { PasskeysCard } from "../../components/PasskeysCard";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { EncryptionCard } from "./EncryptionCard";
import { ErrorBanner, SecondaryButton, errMessage, plural } from "./shared";
import { sessionDevice } from "../../lib/session-device";
import { formatRelativeTime } from "../../lib/format";

const KIND_LABEL: Record<string, string> = {
  github: "GitHub",
  email: "an email link",
  passkey: "a passkey",
};

/** Settings > Sign-in & security: passkeys, sessions, API tokens and encryption keys. */
export default function SecuritySettings() {
  const { csrf } = useBootstrap();
  return (
    <div className="stagger space-y-6 [&>*]:animate-enter">
      <PasskeysCard csrf={csrf ?? undefined} />
      <SessionsCard csrf={csrf ?? undefined} />
      <ApiTokensPointer />
      <section id="encryption" className="scroll-mt-6">
        <EncryptionCard csrf={csrf ?? undefined} />
      </section>
    </div>
  );
}

/** This session, and signing every session out at once. */
function SessionsCard({ csrf }: { csrf: string | undefined }) {
  const { me } = useBootstrap();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [confirming, setConfirming] = useState(false);

  async function signOutEverywhere() {
    setBusy(true);
    setError(null);
    try {
      await api("/api/auth/logout-all", { method: "POST", csrf });
      window.location.assign("/login");
    } catch (e) {
      setError(errMessage(e, "Could not sign out everywhere."));
      setBusy(false);
    }
  }

  return (
    <section id="sessions" className="scroll-mt-6">
      <Card className="p-5">
        <CardHeader>
          <CardTitle as="h2">Sessions</CardTitle>
        </CardHeader>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-ink-muted">
            {me?.identity ? (
              <>
                Signed in as <span className="font-medium text-ink">{me.identity}</span>
                {me.identityKind ? ` with ${KIND_LABEL[me.identityKind] ?? me.identityKind}` : ""}.
              </>
            ) : (
              "Signed in."
            )}
            {me?.expiresAt ? (
              <span className="block text-xs text-ink-faint">
                This session expires on {new Date(me.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}.
              </span>
            ) : null}
          </p>
          <SecondaryButton onClick={() => setConfirming(true)} disabled={busy} className="self-start sm:self-auto">
            <LogOut className="size-4" />
            Sign out everywhere
          </SecondaryButton>
        </div>
        {error && (
          <div className="mt-3">
            <ErrorBanner>{error}</ErrorBanner>
          </div>
        )}
        <SessionList csrf={csrf} />
      </Card>
      <ConfirmDialog
        open={confirming}
        title="Sign out everywhere?"
        confirmLabel="Sign out everywhere"
        busy={busy}
        error={error}
        onConfirm={() => void signOutEverywhere()}
        onCancel={() => setConfirming(false)}
      >
        <p>Every browser and app signed in to OpenPing, this one included, is signed out and has to sign in again. API tokens keep working.</p>
      </ConfirmDialog>
    </section>
  );
}

interface SessionSummary {
  id: string;
  identityKind: string;
  via: "app" | null;
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  current: boolean;
}

/** Every signed-in browser and OpenPing app, each with its own sign-out. */
function SessionList({ csrf }: { csrf: string | undefined }) {
  const { data, error: loadError, reload } = useFetch<{ sessions: SessionSummary[] }>("/api/auth/sessions");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sessions = data?.sessions ?? [];
  const [confirming, setConfirming] = useState<SessionSummary | null>(null);

  async function signOut(s: SessionSummary) {
    setConfirming(null);
    setBusy(s.id);
    setError(null);
    try {
      await api(`/api/auth/sessions/${s.id}`, { method: "DELETE", csrf });
      if (s.current) {
        window.location.assign("/login");
        return;
      }
      await reload();
    } catch (e) {
      setError(errMessage(e, "Could not sign that session out."));
    } finally {
      setBusy(null);
    }
  }

  if (loadError) return null;
  if (!data) return null;
  return (
    <div className="mt-5 border-t border-line pt-4">
      <h3 className="text-sm font-semibold text-ink">Signed in now</h3>
      <p className="mt-1 text-xs text-ink-faint">
        Each browser and OpenPing app signed in here. Sign out any you don't recognise.
      </p>
      {error && (
        <div className="mt-3">
          <ErrorBanner>{error}</ErrorBanner>
        </div>
      )}
      <ul className="mt-3 divide-y divide-line overflow-hidden rounded-lg border border-line">
        {sessions.map((s) => (
          <li key={s.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              {s.via === "app" && <Smartphone className="size-4 shrink-0 text-accent" aria-hidden />}
              <div className="min-w-0">
                <p className="text-sm font-medium break-words text-ink">
                  {sessionDevice(s.userAgent, s.via)}
                  {s.current && <span className="ml-2 text-xs font-normal whitespace-nowrap text-up">This one</span>}
                </p>
                <p className="text-xs leading-relaxed text-ink-faint">
                  Signed in {formatRelativeTime(s.createdAt)} with {KIND_LABEL[s.identityKind] ?? s.identityKind}
                  {s.lastSeenAt ? `, last used ${formatRelativeTime(s.lastSeenAt)}` : ""}
                </p>
              </div>
            </div>
            <SecondaryButton
              onClick={() => setConfirming(s)}
              disabled={busy !== null}
              className="shrink-0"
              aria-label={`Sign out ${sessionDevice(s.userAgent, s.via)}`}
            >
              Sign out
            </SecondaryButton>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={confirming !== null}
        title={confirming?.current ? "Sign out of this browser?" : `Sign out ${confirming ? sessionDevice(confirming.userAgent, confirming.via) : "that session"}?`}
        confirmLabel="Sign out"
        tone="default"
        onConfirm={() => confirming && void signOut(confirming)}
        onCancel={() => setConfirming(null)}
      >
        <p>
          {confirming?.current
            ? "You'll go to the sign-in page and need your passkey or sign-in link to come back."
            : "That browser or app is signed out at once and has to sign in again to see OpenPing."}
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** API tokens are credentials too (scoped, managed under Developers). */
function ApiTokensPointer() {
  const { data } = useFetch<{ tokens: unknown[]; secretConfigured: boolean }>("/api/api-tokens");
  const count = data?.tokens.length ?? 0;
  const line = !data
    ? "Tokens for the CLI, MCP clients and scripts."
    : count === 0 && !data.secretConfigured
      ? "No API tokens. The CLI, MCP clients and scripts need one."
      : [count ? `${plural(count, "token")} created in the app` : null, data.secretConfigured ? "the API_TOKEN secret is set" : null]
          .filter(Boolean)
          .join(", ")
          .replace(/^./, (c) => c.toUpperCase()) + ".";
  return (
    <Link
      to="/developers/tokens"
      className="group flex items-center gap-3 rounded-card border border-line bg-surface px-5 py-4 transition-colors duration-150 hover:border-accent/40 hover:bg-surface-2/60"
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent">
        <Terminal className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-ink">API tokens</span>
        <span className="block text-sm text-ink-muted">{line}</span>
      </span>
      <ArrowRight
        aria-hidden
        className="size-4 shrink-0 text-ink-faint transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-ink"
      />
    </Link>
  );
}
