// The signed-in user's own MCP Connector tokens (src/dash/mcp/). Maintainers and operators make them (a viewer writes
// nothing, this included). A token acts with its login's current role, read on every call, so a token whose login became a
// viewer only reads; anyone may list and revoke their own. Only an operator or a maintainer
// makes a command token (`answer: true`): its agent may also send commands as its user, and it lasts 7 days.
// Task Runner credentials come from a device login instead (runners.ts).
import { isAddedStaff } from "./staff.ts";
import type { McpTokenCreated, McpTokens } from "../../../web/src/api/types.ts";
import { audit } from "../audit.ts";
import { cfAccessConfig } from "../server/cf-access.ts";
import { createToken, listTokens, MCP_TOKENS_PER_LOGIN, replaceToken, revokeToken, type TokenParent } from "../mcp/tokens.ts";
import { HttpError } from "../server/util.ts";
import type { Req } from "../types.ts";
import type { Db } from "../../db/index.ts";

const body = (req: Req): Record<string, unknown> => {
  const b = req.json;
  if (b === undefined) return {};
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "the body must be a JSON object");
  return b as Record<string, unknown>;
};

export const tokens = async (db: Db, req: Req): Promise<McpTokens> => ({ tokens: await listTokens(db, req.user.login, "connector"), max: MCP_TOKENS_PER_LOGIN, path: "/mcp", answering: true, serviceTokens: cfAccessConfig() !== null });

/** `parent`: the token making this one (an agent's create_token); the new token ends no later than it, and the audit entry names it. */
export async function create(db: Db, req: Req, parent?: TokenParent): Promise<McpTokenCreated> {
  if (req.user.role === "viewer") throw new HttpError(403, "viewers cannot make agent tokens");
  if (!isAddedStaff(req.user)) throw new HttpError(403, "only operators and maintainers an operator added make agent tokens");
  const b = body(req);
  if (b.answer !== undefined && typeof b.answer !== "boolean") throw new HttpError(400, "answer must be true or false");
  if (b.run === true) throw new HttpError(400, "a Task Runner gets its credential from Add Task Runner on the Connect page");
  if (b.answer === true && req.user.role !== "operator" && req.user.role !== "maintainer") throw new HttpError(403, "only operators and maintainers make tokens that send commands");
  const made = await createToken(db, req.user.login, b.label, { canAnswer: b.answer === true, ...(parent && { parent }) });
  const row = made.row;
  // The credential is shown only in this reply: when the audit or the list fails, it is revoked again, not left unseen in the list.
  try {
    await audit(db, req.user.login, "mcp-token-create", req.user.login, { id: row.id, label: row.label ?? undefined, ...(row.canAnswer ? { canAnswer: true } : {}), ...(parent ? { parentId: parent.id } : {}) });
    const list = await tokens(db, req);
    return { ...list, id: row.id, token: made.token, ...(made.service && { service: made.service }) };
  } catch (e) {
    await revokeToken(db, req.user.login, row.id, "connector").catch(() => {});
    throw e;
  }
}

/** Replaces one of the user's bearer connector tokens with a service token on the same credential; the new headers are shown once. */
export async function replace(db: Db, req: Req): Promise<McpTokenCreated> {
  const id = body(req).id;
  if (!Number.isInteger(id)) throw new HttpError(400, "id must be a token id");
  const r = await replaceToken(db, req.user.login, id as number);
  if (!r) throw new HttpError(404, "you have no such token");
  // The bearer token has ended and the new headers are shown only in this reply: when the audit or the list fails, the token is revoked, since nobody holds a working value.
  try {
    await audit(db, req.user.login, "mcp-token-replace", req.user.login, { id });
    return { ...await tokens(db, req), id: id as number, token: `${r.service.clientId} ${r.service.clientSecret}`, service: r.service };
  } catch (e) {
    await revokeToken(db, req.user.login, id as number, "connector").catch(() => {});
    throw e;
  }
}

export async function revoke(db: Db, req: Req): Promise<McpTokens> {
  const id = body(req).id;
  if (!Number.isInteger(id)) throw new HttpError(400, "id must be a token id");
  if (!await revokeToken(db, req.user.login, id as number, "connector")) throw new HttpError(404, "you have no such token");
  await audit(db, req.user.login, "mcp-token-revoke", req.user.login, { id });
  return await tokens(db, req);
}
