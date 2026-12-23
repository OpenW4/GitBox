// How the item pane reads a failed item load. Only a 404 means the item is not tracked or the reader may not see it; any other
// failure is a load error that says what went wrong. The HTTP layer (web/src/api/http.ts) attaches `status` to the errors it
// throws. Plain data with no React, so the root test suite can load it.

/** The HTTP status the API client attached to a thrown error, if it attached one. */
export const statusOf = (e: unknown): number | undefined => {
  const status = (e as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : undefined;
};

/** A 404: the item is not tracked by AutoCraft, or the reader may not see it. */
export const isNotFound = (e: unknown): boolean => statusOf(e) === 404;

/** The text of a load error: the server's or the client's message, with the status added when the message does not name it. */
export function loadErrorText(e: unknown): string {
  const message = e instanceof Error ? e.message : "";
  const status = statusOf(e);
  if (status === undefined) return message;
  if (!message) return String(status);
  return message.includes(String(status)) ? message : `${message} (${status})`;
}
