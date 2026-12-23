// Repos: each repository with its counts and its switches; a repository page with its switches and, folded, its settings.
import { useState } from "react";
import { Link } from "react-router-dom";
import { CheckIcon, XIcon } from "@phosphor-icons/react";
import { t, tk } from "../../../../src/i18n/index.ts";
import { TRAIN_NAME } from "../../../../src/core/scope.ts";
import { useApi, useQuery } from "../../api/client";
import type { MaintainRepo, RepoSwitch, SwitchName, TrackedRepo } from "../../api/types";
import type { ViewProps } from "../../registry/types";
import { Badge } from "../../ui/atoms/Badge";
import { Button } from "../../ui/atoms/Button";
import { Input } from "../../ui/atoms/Input";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { RepoOnOff } from "../../ui/molecules/RepoOnOff";
import { cn } from "../../ui/cn";
import { useRepoFlip, useRepoSwitch } from "../../lib/hooks";
import { eventTime } from "../../lib/format";
import { useUser } from "../../shell/UserContext";
import { repoLabel, repoOfSlug, repoPath } from "../../lib/links";
import { RepoSettings } from "../admin/repoDetail";
import { TrustedUsers } from "../admin/trustedUsers";
import { Toggle, useRepoWrite } from "../admin/repoParts";
import { RepoGuidanceSection } from "./guidance";
import { Fold, List, Loading, RefPage } from "./parts";

const counts = (r: MaintainRepo) => t("{open} open · {started} started · {waiting} waiting · {merged} merged this week", { open: r.open, started: r.started, waiting: r.waiting, merged: r.mergedWeek });

const SWITCHES: { name: SwitchName; title: string; text: string }[] = [
  { name: "enabled", title: tk("AutoCraft Enabled"), text: tk("Off: AutoCraft starts nothing and writes nothing to GitHub in this repo, and refuses commands. It keeps reading the repo.") },
  { name: "review", title: tk("Review"), text: tk("Triages new issues and reviews pull requests nobody started. Off: AutoCraft does nothing on its own in this repo.") },
  { name: "fix", title: tk("Fix"), text: tk("Pushes fix-ups for its findings, CI fixes and conflict updates on items it works on its own. Off: findings are posted as suggestions only.") },
  { name: "merge", title: tk("Merge"), text: tk("Takes eligible pull requests to the merge queue without a merge command.") },
  { name: "train", title: TRAIN_NAME, text: tk("Off: nothing lands in this repo and merge commands are refused. Approved and queued pull requests wait until it is on.") },
  { name: "mainfix", title: tk("Fix red main"), text: tk("Reruns flaky failed jobs on a red default branch, pushes a fix pull request and opens an issue for an infrastructure failure.") },
];

/** Fix and Merge act only on what Review takes on. */
const needsReview = (name: SwitchName) => name === "fix" || name === "merge";

/** A repo's switches, each with what it does and who last flipped it; Fix and Merge cannot be switched while Review is off, and the
 * switches below AutoCraft Enabled show as inactive while it is off. */
function Switches({ s, flip }: { s: RepoSwitch; flip: ReturnType<typeof useRepoFlip> }) {
  return (
    <section aria-label={t("Switches")}>
      <List>
        {SWITCHES.map(({ name, title, text }) => {
          const w = s.switches[name];
          const inactive = name !== "enabled" && !s.switches.enabled.on;
          const flipped = [w.by, w.at ? eventTime(w.at) : null, !w.on ? w.note : null].filter(Boolean).join(" · ");
          return (
            <li key={name} className="flex items-center gap-4 px-3 py-2.5">
              <div className={cn("min-w-0 flex-1", inactive && "text-ink/60")}>
                <div className="text-md font-medium">{t(title)}</div>
                <p className="text-sm text-ink/70">{t(text)}</p>
                {flipped && <p className="num break-words text-xs text-ink/70">{flipped}</p>}
              </div>
              <RepoOnOff repo={s.repo} on={w.on} mayFlip={s.mayFlip} disabled={needsReview(name) && !s.switches.review.on} label={t(title)} className={inactive ? "opacity-60" : undefined} onFlip={(on) => void flip.flip(s.repo, name, on)} />
            </li>
          );
        })}
      </List>
    </section>
  );
}

/** The repos list's compact state of each switch: AutoCraft Enabled off is a warning, and the rest show as off while it is off. */
function SwitchMarks({ s }: { s: Record<SwitchName, boolean> }) {
  const tone = (name: SwitchName) => (s[name] ? (name === "enabled" || s.enabled ? "ok" : "neutral") : name === "enabled" ? "warn" : "neutral");
  return (
    <ul aria-label={t("Switches")} className="flex flex-wrap gap-1.5">
      {SWITCHES.map(({ name, title }) => (
        <li key={name}>
          <Badge tone={tone(name)} icon={s[name] ? <CheckIcon aria-hidden weight="bold" /> : <XIcon aria-hidden />}>
            {t(title)}
            <span className="sr-only">: {s[name] ? t("On") : t("Off")}</span>
          </Badge>
        </li>
      ))}
    </ul>
  );
}

