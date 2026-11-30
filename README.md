# BenchBuilder

Build reusable AI evaluations, run them against one or more models, and inspect where each model succeeds or fails. BenchBuilder runs through a command line, a localhost browser interface, or a JSON HTTP API. Benchmark definitions and reports are portable files.

This is a mostly AI-coded project, created with OpenAI Codex.

## Start locally

Requires Python 3.11 or newer. From the source directory:

```bash
python -m benchbuilder demo -o demo.report.json --csv demo.csv
python -m benchbuilder serve
```

Open **http://127.0.0.1:3000**. Select a benchmark type, edit its cases or import a JSON definition or CSV question list, and add a target model. To try the complete workflow without a credential, choose **Load offline demo**, then **Run benchmark**. Export your definition and download the results before closing the session.

In the case editor, select the multiple-choice evaluator to enter answer options and pick the correct label. For a task case, use **Add checkpoint** to grade the final reply or all assistant replies with an independent rule.

Optional installation makes the `benchbuilder` command available on your PATH:

```bash
python -m pip install .
benchbuilder --help
```

## Benchmark types

| Type | Use it for |
| --- | --- |
| `questions` | Independent prompts with exact answers, multiple choice, numeric tolerance, structured JSON, subjective rubrics, or human grading |
| `categorized` | Independent prompts grouped by labels you choose, such as plain prompts, previously observed instruction overrides, or refusals |
| `conversation` | Two or more turns with shared context and preset or model-generated follow-up questions |
| `task` | Deliverables evaluated against checkpoints on the final reply or across all replies |
| `mixed` | A suite combining independent questions, conversations, and tasks |

All types use the same [version 1 definition format](docs/api.md#benchmark-definition). Each case can have a weight, a category, and a case-specific system prompt. Example definitions live in [benchbuilder/examples](benchbuilder/examples).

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

Use `run request.json` when the file contains both the benchmark and the model configuration. See the [API and file format reference](docs/api.md) for provider settings, generated follow-ups, grading, conditions in scoring formulas, report fields, and request examples.

## Interpret the results

- **Accuracy** counts passed trials among scored trials. **Pass rate** counts passed trials among all trials. **Coverage** shows the fraction of trials with a score. Errors and pending human ratings are reported separately.
- **Mean score** averages the scores across evaluated trials. **Weighted score** applies case weights. Both can reflect partial credit.
- Category reports break out the same quality metrics. Target latency percentiles, token usage by model role, per-case grades, and optional transcripts support debugging.
- Multi-model runs use the first model as the baseline. Paired comparisons use the same case and repetition when both models returned a score.
- Score formulas can combine overall and category metrics. For example, `100 * weighted_score if coverage >= 0.9 else 0`. Manual ratings recalculate formulas and comparisons without another model call.

The localhost server keeps up to ten runs in memory. Browser edits stay in the current tab until exported. Model keys can come from the request or process environment and are omitted from generated reports. Prompts and replies can appear in transcripts or evaluation details. A remote judge or follow-up model receives the context required for its role.

## Development

```bash
python -m unittest discover -s tests -v
```

BenchBuilder uses the Python standard library at runtime and builds as a Python package. [MIT license](LICENSE).

To run the end-to-end browser check with a local model fixture:

```bash
python -m pip install playwright==1.65.2
python -m playwright install chromium
python -m unittest discover -s tests -p browser_smoke.py -v
```
