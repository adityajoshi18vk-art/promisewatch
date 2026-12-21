// Supervisor / Scheduler for unattended multi-cycle PromiseWatch operation (6+ hours).
//
// Responsibilities:
// - Drift-compensated interval scheduling (default 15 min -> 24 cycles in 6 hours).
// - Persistent atomic state (runs/supervisor-state.json) across restarts.
// - Bounded retries with exponential backoff + jitter for transient failures.
// - Rate-limit aware pause respecting resetAt when available.
// - Circuit breaker after repeated permanent/consecutive failures.
// - Cycle-over-cycle promise delta tracking and JSONL audit logging.
// - Graceful SIGINT/SIGTERM handling without fabricating cycle records.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { computeCycleDelta } from "./agents.mjs";
import { createRunJournal, formatCycleId } from "./journal.mjs";
import { redactModelError } from "./model-provider.mjs";

export const SUPERVISOR_STATE_VERSION = 1;
export const DEFAULT_SUPERVISOR_INTERVAL_MIN = 15;
export const DEFAULT_MAX_CYCLE_RETRIES = 2;
export const DEFAULT_CIRCUIT_BREAKER_LIMIT = 3;
const MIN_COOLDOWN_MS = 5_000;
const PERMANENT_ERROR_CODES = new Set(["INVALID_ARGS", "INVALID_CONFIG", "AUTH_FAILED", "NOT_FOUND", "MODEL_BUDGET_EXCEEDED", "LOCK_HELD"]);

export async function loadSupervisorState(path) {
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    if (raw && typeof raw === "object" && raw.version === SUPERVISOR_STATE_VERSION) {
      return raw;
    }
  } catch {
    // Missing or unreadable supervisor state starts fresh.
  }
  return null;
}

export async function saveSupervisorState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await rename(tmp, path);
}

function classifyErrorRetryability(err) {
  const code = err?.code;
  if (PERMANENT_ERROR_CODES.has(code)) return { retryable: false, isRateLimit: false };
  if (code === "RATE_LIMITED") return { retryable: true, isRateLimit: true };
  if (code === "NETWORK_ERROR" || code === "TIMEOUT" || code === "SERVER_ERROR" || code === "MODEL_TIMEOUT") {
    return { retryable: true, isRateLimit: false };
  }
  return { retryable: false, isRateLimit: false };
}

export function computeNextDelayMs({
  cycleStartedAtMs,
  nowMs,
  intervalMs,
  rateLimitResetAt = null,
  deadlineMs = Infinity,
  minCooldownMs = MIN_COOLDOWN_MS,
}) {
  let targetMs = cycleStartedAtMs + intervalMs;
  if (rateLimitResetAt) {
    const resetMs = Date.parse(rateLimitResetAt);
    if (Number.isFinite(resetMs) && resetMs + 5_000 > targetMs) {
      targetMs = resetMs + 5_000;
    }
  }
  const maxRemaining = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - nowMs) : Infinity;
  const rawWait = targetMs - nowMs;
  if (rawWait <= 0) return Math.min(minCooldownMs, maxRemaining);
  return Math.min(rawWait, maxRemaining);
}

