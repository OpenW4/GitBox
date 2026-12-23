// Kubelets the cluster's API server could not reach (`kubelet_unreachable`, src/build/lost-nodes.ts), by node name or kubelet address.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

/**
 * Records a failure to reach the kubelet `key` at `nowMs`: a row whose last failure is within `windowMs` keeps its `since`; older
 * rows are deleted first, so a failure after a quiet spell starts a new one.
 */
export async function saveKubeletUnreachable(db: Db, key: string, nowMs: number, windowMs: number): Promise<void> {
  const q = queryDb(db);
  const now = new Date(nowMs).toISOString();
  await q.run(q.k.deleteFrom("main.kubelet_unreachable").where("last_at", "<", new Date(nowMs - windowMs).toISOString()));
  await q.run(q.k.insertInto("main.kubelet_unreachable").values({ key, since: now, last_at: now })
    .onConflict((oc) => oc.column("key").doUpdateSet({ last_at: now })));
}

/** The kubelets whose last failure is within `windowMs` of `nowMs`, with when their spell began (epoch ms). */
export async function loadKubeletUnreachable(db: Db, nowMs: number, windowMs: number): Promise<Map<string, number>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.kubelet_unreachable").select(["key", "since"]).where("last_at", ">=", new Date(nowMs - windowMs).toISOString()), { label: "build.loadKubeletUnreachable" });
  return new Map(rows.map((r) => [r.key, Date.parse(r.since)] as const));
}
