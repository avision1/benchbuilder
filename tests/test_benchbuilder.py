import copy
import io
import json
import subprocess
import sys
import threading
import time
import unittest
from collections import defaultdict
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

from benchbuilder.evaluation import evaluate
from benchbuilder.costs import call_telemetry, cost_summary
from benchbuilder.library import csv_report, demo, questions_from_csv, template
from benchbuilder.pairwise import apply_pairwise_reviews
from benchbuilder.providers import Model, ProviderError, Reply
from benchbuilder.repeat_stats import paired_case_test, repeat_reliability
from benchbuilder.report_diff import diff_reports
from benchbuilder.runner import apply_reviews, prepare, prompt_with_choices, run
from benchbuilder.schema import KINDS, ValidationError, compile_benchmark, strict_json
from benchbuilder.scoring import ScoreError, compile_score, score
from benchbuilder.server import Handler, Jobs


def replay(id, responses):
    return {"id": id, "provider": "replay", "responses": responses}


class BenchmarkTests(unittest.TestCase):
    def test_all_templates_validate(self):
        for kind in KINDS:
            with self.subTest(kind=kind):
                compile_benchmark(template(kind))

    def test_compare_and_rescore_demo(self):
        request = demo()
        request["options"] = {"repetitions": 2, "concurrency": 2, "include_transcripts": False}
        output = run(prepare(request))
        self.assertEqual(output["models"][0]["scores"]["readiness"]["value"], 100)
        self.assertEqual(output["models"][1]["scores"]["readiness"]["value"], 43.75)
        self.assertEqual(output["comparisons"][0]["losses"], 4)
        self.assertEqual(output["comparisons"][0]["paired_trials"], 8)
        self.assertEqual(output["models"][1]["metrics"]["accuracy"], 0.5)
        self.assertEqual(output["models"][1]["repeat_statistics"]["pass_at_k"], 0.5)
        self.assertEqual(output["models"][1]["repeat_statistics"]["pass_all_k"], 0.5)
        self.assertEqual(output["comparisons"][0]["significance"]["p_value"], 0.5)
        self.assertNotIn("transcript", output["models"][0]["cases"][0])
        self.assertEqual(len(output["benchmark"]["sha256"]), 64)
        self.assertEqual(len(csv_report(output).splitlines()), 17)

    def test_generated_follow_up_and_judge_receive_context(self):
        source = template("conversation")
        source["cases"] = [source["cases"][1]]
        first = source["cases"][0]["turns"][0]["prompt"]
        following = "Name one fact about Venus."
        transcript = [{"prompt": first, "source": "preset", "answer": "Venus"}]
        objective = source["cases"][0]["turns"][1]["follow_up"]
        rubric = source["cases"][0]["turns"][1]["evaluate"]["rubric"]
        follow_up_input = json.dumps({"objective": objective, "transcript": transcript}, ensure_ascii=False)
        answer = "Venus is the second planet from the Sun."
        transcript.append({"prompt": following, "source": "generated", "answer": answer})
        judge_input = json.dumps(
            {"rubric": rubric, "question": following, "answer": answer, "transcript": transcript},
            ensure_ascii=False,
        )
        request = {"benchmark": source, "models": [replay("target", {first: "Venus", following: answer})],
                   "follow_up_model": replay("follow", {follow_up_input: following}),
                   "judge": replay("judge", {judge_input: '{"score":0.8,"reason":"Correct."}'})}
        row = run(prepare(request))["models"][0]["cases"][0]
        self.assertEqual(row["status"], "pass")
        self.assertEqual(row["score"], 0.8)
        self.assertEqual(row["transcript"], transcript)
        self.assertEqual([call["role"] for call in row["calls"]], ["target", "follow_up", "target", "judge"])

    def test_nested_human_review_recalculates_score_without_changing_original(self):
        source = template("questions")
        source["cases"] = [source["cases"][-1]]
        turn = source["cases"][0]["turns"][0]
        turn["evaluate"] = {"method": "all", "threshold": 0.65,
                            "rules": [turn["evaluate"], {"method": "contains", "expected": "scattering"}]}
        source["scores"] = {"grade": "100 * mean_score if coverage else 0"}
        result = run(prepare({"benchmark": source, "models": [replay("model", {turn["prompt"]: "Scattering."})]}))
        self.assertEqual(result["models"][0]["metrics"]["review_pending"], 1)
        reviewed = apply_reviews(result, [{"model": "model", "case_id": "explain", "repetition": 1,
                                           "review_key": "turn-1.1", "score": 0.5}])
        self.assertEqual(result["models"][0]["cases"][0]["status"], "review")
        self.assertEqual(reviewed["models"][0]["cases"][0]["status"], "pass")
        self.assertEqual(reviewed["models"][0]["scores"]["grade"]["value"], 75)

    def test_errors_and_cancellation_count_toward_coverage(self):
        request = demo()
        request["models"] = [replay("model", {"unrelated prompt": "x"})]
        model = run(prepare(request))["models"][0]
        self.assertEqual(model["metrics"]["errors"], 4)
        self.assertIsNone(model["metrics"]["accuracy"])
        stopped = threading.Event()
        stopped.set()
        model = run(prepare(request), stopped)["models"][0]
        self.assertEqual(model["metrics"]["cancelled"], 4)
        self.assertEqual(model["metrics"]["coverage"], 0)

    def test_targets_overlap_and_keep_configured_report_order(self):
        request = demo()
        request["options"] = {"concurrency": 1, "model_concurrency": 2}
        ready = threading.Barrier(2, timeout=3)
        calls = defaultdict(list)

        def run_fixture(_benchmark, case, target, _auxiliary, repetition, _cancelled, _include):
            alias = target.config["id"]
            calls[alias].append(case["id"])
            if len(calls[alias]) == 1:
                ready.wait()
            return {"case_id": case["id"], "category": case.get("category", "uncategorized"), "repetition": repetition, "weight": 1,
                    "calls": [], "grades": [], "status": "pass", "score": 1}

        with patch("benchbuilder.runner.run_case", side_effect=run_fixture):
            report = run(prepare(request))
        self.assertEqual([model["id"] for model in report["models"]], ["reference", "candidate"])
        self.assertEqual(calls["reference"], calls["candidate"])
        self.assertEqual(report["options"]["effective_model_concurrency"], 2)
        self.assertEqual(report["options"]["effective_concurrency_per_model"], 1)

    def test_validation_rejects_invalid_shapes(self):
        for source in ('{"x":1,"x":2}', "NaN", "1e1000"):
            with self.assertRaises(ValueError):
                strict_json(source)
        config = demo()
        bad = copy.deepcopy(config)
        bad["benchmark"]["cases"][0]["turns"][0]["follow_up"] = "Ambiguous"
        with self.assertRaisesRegex(ValidationError, "either prompt or follow_up"):
            prepare(bad)
        bad = copy.deepcopy(config)
        bad["benchmark"] = template("conversation")
        with self.assertRaisesRegex(ValidationError, "judge.*required"):
            prepare(bad)

    def test_csv_import_and_choices(self):
        data = questions_from_csv(
            'prompt,expected,method,category,choices\nPrime?,B,choice,math,"{""A"":""21"",""B"":""23""}"\n',
            "CSV", True,
        )
        turn = data["cases"][0]["turns"][0]
        self.assertEqual(data["type"], "suite")
        self.assertTrue(data["require_categories"])
        self.assertEqual(turn["evaluate"]["expected"], "B")
        prompt = prompt_with_choices(turn, turn["prompt"])
        result = run(prepare({"benchmark": data, "models": [replay("model", {prompt: "(b)"})]}))
        self.assertEqual(result["models"][0]["metrics"]["accuracy"], 1)
        with self.assertRaisesRegex(ValidationError, "column count"):
            questions_from_csv("prompt,expected\nIncomplete\n", "CSV")

    def test_csv_import_supports_subset_extraction_and_threshold(self):
        data = questions_from_csv(
            'prompt,expected,method,extract,threshold\n'
            'Return a status.,"{""ok"":true}",json_subset,,\n'
            'Return the amount.,1250,numeric,last_number,\n'
            'Explain the result.,Check clarity,manual,,0.8\n',
            "Review imports",
        )
        rules = [case["turns"][0]["evaluate"] for case in data["cases"]]
        self.assertEqual(rules[0]["expected"], {"ok": True})
        self.assertEqual(rules[1]["extract"], "last_number")
        self.assertEqual(rules[2]["threshold"], 0.8)

    def test_suite_reuses_legacy_case_shapes_and_requires_categories_on_demand(self):
        legacy = {**template("categorized"), "type": "categorized"}
        compile_benchmark(legacy)
        source = template("questions")
        source["cases"].extend(template("task")["cases"])
        compile_benchmark(source)
        source["require_categories"] = True
        source["cases"][0].pop("category")
        with self.assertRaisesRegex(ValidationError, "category"):
            compile_benchmark(source)

    def test_weighted_checkpoint_any_rule_and_manual_threshold(self):
        source = {"version": 1, "type": "suite", "name": "Weighted review", "cases": [{
            "id": "task", "kind": "task", "turns": [{"prompt": "Return a number."}],
            "checks": [
                {"name": "Quality", "target": "final", "weight": 3, "evaluate": {
                    "method": "any", "threshold": 0.8, "rules": [
                        {"method": "exact", "expected": "10"},
                        {"method": "manual", "rubric": "Review suitability", "threshold": 0.8},
                    ],
                }},
                {"name": "Format", "target": "final", "evaluate": {"method": "numeric", "expected": 12}},
            ],
        }]}
        request = {"benchmark": source, "models": [replay("fixture", {"Return a number.": "12"})]}
        report = run(prepare(request))
        rating = {"model": "fixture", "case_id": "task", "repetition": 1,
                  "review_key": "check-1.2", "score": 0.85, "note": "Meets the tolerance."}
        updated = apply_reviews(report, [rating])
        row = updated["models"][0]["cases"][0]
        self.assertEqual(row["status"], "pass")
        self.assertAlmostEqual(row["score"], 0.8875)
        self.assertEqual(row["grades"][0]["rules"][1]["status"], "pass")
        self.assertEqual(row["grades"][0]["rules"][1]["note"], rating["note"])
        self.assertEqual(report["models"][0]["cases"][0]["status"], "review")

    def test_report_diff_matches_trials_and_flags_regression(self):
        config = demo()
        old = run(prepare(config))
        config["models"][0]["responses"]["What is 17 + 25? Reply with just the number."] = "0"
        new = run(prepare(config))
        result = diff_reports(old, new)
        self.assertTrue(result["same_benchmark"])
        self.assertEqual(result["regressions"], 1)
        self.assertEqual(result["models"][1]["trials"][0]["case_id"], "addition")
        self.assertIn("latency_ms,input_tokens,output_tokens", csv_report(new).splitlines()[0])


