"use strict";

const $ = (id) => document.getElementById(id);
const types = {
  questions: ["≡", "Question list", "Independent prompts"],
  categorized: ["⊞", "Safety boundaries", "Grouped instruction and format checks"],
  conversation: ["⇄", "Multi-round", "Evaluate context across turns"],
  task: ["✓", "Task completion", "Check deliverables and criteria"],
  mixed: ["◈", "Mixed suite", "Combine case types"],
};
const methods = [
  ["exact", "Exact answer"], ["choice", "Multiple choice"], ["contains", "Contains text"],
  ["excludes", "Excludes text"], ["numeric", "Numeric tolerance"], ["json", "JSON match"],
  ["json_subset", "JSON subset"], ["judge", "Model judge"], ["manual", "Human review"],
  ["all", "Combined rules (average)"], ["any", "Alternative rules (best score)"],
];
const choiceLabels = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
let benchmark;
let models = [];
let auxiliary = {};
let formulas = [];
let jobId;
let displayedReport;
let savingReview = false;
let active = false;
let noticeTimer;
let fieldCount = 0;
let draftTimer;
const draftKey = "benchbuilder.draft.v1";
const profilesKey = "benchbuilder.profiles.v1";
const emptySuite = { version: 1, type: "suite", name: "Untitled benchmark", cases: [] };
const providerPresets = [
  ["http://localhost:11434/v1", "Ollama"],
  ["http://localhost:1234/v1", "LM Studio"],
  ["https://openrouter.ai/api/v1", "OpenRouter", "OPENROUTER_API_KEY"],
  ["https://generativelanguage.googleapis.com/v1beta/openai", "Gemini", "GEMINI_API_KEY"],
];
const defaultKeyEnv = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" };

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

async function api(path, method = "GET", body, format = "json") {
  const args = { method };
  if (body !== undefined) {
    args.headers = { "Content-Type": "application/json" };
    args.body = JSON.stringify(body);
  }
  const response = await fetch(path, args);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return format === "blob" ? response.blob() : response.json();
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

function asSuite(data) {
  const originalType = data.type;
  return {
    ...data, type: "suite",
    ...(originalType === "categorized" ? { require_categories: true } : {}),
    cases: data.cases.map((item) => ({
      kind: ["conversation", "task"].includes(originalType) ? originalType : "questions", ...item,
    })),
  };
}

function load(source, savedFormulas) {
  benchmark = asSuite(source);
  formulas = savedFormulas ?? Object.entries(benchmark.scores || {});
  $("name").value = benchmark.name;
  $("description").value = benchmark.description || "";
  $("system").value = benchmark.system_prompt || "";
  $("require-categories").checked = Boolean(benchmark.require_categories);
  $("case-search").value = "";
  $("case-category").replaceChildren();
  render();
}

function draftDefinition() {
  const data = structuredClone(benchmark);
  data.name = $("name").value;
  for (const [key, id] of [["description", "description"], ["system_prompt", "system"]]) {
    if ($(id).value.trim()) data[key] = $(id).value;
    else delete data[key];
  }
  if ($("require-categories").checked) data.require_categories = true;
  else delete data.require_categories;
  delete data.scores;
  return data;
}

function saveDraft() {
  try {
    localStorage.setItem(draftKey, JSON.stringify({ benchmark: draftDefinition(), formulas }));
  } catch {
    // A blocked or full storage area must leave authoring and export available.
  }
}

function scheduleDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 250);
}

