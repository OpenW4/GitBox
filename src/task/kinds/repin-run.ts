// The autorepin preset's run (design 7.1): no model. The harness finds the commit (autorepin.ts repinPin), sets every manifest's
// pins on the upstream to it, rebuilds the lockfile in a build task with the merge train's lock step (src/merge/train/repin.ts),
// and pushes the one repin commit through the gate, whose pin-only rule accepts it. A PR approved for merge whose pins on the
// upstream are all commits on its default branch is left to its merge-train car, which repins once for every member.
import type { Db } from "../../db/index.ts";
import { addGateRecord } from "../../data/task/index.ts";
import { loadRepos } from "../../data/mirror/index.ts";
import { loadItemRow } from "../../data/item/index.ts";
import { InfraError } from "../../effects/infra.ts";
import { exec, fixupDir } from "../../github/git.ts";
import { BatchGit } from "../../merge/batch-git.ts";
import { jobInput, locksOf, pinnedTree, pinsAt, readLockTask, REPIN_STEP, targetOf } from "../../merge/train/repin.ts";
import { READERS } from "../../deps/reader.ts";
import { pinCommit } from "../../deps/on-default.ts";
import { repoToolchain } from "../../build/toolchain-choice.ts";
import { awaitBuildTask, gateTaskOnce } from "../build-check.ts";
import { commitDiff } from "../workspace.ts";
import { ghNameOf, ownerOf, slugOf } from "../../owners.ts";
import { t } from "../../i18n/index.ts";
import type { GateInput, RunEnd, Task, TaskRun } from "../contract.ts";
import { gate, gateDeps } from "../gate.ts";
import { gateInfraEnd, superseded } from "../session.ts";
import { defaultIdentity, harnessError, type MergeDeps } from "./update.ts";
import { repinDeps, repinPin, repinTarget, type RepinDeps } from "./autorepin.ts";

export type RepinRunDeps = Pick<MergeDeps, "gate" | "recordGate" | "identity" | "now"> & { pin?: RepinDeps };

const short = (sha: string): string => sha.slice(0, 8);
const reply = (text: string): RunEnd => ({ end: "outcome", outcome: "replied", result: { summary: text, reply: text } });
const failed = (why: string): RunEnd => ({ end: "outcome", outcome: "failed", why, result: { summary: why, reply: why } });