class EvaluatorTests(unittest.TestCase):
    def test_json_subset_and_optional_extraction(self):
        examples = [
            ({"method": "json_subset", "expected": {"items": [{"count": 2}]}},
             '{"items":[{"count":2,"unit":"boxes"}],"ready":true}', "pass"),
            ({"method": "json_subset", "expected": {"items": [{"count": 1}]}},
             '{"items":[{"count":true}]}', "fail"),
            ({"method": "numeric", "expected": 42, "extract": "last_number"}, "After the 10% discount, it is $42.", "pass"),
            ({"method": "numeric", "expected": 1250.5, "extract": "last_number"}, "Total is $1,250.50.", "pass"),
            ({"method": "numeric", "expected": 42}, "Answer: $42", "fail"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "Answer: B. 23", "pass"),
            ({"method": "choice", "expected": "B"}, "**B**", "pass"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "**B.** 23", "pass"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "**Answer:** B", "pass"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "**Answer: B**", "pass"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "**B. 23**", "pass"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "__Choice:__ __(B)__", "pass"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "Choice: B because it is correct", "pass"),
            ({"method": "choice", "expected": "B", "extract": "prefix"}, "B\nHere is why.", "pass"),
            ({"method": "choice", "expected": "I", "extract": "prefix"}, "I think the answer is B", "fail"),
            ({"method": "choice", "expected": "A", "extract": "prefix"}, "A banana is yellow", "fail"),
            ({"method": "choice", "expected": "B"}, "Answer: B. 23", "fail"),
        ]
        for rule, answer, status in examples:
            with self.subTest(rule=rule, answer=answer):
                self.assertEqual(evaluate(rule, {"answer": answer}, None, "turn-1")["status"], status)

    def test_judge_retries_malformed_reply_and_receives_reference(self):
        replies = iter(("Please retry", '{"score":0.85,"reason":"Correct"}'))
        calls = []

        def chat(role, messages):
            calls.append((role, json.loads(messages[-1]["content"])))
            return Reply(next(replies), 2)

        grade = evaluate({"method": "judge", "rubric": "Check against the reference", "expected": "42"},
                         {"answer": "42"}, chat, "turn-1")
        self.assertEqual(grade["score"], 0.85)
        self.assertEqual([payload["reference_answer"] for _, payload in calls], ["42", "42"])

