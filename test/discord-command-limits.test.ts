// Discord refuses the whole guild command set when one description is over its limit, so every command is unregistered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Interactions } from "../src/discord/interactions.ts";
import { installInteractions } from "../src/discord/index.ts";

type Def = { name: string; type?: number; description?: string; options?: Def[]; choices?: { name: string }[] };

test("every registered Discord command, option and choice fits Discord's description limits", async () => {
  const stub: any = new Proxy(() => {}, { get: () => stub, apply: () => stub });
  let defs: Def[] = [];
  const rest: any = { async overwriteGuildCommands(_app: string, _guild: string, d: Def[]) { defs = d; } };
  const ix = new Interactions(rest, () => {});
  installInteractions(ix, { db: stub, keys: stub, rest: stub, search: stub, alerts: stub, log: () => {}, baseUrl: "https://example.invalid" });
  ix.dispatch("READY", { application: { id: "app" } });
  await ix.registerGuild("guild");
  assert.ok(defs.length > 0, "the commands are registered");
  const over: string[] = [];
  const walk = (d: Def, path: string, chat: boolean): void => {
    if (chat && (d.description ?? "").length > 100) over.push(`${path}: description ${d.description?.length}`);
    for (const c of d.choices ?? []) if (c.name.length > 100) over.push(`${path}/${c.name}: choice name ${c.name.length}`);
    for (const o of d.options ?? []) walk(o, `${path}/${o.name}`, true);
  };
  for (const d of defs) walk(d, d.name, d.type === undefined || d.type === 1);
  assert.deepEqual(over, []);
});
