// A repo's merge breaker (design 5.1 paused): `merge:<repo>` pauses every merge of the repo (facts.ts pausesOf) and stops its merge
// train (src/merge/adapter.ts runQueue, src/github/guard.ts). It is the repo's Merge train switch (src/data/control/switch.ts):
// operators and the repo's maintainers pull it with the switch or from the Discord panel, and switch it back on. AutoCraft trips it
// on nothing: a post-merge review's blocking findings get follow-up issues, fixed through ordinary pull requests (src/effects/followups.ts).
import { loadTrips, resumeTrips } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";

export { mergeBreakerKey } from "../data/control/index.ts";
export const isMergeBreakerKey = (key: string): boolean => key.startsWith("merge:") && key.length > "merge:".length;

/** The evidence of a trip a post-merge review made (`postmerge:<repo>#<number>@<task>`), from when its findings paused merges. */
const fromPostMerge = (e: string): boolean => /^postmerge:.+#[1-9][0-9]*@[1-9][0-9]*$/.test(e);

/**
 * Resumes each active merge breaker whose evidence is all from post-merge reviews, which no longer pause merges: the trips
 * they left before. A trip with any other evidence stays. The resume re-checks the evidence it judged, so a trip that gained
 * other evidence meanwhile stays. Returns the keys lifted; once those trips are gone it finds nothing.
 */
export async function liftPostMergeTrips(db: Db): Promise<string[]> {
  const trips = [...(await loadTrips(db, { active: true })).values()]
    .filter((t) => isMergeBreakerKey(t.stage) && t.evidence.length > 0 && t.evidence.every(fromPostMerge));
  const lifted: string[] = [];
  for (const t of trips) {
    const done = await db.write(async () => {
      const now = (await loadTrips(db, { active: true, keys: [t.stage] })).get(t.stage);
      if (!now || JSON.stringify(now.evidence) !== JSON.stringify(t.evidence)) return false;
      return (await resumeTrips(db, [t.stage], "pipeline")).length > 0;
    });
    if (done) lifted.push(t.stage);
  }
  return lifted;
}
