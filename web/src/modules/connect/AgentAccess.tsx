import { PlugsConnectedIcon, PlusIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useApi, useQuery } from "../../api/client";
import type { McpToken, McpTokenCreated, RunnerInfo } from "../../api/types";
import type { ViewProps } from "../../registry/types";
import { Badge } from "../../ui/atoms/Badge";
import { Button } from "../../ui/atoms/Button";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Input } from "../../ui/atoms/Input";
import { Switch } from "../../ui/atoms/Switch";
import { TimeAgo } from "../../ui/atoms/TimeAgo";
import { Block } from "../../ui/molecules/Block";
import { CodeBlock } from "../../ui/molecules/CodeBlock";
import { ConfirmButton } from "../../ui/molecules/ConfirmButton";
import { day } from "../../lib/format";
import { useWrite } from "../../lib/hooks";
import { t } from "../../../../src/i18n/index.ts";
import { Fold } from "./Fold";
import { AGENT, ANSWER, platform, withAgent, withAnswer } from "./Runners";
import { SectionTitle, touch } from "./SectionTitle";
import { addedStaff } from "../../registry/permissions";

type Service = McpTokenCreated["service"];
/** The headers an agent sends: a Cloudflare Access service token's pair where the server is behind Access, else the bearer token. */
const headersOf = (token: string, service: Service): Record<string, string> =>
  service ? { "CF-Access-Client-Id": service.clientId, "CF-Access-Client-Secret": service.clientSecret } : { Authorization: `Bearer ${token}` };
/** The command that adds the MCP Connector to Claude Code for every project of this user; other clients take the URL and headers the same way. */
const claudeCommand = (url: string, token: string, service: Service) =>
  `claude mcp add --scope user --transport http autocraft ${url} ${Object.entries(headersOf(token, service)).map(([k, v]) => `--header "${k}: ${v}"`).join(" ")}`;
const jsonConfig = (url: string, token: string, service: Service) => JSON.stringify({ mcpServers: { autocraft: { type: "http", url, headers: headersOf(token, service) } } }, null, 2);

const row = "flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-3 py-2 last:border-0";
const facts = "text-xs text-ink/55";

/**
 * Every credential of the reader that runs no model calls: agent tokens (the MCP Connector) and CLI logins (`autocraft login`),
 * each with whether it sends commands. A viewer sees their own tokens and makes none.
 */
