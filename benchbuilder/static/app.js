"use strict";

const $ = (id) => document.getElementById(id);
const types = {
  questions: ["≡", "Question list", "Independent prompts"],
  categorized: ["⊞", "Categorized", "Metrics for each category"],
  conversation: ["⇄", "Multi-round", "Evaluate context across turns"],
  task: ["✓", "Task completion", "Check deliverables and criteria"],
  mixed: ["◈", "Mixed suite", "Combine case types"],
};
const methods = [
  ["exact", "Exact answer"], ["choice", "Multiple choice"], ["contains", "Contains text"],
  ["excludes", "Excludes text"], ["numeric", "Numeric tolerance"], ["json", "JSON match"],
  ["judge", "Model judge"], ["manual", "Human review"], ["all", "Combined rules"],
];
const choiceLabels = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
let benchmark;
let models = [];
let auxiliary = {};
let formulas = [];
let jobId;
let active = false;
let noticeTimer;
let fieldCount = 0;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, onClick, className = "btn btn-small", label) {
  const node = element("button", text, className);
  node.type = "button";
  node.addEventListener("click", onClick);
  if (label) node.setAttribute("aria-label", label);
  return node;
}

function input(value, onInput, options = {}) {
  const field = element(options.rows ? "textarea" : "input");
  if (options.rows) field.rows = options.rows;
  else field.type = options.type || "text";
  if (options.type === "number") field.step = "any";
  if (options.placeholder) field.placeholder = options.placeholder;
  if (options.type === "password") field.autocomplete = "off";
  field.value = value ?? "";
  field.addEventListener("input", () => onInput(field.value));
  return field;
}

function select(options, value, onChange) {
  const node = element("select");
  options.forEach(([key, label]) => {
    const option = element("option", label);
    option.value = key;
    node.append(option);
  });
  node.value = value;
  node.addEventListener("change", () => onChange(node.value));
  return node;
}

function field(label, control, className) {
  const node = element("label", undefined, className);
  const caption = element("span", label);
  caption.id = `field-label-${++fieldCount}`;
  control.setAttribute("aria-labelledby", caption.id);
  node.append(caption, control);
  return node;
}

function show(message, error = false) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message;
  $("notice").className = error ? "error" : "";
  $("notice").hidden = false;
  noticeTimer = setTimeout(() => { $("notice").hidden = true; }, error ? 10000 : 4500);
}

