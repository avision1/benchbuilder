import { api } from "./api.js";
import { $, methods, element, button, input, select, field, show, handle, tab, modal,
  percent, decimal, table, panel, rowKey, download, downloadBlob, modelLabel } from "./ui.js";
import { manualGrades, pendingReviews, openReviewQueue, openPairwiseReview } from "./review.js";

let jobId;
let displayedReport;
let savingReview = false;
let active = false;

function gradeResult(grade) {
  const group = element("div", undefined, "grade-result");
  const title = element("div", undefined, "grade-title");
  title.append(element("strong", grade.label || methods.find(([name]) => name === grade.method)?.[1] || grade.method),
    element("span", grade.status, `badge ${grade.status}`));
  if (grade.score != null) title.append(element("small", percent(grade.score)));
  group.append(title);
  if (Object.hasOwn(grade, "expected")) {
    const expected = typeof grade.expected === "string" ? grade.expected : JSON.stringify(grade.expected, null, 2);
    group.append(element("strong", "Expected"), element("pre", expected));
  }
  if (grade.rubric) group.append(element("p", grade.rubric));
  if (grade.reason) group.append(element("p", grade.reason, "judge-reason"));
  if (grade.note) group.append(element("p", `Review note: ${grade.note}`));
  for (const child of grade.rules || []) group.append(gradeResult(child));
  return group;
}

function trialContents(row, container) {
  if (row.error) container.append(element("p", row.error));
  for (const turn of row.transcript || []) {
    container.append(element("strong", turn.source === "generated" ? "Generated prompt" : "Prompt"),
      element("pre", turn.prompt), element("strong", "Reply"), element("pre", turn.answer ?? "—"));
  }
  for (const grade of row.grades) container.append(gradeResult(grade));
}

async function submitRatings(endpoint, ratings) {
  if (savingReview) return false;
  const original = displayedReport;
  const runId = jobId;
  savingReview = true;
  try {
    const report = runId
      ? await api(`/v1/runs/${runId}/${endpoint}`, "POST", { ratings })
      : await api(`/v1/reports/${endpoint}`, "POST", { report: original, ratings });
    if (displayedReport !== original || jobId !== runId) return false;
    renderReport(report, true);
    show("Rating saved and scores recalculated.");
    return true;
  } finally {
    savingReview = false;
  }
}

function saveRating(model, row, grade, score, note) {
  return submitRatings("reviews", [{
    model: model.id, case_id: row.case_id, repetition: row.repetition,
    review_key: grade.review_key, score, ...(note.trim() ? { note } : {}),
  }]);
}

function saveDecision(matchId, winner, note) {
  return submitRatings("pairwise-reviews", [{ match_id: matchId, winner, ...(note.trim() ? { note } : {}) }]);
}

function caseResult(model, row) {
  const details = element("details", undefined, "report-case");
  details.dataset.trial = JSON.stringify([model.id, rowKey(row)]);
  const summary = element("summary");
  summary.append(document.createTextNode(`${row.case_id} · ${row.category} · Trial ${row.repetition} · `),
    element("span", row.status, row.status === "error" ? "error-status" : row.status));
  details.append(summary);
  trialContents(row, details);
  if (["error", "cancelled"].includes(row.status)) return details;
  for (const grade of manualGrades(row.grades)) {
    const line = element("div", undefined, "review-line");
    line.append(element("p", grade.rubric));
    const score = input(grade.score, () => {}, { type: "number" });
    score.min = "0";
    score.max = "1";
    score.step = "any";
    score.required = true;
    const note = input(grade.note, () => {}, { rows: 2 });
    note.maxLength = 2000;
    line.append(field("Review note", note), field("Manual score", score), button("Save rating", handle(async () => {
      if (!score.reportValidity()) return;
      await saveRating(model, row, grade, Number(score.value), note.value);
    })));
    details.append(line);
  }
  return details;
}

