// What a repo's trusted user (src/data/access/trusted.ts) may send from GitHub: one of `review`, `investigate` and `fix-up`, bare.
// The parser's harmless forms of the word count (case, politeness, `fixup`, `review it`); anything more is refused, so no words of
// theirs reach a task as instructions: their request is a structured one whose recorded text is the word alone.
import { t } from "../i18n/index.ts";
import type { Command } from "./contract.ts";
import type { Parsed } from "./parsed.ts";

export const TRUSTED_WORDS = ["review", "investigate", "fix-up"] as const;
export type TrustedWord = (typeof TRUSTED_WORDS)[number];

const COMMAND: Record<TrustedWord, Command> = {
  review: { word: "review" },
  investigate: { word: "review", investigate: true },
  "fix-up": { word: "fix", parts: null },
};

/** The command a trusted user's comment runs, or null when it is anything but one bare allowed word on the comment's own item. */
export function trustedCommand(p: Parsed | null): { word: TrustedWord; command: Command } | null {
  if (!p || p.kind !== "commands" || p.yes || p.items.length || p.parts.length !== 1) return null;
  const x = p.parts[0]!;
  if (!(TRUSTED_WORDS as readonly string[]).includes(x.word) || ("args" in x && x.args)) return null;
  const word = x.word as TrustedWord;
  return { word, command: COMMAND[word] };
}

/** Whether a structured command is exactly one a trusted user may send. */
export const isTrustedCommand = (c: Command): boolean =>
  Object.values(COMMAND).some((x) => JSON.stringify(x) === JSON.stringify(c));

/** The answer to a trusted user's comment that is not one of the allowed forms. */
export const trustedRefusal = (mention: string): string =>
  t("Nothing ran. You can send `@{name} review`, `@{name} investigate` or `@{name} fix-up`, alone on one line.", { name: mention });