async function api(path, method = "GET", body) {
  const args = { method };
  if (body !== undefined) {
    args.headers = { "Content-Type": "application/json" };
    args.body = JSON.stringify(body);
  }
  const response = await fetch(path, args);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function handle(work) {
  return async (...args) => {
    try { await work(...args); } catch (error) { show(error.message, true); }
  };
}

function tab(name) {
  ["builder", "results"].forEach((key) => {
    $(key).hidden = key !== name;
    $(`${key}-tab`).classList.toggle("nav-active", key === name);
    if (key === name) $(`${key}-tab`).setAttribute("aria-current", "page");
    else $(`${key}-tab`).removeAttribute("aria-current");
  });
}

function load(definition) {
  benchmark = definition;
  formulas = Object.entries(benchmark.scores || {});
  $("name").value = benchmark.name;
  $("description").value = benchmark.description || "";
  $("system").value = benchmark.system_prompt || "";
  render();
}

function definition() {
  const data = structuredClone(benchmark);
  data.name = $("name").value.trim();
  for (const [key, id] of [["description", "description"], ["system_prompt", "system"]]) {
    if ($(id).value.trim()) data[key] = $(id).value;
    else delete data[key];
  }
  const keys = formulas.map(([name]) => name.trim());
  if (new Set(keys).size !== keys.length) throw new Error("Score formula names must be unique");
  if (formulas.length) data.scores = Object.fromEntries(formulas.map(([name, formula]) => [name.trim(), formula]));
  else delete data.scores;
  return data;
}

function modal(title, help, renderFields, save) {
  $("editor-title").textContent = title;
  $("editor-help").textContent = help;
  $("editor-error").hidden = true;
  $("editor-fields").replaceChildren();
  renderFields($("editor-fields"));
  $("editor-form").onsubmit = async (event) => {
    event.preventDefault();
    $("editor-error").hidden = true;
    $("editor-save").disabled = true;
    try {
      await save();
      $("editor").close();
    } catch (error) {
      $("editor-error").textContent = error.message;
      $("editor-error").hidden = false;
    } finally {
      $("editor-save").disabled = false;
    }
  };
  $("editor").showModal();
}

function jsonEditor(title, help, value, save) {
  let source = JSON.stringify(value, null, 2);
  modal(title, help, (container) => {
    const editor = input(source, (text) => { source = text; }, { rows: 17 });
    editor.className = "mono";
    container.append(field("JSON", editor));
  }, () => save(JSON.parse(source)));
}

function defaultRule(method) {
  if (method === "numeric") return { method, expected: 0, tolerance: 0 };
  if (method === "json") return { method, expected: {} };
  if (method === "judge" || method === "manual") return { method, rubric: "" };
  if (method === "all") return { method, rules: [{ method: "exact", expected: "" }] };
  return { method, expected: "" };
}

function jsonControl(label, value, update, rows = 4) {
  let source = JSON.stringify(value, null, 2);
  const node = field(label, input(source, (value) => { source = value; }, { rows }));
  update.push(() => JSON.parse(source));
  return node;
}

function appendRuleFields(section, owner, choices, readers) {
  const rule = owner.evaluate;
  const method = rule.method;
  if (method === "choice") {
    const options = Object.keys(choices || {}).sort().map((label) => [label, label]);
    section.append(field("Correct choice", select([["", "Choose a label"], ...options],
      options.some(([label]) => label === rule.expected) ? rule.expected : "",
      (label) => { rule.expected = label; })));
  } else if (["exact", "contains", "excludes"].includes(method) && typeof rule.expected === "string") {
    section.append(field("Expected answer", input(rule.expected, (value) => { rule.expected = value; })));
  } else if (method === "numeric") {
    section.append(field("Expected number", input(rule.expected, (value) => {
      rule.expected = value === "" ? null : Number(value);
    }, { type: "number" })));
    section.append(field("Absolute tolerance", input(rule.tolerance ?? 0, (value) => {
      if (value === "") delete rule.tolerance;
      else rule.tolerance = Number(value);
    }, { type: "number" })));
  } else if (["judge", "manual"].includes(method)) {
    section.append(field("Rubric", input(rule.rubric, (value) => { rule.rubric = value; }, { rows: 2 })));
    if (method === "judge") section.append(field("Pass threshold (0–1)", input(rule.threshold ?? 0.5, (value) => {
      if (value === "") delete rule.threshold;
      else rule.threshold = Number(value);
    }, { type: "number" })));
  } else {
    const source = [];
    section.append(jsonControl("Evaluation rule (JSON)", rule, source));
    readers.push(() => {
      const value = source[0]();
      if (!value || !methods.some(([method]) => method === value.method)) {
        throw new Error("Evaluation rule JSON needs a supported method");
      }
      owner.evaluate = value;
    });
  }
}

function caseEditor(index) {
  const existing = benchmark.cases[index];
  const kind = benchmark.type === "categorized" || benchmark.type === "mixed" ? "questions" : benchmark.type;
  let nextId = benchmark.cases.length + 1;
  while (benchmark.cases.some((item) => item.id === `case-${nextId}`)) nextId += 1;
  const draft = existing ? structuredClone(existing) : {
    id: `case-${nextId}`, category: benchmark.type === "categorized" ? "plain" : "",
    ...(benchmark.type === "mixed" ? { kind } : {}),
    turns: [kind === "task" ? { prompt: "" } : { prompt: "", evaluate: defaultRule("exact") }],
  };
  if (!existing && kind === "conversation") draft.turns.push({ prompt: "" });
  const ruleReaders = [];
  const container = $("editor-fields");

  function appendChoices(section, turn) {
    const choices = turn.choices;
    if (!choices) {
      section.append(button("+ Add choices", () => mutate(() => { turn.choices = { A: "", B: "" }; }), "text-button"));
      return;
    }
    const group = element("div", undefined, "choice-editor");
    const labels = Object.keys(choices).sort();
    group.append(element("h3", "Answer choices"));
    for (const label of labels) {
      const row = element("div", undefined, "choice-row");
      row.append(field(`Choice ${label}`, input(choices[label], (value) => { choices[label] = value; }, { rows: 2 })));
      if (labels.length > 2) {
        row.append(button("×", () => mutate(() => { delete choices[label]; }), "icon-btn", `Remove choice ${label}`));
      }
      group.append(row);
    }
    const actions = element("div", undefined, "actions");
    const next = Array.from(choiceLabels).find((label) => !(label in choices));
    if (next) actions.append(button("+ Add option", () => mutate(() => { choices[next] = ""; })));
    if (turn.evaluate?.method !== "choice") {
      actions.append(button("Remove choices", () => mutate(() => { delete turn.choices; }), "text-button"));
    }
    group.append(actions);
    section.append(group);
  }

  function appendCheckpoints() {
    const group = element("div", undefined, "checkpoint-editor");
    const header = element("div", undefined, "case-turn-head");
    header.append(element("h3", "Task checkpoints"));
    const checks = draft.checks || [];
    if (checks.length < 30) header.append(button("+ Add checkpoint", () => mutate(() => {
      draft.checks = [...checks, { name: "", target: "final", evaluate: defaultRule("contains") }];
    })));
    group.append(header);
    checks.forEach((check, index) => {
      const section = element("div", undefined, "case-turn");
      const row = element("div", undefined, "case-turn-head");
      row.append(element("h3", `Checkpoint ${index + 1}`),
        button("Remove", () => mutate(() => { checks.splice(index, 1); }), "text-button", `Remove checkpoint ${index + 1}`));
      const targetChoices = check.target === "final" ? draft.turns.at(-1).choices : undefined;
      const offeredMethods = methods.filter(([method]) => method !== "choice" || targetChoices || check.evaluate.method === "choice");
      section.append(
        row,
        field("Checkpoint name", input(check.name, (value) => { check.name = value; })),
        field("Check against", select([["final", "Final reply"], ["transcript", "All assistant replies"]],
          check.target, (value) => mutate(() => { check.target = value; }))),
        field("Evaluation method", select(offeredMethods, check.evaluate.method,
          (value) => mutate(() => { check.evaluate = defaultRule(value); }))),
      );
      appendRuleFields(section, check, targetChoices, ruleReaders);
      group.append(section);
    });
    container.append(group);
  }

  function draw() {
    container.replaceChildren();
    ruleReaders.length = 0;
    const activeKind = draft.kind || kind;
    if (benchmark.type === "mixed") {
      container.append(field("Case type", select(
        [["questions", "Question"], ["conversation", "Conversation"], ["task", "Task"]],
        activeKind, (value) => mutate(() => {
          draft.kind = value;
          if (value === "conversation" && draft.turns.length === 1) draft.turns.push({ prompt: "" });
          const first = draft.turns[0];
          if (value === "task" && !existing && first.evaluate?.method === "exact" && first.evaluate.expected === "") {
            delete first.evaluate;
          }
        }),
      )));
    }
    container.append(
      field("Case ID", input(draft.id, (value) => { draft.id = value; })),
      field("Category", input(draft.category, (value) => { draft.category = value; }, { placeholder: "uncategorized" })),
      field("Weight", input(draft.weight ?? 1, (value) => { draft.weight = Number(value); }, { type: "number" })),
      field("Case system prompt", input(draft.system_prompt, (value) => { draft.system_prompt = value; }, { rows: 2, placeholder: "Inherit the benchmark system prompt" })),
    );
    draft.turns.forEach((turn, position) => {
      const section = element("div", undefined, "case-turn");
      const row = element("div", undefined, "case-turn-head");
      row.append(element("h3", `Turn ${position + 1}`));
      if (position > 0) row.append(button("Remove turn", () => mutate(() => draft.turns.splice(position, 1)), "text-button"));
      section.append(row);
      const generated = "follow_up" in turn;
      if (position > 0) {
        section.append(field("Prompt source", select(
          [["prompt", "Preset prompt"], ["follow_up", "Generated follow-up"]],
          generated ? "follow_up" : "prompt", (value) => mutate(() => {
            delete turn.prompt;
            delete turn.follow_up;
            turn[value] = "";
          }),
        )));
      }
      const promptKey = generated ? "follow_up" : "prompt";
      section.append(field(generated ? "Follow-up objective" : "Prompt", input(turn[promptKey], (value) => { turn[promptKey] = value; }, { rows: 3 })));
      const method = turn.evaluate?.method || "";
      section.append(field("Evaluation method", select([["", "No grade"], ...methods],
        method, (value) => mutate(() => {
          if (value) turn.evaluate = defaultRule(value);
          else delete turn.evaluate;
          if (value === "choice" && !turn.choices) turn.choices = { A: "", B: "" };
        }))));
      appendChoices(section, turn);
      if (method) appendRuleFields(section, turn, turn.choices, ruleReaders);
      container.append(section);
    });
    if (activeKind !== "questions" && draft.turns.length < 20) {
      container.append(button("+ Add turn", () => mutate(() => draft.turns.push({ prompt: "" }))));
    }
    if (activeKind === "task") appendCheckpoints();
  }

  function sync() {
    ruleReaders.forEach((read) => read());
  }

  function mutate(change) {
    try {
      sync();
      change();
      $("editor-error").hidden = true;
      draw();
    } catch (error) {
      $("editor-error").textContent = error.message;
      $("editor-error").hidden = false;
    }
  }

  modal(existing ? "Edit case" : "Add case", "Define the prompts and how this case is evaluated.", draw, async () => {
    sync();
    const candidate = structuredClone(draft);
    if ((candidate.kind || kind) !== "task" || !candidate.checks?.length) delete candidate.checks;
    for (const key of ["category", "system_prompt"]) if (!candidate[key]?.trim()) delete candidate[key];
    await api("/v1/benchmarks/validate", "POST", { version: 1, type: benchmark.type, name: "Case check", cases: [candidate] });
    if (benchmark.cases.some((item, i) => i !== index && item.id === candidate.id)) throw new Error("Case ID already exists");
    if (existing) benchmark.cases[index] = candidate;
    else benchmark.cases.push(candidate);
    renderCases();
    renderModels();
  });
}

function renderCases() {
  $("case-count").textContent = benchmark.cases.length;
  $("cases").replaceChildren();
  benchmark.cases.forEach((item, index) => {
    const row = element("div", undefined, "case-row");
    const body = element("div", undefined, "case-text");
    body.append(element("strong", item.turns[0].prompt), element("small", `${item.id} · ${item.category || "uncategorized"} · ${item.turns.length} turn${item.turns.length === 1 ? "" : "s"}`));
    const method = item.checks ? "checkpoints" : item.turns[0].evaluate?.method || "conversation";
    row.append(element("span", "▤", "case-code"), body, element("span", method, "badge"),
      button("Edit", () => caseEditor(index), "btn btn-small", `Edit ${item.id}`),
      button("×", () => {
        if (confirm(`Remove case ${item.id}?`)) { benchmark.cases.splice(index, 1); renderCases(); renderModels(); }
      }, "icon-btn", `Remove ${item.id}`));
    $("cases").append(row);
  });
  if (!benchmark.cases.length) $("cases").append(element("p", "Add a case to start your benchmark.", "empty"));
}

function renderFormulas() {
  $("formulas").replaceChildren();
  formulas.forEach(([name, expression], index) => {
    const row = element("div", undefined, "formula");
    row.append(
      field("Name", input(name, (value) => { formulas[index][0] = value; }, { placeholder: "readiness" })),
      field("Expression", input(expression, (value) => { formulas[index][1] = value; }, { placeholder: "100 * weighted_score" })),
      button("×", () => { formulas.splice(index, 1); renderFormulas(); }, "icon-btn", "Remove formula"),
    );
    $("formulas").append(row);
  });
}

function modelEditor(existing, commit, title = "Configure model") {
  const draft = structuredClone(existing || { id: `model-${models.length + 1}`, provider: "openai" });
  let readResponses;
  let advanced = false;
  const container = $("editor-fields");
  function draw() {
    container.replaceChildren();
    readResponses = undefined;
    container.append(
      field("Model alias", input(draft.id, (value) => { draft.id = value; })),
      field("Provider", select(
        [["openai", "OpenAI"], ["openai-compatible", "OpenAI-compatible"], ["anthropic", "Anthropic"], ["replay", "Replay fixture"]],
        draft.provider, (value) => {
          draft.provider = value;
          delete draft.api_key;
          delete draft.api_key_env;
          draw();
        },
      )),
    );
    if (draft.provider === "replay") {
      const entries = [];
      container.append(jsonControl("Exact prompt → response map", draft.responses || {}, entries, 9));
      readResponses = entries[0];
      return;
    }
    container.append(field("Provider model name", input(draft.model, (value) => { draft.model = value; }, { placeholder: "Model ID from your provider" })));
    if (draft.provider === "openai-compatible") {
      container.append(field("API base URL", input(draft.base_url, (value) => { draft.base_url = value; }, { placeholder: "http://localhost:11434/v1" })));
    }
    container.append(
      field("API key", input(draft.api_key, (value) => { draft.api_key = value; }, { type: "password", placeholder: "Use server environment when left blank" })),
      field("API key environment variable", input(draft.api_key_env, (value) => { draft.api_key_env = value; }, { placeholder: "Optional provider credential variable" })),
      button(advanced ? "Hide settings" : "Advanced settings", () => { advanced = !advanced; draw(); }, "text-button"),
    );
    if (advanced) {
      for (const [key, label] of [["temperature", "Temperature"], ["max_tokens", "Max output tokens"], ["timeout_seconds", "Timeout seconds"], ["retries", "Retries"]]) {
        container.append(field(label, input(draft[key], (value) => {
          if (value === "") delete draft[key];
          else draft[key] = Number(value);
        }, { type: "number" })));
      }
    }
  }
  modal(title, "Use the model ID and credentials from your provider.", draw, () => {
    const model = { id: draft.id.trim(), provider: draft.provider };
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(model.id)) throw new Error("Use an alias made of letters, digits, dots, underscores or hyphens");
    if (draft.provider === "replay") {
      model.responses = readResponses();
      if (!model.responses || Array.isArray(model.responses) || typeof model.responses !== "object" || !Object.keys(model.responses).length) {
        throw new Error("Provide at least one replay response in a prompt-to-answer JSON object");
      }
    } else {
      for (const key of ["model", "api_key", "api_key_env", "temperature", "max_tokens", "timeout_seconds", "retries"]) {
        if (typeof draft[key] === "number" || draft[key]?.trim()) model[key] = typeof draft[key] === "string" ? draft[key].trim() : draft[key];
      }
      if (!model.model) throw new Error("Enter the provider model name");
      if (model.api_key && model.api_key_env) throw new Error("Choose one credential source");
      if (draft.provider === "openai-compatible") {
        if (!draft.base_url?.trim()) throw new Error("Enter the API base URL");
        model.base_url = draft.base_url.trim();
      }
    }
    commit(model);
    renderModels();
  });
}

