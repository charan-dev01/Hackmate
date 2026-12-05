import assert from "node:assert/strict";
import test from "node:test";
import { decodePeopleCursor, encodePeopleCursor } from "./people-pagination";

test("people page cursors preserve the full stable ordering key", () => {
  const cursor = {
    emergencyUntil: "2026-12-05 10:11:12.123456+00:00",
    createdAt: "2026-12-05 10:11:12.123456+00:00",
    id: "123e4567-e89b-12d3-a456-426614174000",
  };
  assert.deepEqual(decodePeopleCursor(encodePeopleCursor(cursor)), cursor);
});

test("people page cursors reject malformed timestamps, ids, and payloads", () => {
  assert.equal(decodePeopleCursor("not-base64-json"), null);
  assert.equal(decodePeopleCursor(encodePeopleCursor({
    emergencyUntil: null,
    createdAt: "yesterday",
    id: "123e4567-e89b-12d3-a456-426614174000",
  })), null);
  assert.equal(decodePeopleCursor(encodePeopleCursor({
    emergencyUntil: null,
    createdAt: "2026-12-05T10:11:12Z",
    id: "not-a-uuid",
  })), null);
});