function caseMatrix(report, openTrial, differencesOnly) {
  const box = panel("Case × model", "Select a trial to compare replies and grades side by side.");
  const inspection = element("div", undefined, "matrix-inspection");
  const filter = element("input");
  filter.type = "checkbox";
  filter.checked = differencesOnly;
  filter.dataset.matrixFilter = "";
  box.firstChild.append(field("Disagreements only", filter, "checkbox"));
  const tableArea = element("div");
  const trials = new Map();
  report.models.forEach((model, index) => {
    for (const row of model.cases) {
      const key = rowKey(row);
      if (!trials.has(key)) trials.set(key, Array(report.models.length).fill(null));
      trials.get(key)[index] = row;
    }
  });
  function inspect(key, focus) {
    const rows = trials.get(key);
    const first = rows.find(Boolean);
    inspection.dataset.openTrial = key;
    inspection.replaceChildren(element("h3", `${first.case_id} · Trial ${first.repetition}`));
    const grid = element("div", undefined, "matrix-columns");
    rows.forEach((row, index) => {
      const column = element("section", undefined, "matrix-column");
      column.append(element("h3", modelLabel(report.models[index])));
      if (row) trialContents(row, column);
      else column.append(element("p", "Trial unavailable."));
      grid.append(column);
    });
    inspection.append(grid);
    inspection.hidden = false;
    if (focus) {
      inspection.focus();
      inspection.scrollIntoView({ block: "nearest" });
    }
  }
  function renderTable() {
    const entries = [];
    for (const [key, rows] of trials) {
      const results = new Set(rows.map((row) => row && JSON.stringify([row.status, row.score])));
      if (filter.checked && results.size < 2) continue;
      const { case_id, repetition } = rows.find(Boolean);
      entries.push([button(`${case_id} · Trial ${repetition}`, () => inspect(key, true), "text-button"),
        ...rows.map((row) => row
          ? element("span", `${row.status} · ${percent(row.score)}`, `badge matrix-status ${row.status}`)
          : "—")]);
    }
    tableArea.replaceChildren(entries.length ? table(["Trial", ...report.models.map(modelLabel)], entries)
      : element("p", "No trials match the filter.", "report-case"));
  }
  inspection.hidden = true;
  inspection.tabIndex = -1;
  filter.onchange = renderTable;
  renderTable();
  if (trials.has(openTrial)) inspect(openTrial, false);
  box.append(tableArea, inspection);
  return box;
}

function pairwisePanel(group) {
  const counts = group.summary.counts;
  const summary = `${counts.complete} decided · ${counts.review} pending · ${counts.error} errors · ${counts.unavailable + counts.cancelled} unavailable or cancelled`;
  const action = counts.review ? button(`Review A/B (${counts.review})`, () => openPairwiseReview({
    getReport: () => displayedReport, saveDecision, trialContents,
  })) : undefined;
  const box = panel("Pairwise A/B", summary, action);
  box.append(table(["Model", "Wins", "Ties", "Losses", "Win rate", "Elo"], group.models.map((alias) => {
    const stats = group.summary.models[alias];
    return [alias, stats.wins, stats.ties, stats.losses, percent(stats.win_rate), decimal(stats.elo)];
  })));
  const details = element("details", undefined, "report-case");
  details.append(element("summary", "Match decisions"));
  details.append(table(["Case", "Trial", "Decision", "Reason or note"], group.matches.map((match) => {
    const decision = match.status === "complete"
      ? (match.winner === "tie" ? "Tie" : `${match.sides[match.winner]} wins`)
      : match.status === "review" ? "Pending review" : match.status;
    return [match.case_id, match.repetition, decision,
      element("span", match.reason || match.note || match.error || "—", "pairwise-reason")];
  })));
  box.append(details);
  return box;
}

const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 8 });
function usd(value) {
  return value == null ? "—" : usdFormat.format(value);
}

function costPanel(report) {
  const total = report.cost;
  const summary = `${usd(total.estimated_usd)} estimated · ${total.priced_calls} priced calls · ${total.unpriced_calls} unpriced calls`;
  const box = panel("Estimated cost", summary);
  const row = (name, cost) => [name, usd(cost?.estimated_usd), cost?.priced_calls ?? 0,
    cost?.unpriced_calls ?? 0, usd(cost?.cost_per_passed_trial_usd)];
  const entries = report.models.map((model) => row(modelLabel(model), model.metrics.cost));
  if (report.pairwise?.cost) entries.push(row("Shared A/B judging", report.pairwise.cost));
  entries.push(row("Run total", total));
  box.append(table(["Target", "Estimated USD", "Priced calls", "Unpriced calls", "Cost per passed trial"], entries));
  return box;
}

