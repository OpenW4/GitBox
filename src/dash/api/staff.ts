import type { Req, User } from "../types.ts";

/** Operators and maintainers read prompts, job logs, notes and disabled build environments; viewers do not. Accounts and access stay operator-only and do not use this. */
export const canSeeInternals = (req: Pick<Req, "user">): boolean => req.user.role === "operator" || req.user.role === "maintainer";

/**
 * Operators, and maintainers an operator added. A maintainer by GitHub write access (`auto`) has a maintainer's rights on the repos
 * it may write and sees internals of the repos it can read, but none of the account-level tools: agent tokens, Task Runners,
 * workspaces, the instance-wide prompts, the agent build share.
 */
export const isAddedStaff = (user: Pick<User, "role" | "auto">): boolean => user.role === "operator" || (user.role === "maintainer" && !user.auto);
