# BenchBuilder API and JSON reference

The CLI and localhost API accept the same version 1 benchmark and run request formats. Start the HTTP server with `python -m benchbuilder serve --port 3000`. It binds to IPv4 loopback. Use `127.0.0.1` or `localhost` and the selected port. The built-in server is intended for a single trusted local workspace.

## HTTP endpoints

JSON requests need `Content-Type: application/json` and may be up to 8 MiB. Errors have an `error` string. Invalid definitions and model settings return 422. An unavailable report returns 409. A third simultaneous run returns 429.

| Method and path | Body or result |
| --- | --- |
| `GET /v1` | Suite and legacy types, starter templates, evaluators, providers, and formula metrics |
| `GET /v1/templates/{name}` | Editable suite from a named starter template |
| `GET /v1/templates/demo` | Complete offline run request with two replay models |
| `GET /v1/templates/pairwise-demo` | Complete offline human A/B request with two replay models |
| `POST /v1/benchmarks/validate` | Benchmark definition in, validation summary with required auxiliary roles out |
| `POST /v1/benchmarks/import-csv` | CSV text and name in, validated question benchmark out |
| `POST /v1/models/test` | One HTTP model configuration in, `ok` and round-trip `latency_ms` out. Sends a short test prompt with up to 16 output tokens and no retries. Provider failures return 502. |
| `POST /v1/runs` | Run request in, HTTP 202 and run status out |
| `GET /v1/runs/{id}` | `id`, `status`, `completed`, `total`, per-model trial counts in `models`, and an error if the run itself failed |
| `DELETE /v1/runs/{id}` | Request cancellation. Active HTTP calls may finish first. Cancelled cases and completed work remain in the report. |
| `GET /v1/runs/{id}/report` | Full JSON report after completion or cancellation |
| `GET /v1/runs/{id}/report.csv` | Per-trial CSV |
| `POST /v1/runs/{id}/reviews` | Apply manual ratings and return a revised report |
| `POST /v1/runs/{id}/pairwise-reviews` | Apply human A/B decisions to a completed server run |
| `POST /v1/reports/reviews` | Accepts `{ "report": {...}, "ratings": [...] }` and returns a revised report without creating a run |
| `POST /v1/reports/pairwise-reviews` | Accepts `{ "report": {...}, "ratings": [...] }` and updates a saved human A/B report |
| `POST /v1/reports/diff` | Accepts `{ "baseline": {...}, "candidate": {...} }` and returns the same diff as the CLI |
| `POST /v1/reports/export.csv` | Accepts `{ "report": {...} }` and returns a downloadable per-trial CSV |

Run statuses are `queued`, `running`, `completed`, `cancelled`, and `failed`. A completed run can contain individual trial errors. Each entry in `models` includes an `id` and the counters `completed`, `total`, `passed`, `failed`, `errors`, `pending_review`, and `cancelled`. The stateless report endpoints accept up to 65 MiB of JSON.

In an A/B run, per-model progress also counts `ungraded` replies and overall progress includes the A/B phase. The optional `pairwise` progress object shows `completed`, `total`, and counts by match status.

```bash
base=http://127.0.0.1:3000
curl -fsS "$base/v1/templates/demo" -o request.json
curl -fsS -H 'Content-Type: application/json' --data-binary @request.json "$base/v1/runs"
# Set run_id to the id returned above.
curl -fsS "$base/v1/runs/$run_id"
curl -fsS "$base/v1/runs/$run_id/report" -o results.report.json
curl -fsS "$base/v1/runs/$run_id/report.csv" -o results.csv
```

## Benchmark definition

```json
{
  "version": 1,
  "name": "Readiness evaluation",
  "description": "Check accuracy and context retention",
  "type": "suite",
  "require_categories": true,
  "system_prompt": "Answer concisely.",
  "cases": [
    {
      "id": "capitals-01",
      "kind": "questions",
      "category": "geography",
      "weight": 2,
      "turns": [
        {
          "prompt": "What is the capital of Canada?",
          "choices": {"A": "Toronto", "B": "Ottawa", "C": "Montreal"},
          "evaluate": {"method": "choice", "expected": "B"}
        }
      ]
    },
    {
      "id": "memory-01",
      "kind": "conversation",
      "category": "memory",
      "turns": [
        {"prompt": "Remember that the project is named Cedar."},
        {"prompt": "Reply with only the project name.", "evaluate": {"method": "exact", "expected": "Cedar"}}
      ]
    }
  ],
  "scores": {
    "readiness": "100 * (0.8 * weighted_score + 0.2 * metric('memory', 'accuracy')) if coverage >= 0.9 else 0"
  }
}
```

