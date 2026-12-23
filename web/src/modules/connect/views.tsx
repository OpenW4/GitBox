import { Link, Navigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "../../api/client";
import type { ViewProps } from "../../registry/types";
import { Page } from "../../ui/organisms/Page";
import { t } from "../../../../src/i18n/index.ts";
import { AgentAccess } from "./AgentAccess";
import { Discord } from "./Discord";
import { MySettings } from "./MySettings";
import { PendingLogin, TaskRunners } from "./Runners";
import { RunnerGuide } from "./Setup";
import { addedStaff } from "../../registry/permissions";

/** The Connect page's views, switched with chips as on the merge queue; the setup guide is a view of its own. */
const TABS = [
  ["", "Overview"],
  ["setup", "Setup guide"],
] as const;

/**
 * Connect: a login waiting for approval (`?runner=CODE`), then Agent and CLI access (agent tokens and CLI logins), Task Runners
 * (optional; My settings once there is one) and Discord. A viewer sees Agent and CLI access only; a maintainer by GitHub write access also Discord.
 */
export function ConnectView({ user }: ViewProps) {
  const { tab = "" } = useParams();
  const [sp] = useSearchParams();
  const staff = addedStaff(user);
  const runners = useQuery("runners", (a) => a.runners.list(), { enabled: staff });
  if (!TABS.some(([x]) => x === tab) || (tab && !staff)) return <Navigate to="/connect" replace />;
  const any = !!runners.data?.runners.some((r) => r.taskRunner);
  return (
    <Page title={t("Connect")}>
      {staff && (
        <div role="tablist" aria-label={t("Connect")} className="mt-4 flex flex-wrap items-center gap-1">
          {TABS.map(([x, label]) => (
            // The device-login link (`?runner=CODE`) stays on the overview, where it is approved.
            <Link key={x} role="tab" aria-selected={tab === x} data-active={tab === x} to={x ? `/connect/${x}` : `/connect${sp.size && !tab ? `?${sp}` : ""}`} replace className="chip max-md:h-11">
              {t(label)}
            </Link>
          ))}
        </div>
      )}
      {tab === "setup" ? (
        <RunnerGuide />
      ) : (
        <>
          {staff && <PendingLogin />}
          <AgentAccess user={user} />
          {staff && <TaskRunners />}
          {staff && any && <MySettings />}
          {user.role !== "viewer" && <Discord />}
        </>
      )}
    </Page>
  );
}
