// CLI of the grooming: `autocraft-server groom [--repo R] [--sweep] [--dry-run]`. Operator only: the box's shell is the operator's.
// A dry run lists each repo's candidates inline and writes nothing; without it a groom job is queued per repo, so a run never
// overlaps the autopilot's (one live job per step and repo).
import { runGroom } from "./index.ts";
import { shownRepo } from "../owners.ts";
import { repoArg } from "../cli-repo.ts";

function parseArgs(args: string[]): { repo?: string; sweep: boolean; dryRun: boolean } {
  const o: { repo?: string; sweep: boolean; dryRun: boolean } = { sweep: false, dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--sweep") o.sweep = true;
    else if (a === "--repo" && args[i + 1] !== undefined) o.repo = args[++i];
    else throw new Error(`unknown or incomplete option ${a}; usage: groom [--repo R] [--sweep] [--dry-run]`);
  }
  return o;
}

export const commands = {
  groom: {
    summary: "groom [--repo [OWNER/]R] [--sweep] [--dry-run]: close AutoCraft's own open issues whose work landed on the default branch; --dry-run lists the candidates with their references and stored verdicts and writes nothing, without it a groom job is queued per repo",
    async run(args: string[]): Promise<void> {
      const o = parseArgs(args);
      const [{ openDb }, { loadTrackedRepos }] = await Promise.all([import("../db/open.ts"), import("../data/control/index.ts")]);
      const db = await openDb();
      const tracked = [...(await loadTrackedRepos(db)).keys()].sort();
      const only = o.repo ? repoArg(o.repo) : null;
      if (only !== null && !tracked.includes(only)) throw new Error(`${o.repo} is not a tracked repo`);
      const repos = only !== null ? [only] : tracked;
      if (o.dryRun) {
        const { CLI_BY } = await import("../github/guard.ts");
        for (const repo of repos) {
          console.log(`${shownRepo(repo)}:`);
          await runGroom(db, { repo, sweep: o.sweep, by: CLI_BY, dryRun: true });
        }
        return;
      }
      const { CLI_QUEUE_BY, enqueue, JobError } = await import("../runner/jobs.ts");
      for (const repo of repos) {
        try {
          console.log(`${shownRepo(repo)}: job ${(await enqueue(db, "groom", { repo, sweep: o.sweep ? "yes" : "no" }, CLI_QUEUE_BY)).id} queued`);
        } catch (e) {
          if (e instanceof JobError) console.log(`${shownRepo(repo)}: not queued: ${e.message}`);
          else throw e;
        }
      }
    },
  },
};