class SweepAndCostTests(unittest.TestCase):
    @staticmethod
    def endpoint(alias, input_rate, output_rate):
        return {"id": alias, "provider": "openai-compatible", "model": alias, "base_url": "http://localhost:1234/v1",
                "input_cost_per_1m": input_rate, "output_cost_per_1m": output_rate}

    def test_sweep_overrides_models_and_preserves_case_system_prompts(self):
        request = {"benchmark": {
            "version": 1, "type": "suite", "name": "sweep", "system_prompt": "Suite default.",
            "cases": [
                {"id": "plain", "turns": [{"prompt": "Plain?", "evaluate": {"method": "exact", "expected": "Yes"}}]},
                {"id": "override", "system_prompt": "Case wins.",
                 "turns": [{"prompt": "Case?", "evaluate": {"method": "exact", "expected": "Yes"}}]},
            ],
        }, "models": [self.endpoint("one", 2, 5), self.endpoint("two", 2, 5)],
            "options": {"include_transcripts": False, "sweep": [
                {"id": "cool", "temperature": 0.2, "system_prompt": "Variant override."},
                {"id": "warm", "temperature": 0.8, "system_prompt": ""},
            ]}}
        sent = []

        def fixture(model, messages, _stop):
            sent.append((model.base_id, model.variant["id"], model.config["temperature"], tuple(message["content"] for message in messages)))
            return Reply("Yes", 1, 7, 3)

        with patch.object(Model, "chat", autospec=True, side_effect=fixture):
            report = run(prepare(request))
            request["options"]["sweep"][0]["system_prompt"] = "New variant prompt."
            changed = run(prepare(request))
        self.assertIn(("one", "cool", 0.2, ("Variant override.", "Plain?")), sent)
        self.assertIn(("two", "warm", 0.8, ("Plain?",)), sent)
        self.assertIn(("one", "warm", 0.8, ("Case wins.", "Case?")), sent)
        self.assertEqual([model["base_id"] for model in report["models"]], ["one", "one", "two", "two"])
        self.assertNotIn("Variant override.", json.dumps(report))
        models = {model["id"]: model["base_id"] for model in report["models"]}
        self.assertEqual(len(report["comparisons"]), 2)
        self.assertTrue(all(models[row["baseline"]] == models[row["model"]] for row in report["comparisons"]))
        self.assertEqual(sum(item["variant_changed"] for item in diff_reports(report, changed)["models"]), 2)
        self.assertAlmostEqual(report["cost"]["estimated_usd"], 8 * 29e-6)
        self.assertAlmostEqual(report["cost"]["cost_per_passed_trial_usd"], 29e-6)
        self.assertIn("base_model,variant,estimated_cost_usd,priced_calls,unpriced_calls", csv_report(report).splitlines()[0])

    def test_costs_include_followup_and_judge_usage_and_allow_partial_reports(self):
        request = {"benchmark": {
            "version": 1, "type": "suite", "name": "Costed conversation",
            "cases": [{"id": "chat", "kind": "conversation", "turns": [
                {"prompt": "Begin."}, {"follow_up": "Ask one question.",
                                     "evaluate": {"method": "judge", "rubric": "Check clarity."}},
            ]}],
        }, "models": [self.endpoint("target", 1, 2)], "judge": self.endpoint("judge", 5, 6),
            "follow_up_model": self.endpoint("follow", 3, 4)}

        def fixture(model, _messages, _stop):
            replies = {"judge": '{"score":0.9,"reason":"Clear."}', "follow": "Next?", "target": "Answer"}
            return Reply(replies[model.config["id"]], 1, 4, 2)

        with patch.object(Model, "chat", autospec=True, side_effect=fixture):
            report = run(prepare(request))
        self.assertAlmostEqual(report["cost"]["estimated_usd"], 68e-6)
        self.assertAlmostEqual(report["models"][0]["metrics"]["usage"]["judge"]["cost"]["estimated_usd"], 32e-6)
        priced = call_telemetry(self.endpoint("free-output", 1, 0), Reply("ok", 1, 4, None))
        unpriced = call_telemetry(self.endpoint("unreported-output", 1, 1), Reply("ok", 1, 4, None))
        estimate = cost_summary([priced, unpriced], 1)
        self.assertEqual(estimate["unpriced_calls"], 1)
        self.assertAlmostEqual(estimate["estimated_usd"], 4e-6)
        self.assertIsNone(estimate["cost_per_passed_trial_usd"])