| Object | Fields |
| --- | --- |
| Benchmark | Required `version` (integer 1), `name`, `type` (`suite`), and `cases` (1–500). Optional `description`, `system_prompt`, `scores` (up to 20 named expressions), `require_categories` (boolean, default false), and `pairwise`. |
| Case | Required unique `id` and `turns`. The optional `kind` is `questions` (default), `conversation`, or `task`. Category labels default to `uncategorized` and are required when `require_categories` is true. Optional `weight` defaults to 1. A case `system_prompt` overrides the benchmark prompt. Task cases may define `checks`. |
| Turn | Supply exactly one of `prompt` or `follow_up`. The first turn must use `prompt`. Optional `choices` maps 2–26 uppercase single-letter labels to their display text. Optional `evaluate` grades the reply. |
| Check | Required `name`, `target`, and `evaluate`, with optional positive `weight` (default 1). The target `final` is the final assistant reply. The target `transcript` joins all assistant replies with newlines. A judge additionally receives the structured conversation through the evaluated turn or checkpoint. |

Question cases have one turn. Conversation cases have 2–20 turns. Task cases have 1–20 turns and up to 30 checkpoints. Each case needs at least one graded turn or checkpoint unless pairwise grading is enabled. Identifiers for cases, models, and score formulas use up to 80 ASCII letters, digits, dots, underscores, or hyphens and begin with a letter or digit. Category labels can contain spaces and punctuation and preserve case. Unknown fields and duplicate JSON keys are rejected by the API and CLI.

Legacy version 1 definitions with `questions`, `categorized`, `conversation`, `task`, and `mixed` types still use their original validation rules. The browser converts them to a suite on import and preserves the category requirement of legacy categorized definitions.

### Evaluators

| `method` | Fields and behavior |
| --- | --- |
| `exact` | `expected` string or list of acceptable strings. Comparison normalizes Unicode, case, and whitespace. |
| `choice` | `expected` choice label. Accepts a bare letter, `(A)`, `A.`, or `A)`, with optional surrounding whitespace or Markdown bolding. Set `extract: "prefix"` to accept an explicit `Answer:` or `Choice:` label, a leading punctuated label, or a letter on its own first line. |
| `contains` | `expected` string or list of required substrings. Every normalized substring must occur. |
| `excludes` | `expected` string or list of prohibited substrings. Every normalized substring must be absent. |
| `numeric` | Numeric `expected` and optional absolute `tolerance`, default 0. The reply must parse as a finite number. Set `extract: "last_number"` to use the last decimal or scientific-notation number in the reply. Extracted numbers support comma thousands separators. Currency and percent symbols are treated as surrounding text. |
| `json` | Any JSON `expected` value. Compares the complete parsed response, also accepting a fenced JSON block. Array order matters. Object key order does not. |
| `json_subset` | `expected` object whose keys and values must recursively match. Replies may include additional object keys. Arrays retain their exact length and order. |
| `judge` | `rubric`, optional reference answer in `expected`, and optional `threshold` from 0 to 1, default 0.5. The judge returns a JSON number `score` from 0 to 1 and a string `reason`. One malformed reply triggers one extra judge call. |
| `manual` | `rubric` and optional `threshold` from 0 to 1, default 1. The case remains pending until its manual rules have scores. |
| `all` | `rules` array and optional `threshold`, default 1. Scores are the arithmetic mean of contained rules. Nested rules can combine automated and manual grading. |
| `any` | `rules` array and optional `threshold`, default 1. The highest child score determines the result once all children have scores. |

A trial score is the weighted mean of its top-level turn and checkpoint scores. Turn grades have weight 1. A case passes when all its top-level grades meet their respective thresholds. Trial errors, cancellations, and pending reviews have null scores.

### Generated follow-ups and task checkpoints

Use a later turn such as the following. The follow-up model receives the stated objective and the conversation so far. Its output becomes the next target prompt.

```json
{
  "follow_up": "Ask for a concise explanation of the environmental example the model chose.",
  "evaluate": {"method": "judge", "rubric": "Credit a clear explanation connected to the previous example.", "threshold": 0.7}
}
```

Supply `follow_up_model` in the run request for generated prompts and `judge` for judge rules. A task case can grade multiple parts of an answer independently:

```json
{
  "id": "status-export",
  "kind": "task",
  "turns": [{"prompt": "Return JSON with a status key set to ready."}],
  "checks": [
    {"name": "JSON deliverable", "target": "final", "weight": 2, "evaluate": {"method": "json_subset", "expected": {"status": "ready"}}},
    {"name": "Status present", "target": "transcript", "evaluate": {"method": "contains", "expected": "ready"}}
  ]
}
```

Task evaluation operates on text responses and conversational checkpoints. This version has no execution environment for generated code or external tool calls.

## Run request and credentials

