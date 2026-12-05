import assert from "node:assert/strict";
import test from "node:test";
import { runCronTasks } from "./task-runner";

test("a failed task does not block later independent tasks", async () => {
  const ran: string[] = [];
  const result = await runCronTasks([
    { name: "first", run: async () => { ran.push("first"); throw new Error("failed"); } },
    { name: "second", run: async () => { ran.push("second"); return "ok"; } },
  ]);

  assert.deepEqual(ran, ["first", "second"]);
  assert.equal(result.succeeded, false);
  assert.deepEqual(result.failures, { first: "failed" });
  assert.deepEqual(result.results, { second: "ok" });
});

test("multiple task failures are reported without suppressing later work", async () => {
  const ran: string[] = [];
  const result = await runCronTasks([
    { name: "first", run: async () => { ran.push("first"); throw new Error("one"); } },
    { name: "second", run: async () => { ran.push("second"); throw new Error("two"); } },
    { name: "third", run: async () => { ran.push("third"); return 3; } },
  ]);

  assert.deepEqual(ran, ["first", "second", "third"]);
  assert.deepEqual(result.failures, { first: "one", second: "two" });
  assert.deepEqual(result.results, { third: 3 });
});

test("successful tasks return their results", async () => {
  const result = await runCronTasks([
    { name: "first", run: async () => 1 },
    { name: "second", run: async () => 2 },
  ]);

  assert.equal(result.succeeded, true);
  assert.deepEqual(result.results, { first: 1, second: 2 });
  assert.deepEqual(result.failures, {});
  assert.deepEqual(result.skipped, {});
});

test("dependent tasks run in order and are skipped if their prerequisite fails", async () => {
  const ran: string[] = [];
  const result = await runCronTasks([
    { name: "cleanup", run: async () => { ran.push("cleanup"); throw new Error("cleanup failed"); } },
    {
      name: "matching",
      dependsOn: ["cleanup"],
      run: async () => { ran.push("matching"); },
    },
    { name: "keepalive", run: async () => { ran.push("keepalive"); } },
  ]);

  assert.deepEqual(ran, ["cleanup", "keepalive"]);
  assert.match(result.skipped.matching, /cleanup/);
  assert.equal(result.succeeded, false);
});

test("dependent tasks run after successful prerequisites", async () => {
  const ran: string[] = [];
  const result = await runCronTasks([
    { name: "cleanup", run: async () => { ran.push("cleanup"); } },
    {
      name: "matching",
      dependsOn: ["cleanup"],
      run: async () => { ran.push("matching"); },
    },
  ]);

  assert.deepEqual(ran, ["cleanup", "matching"]);
  assert.equal(result.succeeded, true);
});