export function AgentAccess({ user }: Pick<ViewProps, "user">) {
  const api = useApi();
  const write = useWrite();
  const staff = addedStaff(user);
  const { data, error } = useQuery("mcp-tokens", (a) => a.mcp.tokens());
  const runners = useQuery("runners", (a) => a.runners.list(), { enabled: staff });
  const [form, setForm] = useState(false);
  const [label, setLabel] = useState("");
  const [answer, setAnswer] = useState(false);
  const [made, setMade] = useState<Pick<McpTokenCreated, "id" | "token" | "service"> | null>(null);
  // The one-time value takes focus when it appears (the button that made it, or the form's field, is gone by then) and the button
  // returns it when the value is dismissed.
  const shown = useRef<HTMLDivElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (made) shown.current?.focus();
  }, [made]);
  const url = `${location.origin}${data?.path ?? "/mcp"}`;
  const tokens = data?.tokens.filter((x) => x.kind === "connector") ?? [];
  const logins = runners.data?.runners.filter((r) => !r.taskRunner) ?? [];
  const answering = !!runners.data?.answering;
  const full = !!data && tokens.length >= data.max;

  const close = () => {
    setForm(false);
    setLabel("");
    setAnswer(false);
  };
  const create = () =>
    void write.run("create", async () => {
      const r = await api.mcp.create(label, staff && !!data?.answering && answer);
      setMade({ id: r.id, token: r.token, service: r.service });
      close();
    });
  // The token's bearer value stops working at once; its new headers are shown like a new token's.
  const replace = (id: number) =>
    void write.run(`replace:${id}`, async () => {
      const r = await api.mcp.replace(id);
      setMade({ id: r.id, token: r.token, service: r.service });
    });

  return (
    <Block
      dense
      flush
      className="mt-4"
      title={<SectionTitle icon={PlugsConnectedIcon}>{t("Agent and CLI access")}</SectionTitle>}
      aside={
        staff &&
        data &&
        !form && (
          <Button ref={newButton} size="sm" icon={PlusIcon} disabled={full || !!made || write.busy !== null} title={full ? t("Revoke a token to make another") : made ? t("Copy the value shown, then press Done") : undefined} onClick={() => setForm(true)} className={touch}>
            {t("New token")}
          </Button>
        )
      }
    >
      {form && (
        <form
          className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-ink/[0.02] px-3 py-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            create();
          }}
        >
          <Input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder={t("Label, e.g. laptop")} aria-label={t("Token label")} className="min-w-[12rem] flex-1 sm:max-w-xs" />
          {staff && data?.answering && (
            <span className="flex items-center gap-2 text-sm text-ink/80">
              <Switch on={answer} onChange={setAnswer} label={t(ANSWER)} />
              {t(ANSWER)}
            </span>
          )}
          <span className="flex gap-2 max-sm:ml-auto">
            <Button type="button" variant="ghost" onClick={close}>
              {t("Cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={full} loading={write.busy === "create"}>
              {t("Create")}
            </Button>
          </span>
        </form>
      )}
      <ErrorLine error={error?.message ?? runners.error?.message ?? write.error} className="px-3 pt-2" />
      {made && (
        <div ref={shown} tabIndex={-1} role="group" aria-labelledby="agent-token-once" className="space-y-2 border-b border-line bg-accent/[0.04] px-3 py-2.5 focus:outline-none">
          <div className="flex items-center gap-2">
            <p id="agent-token-once" className="flex-1 text-sm font-medium">{t("Copy it now: the token is shown only this once.")}</p>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setMade(null);
                requestAnimationFrame(() => newButton.current?.focus());
              }}
              className={touch}
            >
              {t("Done")}
            </Button>
          </div>
          <Snippets url={url} token={made.token} service={made.service} />
        </div>
      )}
      {(tokens.length > 0 || logins.length > 0) && (
        <ul>
          {tokens.map((x) => (
            <TokenRow key={`t${x.id}`} token={x} fresh={x.id === made?.id} write={write} onReplace={data?.serviceTokens ? () => replace(x.id) : undefined} locked={!!made || write.busy !== null} />
          ))}
          {logins.map((r) => (
            <CliLoginRow key={`r${r.tokenId}`} r={r} answering={answering} />
          ))}
        </ul>
      )}
      {data && tokens.length === 0 && logins.length === 0 && <p className="px-3 py-3 text-sm text-ink/65">{t("No agent token or CLI login yet.")}</p>}
      {data && !made && (
        <div className="border-t border-line px-3 py-1">
          <Fold title={t("Connect an agent (MCP)")}>
            <div className="pb-2 pt-1">
              <Snippets url={url} token="<token>" />
            </div>
          </Fold>
          {staff && (
            <Fold title={t("Log in the CLI")}>
              <p className="pb-2 pt-1 text-sm text-ink/70">{t("The CLI logs in with a Task Runner's credential: add one under Task Runners with Agent access on, and run the command it shows on the machine you use the CLI on.")}</p>
            </Fold>
          )}
        </div>
      )}
    </Block>
  );
}

/** The command that adds the MCP Connector to Claude Code, and the JSON other clients take; with a service token, its two header values. */
function Snippets({ url, token, service }: { url: string; token: string; service?: Service }) {
  return (
    <div className="space-y-2">
      {service &&
        Object.entries(headersOf(token, service)).map(([k, v]) => (
          <div key={k} className="space-y-1">
            <div className="code text-xs font-medium text-ink/65">{k}</div>
            <CodeBlock compact title={k} text={v} />
          </div>
        ))}
      <div className="space-y-1">
        <div className="text-xs font-medium text-ink/65">Claude Code</div>
        <CodeBlock compact title="Claude Code command" text={claudeCommand(url, token, service)} />
      </div>
      <div className="space-y-1">
        <div className="text-xs font-medium text-ink/65">{t("Other MCP clients (JSON config)")}</div>
        <CodeBlock compact title="JSON config" text={jsonConfig(url, token, service)} />
      </div>
    </div>
  );
}

