// The reviews a review channel started (`discord_review_starts`), counted per poster against `discord_reviews_per_day`
// (src/discord/review-channel.ts). The poster is a keyed hash of the Discord user id; no message text is kept.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

/** How far back the count reaches. */
export const REVIEW_WINDOW_MS = 24 * 3_600_000;

/** Records one review the poster `author` (keyed hash) started on the item at `head` (null for an issue). */
export async function addReviewStart(db: Db, row: { author: string; repo: string; number: number; head: string | null; at: string }): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.discord_review_starts").values({ author: row.author, repo: row.repo, number: row.number, head: row.head, at: row.at }));
}

/**
 * The reviews `author` started within the day before `now`, and the time of the oldest of them (null with none). Rows of every
 * poster older than the day are removed first; one write.
 */
export async function reviewStartsSince(db: Db, author: string, now: string): Promise<{ count: number; oldest: string | null }> {
  const q = queryDb(db);
  const since = new Date(Date.parse(now) - REVIEW_WINDOW_MS).toISOString();
  return await db.write(async () => {
    await q.run(q.k.deleteFrom("main.discord_review_starts").where("at", "<=", since));
    const r = await q.get(q.k.selectFrom("main.discord_review_starts").select((eb) => [eb.fn.countAll<number | string>().as("n"), eb.fn.min("at").as("oldest")])
      .where("author", "=", author).where("at", ">", since), { label: "discord.reviewStartsSince" });
    return { count: Number(r?.n ?? 0), oldest: (r?.oldest as string | null | undefined) ?? null };
  });
}

/** Part of a deletion request by Discord user id: the poster's rows. Returns how many. */
export async function forgetReviewStarts(db: Db, author: string): Promise<number> {
  const q = queryDb(db);
  return Number((await q.run(q.k.deleteFrom("main.discord_review_starts").where("author", "=", author))).changes);
}
