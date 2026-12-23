import { CaretDownIcon, KeyIcon, PencilSimpleIcon, PlusIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { t } from "../../../../src/i18n/index.ts";
import { useApi, useQuery } from "../../api/client";
import { useUser } from "../../shell/UserContext";
import type { HelperReadiness, LoginScopes, RunnerInfo, UsageWindow } from "../../api/types";
import { Badge, type Tone } from "../../ui/atoms/Badge";
import { Button } from "../../ui/atoms/Button";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Input } from "../../ui/atoms/Input";
import { Switch } from "../../ui/atoms/Switch";
import { TimeAgo } from "../../ui/atoms/TimeAgo";
import { Block } from "../../ui/molecules/Block";
import { CheckRow } from "../../ui/molecules/CheckRow";
import { CodeBlock } from "../../ui/molecules/CodeBlock";
import { ConfirmButton } from "../../ui/molecules/ConfirmButton";
import { clock, day, nowMs } from "../../lib/format";
import { useWrite } from "../../lib/hooks";
import { cn } from "../../ui/cn";
import { Fold } from "./Fold";
import { SectionTitle, touch } from "./SectionTitle";
import { loginCommand, RunnerSetup } from "./Setup";

/** A runner made this recently carries a "new" badge, so one the user did not add stands out. */
const NEW_MS = 24 * 3600_000;

const PLATFORMS: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" };
export const platform = (p: string) => PLATFORMS[p] ?? p;

const readinessBadge = (h: RunnerInfo): { text: string; tone: Tone } => {
  if (!h.readiness) return { text: "No status yet", tone: "neutral" };
  if (!h.fresh) return { text: "Not running", tone: "neutral" };
  const until = (word: string) => `${word}${h.until ? ` until ${clock(h.until)}` : ""}`;
  const map: Record<HelperReadiness, { text: string; tone: Tone }> = {
    ready: { text: "Ready", tone: "ok" },
    "quota-held": { text: until("Holding"), tone: "warn" },
    paused: { text: until("Paused"), tone: "warn" },
    "cooled-off": { text: until("Cooling off"), tone: "warn" },
    "sandbox-failed": { text: "Sandbox check failed", tone: "bad" },
    "version-refused": { text: "Runner too old", tone: "bad" },
    "harness-missing": { text: "Harness missing", tone: "bad" },
    failing: { text: until("Calls failing"), tone: "bad" },
    "login-refresh": { text: until("Waiting for login refresh"), tone: "warn" },
  };
  return map[h.readiness];
};

const used = (w: UsageWindow | null | undefined) => (w ? `${Math.round(w.usedPercent)}%` : "–");

export const AGENT = "Agent access";
/** The highest Max calls at once (MAX_CALLS_MAX on the server). */
const MAX_CALLS = 64;
export const ANSWER = "Can send commands";
/** Answering works only through agent access: ticking it ticks agent access, and unticking agent access unticks it. */
export const withAgent = (s: LoginScopes, agent: boolean): LoginScopes => ({ agent, answer: agent && s.answer });
export const withAnswer = (s: LoginScopes, answer: boolean): LoginScopes => ({ agent: s.agent || answer, answer });

/** The approval of a device login (`?runner=CODE`, the link `autocraft login` and `autocraft setup` print), above the page's sections. */
export function PendingLogin() {
  const [sp, setSp] = useSearchParams();
  const code = sp.get("runner")?.trim() || null;
  const { data } = useQuery("runners", (a) => a.runners.list());
  if (!code) return null;
  const close = () => {
    const next = new URLSearchParams(sp);
    next.delete("runner");
    setSp(next, { replace: true });
  };
  return (
    <Block dense flush className="mt-4" title={<SectionTitle icon={KeyIcon}>{t("Approve a login")}</SectionTitle>}>
      <ApprovalCard key={code} code={code} answering={!!data?.answering} onDone={close} />
    </Block>
  );
}

