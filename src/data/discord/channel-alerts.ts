// The last state of each health check in an alert channel (`discord_channel_check_state`, src/discord/channel-alerts.ts). A row
// exists only while a check is not ok, so a check with no row is ok. The rows of a channel go when it is switched off.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

/** The checks of a channel that are not ok, with their last state ("fail" or "warn"). */
export async function loadCheckStates(db: Db, channelId: string): Promise<Map<string, string>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.discord_channel_check_state").select(["check_id", "state"]).where("channel_id", "=", channelId), { label: "discord.loadCheckStates" });
  return new Map(rows.map((r) => [r.check_id, r.state] as const));
}

/** Stores a check's state in a channel; a state of null (the check is ok) removes its row. */
export async function saveCheckState(db: Db, channelId: string, checkId: string, state: "fail" | "warn" | null): Promise<void> {
  const q = queryDb(db);
  if (state === null) {
    await q.run(q.k.deleteFrom("main.discord_channel_check_state").where("channel_id", "=", channelId).where("check_id", "=", checkId));
    return;
  }
  await q.run(q.k.insertInto("main.discord_channel_check_state").values({ channel_id: channelId, check_id: checkId, state })
    .onConflict((oc) => oc.columns(["channel_id", "check_id"]).doUpdateSet({ state })));
}

/** Removes the state of one channel. */
export async function clearCheckStates(db: Db, channelId: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.discord_channel_check_state").where("channel_id", "=", channelId));
}

/** Removes the state of every channel not in `keep` (all of them when `keep` is empty). Returns the rows removed. */
export async function clearCheckStatesExcept(db: Db, keep: string[]): Promise<number> {
  const q = queryDb(db);
  const del = q.k.deleteFrom("main.discord_channel_check_state");
  const res = await q.run(keep.length ? del.where("channel_id", "not in", keep) : del);
  return Number(res.changes);
}