function renderReport(report, preserve = false) {
  const output = $("report");
  const actions = element("div", undefined, "actions");
  const position = window.scrollY;
  const expanded = new Set(preserve ? [...output.querySelectorAll("details[open][data-trial]")].map((node) => node.dataset.trial) : []);
  const filters = new Map(preserve ? [...output.querySelectorAll("select[data-model]")].map((node) => [node.dataset.model, node.value]) : []);
  const openTrial = preserve ? output.querySelector("[data-open-trial]")?.dataset.openTrial : undefined;
  const differencesOnly = preserve && Boolean(output.querySelector("[data-matrix-filter]")?.checked);
  if (jobId) {
    for (const [suffix, label] of [["", "Download JSON"], [".csv", "Download CSV"]]) {
      const link = element("a", label, "btn btn-small");
      link.href = `/v1/runs/${jobId}/report${suffix}`;
      link.download = "";
      actions.append(link);
    }
  } else {
    actions.append(button("Download JSON", () => download("benchmark.report.json", report)));
    actions.append(button("Download CSV", handle(async () => {
      const blob = await api("/v1/reports/export.csv", "POST", { report }, "blob");
      downloadBlob("benchmark-results.csv", blob);
    })));
  }
  const pending = pendingReviews(report).length;
  if (pending) actions.append(button(`Review pending (${pending})`, () => openReviewQueue({
    getReport: () => displayedReport, saveRating, trialContents,
  })));
  const sweep = Boolean(report.options?.sweep);
  const label = sweep ? "model/variant combinations" : "model(s)";
  const aliasNames = new Map(report.models.map((model) => [model.id, modelLabel(model)]));
  output.replaceChildren(panel(report.benchmark.name, `${report.models.length} ${label} · ${decimal(report.wall_seconds)} seconds`, actions));
  const summary = element("div", undefined, "report-grid");
  for (const model of report.models) {
    const metric = model.metrics;
    const card = panel(modelLabel(model), model.model || model.provider);
    const stats = element("div", undefined, "stats");
    const topline = [
      ["Accuracy", percent(metric.accuracy)], ["Coverage", percent(metric.coverage)],
      ["Passed", `${metric.passed} / ${metric.total}`], ["Weighted", percent(metric.weighted_score)],
      ["P95 latency", metric.p95_latency_ms == null ? "—" : `${decimal(metric.p95_latency_ms, 0)} ms`],
      ["Errors", metric.errors],
    ];
    for (const [key, value] of Object.entries(model.scores)) topline.push([key, value.error || decimal(value.value)]);
    for (const [name, value] of topline) {
      const block = element("div", undefined, "stat");
      block.append(element("span", name), element("strong", value));
      stats.append(block);
    }
    card.append(stats, table(["Category", "Passed / total", "Accuracy", "Mean score"], Object.entries(model.categories).map(([name, category]) =>
      [name, `${category.passed} / ${category.total}`, percent(category.accuracy), percent(category.mean_score)])));
    summary.append(card);
  }
  output.append(summary);
  if (report.cost) output.append(costPanel(report));
  if (report.pairwise) output.append(pairwisePanel(report.pairwise));
  const repeatRows = report.models.filter((model) => model.repeat_statistics).map(({ id, repeat_statistics: stats }) => [
    aliasNames.get(id), stats.k, `${stats.complete_cases} / ${stats.total_cases}`, decimal(stats.mean_score_stddev, 3),
    percent(stats.pass_at_k), percent(stats.pass_all_k),
    stats.pass_at_k_ci95?.map(percent).join(" – ") || "—",
  ]);
  if (repeatRows.length) {
    const reliability = panel("Repeat reliability", "Uses cases with a score on every repetition.");
    reliability.append(table(["Model", "Repeats", "Complete cases", "Mean score SD", "Pass@k", "Pass every repeat", "Pass@k 95% CI"], repeatRows));
    output.append(reliability);
  }
  if (report.comparisons.length) {
    const comparisons = panel(sweep ? "Variant comparison" : "Model comparison",
      sweep ? "Each variant is compared with the first variant for its model." : "Paired trials with scores from both models.");
    comparisons.append(table(["Baseline", "Model", "Pairs", "Mean delta", "Wins", "Ties", "Losses", "Sign test p"], report.comparisons.map((row) =>
      [aliasNames.get(row.baseline) || row.baseline, aliasNames.get(row.model) || row.model,
        row.paired_trials, decimal(row.mean_score_delta, 3), row.wins, row.ties, row.losses,
        row.significance?.p_value == null ? "—" : row.significance.p_value.toPrecision(3)])));
    output.append(comparisons);
  }
  const usage = panel("Model calls and token usage", "Token counts depend on what the provider reports.");
  usage.append(table(["Model", "Role", "Calls", "Retries", "Input tokens", "Output tokens"], report.models.flatMap((model) =>
    Object.entries(model.metrics.usage).filter(([, values]) => values.calls).map(([role, values]) =>
      [modelLabel(model), role, values.calls, values.retries, values.input_tokens ?? "—", values.output_tokens ?? "—"]))));
  output.append(usage);
  if (report.models.length > 1) output.append(caseMatrix(report, openTrial, differencesOnly));
  for (const model of report.models) {
    const cases = panel(`${modelLabel(model)} case results`, `${model.metrics.review_pending} pending manual review · ${model.metrics.cancelled} cancelled`);
    const filter = select([["all", "All statuses"], ...["pass", "fail", "error", "review", "cancelled", "ungraded"].map((name) => [name, name])],
      filters.get(model.id) || "all", (value) => display(value));
    filter.dataset.model = model.id;
    const list = element("div");
    function display(value) {
      list.replaceChildren();
      const rows = model.cases.filter((row) => value === "all" || row.status === value);
      for (const row of rows) {
        const details = caseResult(model, row);
        details.open = expanded.has(details.dataset.trial);
        list.append(details);
      }
      if (!rows.length) list.append(element("p", "No cases match this status.", "report-case"));
    }
    cases.firstChild.append(field("Status", filter));
    cases.append(list);
    display(filter.value);
    output.append(cases);
  }
  displayedReport = report;
  if (preserve) window.scrollTo(0, position);
}