export async function runSupervisedCycles({
  runCycle,
  repo = null,
  hours = 0,
  intervalMin = DEFAULT_SUPERVISOR_INTERVAL_MIN,
  maxPasses = null,
  maxCycleRetries = DEFAULT_MAX_CYCLE_RETRIES,
  circuitBreakerLimit = DEFAULT_CIRCUIT_BREAKER_LIMIT,
  statePath = join("runs", "supervisor-state.json"),
  journal = null,
  runId = null,
  modelMode = "echo",
  modelId = "echo",
  fresh = false,
  initialNextCycleNumber = null,
  minCooldownMs = MIN_COOLDOWN_MS,
  baseRetryDelayMs = 1_000,
  nowFn = () => Date.now(),
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  isShuttingDown = () => false,
  env = process.env,
  onLog = () => {},
} = {}) {
  const existing = fresh ? null : await loadSupervisorState(statePath);
  const effectiveRunId = existing?.runId ?? runId ?? `pw-${randomUUID().slice(0, 8)}`;
  const startMs = nowFn();
  const intervalMs = Math.max(10, Math.round(intervalMin * 60_000));
  const deadlineMs = hours > 0 ? startMs + hours * 3_600_000 : Infinity;

  const state = existing ?? {
    version: SUPERVISOR_STATE_VERSION,
    runId: effectiveRunId,
    repo,
    modelMode,
    modelId,
    intervalMin,
    startedAt: new Date(startMs).toISOString(),
    nextCycleNumber: initialNextCycleNumber ?? 1,
    completedCycles: 0,
    failedCycles: 0,
    consecutiveFailures: 0,
    status: "running",
    activeCycleId: null,
    activeCycleNumber: null,
    previousSnapshot: null,
    totalTokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0 },
    rateLimitResetAt: null,
    lastModelCallAt: null,
    lastCycleAt: null,
    lastError: null,
  };
  if (existing && Number.isInteger(initialNextCycleNumber) && initialNextCycleNumber > 0) {
    state.nextCycleNumber = initialNextCycleNumber;
  }
  state.status = "running";
  await saveSupervisorState(statePath, state);

  const activeJournal = journal ?? createRunJournal({ runId: effectiveRunId, env, now: () => new Date(nowFn()).toISOString() });
  const errors = [];
  let cyclesRun = 0;
  let circuitOpen = false;
  let interrupted = false;

  await activeJournal.record("run.started", {
    status: "started",
    modelId,
    modelMode,
    meta: { repo: repo ?? "demo", hours, intervalMin, maxPasses, resumed: Boolean(existing) },
  });

  try {
    // Honor a persisted rate-limit cooldown across restarts (clamped to run deadline).
    if (existing?.rateLimitResetAt && !isShuttingDown()) {
      const resetMs = Date.parse(existing.rateLimitResetAt);
      const nowMs = nowFn();
      if (Number.isFinite(resetMs) && resetMs > nowMs) {
        const remaining = hours > 0 ? Math.max(0, deadlineMs - nowMs) : resetMs - nowMs;
        const waitMs = Math.min(resetMs - nowMs, remaining);
        if (waitMs > 0) {
          await onLog(`honoring persisted rate-limit cooldown for ${Math.round(waitMs / 1000)}s`);
          await activeJournal.record("rate_limit.wait", {
            status: "waiting",
            meta: { delayMs: waitMs, resetAt: existing.rateLimitResetAt, reason: "persisted_rate_limit_cooldown" },
          });
          await sleepFn(waitMs);
        }
      }
      state.rateLimitResetAt = null;
      await saveSupervisorState(statePath, state);
    }

    do {
      if (isShuttingDown()) {
        interrupted = true;
        break;
      }

      const cycleNumber = state.nextCycleNumber;
      const cycleId = formatCycleId(effectiveRunId, cycleNumber);
      const cycleStartMs = nowFn();
      let rateLimitResetAt = null;
      let rateLimitPastDeadline = false;
      let cycleSucceeded = false;
      let lastErr = null;

      state.activeCycleId = cycleId;
      state.activeCycleNumber = cycleNumber;
      state.status = "running";
      await saveSupervisorState(statePath, state);

      await activeJournal.record("cycle.started", {
        cycleId,
        cycleNumber,
        status: "started",
        modelId,
        modelMode,
      });

      for (let attempt = 1; attempt <= maxCycleRetries + 1; attempt += 1) {
        if (isShuttingDown()) {
          interrupted = true;
          break;
        }
        try {
          const result = await runCycle({
            runId: effectiveRunId,
            cycleId,
            cycleNumber,
            attempt,
            deadlineMs,
            lastModelCallAtMs: state.lastModelCallAt ? Date.parse(state.lastModelCallAt) : null,
            previousSnapshot: state.previousSnapshot,
            journal: activeJournal,
          });
          const checked = Array.isArray(result?.checked) ? result.checked : [];
          const delta = computeCycleDelta(state.previousSnapshot, checked);
          state.previousSnapshot = delta.nextSnapshot;
          state.completedCycles += 1;
          state.consecutiveFailures = 0;
          state.nextCycleNumber = cycleNumber + 1;
          state.activeCycleId = null;
          state.activeCycleNumber = null;
          state.rateLimitResetAt = null;
          if (Number.isFinite(result?.lastModelCallAtMs)) {
            state.lastModelCallAt = new Date(result.lastModelCallAtMs).toISOString();
          }
          state.lastCycleAt = new Date(nowFn()).toISOString();
          state.lastError = null;
          if (result?.tokenUsage && typeof result.tokenUsage === "object") {
            if (!state.totalTokenUsage) {
              state.totalTokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0 };
            }
            for (const k of ["inputTokens", "outputTokens", "totalTokens", "reasoningTokens"]) {
              const v = Number(result.tokenUsage[k] ?? 0);
              if (Number.isFinite(v) && v > 0) state.totalTokenUsage[k] = (state.totalTokenUsage[k] ?? 0) + v;
            }
          }
          await saveSupervisorState(statePath, state);

          await activeJournal.record("cycle.finished", {
            cycleId,
            cycleNumber,
            attempt,
            status: "succeeded",
            modelId,
            modelMode,
            durationMs: nowFn() - cycleStartMs,
            counts: result?.counts ?? null,
            tokenUsage: result?.tokenUsage ?? null,
            delta: {
              newlyDiscovered: delta.newlyDiscovered.length,
              completed: delta.completed.length,
              regressed: delta.regressed.length,
              unchanged: delta.unchangedCount,
            },
          });
          cycleSucceeded = true;
          break;
        } catch (err) {
          lastErr = err;
          const safeMsg = redactModelError(err, env);
          const { retryable, isRateLimit } = classifyErrorRetryability(err);
          rateLimitResetAt = err?.rateLimit?.resetAt ?? rateLimitResetAt;
          if (isRateLimit && rateLimitResetAt) {
            state.rateLimitResetAt = rateLimitResetAt;
            await saveSupervisorState(statePath, state);
          }

          await activeJournal.record("cycle.failed", {
            cycleId,
            cycleNumber,
            attempt,
            status: "failed",
            modelId,
            modelMode,
            durationMs: nowFn() - cycleStartMs,
            error: { code: err?.code ?? "FAILURE", message: safeMsg },
          });

          if (!retryable || attempt > maxCycleRetries || isShuttingDown()) {
            break;
          }
          const rawDelayMs = isRateLimit && rateLimitResetAt
            ? Math.min(Math.max(0, Date.parse(rateLimitResetAt) - nowFn() + 5_000), 120_000)
            : Math.min(baseRetryDelayMs * 2 ** (attempt - 1), 30_000);
          const remainingMs = hours > 0 ? Math.max(0, deadlineMs - nowFn()) : rawDelayMs;
          if (isRateLimit && hours > 0 && rateLimitResetAt && Date.parse(rateLimitResetAt) > deadlineMs) {
            rateLimitPastDeadline = true;
            await onLog(`rate limit reset exceeds run deadline; stopping retries safely`);
            break;
          }
          const delayMs = Math.min(rawDelayMs, remainingMs);
          await onLog(`cycle ${cycleNumber} attempt ${attempt} failed (${safeMsg}); retrying in ${delayMs}ms`);
          await activeJournal.record("rate_limit.wait", {
            cycleId,
            cycleNumber,
            attempt,
            status: "waiting",
            meta: { delayMs, reason: isRateLimit ? "rate_limit" : "transient_retry" },
          });
          if (delayMs > 0) await sleepFn(delayMs);
        }
      }

      cyclesRun += 1;

      if (interrupted) {
        await saveSupervisorState(statePath, state);
        break;
      }

      if (!cycleSucceeded) {
        const safeMsg = redactModelError(lastErr, env);
        state.failedCycles += 1;
        state.consecutiveFailures += 1;
        state.activeCycleId = null;
        state.activeCycleNumber = null;
        state.lastError = safeMsg;
        state.nextCycleNumber = cycleNumber + 1;
        errors.push(lastErr);
        await saveSupervisorState(statePath, state);

        const { retryable } = classifyErrorRetryability(lastErr);
        if (rateLimitPastDeadline || !retryable || state.consecutiveFailures >= circuitBreakerLimit) {
          circuitOpen = true;
          await onLog(`supervisor circuit breaker tripped after ${state.consecutiveFailures} consecutive failure(s): ${safeMsg}`);
          break;
        }
      }

      if (maxPasses !== null && cyclesRun >= maxPasses) break;
      const nowMs = nowFn();
      if (hours <= 0 || nowMs >= deadlineMs) break;

      const waitMs = computeNextDelayMs({
        cycleStartedAtMs: cycleStartMs,
        nowMs,
        intervalMs,
        rateLimitResetAt,
        deadlineMs,
        minCooldownMs,
      });
      await onLog(`sleeping ${Math.round(waitMs / 1000)}s until next cycle (${cycleNumber + 1})`);
      await sleepFn(waitMs);
    } while (!isShuttingDown() && nowFn() < deadlineMs);

    if (isShuttingDown()) interrupted = true;
    state.status = interrupted ? "interrupted" : (errors.length === 0 ? "succeeded" : "failed");
    state.activeCycleId = null;
    state.activeCycleNumber = null;
    await saveSupervisorState(statePath, state);
  } finally {
    await activeJournal.record(interrupted ? "run.interrupted" : "run.finished", {
      status: interrupted ? "interrupted" : (errors.length === 0 ? "succeeded" : "failed"),
      modelId,
      modelMode,
      meta: {
        cyclesRun,
        completedCycles: state.completedCycles,
        failedCycles: state.failedCycles,
        circuitOpen,
      },
    });
    await activeJournal.flush();
  }

  return {
    runId: effectiveRunId,
    cyclesRun,
    completedCycles: state.completedCycles,
    failedCycles: state.failedCycles,
    consecutiveFailures: state.consecutiveFailures,
    circuitOpen,
    interrupted,
    errors,
    journalPath: activeJournal.path,
    statePath,
  };
}
