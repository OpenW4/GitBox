// The job lease fence (src/db/fence.ts): a write from inside a job's scope (src/runner/job-scope.ts) commits only while the
// job's row still has the claim's number, so once another holder claims the job the old holder's writes fail with
// FENCED_CODE: a write transaction, a row write and a lone statement alike, and its rows in a write batch of several jobs
// (src/agents/batch.ts), whose other jobs' rows still commit. A claim waits for the old holder's write under
// way, in either `pg_write_mode`. Outside a job the role fence applies as before. Postgres only: SQLite fences nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finishRun, insertRun, type RunStart } from "../src/agents/runs.ts";
import { claimJob, markResumed } from "../src/data/jobs/index.ts";
import { forgetDomainSetting } from "../src/db/domains.ts";
import { assertFence, FENCED_CODE, FencedError, isFenced, setFence } from "../src/db/fence.ts";
import { jobsWrite } from "../src/data/jobs/queue.ts";
import { JobScope } from "../src/runner/job-scope.ts";
import type { Db } from "./helpers/raw-db.ts";
import { needsPg, testDatabase } from "./test-db.ts";
import { seedJobs } from "./data/jobs-fixture.ts";

const RULES = { step: "review", number: null, cap: null, mutexSteps: [], logPath: "/tmp/job-fence.log" };
/** Each job its own repo, so no claim is blocked by another job's same work. */
let repos = 0;
const repoOf = new Map<number, string>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An app database with a probe table the old holder's writes append to. */
async function withApp(fn: (db: Db, rowDb: Db) => Promise<void>): Promise<void> {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    await db.script("CREATE TABLE fence_probe (job BIGINT NOT NULL, what TEXT NOT NULL)");
    await fn(db, await t.open({ rowWrites: true }));
  } finally {
    await t.close();
  }
}

/** Claims a new job for `holder`; returns its id and the claim's scope. */
async function claimed(db: Db, holder: string): Promise<{ id: number; scope: JobScope }> {
  const repo = `app${repos++}`;
  const [id] = await seedJobs(db, [{ step: "review", repo }]);
  repoOf.set(id!, repo);
  const epoch = await claimJob(db, { ...RULES, repo, id: id!, holder });
  assert.notEqual(epoch, null);
  return { id: id!, scope: new JobScope(id!, () => {}, { holder, epoch: epoch! }) };
}

/** The job's run is taken back (its lease ran out), so another holder may claim it. */
const takeBack = async (db: Db, id: number) => assert.equal((await markResumed(db, [{ id, kind: "crash" }])).length, 1);

const probes = async (db: Db, id: number): Promise<string[]> =>
  (await db.prepare("SELECT what FROM fence_probe WHERE job = ? ORDER BY what").all(id) as { what: string }[]).map((r) => r.what);

/** The three kinds of write, each appending `what` to the probe table: a write transaction, a row write and a lone statement on a rowWrites handle. */
function writes(db: Db, rowDb: Db, id: number): Record<string, () => Promise<unknown>> {
  const probe = (on: Db, what: string) => on.prepare("INSERT INTO fence_probe (job, what) VALUES (?, ?)").run(id, what);
  return {
    write: () => db.write(() => probe(db, "write")),
    rows: () => db.write(() => probe(db, "rows"), { rows: true }),
    lone: () => probe(rowDb, "lone"),
  };
}

test("once another holder claims a job, every write from inside the old holder's scope fails with FENCED_CODE; the new holder's commit", { skip: needsPg }, async () => {
  await withApp(async (db, rowDb) => {
    const a = await claimed(db, "pod-a:1");
    const ws = writes(db, rowDb, a.id);
    for (const w of Object.values(ws)) await a.scope.run(w);
    assert.deepEqual(await probes(db, a.id), ["lone", "rows", "write"], "the holder's writes commit");
    await a.scope.run(() => assertFence(db));

    // Its lease is taken back (held_by cleared, the number kept): what the old run still writes is not refused yet.
    await takeBack(db, a.id);
    await a.scope.run(ws.write);

    const epoch = await claimJob(db, { ...RULES, repo: repoOf.get(a.id)!, id: a.id, holder: "pod-b:1" });
    assert.notEqual(epoch, null);
    await db.script(`DELETE FROM fence_probe`);
    for (const [name, w] of Object.entries(ws)) {
      await assert.rejects(a.scope.run(w), (e: unknown) => isFenced(e) && (e as { code?: unknown }).code === FENCED_CODE, `the old holder's ${name} is refused`);
    }
    await assert.rejects(a.scope.run(() => assertFence(db)), FencedError);
    assert.deepEqual(await probes(db, a.id), [], "nothing of the old holder committed");

    const b = new JobScope(a.id, () => {}, { holder: "pod-b:1", epoch: epoch! });
    for (const w of Object.values(ws)) await b.run(w);
    assert.deepEqual(await probes(db, a.id), ["lone", "rows", "write"], "the new holder's writes commit");
    // Outside any job, and in a run no claim leased (a command-line run), nothing checks the job's lease.
    await ws.write!();
    await new JobScope(a.id, () => {}).run(ws.write!);
  });
});

