// A repo's trusted users on its page, for whoever runs the repo: the list, remove in each row's menu, and an add field.
import { useState, type FormEvent } from "react";
import { TrashIcon } from "@phosphor-icons/react";
import { t } from "../../../../src/i18n/index.ts";
import { useApi, useQuery } from "../../api/client";
import { Avatar } from "../../ui/atoms/Avatar";
import { Button } from "../../ui/atoms/Button";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Input } from "../../ui/atoms/Input";
import { TimeAgo } from "../../ui/atoms/TimeAgo";
import { Block } from "../../ui/molecules/Block";
import { RowMenu } from "../../ui/molecules/RowMenu";
import { useWrite } from "../../lib/hooks";

export function TrustedUsers({ repo }: { repo: string }) {
  const api = useApi();
  const q = useQuery(`trusted:${repo}`, (a) => a.repoAdmin.trustedUsers(repo));
  const write = useWrite();
  const [login, setLogin] = useState("");
  const add = (e: FormEvent) => {
    e.preventDefault();
    const l = login.trim();
    if (!l) return;
    void write.run("add", async () => {
      await api.repoAdmin.addTrustedUser(repo, l);
      setLogin("");
      q.refetch();
    });
  };
  const remove = (id: number) => void write.run(`remove:${id}`, async () => {
    await api.repoAdmin.removeTrustedUser(repo, id);
    q.refetch();
  });
  return (
    <Block className="mt-4" flush title={t("Trusted users")}>
      <p className="px-4 pt-3 text-sm text-ink/60">{t("May send review, investigate and fix-up from GitHub comments")}</p>
      <ErrorLine error={write.error ?? q.error?.message} />
      {q.data && !q.data.length && <p className="px-4 py-2 text-sm text-ink/50">{t("None")}</p>}
      <ul className="divide-y divide-line px-4">
        {q.data?.map((u) => (
          <li key={u.githubId} className="flex items-center gap-3 py-1.5">
            <Avatar login={u.login} size={24} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{u.login}</div>
              <div className="text-xs text-ink/55">
                {u.addedBy} · <TimeAgo iso={u.addedAt} />
              </div>
            </div>
            <RowMenu
              label={t("Actions for {login}", { login: u.login })}
              actions={[{ label: t("Remove"), icon: TrashIcon, destructive: true, disabled: write.busy === `remove:${u.githubId}`, onSelect: () => remove(u.githubId) }]}
            />
          </li>
        ))}
      </ul>
      <form onSubmit={add} className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
        <Input
          aria-label={t("GitHub login to trust")}
          placeholder={t("GitHub login")}
          value={login}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setLogin(e.target.value)}
          className="w-56 max-w-full flex-1 sm:flex-none"
        />
        <Button type="submit" disabled={!login.trim()} loading={write.busy === "add"} className="max-md:h-11">{t("Add")}</Button>
      </form>
    </Block>
  );
}
