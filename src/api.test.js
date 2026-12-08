import assert from "node:assert/strict";
import test from "node:test";
import { parseApiResponse } from "./api.js";

test("reports a useful error when an API route returns non-JSON", async () => {
  const response = new Response("The page could not be found", {
    status: 404,
    headers: { "content-type": "text/plain" },
  });

  await assert.rejects(
    parseApiResponse(response),
    (error) => error.status === 404 && error.message.includes("non-JSON response")
  );
});