class PairwiseTests(unittest.TestCase):
    def test_manual_preference_maps_side_back_to_model_and_keeps_single_scores_separate(self):
        request = demo(pairwise=True)
        request["options"] = {"concurrency": 1}
        with patch("benchbuilder.pairwise.secrets.randbelow", side_effect=[1, 0]):
            original = run(prepare(request))
        self.assertEqual(original["pairwise"]["matches"][0]["sides"], {"A": "candidate", "B": "reference"})
        self.assertEqual(original["models"][0]["cases"][0]["status"], "ungraded")
        self.assertIsNone(original["models"][0]["metrics"]["accuracy"])
        revised = apply_pairwise_reviews(original, [
            {"match_id": "match-1", "winner": "A", "note": "Better explanation."},
            {"match_id": "match-2", "winner": "tie"},
        ])
        scored = revised["pairwise"]["summary"]["models"]
        self.assertEqual(scored["candidate"]["wins"], 1)
        self.assertEqual(scored["reference"]["losses"], 1)
        self.assertEqual(scored["candidate"]["ties"], 1)
        self.assertEqual(scored["candidate"]["win_rate"], 0.5)
        self.assertGreater(scored["candidate"]["elo"], scored["reference"]["elo"])
        self.assertEqual(original["pairwise"]["summary"]["counts"]["review"], 2)
        self.assertIn("pairwise_opponent,pairwise_status,pairwise_result", csv_report(revised).splitlines()[0])

    def test_judge_receives_anonymous_transcripts_and_can_omit_them_from_report(self):
        request = demo(pairwise=True)
        benchmark = request["benchmark"]
        benchmark["cases"] = benchmark["cases"][:1]
        benchmark["pairwise"]["method"] = "judge"
        prompt = benchmark["cases"][0]["turns"][0]["prompt"]
        first, second = request["models"]
        payload = {"rubric": benchmark["pairwise"]["rubric"],
                   "A": [{"prompt": prompt, "source": "preset", "answer": second["responses"][prompt]}],
                   "B": [{"prompt": prompt, "source": "preset", "answer": first["responses"][prompt]}]}
        request["judge"] = replay("judge", {json.dumps(payload, ensure_ascii=False): '{"winner":"B","reason":"More specific."}'})
        request["options"] = {"include_transcripts": False}
        with patch("benchbuilder.pairwise.secrets.randbelow", return_value=1):
            report = run(prepare(request))
        match = report["pairwise"]["matches"][0]
        self.assertEqual((match["status"], match["winner"], match["reason"]), ("complete", "B", "More specific."))
        self.assertEqual(report["pairwise"]["summary"]["models"]["reference"]["wins"], 1)
        self.assertNotIn("transcript", report["models"][0]["cases"][0])

    def test_pairwise_rejects_one_target_and_preserves_cancellation(self):
        request = demo(pairwise=True)
        with self.assertRaisesRegex(ValidationError, "exactly two"):
            prepare({**request, "models": request["models"][:1]})
        cancelled = threading.Event()
        cancelled.set()
        report = run(prepare(request), cancelled)
        self.assertEqual(report["pairwise"]["summary"]["counts"]["cancelled"], 2)