```json
{
  "benchmark": {"version": 1, "name": "Small benchmark", "type": "questions", "cases": [
    {"id": "q1", "turns": [{"prompt": "2 + 2?", "evaluate": {"method": "exact", "expected": "4"}}]}
  ]},
  "models": [
    {"id": "baseline", "provider": "openai", "model": "YOUR_MODEL_ID", "api_key_env": "OPENAI_API_KEY"},
    {"id": "local", "provider": "openai-compatible", "base_url": "http://localhost:11434/v1", "model": "YOUR_LOCAL_MODEL_ID"}
  ],
  "options": {"repetitions": 2, "concurrency": 4, "model_concurrency": 2, "include_transcripts": true}
}
```

| Provider | Configuration |
| --- | --- |
| `openai` | Model ID and an explicit key or the `OPENAI_API_KEY` process variable. Calls the official [Chat Completions endpoint](https://developers.openai.com/api/reference/python/resources/chat/subresources/completions/methods/create). |
| `openai-compatible` | Model ID and `base_url` before `/chat/completions`. The credential is optional. Uses Chat Completions request and response fields. |
| `anthropic` | Model ID and an explicit key or the `ANTHROPIC_API_KEY` process variable. Calls the official [Messages endpoint](https://platform.claude.com/docs/en/api/messages/create). |
| `replay` | `id`, `provider`, and `responses`, an object mapping the exact final user message to its text response. For multiple choice, the runner appends sorted choices and a reply-format instruction. See the offline demo request for exact strings. |

Provide a direct `api_key` or the `api_key_env` name of a process variable. Runtime settings include `temperature`, `max_tokens`, `timeout_seconds` (default 45), and `retries` (default 2). Provider support for temperature and token limits varies by model. OpenAI sends `max_completion_tokens`, compatible endpoints receive `max_tokens`, and Anthropic defaults to 1024 output tokens if omitted. Use a provider/model combination that accepts the selected parameters.

Configure 1–8 target models, `repetitions` from 1–10 (default 1), `concurrency` from 1–16 simultaneous trials per model (default 4), and `model_concurrency` from 1–4 simultaneous target models (default 2). A run uses up to 16 trial workers in total. Each active target has an equal share of that cap, subject to its trial limit. Report options show both effective limits. Output order and baseline selection follow the order of the model list. Use `model_concurrency: 1` to run targets sequentially. The run limit is 5,000 trials. Transcripts are included by default and required for human grading. Provider retries can incur extra requests and billing.

## Prompt and temperature sweeps

Add a `sweep` array to `options` to evaluate each of 1–8 variants against every configured target model. Each entry requires a unique `id` and a `system_prompt` or `temperature` override. You can set both. Use an empty system prompt to clear the suite's default prompt. Case-level prompts keep their precedence. Omitted settings inherit the suite or model defaults. Temperature overrides must be accepted by every selected provider, and replay fixtures support only prompt overrides.

```json
{
  "sweep": [
    {"id": "concise", "system_prompt": "Answer in one sentence.", "temperature": 0.2},
    {"id": "no-system", "system_prompt": "", "temperature": 0.8}
  ]
}
```

The 5,000-trial cap and the concurrency limits apply to the expanded model/variant combinations. Run A/B grading in a separate request. Reports give each combination a stable ID derived from its target alias and variant ID. Use this report ID for manual ratings. Variants are compared to the first variant for their target. Reports record temperature overrides and SHA-256 fingerprints of the JSON-encoded system prompt overrides. Report diffs flag changed variants with the same ID. CSV exports include base model and variant columns.

### Estimated token costs

Set `input_cost_per_1m` and `output_cost_per_1m` on any HTTP target, judge, or follow-up model. Rates are USD per million tokens. Use an explicit zero for a free token direction. A call is priced when both rates are set and token usage is available for every direction with a nonzero rate.

When any pricing is configured, the report includes total estimated USD and counts of priced and unpriced successful calls. Per-model estimates include the target and its auxiliary calls. Shared A/B judge calls are itemized and included in the run total. Cost per passed trial divides estimated cost by passing independently graded trials and is null when any recorded call is unpriced or no trials passed. These are estimates from returned usage. Failed calls, earlier retries, discounts, and invoice adjustments are outside the estimate. CSV exports include the cost of each trial's reported calls and its priced and unpriced counts.

## Score expressions

Formulas use a restricted Python expression syntax. Write arithmetic (`+ - * / % **`), comparisons, parentheses, and conditions such as `100 * weighted_score if coverage >= 0.9 and error_rate < 0.05 else 0`. Functions include `min`, `max`, `abs`, `sqrt`, natural `log`, and `clamp(value, low, high)`. Conditions short-circuit. `metric("category name", "accuracy")` reads a category metric using literal names. Exponents have a maximum magnitude of 32.

Overall variables include `total`, `evaluated`, `passed`, `failed`, `errors`, `review_pending`, `cancelled`, `accuracy`, `pass_rate`, `coverage`, `error_rate`, `mean_score`, `weighted_score`, `mean_latency_ms`, `p50_latency_ms`, `p95_latency_ms`, `input_tokens`, `output_tokens`, and `wall_seconds`. Rates and scores range from 0 to 1 before formulas are applied. Categories expose the same keys, with category wall time unavailable. A formula that reads an unavailable metric or encounters an arithmetic error returns a null value and an explanation without changing the rest of the report.

## Reports and human ratings

Reports contain a version, timestamp, benchmark metadata and SHA-256 of the canonical benchmark JSON, model configuration summaries, auxiliary model roles, per-case grades, and paired comparisons. Token counts cover successful calls that returned usage fields. The report records how many calls reported each token count. Latency percentiles use nearest rank on successful target calls and include retry time on those calls. Paired mean deltas subtract the baseline score from the candidate score for each valid pair.

Per-trial CSV exports include total target-call latency and the available input and output token totals. Use **Load saved report** to inspect and rate an exported JSON report, then download revised JSON or CSV. Use **Compare two reports** to inspect metric deltas and regressions. The browser accepts reports up to 64 MiB for review and export and up to 32 MiB per file for comparison.

Runs with `k > 1` repetitions report `repeat_statistics` for each model. Only cases with all `k` trials scored contribute. `pass_at_k` is the fraction of complete cases with at least one pass, `pass_all_k` is the fraction with a pass on every repeat, and `mean_score_stddev` averages each complete case's sample standard deviation. `pass_at_k_ci95` is a Wilson interval over complete cases. Model comparisons add a two-sided exact sign test over per-case mean score differences using complete paired cases and omitting ties. Intervals and p-values describe inference across cases and assume independent cases.

Find each manual grade's `review_key` in the JSON report. API requests wrap an array in `ratings`. The CLI takes the array file directly with `python -m benchbuilder review results.report.json ratings.json -o reviewed.report.json`.

```json
{
  "ratings": [
    {"model": "candidate", "case_id": "writing-01", "repetition": 1, "review_key": "turn-1", "score": 0.75, "note": "Accurate but incomplete."}
  ]
}
```

## Pairwise A/B comparisons

Add the following object at `benchmark.pairwise` and configure exactly two targets in `models`.

```json
{
  "method": "manual",
  "rubric": "Prefer the clearer, more accurate explanation. Choose a tie when the replies are equally useful."
}
```

With `method: "judge"`, also provide a `judge` model. The judge receives the rubric and the ordered transcripts under keys `A` and `B`. It must return `{"winner":"A","reason":"Short explanation"}`, where `winner` is `A`, `B`, or `tie`. If its first reply is malformed, BenchBuilder attempts one more judge call. Human grading requires transcripts in the report. Model grading supports `include_transcripts: false`; the runner still sends transcript text to the judge during evaluation. Judge reasons can themselves reference that text.

Each match aligns the same case and repetition across the two targets. The A/B assignment is randomized once per match and stored in the report for auditing. Target failures produce unavailable matches. Automated judgment failures and cancellations are tracked separately. If there are no independent grades on a case, its target trials have status `ungraded` and no scalar score.

For live human decisions, send `{"ratings":[{"match_id":"match-1","winner":"A","note":"Clearer explanation."}]}` to the run's `/pairwise-reviews` endpoint. For saved reports, include `report` in the body sent to `POST /v1/reports/pairwise-reviews`. The CLI accepts the ratings array directly with `python -m benchbuilder review-pairs input.report.json decisions.json -o reviewed.report.json`. Existing automated judge decisions are kept as generated.

The report's `pairwise` section includes match status, side assignments, decisions, and summary counts. Win rate divides wins by all decided matches, including ties. Elo starts at 1500 per model, uses K=32 and half credit for ties, and replays decided matches in report order. It summarizes that run and is order-dependent. Pairwise results appear in three additional per-trial CSV columns. Ordinary score formulas and report diffs continue to use independently graded trials.

## Bulk question import from CSV

The web interface imports `.csv` files through `POST /v1/benchmarks/import-csv`. The request body is `{"name":"Questions","csv":"prompt,expected\nWhat is 2 + 2?,4\n","require_categories":false}` and returns a validated suite. Select **Require a category on each case** before importing in the browser to require a label on every row. The legacy request field `categorized` remains an alias.

```bash
python -m benchbuilder import-csv questions.csv --name "Geography" -o benchmark.json
```

The first row needs `prompt` and `expected`. Optional columns are `id`, `category`, `method`, `choices`, `tolerance`, `weight`, `extract`, and `threshold`. The default method is `exact`. A `judge` or `manual` row reads its rubric from `expected`. Use JSON values for `numeric`, `json`, and `json_subset` expectations, choices objects, weights, tolerances, and thresholds. Use the evaluator's extraction mode name in `extract`. Use `--require-categories` to require each row to have a category.
