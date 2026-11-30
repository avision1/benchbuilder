import copy
import io
import json
import subprocess
import sys
import threading
import time
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

from benchbuilder.library import csv_report, demo, questions_from_csv, template
from benchbuilder.providers import Model, ProviderError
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
        self.assertEqual(data["type"], "categorized")
        self.assertEqual(turn["evaluate"]["expected"], "B")
        prompt = prompt_with_choices(turn, turn["prompt"])
        result = run(prepare({"benchmark": data, "models": [replay("model", {prompt: "(b)"})]}))
        self.assertEqual(result["models"][0]["metrics"]["accuracy"], 1)
        with self.assertRaisesRegex(ValidationError, "column count"):
            questions_from_csv("prompt,expected\nIncomplete\n", "CSV")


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
        self.assertIn("mixed", schema["benchmark_types"])
        code, _, state = self.http("POST", "/v1/runs", demo())
        self.assertEqual(code, 202)
        prefix = "/v1/runs/" + state["id"]
        for _ in range(30):
            _, _, state = self.http("GET", prefix)
            if state["status"] not in ("queued", "running"):
                break
            time.sleep(0.01)
        self.assertEqual(state["status"], "completed")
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


class CliTests(unittest.TestCase):
    def test_demo_stdout_is_json(self):
        completed = subprocess.run([sys.executable, "-m", "benchbuilder", "demo"], capture_output=True, check=True)
        self.assertEqual(json.loads(completed.stdout)["models"][0]["metrics"]["accuracy"], 1)


if __name__ == "__main__":
    unittest.main()