async function readReport(file, limit = 64 * 1024 * 1024) {
  if (!file) throw new Error("Select a saved BenchBuilder report.");
  if (file.size > limit) throw new Error(`Each report must be at most ${limit / (1024 * 1024)} MiB.`);
  const report = JSON.parse(await file.text());
  if (report?.report_version !== 1 || typeof report.benchmark?.name !== "string" ||
    !Array.isArray(report.comparisons) || !Array.isArray(report.models) || !report.models.length ||
    report.models.some((model) => !model || typeof model.id !== "string" || !model.metrics?.usage ||
      !model.categories || !model.scores || !Array.isArray(model.cases) ||
      model.cases.some((row) => !row || !Array.isArray(row.grades)))) {
    throw new Error("Select a version 1 BenchBuilder report.");
  }
  return report;
}

function reportDiffMetric(metric, values) {
  const count = metric === "errors";
  const latency = metric.endsWith("_ms");
  function format(value, change = false) {
    if (value == null) return "—";
    const sign = change && value > 0 ? "+" : "";
    if (count) return `${sign}${value.toFixed(0)}`;
    if (latency) return `${sign}${value.toFixed(1)} ms`;
    return change ? `${sign}${(value * 100).toFixed(1)} pp` : percent(value);
  }
  const direction = values.delta * (count || latency ? -1 : 1);
  const state = direction > 0 ? "diff-good" : direction < 0 ? "diff-bad" : "";
  const delta = element("span", format(values.delta, true), state);
  if (state) delta.title = direction > 0 ? "Improvement" : "Regression";
  return [metric, format(values.before), format(values.after), delta];
}