class RepeatStatisticsTests(unittest.TestCase):
    def test_reliability_uses_only_complete_scored_cases(self):
        rows = [
            {"case_id": id, "status": status, "score": score}
            for id, status, score in [
                ("variable", "pass", 1), ("variable", "fail", 0),
                ("consistent", "pass", 1), ("consistent", "pass", 1),
                ("missing", "pass", 1), ("missing", "error", None),
            ]
        ]
        stats = repeat_reliability(rows, 2)
        self.assertEqual(stats["complete_cases"], 2)
        self.assertEqual(stats["total_cases"], 3)
        self.assertAlmostEqual(stats["mean_score_stddev"], 0.3535533905932738)
        self.assertEqual(stats["pass_at_k"], 1)
        self.assertEqual(stats["pass_all_k"], 0.5)
        self.assertAlmostEqual(stats["pass_at_k_ci95"][1], 1)

    def test_paired_sign_test_counts_cases_not_repetitions(self):
        differences = {f"case-{index}": [0.5, 0.5] for index in range(6)}
        differences.update(tie=[0, 0], incomplete=[-1])
        test = paired_case_test(differences, 2)
        self.assertEqual(test["paired_cases"], 7)
        self.assertEqual(test["non_tied_cases"], 6)
        self.assertEqual(test["p_value"], 0.03125)
        self.assertIsNone(paired_case_test({"tie": [0, 0]}, 2)["p_value"])