/** The user's Task Runners (credentials that run model calls), each with its status and quota, and the setup steps. */
export function TaskRunners() {
  const { data, error } = useQuery("runners", (a) => a.runners.list());
  const { role } = useUser();
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const runners = data?.runners.filter((r) => r.taskRunner) ?? [];
  const title = (
    <SectionTitle icon={TerminalWindowIcon}>
      {t("Task Runners")} <span className="font-normal text-ink/55">{t("optional")}</span>
    </SectionTitle>
  );
  const aside = role !== "viewer" && data && !adding && (
    <Button ref={addButton} size="sm" icon={PlusIcon} onClick={() => setAdding(true)} className={touch}>
      {t("Add Task Runner")}
    </Button>
  );
  return (
    <Block dense flush className="mt-4" title={title} aside={aside}>
      {adding && (
        <AddRunner
          answering={!!data?.answering}
          onDone={() => {
            setAdding(false);
            requestAnimationFrame(() => addButton.current?.focus());
          }}
        />
      )}
      <ErrorLine error={error?.message} className="px-3 pt-2" />
      {runners.length > 0 ? (
        <>
          <ul>
            {runners.map((r) => (
              <RunnerRow key={r.tokenId} r={r} answering={!!data?.answering} />
            ))}
          </ul>
          <Fold className="border-t border-line px-3 py-1" title={t("Set up another Task Runner")}>
            <RunnerSetup className="px-0" />
          </Fold>
        </>
      ) : (
        data && (
          <>
            <h3 className="px-3 pt-3 text-sm font-medium">{t("Set up a Task Runner")}</h3>
            <RunnerSetup />
          </>
        )
      )}
    </Block>
  );
}

/**
 * Adds a Task Runner: a name and its scopes, then its login command, with its credential, shown this once. Escape or Cancel
 * closes the form; Done closes the command.
 */
function AddRunner({ answering, onDone }: { answering: boolean; onDone: () => void }) {
  const api = useApi();
  const write = useWrite();
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<LoginScopes>({ agent: false, answer: false });
  const [token, setToken] = useState<string | null>(null);
  const shown = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (token) shown.current?.focus();
  }, [token]);
  const add = () =>
    void write.run("add", async () => {
      const r = await api.runners.add(label.trim(), { agent: scopes.agent, answer: answering && scopes.answer });
      setToken(r.token);
    });
  if (token)
    return (
      <div ref={shown} tabIndex={-1} role="group" aria-labelledby="add-runner-once" className="space-y-2 border-b border-line bg-accent/[0.04] px-3 py-2.5 focus:outline-none">
        <div className="flex items-center gap-2">
          <p id="add-runner-once" className="flex-1 text-sm font-medium">
            {t("Task Runner added. Copy this credential now: it is shown only this once.")}
          </p>
          <Button size="sm" variant="ghost" onClick={onDone} className={touch}>
            {t("Done")}
          </Button>
        </div>
        <p className="text-xs text-ink/65">{t("Run the login command on the Task Runner's machine, after `autocraft setup`, and paste the credential when it waits for input. Anyone who holds the credential runs calls as you.")}</p>
        <CodeBlock compact title={t("Login command")} text={loginCommand(location.origin)} />
        <CodeBlock compact title={t("Credential")} text={token} />
      </div>
    );
  return (
    <form
      className="space-y-2 border-b border-line bg-ink/[0.02] px-3 py-2.5"
      aria-label={t("Add Task Runner")}
      onSubmit={(e) => {
        e.preventDefault();
        add();
      }}
      onKeyDown={(e) => {
        // Cancelling while the runner is being made would lose its one-time credential.
        if (e.key === "Escape" && write.busy !== "add") onDone();
      }}
    >
      <Input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder={t("Name, e.g. desk")} aria-label={t("Task Runner name")} className="w-full sm:max-w-xs" />
      <div className="-mx-2">
        <CheckRow checked={scopes.agent} onChange={(on) => setScopes(withAgent(scopes, on))} title={t(AGENT)} />
        {answering && <CheckRow checked={scopes.answer} onChange={(on) => setScopes(withAnswer(scopes, on))} title={t(ANSWER)} />}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={write.busy === "add"}>
          {t("Add")}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone} disabled={write.busy === "add"}>
          {t("Cancel")}
        </Button>
      </div>
      <ErrorLine error={write.error} />
    </form>
  );
}

/** Parts of a line joined by middle dots; a line breaks only between parts. */
const dotted = (parts: ReactNode[]) =>
  parts
    .filter((p) => p !== null && p !== false && p !== undefined && p !== "")
    .map((p, i) => (
      <span key={i}>
        {i > 0 && <span className="text-ink/30"> · </span>}
        <span className="whitespace-nowrap">{p}</span>
      </span>
    ));

