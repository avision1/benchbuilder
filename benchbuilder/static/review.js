import { $, element, button, input, field, percent, rowKey, modelLabel } from "./ui.js";

export function manualGrades(grades) {
  return grades.flatMap((grade) => grade.method === "manual" ? [grade] : manualGrades(grade.rules || []));
}

export function pendingReviews(report) {
  return report.models.flatMap((model) => model.cases.flatMap((row) =>
    row.status === "review" ? manualGrades(row.grades).filter((grade) => grade.score == null)
      .map((grade) => ({ model, row, grade })) : []));
}

export function openReviewQueue({ getReport, saveRating, trialContents }) {
  const dialog = $("review-queue");
  const content = $("review-item");
  const blind = $("review-blind");
  const notes = new Map();
  const entryKey = ({ model, row, grade }) => JSON.stringify([model.id, rowKey(row), grade.review_key]);
  let order = [];
  let busy = false;
  function resetOrder() {
    order = pendingReviews(getReport()).map(entryKey);
    if (blind.checked) {
      for (let i = order.length - 1; i > 0; i -= 1) {
        const swap = Math.floor(Math.random() * (i + 1));
        [order[i], order[swap]] = [order[swap], order[i]];
      }
    }
    display();
  }
  function display() {
    dialog.classList.toggle("blind-review", blind.checked);
    const pending = getReport() ? pendingReviews(getReport()) : [];
    const byKey = new Map(pending.map((entry) => [entryKey(entry), entry]));
    order = order.filter((key) => byKey.has(key));
    const key = order[0];
    const entry = byKey.get(key);
    content.replaceChildren(element("p", `${pending.length} pending rating${pending.length === 1 ? "" : "s"}`));
    dialog.onkeydown = null;
    if (!entry) return;
    const { model, row, grade } = entry;
    const heading = `${row.case_id} · Trial ${row.repetition}${blind.checked ? "" : ` · ${modelLabel(model)}`}`;
    const responses = element("div", undefined, "report-case");
    trialContents({ ...row, grades: [] }, responses);
    const note = input(notes.get(key), (value) => notes.set(key, value), { rows: 2 });
    note.maxLength = 2000;
    const actions = element("div", undefined, "actions review-quick");
    const errorMessage = element("p", undefined, "review-error");
    errorMessage.setAttribute("role", "alert");
    errorMessage.hidden = true;
    const ratings = [["1", "Pass", 1], ["p", "Partial", 0.5], ["0", "Fail", 0]];
    async function gradeTrial(score) {
      if (busy) return;
      busy = true;
      actions.inert = true;
      errorMessage.hidden = true;
      try {
        if (await saveRating(model, row, grade, score, note.value)) {
          notes.delete(key);
          display();
          content.querySelector(".review-quick button")?.focus();
        }
      } catch (error) {
        errorMessage.textContent = error.message;
        errorMessage.hidden = false;
      } finally {
        busy = false;
        actions.inert = false;
      }
    }
    for (const [key, text, value] of ratings) actions.append(button(`${text} (${key})`, () => gradeTrial(value)));
    function skip() {
      if (busy) return;
      if (order.length === 1) dialog.close();
      else {
        order.push(order.shift());
        display();
        content.querySelector(".review-skip")?.focus();
      }
    }
    actions.append(button("Skip (S)", skip, "btn btn-small review-skip"));
    const custom = input("", () => {}, { type: "number" });
    custom.min = "0";
    custom.max = "1";
    custom.required = true;
    const customRow = element("form", undefined, "review-custom");
    const submit = element("button", "Save custom score", "btn btn-small");
    submit.type = "submit";
    customRow.append(field("Custom score", custom), submit);
    customRow.onsubmit = (event) => {
      event.preventDefault();
      gradeTrial(Number(custom.value));
    };
    content.append(element("h3", heading), element("p", grade.rubric),
      element("p", `Pass threshold: ${percent(grade.pass_threshold ?? 1)}`),
      responses, field("Queue review note", note), actions, customRow, errorMessage);
    dialog.onkeydown = (event) => {
      if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.target.matches("input, textarea, select")) return;
      if (event.key.toLowerCase() === "s") {
        event.preventDefault();
        skip();
        return;
      }
      const rating = ratings.find(([key]) => key === event.key.toLowerCase());
      if (rating) {
        event.preventDefault();
        gradeTrial(rating[2]);
      }
    };
  }
  blind.onchange = resetOrder;
  resetOrder();
  dialog.showModal();
}

export function openPairwiseReview({ getReport, saveDecision, trialContents }) {
  const dialog = $("pairwise-review");
  const content = $("pairwise-item");

  function display() {
    const report = getReport();
    const pending = report.pairwise.matches.filter((match) => match.status === "review");
    content.replaceChildren(element("p", `${pending.length} pending A/B decision${pending.length === 1 ? "" : "s"}`));
    const match = pending[0];
    if (!match) return;
    content.append(element("h3", `${match.case_id} · Trial ${match.repetition}`),
      element("p", report.pairwise.rubric, "pairwise-rubric"));
    const columns = element("div", undefined, "matrix-columns");
    for (const side of ["A", "B"]) {
      const column = element("section", undefined, "matrix-column");
      const model = report.models.find(({ id }) => id === match.sides[side]);
      const row = model?.cases.find((row) => row.case_id === match.case_id && row.repetition === match.repetition);
      column.append(element("h3", `Reply ${side}`));
      if (row?.transcript) trialContents({ ...row, grades: [] }, column);
      else column.append(element("p", "Transcript unavailable."));
      columns.append(column);
    }
    const note = input("", () => {}, { rows: 2 });
    note.maxLength = 2000;
    const actions = element("div", undefined, "actions review-quick");
    const error = element("p", undefined, "review-error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    for (const [winner, label] of [["A", "A wins"], ["B", "B wins"], ["tie", "Tie"]]) {
      actions.append(button(label, async () => {
        actions.inert = true;
        error.hidden = true;
        try {
          if (await saveDecision(match.id, winner, note.value)) {
            display();
            content.querySelector(".review-quick button")?.focus();
          }
        } catch (failure) {
          error.textContent = failure.message;
          error.hidden = false;
        } finally {
          actions.inert = false;
        }
      }));
    }
    content.append(columns, field("A/B review note", note), actions, error);
  }

  display();
  dialog.showModal();
}
