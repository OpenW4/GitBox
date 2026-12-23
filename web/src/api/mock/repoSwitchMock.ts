import type { Api } from "../client";
import type { RepoApproval, RepoSwitch, SwitchName, SwitchState, User } from "../types";
import { NOW } from "./fixtures";

const NAMES: SwitchName[] = ["enabled", "train", "review", "fix", "merge", "mainfix"];

/** The switches each tracked repo starts with; every other tracked repo starts with only AutoCraft Enabled and Merge train on. */
const START: Record<string, SwitchName[]> = {
  photocraft: ["enabled", "train", "review", "fix", "merge", "mainfix"],
  filmcraft: ["enabled", "train", "review", "fix", "merge"],
  pdfcraft: ["enabled", "train", "review", "fix", "merge"],
  "craft-libs": ["enabled", "train", "review", "fix", "merge", "mainfix"],
  designcraft: ["enabled", "review", "merge", "mainfix"],
  wordcraft: ["review"],
};

/** Who switched a switch off, with its reason, for the repos that start with it off. */
const OFF: Record<string, Partial<Record<SwitchName, { by: string; note?: string }>>> = {
  designcraft: { train: { by: "AutoCraft", note: "A post-merge review found a regression." } },
  wordcraft: { enabled: { by: "ochre-fox" }, train: { by: "ochre-fox" } },
};

// One store across role switches, so the repo list, the repo page, the settings and the item pages agree.
const store = new Map<string, Record<SwitchName, SwitchState>>();
const entry = (repo: string) => {
  let e = store.get(repo);
  if (!e) {
    const on = START[repo] ?? ["enabled", "train"];
    const at = new Date(NOW - 3 * 86400_000).toISOString();
    e = Object.fromEntries(NAMES.map((n) => {
      const off = OFF[repo]?.[n];
      return [n, on.includes(n) ? { on: true, by: "ochre-fox", at } : off ? { on: false, by: off.by, at, ...(off.note ? { note: off.note } : {}) } : { on: false, by: null, at: null }];
    })) as Record<SwitchName, SwitchState>;
    store.set(repo, e);
  }
  return e;
};

/** Whether a tracked repo's Review switch is on. */
export const repoOnMock = (repo: string): boolean => entry(repo).review.on;

/** Each switch of a tracked repo, on or off. */
export const switchesMock = (repo: string): Record<SwitchName, boolean> => {
  const e = entry(repo);
  return { enabled: e.enabled.on, train: e.train.on, review: e.review.on, fix: e.fix.on, merge: e.merge.on, mainfix: e.mainfix.on };
};

/** Fix red main as the repo settings carry it (TrackedRepo.mainFixing). */
export const mainFixingMock = (repo: string): RepoApproval => {
  const m = entry(repo).mainfix;
  return { approved: m.on, approvedBy: m.on ? m.by : null, approvedAt: m.on ? m.at : null };
};

/** A merge breaker resumed elsewhere (the Pipeline page) switches the repo's Merge train on. */
export const trainOnMock = (repo: string, by: string) => {
  const e = entry(repo);
  e.train = { on: true, by, at: new Date().toISOString() };
};

/** Untracking a repo turns its switches off. */
export const clearSwitchesMock = (repo: string) => {
  store.set(repo, Object.fromEntries(NAMES.map((n) => [n, { on: false, by: null, at: null }])) as Record<SwitchName, SwitchState>);
};

export const mayFlipMock = (me: User, repo: string): boolean => me.role === "operator" || me.runRepos.includes(repo);

export function createRepoSwitchMock(me: User, changed: () => void): Pick<Api, "repoSwitch"> {
  const view = (repo: string): RepoSwitch => {
    const switches = structuredClone(entry(repo));
    return { repo, ...switches.review, switches, mayFlip: mayFlipMock(me, repo) };
  };
  const later = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 120));
  return {
    repoSwitch: {
      get: (repo) => later(view(repo)),
      async set(repo, name, on) {
        if (!mayFlipMock(me, repo)) throw new Error(`${me.login} has no write access to ${repo}.`);
        const e = entry(repo);
        if (on && (name === "fix" || name === "merge") && !e.review.on) throw new Error(`Review is off on ${repo}; switch it on first.`);
        const at = new Date().toISOString();
        const flip = (n: SwitchName, v: boolean) => {
          if (e[n].on !== v) e[n] = { on: v, by: me.login, at };
        };
        flip(name, on);
        if (name === "review" && !on) for (const n of ["fix", "merge"] as const) flip(n, false);
        changed();
        return later(view(repo));
      },
    },
  };
}