/** The Agents page narrowed to one of the user's runners; a runner without a label narrows to the user. */
const agentsOf = (login: string, r: RunnerInfo) => `/agents?${new URLSearchParams({ person: login, ...(r.label && { runner: r.label }) })}`;

/** The runner's Max calls at once: a number from 1 to 64, saved on Enter or when the field loses focus. */
function MaxCallsField({ r, name, onSaved }: { r: RunnerInfo; name: string; onSaved: (n: number) => void }) {
  const api = useApi();
  const write = useWrite({ latestOnly: true });
  const [text, setText] = useState(String(r.maxCalls));
  const [problem, setProblem] = useState<string | null>(null);
  // A change from elsewhere (another tab, the CLI) shows while the field is not being edited.
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(String(r.maxCalls));
  }, [r.maxCalls]);
  const valid = (v: string) => /^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= MAX_CALLS;
  const save = () => {
    editing.current = false;
    if (!valid(text)) {
      setProblem(t("Enter a whole number from 1 to {max}.", { max: MAX_CALLS }));
      return;
    }
    setProblem(null);
    const next = Number(text);
    if (next === r.maxCalls) return;
    void write.run("max-calls", async () => {
      await api.runners.setMaxCalls(r.tokenId, next);
      onSaved(next);
    });
  };
  return (
    <div className="flex flex-col gap-1">
      <label className="flex items-center gap-3 text-sm text-ink/80 max-sm:justify-between">
        <span>{t("Max calls at once")}</span>
        <Input
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_CALLS}
          step={1}
          value={text}
          invalid={!valid(text)}
          onChange={(e) => {
            editing.current = true;
            setText(e.target.value);
          }}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
          }}
          aria-label={t("Max calls at once of {name}", { name })}
          className="w-20 text-right"
        />
      </label>
      <ErrorLine error={problem ?? write.error} />
    </div>
  );
}

/** Inline rename: the name in an input with Save and Cancel; 1 to 64 characters. */
function RenameForm({ r, name, onDone }: { r: RunnerInfo; name: string; onDone: (renamed?: string) => void }) {
  const api = useApi();
  const write = useWrite();
  const [text, setText] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const value = text.trim();
  const save = () =>
    void write.run("rename", async () => {
      await api.runners.rename(r.tokenId, value);
      onDone(value);
    });
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (value && value !== name) save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onDone();
      }}
    >
      <Input ref={ref} value={text} onChange={(e) => setText(e.target.value)} maxLength={64} aria-label={t("Name of {name}", { name })} className="w-full sm:max-w-xs" />
      <Button type="submit" variant="primary" disabled={!value || value === name} loading={write.busy === "rename"}>
        {t("Save")}
      </Button>
      <Button type="button" variant="ghost" onClick={() => onDone()}>
        {t("Cancel")}
      </Button>
      <ErrorLine error={write.error} className="w-full" />
    </form>
  );
}

