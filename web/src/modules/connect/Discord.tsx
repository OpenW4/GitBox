import { DiscordLogoIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { useQuery } from "../../api/client";
import { Button } from "../../ui/atoms/Button";
import { Block } from "../../ui/molecules/Block";
import { LinkDiscordDialog } from "../../shell/LinkDiscord";
import { UnlinkDiscordDialog } from "../../shell/UnlinkDiscord";
import { t } from "../../../../src/i18n/index.ts";
import { SectionTitle } from "./SectionTitle";

/** Linking the reader's Discord account, while the server has a Discord bot (or the account is linked). */
export function Discord() {
  const link = useQuery("discord-account", (a) => a.discord.account());
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  if (!link.data?.configured && !link.data?.linked) return null;
  return (
    <Block dense className="mt-4" title={<SectionTitle icon={DiscordLogoIcon}>Discord</SectionTitle>}>
      {link.data?.linked ? (
        <div className="flex flex-wrap items-center gap-3 text-md">
          <span>{t("Linked")}</span>
          <Button className="max-md:h-11" onClick={() => setUnlinking(true)}>{t("Unlink")}</Button>
        </div>
      ) : (
        <Button variant="primary" className="w-fit max-md:h-11" onClick={() => setLinking(true)}>{t("Link Discord")}</Button>
      )}
      <LinkDiscordDialog open={linking} linked={!!link.data?.linked} onClose={() => setLinking(false)} />
      <UnlinkDiscordDialog open={unlinking} onClose={() => setUnlinking(false)} onDone={() => link.refetch()} />
    </Block>
  );
}
