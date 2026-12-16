// Nodes the cluster has lost: not Ready for longer than NODE_LOST_MS. Their kubelet is gone, so a pod there never ends and
// never finishes deleting, and a local volume pinned there (its claim's selected-node) can never be mounted again. The build and
// workspace launchers treat everything on a lost node as gone: pods there are force-deleted, a build task starts again from
// its first stage on a new volume without using an attempt or a restart, and a workspace rebuilds on a new volume from its
// base and checkpoint. A lost node's claims are no provisioner stall and its pods hold no pool back; the `nodes` health check
// names the node instead (src/health-checks.ts). Pure.
import type { KNode, KPod, KPvc } from "./kube-api.ts";

/** A node not Ready for this long counts as lost, with the pods and volumes it holds. */
export const NODE_LOST_MS = 5 * 60_000;

/** Set on a WaitForFirstConsumer claim once the scheduler picks the node its volume goes on; it stays after binding. */
export const SELECTED_NODE = "volume.kubernetes.io/selected-node";

/** Lost nodes by name, with when they stopped being Ready (ISO). */
export type LostNodes = ReadonlyMap<string, string>;

export const NO_LOST_NODES: LostNodes = new Map();

/**
 * The lost nodes among `nodes`. When every node reads as lost, none is: that is the API server's view failing, and moving work
 * would help nothing.
 */
export function lostNodes(nodes: readonly KNode[], nowMs: number): LostNodes {
  const out = new Map<string, string>();
  for (const n of nodes) {
    const ready = n.status?.conditions?.find((x) => x.type === "Ready");
    if (!ready || ready.status === "True") continue;
    const since = Date.parse(ready.lastTransitionTime ?? "");
    if (Number.isNaN(since) || nowMs - since <= NODE_LOST_MS) continue;
    out.set(n.metadata.name, new Date(since).toISOString());
  }
  return out.size === nodes.length ? NO_LOST_NODES : out;
}

/** The lost nodes, or none when the nodes cannot be read (the launchers then wait as before). */
export async function readLostNodes(api: { listNodes(): Promise<KNode[]> } | null | undefined, nowMs: number): Promise<LostNodes> {
  if (!api) return NO_LOST_NODES;
  try {
    return lostNodes(await api.listNodes(), nowMs);
  } catch {
    return NO_LOST_NODES;
  }
}

/** The node a claim's volume is pinned to, or null while none is picked. */
export const claimNode = (pvc: KPvc | undefined): string | null => pvc?.metadata.annotations?.[SELECTED_NODE] ?? null;

/** The lost node that holds a pod, its volume (`pvc`) or `node` (a kept volume's recorded node), or null. */
export function lostNodeOf(lost: LostNodes, pod: KPod | undefined, pvc: KPvc | undefined, node?: string | null): string | null {
  if (!lost.size) return null;
  for (const n of [pod?.spec?.nodeName, claimNode(pvc), node]) if (n && lost.has(n)) return n;
  return null;
}

/** Whether a pod is on a lost node: deleted, it must be deleted with no grace, as no kubelet will confirm it. */
export const onLostNode = (lost: LostNodes, pod: KPod): boolean => !!pod.spec?.nodeName && lost.has(pod.spec.nodeName);

/** The environment's health text while nodes are lost; the same each pass, so the health's `since` holds. */
export const lostNodesText = (nodes: readonly string[]): string =>
  `${nodes.length === 1 ? "Node" : "Nodes"} ${[...nodes].sort().join(", ")} ${nodes.length === 1 ? "is" : "are"} not ready; build and workspace pods run on the other nodes`;

/** When `since` (ISO) was, as hh:mm UTC. */
export const hhmm = (since: string): string => since.slice(11, 16);