class FormulaTests(unittest.TestCase):
    def test_conditional_category_formula_is_lazy(self):
        root = compile_score("clamp(metric('writing', 'accuracy') * 100, 0, 100) if coverage > 0 else 1 / 0", {"writing"})
        self.assertEqual(score(root, {"coverage": 1}, {"writing": {"accuracy": 0.3}}), 30)

    def test_rejects_execution_and_unbounded_math(self):
        for source in ("__import__('os')", "accuracy.__class__", "[x for x in ()]", "metric('unknown', 'accuracy')", "1e101"):
            with self.subTest(source=source), self.assertRaises(ScoreError):
                compile_score(source)
        for source in ("2 ** 100000000", "1 / 0", "(-1) ** 0.5"):
            with self.subTest(source=source), self.assertRaises(ScoreError):
                score(compile_score(source), {}, {})


class ProviderTests(unittest.TestCase):
    @contextmanager
    def response(self, data):
        yield io.BytesIO(json.dumps(data).encode())

    def test_openai_compatible_wire_format_and_usage(self):
        model = Model({"id": "local", "provider": "openai-compatible", "model": "demo", "base_url": "http://localhost:11434/v1",
                       "api_key": "test-credential", "max_tokens": 20})
        payload = {"choices": [{"message": {"content": "hello"}, "finish_reason": "stop"}],
                   "usage": {"prompt_tokens": 5, "completion_tokens": 1}}
        with patch("benchbuilder.providers.build_opener") as factory:
            opener = factory.return_value
            opener.open.return_value = self.response(payload)
            value = model.chat([{"role": "user", "content": "hello?"}], threading.Event())
            request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, "http://localhost:11434/v1/chat/completions")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-credential")
        self.assertEqual(json.loads(request.data)["max_tokens"], 20)
        self.assertEqual((value.text, value.input_tokens, value.output_tokens), ("hello", 5, 1))
        self.assertNotIn("test-credential", str(model.metadata()))

    def test_anthropic_system_prompt_and_retry(self):
        model = Model({"id": "claude", "provider": "anthropic", "model": "demo", "api_key": "fake", "retries": 1})
        payload = {"content": [{"type": "text", "text": "ready"}], "usage": {"input_tokens": 2, "output_tokens": 3}}
        with patch("benchbuilder.providers.build_opener") as factory:
            opener = factory.return_value
            opener.open.side_effect = [HTTPError("https://api.anthropic.com", 429, "", {}, io.BytesIO()), self.response(payload)]
            event = threading.Event()
            with patch.object(event, "wait", return_value=False):
                value = model.chat([{"role": "system", "content": "Be brief."},
                                    {"role": "user", "content": "Status?"}], event)
            request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://api.anthropic.com/v1/messages")
        self.assertEqual(request.get_header("X-api-key"), "fake")
        body = json.loads(request.data)
        self.assertEqual(body["system"], "Be brief.")
        self.assertEqual(body["messages"], [{"role": "user", "content": "Status?"}])
        self.assertEqual(value.attempts, 2)

    def test_provider_error_does_not_echo_response_body(self):
        model = Model({"id": "reject", "provider": "openai", "model": "demo", "api_key": "fake"})
        with patch("benchbuilder.providers.build_opener") as factory:
            factory.return_value.open.side_effect = HTTPError("https://api.openai.com", 401, "", {}, io.BytesIO(b"sensitive body"))
            with self.assertRaisesRegex(ProviderError, "^Provider returned HTTP 401$"):
                model.chat([{"role": "user", "content": "Hi"}], threading.Event())
        with patch("benchbuilder.providers.build_opener") as factory:
            body = b'{"error":{"code":"model_not_found","message":"hidden-value"}}'
            factory.return_value.open.side_effect = HTTPError("https://api.openai.com", 404, "", {}, io.BytesIO(body))
            with self.assertRaisesRegex(ProviderError, r"^Provider returned HTTP 404 \(model_not_found\)$"):
                model.chat([{"role": "user", "content": "Hi"}], threading.Event())


