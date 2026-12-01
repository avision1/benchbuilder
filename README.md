# BenchBuilder

Build reusable AI evaluations, run them against one or more models, and inspect where each model succeeds or fails. BenchBuilder runs through a command line, a localhost browser interface, or a JSON HTTP API. Benchmark definitions and reports are portable files.

This is a mostly AI-coded project, created with OpenAI Codex.

## Start locally

Requires Python 3.11 or newer. From the source directory:

```bash
python -m benchbuilder demo -o demo.report.json --csv demo.csv
python -m benchbuilder serve
```

Open **http://127.0.0.1:3000**. Add cases from a starter template, write your own, or import a JSON definition or CSV question list. Add a target model and use **Test model** for a small connection check. To try the complete workflow without a credential, choose **Load offline demo**, then **Run benchmark**.

In the case editor, select the multiple-choice evaluator to enter answer options and pick the correct label. For a task case, use **Add checkpoint** to grade the final reply or all assistant replies with an independent rule.

Optional installation makes the `benchbuilder` command available on your PATH:

```bash
python -m pip install .
benchbuilder --help
```

## Suites, cases, and starter templates

| Case kind | Use it for |
| --- | --- |
| `questions` | Independent prompts with exact answers, multiple choice, numeric tolerance, structured JSON, subjective rubrics, or human grading |
| `conversation` | Two or more turns with shared context and preset or model-generated follow-up questions |
| `task` | Deliverables evaluated against checkpoints on the final reply or across all replies |

A suite can combine all three case kinds. Each case can have a weight, a category, and a case-specific system prompt. The browser's starter templates add sample cases to the existing suite. The safety boundaries starter groups benign instruction and format checks by category. Enable **Require a category on each case** when you want to enforce labels. Existing version 1 definitions still run and are converted to suites when imported in the browser. [Definition reference](docs/api.md#benchmark-definition) · [Starter examples](benchbuilder/examples)

## Run from the CLI

```bash
python -m benchbuilder init categorized -o benchmark.json
python -m benchbuilder validate benchmark.json
python -m benchbuilder run benchmark.json --models models.json -o results.report.json --csv results.csv
```

A `models.json` file for OpenAI might look like this:

```json
{
  "models": [
    {"id": "candidate", "provider": "openai", "model": "YOUR_MODEL_ID"}
  ],
  "options": {"repetitions": 2, "concurrency": 3, "include_transcripts": true}
}
```

Set `OPENAI_API_KEY` in the process environment for this example. BenchBuilder also supports Anthropic Messages, OpenAI-compatible HTTP endpoints (including local servers that expose Chat Completions), and exact prompt-to-response replay fixtures.

The browser offers endpoint presets for Ollama, LM Studio, OpenRouter, and Gemini. Select a preset, enter the provider's model ID, and provide credentials if the endpoint requires them. [Ollama](https://docs.ollama.com/api/openai-compatibility) · [LM Studio](https://lmstudio.ai/docs/developer/openai-compat) · [OpenRouter](https://openrouter.ai/docs/api_reference/overview) · [Gemini](https://aistudio.google.com/docs/openai)

Use `run request.json` when the file contains both the benchmark and the model configuration. See the [API and file format reference](docs/api.md) for provider settings, generated follow-ups, grading, conditions in scoring formulas, report fields, and request examples.

Compare two runs by model alias, case ID, and repetition. Use `--fail-on-regression` to exit with code 1 when a matched trial loses a pass or receives a lower score.

```bash
python -m benchbuilder diff baseline.report.json results.report.json --fail-on-regression
```

## Interpret the results

- **Accuracy** counts passed trials among scored trials. **Pass rate** counts passed trials among all trials. **Coverage** shows the fraction of trials with a score. Errors and pending human ratings are reported separately.
- **Mean score** averages the scores across evaluated trials. **Weighted score** applies case weights. Both can reflect partial credit.
- Category reports break out the same quality metrics. Target latency percentiles, token usage by model role, per-case grades, and optional transcripts support debugging.
- Multi-model runs use the first model as the baseline. Paired comparisons use the same case and repetition when both models returned a score. The **Case × model** matrix opens side-by-side replies and grades for a selected trial. **Disagreements only** shows trials with differing statuses or scores.
- Compare target models concurrently and cap simultaneous trials per model. Repeated runs show how often a model succeeds at least once or on every repeat, along with score variability, a case-level confidence interval, and a paired sign test.
- Score formulas can combine overall and category metrics. For example, `100 * weighted_score if coverage >= 0.9 else 0`. Manual ratings recalculate formulas and comparisons without another model call.

The browser saves the benchmark draft and non-secret HTTP model profiles locally for that browser and server origin. Direct model keys and replay fixtures stay in the current tab. Credential badges show whether the model uses an environment variable or a session key. The localhost server keeps up to ten runs in memory. Use **Load saved report** to inspect or rate a downloaded report and export it as JSON or CSV. Use **Compare two reports** for regression tracking.

The review queue shows each passing threshold and supports notes, custom scores, and skipping. Blind mode hides model aliases and shuffles the pending items. Use `1` for full credit, `P` for half credit, `0` for no credit, and `S` to skip.

Model keys are omitted from generated reports. Prompts and replies can appear in transcripts or evaluation details, and a remote judge or follow-up model receives the context required for its role.

## Blind A/B comparisons

Use **Pairwise A/B grading** to compare replies from exactly two target models. Choose **Human review** or **Model judge**, enter a comparison rubric, and run the suite. BenchBuilder randomizes which model appears as A and B for each matched trial. You can keep ordinary case evaluations or use the suite solely for pairwise grading.

Open **Load A/B demo** in the browser to try human grading without keys. Choose **A wins**, **B wins**, or **Tie** in the blind review dialog. Results show wins, ties, losses, win rates, and Elo. The review dialog hides model aliases. The exported report records the assignments so decisions can be audited and resumed.

```bash
python -m benchbuilder demo --pairwise -o pairwise.report.json
python -m benchbuilder review-pairs pairwise.report.json decisions.json -o reviewed.report.json
```

For judge configuration, report fields, and saved review endpoints, see the [pairwise API reference](docs/api.md#pairwise-ab-comparisons).

## Prompt and temperature sweeps

Open **Configure sweep** in the run settings to add named prompt and temperature variants. Each variant runs against every selected target model on the same cases. The first variant is the comparison baseline for each target. Check **Override suite system prompt** and leave the field empty to test without the suite prompt. A case-specific system prompt still takes precedence.

Enter your provider's USD-per-million-token rates in **Advanced settings** on a target, judge, or follow-up model. BenchBuilder estimates costs from reported usage and shows how many calls could be priced. Cost per passed trial is available when every recorded call has a usable estimate.

The CLI and HTTP API use the same sweep and pricing settings. [Sweep and pricing reference](docs/api.md#prompt-and-temperature-sweeps)

## Development

```bash
python -m unittest discover -s tests -v
```

BenchBuilder uses the Python standard library at runtime and builds as a Python package. [MIT license](LICENSE).

The browser UI uses native ES modules for API calls, the builder, results, and review dialogs. It runs directly from the localhost server.

To run the end-to-end browser check with a local model fixture:

```bash
python -m pip install playwright==1.65.2
python -m playwright install chromium
python -m unittest discover -s tests -p browser_smoke.py -v
```
