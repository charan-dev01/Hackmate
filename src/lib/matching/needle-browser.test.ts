import assert from "node:assert/strict";
import test from "node:test";
import { cosineSimilarity } from "./needle-browser";

test("browser cosine similarity handles valid vector directions", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
});

test("browser cosine similarity retains throwing validation for invalid vectors", () => {
  assert.throws(() => cosineSimilarity([], []), /same non-zero dimension/);
  assert.throws(() => cosineSimilarity([1], [1, 0]), /same non-zero dimension/);
  assert.throws(() => cosineSimilarity([0, 0], [1, 0]), /zero-norm/);
  assert.throws(() => cosineSimilarity([Number.NaN], [1]), /finite values/);
  assert.throws(() => cosineSimilarity([Number.POSITIVE_INFINITY], [1]), /finite values/);
});
