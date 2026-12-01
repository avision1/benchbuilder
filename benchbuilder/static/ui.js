const $ = (id) => document.getElementById(id);

const methods = [
  ["exact", "Exact answer"], ["choice", "Multiple choice"], ["contains", "Contains text"],
  ["excludes", "Excludes text"], ["numeric", "Numeric tolerance"], ["json", "JSON match"],
  ["json_subset", "JSON subset"], ["judge", "Model judge"], ["manual", "Human review"],
  ["all", "Combined rules (average)"], ["any", "Alternative rules (best score)"],
];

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

function rowKey(row) {
  return JSON.stringify([row.case_id, row.repetition]);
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

export function modelLabel(model) {
  return model.variant ? `${model.base_id} · ${model.variant.id}` : model.id;
}

export { $, methods, element, button, input, select, field, show, handle, tab, modal,
  percent, decimal, table, panel, rowKey, download, downloadBlob };
