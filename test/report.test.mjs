import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRecommendedActions,
  classifyHealth,
  escapeMarkdown,
  formatDeterministicDeltaSummary,
  morningReport,
} from "../src/report.mjs";
import { computeCycleDelta } from "../src/agents.mjs";
import { tools } from "../src/omega-workflow.mjs";

const NOW = "2026-12-21T12:00:00.000Z";

test("1-2. executive summary counts and deterministic health classification", () => {
  assert.equal(classifyHealth({ broken: 0, overdue: 0 }).status, "HEALTHY");
  assert.equal(classifyHealth({ broken: 0, overdue: 2 }).status, "NEEDS ATTENTION");
  assert.equal(classifyHealth({ broken: 1, overdue: 2 }).status, "CRITICAL");

  const promises = [
    { id: "p1", kind: "docs", status: "kept", text: "Update README", sourceUrl: "https://example.invalid/i/1", confidence: 0.9, reason: "Merged PR", evidence: [{ type: "pr", merged: true, title: "Update README", url: "https://example.invalid/pr/1", relationship: "direct_reference", relevance: 0.9, explicitCompletion: true, date: "2026-12-20T00:00:00Z" }] },
    { id: "p2", kind: "quality", status: "in-progress", text: "Add tests", sourceUrl: "https://example.invalid/i/2", confidence: 0.55, reason: "Open PR", evidence: [{ type: "pr", merged: false, title: "WIP tests", url: "https://example.invalid/pr/2", relationship: "partial_overlap", relevance: 0.6 }] },
    { id: "p3", kind: "docs", status: "overdue", text: "Fix docs", deadlineAt: "2026-12-18", confidence: 0.65, reason: "Deadline passed", evidence: [] },
    { id: "p4", kind: "todo", status: "broken", text: "Fix flaky test", deadlineAt: "2026-12-01", confidence: 0.7, reason: "Missed by 20 days", evidence: [], ignoredEvidence: [{ title: "docs: note", reason: "Docs-only mismatch" }] },
    { id: "p5", kind: "delivery", status: "pending", text: "Ship v2", deadlineText: "this month", confidence: 0.1, reason: "Insufficient evidence", evidence: [] },
  ];

  const report = morningReport(promises, {
    runId: "run-1",
    repo: "octo/demo",
    now: NOW,
    fixes: [
      { promiseId: "p4", dryRun: true, output: "Proposed change to test file", referencedPaths: ["test/login.test.mjs"] },
    ],
    failures: [],
  });

  assert.match(report, /\| Total monitored \| 5 \|/);
  assert.match(report, /\| KEPT \| 1 \|/);
  assert.match(report, /\| IN PROGRESS \| 1 \|/);
  assert.match(report, /\| PENDING \| 1 \|/);
  assert.match(report, /\| OVERDUE \| 1 \|/);
  assert.match(report, /\| BROKEN \| 1 \|/);
  assert.match(report, /\| AWAITING REVIEW \(proposed fixes\) \| 1 \|/);
  assert.match(report, /Status: \*\*CRITICAL\*\*/);

  // Evidence transparency, links, confidence, days overdue, and ignored evidence.
  assert.match(report, /PR \(merged\): \[Update README\]\(https:\/\/example\.invalid\/pr\/1\)/);
  assert.match(report, /PR \(open\): \[WIP tests\]\(https:\/\/example\.invalid\/pr\/2\)/);
  assert.match(report, /explicit completion/);
  assert.match(report, /\[confidence 0\.9\]/);
  assert.match(report, /\[3 day\(s\) overdue\]/);
  assert.match(report, /ignored evidence: docs: note \(Docs-only mismatch\)/);

  // Proposed fix framing: never claims applied/committed/pushed.
  assert.match(report, /## Proposed Fixes \(1\)/);
  assert.match(report, /\[AWAITING REVIEW\]/);
  assert.match(report, /human review required: yes \| status: not applied, not committed, not pushed/);
  assert.match(report, /files: test\/login\.test\.mjs/);

  // No ANSI escape codes.
  assert.equal(/\x1b\[/.test(report), false);
});

test("3-14. empty states, malformed metadata, duplicates, legacy open status, and immutability", () => {
  const empty = morningReport([], { now: NOW });
  assert.match(empty, /Status: \*\*HEALTHY\*\*/);
  assert.match(empty, /## Kept \(0\)\n- none/);
  assert.match(empty, /## Overdue \(0\)\n- none/);
  assert.match(empty, /## Broken, needs you \(0\)\n- none/);
  assert.match(empty, /## In progress \(0\)\n- none/);
  assert.match(empty, /## Pending \(0\)\n- none/);
  assert.match(empty, /## Proposed Fixes \(0\)\n- none/);
  assert.match(empty, /No urgent action required\./);

  const dup = { id: "dup-1", kind: "docs", status: "open", text: "Legacy open item", evidence: null };
  const input = [dup, dup, null, { status: "overdue", text: "No deadline should not show days overdue" }];
  const snapshot = JSON.stringify(input);

  const report = morningReport(input, {
    now: NOW,
    fixes: [
      { promiseId: "dup-1", output: "First" },
      { promiseId: "dup-1", output: "Duplicate" },
      null,
    ],
  });

  assert.equal(JSON.stringify(input), snapshot); // no mutation
  assert.match(report, /\| Total monitored \| 2 \|/);
  assert.match(report, /\| PENDING \| 1 \|/); // legacy "open" mapped to PENDING
  assert.match(report, /\| OVERDUE \| 1 \|/);
  assert.equal(report.includes("day(s) overdue"), false); // missing deadline -> no days overdue
  assert.match(report, /## Proposed Fixes \(1\)/);
  assert.match(report, /evidence: none/);

  const actions = buildRecommendedActions({ broken: 1, overdue: 1, inProgress: 1, pending: 1 }, 1, 1);
  assert.equal(actions.length, 6);
  assert.equal(new Set(actions).size, 6);
});

test("15-17. untrusted Markdown escaping, secret redaction, unsafe URLs, and determinism", () => {
  const secret = "ghp_1234567890abcdef1234567890";
  const hostile = {
    id: "h-1",
    kind: "docs",
    status: "pending",
    text: "Normal\n## Fake Heading\n[Click](https://evil.invalid) `code` | pipe | " + secret,
    sourceUrl: "javascript:alert(1)",
    evidence: [{ type: "commit", title: "msg", url: "https://example.invalid/c/1" }],
  };

  const r1 = morningReport([hostile], { now: NOW, runId: "det", repo: "octo/sec" });
  const r2 = morningReport([hostile], { now: NOW, runId: "det", repo: "octo/sec" });
  assert.equal(r1, r2);
  assert.equal(r1.includes("## Fake Heading"), false);
  assert.equal(r1.includes("javascript:alert(1)"), false);
  assert.equal(r1.includes(secret), false);
  assert.ok(r1.includes("\\[REDACTED\\]") || r1.includes("[REDACTED]"));
  assert.match(escapeMarkdown("a\nb # heading"), /a b \\# heading/);
});

test("18-19. Omega morning_report tool shares identical structure and renders fixes consistently", async () => {
  const checked = [
    { id: "x-1", kind: "docs", status: "overdue", text: "Update docs", deadlineAt: "2026-12-19", confidence: 0.65, evidence: [{ type: "commit", title: "wip" }] },
  ];
  const fixes = [
    { promiseId: "x-1", dryRun: true, prompt: "Propose docs update" },
  ];
  const omegaOut = await tools.morning_report({
    ok: true,
    content: { repo: "octo/demo", runId: "r-omega", checked, fixes, failures: [] },
  });
  assert.match(omegaOut.report, /## Executive Summary/);
  assert.match(omegaOut.report, /## Overall Promise Health/);
  assert.match(omegaOut.report, /## Proposed Fixes \(1\)/);
  assert.match(omegaOut.report, /\| AWAITING REVIEW \(proposed fixes\) \| 1 \|/);
  assert.match(omegaOut.report, /## Recommended Actions/);
});

test("20-21. deterministic cycle delta overrides contradicting model prose for new and zero-change cycles", async () => {
  // Baseline cycle with 1 newly discovered promise (mirrors paced-live-20261221T183911Z PR #6 case).
  const pr6 = {
    id: "pr-6:0f26c7defb94",
    kind: "delivery",
    status: "pending",
    text: "This PR does not claim six-hour readiness.",
    sourceUrl: "https://github.com/BeastAyyG/promisewatch/pull/6",
    confidence: 0.1,
    evidence: [],
  };
  const baselineDelta = computeCycleDelta(null, [pr6]);
  assert.equal(baselineDelta.hasPrevious, false);
  assert.equal(baselineDelta.newlyDiscovered.length, 1);

  const baselineReport = morningReport([pr6], {
    runId: "pw-test-1",
    repo: "BeastAyyG/promisewatch",
    now: NOW,
    delta: baselineDelta,
    modelMode: "live",
    modelId: "openai/gpt-oss-20b",
    agentSummary: {
      summary: "No changes were detected compared to the previous monitoring cycle.",
      changesSinceLastCycle: "No changes were detected compared to the previous monitoring cycle.",
      newlyDiscovered: ["Model freeform text"],
      completed: ["Hallucinated completion"],
      concerning: [],
      uncertainties: ["Confidence score is 0.1."],
    },
  });
  assert.match(baselineReport, /Changes since last cycle: Initial baseline cycle; 1 newly discovered promise\(s\) \(no previous cycle for comparison\)\./);
  assert.equal(baselineReport.includes("No changes were detected"), false);
  assert.match(baselineReport, /### Newly Discovered\n- This PR does not claim six-hour readiness\./);
  assert.equal(baselineReport.includes("Hallucinated completion"), false);
  assert.match(baselineReport, /### Uncertainties\n- Confidence score is 0\.1\./);

  // Zero-change cycle must suppress contradicting model discovery/completion bullets.
  const zeroDelta = computeCycleDelta({ [pr6.id]: "pending" }, [pr6]);
  assert.equal(zeroDelta.hasPrevious, true);
  assert.equal(zeroDelta.newlyDiscovered.length, 0);
  assert.equal(zeroDelta.unchangedCount, 1);
  assert.equal(formatDeterministicDeltaSummary(zeroDelta), "No changes detected since last cycle (1 unchanged).");

  const zeroReport = morningReport([pr6], {
    runId: "pw-test-2",
    repo: "BeastAyyG/promisewatch",
    now: NOW,
    delta: zeroDelta,
    modelMode: "live",
    modelId: "openai/gpt-oss-20b",
    agentSummary: {
      summary: "Monitoring cycle finished cleanly.",
      changesSinceLastCycle: "2 newly discovered promises.",
      newlyDiscovered: ["Ghost promise"],
      completed: ["Ghost completion"],
      concerning: [],
      uncertainties: [],
    },
  });
  assert.match(zeroReport, /Changes since last cycle: No changes detected since last cycle \(1 unchanged\)\./);
  assert.equal(zeroReport.includes("2 newly discovered promises."), false);
  assert.equal(zeroReport.includes("Ghost promise"), false);
  assert.equal(zeroReport.includes("Ghost completion"), false);
  assert.match(zeroReport, /## Changes Since Last Cycle\n- Newly discovered: 0\n- Newly completed: 0\n- Newly overdue\/broken: 0\n- Unchanged: 1/);

  // Omega morning_report tool must always emit a deterministic baseline delta even without previousSnapshot.
  const omegaBaseline = await tools.morning_report({
    ok: true,
    content: { repo: "octo/demo", runId: "r-baseline", checked: [pr6], fixes: [], failures: [] },
  });
  assert.ok(omegaBaseline.delta);
  assert.equal(omegaBaseline.delta.hasPrevious, false);
  assert.equal(omegaBaseline.delta.newlyDiscovered.length, 1);
});