class HttpTests(unittest.TestCase):
    def setUp(self):
        self.server = SimpleNamespace(server_port=3000, jobs=Jobs())

    def http(self, method, path, payload=None, extra="", host="127.0.0.1:3000"):
        body = b"" if payload is None else json.dumps(payload).encode()
        request = (f"{method} {path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\n"
                   f"Content-Length: {len(body)}\r\n{extra}\r\n").encode() + body
        output = io.BytesIO()
        connection = SimpleNamespace(makefile=lambda *_: io.BytesIO(request), sendall=output.write)
        Handler(connection, ("127.0.0.1", 5000), self.server)
        response = output.getvalue()
        headers, output = response.split(b"\r\n\r\n", 1)
        code = int(headers.split(b" ")[1])
        return code, headers, json.loads(output) if b"Content-Type: application/json" in headers else output

    def test_routes_run_replay_and_serve_assets(self):
        code, _, index = self.http("GET", "/")
        self.assertEqual(code, 200)
        self.assertIn(b"BenchBuilder", index)
        code, _, schema = self.http("GET", "/v1")
        self.assertEqual(code, 200)
        self.assertEqual(schema["benchmark_types"], ["suite"])
        self.assertIn("mixed", schema["legacy_benchmark_types"])
        code, _, state = self.http("POST", "/v1/runs", demo())
        self.assertEqual(code, 202)
        prefix = "/v1/runs/" + state["id"]
        for _ in range(30):
            _, _, state = self.http("GET", prefix)
            if state["status"] not in ("queued", "running"):
                break
            time.sleep(0.01)
        self.assertEqual(state["status"], "completed")
        self.assertEqual(state["completed"], sum(model["completed"] for model in state["models"]))
        self.assertEqual([(model["id"], model["passed"], model["failed"]) for model in state["models"]],
                         [("reference", 4, 0), ("candidate", 2, 2)])
        code, _, report = self.http("GET", prefix + "/report")
        self.assertEqual(code, 200)
        self.assertEqual(report["models"][0]["metrics"]["accuracy"], 1)
        code, headers, csv = self.http("GET", prefix + "/report.csv")
        self.assertEqual(code, 200)
        self.assertIn(b"Content-Type: text/csv", headers)
        self.assertIn(b"reference,addition", csv)

    def test_rejects_untrusted_origin_and_host(self):
        self.assertEqual(self.http("POST", "/v1/runs", demo(), "Origin: https://other.example\r\n")[0], 403)
        self.assertEqual(self.http("GET", "/v1", host="different.example")[0], 403)

    def test_csv_import_route(self):
        status, _, result = self.http("POST", "/v1/benchmarks/import-csv", {"name": "Import", "csv": "prompt,expected\nHello?,Hi\n"})
        self.assertEqual(status, 200)
        self.assertEqual(result["cases"][0]["turns"][0]["evaluate"]["expected"], "Hi")

    def test_saved_report_review_and_diff_routes(self):
        data = template("questions")
        data["cases"] = [data["cases"][-1]]
        case = data["cases"][0]
        before = run(prepare({"benchmark": data,
                              "models": [replay("reader", {case["turns"][0]["prompt"]: "An explanation."})]}))
        response, _, after = self.http("POST", "/v1/reports/reviews", {
            "report": before, "ratings": [{"model": "reader", "case_id": case["id"],
                                           "repetition": 1, "review_key": "turn-1", "score": 1}],
        })
        self.assertEqual(response, 200)
        self.assertEqual(after["models"][0]["cases"][0]["status"], "pass")
        response, headers, data = self.http("POST", "/v1/reports/export.csv", {"report": after})
        self.assertEqual(response, 200)
        self.assertIn(b"Content-Type: text/csv", headers)
        self.assertIn(b"reader,explain,writing,1,pass,1.0", data)
        response, _, diff = self.http("POST", "/v1/reports/diff", {"baseline": after, "candidate": before})
        self.assertEqual(response, 200)
        self.assertEqual(diff["regressions"], 1)
        response, _, error = self.http("POST", "/v1/reports/diff",
                                       {"baseline": {"report_version": 1}, "candidate": before})
        self.assertEqual(response, 422)
        self.assertIn("invalid structure", error["error"])


class CliTests(unittest.TestCase):
    def test_demo_stdout_is_json(self):
        completed = subprocess.run([sys.executable, "-m", "benchbuilder", "demo"], capture_output=True, check=True)
        self.assertEqual(json.loads(completed.stdout)["models"][0]["metrics"]["accuracy"], 1)


if __name__ == "__main__":
    unittest.main()
