// GitHub side of the Label stage: ensure the label set exists, add labels to items.
// Every call goes through the mirror's Querier (gh api graphql, rate-limit aware).
import { CLI_BY, type By } from "../github/guard.ts";
import { guardLabels, guardRepo, type GuardedItem } from "../github/guard.ts";
import { setTimeout as sleepMs } from "node:timers/promises";
import { addLabels, createLabel, WritePacedError, type Writer } from "../github/write.ts";
import { Transient, type Querier } from "../mirror.ts";
import { runnable, triageDue } from "../triage/select.ts";
import { ALL_LABELS, PRIORITY_LABELS, type LabelDef } from "./set.ts";
import { jobItem } from "../runner/job-items.ts";
import { ownerOf } from "../owners.ts";
import { applyLocal, type LocalPatch } from "../data/mirror/index.ts";
import { addStageEvents } from "../data/stages/index.ts";
import type { Db } from "../db/index.ts";

export const BATCH = 10;          // mutations per request
export const WRITES_PER_MIN = 40; // below GitHub's content-creating limit, leaving the write pacing budget room for other writes
const NODE_LOOKUP = 25;
const PRIORITY_SET = new Set(PRIORITY_LABELS.map((l) => l.name.toLowerCase()));
const isPriority = (name: string): boolean => PRIORITY_SET.has(name.toLowerCase());

export class LabelsError extends Error {}

type Wait = (ms: number) => Promise<void>;

async function retrying<T>(f: () => Promise<T>, wait: Wait): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof Transient) || i >= 5) throw e;
      await wait(5_000 * i);
    }
  }
}

type Repo = { id: string; labels: Map<string, string> }; // lower-case name -> label id

export const repoLabelsQuery = (): string => `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id
    ${ALL_LABELS.map((l, i) => `l${i}: label(name: ${JSON.stringify(l.name)}) { id name }`).join("\n")} } }`;

export async function repoLabels(client: Querier, repo: string, wait: Wait = sleepMs as Wait): Promise<Repo> {
  const d = await retrying(() => client.query(repoLabelsQuery(), { owner: ownerOf(repo), name: repo }), wait);
  if (!d.repository) throw new LabelsError(`repo ${repo} not found`);
  const labels = new Map<string, string>();
  ALL_LABELS.forEach((l, i) => {
    const hit = d.repository[`l${i}`];
    if (hit) labels.set(l.name.toLowerCase(), hit.id);
  });
  return { id: d.repository.id, labels };
}

/**
 * Creates the missing labels of the set, or of `only` (lower-case names) when given. Returns the names missing (created when apply).
 * `members`: the verdicts of the items the labels are for (src/github/guard.ts guardRepo).
 */
export async function ensureLabels(client: Querier, repo: string, apply: boolean, w: Writer, wait: Wait = sleepMs as Wait, by: By = CLI_BY, o: { only?: ReadonlySet<string>; members?: readonly { ok: boolean }[] } = {}): Promise<LabelDef[]> {
  const have = await repoLabels(client, repo, wait);
  const missing = ALL_LABELS.filter((l) => !have.labels.has(l.name.toLowerCase()) && (!o.only || o.only.has(l.name.toLowerCase())));
  if (apply && missing.length) {
    const g = await guardRepo(w.db, repo, "labels", by, undefined, o.members ? { members: o.members } : {});
    if ("refused" in g) throw new LabelsError(g.refused);
    for (const l of missing) {
      await createLabel(w, g, client, repo, have.id, { name: l.name, color: l.color, description: l.description }, (f) => retrying(f, wait));
      await wait(1_000);
    }
  }
  return missing;
}

export type ApplyResult = { planned: number; labeled: number; failed: number[]; skipped: number; batches: number; dryRun: boolean; /** Why items that miss labels may not get them now, or null. */ held: string | null; /** True when applyLabels stopped before the last batch because `stopAt` passed. */ stopped?: boolean; /** True when applyLabels stopped because the GitHub write budget for bulk writes was used up. */ paced?: boolean };
export type ApplyOpts = { runId: string; limit?: number; apply: boolean; login?: string; /** Who asked; default: an operator at the command line. */ by?: By; wait?: Wait; log?: (s: string) => void;
  /** Called with the running count of items labelled, after each batch. */
  onLabeled?: (labeled: number) => void;
  /** Epoch ms after which no new batch starts. The items left still lack their labels, so the next run takes them. */
  stopAt?: number;
};