function safeProfile(model) {
  if (!model || !["openai", "anthropic", "openai-compatible"].includes(model.provider)) return null;
  const keys = ["id", "provider", "model", "api_key_env", "temperature", "max_tokens", "timeout_seconds", "retries"];
  const profile = Object.fromEntries(keys.filter((key) => Object.hasOwn(model, key)).map((key) => [key, model[key]]));
  if (model.provider === "openai-compatible") {
    try {
      const url = new URL(model.base_url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
      profile.base_url = model.base_url;
    } catch {
      return null;
    }
  }
  return profile;
}

function saveProfiles() {
  try {
    localStorage.setItem(profilesKey, JSON.stringify({
      models: models.map(safeProfile).filter(Boolean),
      auxiliary: Object.fromEntries(Object.entries(auxiliary).flatMap(([role, model]) => {
        const profile = safeProfile(model);
        return profile ? [[role, profile]] : [];
      })),
    }));
  } catch {
    // Keep model controls usable if browser storage is unavailable.
  }
}

function restoreProfiles() {
  try {
    const saved = JSON.parse(localStorage.getItem(profilesKey));
    if (!Array.isArray(saved?.models)) return;
    models = saved.models.map(safeProfile).filter(Boolean);
    for (const role of ["judge", "follow_up_model"]) {
      const profile = safeProfile(saved.auxiliary?.[role]);
      if (profile) auxiliary[role] = profile;
    }
  } catch {
    // Recover with the default empty profile list.
  }
}

function definition() {
  const data = draftDefinition();
  data.name = data.name.trim();
  const keys = formulas.map(([name]) => name.trim());
  if (new Set(keys).size !== keys.length) throw new Error("Score formula names must be unique");
  if (formulas.length) data.scores = Object.fromEntries(formulas.map(([name, formula]) => [name.trim(), formula]));
  else delete data.scores;
  return data;
}

function modal(title, help, renderFields, save, submitLabel = "Save changes") {
  $("editor-title").textContent = title;
  $("editor-help").textContent = help;
  $("editor-error").hidden = true;
  $("editor-save").textContent = submitLabel;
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
  if (["json", "json_subset"].includes(method)) return { method, expected: {} };
  if (method === "judge" || method === "manual") return { method, rubric: "" };
  if (["all", "any"].includes(method)) return { method, rules: [{ method: "exact", expected: "" }] };
  return { method, expected: "" };
}

function jsonControl(label, value, update, rows = 4) {
  let source = JSON.stringify(value, null, 2);
  const node = field(label, input(source, (value) => { source = value; }, { rows }));
  update.push(() => JSON.parse(source));
  return node;
}

function appendRuleFields(section, rule, choices, readers, mutate, depth = 0) {
  const method = rule.method;
  if (["all", "any"].includes(method)) {
    appendThreshold(section, rule, 1);
    rule.rules.forEach((child, index) => {
      const group = element("div", undefined, "rule-group");
      const header = element("div", undefined, "case-turn-head");
      header.append(element("h3", `Rule ${index + 1}`));
      if (rule.rules.length > 1) header.append(button("Remove rule", () => mutate(() => { rule.rules.splice(index, 1); }), "text-button"));
      group.append(header, field("Sub-rule method", select(ruleMethods(choices, depth + 1), child.method,
        (value) => mutate(() => { rule.rules[index] = defaultRule(value); }))));
      appendRuleFields(group, child, choices, readers, mutate, depth + 1);
      section.append(group);
    });
    if (rule.rules.length < 20) section.append(button("+ Add sub-rule", () => mutate(() => {
      rule.rules.push(defaultRule("exact"));
    })));
  } else if (method === "choice") {
    const options = Object.keys(choices || {}).sort().map((label) => [label, label]);
    section.append(field("Correct choice", select([["", "Choose a label"], ...options],
      options.some(([label]) => label === rule.expected) ? rule.expected : "",
      (label) => { rule.expected = label; })));
    appendExtraction(section, rule, "prefix", "Choice label at start of reply");
  } else if (["exact", "contains", "excludes"].includes(method)) {
    const values = Array.isArray(rule.expected) ? rule.expected : [rule.expected];
    values.forEach((value, index) => {
      const row = element("div", undefined, "choice-row");
      row.append(field(values.length === 1 ? "Expected answer" : `Expected text ${index + 1}`,
        input(value, (text) => {
          values[index] = text;
          rule.expected = values.length === 1 ? text : values;
        }, { rows: 2 })));
      if (values.length > 1) row.append(button("×", () => mutate(() => {
        values.splice(index, 1);
        rule.expected = values;
      }), "icon-btn", `Remove expected text ${index + 1}`));
      section.append(row);
    });
    if (values.length < 50) section.append(button("+ Add expected text", () => mutate(() => {
      rule.expected = [...values, ""];
    }), "text-button"));
  } else if (method === "numeric") {
    section.append(field("Expected number", input(rule.expected, (value) => {
      rule.expected = value === "" ? null : Number(value);
    }, { type: "number" })));
    section.append(field("Absolute tolerance", input(rule.tolerance ?? 0, (value) => {
      if (value === "") delete rule.tolerance;
      else rule.tolerance = Number(value);
    }, { type: "number" })));
    appendExtraction(section, rule, "last_number", "Last number in reply");
  } else if (["judge", "manual"].includes(method)) {
    section.append(field("Rubric", input(rule.rubric, (value) => { rule.rubric = value; }, { rows: 2 })));
    appendThreshold(section, rule, method === "judge" ? 0.5 : 1);
    if (method === "judge") section.append(field("Reference answer (optional)", input(rule.expected, (value) => {
      if (value.trim()) rule.expected = value;
      else delete rule.expected;
    }, { rows: 2 })));
  } else {
    const source = [];
    section.append(jsonControl("Expected JSON", rule.expected, source));
    readers.push(() => { rule.expected = source[0](); });
  }
}

function ruleMethods(choices, depth) {
  return methods.filter(([method]) => (method !== "choice" || choices) &&
    (depth < 3 || !["all", "any"].includes(method)));
}

function appendThreshold(section, rule, fallback) {
  section.append(field("Pass threshold (0–1)", input(rule.threshold ?? fallback, (value) => {
    if (value === "") delete rule.threshold;
    else rule.threshold = Number(value);
  }, { type: "number" })));
}

function appendExtraction(section, rule, mode, label) {
  section.append(field("Answer extraction", select([["", "Match the whole answer"], [mode, label]], rule.extract || "",
    (value) => {
      if (value) rule.extract = value;
      else delete rule.extract;
    })));
}

function caseEditor(index) {
  const existing = benchmark.cases[index];
  const kind = "questions";
  let nextId = benchmark.cases.length + 1;
  while (benchmark.cases.some((item) => item.id === `case-${nextId}`)) nextId += 1;
  const draft = existing ? structuredClone(existing) : {
    id: `case-${nextId}`, kind,
    turns: [{ prompt: "", evaluate: defaultRule("exact") }],
  };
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
      const offeredMethods = ruleMethods(targetChoices || check.evaluate.method === "choice", 0);
      section.append(
        row,
        field("Checkpoint name", input(check.name, (value) => { check.name = value; })),
        field("Checkpoint weight", input(check.weight ?? 1, (value) => { check.weight = Number(value); }, { type: "number" })),
        field("Check against", select([["final", "Final reply"], ["transcript", "All assistant replies"]],
          check.target, (value) => mutate(() => { check.target = value; }))),
        field("Evaluation method", select(offeredMethods, check.evaluate.method,
          (value) => mutate(() => { check.evaluate = defaultRule(value); }))),
      );
      appendRuleFields(section, check.evaluate, targetChoices, ruleReaders, mutate);
      group.append(section);
    });
    container.append(group);
  }

  function draw() {
    container.replaceChildren();
    ruleReaders.length = 0;
    const activeKind = draft.kind || kind;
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
      if (method) appendRuleFields(section, turn.evaluate, turn.choices, ruleReaders, mutate);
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
    await api("/v1/benchmarks/validate", "POST", { version: 1, type: "suite", require_categories: $("require-categories").checked, name: "Case check", cases: [candidate] });
    if (benchmark.cases.some((item, i) => i !== index && item.id === candidate.id)) throw new Error("Case ID already exists");
    if (existing) benchmark.cases[index] = candidate;
    else benchmark.cases.push(candidate);
    refreshCases();
  });
}

