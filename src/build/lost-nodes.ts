// Nodes the cluster has lost: not Ready for longer than NODE_LOST_MS. Their kubelet is gone, so a pod there never ends and
// never finishes deleting, and a local volume pinned there (its claim's selected-node) can never be mounted again. The build and
// workspace launchers treat everything on a lost node as gone: pods there are force-deleted, a build task starts again from
// its first stage on a new volume without using an attempt or a restart, and a workspace rebuilds on a new volume from its
// base and checkpoint. A lost node's claims are no provisioner stall and its pods hold no pool back; the `nodes` health check
// names the node instead (src/health-checks.ts).
import type { Db } from "../db/index.ts";
import { loadKubeletUnreachable, saveKubeletUnreachable } from "../data/build/index.ts";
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

// Kubelets the API server could not reach (src/build/kube-api.ts kubeletUnreachable), by node name or kubelet address, in the
// database (`kubelet_unreachable`): job workers' execs find them as well as the runner's, and the runner places pods. Such a node
// reads Ready and its pods run, but exec and logs through it fail, so its room is left out of the capacity view, new build task
// pods and workspace pods on a fresh volume are kept off it, and a seed that failed there starts again elsewhere; nothing on it is
// deleted.

/** A node counts as unreachable for this long after the API server last failed to reach its kubelet. */
export const KUBELET_UNREACHABLE_MS = 10 * 60_000;

/** A process writes the same mark at most this often: a burst of failing execs makes one write. */
const MARK_EVERY_MS = 30_000;

/** The last mark this process wrote, per database and key. */
const lastMark = new WeakMap<Db, Map<string, number>>();

/** Records that the API server could not reach the kubelet of node `nameOrAddress` (its name or its kubelet's address). */
export async function markKubeletUnreachable(db: Db, nameOrAddress: string, nowMs: number): Promise<void> {
  let marks = lastMark.get(db);
  if (!marks) lastMark.set(db, marks = new Map());
  if (nowMs - (marks.get(nameOrAddress) ?? -Infinity) < MARK_EVERY_MS) return;
  await saveKubeletUnreachable(db, nameOrAddress, nowMs, KUBELET_UNREACHABLE_MS);
  marks.set(nameOrAddress, nowMs);
}

/** The kube client's hook for an exec or log read whose kubelet stayed unreachable (kube-api.ts kubeApi): marks it in `db`. */
export const kubeletMarker = (db: Db) => (address: string): void => void markKubeletUnreachable(db, address, Date.now()).catch(() => {});

/** Marks by node name or kubelet address, with when each spell began (epoch ms). */
export type KubeletMarks = ReadonlyMap<string, number>;

/** A launcher's last marks read, which stand while the database cannot be read. */
export type LastMarks = { marks: KubeletMarks };

/** The current marks, kept in `last`; while they cannot be read, the last ones read (`known` false). */
export async function currentMarks(db: Db, nowMs: number, last: LastMarks): Promise<{ marks: KubeletMarks; known: boolean }> {
  const marks = await loadKubeletUnreachable(db, nowMs, KUBELET_UNREACHABLE_MS).catch(() => null);
  if (marks) last.marks = marks;
  return { marks: last.marks, known: marks !== null };
}

/** Nodes whose kubelet the API server cannot reach, by name, with when the spell began (ISO). */
export type UnreachableNodes = ReadonlyMap<string, string>;

/** The nodes among `nodes`, lost ones aside, that `marks` names. */
export function markedNodes(nodes: readonly KNode[], lost: LostNodes, marks: KubeletMarks): UnreachableNodes {
  const out = new Map<string, string>();
  for (const n of nodes) {
    if (lost.has(n.metadata.name)) continue;
    const since = Math.min(...[n.metadata.name, ...(n.status?.addresses ?? []).map((a) => a.address)].map((k) => marks.get(k) ?? Infinity));
    if (since !== Infinity) out.set(n.metadata.name, new Date(since).toISOString());
  }
  return out;
}

/**
 * markedNodes, unless every node our pods can go on (`usable`) is marked: then none is, as for lostNodes. Nodes our pods never
 * use (control plane, tainted, cordoned, another arch) count neither way.
 */
export function unreachableNodes(nodes: readonly KNode[], lost: LostNodes, marks: KubeletMarks, usable: (n: KNode) => boolean): UnreachableNodes {
  const out = markedNodes(nodes, lost, marks);
  const open = nodes.filter((n) => usable(n) && !lost.has(n.metadata.name));
  return open.length && open.every((n) => out.has(n.metadata.name)) ? NO_LOST_NODES : out;
}

/** The lost and the unreachable nodes; `marksKnown` false when the marks are the last ones read (currentMarks). */
export type NodeTrouble = { lost: LostNodes; unreachable: UnreachableNodes; marksKnown: boolean };

const NO_NODE_TROUBLE: NodeTrouble = { lost: NO_LOST_NODES, unreachable: NO_LOST_NODES, marksKnown: false };

/**
 * The lost and unreachable nodes, or none when the nodes cannot be read (the launchers then wait as before). `usable`: the nodes
 * the caller's pods can go on; `last`: its last marks read.
 */
export async function readNodeTrouble(api: { listNodes(): Promise<KNode[]> } | null | undefined, db: Db, nowMs: number, usable: (n: KNode) => boolean, last: LastMarks): Promise<NodeTrouble> {
  if (!api) return NO_NODE_TROUBLE;
  let nodes: KNode[];
  try {
    nodes = await api.listNodes();
  } catch {
    return NO_NODE_TROUBLE;
  }
  const lost = lostNodes(nodes, nowMs);
  const { marks, known } = await currentMarks(db, nowMs, last);
  return { lost, unreachable: unreachableNodes(nodes, lost, marks, usable), marksKnown: known };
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

/** The environment's health text while nodes are unreachable from the API server. */
export const unreachableNodesText = (nodes: readonly string[]): string =>
  `${nodes.length === 1 ? "Node" : "Nodes"} ${[...nodes].sort().join(", ")} ${nodes.length === 1 ? "is" : "are"} unreachable from the cluster's API server; new build tasks and new workspace volumes go to the other nodes`;

/** The environment's health text for its lost and unreachable nodes alone. */
export const nodeTroubleText = (lost: readonly string[], unreachable: readonly string[]): string =>
  [lost.length ? lostNodesText(lost) : "", unreachable.length ? unreachableNodesText(unreachable) : ""].filter(Boolean).join(". ");

/** When `since` (ISO) was, as hh:mm UTC. */
export const hhmm = (since: string): string => since.slice(11, 16);
