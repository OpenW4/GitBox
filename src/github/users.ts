import { AppError, call, GITHUB_API } from "./app.ts";

/** A GitHub account as `/users/<login>` gives it: its id, its login as GitHub spells it, and its type (`User`, `Bot`, `Organization`). */
export type GithubUser = { id: number; login: string; type: string };

/** The GitHub account of a login, read without authentication. Null when there is no such account; throws when GitHub can't answer. */
export async function githubUser(login: string, base: string = GITHUB_API): Promise<GithubUser | null> {
  try {
    const j = (await call(base, `/users/${encodeURIComponent(login)}`, null)) as { id?: unknown; login?: unknown; type?: unknown };
    if (typeof j.id !== "number") throw new AppError("GitHub gave no user id");
    return { id: j.id, login: typeof j.login === "string" ? j.login : login, type: typeof j.type === "string" ? j.type : "" };
  } catch (e) {
    if (e instanceof AppError && e.status === 404) return null;
    throw e;
  }
}

/** The numeric id of a GitHub user, read without authentication. Null when there is no such user; throws when GitHub can't answer. */
export async function githubUserId(login: string, base: string = GITHUB_API): Promise<number | null> {
  return (await githubUser(login, base))?.id ?? null;
}