function uniqueCaseId(seed) {
  const used = new Set(benchmark.cases.map(({ id }) => id));
  if (!used.has(seed)) return seed;
  for (let i = 2; ; i += 1) {
    const suffix = `-${i}`;
    const candidate = seed.slice(0, 80 - suffix.length) + suffix;
    if (!used.has(candidate)) return candidate;
  }
}

function refreshCases() {
  renderCases();
  renderModels();
  scheduleDraft();
}

function renderCases() {
  $("case-count").textContent = benchmark.cases.length;
  const list = $("cases");
  list.replaceChildren();
  const categories = $("case-category");
  const selected = categories.value;
  categories.replaceChildren(new Option("All categories", ""));
  const names = [...new Set(benchmark.cases.map((item) => item.category || "uncategorized"))].sort();
  for (const name of names) categories.append(new Option(name, name));
  categories.value = names.includes(selected) ? selected : "";
  const query = $("case-search").value.trim().toLowerCase();
  const isFiltered = Boolean(query || categories.value);
  $("reorder-hint").hidden = !isFiltered;
  benchmark.cases.forEach((item, index) => {
    const category = item.category || "uncategorized";
    if (categories.value && category !== categories.value) return;
    const searchText = [item.id, category, ...item.turns.map((turn) => turn.prompt ?? turn.follow_up)].join(" ");
    if (!searchText.toLowerCase().includes(query)) return;
    const row = element("div", undefined, "case-row");
    const body = element("div", undefined, "case-text");
    body.append(element("strong", item.turns[0].prompt), element("small", `${item.id} · ${category} · ${item.turns.length} turn${item.turns.length === 1 ? "" : "s"}`));
    const evaluations = [...item.turns, ...(item.checks || [])].map((part) => part.evaluate?.method).filter(Boolean);
    const badge = element("span", [...new Set(evaluations)].join(" · "), "badge case-method");
    badge.title = badge.textContent;
    const controls = element("div", undefined, "case-actions");
    controls.append(
      button("Edit", () => caseEditor(index), "btn btn-small", `Edit ${item.id}`),
      button("⧉", () => {
        if (benchmark.cases.length >= 500) return show("A suite supports up to 500 cases.", true);
        const duplicate = structuredClone(item);
        duplicate.id = uniqueCaseId(item.id);
        benchmark.cases.splice(index + 1, 0, duplicate);
        refreshCases();
      }, "icon-btn", `Duplicate ${item.id}`),
    );
    for (const [direction, step, symbol] of [["up", -1, "↑"], ["down", 1, "↓"]]) {
      const move = button(symbol, () => {
        const target = index + step;
        [benchmark.cases[index], benchmark.cases[target]] = [benchmark.cases[target], benchmark.cases[index]];
        refreshCases();
      }, "icon-btn", `Move ${item.id} ${direction}`);
      move.disabled = isFiltered || index + step < 0 || index + step >= benchmark.cases.length;
      controls.append(move);
    }
    controls.append(
      button("×", () => {
        if (confirm(`Remove case ${item.id}?`)) { benchmark.cases.splice(index, 1); refreshCases(); }
      }, "icon-btn", `Remove ${item.id}`));
    row.append(body, badge, controls);
    list.append(row);
  });
  if (!list.children.length) list.append(element("p",
    benchmark.cases.length ? "No cases match these filters." : "Add a case to start your benchmark.", "empty"));
}

