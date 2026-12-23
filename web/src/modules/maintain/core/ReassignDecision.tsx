// An open decision's assignee and the choice of who it moves to (src/item/reassign.ts): shown on the question's card to the reader
// who may move it (the assignee, an operator or a maintainer). The candidates are the people who may answer the repository.
import { useState } from "react";
import { t } from "../../../../../src/i18n/index.ts";
import type { ReassignShape } from "../../../api/v2";
import { Button } from "../../../ui/atoms/Button";
import { ErrorLine } from "../../../ui/atoms/ErrorLine";
import { Select } from "../../../ui/atoms/Select";

export function ReassignDecision({ reassign, onReassign }: { reassign: ReassignShape; onReassign: (to: string) => Promise<string | null> }) {
  const choices = reassign.candidates.filter((l) => !reassign.with.some((w) => w.toLowerCase() === l.toLowerCase()));
  const [to, setTo] = useState(choices[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(await onReassign(to));
    setBusy(false);
  };
  return (
    <div className="mt-3 border-t border-line pt-2 text-sm">
      <p className="text-ink/80"><span className="font-medium">{t("With")}:</span> {reassign.with.length ? reassign.with.join(", ") : t("nobody")}</p>
      {choices.length === 0 ? (
        <p className="mt-1 text-ink/60">{t("No one else may answer this repository.")}</p>
      ) : (
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <label className="flex flex-col gap-1">
            <span className="font-medium">{t("Reassign to")}</span>
            <Select value={to} onChange={(e) => setTo(e.target.value)} disabled={busy}>
              {choices.map((l) => <option key={l} value={l}>{l}</option>)}
            </Select>
          </label>
          <Button type="submit" loading={busy} disabled={!to}>{t("Reassign")}</Button>
        </form>
      )}
      <ErrorLine error={error} className="mt-2" />
    </div>
  );
}
