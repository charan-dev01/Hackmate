export type CronTask = {
  name: string;
  run: () => Promise<unknown>;
  dependsOn?: string[];
};

export type CronTaskRun = {
  results: Record<string, unknown>;
  failures: Record<string, string>;
  skipped: Record<string, string>;
  succeeded: boolean;
};

export async function runCronTasks(tasks: CronTask[]): Promise<CronTaskRun> {
  const taskNames = new Set<string>();
  for (const task of tasks) {
    if (taskNames.has(task.name)) throw new Error(`Duplicate cron task: ${task.name}`);
    for (const dependency of task.dependsOn ?? []) {
      if (!taskNames.has(dependency)) {
        throw new Error(`Cron task ${task.name} depends on a task that has not run: ${dependency}`);
      }
    }
    taskNames.add(task.name);
  }

  const results: Record<string, unknown> = {};
  const failures: Record<string, string> = {};
  const skipped: Record<string, string> = {};
  const states = new Map<string, "succeeded" | "failed" | "skipped">();

  for (const task of tasks) {
    const failedDependency = (task.dependsOn ?? []).find(
      (dependency) => states.get(dependency) !== "succeeded",
    );
    if (failedDependency) {
      const reason = `Skipped because dependency "${failedDependency}" did not succeed`;
      skipped[task.name] = reason;
      states.set(task.name, "skipped");
      console.error(`[cron:${task.name}] ${reason}`);
      continue;
    }

    try {
      results[task.name] = await task.run();
      states.set(task.name, "succeeded");
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      failures[task.name] = message;
      states.set(task.name, "failed");
      console.error(`[cron:${task.name}] failed`, error);
    }
  }

  return {
    results,
    failures,
    skipped,
    succeeded: Object.keys(failures).length === 0 && Object.keys(skipped).length === 0,
  };
}