/** Operators: adds a repo to the tracked ones; it syncs at the next sync. */
function TrackRepo({ onDone }: { onDone: () => void }) {
  const api = useApi();
  const write = useRepoWrite();
  const [name, setName] = useState("");
  const n = name.trim();
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!n) return;
        void write.run("track", () => api.repoAdmin.track(n)).then((ok) => {
          if (!ok) return;
          setName("");
          onDone();
        });
      }}
    >
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Repo name or owner/name")} aria-label={t("Repo to track")} className="min-w-0 flex-1 max-md:h-11" />
      <Button type="submit" disabled={!n} loading={write.busy === "track"} className="max-md:h-11">
        {t("Track")}
      </Button>
      <ErrorLine error={write.error} className="basis-full" />
    </form>
  );
}

/** The repos as the list shows them: the home owner's by name first (their label has no owner), then the others by owner/name. */
function byShownName<T extends { name: string }>(repos: readonly T[]): T[] {
  const rank = (r: T): [number, string] => { const label = repoLabel(r.name); return [label.includes("/") ? 1 : 0, label.toLowerCase()]; };
  return repos.map((r) => ({ r, k: rank(r) })).sort((a, b) => a.k[0] - b.k[0] || (a.k[1] < b.k[1] ? -1 : a.k[1] > b.k[1] ? 1 : 0)).map((x) => x.r);
}

function ReposList() {
  const user = useUser();
  const q = useQuery("maintain-repos", (a) => a.maintain.repos());
  return (
    <RefPage title={t("Repos")}>
      <ErrorLine error={q.error?.message} />
      {user.role === "operator" && <TrackRepo onDone={q.refetch} />}
      {!q.data ? (
        <Loading />
      ) : (
        <List>
          {byShownName(q.data).map((r) => (
            <li key={r.name} className="flex flex-col gap-1.5 px-3 py-2.5">
              <div className="min-w-0">
                <Link to={repoPath(r.name)} className="code rounded text-md font-semibold hover:underline">{repoLabel(r.name)}</Link>
                <p className="text-sm text-ink/70">{counts(r)}</p>
              </div>
              <SwitchMarks s={r.switches} />
            </li>
          ))}
        </List>
      )}
    </RefPage>
  );
}

/** The settings of a repo (build features, checks), for whoever runs it; operators also untrack it. */
function Settings({ name }: { name: string }) {
  // A list of the one repo, so the repo-admin writes patch it as they patch every cached list.
  const q = useQuery(`repo-admin:${name}`, async (a) => [await a.repoAdmin.settings(name)]);
  const write = useRepoWrite();
  const operator = useUser().role === "operator";
  const r: TrackedRepo | undefined = q.loading ? undefined : q.data?.find((x) => x.name === name);
  if (r && !r.tracked) return null;
  return (
    <Fold title={t("Settings")} className="border-t border-line pt-3">
      <div className="pb-2">
        <ErrorLine error={write.error ?? q.error?.message} />
        {r ? (
          <>
            <RepoSettings r={r} write={write} />
            <TrustedUsers repo={r.name} />
            {operator && <div className="mt-4"><Toggle r={r} write={write} /></div>}
          </>
        ) : !q.error && <Loading />}
      </div>
    </Fold>
  );
}

function RepoPage({ name }: { name: string }) {
  const user = useUser();
  const q = useQuery("maintain-repos", (a) => a.maintain.repos());
  const sw = useRepoSwitch(name);
  const flip = useRepoFlip();
  const r = q.data?.find((x) => x.name === name);
  return (
    <RefPage title={<span className="code text-xl">{repoLabel(name)}</span>} back={{ to: "/repos", label: t("Repos") }}>
      <ErrorLine error={flip.error ?? sw.error?.message ?? q.error?.message} />
      {q.data && !r ? (
        <p className="text-sm">{t("No such repo.")}</p>
      ) : (
        <>
          {sw.data ? <Switches s={sw.data} flip={flip} /> : !sw.error && <Loading />}
          {r && (
            <>
              <p className="text-sm text-ink/80">
                {counts(r)} · <Link to={`/items?repo=${encodeURIComponent(name)}`} className="rounded text-accent-ink underline underline-offset-2">{t("Items")}</Link>
              </p>
              <RepoGuidanceSection repo={name} />
              <RepoGuidanceSection repo={name} kind="review" />
              <Fold title={t("Unattended fixes")} className="border-t border-line pt-3">
                <p className="py-2 text-sm">
                  {t("Small and medium bug fixes from listed authors run without a maintainer. The rule and the author lists are on")}{" "}
                  <Link to="/contributors" className="rounded text-accent-ink underline underline-offset-2">{t("Contributors")}</Link>.
                </p>
              </Fold>
              {user.role !== "viewer" && r.canRun && <Settings name={name} />}
            </>
          )}
        </>
      )}
    </RefPage>
  );
}

export function ReposView({ params }: ViewProps) {
  return params.owner && params.name ? <RepoPage name={repoOfSlug(params.owner, params.name)} /> : <ReposList />;
}