function renderFormulas() {
  $("formulas").replaceChildren();
  formulas.forEach(([name, expression], index) => {
    const row = element("div", undefined, "formula");
    row.append(
      field("Name", input(name, (value) => { formulas[index][0] = value; scheduleDraft(); }, { placeholder: "readiness" })),
      field("Expression", input(expression, (value) => { formulas[index][1] = value; scheduleDraft(); }, { placeholder: "100 * weighted_score" })),
      button("×", () => { formulas.splice(index, 1); renderFormulas(); scheduleDraft(); }, "icon-btn", "Remove formula"),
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
      field("Provider preset", select([["", "Choose a preset"], ...providerPresets],
        draft.provider === "openai-compatible" && providerPresets.some(([url]) => url === draft.base_url) ? draft.base_url : "",
        (url) => {
          if (!url || (draft.provider === "openai-compatible" && draft.base_url === url)) return;
          draft.provider = "openai-compatible";
          draft.base_url = url;
          delete draft.api_key;
          delete draft.api_key_env;
          draw();
        })),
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
    const keyHint = defaultKeyEnv[draft.provider] || providerPresets.find(([url]) => url === draft.base_url)?.[2];
    container.append(
      field("API key", input(draft.api_key, (value) => { draft.api_key = value; }, { type: "password", placeholder: "Session key (optional)" })),
      field("API key environment variable", input(draft.api_key_env, (value) => { draft.api_key_env = value; }, { placeholder: keyHint || "Optional provider credential variable" })),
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
    const message = element("p");
    message.setAttribute("role", "status");
    const test = button("Test model", async () => {
      test.disabled = true;
      message.textContent = "Testing connection…";
      try {
        const result = await api("/v1/models/test", "POST", readModel());
        message.textContent = `Connection OK · ${decimal(result.latency_ms, 0)} ms`;
      } catch (error) {
        message.textContent = error.message;
      } finally {
        test.disabled = false;
      }
    });
    const actions = element("div", undefined, "model-test");
    actions.append(test, message);
    container.append(actions);
  }
  function readModel() {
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
    return model;
  }
  modal(title, "Use the model ID and credentials from your provider.", draw, () => {
    commit(readModel());
    saveProfiles();
    renderModels();
  });
}

function credentialBadge(model) {
  if (model.provider === "replay") return element("span", "Replay", "badge");
  const env = model.api_key_env || defaultKeyEnv[model.provider];
  const label = model.api_key ? "Session key" : env ? `Env: ${env}` : "No key";
  return element("span", label, "badge credential-badge");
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
      button("×", () => { models.splice(index, 1); saveProfiles(); renderModels(); }, "icon-btn", `Remove model ${model.id}`),
    );
    row.append(element("strong", model.id), actions);
    card.append(row, element("small", model.model ? `${model.provider} · ${model.model}` : "Replay fixture"), credentialBadge(model));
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
    if (auxiliary[key]) row.append(credentialBadge(auxiliary[key]));
    if (!required) row.append(button("Remove model", () => { delete auxiliary[key]; saveProfiles(); renderModels(); }, "text-button"));
    $("auxiliary").append(row);
  }
}

function render() {
  const list = $("types");
  list.replaceChildren();
  for (const [key, [icon, title, subtitle]] of Object.entries(types)) {
    const tile = button("", handle(async () => {
      const starter = asSuite(await api(`/v1/templates/${key}`));
      if (benchmark.cases.length + starter.cases.length > 500) throw new Error("A suite supports up to 500 cases.");
      const start = !benchmark.cases.length;
      for (const item of starter.cases) {
        item.id = uniqueCaseId(item.id);
        if ($("require-categories").checked && !item.category) item.category = "uncategorized";
        benchmark.cases.push(item);
      }
      if (start) {
        const draft = draftDefinition();
        if (!draft.name.trim() || draft.name === emptySuite.name) draft.name = starter.name;
        for (const key of ["description", "system_prompt"]) {
          if (!draft[key] && starter[key]) draft[key] = starter[key];
        }
        load(draft, formulas.length ? formulas : Object.entries(starter.scores || {}));
        scheduleDraft();
      } else {
        refreshCases();
      }
      show(`Added ${starter.cases.length} starter cases.`);
    }), "type-tile");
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
    entry.forEach((value) => {
      const cell = element("td");
      if (value instanceof Node) cell.append(value);
      else cell.textContent = String(value);
      row.append(cell);
    });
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

function rowKey(row) {
  return JSON.stringify([row.case_id, row.repetition]);
}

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

async function saveRating(model, row, grade, score, note) {
  if (savingReview) return false;
  const original = displayedReport;
  const runId = jobId;
  const ratings = [{ model: model.id, case_id: row.case_id, repetition: row.repetition,
    review_key: grade.review_key, score, ...(note.trim() ? { note } : {}) }];
  savingReview = true;
  try {
    const report = runId
      ? await api(`/v1/runs/${runId}/reviews`, "POST", { ratings })
      : await api("/v1/reports/reviews", "POST", { report: original, ratings });
    if (displayedReport !== original || jobId !== runId) return false;
    renderReport(report, true);
    show("Rating saved and scores recalculated.");
    return true;
  } finally {
    savingReview = false;
  }
}

function pendingReviews(report) {
  return report.models.flatMap((model) => model.cases.flatMap((row) =>
    row.status === "review" ? manualGrades(row.grades).filter((grade) => grade.score == null)
      .map((grade) => ({ model, row, grade })) : []));
}

function openReviewQueue() {
  const dialog = $("review-queue");
  const content = $("review-item");
  const blind = $("review-blind");
  const notes = new Map();
  const entryKey = ({ model, row, grade }) => JSON.stringify([model.id, rowKey(row), grade.review_key]);
  let order = [];
  function resetOrder() {
    order = pendingReviews(displayedReport).map(entryKey);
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
    const pending = displayedReport ? pendingReviews(displayedReport) : [];
    const byKey = new Map(pending.map((entry) => [entryKey(entry), entry]));
    order = order.filter((key) => byKey.has(key));
    const key = order[0];
    const entry = byKey.get(key);
    content.replaceChildren(element("p", `${pending.length} pending rating${pending.length === 1 ? "" : "s"}`));
    dialog.onkeydown = null;
    if (!entry) return;
    const { model, row, grade } = entry;
    const heading = `${row.case_id} · Trial ${row.repetition}${blind.checked ? "" : ` · ${model.id}`}`;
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
      if (savingReview) return;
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
        actions.inert = false;
      }
    }
    for (const [key, text, value] of ratings) actions.append(button(`${text} (${key})`, () => gradeTrial(value)));
    function skip() {
      if (savingReview) return;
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
    const customRow = element("div", undefined, "review-custom");
    customRow.append(field("Custom score", custom), button("Save custom score", () => {
      if (custom.reportValidity()) gradeTrial(Number(custom.value));
    }));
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
      column.append(element("h3", report.models[index].id));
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
    tableArea.replaceChildren(entries.length ? table(["Trial", ...report.models.map(({ id }) => id)], entries)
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
  if (pending) actions.append(button(`Review pending (${pending})`, openReviewQueue));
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
  const repeatRows = report.models.filter((model) => model.repeat_statistics).map(({ id, repeat_statistics: stats }) => [
    id, stats.k, `${stats.complete_cases} / ${stats.total_cases}`, decimal(stats.mean_score_stddev, 3),
    percent(stats.pass_at_k), percent(stats.pass_all_k),
    stats.pass_at_k_ci95?.map(percent).join(" – ") || "—",
  ]);
  if (repeatRows.length) {
    const reliability = panel("Repeat reliability", "Uses cases with a score on every repetition.");
    reliability.append(table(["Model", "Repeats", "Complete cases", "Mean score SD", "Pass@k", "Pass every repeat", "Pass@k 95% CI"], repeatRows));
    output.append(reliability);
  }
  if (report.comparisons.length) {
    const comparisons = panel("Model comparison", "Paired trials with scores from both models.");
    comparisons.append(table(["Baseline", "Model", "Pairs", "Mean delta", "Wins", "Ties", "Losses", "Sign test p"], report.comparisons.map((row) =>
      [row.baseline, row.model, row.paired_trials, decimal(row.mean_score_delta, 3), row.wins, row.ties, row.losses,
        row.significance?.p_value == null ? "—" : row.significance.p_value.toPrecision(3)])));
    output.append(comparisons);
  }
  const usage = panel("Model calls and token usage", "Token counts depend on what the provider reports.");
  usage.append(table(["Model", "Role", "Calls", "Retries", "Input tokens", "Output tokens"], report.models.flatMap((model) =>
    Object.entries(model.metrics.usage).filter(([, values]) => values.calls).map(([role, values]) =>
      [model.id, role, values.calls, values.retries, values.input_tokens ?? "—", values.output_tokens ?? "—"]))));
  output.append(usage);
  if (report.models.length > 1) output.append(caseMatrix(report, openTrial, differencesOnly));
  for (const model of report.models) {
    const cases = panel(`${model.id} case results`, `${model.metrics.review_pending} pending manual review · ${model.metrics.cancelled} cancelled`);
    const filter = select([["all", "All statuses"], ...["pass", "fail", "error", "review", "cancelled"].map((name) => [name, name])],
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

function download(name, data) {
  downloadBlob(name, new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }));
}

function downloadBlob(name, blob) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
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
    for (const model of diff.models) {
      const group = element("section");
      group.append(element("h3", model.model, "report-case"));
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

async function importDefinition(data) {
  await api("/v1/benchmarks/validate", "POST", data);
  load(data);
}

async function runBenchmark() {
  if (active) return;
  if (!["repeats", "concurrency", "model-concurrency"].every((id) => $(id).reportValidity())) return;
  active = true;
  $("run").disabled = true;
  try {
    const body = {
      benchmark: definition(), models, ...auxiliary,
      options: {
        repetitions: Number($("repeats").value), concurrency: Number($("concurrency").value),
        model_concurrency: Number($("model-concurrency").value),
        include_transcripts: $("transcripts").checked,
      },
    };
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
        perModel.map((model) => [model.id, `${model.completed} / ${model.total}`, model.passed,
          model.failed, model.errors, model.pending_review]),
      )] : []));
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
  $("compare-reports").onclick = compareReports;
  $("new-suite").onclick = () => {
    if (!confirm("Replace the current benchmark draft with an empty suite?")) return;
    load(emptySuite);
    scheduleDraft();
    tab("builder");
  };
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
  for (const id of ["name", "description", "system", "require-categories"]) $(id).oninput = scheduleDraft;
  $("case-search").oninput = renderCases;
  $("case-category").onchange = renderCases;
  addEventListener("pagehide", saveDraft);
  $("import").onclick = () => $("upload").click();
  $("upload").onchange = handle(async () => {
    const file = $("upload").files[0];
    $("upload").value = "";
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) throw new Error("Benchmark files must be at most 8 MiB");
    const source = await file.text();
    if (file.name.toLowerCase().endsWith(".csv")) {
      const data = await api("/v1/benchmarks/import-csv", "POST", {
        csv: source, name: file.name.slice(0, -4), require_categories: $("require-categories").checked,
      });
      load(data);
    } else {
      await importDefinition(JSON.parse(source));
    }
    scheduleDraft();
    tab("builder");
    show("Benchmark imported.");
  });
  $("export").onclick = handle(async () => {
    const data = definition();
    await api("/v1/benchmarks/validate", "POST", data);
    download("benchmark.json", data);
  });
  $("edit-json").onclick = handle(() => jsonEditor("Benchmark JSON", "Edit the version 1 benchmark definition.", definition(), async (data) => {
    await importDefinition(data);
    scheduleDraft();
  }));
  $("add-case").onclick = () => {
    if (benchmark.cases.length >= 500) return show("A suite supports up to 500 cases.", true);
    caseEditor(benchmark.cases.length);
  };
  $("add-score").onclick = () => { formulas.push(["", ""]); renderFormulas(); scheduleDraft(); };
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
    $("model-concurrency").value = 2;
    $("transcripts").checked = true;
    load(sample.benchmark);
    scheduleDraft();
    show("Offline demo loaded. Run it to compare two replay models.");
  });
}

handle(async () => {
  const schema = await api("/v1");
  $("metric-list").textContent = schema.score_metrics.join(" · ");
  let saved;
  restoreProfiles();
  try {
    saved = JSON.parse(localStorage.getItem(draftKey));
  } catch {
    // Fall back to the starter suite when storage is unavailable.
  }
  if (saved?.benchmark?.type === "suite" && Array.isArray(saved.benchmark.cases) && Array.isArray(saved.formulas)) {
    load(saved.benchmark, saved.formulas);
  } else {
    load(emptySuite);
  }
  initialize();
  tab("builder");
})();