export async function runRepin(db: Db, task: Task, run: TaskRun, deps: RepinRunDeps = {}): Promise<RunEnd> {
  try {
    const target = repinTarget(task.instruction);
    if (target === "off") return reply(t("Autorepin is off for this pull request: nothing was repinned."));
    if (!target) return reply(t("Autorepin needs a pull request to follow, written as owner/name#12, name#12 or its link."));
    const pinDeps = deps.pin ?? repinDeps;
    const pin = await repinPin(db, target, pinDeps);
    if (pin.state === "ended") return reply(t("Nothing was repinned: {why}", { why: pin.why }));
    if (pin.state === "wait") return reply(t("Nothing was repinned yet: {why} Send the autorepin again once it is.", { why: pin.why }));
    const head = task.headAtStart;
    if (!head) throw new Error(`task ${task.id} (autorepin) has no head to repin`);
    const { repo } = task.item;
    const up = slugOf(pin.dep.repo);
    const slug = up.toLowerCase();
    const reader = READERS.find((r) => r.repin)!;
    const git = new BatchGit(exec, fixupDir(), repo);
    await git.init();
    if (!await git.fetchCommit(ownerOf(repo), ghNameOf(repo), head)) throw new InfraError("github", `${repo}@${short(head)} could not be fetched`);
    const paths = (await git.must(["ls-tree", "-r", "-z", "--name-only", head])).split("\0").filter((p) => reader.repin!.manifest(p));
    const pins = (await pinsAt(git, head, reader, new Set(paths))).filter((p) => p.repo === slug);
    const moves = pins.filter((p) => (p.how === "rev" && pinCommit(p) !== pin.commit) || (p.how === "branch" && pin.branch !== undefined && p.ref === pin.branch));
    if (!moves.length) {
      return reply(pins.some((p) => p.how === "rev" && pinCommit(p) === pin.commit)
        ? t("Nothing was repinned: the pull request already pins {up} at {commit} ({what}).", { up, commit: short(pin.commit), what: pin.what })
        : t("Nothing was repinned: the pull request pins nothing on {up} with a rev{branch}.", { up, branch: pin.branch ? t(" or the branch {b}", { b: pin.branch }) : "" }));
    }
    // The car repins a PR approved for merge once, with every other member, when its pins are commits on the default branch.
    const row = await loadItemRow(db, task.item);
    if (row?.goal === "merge" && moves.every((p) => p.how === "rev") && await allOnBranch(pinDeps, pin.dep, pin.main, moves.map((p) => pinCommit(p)))) {
      return reply(t("Nothing was repinned here: this pull request pins {up} at commits on its default branch, so its merge-train car repins {up} once for all its pull requests, at the oldest {main} commit that holds every pin.", { up, main: pin.main }));
    }
    const targets = [{ ...targetOf(reader, pin.dep.repo, slug, pin.commit, pins), ...(pin.branch && { branch: pin.branch }) }];
    const branch = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch;
    if (!branch) throw new InfraError("github", `the default branch of ${repo} is not in the mirror yet`);
    const root = await git.fetchMain(ownerOf(repo), ghNameOf(repo), branch);
    const job = await jobInput({ git, root, toolchain: (await repoToolchain(db, repo)).toolchain }, head, { targets });
    if ("why" in job) return failed(t("Nothing was repinned: {why}.", { why: job.why }));
    const locks = locksOf({ targets });
    const id = await gateTaskOnce(db, { step: REPIN_STEP, repo, headSha: root, baseSha: root, requires: { os: "linux", toolchains: [job.toolchain] }, plan: job.steps, patch: job.patch },
      async (n) => (await readLockTask(db, n, locks, log)).state === "passed");
    await awaitBuildTask(db, id);
    const lock = await readLockTask(db, id, locks, log);
    if (lock.state === "running") throw new InfraError("lint", `the lockfile rebuild in build task ${id} ended without a result`);
    if (lock.state === "failed") return failed(t("Nothing was repinned: the lockfile rebuild in build task {id} failed: {why}", { id, why: lock.why }));
    const tree = await pinnedTree(git, head, targets, [...lock.locks].map(([path, content]) => ({ path, content })));
    const who = await (deps.identity ?? defaultIdentity)(db, repo);
    const title = `Repin ${pin.dep.repo} to ${short(pin.commit)}`;
    const commit = await git.mergeCommit(tree, [head], `${title}\n\nSets every pin on ${up} to ${pin.commit} (${pin.what}) and rebuilds ${locks.join(", ")}.\n`, who, await git.fixedDate([head]));
    const input: GateInput = { task, repo, base: head, commit, diff: await commitDiff(git, head, commit), scopeSentence: "" };
    const g = await gate(db, input, { ...(deps.gate ?? gateDeps), pushCheck: async () => [] });
    await (deps.recordGate ?? addGateRecord)(db, run.id, { at: (deps.now ?? (() => new Date().toISOString()))(), turn: 0, result: g });
    if (g.pass) {
      const done = t("Repinned {up} to {commit} ({what}) and rebuilt the lockfile.", { up, commit: short(pin.commit), what: pin.what });
      return { end: "outcome", outcome: "pushed", result: { summary: done, reply: done }, pushedHead: g.head };
    }
    if (g.infra) return gateInfraEnd(task, false, g.infra);
    if (g.step === "lease" || g.step === "push") return superseded(g);
    const why = t("Nothing was pushed: the gate refused the repin at {step}: {problems}", { step: g.step, problems: g.problems.map((p) => `${p.path ? `${p.path}: ` : ""}${p.detail}`).join("; ") });
    return { end: "outcome", outcome: "failed", why, result: { summary: why, reply: why }, ...(g.cannot && { cannot: g.cannot }) };
  } catch (e) {
    return harnessError(e, task);
  }
}

const log = (line: string): void => console.log(line);

async function allOnBranch(deps: RepinDeps, dep: Task["item"], branch: string, commits: (string | null)[]): Promise<boolean> {
  for (const c of new Set(commits)) if (c === null || !(await deps.onBranch(dep, branch, c)).on) return false;
  return true;
}