test("once another holder claims a job, the old holder's batched run starts and ends fail with FENCED_CODE; another job's in the same batch commit", { skip: needsPg }, async () => {
  await withApp(async (db) => {
    const a = await claimed(db, "pod-a:1");
    const c = await claimed(db, "pod-a:1");
    const start = (jobId: number): RunStart => ({ jobId, step: "review", stage: 1, promptId: "p", promptVersion: "1", provider: "claude", model: "m", items: [{ repo: repoOf.get(jobId)!, number: 1 }], prompt: "x" });
    const aRun = await a.scope.run(() => insertRun(db, start(a.id)));
    await takeBack(db, a.id);
    assert.notEqual(await claimJob(db, { ...RULES, repo: repoOf.get(a.id)!, id: a.id, holder: "pod-b:1" }), null);

    const fenced = (r: PromiseSettledResult<unknown>) => r.status === "rejected" && isFenced(r.reason) && (r.reason as { code?: unknown }).code === FENCED_CODE;
    // Asked for in one tick, outside a transaction: both rows go in one batch.
    const [lateStart, cStart] = await Promise.allSettled([a.scope.run(() => insertRun(db, start(a.id))), c.scope.run(() => insertRun(db, start(c.id)))]);
    assert.ok(fenced(lateStart!), "the old holder's run start is refused");
    assert.equal(cStart!.status, "fulfilled", "the other job's run start commits");
    const cRun = (cStart as PromiseFulfilledResult<number>).value;
    const [lateEnd, cEnd] = await Promise.allSettled([a.scope.run(() => finishRun(db, aRun, { state: "done" })), c.scope.run(() => finishRun(db, cRun, { state: "done" }))]);
    assert.ok(fenced(lateEnd!), "the old holder's run end is refused");
    assert.equal(cEnd!.status, "fulfilled", "the other job's run end commits");

    const runs = async (id: number) => (await db.prepare("SELECT id, state FROM agent_runs WHERE job_id = ? ORDER BY id").all(id) as { id: number; state: string }[]).map((r) => ({ id: Number(r.id), state: r.state }));
    assert.deepEqual(await runs(a.id), [{ id: aRun, state: "running" }], "nothing of the old holder's late writes committed");
    assert.deepEqual(await runs(c.id), [{ id: cRun, state: "done" }]);
  });
});

test("writes outside a job keep the role fence", { skip: needsPg }, async () => {
  await withApp(async (db) => {
    await db.prepare("INSERT INTO leader_leases (role, holder, epoch, expires_ms) VALUES ('runner', 'pod-a:1', 5, 0)").run();
    const probe = () => db.write(() => db.prepare("INSERT INTO fence_probe (job, what) VALUES (0, 'role')").run());
    try {
      setFence({ role: "runner", epoch: 4 });
      await assert.rejects(probe(), isFenced, "a stale role epoch is refused");
      await assert.rejects(assertFence(db), FencedError);
      setFence({ role: "runner", epoch: 5 });
      await probe();
      await assertFence(db);
    } finally {
      setFence(null);
    }
    assert.deepEqual(await probes(db, 0), ["role"]);
  });
});

/** Resolves once some session of the database waits for a lock. */
async function someoneWaits(db: Db): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const r = await db.prepare("SELECT count(*) AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE NOT l.granted AND d.datname = current_database()").get() as { n: number };
    if (Number(r.n) > 0) return;
    await sleep(20);
  }
  throw new Error("no session waits for a lock");
}

/**
 * The kinds of write the race runs. A plain write takes the writer lock exclusive, which the claim's batch waits for as well, so
 * there the claim's own lock is not what orders the two; a row write takes no writer lock, so the job's fence lock alone does.
 */
const KINDS: { name: string; opts: { rows: true } | undefined }[] = [
  { name: "a write under the writer lock", opts: undefined },
  { name: "a row write", opts: { rows: true } },
];

for (const mode of ["lock", "serializable"] as const) {
  for (const kind of KINDS) {
    test(`pg_write_mode ${mode}, ${kind.name}: a claim waits for the old holder's write under way, and the old holder's write that waits for a claim is refused`, { skip: needsPg, timeout: 60_000 }, async () => {
      await withApp(async (db) => {
        await db.prepare("INSERT INTO settings (key, value) VALUES ('pg_write_mode', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(mode);
        forgetDomainSetting();
        try {
          // The old holder's write holds while the claim comes: the claim commits after it, so the write is not lost.
          const a = await claimed(db, "pod-a:1");
          await takeBack(db, a.id);
          let release!: () => void;
          const held = new Promise<void>((r) => { release = r; });
          let inserted!: () => void;
          const wrote = new Promise<void>((r) => { inserted = r; });
          const write = a.scope.run(() => db.write(async () => {
            await db.prepare("INSERT INTO fence_probe (job, what) VALUES (?, 'held')").run(a.id);
            inserted();
            await held;
          }, kind.opts));
          await wrote;
          const claim = claimJob(db, { ...RULES, repo: repoOf.get(a.id)!, id: a.id, holder: "pod-b:1" });
          await someoneWaits(db);
          release();
          await write;
          assert.notEqual(await claim, null);
          assert.deepEqual(await probes(db, a.id), ["held"]);

          // The claim holds while the old holder's write comes: the write waits, then reads the new claim and is refused.
          const c = await claimed(db, "pod-a:1");
          await takeBack(db, c.id);
          let done!: () => void;
          const open = new Promise<void>((r) => { done = r; });
          let claimedNow!: () => void;
          const inClaim = new Promise<void>((r) => { claimedNow = r; });
          const claiming = jobsWrite(db, async () => {
            const epoch = await claimJob(db, { ...RULES, repo: repoOf.get(c.id)!, id: c.id, holder: "pod-b:1" });
            claimedNow();
            await open;
            return epoch;
          });
          await inClaim;
          const late = c.scope.run(() => db.write(() => db.prepare("INSERT INTO fence_probe (job, what) VALUES (?, 'late')").run(c.id), kind.opts));
          await someoneWaits(db);
          done();
          assert.notEqual(await claiming, null);
          await assert.rejects(late, isFenced, "the old holder's write after the claim is refused");
          assert.deepEqual(await probes(db, c.id), []);
        } finally {
          forgetDomainSetting();
        }
      });
    });
  }
}
