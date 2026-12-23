import { useState } from "react";
import { Link } from "react-router-dom";
import { t } from "../../../../src/i18n/index.ts";
import { Badge } from "../atoms/Badge";
import { Switch } from "../atoms/Switch";
import { cn } from "../cn";
import { repoLabel, repoPath } from "../../lib/links";

/** One of a repo's switches with its state word; whoever may not flip it sees the state as a badge. `label`: the switch's accessible name, the repo by default. */
export function RepoOnOff({ repo, on, mayFlip, onFlip, label, disabled, className }: { repo: string; on: boolean; mayFlip: boolean; onFlip: (on: boolean) => void; label?: string; disabled?: boolean; className?: string }) {
  const [said, setSaid] = useState("");
  const word = on ? t("On") : t("Off");
  if (!mayFlip) return <Badge tone={on ? "ok" : "neutral"} className={className}>{word}</Badge>;
  return (
    <span className={cn("inline-flex items-center gap-5 text-sm", className)}>
      <span aria-hidden className={cn("w-6 text-right font-medium", on ? "text-ok" : "text-ink/70")}>{word}</span>
      <Switch
        on={on}
        label={label ?? repoLabel(repo)}
        disabled={disabled}
        onChange={(next) => {
          const name = label ?? repoLabel(repo);
          setSaid(next ? t("{name} is on", { name }) : t("{name} is off", { name }));
          onFlip(next);
        }}
      />
      <span aria-live="polite" className="sr-only">{said}</span>
    </span>
  );
}

/** "Off" on an item nobody started whose repo's automatic work is off; it opens the repo's page. */
export function RepoOffBadge({ repo, className }: { repo: string; className?: string }) {
  return (
    <Link to={repoPath(repo)} aria-label={t("Off: automatic work is off for {repo}", { repo: repoLabel(repo) })} title={t("Automatic work is off for {repo}", { repo: repoLabel(repo) })} className={cn("inline-flex rounded-full", className)}>
      <Badge>{t("Off")}</Badge>
    </Link>
  );
}
