// The Repos page's mock reads: the tracked repos with their counts, so each role sees what it may act on.
import type { Api } from "../client";
import type { MaintainRepo, User } from "../types";
import { mayFlipMock, repoOnMock, switchesMock } from "./repoSwitchMock";

const REPOS: Omit<MaintainRepo, "on" | "switches">[] = [
  { name: "photocraft", canRun: false, open: 186, started: 9, waiting: 3, mergedWeek: 31 },
  { name: "designcraft", canRun: false, open: 94, started: 3, waiting: 1, mergedWeek: 12 },
  { name: "wordcraft", canRun: false, open: 41, started: 0, waiting: 0, mergedWeek: 6 },
  { name: "deckcraft", canRun: false, open: 32, started: 1, waiting: 0, mergedWeek: 3 },
  { name: "craft-anything", canRun: false, open: 12, started: 0, waiting: 0, mergedWeek: 1 },
  { name: "example-org+craft-libs", canRun: false, open: 3, started: 0, waiting: 0, mergedWeek: 0 },
  { name: "craft-libs", canRun: false, open: 9, started: 0, waiting: 0, mergedWeek: 2 },
  { name: "font-preview-service", canRun: false, open: 7, started: 0, waiting: 0, mergedWeek: 0 },
];

export function createMaintainMock(me: User): Pick<Api, "maintain"> {
  const repos = structuredClone(REPOS);
  return {
    maintain: {
      async repos(): Promise<MaintainRepo[]> {
        const mine = repos.map((r) => ({ ...r, on: repoOnMock(r.name), switches: switchesMock(r.name), canRun: mayFlipMock(me, r.name) }));
        return new Promise((res) => setTimeout(() => res(structuredClone(mine)), 60));
      },
      async asked() {
        return { count: 1, questions: 0, notes: 1 };
      },
    },
  };
}
