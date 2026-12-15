// Outside-author daily budgets on fake data: the two numbers and the items held for one author.
import type { HeldAuthor, OutsideState } from "../types";
import { NOW } from "./fixtures";

const at = (min: number) => new Date(NOW - min * 60_000).toISOString();

/** The held items: 7 over an author's daily limit. */
let held: { author: string }[] = Array.from({ length: 7 }, () => ({ author: "wren-lat" }));

export const outside: OutsideState = { prsPerDay: 5, issuesPerDay: 5, heldByLimit: 7, authors: 1 };

const recount = (): void => {
  outside.heldByLimit = held.length;
  outside.authors = new Set(held.map((r) => r.author)).size;
};

export const heldAuthors = (): HeldAuthor[] =>
  [...new Set(held.map((r) => r.author))].map((author) => {
    const rows = held.filter((r) => r.author === author);
    const issues = Math.floor(rows.length / 3);
    return { author, prs: rows.length - issues, issues, oldest: at(rows.length * 130) };
  });

export function releaseAuthor(author: string): number {
  const n = held.filter((r) => r.author === author).length;
  held = held.filter((r) => r.author !== author);
  recount();
  return n;
}