/** An item due for labels (src/triage/select.ts), and the labels to add. */
type Todo = { number: number; add: string[] };

export async function applyLabels(db: Db, client: Querier, repo: string, o: ApplyOpts): Promise<ApplyResult> {
  const wait = o.wait ?? (sleepMs as Wait);
  const log = o.log ?? (() => {});
  const w: Writer = { db, login: o.login ?? "cli" };
  const { may, held } = runnable(await triageDue(db, "label", { repo, run: o.runId, refused: true }), o.by ?? CLI_BY);
  if (held) log(`${repo}: ${held}`);
  let todo: Todo[] = may.map((p) => ({ number: p.facts.number, add: p.action.params!.add as string[] }));
  if (o.limit !== undefined) todo = todo.slice(0, o.limit);
  const res: ApplyResult = { planned: todo.length, labeled: 0, failed: [], skipped: 0, batches: 0, dryRun: !o.apply, held };
  if (!o.apply) for (const r of todo) log(`${repo}#${r.number}: would add ${r.add.join(", ")}`);
  if (!o.apply || !todo.length) return res;
  let have = await repoLabels(client, repo, wait);
  const needed = new Set(todo.flatMap((r) => r.add.map((a) => a.toLowerCase())));
  const lacking = new Set([...needed].filter((n) => !have.labels.has(n)));
  if (lacking.size) {
    // The labels the items need: each item's label action may run, so its verdict passes, also in a repo that is off when a person started it.
    for (const l of await ensureLabels(client, repo, true, w, wait, o.by ?? CLI_BY, { only: lacking, members: todo.map(() => ({ ok: true })) })) log(`${repo}: created "${l.name}"`);
    have = await repoLabels(client, repo, wait);
  }
  const unknown = [...needed].filter((n) => !have.labels.has(n));
  if (unknown.length) throw new LabelsError(`missing labels on ${repo}: ${unknown.join(", ")}; run labels ensure --repo ${repo} --apply`);

  for (let i = 0; i < todo.length; i += BATCH) {
    if (o.stopAt !== undefined && Date.now() >= o.stopAt) { res.stopped = true; break; }
    const chunk = todo.slice(i, i + BATCH);
    const started = Date.now();
    const ids = await nodeIds(client, repo, chunk.map((r) => r.number), wait);
    const live = (r: Todo) => ids.get(r.number);
    const gone = chunk.filter((r) => live(r)?.id && live(r)!.state && live(r)!.state !== "OPEN");
    await applyLocal(db, gone.map((r) => ({ kind: "state" as const, repo, number: r.number, state: live(r)!.state as "CLOSED" | "MERGED" })));
    for (const r of gone) log(`${repo}#${r.number}: skipped, now ${live(r)!.state} on GitHub`);
    res.skipped += gone.length;
    // A priority label a person set on GitHub that the mirror may never show (it reads only some labels): only the planned priority
    // label is dropped, so the item still gets its other labels, and the stage note does not record the dropped one. Its mirror row
    // takes the live labels, so the planner sees that priority label and does not plan one again.
    const writable: Todo[] = [];
    const seen: LocalPatch[] = [];
    for (const r of chunk) {
      if (!live(r)?.id || gone.includes(r)) continue;
      const theirs = live(r)!.labels.filter(isPriority);
      if (!theirs.length || !r.add.some(isPriority)) { writable.push(r); continue; }
      log(`${repo}#${r.number}: priority not added: has ${theirs.join(", ")} on GitHub`);
      seen.push({ kind: "labels", repo, number: r.number, labels: live(r)!.labels });
      const add = r.add.filter((a) => !isPriority(a));
      if (add.length) writable.push({ ...r, add });
      else { log(`${repo}#${r.number}: not labelled: nothing else is due`); res.skipped++; }
    }
    await applyLocal(db, seen);
    for (const r of chunk) if (!live(r)?.id) res.failed.push(r.number);
    const idMap = new Map([...ids].map(([n, v]) => [n, v.id] as [number, string | null]));
    // Each item of the batch is guarded just before the batch's write: its planned labels must still be due.
    const grants = new Map<number, GuardedItem>();
    for (const r of writable) {
      const g = await guardLabels(db, { repo, number: r.number }, o.by ?? CLI_BY, o.runId, r.add);
      if ("refused" in g) { log(`${repo}#${r.number}: not labelled: ${g.refused}`); res.skipped++; } else grants.set(r.number, g);
    }
    const guarded = writable.filter((r) => grants.has(r.number));
    const done: number[] = [];
    try {
      if (guarded.length) done.push(...await mutate(w, client, repo, guarded, idMap, have, wait, o.runId, grants));
    } catch (e) {
      if (!(e instanceof WritePacedError)) throw e;
      res.paced = true;
      log(`${repo}: ${e.message}`);
      break;
    }
    for (const r of guarded) if (!done.includes(r.number)) res.failed.push(r.number);
    const ok = guarded.filter((r) => done.includes(r.number));
    if (ok.length) {
      const at = new Date().toISOString();
      await addStageEvents(db, ok.map((r) => ({ repo, number: r.number, stage: "labeled", at, actor: "labels", note: `added: ${r.add.join(", ")}` })));
      for (const r of ok) await jobItem(db, repo, r.number, `labelled ${r.add.join(", ")}`, log);
      res.labeled += ok.length;
      o.onLabeled?.(res.labeled);
    }
    res.batches++;
    log(`${repo}: batch ${res.batches}: labelled ${ok.length} of ${chunk.length}`);
    const minMs = (chunk.length * 60_000) / WRITES_PER_MIN;
    const spent = Date.now() - started;
    if (spent < minMs && i + BATCH < todo.length) await wait(minMs - spent);
  }
  return res;
}