function renderModels() {
  const list = $("models");
  list.replaceChildren();
  models.forEach((model, index) => {
    const card = element("div", undefined, "model-card");
    const row = element("div", undefined, "model-top");
    const actions = element("div");
    actions.append(
      button("Edit", () => modelEditor(model, (value) => {
        if (models.some((entry, i) => i !== index && entry.id === value.id)) throw new Error("Model alias already exists");
        models[index] = value;
      }), "btn btn-small", `Edit model ${model.id}`),
      button("×", () => { models.splice(index, 1); renderModels(); }, "icon-btn", `Remove model ${model.id}`),
    );
    row.append(element("strong", model.id), actions);
    card.append(row, element("small", model.model ? `${model.provider} · ${model.model}` : "Replay fixture"));
    list.append(card);
  });
  if (!models.length) list.append(element("p", "Add a model to run this benchmark."));
  const needJudge = (rule) => !!rule && (rule.method === "judge" || rule.rules?.some(needJudge));
  const hasJudge = benchmark.cases.some((item) => item.turns.some((turn) => needJudge(turn.evaluate)) || item.checks?.some((check) => needJudge(check.evaluate)));
  const hasFollowUp = benchmark.cases.some((item) => item.turns.some((turn) => "follow_up" in turn));
  $("auxiliary").replaceChildren();
  for (const [key, label, required] of [["judge", "Judge model", hasJudge], ["follow_up_model", "Follow-up model", hasFollowUp]]) {
    if (!required && !auxiliary[key]) continue;
    const row = element("div", undefined, "model-card");
    row.append(element("strong", label), element("small", auxiliary[key]?.id || "Required by this benchmark"),
      button(auxiliary[key] ? "Edit model" : "Configure model", () => modelEditor(auxiliary[key], (model) => { auxiliary[key] = model; }, label)));
    if (!required) row.append(button("Remove model", () => { delete auxiliary[key]; renderModels(); }, "text-button"));
    $("auxiliary").append(row);
  }
}

