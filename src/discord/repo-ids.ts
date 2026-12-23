// A repo in what Discord limits: a custom id, a select option's value and an autocomplete choice's value hold 100 characters,
// and an `owner/name` or a repo key can be longer. Such a value carries repoId, which resolves back to the key on interaction;
// the label people read is shortened with fitText, the identity never is.
import { createHash } from "node:crypto";

/** The longest key a custom id or option value carries as it is; a longer one is carried as its hash. */
const KEY_IN_ID = 60;
const HASHED = "~";

const hashOf = (key: string): string => `${HASHED}${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;

/** The repo `key` in a custom id or option value: the key itself when it is short, else `~` and 16 hex digits of its SHA-256. */
export const repoId = (key: string): string => (key.length <= KEY_IN_ID ? key : hashOf(key));

/**
 * The key a repoId names, among `keys` (the repos the component could name); null for a hash none of them has. A value that is
 * not a hash is the key itself, as every custom id posted before hashes were used carries it.
 */
export function repoOfId(id: string, keys: Iterable<string>): string | null {
  if (!id.startsWith(HASHED)) return id;
  for (const k of keys) if (k.length > KEY_IN_ID && hashOf(k) === id) return k;
  return null;
}

/** `text` in at most `max` characters: a longer one keeps its start and its end (an item's `#n`) around an ellipsis. */
export function fitText(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = Math.floor((max - 1) / 2);
  return `${text.slice(0, max - 1 - tail)}…${text.slice(text.length - tail)}`;
}