/** An agent token: whether it sends commands is fixed when it is made (a token that does lasts 7 days). */
/** `onReplace`: offered for an old bearer token while the server issues service tokens; `locked` while another one-time value is shown or made. */
function TokenRow({ token: x, fresh, write, onReplace, locked }: { token: McpToken; fresh: boolean; write: ReturnType<typeof useWrite>; onReplace?: () => void; locked: boolean }) {
  const api = useApi();
  return (
    <li className={row}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2 font-medium">
          {x.label ?? <span className="text-ink/40">{t("no label")}</span>}
          <Badge>{t("Agent token")}</Badge>
          {fresh && <Badge tone="accent">{t("new")}</Badge>}
          {onReplace && x.bearer && <Badge tone="warn">{t("old token")}</Badge>}
        </span>
        <span className={facts}>
          {x.lastUsedAt ? <>{t("used")} <TimeAgo iso={x.lastUsedAt} /></> : t("never used")} · {t("expires {date}", { date: day(x.expiresAt) })}
        </span>
      </div>
      <span className="text-sm text-ink/80" title={t("Set when the token is made")}>{x.canAnswer ? t("Sends commands") : t("Read only")}</span>
      {onReplace && x.bearer && (
        <ConfirmButton
          label={t("Replace")}
          confirmLabel={t("Replace now: the old value stops working")}
          idle="secondary"
          disabled={locked && write.busy !== `replace:${x.id}`}
          loading={write.busy === `replace:${x.id}`}
          onConfirm={onReplace}
        />
      )}
      <ConfirmButton label={t("Revoke")} confirmLabel={t("Revoke now")} loading={write.busy === `revoke:${x.id}`} onConfirm={() => void write.run(`revoke:${x.id}`, () => api.mcp.revoke(x.id))} />
    </li>
  );
}

/** A CLI login: its Can send commands switch (and Agent access while it is off) in the row. */
function CliLoginRow({ r, answering }: { r: RunnerInfo; answering: boolean }) {
  const api = useApi();
  const write = useWrite();
  const name = r.label ?? t("CLI login {id}", { id: r.tokenId });
  const set = (s: { agent: boolean; answer: boolean }) => void write.run("scopes", () => api.runners.setScopes(r.tokenId, s));
  return (
    <li className={row}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2 font-medium">
          {name}
          <Badge>{t("CLI login")}</Badge>
        </span>
        <span className={facts}>
          {r.machine && <>{r.machine.hostname} ({platform(r.machine.platform)}) · </>}
          {r.lastSeen ? <>{t("used")} <TimeAgo iso={r.lastSeen} /></> : t("never used")} · {t("expires {date}", { date: day(r.expiresAt) })}
        </span>
        <ErrorLine error={write.error} />
      </div>
      {!r.agent && (
        <span className="flex items-center gap-2 text-sm text-ink/80">
          <Switch on={false} onChange={(on) => set(withAgent(r, on))} label={`${t(AGENT)}: ${name}`} busy={write.busy === "scopes"} />
          {t(AGENT)}
        </span>
      )}
      {(answering || r.answer) && (
        <span className="flex items-center gap-2 text-sm text-ink/80">
          <Switch on={r.answer} onChange={(on) => set(withAnswer(r, on))} label={`${t(ANSWER)}: ${name}`} busy={write.busy === "scopes"} />
          {t(ANSWER)}
        </span>
      )}
      <ConfirmButton label={t("Revoke")} confirmLabel={t("Revoke now")} loading={write.busy === "revoke"} onConfirm={() => void write.run("revoke", () => api.runners.revoke(r.tokenId))} />
    </li>
  );
}