type Live = { id: string | null; state: string | null; labels: string[] };

export const nodeIdsQuery = (numbers: number[]): string => `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
      ${numbers.map((n) => `n${n}: issueOrPullRequest(number: ${n}) { ... on Issue { id state labels(first: 100) { nodes { name } } } ... on PullRequest { id state labels(first: 100) { nodes { name } } } }`).join("\n")} } }`;

// One batched read per chunk: the node id to write to, the live state and the live labels, which can be ahead of the mirror.
async function nodeIds(client: Querier, repo: string, numbers: number[], wait: Wait): Promise<Map<number, Live>> {
  const out = new Map<number, Live>();
  for (let i = 0; i < numbers.length; i += NODE_LOOKUP) {
    const part = numbers.slice(i, i + NODE_LOOKUP);
    const d = await retrying(() => client.query(nodeIdsQuery(part), { owner: ownerOf(repo), name: repo }), wait);
    for (const n of part) {
      const node = d.repository?.[`n${n}`];
      out.set(n, { id: node?.id ?? null, state: node?.state ?? null, labels: (node?.labels?.nodes ?? []).flatMap((l: { name: string } | null) => l?.name ? [l.name] : []) });
    }
  }
  return out;
}

// Returns the numbers whose mutation succeeded. A failed batch is retried item by item.
async function mutate(w: Writer, client: Querier, repo: string, rows: Todo[], ids: Map<number, string | null>, have: Repo, wait: Wait, runId: string, grants: Map<number, GuardedItem>): Promise<number[]> {
  const run = (part: Todo[]): Promise<number[]> => addLabels(w, client, repo,
    part.map((r) => ({ number: r.number, id: ids.get(r.number)!, labelIds: r.add.map((a) => have.labels.get(a.toLowerCase())!), names: r.add, g: grants.get(r.number)! })),
    (f) => retrying(f, wait), { run: runId });
  try {
    return await run(rows);
  } catch (e) {
    if (e instanceof Transient || e instanceof WritePacedError || rows.length === 1) {
      if (e instanceof Transient || e instanceof WritePacedError) throw e;
      return [];
    }
    const out: number[] = [];
    for (const r of rows) {
      try {
        out.push(...(await run([r])));
      } catch (e2) {
        if (e2 instanceof Transient || e2 instanceof WritePacedError) throw e2;
      }
    }
    return out;
  }
}
