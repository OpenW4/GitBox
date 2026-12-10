// Conflicts inside a car: a PR that does not merge onto the tip of the clean layers asks the core for a conflict resolution onto that
// tip (`needs-resolution {base}`), and the resolved PR joins the last car of a later build, after its clean PRs (build.ts). PRs whose
// changes conflict with each other are asked one at a time (resolutionAsks).
import type { Db } from "../../db/index.ts";
import { carFixesOf, resolutionsAt, type CarFix } from "../../data/landing/index.ts";
import type { BatchGit } from "../batch-git.ts";
import type { MergeEvent } from "./events.ts";
import type { BuildPr, LaterPr } from "./build.ts";
import type { BuiltCar, CarFixLookup, ResolutionLookup } from "./types.ts";

/**
 * AutoCraft's stored resolutions of the repo (resolutions, keyed by number, head and base), as the car builder reads them: the
 * newest made onto `base` itself, else the newest made onto an ancestor of `base` (a car built on more PRs than when it was
 * resolved merges the same resolution on top of them). A resolution commit the cache lost is fetched from AutoCraft's branch that
 * holds it; one that is gone from there, or could not be fetched, is passed over.
 */
export function resolutionLookup(db: Db, repo: string, git: BatchGit): ResolutionLookup {
  return async (number, head, base) => {
    const all = await resolutionsAt(db, { repo, number }, head);
    const onto = all.filter((r) => r.base === base);
    for (const r of all) if (r.base !== base && (await git.git(["merge-base", "--is-ancestor", r.base, base])).code === 0) onto.push(r);
    for (const r of onto) if (await git.keptCommit(r.commit, r.remote, r.branch) === "kept") return r.commit;
    return null;
  };
}

/**
 * The repo's car CI fixes (car_fixes, keyed by number, head and base), as the car builder reads them for every PR it merges: the
 * newest made onto `base` itself, else the newest made onto an ancestor of `base` (the PRs ahead of it in the car are the ones the
 * fix was made with, and maybe more). The repo's fixes are read once per lookup; a fix commit the cache lost is fetched from
 * AutoCraft's branch that holds it, and one that is gone from there is passed over.
 */
export function carFixLookup(db: Db, repo: string, git: BatchGit): CarFixLookup {
  let all: Promise<CarFix[]> | null = null;
  return async (number, head, base) => {
    const mine = (await (all ??= carFixesOf(db, repo))).filter((f) => f.number === number && f.head === head);
    if (!mine.length) return null;
    const onto = mine.filter((f) => f.base === base);
    for (const f of mine) if (f.base !== base && (await git.git(["merge-base", "--is-ancestor", f.base, base])).code === 0) onto.push(f);
    for (const f of onto) if (await git.keptCommit(f.commit, f.remote ?? undefined, f.branch ?? undefined) === "kept") return { id: f.id, commit: f.commit };
    return null;
  };
}

/**
 * The `needs-resolution` asks of one train step, over each of its builds in order (`of`). A PR the build left out for want of a
 * resolution is asked for one, unless its head conflicts with the head of a PR whose resolution comes first: one being made now
 * (`resolving`, read once and only when a build leaves a PR out), one merged with its resolution in a car of this step, or one
 * asked for earlier in this step. Such a PR waits in the queue (`waits`), and its turn comes once that resolution has landed in a
 * car or its task ended. Two PRs whose own changes conflict cannot both land on the commit a resolution is made onto, so the
 * second resolution would be made again on top of the first: asking them one at a time costs one resolution per PR, not one per
 * PR and landing ahead of it.
 */
export function resolutionAsks(repo: string, git: BatchGit, resolving: () => Promise<readonly BuildPr[]>) {
  let live: readonly BuildPr[] | null = null;
  const mine: BuildPr[] = [];
  const pairs = new Map<string, boolean>();
  const conflict = async (a: BuildPr, b: BuildPr): Promise<boolean> => {
    const k = a.head < b.head ? `${a.head}:${b.head}` : `${b.head}:${a.head}`;
    let c = pairs.get(k);
    if (c === undefined) {
      // A pair git cannot merge (a head gone from the cache) holds nothing back: the PR is asked for its resolution.
      try { c = !await git.mergeTree(a.head, b.head); } catch { c = false; }
      pairs.set(k, c);
    }
    return c;
  };
  return {
    async of(built: { merged: readonly { number: number; head: string; resolved: boolean }[]; unresolved: BuiltCar["unresolved"] }): Promise<{ asks: NeedsResolution[]; waits: LaterPr[] }> {
      mine.push(...built.merged.filter((m) => m.resolved).map((m) => ({ number: m.number, head: m.head })));
      const asks: NeedsResolution[] = [];
      const waits: LaterPr[] = [];
      if (!built.unresolved.length) return { asks, waits };
      live ??= await resolving();
      for (const u of built.unresolved) {
        let first: BuildPr | null = null;
        for (const c of [...live, ...mine]) if (c.number !== u.number && await conflict(c, u)) { first = c; break; }
        if (first) {
          waits.push({ number: u.number, head: u.head, why: `its changes conflict with #${first.number}'s, whose conflict resolution comes first` });
          continue;
        }
        asks.push({ kind: "needs-resolution", item: { repo, number: u.number }, head: u.head, base: u.base });
        mine.push({ number: u.number, head: u.head });
      }
      return { asks, waits };
    },
  };
}

type NeedsResolution = Extract<MergeEvent, { kind: "needs-resolution" }>;
