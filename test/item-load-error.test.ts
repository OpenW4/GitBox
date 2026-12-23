import assert from "node:assert/strict";
import { test } from "node:test";
import { isNotFound, loadErrorText } from "../web/src/modules/maintain/core/itemLoad.ts";

// The API client throws an Error with the response's status attached (web/src/api/http.ts).
const failed = (status: number, message: string) => Object.assign(new Error(message), { status });

test("only a 404 reads as not tracked or not visible", () => {
  assert.equal(isNotFound(failed(404, "photocraft#4 is not a tracked repo")), true);
  for (const status of [400, 403, 500, 502, 503]) assert.equal(isNotFound(failed(status, "server error")), false, String(status));
});

test("a failure without a status, such as a dropped connection, is not a 404", () => {
  assert.equal(isNotFound(new TypeError("Failed to fetch")), false);
  assert.equal(isNotFound(undefined), false);
  assert.equal(isNotFound(null), false);
});

test("a load error keeps the server's message and names the status it did not", () => {
  const text = loadErrorText(failed(503, "database is busy"));
  assert.match(text, /^database is busy/);
  assert.match(text, /503/);
});

test("a status line from the client is not repeated", () => {
  assert.equal(loadErrorText(failed(500, "500 Internal Server Error")), "500 Internal Server Error");
});

test("an error with no message still says something", () => {
  assert.equal(loadErrorText(failed(502, "")), "502");
});