function render() {
  const list = $("types");
  list.replaceChildren();
  for (const [key, [icon, title, subtitle]] of Object.entries(types)) {
    const tile = button("", handle(async () => {
      if (key === benchmark.type) return;
      if (benchmark.cases.length && !confirm("Replace the current definition with this template?")) return;
      load(await api(`/v1/templates/${key}`));
    }), "type-tile");
    tile.setAttribute("aria-pressed", String(benchmark.type === key));
    const glyph = element("span", icon, "type-icon");
    glyph.setAttribute("aria-hidden", "true");
    tile.append(glyph, element("strong", title), element("small", subtitle));
    list.append(tile);
  }
  renderCases();
  renderFormulas();
  renderModels();
}

function percent(value) {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function decimal(value, places = 2) {
  return value == null ? "—" : value.toFixed(places);
}

function table(labels, entries) {
  const wrap = element("div", undefined, "table-wrap");
  const node = element("table");
  const head = element("thead");
  const header = element("tr");
  labels.forEach((label) => {
    const th = element("th", label);
    th.scope = "col";
    header.append(th);
  });
  head.append(header);
  const body = element("tbody");
  entries.forEach((entry) => {
    const row = element("tr");
    entry.forEach((value) => row.append(element("td", String(value))));
    body.append(row);
  });
  node.append(head, body);
  wrap.append(node);
  return wrap;
}

function panel(title, subtitle, actions) {
  const box = element("section", undefined, "panel report-panel");
  const header = element("div", undefined, "panel-head");
  const label = element("div");
  label.append(element("h2", title));
  if (subtitle) label.append(element("p", subtitle));
  header.append(label);
  if (actions) header.append(actions);
  box.append(header);
  return box;
}

function manualGrades(grades) {
  return grades.flatMap((grade) => grade.method === "manual" ? [grade] : manualGrades(grade.rules || []));
}

function caseResult(model, row) {
  const details = element("details", undefined, "report-case");
  const summary = element("summary");
  summary.append(document.createTextNode(`${row.case_id} · ${row.category} · Trial ${row.repetition} · `),
    element("span", row.status, row.status === "error" ? "error-status" : row.status));
  details.append(summary);
  if (row.error) details.append(element("p", row.error));
  if (row.transcript?.length) {
    const chat = row.transcript.map((turn) => `Prompt (${turn.source})\n${turn.prompt}\n\nReply\n${turn.answer ?? "—"}`).join("\n\n");
    details.append(element("pre", chat));
  }
  if (row.grades.length) details.append(element("pre", JSON.stringify(row.grades, null, 2)));
  if (["error", "cancelled"].includes(row.status)) return details;
  for (const grade of manualGrades(row.grades)) {
    const line = element("div", undefined, "review-line");
    line.append(element("p", grade.rubric));
    const score = input(grade.score, () => {}, { type: "number" });
    score.min = "0";
    score.max = "1";
    score.step = "any";
    score.required = true;
    line.append(field("Manual score", score), button("Save rating", handle(async () => {
      if (!score.reportValidity()) return;
      const report = await api(`/v1/runs/${jobId}/reviews`, "POST", {
        ratings: [{ model: model.id, case_id: row.case_id, repetition: row.repetition,
          review_key: grade.review_key, score: Number(score.value) }],
      });
      renderReport(report);
      show("Rating saved and scores recalculated.");
    })));
    details.append(line);
  }
  return details;
}

function renderReport(report) {
  const output = $("report");
  const actions = element("div", undefined, "actions");
  for (const [suffix, label] of [["", "Download JSON"], [".csv", "Download CSV"]]) {
    const link = element("a", label, "btn btn-small");
    link.href = `/v1/runs/${jobId}/report${suffix}`;
    link.download = "";
    actions.append(link);
  }
  output.replaceChildren(panel(report.benchmark.name, `${report.models.length} model(s) · ${decimal(report.wall_seconds)} seconds`, actions));
  const summary = element("div", undefined, "report-grid");
  for (const model of report.models) {
    const metric = model.metrics;
    const card = panel(model.id, model.model || model.provider);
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
  if (report.comparisons.length) {
    const comparisons = panel("Model comparison", "Paired trials with scores from both models.");
    comparisons.append(table(["Baseline", "Model", "Pairs", "Mean delta", "Wins", "Ties", "Losses"], report.comparisons.map((row) =>
      [row.baseline, row.model, row.paired_trials, decimal(row.mean_score_delta, 3), row.wins, row.ties, row.losses])));
    output.append(comparisons);
  }
  const usage = panel("Model calls and token usage", "Token counts depend on what the provider reports.");
  usage.append(table(["Model", "Role", "Calls", "Retries", "Input tokens", "Output tokens"], report.models.flatMap((model) =>
    Object.entries(model.metrics.usage).filter(([, values]) => values.calls).map(([role, values]) =>
      [model.id, role, values.calls, values.retries, values.input_tokens ?? "—", values.output_tokens ?? "—"]))));
  output.append(usage);
  for (const model of report.models) {
    const cases = panel(`${model.id} case results`, `${model.metrics.review_pending} pending manual review · ${model.metrics.cancelled} cancelled`);
    const filter = select([["all", "All statuses"], ...["pass", "fail", "error", "review", "cancelled"].map((name) => [name, name])],
      "all", (value) => display(value));
    const list = element("div");
    function display(value) {
      list.replaceChildren();
      const rows = model.cases.filter((row) => value === "all" || row.status === value);
      for (const row of rows) list.append(caseResult(model, row));
      if (!rows.length) list.append(element("p", "No cases match this status.", "report-case"));
    }
    cases.firstChild.append(field("Status", filter));
    cases.append(list);
    display("all");
    output.append(cases);
  }
}

function download(name, data) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

async function importDefinition(data) {
  await api("/v1/benchmarks/validate", "POST", data);
  load(data);
}

async function runBenchmark() {
  if (active) return;
  if (!$("repeats").reportValidity() || !$("concurrency").reportValidity()) return;
  active = true;
  $("run").disabled = true;
  try {
    const body = {
      benchmark: definition(), models, ...auxiliary,
      options: {
        repetitions: Number($("repeats").value), concurrency: Number($("concurrency").value),
        include_transcripts: $("transcripts").checked,
      },
    };
    let status = await api("/v1/runs", "POST", body);
    jobId = status.id;
    $("report").replaceChildren();
    $("progress-panel").hidden = false;
    $("cancel").disabled = false;
    $("run-status").textContent = "Running benchmark";
    tab("results");
    while (true) {
      $("progress").max = status.total || 1;
      $("progress").value = status.completed;
      $("progress-label").textContent = `${status.completed} of ${status.total || "…"} trials processed`;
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

function initialize() {
  document.querySelectorAll("[data-close-editor]").forEach((control) => {
    control.onclick = () => $("editor").close();
  });
  $("builder-tab").onclick = () => tab("builder");
  $("results-tab").onclick = () => tab("results");
  $("import").onclick = () => $("upload").click();
  $("upload").onchange = handle(async () => {
    const file = $("upload").files[0];
    $("upload").value = "";
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) throw new Error("Benchmark files must be at most 8 MiB");
    const source = await file.text();
    if (file.name.toLowerCase().endsWith(".csv")) {
      const data = await api("/v1/benchmarks/import-csv", "POST", {
        csv: source, name: file.name.slice(0, -4), categorized: benchmark.type === "categorized",
      });
      load(data);
    } else {
      await importDefinition(JSON.parse(source));
    }
    tab("builder");
    show("Benchmark imported.");
  });
  $("export").onclick = handle(async () => {
    const data = definition();
    await api("/v1/benchmarks/validate", "POST", data);
    download("benchmark.json", data);
  });
  $("edit-json").onclick = handle(() => jsonEditor("Benchmark JSON", "Edit the version 1 benchmark definition.", definition(), importDefinition));
  $("add-case").onclick = () => caseEditor(benchmark.cases.length);
  $("add-score").onclick = () => { formulas.push(["", ""]); renderFormulas(); };
  $("add-model").onclick = () => modelEditor(null, (model) => {
    if (models.some((entry) => entry.id === model.id)) throw new Error("Model alias already exists");
    models.push(model);
  }, "Add target model");
  $("validate").onclick = handle(async () => {
    const result = await api("/v1/benchmarks/validate", "POST", definition());
    show(`Valid benchmark with ${result.cases} case(s).`);
  });
  $("run").onclick = handle(runBenchmark);
  $("cancel").onclick = handle(async () => {
    await api(`/v1/runs/${jobId}`, "DELETE");
    $("cancel").disabled = true;
    $("run-status").textContent = "Cancelling benchmark";
  });
  $("demo").onclick = handle(async () => {
    if (!confirm("Replace the current definition and model settings with the offline demo?")) return;
    const sample = await api("/v1/templates/demo");
    models = sample.models;
    auxiliary = {};
    $("repeats").value = 1;
    $("concurrency").value = 4;
    $("transcripts").checked = true;
    load(sample.benchmark);
    show("Offline demo loaded. Run it to compare two replay models.");
  });
}

handle(async () => {
  const [schema, sample] = await Promise.all([api("/v1"), api("/v1/templates/mixed")]);
  $("metric-list").textContent = schema.score_metrics.join(" · ");
  load(sample);
  initialize();
  tab("builder");
})();
