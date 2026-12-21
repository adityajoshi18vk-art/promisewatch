import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeNextDelayMs, runSupervisedCycles } from "../src/supervisor.mjs";
import { createRunJournal } from "../src/journal.mjs";

test("computeNextDelayMs compensates drift and respects rate-limit resetAt and deadline", () => {
  assert.equal(
    computeNextDelayMs({ cycleStartedAtMs: 0, nowMs: 120_000, intervalMs: 900_000 }),
    780_000
  );
  assert.equal(
    computeNextDelayMs({ cycleStartedAtMs: 0, nowMs: 950_000, intervalMs: 900_000, minCooldownMs: 5_000 }),
    5_000
  );
  assert.equal(
    computeNextDelayMs({
      cycleStartedAtMs: 0,
      nowMs: 100_000,
      intervalMs: 900_000,
      rateLimitResetAt: new Date(1_200_000).toISOString(),
    }),
    1_105_000
  );
  assert.equal(
    computeNextDelayMs({ cycleStartedAtMs: 0, nowMs: 100_000, intervalMs: 900_000, deadlineMs: 250_000 }),
    150_000
  );
});

test("supervisor retries transient failures, tracks cross-cycle deltas, and resumes persisted state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-sup-"));
  try {
    const statePath = join(dir, "supervisor-state.json");
    const journalPath = join(dir, "cycles.jsonl");
    let now = Date.parse("2026-12-21T00:00:00.000Z");
    let call = 0;
    const sleeps = [];

    const firstRun = await runSupervisedCycles({
      repo: "octo/demo",
      hours: 1,
      intervalMin: 15,
      maxPasses: 2,
      maxCycleRetries: 1,
      baseRetryDelayMs: 10,
      minCooldownMs: 10,
      statePath,
      journal: createRunJournal({ path: journalPath, runId: "sup-test" }),
      modelMode: "live",
      modelId: "mock-llm",
      nowFn: () => now,
      sleepFn: async (ms) => { sleeps.push(ms); now += ms; },
      runCycle: async ({ cycleNumber, attempt }) => {
        call += 1;
        if (cycleNumber === 1 && attempt === 1) {
          const err = new Error("temp network drop");
          err.code = "NETWORK_ERROR";
          throw err;
        }
        return {
          checked: cycleNumber === 1
            ? [{ id: "p1", status: "pending", text: "Add tests" }]
            : [{ id: "p1", status: "kept", text: "Add tests" }],
          counts: { mined: 1, kept: cycleNumber === 2 ? 1 : 0 },
          tokenUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    });

    assert.equal(call, 3); // c1 attempt 1 fail + c1 retry ok + c2 ok
    assert.equal(firstRun.completedCycles, 2);
    assert.equal(firstRun.circuitOpen, false);
    assert.ok(sleeps.length >= 2);

    // Resume from persisted supervisor state -> nextCycleNumber continues at 3.
    const resumed = await runSupervisedCycles({
      repo: "octo/demo",
      hours: 0,
      maxPasses: 1,
      statePath,
      journal: createRunJournal({ path: journalPath, runId: "sup-test" }),
      modelMode: "live",
      modelId: "mock-llm",
      nowFn: () => now,
      runCycle: async ({ cycleNumber, previousSnapshot }) => {
        assert.equal(cycleNumber, 3);
        assert.equal(previousSnapshot.p1, "kept");
        return { checked: [{ id: "p1", status: "kept", text: "Add tests" }], counts: { mined: 1, kept: 1 } };
      },
    });
    assert.equal(resumed.runId, firstRun.runId);
    assert.equal(resumed.completedCycles, 3);

    const events = (await readFile(firstRun.journalPath, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.event === "rate_limit.wait"));
    assert.ok(events.some((e) => e.event === "cycle.finished" && e.delta?.completed === 1));
    assert.equal(journalPath.endsWith(".jsonl"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supervisor trips circuit breaker on permanent AUTH_FAILED without retrying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-sup-cb-"));
  try {
    let attempts = 0;
    const res = await runSupervisedCycles({
      repo: "octo/private",
      hours: 6,
      maxCycleRetries: 3,
      statePath: join(dir, "state.json"),
      journal: createRunJournal({ path: join(dir, "cb.jsonl"), runId: "cb-test" }),
      runCycle: async () => {
        attempts += 1;
        const err = new Error("bad token");
        err.code = "AUTH_FAILED";
        throw err;
      },
    });
    assert.equal(attempts, 1);
    assert.equal(res.circuitOpen, true);
    assert.equal(res.failedCycles, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supervisor stops safely when rate-limit reset exceeds run deadline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-sup-rl-"));
  try {
    let attempts = 0;
    const slept = [];
    const now = Date.parse("2026-12-21T00:00:00.000Z");
    const res = await runSupervisedCycles({
      repo: "octo/rl",
      hours: 0.1, // 6 min deadline
      maxCycleRetries: 2,
      statePath: join(dir, "state.json"),
      journal: createRunJournal({ path: join(dir, "rl.jsonl"), runId: "rl-test" }),
      nowFn: () => now,
      sleepFn: async (ms) => { slept.push(ms); },
      runCycle: async () => {
        attempts += 1;
        const err = new Error("rate limit");
        err.code = "RATE_LIMITED";
        err.rateLimit = { resetAt: new Date(now + 30 * 60_000).toISOString() };
        throw err;
      },
    });
    assert.equal(attempts, 1);
    assert.equal(slept.length, 0);
    assert.equal(res.failedCycles, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supervisor honors persisted rate-limit cooldown after restart and clamps to deadline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-sup-cooldown-"));
  try {
    const statePath = join(dir, "supervisor-state.json");
    const journalPath = join(dir, "cooldown.jsonl");
    const { saveSupervisorState } = await import("../src/supervisor.mjs");
    let now = Date.parse("2026-12-21T00:00:00.000Z");
    await saveSupervisorState(statePath, {
      version: 1,
      runId: "cd-run",
      repo: "octo/cd",
      modelMode: "live",
      modelId: "mock-llm",
      intervalMin: 15,
      startedAt: new Date(now).toISOString(),
      nextCycleNumber: 2,
      completedCycles: 1,
      failedCycles: 1,
      consecutiveFailures: 1,
      status: "failed",
      previousSnapshot: null,
      rateLimitResetAt: new Date(now + 40_000).toISOString(),
      lastModelCallAt: null,
      totalTokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0 },
    });

    const slept = [];
    const res = await runSupervisedCycles({
      repo: "octo/cd",
      hours: 1,
      maxPasses: 1,
      statePath,
      journal: createRunJournal({ path: journalPath, runId: "cd-run" }),
      nowFn: () => now,
      sleepFn: async (ms) => { slept.push(ms); now += ms; },
      runCycle: async ({ cycleNumber }) => {
        assert.equal(cycleNumber, 2);
        return { checked: [], counts: { mined: 0 } };
      },
    });
    assert.equal(res.runId, "cd-run");
    assert.deepEqual(slept, [40_000]);
    const events = (await readFile(journalPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.event === "rate_limit.wait" && e.meta?.reason === "persisted_rate_limit_cooldown"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supervisor passes infinite deadlineMs during single-pass runs so inter-agent pacing still fires", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-sup-single-"));
  try {
    let singleDeadline = null;
    await runSupervisedCycles({
      repo: "octo/single",
      hours: 0,
      maxPasses: 1,
      statePath: join(dir, "single-state.json"),
      journal: createRunJournal({ path: join(dir, "single.jsonl"), runId: "single-run" }),
      runCycle: async ({ deadlineMs }) => {
        singleDeadline = deadlineMs;
        return { checked: [], counts: { mined: 0 } };
      },
    });
    assert.equal(singleDeadline, Infinity);

    // Timed runs must still retain their finite deadline.
    const fixedStart = Date.parse("2026-12-21T18:00:00.000Z");
    let timedDeadline = null;
    await runSupervisedCycles({
      repo: "octo/timed",
      hours: 2,
      maxPasses: 1,
      nowFn: () => fixedStart,
      statePath: join(dir, "timed-state.json"),
      journal: createRunJournal({ path: join(dir, "timed.jsonl"), runId: "timed-run" }),
      runCycle: async ({ deadlineMs }) => {
        timedDeadline = deadlineMs;
        return { checked: [], counts: { mined: 0 } };
      },
    });
    assert.equal(timedDeadline, fixedStart + 2 * 3_600_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
