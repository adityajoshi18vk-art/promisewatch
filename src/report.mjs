// Morning report generator: deterministic, evidence-rich, Markdown-safe handover.
// Reuses existing verifier annotations without introducing a second verifier.
// Never mutates caller objects, never exposes secrets, and never describes a
// Tirion proposal as an applied, committed, pushed, or merged change.
import { normalizeTimestamp } from "./promises.mjs";
import { redactSensitiveContent } from "./fixer.mjs";

const MS_PER_DAY = 864e5;
const MAX_TEXT_LENGTH = 240;
const MAX_SUMMARY_LENGTH = 300;
const MARKDOWN_ESCAPE_RE = /[\\*_`[\]<>|#]/g;

export function escapeMarkdown(value, maxLength = MAX_TEXT_LENGTH) {
  const safe = redactSensitiveContent(String(value ?? ""))
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const truncated = safe.length > maxLength ? `${safe.slice(0, maxLength)}...` : safe;
  return truncated.replace(MARKDOWN_ESCAPE_RE, (ch) => `\\${ch}`);
}

function safeHttpUrl(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString().replace(/\(/g, "%28").replace(/\)/g, "%29");
  } catch {
    return null;
  }
}

function formatLink(label, url) {
  const safeLabel = escapeMarkdown(label, 80);
  const href = safeHttpUrl(url);
  return href ? `[${safeLabel}](${href})` : safeLabel;
}

function formatDeadline(p) {
  const iso = normalizeTimestamp(p?.deadlineAt);
  if (iso) return iso;
  if (p?.deadlineText) return `"${escapeMarkdown(p.deadlineText, 80)}"`;
  return null;
}

function calcDaysOverdue(deadlineAt, nowIso) {
  const deadlineIso = normalizeTimestamp(deadlineAt);
  const refIso = normalizeTimestamp(nowIso);
  if (!deadlineIso || !refIso) return null;
  const diff = Date.parse(refIso) - Date.parse(deadlineIso);
  if (!Number.isFinite(diff) || diff <= 0) return null;
  return Math.floor(diff / MS_PER_DAY);
}

function dedupePromisesForReport(promises) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(promises) ? promises : []) {
    if (!p || typeof p !== "object") continue;
    const key = p.id ?? `${p.kind ?? ""}|${p.status ?? ""}|${p.sourceUrl ?? ""}|${p.text ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function dedupeFixesForReport(fixes) {
  const seen = new Set();
  const out = [];
  for (const fix of Array.isArray(fixes) ? fixes : []) {
    if (!fix || typeof fix !== "object") continue;
    const key = fix.promiseId ?? fix.prompt ?? fix.output ?? null;
    if (key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(fix);
  }
  return out;
}

function bucketStatus(status) {
  if (status === "kept") return "kept";
  if (status === "in-progress") return "in-progress";
  if (status === "overdue") return "overdue";
  if (status === "broken") return "broken";
  if (status === "awaiting-review") return "awaiting-review";
  return "pending"; // maps "pending", legacy "open", or missing status cleanly
}

export function classifyHealth(counts) {
  const broken = counts?.broken ?? 0;
  const overdue = counts?.overdue ?? 0;
  if (broken > 0) {
    return {
      status: "CRITICAL",
      rule: `${broken} broken promise(s) found (rule: any broken > 0 => CRITICAL).`,
    };
  }
  if (overdue > 0) {
    return {
      status: "NEEDS ATTENTION",
      rule: `${overdue} overdue promise(s) found with 0 broken (rule: broken = 0 and overdue > 0 => NEEDS ATTENTION).`,
    };
  }
  return {
    status: "HEALTHY",
    rule: "No broken or overdue promises (rule: broken = 0 and overdue = 0 => HEALTHY).",
  };
}

function formatEvidenceItem(ev) {
  if (!ev || typeof ev !== "object") return "invalid evidence entry";
  const typeLabel = ev.type === "pr"
    ? (ev.merged ? "PR (merged)" : "PR (open)")
    : escapeMarkdown(ev.type ?? "unknown", 24);
  const title = formatLink(ev.title || "(untitled)", ev.url);
  const metaParts = [];
  if (ev.relationship) metaParts.push(escapeMarkdown(ev.relationship, 32));
  if (typeof ev.relevance === "number") metaParts.push(`rel ${ev.relevance}`);
  if (ev.explicitCompletion) metaParts.push("explicit completion");
  const date = normalizeTimestamp(ev.date);
  if (date) metaParts.push(date);
  const suffix = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";
  return `${typeLabel}: ${title}${suffix}`;
}

function formatPromiseEntry(p, { label, nowIso, showOverdue = false }) {
  const kind = escapeMarkdown(p.kind ?? "unknown", 24);
  const text = escapeMarkdown(p.text ?? "(no description)", MAX_TEXT_LENGTH);
  const deadline = formatDeadline(p);
  const daysOverdue = showOverdue ? calcDaysOverdue(p.deadlineAt, nowIso) : null;
  const conf = typeof p.confidence === "number" && Number.isFinite(p.confidence)
    ? ` [confidence ${p.confidence}]`
    : "";
  const duePart = deadline ? ` [due ${deadline}]` : "";
  const overduePart = daysOverdue !== null ? ` [${daysOverdue} day(s) overdue]` : "";
  const safeSourceUrl = safeHttpUrl(p.sourceUrl);
  const sourcePart = safeSourceUrl
    ? ` (${safeSourceUrl})`
    : ` (source: ${escapeMarkdown(p.sourceId ?? "local", 80)})`;

  const lines = [`- [${label}] [${kind}] ${text}${duePart}${overduePart}${conf}${sourcePart}`];
  if (p.reason) {
    lines.push(`  reason: ${escapeMarkdown(p.reason, MAX_SUMMARY_LENGTH)}`);
  }
  const evList = Array.isArray(p.evidence) ? p.evidence : [];
  if (evList.length > 0) {
    lines.push(`  evidence: ${evList.map(formatEvidenceItem).join("; ")}`);
  } else {
    lines.push(`  evidence: none`);
  }
  const ignored = Array.isArray(p.ignoredEvidence) ? p.ignoredEvidence : [];
  if (ignored.length > 0) {
    const ignoredText = ignored
      .map((item) => `${escapeMarkdown(item?.title || "(untitled)", 80)} (${escapeMarkdown(item?.reason ?? "mismatch", 80)})`)
      .join("; ");
    lines.push(`  ignored evidence: ${ignoredText}`);
  }
  return lines.join("\n");
}

function renderSection(title, list, opts) {
  if (list.length === 0) return `## ${title} (0)\n- none\n`;
  return `## ${title} (${list.length})\n${list.map((p) => formatPromiseEntry(p, opts)).join("\n")}\n`;
}

function renderProposedFixes(fixes, promisesById, repoLabel) {
  if (fixes.length === 0) {
    return `## Proposed Fixes (0)\n- none\n`;
  }
  const blocks = fixes.map((fix) => {
    const promiseId = fix.promiseId ?? null;
    const matched = promiseId ? promisesById.get(promiseId) : null;
    const promiseText = matched ? escapeMarkdown(matched.text, 160) : escapeMarkdown(promiseId ?? "unknown promise", 100);
    const modeLabel = fix.dryRun === false ? "proposal" : "dry-run proposal";
    const summaryRaw = fix.output || fix.prompt || "No proposal summary available.";
    const summary = escapeMarkdown(summaryRaw, MAX_SUMMARY_LENGTH);
    const files = Array.isArray(fix.referencedPaths) && fix.referencedPaths.length > 0
      ? fix.referencedPaths.map((f) => escapeMarkdown(f, 120)).join(", ")
      : "none specified";
    return [
      `- [AWAITING REVIEW] (${modeLabel}) Promise: ${promiseText}`,
      `  repo: ${escapeMarkdown(repoLabel, 100)} | human review required: yes | status: not applied, not committed, not pushed`,
      `  files: ${files}`,
      `  summary: ${summary}`,
    ].join("\n");
  });
  return `## Proposed Fixes (${fixes.length})\n${blocks.join("\n")}\n`;
}

export function buildRecommendedActions(counts, fixesCount, failuresCount) {
  const actions = [];
  if (counts.broken > 0) actions.push(`Investigate ${counts.broken} broken promise(s) and decide whether to fix or rescope.`);
  if (counts.overdue > 0) actions.push(`Review ${counts.overdue} overdue promise(s) with passed explicit deadlines.`);
  if (counts.inProgress > 0) actions.push(`Check missing completion proof for ${counts.inProgress} in-progress promise(s).`);
  if (fixesCount > 0) actions.push(`Review ${fixesCount} proposed fix(es) awaiting approval (none are applied automatically).`);
  if (counts.pending > 0) actions.push(`Follow up on ${counts.pending} pending promise(s) lacking evidence or explicit deadlines.`);
  if (failuresCount > 0) actions.push(`Inspect ${failuresCount} runtime failure(s) listed in "What went wrong".`);
  if (actions.length === 0) actions.push("No urgent action required.");
  return actions;
}

export function formatDeterministicDeltaSummary(delta) {
  if (!delta || typeof delta !== "object") return null;
  const discovered = Array.isArray(delta.newlyDiscovered) ? delta.newlyDiscovered.length : 0;
  const completed = Array.isArray(delta.completed) ? delta.completed.length : 0;
  const regressed = Array.isArray(delta.regressed) ? delta.regressed.length : 0;
  const unchanged = Number.isFinite(delta.unchangedCount) ? delta.unchangedCount : 0;

  if (!delta.hasPrevious) {
    if (discovered === 0) return "Initial baseline cycle; no promises discovered.";
    return `Initial baseline cycle; ${discovered} newly discovered promise(s) (no previous cycle for comparison).`;
  }
  if (discovered === 0 && completed === 0 && regressed === 0) {
    return `No changes detected since last cycle (${unchanged} unchanged).`;
  }
  const parts = [];
  if (discovered > 0) parts.push(`${discovered} newly discovered`);
  if (completed > 0) parts.push(`${completed} newly completed`);
  if (regressed > 0) parts.push(`${regressed} newly overdue/broken`);
  if (unchanged > 0) parts.push(`${unchanged} unchanged`);
  return `${parts.join(", ")}.`;
}

function formatDeltaBullet(item) {
  if (typeof item === "string") return escapeMarkdown(item, 220);
  if (!item || typeof item !== "object") return null;
  const text = item.text ?? item.id ?? "";
  return text ? escapeMarkdown(text, 220) : null;
}

const CONTRADICTORY_NO_CHANGES_RE = /\bno changes?(?: were| was)? detected\b/i;

function renderAgentSummary(agentSummary, delta = null) {
  if (!agentSummary || typeof agentSummary !== "object" || !agentSummary.summary) return [];
  const hasDelta = Boolean(delta && typeof delta === "object");
  const deterministicDeltaLine = hasDelta ? formatDeterministicDeltaSummary(delta) : null;
  const deltaHasChanges = hasDelta && (
    (Array.isArray(delta.newlyDiscovered) && delta.newlyDiscovered.length > 0)
    || (Array.isArray(delta.completed) && delta.completed.length > 0)
    || (Array.isArray(delta.regressed) && delta.regressed.length > 0)
  );
  const summaryText = deltaHasChanges && CONTRADICTORY_NO_CHANGES_RE.test(agentSummary.summary)
    ? deterministicDeltaLine
    : escapeMarkdown(agentSummary.summary, 400);

  const lines = [
    `## Agent Summary (Model-Assisted)`,
    summaryText,
  ];
  const changesLine = deterministicDeltaLine
    ?? (agentSummary.changesSinceLastCycle ? escapeMarkdown(agentSummary.changesSinceLastCycle, 300) : null);
  if (changesLine) {
    lines.push(``, `Changes since last cycle: ${changesLine}`);
  }
  const addBullets = (heading, items) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const formatted = items.map(formatDeltaBullet).filter(Boolean);
    if (formatted.length === 0) return;
    lines.push(``, `### ${heading}`);
    for (const item of formatted) lines.push(`- ${item}`);
  };
  addBullets("Newly Discovered", hasDelta ? delta.newlyDiscovered : agentSummary.newlyDiscovered);
  addBullets("Completed", hasDelta ? delta.completed : agentSummary.completed);
  addBullets("Concerning", agentSummary.concerning);
  addBullets("Uncertainties", agentSummary.uncertainties);
  lines.push(``);
  return lines;
}

function renderDeltaSection(delta) {
  if (!delta || typeof delta !== "object" || !delta.hasPrevious) return [];
  const lines = [
    `## Changes Since Last Cycle`,
    `- Newly discovered: ${delta.newlyDiscovered?.length ?? 0}`,
    `- Newly completed: ${delta.completed?.length ?? 0}`,
    `- Newly overdue/broken: ${delta.regressed?.length ?? 0}`,
    `- Unchanged: ${delta.unchangedCount ?? 0}`,
    ``,
  ];
  return lines;
}

function renderSonarSection(sonarStatus) {
  if (!sonarStatus || typeof sonarStatus !== "object") return [];
  const qg = sonarStatus.qualityGateStatus ?? "unavailable";
  const issues = sonarStatus.issuesTotal ?? "unavailable";
  return [
    `## SonarQube Cloud Status`,
    `- Outcome: ${escapeMarkdown(sonarStatus.outcome ?? "unknown", 40)}`,
    `- Quality Gate: ${escapeMarkdown(qg, 40)}`,
    `- Open issues: ${escapeMarkdown(String(issues), 40)}`,
    ``,
  ];
}

export function morningReport(promises, meta = {}) {
  const finished = normalizeTimestamp(meta.now) ?? new Date().toISOString();
  const runId = escapeMarkdown(meta.runId ?? "demo", 80);
  const repoLabel = escapeMarkdown(meta.repo ?? "local demo", 120);
  const failures = Array.isArray(meta.failures) ? meta.failures : [];
  const fixes = dedupeFixesForReport(meta.fixes);

  const uniquePromises = dedupePromisesForReport(promises);
  const promisesById = new Map();
  const groups = { kept: [], "in-progress": [], overdue: [], broken: [], pending: [], "awaiting-review": [] };
  for (const p of uniquePromises) {
    if (p.id) promisesById.set(p.id, p);
    groups[bucketStatus(p.status)].push(p);
  }

  const counts = {
    total: uniquePromises.length,
    kept: groups.kept.length,
    inProgress: groups["in-progress"].length,
    overdue: groups.overdue.length,
    broken: groups.broken.length,
    pending: groups.pending.length,
    awaitingReview: groups["awaiting-review"].length,
  };

  const health = classifyHealth(counts);
  const actions = buildRecommendedActions(counts, fixes.length, failures.length);
  const modeLine = meta.modelMode
    ? [`Agents: ${meta.modelMode === "live" ? `live (${escapeMarkdown(meta.modelId ?? "configured", 60)})` : "offline-echo (no LLM reasoning)"}`]
    : [];

  return [
    `# PromiseWatch morning report`,
    `Run: ${runId}  Repo: ${repoLabel}  Finished: ${finished}`,
    ...modeLine,
    ``,
    `## Executive Summary`,
    `| Metric | Value |`,
    `| --- | --- |`,
    `| Repository | ${repoLabel} |`,
    `| Generated | ${finished} |`,
    `| Total monitored | ${counts.total} |`,
    `| KEPT | ${counts.kept} |`,
    `| IN PROGRESS | ${counts.inProgress} |`,
    `| PENDING | ${counts.pending} |`,
    `| OVERDUE | ${counts.overdue} |`,
    `| BROKEN | ${counts.broken} |`,
    ...(counts.awaitingReview > 0 ? [`| AWAITING REVIEW (verdict) | ${counts.awaitingReview} |`] : []),
    `| AWAITING REVIEW (proposed fixes) | ${fixes.length} |`,
    ``,
    `## Overall Promise Health`,
    `Status: **${health.status}** — ${health.rule}`,
    ``,
    ...renderAgentSummary(meta.agentSummary, meta.delta),
    ...renderDeltaSection(meta.delta),
    ...renderSonarSection(meta.sonarStatus),
    renderSection("Kept", groups.kept, { label: "KEPT", nowIso: finished }),
    renderSection("Overdue", groups.overdue, { label: "OVERDUE", nowIso: finished, showOverdue: true }),
    renderSection("Broken, needs you", groups.broken, { label: "BROKEN", nowIso: finished }),
    renderSection("In progress", groups["in-progress"], { label: "IN PROGRESS", nowIso: finished }),
    renderSection("Pending", groups.pending, { label: "PENDING", nowIso: finished }),
    ...(groups["awaiting-review"].length > 0
      ? [renderSection("Awaiting review", groups["awaiting-review"], { label: "AWAITING REVIEW", nowIso: finished })]
      : []),
    renderProposedFixes(fixes, promisesById, meta.repo ?? "local demo"),
    `## Recommended Actions`,
    ...actions.map((a) => `- ${a}`),
    ``,
    `## What went wrong`,
    failures.length > 0
      ? failures.map((f) => `- ${escapeMarkdown(f, MAX_SUMMARY_LENGTH)}`).join("\n")
      : `- Nothing crashed. Anything uncertain is listed above, not hidden.`,
    ``,
  ].join("\n");
}
