// The chunks of a fetch response body, read through the stream's reader. Iterating a ReadableStream directly needs its
// async iterator type, which the web dashboard's type check (it follows the dashboard's imports into server code) does
// not have; the reader works under both type checks.

/** Yields each chunk of `body` (nothing when there is none). Leaving the loop early cancels the stream; a cancel that fails is ignored, where `for await` over the stream would throw it. */
export async function* bodyChunks(body: ReadableStream<Uint8Array> | null | undefined): AsyncGenerator<Uint8Array, void, undefined> {
  if (!body) return;
  const reader = body.getReader();
  let done = false;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) {
        done = true;
        return;
      }
      yield r.value;
    }
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