function RunnerRow({ r, answering }: { r: RunnerInfo; answering: boolean }) {
  const api = useApi();
  const write = useWrite();
  const { login } = useUser();
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renamed, setRenamed] = useState<string | null>(null);
  const [maxSaved, setMaxSaved] = useState<number | null>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const b = readinessBadge(r);
  const isNew = nowMs() - Date.parse(r.createdAt) < NEW_MS;
  const name = r.label ?? `Runner ${r.tokenId}`;
  const setScopes = (s: LoginScopes) => void write.run("scopes", () => api.runners.setScopes(r.tokenId, s));
  return (
    <li className={cn("border-b border-line last:border-0", open && "bg-ink/[0.02]")}>
      <button type="button" aria-expanded={open} aria-label={`${name}: details`} onClick={() => setOpen(!open)} className="flex w-full items-start gap-4 px-3 py-3 text-left hover:bg-ink/[0.03] focus:outline-none focus-visible:bg-ink/[0.04]">
        <div className="min-w-0 flex-1">
          <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium leading-6">{name}</span>
            {isNew && <Badge tone="accent">new</Badge>}
            <Badge tone={b.tone} icon={<span className="inline-block size-1.5 rounded-full bg-current" />}>
              {b.text}
            </Badge>
          </div>
          <div className="mt-1 text-xs leading-5 text-ink/55">
            {dotted([
              r.machine?.hostname,
              r.machine && platform(r.machine.platform),
              r.helperVersion && <span className="num">{r.helperVersion}</span>,
              r.usage && (
                <span className="num" title="Plan used: 5-hour window, weekly">
                  5h {used(r.usage.fiveHour)} · week {used(r.usage.weekly)}
                </span>
              ),
              r.lastSeen ? <>seen <TimeAgo iso={r.lastSeen} /></> : "never seen",
            ])}
          </div>
          {r.lastError && (
            <p className={cn("mt-1 text-xs leading-5 text-bad", open ? "break-words" : "truncate")}>
              {r.lastError.text} <TimeAgo iso={r.lastError.at} className="text-ink/55" />
            </p>
          )}
        </div>
        <span className="flex h-6 shrink-0 items-center gap-3">
          {r.fresh && r.slots !== null && r.busy !== null && (
            <span className="num text-xs text-ink/60" title="Calls running now, of the calls the runner runs at once">
              {r.busy} of {r.slots} busy
            </span>
          )}
          <CaretDownIcon aria-hidden className={cn("text-ink/45 transition-transform duration-fast", open && "rotate-180")} />
        </span>
      </button>
      {/* Outside the button, so they stay in view with the row closed. */}
      <div className="flex flex-col gap-y-2 px-3 pb-3 text-sm text-ink/80 sm:flex-row sm:flex-wrap sm:gap-x-6">
        <span className="flex items-center gap-2">
          <Switch on={r.agent} onChange={(on) => setScopes(withAgent(r, on))} label={`${t(AGENT)}: ${name}`} busy={write.busy === "scopes"} />
          {t(AGENT)}
        </span>
        {(answering || r.answer) && (
          <span className="flex items-center gap-2">
            <Switch on={r.answer} onChange={(on) => setScopes(withAnswer(r, on))} label={`${t(ANSWER)}: ${name}`} busy={write.busy === "scopes"} />
            {t(ANSWER)}
          </span>
        )}
      </div>
      {!open && <ErrorLine error={write.error} className="px-3 pb-2" />}
      {/* Outside the button (whose label replaces its content for screen readers), in a live region that is always there. */}
      <p role="status" aria-live="polite" className={cn("px-3 text-xs leading-5 text-ink/65", !r.fresh && "-mt-2 pb-3")}>
        {!r.fresh && (
          <>
            {r.readiness ? "Stopped." : "Logged in, not started yet."} Start it on {r.machine?.hostname ?? "its machine"}: <span className="code">autocraft work</span>
          </>
        )}
        {renamed && <span className="sr-only">{t("Renamed to {name}", { name: renamed })}</span>}
        {maxSaved !== null && <span className="sr-only">{t("Max calls at once saved: {n}", { n: maxSaved })}</span>}
      </p>
      {open && (
        <div className="space-y-3 border-t border-line px-3 py-3">
          {r.fresh && r.readiness !== "ready" && r.reason && <p className="text-xs text-ink/65">{r.reason}</p>}
          <MaxCallsField r={r} name={name} onSaved={setMaxSaved} />
          <div className="text-xs text-ink/55">
            {dotted([
              r.harness && `${r.harness}${r.models.top ? ` · ${r.models.top}` : ""}`,
              r.machine && r.machine.arch,
              `added ${day(r.createdAt)}`,
              `expires ${day(r.expiresAt)}`,
            ])}
          </div>
          {renaming ? (
            <RenameForm
              r={r}
              name={name}
              onDone={(to) => {
                setRenaming(false);
                if (to) setRenamed(to);
                requestAnimationFrame(() => renameButton.current?.focus());
              }}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Link to={agentsOf(login, r)} className="mr-auto inline-flex h-8 items-center text-sm text-accent-ink hover:underline max-md:h-11">
                {t("Agents")}
              </Link>
              <Button ref={renameButton} icon={PencilSimpleIcon} onClick={() => setRenaming(true)}>
                {t("Rename")}
              </Button>
              <ConfirmButton label="Revoke" confirmLabel="Revoke now" idle="secondary" loading={write.busy === "revoke"} onConfirm={() => void write.run("revoke", () => api.runners.revoke(r.tokenId))} />
            </div>
          )}
          <ErrorLine error={write.error} />
        </div>
      )}
    </li>
  );
}

