// Open questions (`questions`, state open) grouped for the control panel's decisions board: per maintainer login (the logins in
// an open question's inbox) and per repo. Only counts, times and kinds come out: no question text, no item titles.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

export type DecisionLogin = { login: string; count: number; oldestAt: string; kinds: string[]; repos: string[] };
export type DecisionRepo = { repo: string; count: number; oldestAt: string; kinds: string[] };
export type OpenDecisions = { total: number; logins: DecisionLogin[]; repos: Map<string, DecisionRepo> };

const inboxOf = (text: string): string[] => {
  try {
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

const older = (a: string, b: string): string => (a < b ? a : b);
const withKind = (kinds: readonly string[], kind: string): string[] => (kinds.includes(kind) ? [...kinds] : [...kinds, kind].sort());

/**
 * Every open question's repo, kind, ask time and inbox, in one statement, grouped here. A login is listed when it is in an open
 * question's inbox; a question counts once per login and once per repo. Logins and repos are not sorted: the panel does that.
 */
export async function openDecisions(db: Db): Promise<OpenDecisions> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(["repo", "kind", "asked_at", "inbox"]).where("state", "=", "open"), { label: "discord.openDecisions" });
  const logins = new Map<string, DecisionLogin>();
  const repos = new Map<string, DecisionRepo>();
  for (const r of rows) {
    const cur = repos.get(r.repo);
    repos.set(r.repo, cur
      ? { repo: r.repo, count: cur.count + 1, oldestAt: older(cur.oldestAt, r.asked_at), kinds: withKind(cur.kinds, r.kind) }
      : { repo: r.repo, count: 1, oldestAt: r.asked_at, kinds: [r.kind] });
    for (const login of new Set(inboxOf(r.inbox))) {
      const g = logins.get(login);
      logins.set(login, g
        ? { login, count: g.count + 1, oldestAt: older(g.oldestAt, r.asked_at), kinds: withKind(g.kinds, r.kind), repos: g.repos.includes(r.repo) ? g.repos : [...g.repos, r.repo].sort() }
        : { login, count: 1, oldestAt: r.asked_at, kinds: [r.kind], repos: [r.repo] });
    }
  }
  return { total: rows.length, logins: [...logins.values()], repos };
}

/** One open decision of a repo as the control panel lists it: its id, item number, kind, ask time and inbox. No question text. */
export type OpenDecision = { id: number; number: number; kind: string; askedAt: string; inbox: string[] };

/** The open decisions of `repo`, oldest first. 1 statement. */
export async function openDecisionsOf(db: Db, repo: string): Promise<OpenDecision[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(["id", "number", "kind", "asked_at", "inbox"])
    .where("repo", "=", repo).where("state", "=", "open").orderBy("asked_at").orderBy("id"), { label: "discord.openDecisionsOf" });
  return rows.map((r) => ({ id: r.id, number: r.number, kind: r.kind, askedAt: r.asked_at, inbox: inboxOf(r.inbox) }));
}