function compareReports() {
  const baselineFile = element("input");
  const candidateFile = element("input");
  for (const input of [baselineFile, candidateFile]) {
    input.type = "file";
    input.accept = ".json,application/json";
    input.required = true;
  }
  modal("Compare two reports", "Match trials by model alias, case ID, and repetition.", (container) => {
    container.append(field("Baseline report", baselineFile), field("Candidate report", candidateFile));
  }, async () => {
    const [baseline, candidate] = await Promise.all([baselineFile, candidateFile]
      .map((input) => readReport(input.files[0], 32 * 1024 * 1024)));
    const diff = await api("/v1/reports/diff", "POST", { baseline, candidate });
    const target = $("report-diff");
    const title = `${diff.regressions} regression${diff.regressions === 1 ? "" : "s"}`;
    const box = panel("Report comparison", title, button("Close comparison", () => { target.hidden = true; }));
    const metadata = [`${baseline.benchmark.name} → ${candidate.benchmark.name}`];
    if (!diff.same_benchmark) metadata.push("Benchmark fingerprints differ.");
    if (diff.added_models.length) metadata.push(`Added models: ${diff.added_models.join(", ")}`);
    if (diff.removed_models.length) metadata.push(`Removed models: ${diff.removed_models.join(", ")}`);
    box.append(element("p", metadata.join(" · "), "report-case"));
    const modelNames = new Map([...baseline.models, ...candidate.models].map((model) => [model.id, modelLabel(model)]));
    for (const model of diff.models) {
      const group = element("section");
      group.append(element("h3", modelNames.get(model.model) || model.model, "report-case"));
      if (model.variant_changed) group.append(element("p", "Variant settings changed.", "report-case"));
      group.append(table(["Metric", "Baseline", "Candidate", "Delta"], Object.entries(model.metrics)
        .map(([metric, values]) => reportDiffMetric(metric, values))));
      if (model.trials.length) {
        const trialLabel = (trial) => trial ? `${trial.status} · ${percent(trial.score)}` : "—";
        group.append(table(["Case", "Trial", "Baseline", "Candidate", "Change"], model.trials.map((row) =>
          [row.case_id, row.repetition, trialLabel(row.before), trialLabel(row.after),
            row.regression ? element("span", "Regression", "badge fail") : "Changed"])));
      }
      box.append(group);
    }
    target.replaceChildren(box);
    target.hidden = false;
    target.scrollIntoView({ block: "nearest" });
  }, "Compare reports");
}

export async function runBenchmark(body) {
  if (active || !body) return;
  active = true;
  $("run").disabled = true;
  try {
    let status = await api("/v1/runs", "POST", body);
    jobId = status.id;
    displayedReport = undefined;
    $("report").replaceChildren();
    $("progress-panel").hidden = false;
    $("cancel").disabled = false;
    $("run-status").textContent = "Running benchmark";
    tab("results");
    while (true) {
      $("progress").max = status.total || 1;
      $("progress").value = status.completed;
      $("progress-label").textContent = `${status.completed} of ${status.total || "…"} trials processed`;
      const perModel = status.models || [];
      $("model-progress").replaceChildren(...(perModel.length ? [table(
        ["Model", "Trials", "Passed", "Failed", "Errors", "Review"],
        perModel.map((model) => [modelLabel(model), `${model.completed} / ${model.total}`, model.passed,
          model.failed, model.errors, model.pending_review]),
      )] : []));
      if (status.pairwise) {
        const pair = status.pairwise;
        $("model-progress").append(element("p", `A/B matches: ${pair.completed} / ${pair.total} · ${pair.error} errors`, "report-case"));
      }
      if (status.status === "failed") throw new Error(status.error);
      if (["completed", "cancelled"].includes(status.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 350));
      status = await api(`/v1/runs/${jobId}`);
    }
    renderReport(await api(`/v1/runs/${jobId}/report`));
    $("progress-panel").hidden = true;
    if (status.status === "cancelled") show("Run cancelled. Partial results are available.");
  } catch (error) {
    $("progress-panel").hidden = true;
    throw error;
  } finally {
    active = false;
    $("run").disabled = false;
  }
}

export function initializeResults() {
  $("compare-reports").onclick = compareReports;
  $("load-report").onclick = () => $("report-file").click();
  $("report-file").onchange = handle(async () => {
    const file = $("report-file").files[0];
    $("report-file").value = "";
    if (!file) return;
    if (active) throw new Error("Wait for the current run to finish before loading a report.");
    const report = await readReport(file);
    if (active) throw new Error("Wait for the current run to finish before loading a report.");
    const previousId = jobId;
    jobId = null;
    try {
      renderReport(report);
    } catch {
      jobId = previousId;
      throw new Error("The saved report contains invalid results.");
    }
    show("Saved report loaded.");
  });

  $("cancel").onclick = handle(async () => {
    await api(`/v1/runs/${jobId}`, "DELETE");
    $("cancel").disabled = true;
    $("run-status").textContent = "Cancelling benchmark";
  });

}
