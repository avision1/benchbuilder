import { api } from "./api.js";
import { $, methods, element, button, input, select, field, show, handle, tab, modal, decimal, download } from "./ui.js";

const types = {
  questions: ["≡", "Question list", "Independent prompts"],
  categorized: ["⊞", "Safety boundaries", "Grouped instruction and format checks"],
  conversation: ["⇄", "Multi-round", "Evaluate context across turns"],
  task: ["✓", "Task completion", "Check deliverables and criteria"],
  mixed: ["◈", "Mixed suite", "Combine case types"],
};

const choiceLabels = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
let benchmark;
let models = [];
let auxiliary = {};
let formulas = [];
let sweep = [];
const tuningFields = [
  ["temperature", "Temperature"], ["max_tokens", "Max output tokens"],
  ["timeout_seconds", "Timeout seconds"], ["retries", "Retries"],
  ["input_cost_per_1m", "Input price (USD per 1M tokens)"],
  ["output_cost_per_1m", "Output price (USD per 1M tokens)"],
];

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
  $("pairwise-method").value = benchmark.pairwise?.method || "";
  $("pairwise-rubric").value = benchmark.pairwise?.rubric || "";
  $("pairwise-rubric-field").hidden = !$("pairwise-method").value;
  $("case-search").value = "";
  $("case-category").replaceChildren();
  render();
}

function pairwiseConfig() {
  const method = $("pairwise-method").value;
  return method ? { method, rubric: $("pairwise-rubric").value.trim() } : undefined;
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
  const pairwise = pairwiseConfig();
  if (pairwise) data.pairwise = pairwise;
  else delete data.pairwise;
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
  const keys = ["id", "provider", "model", "api_key_env", ...tuningFields.map(([key]) => key)];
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
    turns: [$("pairwise-method").value ? { prompt: "" } : { prompt: "", evaluate: defaultRule("exact") }],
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
    const pairwise = pairwiseConfig();
    await api("/v1/benchmarks/validate", "POST", {
      version: 1, type: "suite", require_categories: $("require-categories").checked,
      name: "Case check", cases: [candidate], pairwise,
    });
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
    const badge = element("span", [...new Set(evaluations)].join(" · ") || "pairwise", "badge case-method");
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
      for (const [key, label] of tuningFields) {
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
      for (const key of ["model", "api_key", "api_key_env", ...tuningFields.map(([key]) => key)]) {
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
  const hasJudge = $("pairwise-method").value === "judge" ||
    benchmark.cases.some((item) => item.turns.some((turn) => needJudge(turn.evaluate)) || item.checks?.some((check) => needJudge(check.evaluate)));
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

async function importDefinition(data) {
  await api("/v1/benchmarks/validate", "POST", data);
  load(data);
}

function renderSweepStatus() {
  $("sweep-status").textContent = sweep.length ? `${sweep.length} variants` : "Off";
}

function configureSweep() {
  const draft = structuredClone(sweep);
  const container = $("editor-fields");
  function draw() {
    container.replaceChildren();
    draft.forEach((variant, index) => {
      const section = element("div", undefined, "case-turn");
      const heading = element("div", undefined, "case-turn-head");
      heading.append(element("h3", `Variant ${index + 1}`), button("Remove variant", () => {
        draft.splice(index, 1);
        draw();
      }, "text-button"));
      const override = element("input");
      override.type = "checkbox";
      override.checked = "system_prompt" in variant;
      override.onchange = () => {
        if (override.checked) variant.system_prompt = "";
        else delete variant.system_prompt;
        draw();
      };
      const temperature = input(variant.temperature ?? "", (value) => {
        if (value === "") delete variant.temperature;
        else variant.temperature = Number(value);
      }, { type: "number" });
      temperature.min = "0";
      temperature.max = "2";
      section.append(heading, field("Variant ID", input(variant.id, (value) => { variant.id = value; })),
        field("Temperature override", temperature), field("Override suite system prompt", override, "checkbox"));
      if (override.checked) section.append(field("System prompt override", input(variant.system_prompt, (value) => {
        variant.system_prompt = value;
      }, { rows: 3, placeholder: "Blank removes the suite system prompt" })));
      container.append(section);
    });
    if (draft.length < 8) container.append(button("+ Add variant", () => {
      const ids = new Set(draft.map(({ id }) => id));
      let number = draft.length + 1;
      while (ids.has(`variant-${number}`)) number += 1;
      draft.push({ id: `variant-${number}` });
      draw();
    }));
  }
  modal("Prompt and temperature sweep",
    "Apply each variant to every target model. Leave the variant list empty to run without a sweep.", draw, () => {
      if (draft.length && $("pairwise-method").value) throw new Error("Run sweeps and pairwise grading separately.");
      const seen = new Set();
      for (const variant of draft) {
        variant.id = variant.id.trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(variant.id) || seen.has(variant.id)) {
          throw new Error("Use a unique variant ID with letters, digits, dots, underscores, or hyphens.");
        }
        if (!("temperature" in variant || "system_prompt" in variant)) throw new Error(`Configure an override for ${variant.id}.`);
        seen.add(variant.id);
      }
      sweep = draft;
      renderSweepStatus();
    }, "Save sweep");
}

export function buildRequest() {
  if (!["repeats", "concurrency", "model-concurrency"].every((id) => $(id).reportValidity())) return null;
  return {
    benchmark: definition(), models, ...auxiliary,
    options: {
      repetitions: Number($("repeats").value), concurrency: Number($("concurrency").value),
      model_concurrency: Number($("model-concurrency").value),
      include_transcripts: $("transcripts").checked,
      ...(sweep.length ? { sweep } : {}),
    },
  };
}

export function initializeBuilder() {
  $("configure-sweep").onclick = configureSweep;
  renderSweepStatus();
  $("new-suite").onclick = () => {
    if (!confirm("Replace the current benchmark draft with an empty suite?")) return;
    load(emptySuite);
    scheduleDraft();
    tab("builder");
  };

  for (const id of ["name", "description", "system", "require-categories"]) $(id).oninput = scheduleDraft;
  $("pairwise-rubric").oninput = scheduleDraft;
  $("pairwise-method").onchange = () => {
    $("pairwise-rubric-field").hidden = !$("pairwise-method").value;
    renderModels();
    scheduleDraft();
  };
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

  async function loadDemo(path, message) {
    if (!confirm("Replace the current definition and model settings with the offline demo?")) return;
    const sample = await api(path);
    models = sample.models;
    auxiliary = {};
    $("repeats").value = 1;
    $("concurrency").value = 4;
    $("model-concurrency").value = 2;
    $("transcripts").checked = true;
    sweep = [];
    renderSweepStatus();
    load(sample.benchmark);
    scheduleDraft();
    show(message);
  }
  $("demo").onclick = handle(() => loadDemo("/v1/templates/demo", "Offline demo loaded. Run it to compare two replay models."));
  $("pairwise-demo").onclick = handle(() => loadDemo("/v1/templates/pairwise-demo", "A/B demo loaded. Run it and open the blind review."));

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

}