function ApprovalCard({ code, answering, onDone }: { code: string; answering: boolean; onDone: () => void }) {
  const api = useApi();
  const write = useWrite();
  const { data, error } = useQuery(`runner-pending:${code}`, (a) => a.runners.pending(code));
  const [label, setLabel] = useState<string | null>(null);
  const [elsewhere, setElsewhere] = useState(false);
  const [ticks, setTicks] = useState<LoginScopes | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const shown = data !== undefined;
  useEffect(() => {
    if (shown) ref.current?.scrollIntoView({ block: "nearest" });
  }, [shown]);
  if (data === undefined)
    return error ? (
      <div className="flex items-center gap-3 border-b border-line px-3 py-3">
        <ErrorLine error={error.message} className="flex-1" />
        <Button variant="ghost" onClick={onDone}>Close</Button>
      </div>
    ) : null;
  if (data === null)
    return (
      <div ref={ref} className="flex flex-wrap items-center gap-3 border-b border-line px-3 py-3">
        <p className="flex-1 text-sm">
          {t("No login is waiting under")} <span className="code">{code}</span>.
        </p>
        <Button variant="ghost" onClick={onDone}>Close</Button>
      </div>
    );
  const differ = data.ip !== data.yourIp;
  const name = label ?? data.label;
  // Sending commands is always ticked by the approver, never carried over from what the login asked for.
  const scopes = ticks ?? { agent: data.scopes.agent, answer: false };
  const approve = () =>
    void write.run("approve", async () => {
      await api.runners.approve(code, name.trim() && name.trim() !== data.label ? name.trim() : undefined, { agent: scopes.agent, answer: answering && scopes.answer }, differ && elsewhere);
      onDone();
    });
  const deny = () =>
    void write.run("deny", async () => {
      await api.runners.deny(code);
      onDone();
    });
  const row = (term: string, value: ReactNode) => (
    <>
      <dt className="text-ink/60">{term}</dt>
      <dd className="min-w-0 break-words">{value}</dd>
    </>
  );
  return (
    <div ref={ref} className="space-y-2 border-b border-line bg-accent/[0.04] px-3 py-3">
      <p className="text-md font-medium">
        {data.runner
          ? t("Add Task Runner '{label}' on {host} ({platform})?", { label: data.label, host: data.machine.hostname, platform: platform(data.machine.platform) })
          : t("Approve CLI login '{label}' on {host} ({platform})?", { label: data.label, host: data.machine.hostname, platform: platform(data.machine.platform) })}
      </p>
      <p className="text-sm text-ink/70">
        {data.runner ? t("A Task Runner runs model calls on this machine with its own model login.") : t("A CLI login runs AutoCraft's commands from this machine and runs no model calls.")}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {row("Version", <span className="num">{data.helperVersion}</span>)}
        {row("Started", <span className="num">{clock(data.startedAt)} · <TimeAgo iso={data.startedAt} /></span>)}
        {row("Requested from", <span className="code">{data.ip}</span>)}
        {row(
          "This browser",
          <span className="flex flex-wrap items-center gap-2">
            <span className="code">{data.yourIp}</span>
            {differ && <Badge tone="warn">different address</Badge>}
          </span>,
        )}
        {row("Code expires", <span className="num">{clock(data.expiresAt)}</span>)}
        <dt className="self-center text-ink/60">Label</dt>
        <dd className="mt-1 min-w-0">
          <Input value={name} onChange={(e) => setLabel(e.target.value)} maxLength={60} aria-label={t("Label")} className="w-full sm:max-w-xs" />
        </dd>
      </dl>
      <div className="-mx-2">
        <CheckRow checked={scopes.agent} onChange={(on) => setTicks(withAgent(scopes, on))} title={t(AGENT)} />
        {answering && <CheckRow checked={scopes.answer} onChange={(on) => setTicks(withAnswer(scopes, on))} title={t(ANSWER)} description={data.scopes.answer ? t("The login asked for it.") : undefined} />}
        {differ && <CheckRow checked={elsewhere} onChange={setElsewhere} title="I started this on another machine" />}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={differ && !elsewhere} loading={write.busy === "approve"} onClick={approve}>
          Approve
        </Button>
        <Button loading={write.busy === "deny"} onClick={deny}>
          Deny
        </Button>
      </div>
      <ErrorLine error={write.error} />
    </div>
  );
}
