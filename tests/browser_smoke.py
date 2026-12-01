"""Exercise the browser and real loopback HTTP with a local model fixture."""

import json
import os
import threading
import time
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from playwright.sync_api import expect, sync_playwright

from benchbuilder.runner import prompt_with_choices
from benchbuilder.server import create_server


slow_started = threading.Event()


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        assert self.headers["Authorization"] == "Bearer local-test-key"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = body["messages"]
        prompt = messages[-1]["content"]
        if body["model"] == "judge":
            assert len(json.loads(prompt)["transcript"]) == 2
            answer = '{"score":0.9,"reason":"Matches the objective."}'
        elif body["model"] == "follow":
            assert json.loads(prompt)["transcript"][0]["answer"] == "Mars"
            answer = "What color is Mars?"
        elif prompt == "What color is Mars?":
            assert messages[-2] == {"role": "assistant", "content": "Mars"}
            answer = "Red."
        elif prompt == "Planet?":
            answer = "Mars"
        elif prompt == "Reply with OK.":
            assert 1 <= body["max_tokens"] <= 16
            answer = "OK"
        elif prompt == "Choose the format.":
            if body["temperature"] == 0.2:
                assert messages[0] == {"role": "system", "content": "Use the formal format."}
                answer = "Formal"
            else:
                assert body["temperature"] == 0.8 and len(messages) == 1
                answer = "Casual"
        elif prompt == "Slow?":
            slow_started.set()
            time.sleep(0.55)
            answer = "Done"
        else:
            answer = {"What is 2 + 2?": "4", "Explain 2 + 2.": "Two pairs make four.", "What is 3 + 2?": "5"}[prompt]
        data = json.dumps({"choices": [{"message": {"content": answer}, "finish_reason": "stop"}],
                           "usage": {"prompt_tokens": 7, "completion_tokens": 3}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@contextmanager
def serving(server):
    with server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def button(page, label):
    return page.get_by_role("button", name=label, exact=True)


def connect(model_url, provider):
    return {"id": provider, "provider": "openai-compatible", "base_url": model_url + "/v1",
            "model": provider, "api_key": "local-test-key", "retries": 0}


def job_report(request, base, payload):
    response = request.post(base + "/v1/runs", data=payload)
    assert response.status == 202, response.text()
    url = base + "/v1/runs/" + response.json()["id"]
    for _ in range(160):
        state = request.get(url).json()
        if state["status"] == "failed":
            raise AssertionError(state)
        if state["status"] in ("completed", "cancelled"):
            return request.get(url + "/report").json()
        time.sleep(0.025)
    raise AssertionError("Run did not finish")



class BrowserSmoke(unittest.TestCase):
    def test_sweep_authoring_and_cost_export(self):
        with (
            serving(ThreadingHTTPServer(("127.0.0.1", 0), Fixture)) as model_url,
            serving(create_server(0)) as base,
            sync_playwright() as p,
        ):
            browser = p.chromium.launch(executable_path=os.environ.get("CHROME_BIN"))
            page = browser.new_page(viewport={"width": 1250, "height": 880})
            page.goto(base)
            expect(page.locator(".type-tile")).to_have_count(5)
            page.locator("#system").fill("Use the default format.")
            button(page, "+ Add case").click()
            editor = page.locator("#editor")
            editor.get_by_label("Prompt", exact=True).fill("Choose the format.")
            editor.get_by_label("Expected answer").fill("Formal")
            button(page, "Save changes").click()
            expect(page.locator("#case-count")).to_have_text("1")

            button(page, "+ Add model").click()
            editor.get_by_label("Model alias").fill("local")
            editor.get_by_label("Provider", exact=True).select_option("openai-compatible")
            editor.get_by_label("Provider model name").fill("target")
            editor.get_by_label("API base URL").fill(model_url + "/v1")
            editor.get_by_label("API key", exact=True).fill("local-test-key")
            button(page, "Advanced settings").click()
            editor.get_by_label("Input price (USD per 1M tokens)").fill("2")
            editor.get_by_label("Output price (USD per 1M tokens)").fill("5")
            button(page, "Save changes").click()
            expect(editor).not_to_be_visible()

            button(page, "Configure sweep").click()
            for index, (id, temperature, prompt) in enumerate([
                ("formal", "0.2", "Use the formal format."), ("no-system", "0.8", ""),
            ]):
                button(page, "+ Add variant").click()
                variant = editor.locator(".case-turn").nth(index)
                variant.get_by_label("Variant ID").fill(id)
                variant.get_by_label("Temperature override").fill(temperature)
                variant.get_by_label("Override suite system prompt").check()
                variant.get_by_label("System prompt override").fill(prompt)
            button(page, "Save sweep").click()
            expect(page.get_by_text("2 variants", exact=True)).to_be_visible()
            button(page, "Run benchmark").click()
            expect(page.get_by_role("heading", name="Variant comparison")).to_be_visible()
            expect(page.get_by_role("heading", name="Estimated cost")).to_be_visible()
            expect(page.get_by_role("heading", name="local · formal", exact=True)).to_be_visible()
            expect(page.get_by_role("heading", name="local · no-system", exact=True)).to_be_visible()
            with page.expect_download() as download:
                page.get_by_role("link", name="Download JSON").click()
            report = json.loads(download.value.path().read_bytes())
            self.assertEqual([model["metrics"]["passed"] for model in report["models"]], [1, 0])
            self.assertAlmostEqual(report["cost"]["estimated_usd"], 58e-6)
            self.assertAlmostEqual(report["cost"]["cost_per_passed_trial_usd"], 58e-6)
            with page.expect_download() as download:
                page.get_by_role("link", name="Download CSV").click()
            self.assertIn("base_model,variant,estimated_cost_usd", download.value.path().read_text())
            browser.close()

    def test_pairwise_demo_can_be_reviewed_live_and_after_reopening(self):
        with serving(create_server(0)) as base, sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get("CHROME_BIN"))
            page = browser.new_page(viewport={"width": 1250, "height": 880})
            page.set_default_timeout(8000)
            page.on("dialog", lambda dialog: dialog.accept())
            page.goto(base)
            expect(page.locator(".type-tile")).to_have_count(5)
            page.get_by_label("Pairwise A/B grading").select_option("judge")
            expect(page.get_by_text("Judge model", exact=True)).to_be_visible()
            page.get_by_label("Pairwise A/B grading").select_option("manual")
            page.get_by_label("Comparison rubric").fill("Compare factual accuracy and clarity.")
            button(page, "+ Add case").click()
            editor = page.locator("#editor")
            editor.get_by_label("Prompt", exact=True).fill("Summarize photosynthesis.")
            expect(editor.get_by_label("Evaluation method")).to_have_value("")
            button(page, "Save changes").click()
            expect(page.locator("#case-count")).to_have_text("1")
            button(page, "Load A/B demo").click()
            expect(page.get_by_label("Pairwise A/B grading")).to_have_value("manual")
            expect(page.get_by_label("Comparison rubric")).to_be_visible()
            button(page, "Run benchmark").click()
            expect(page.get_by_role("heading", name="Pairwise A/B")).to_be_visible()
            button(page, "Review A/B (2)").click()
            reviewer = page.get_by_role("dialog", name="Blind A/B review")
            expect(reviewer.get_by_role("heading", name="Reply A")).to_be_visible()
            expect(reviewer.get_by_role("heading", name="Reply B")).to_be_visible()
            expect(reviewer.get_by_text("reference", exact=True)).to_have_count(0)
            expect(reviewer.get_by_text("candidate", exact=True)).to_have_count(0)
            reviewer.get_by_label("A/B review note").fill("More useful phrasing.")
            reviewer.get_by_role("button", name="A wins").click()
            expect(reviewer.get_by_text("1 pending A/B decision", exact=True)).to_be_visible()
            button(page, "Close A/B review").click()
            with page.expect_download() as download:
                page.get_by_role("link", name="Download JSON").click()
            partial = download.value.path().read_bytes()
            partial_json = json.loads(partial)
            decision = partial_json["pairwise"]["matches"][0]
            self.assertEqual(decision["status"], "complete")
            self.assertEqual(decision["note"], "More useful phrasing.")
            page.locator("#report-file").set_input_files({
                "name": "pairwise.report.json", "mimeType": "application/json", "buffer": partial,
            })
            button(page, "Review A/B (1)").click()
            reviewer.get_by_role("button", name="Tie", exact=True).click()
            expect(reviewer.get_by_text("0 pending A/B decisions", exact=True)).to_be_visible()
            button(page, "Close A/B review").click()
            with page.expect_download() as download:
                button(page, "Download CSV").click()
            csv_text = download.value.path().read_text()
            self.assertIn("pairwise_opponent,pairwise_status,pairwise_result", csv_text)
            self.assertIn(",complete,tie", csv_text)
            browser.close()

    def test_author_choices_and_task_checkpoints(self):
        with serving(create_server(0)) as base, sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get("CHROME_BIN"))
            page = browser.new_page(viewport={"width": 390, "height": 844})
            page.set_default_timeout(8000)
            page.on("dialog", lambda dialog: dialog.accept())
            page.goto(base)
            button(page, "Mixed suite Combine case types").click()
            expect(page.get_by_label("Benchmark name")).to_have_value("Model readiness")
            expect(page.locator(".formula")).to_have_count(1)
            button(page, "New suite").click()
            button(page, "+ Add case").click()
            editor = page.locator("#editor")
            editor.get_by_label("Prompt", exact=True).fill("Which option is even?")
            editor.get_by_label("Evaluation method").select_option("choice")
            editor.get_by_label("Choice A", exact=True).fill("3")
            editor.get_by_label("Choice B", exact=True).fill("4")
            button(page, "+ Add option").click()
            editor.get_by_label("Choice C", exact=True).fill("5")
            editor.get_by_label("Correct choice").select_option("B")
            button(page, "Save changes").click()
            expect(editor).not_to_be_visible()

            button(page, "+ Add case").click()
            editor.get_by_label("Case type").select_option("task")
            editor.get_by_label("Prompt", exact=True).fill("Return the measured value.")
            editor.get_by_label("Weight").fill("1.5")
            button(page, "+ Add checkpoint").click()
            first = editor.locator(".checkpoint-editor .case-turn").first
            first.get_by_label("Checkpoint name").fill("Within tolerance")
            first.get_by_label("Evaluation method").select_option("numeric")
            first.get_by_label("Expected number").fill("2.5")
            first.get_by_label("Absolute tolerance").fill("0.02")
            button(page, "+ Add checkpoint").click()
            second = editor.locator(".checkpoint-editor .case-turn").nth(1)
            second.get_by_label("Checkpoint name").fill("Value appears in transcript")
            second.get_by_label("Check against").select_option("transcript")
            second.get_by_label("Expected answer").fill("2.51")
            button(page, "+ Add checkpoint").click()
            button(page, "Remove checkpoint 3").click()
            assert editor.evaluate("node => node.scrollWidth <= node.clientWidth")
            button(page, "Save changes").click()
            expect(editor).not_to_be_visible()

            with page.expect_download() as download:
                button(page, "Export benchmark").click()
            definition = json.loads(download.value.path().read_bytes())
            choice_case, task_case = definition["cases"][-2:]
            turn = choice_case["turns"][0]
            assert turn["choices"] == {"A": "3", "B": "4", "C": "5"}
            assert turn["evaluate"] == {"method": "choice", "expected": "B"}
            assert task_case["weight"] == 1.5
            assert task_case["checks"][0]["evaluate"] == {"method": "numeric", "expected": 2.5, "tolerance": 0.02}
            assert len(task_case["checks"]) == 2
            assert task_case["checks"][1]["target"] == "transcript"

            report = job_report(page.request, base, {
                "benchmark": {"version": 1, "name": "New cases", "type": "mixed", "cases": [choice_case, task_case]},
                "models": [{"id": "fixture", "provider": "replay", "responses": {
                    prompt_with_choices(turn, turn["prompt"]): "B", "Return the measured value.": "2.51",
                }}],
            })
            assert [row["status"] for row in report["models"][0]["cases"]] == ["pass", "pass"]

            count = len(definition["cases"])
            button(page, "Multi-round Evaluate context across turns").click()
            expect(page.locator("#case-count")).to_have_text(str(count + 2))
            page.get_by_label("Search cases").fill("Which option is even?")
            expect(page.locator(".case-row")).to_have_count(1)
            button(page, f"Duplicate {choice_case['id']}").click()
            expect(page.locator(".case-row")).to_have_count(2)
            duplicate = f"{choice_case['id']}-2"
            expect(button(page, f"Move {duplicate} up")).to_be_disabled()
            expect(page.get_by_text("Clear the filters to reorder cases.")).to_be_visible()
            page.get_by_label("Search cases").clear()
            button(page, f"Move {duplicate} up").click()
            expect(page.locator(".case-row").first.get_by_role("button", name=f"Edit {duplicate}", exact=True)).to_be_visible()
            button(page, f"Edit {duplicate}").click()
            editor.get_by_label("Evaluation method", exact=True).select_option("any")
            editor.get_by_label("Expected answer", exact=True).fill("B")
            button(page, "+ Add expected text").click()
            editor.get_by_label("Expected text 2", exact=True).fill("Option B")
            button(page, "+ Add sub-rule").click()
            editor.get_by_label("Sub-rule method").nth(1).select_option("choice")
            editor.get_by_label("Correct choice").select_option("B")
            button(page, "Save changes").click()
            expect(editor).not_to_be_visible()
            page.get_by_label("Benchmark name").fill("Restored suite")
            page.reload()
            expect(page.get_by_label("Benchmark name")).to_have_value("Restored suite")
            expect(page.locator("#case-count")).to_have_text(str(count + 3))
            browser.close()

    def test_builder_and_live_http(self):
        with (
            serving(ThreadingHTTPServer(("127.0.0.1", 0), Fixture)) as model_url,
            serving(create_server(0)) as base,
            sync_playwright() as p,
        ):
            browser = p.chromium.launch(executable_path=os.environ.get("CHROME_BIN"))
            context = browser.new_context(viewport={"width": 1440, "height": 1000})
            page = context.new_page()
            page.set_default_timeout(8000)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("dialog", lambda dialog: dialog.accept())
            page.goto(base)
            expect(page.get_by_role("heading", name="Benchmark builder")).to_be_visible()
            expect(page.locator(".type-tile")).to_have_count(5)
            button(page, "Load offline demo").click()
            page.get_by_label("Repeats").fill("2")
            button(page, "Run benchmark").click()
            expect(page.get_by_role("heading", name="Repeat reliability")).to_be_visible()
            expect(page.get_by_role("heading", name="Model comparison")).to_be_visible()
            expect(page.get_by_text("43.75", exact=True)).to_be_visible()
            with page.expect_download() as download:
                page.get_by_role("link", name="Download JSON").click()
            report = json.loads(download.value.path().read_bytes())
            assert report["models"][0]["metrics"]["accuracy"] == 1
            with page.expect_download() as download:
                page.get_by_role("link", name="Download CSV").click()
            assert "candidate,addition" in download.value.path().read_text()
            button(page, "addition · Trial 1").click()
            matrix = page.locator(".matrix-inspection")
            expect(matrix.get_by_role("heading", name="reference")).to_be_visible()
            expect(matrix.get_by_role("heading", name="candidate")).to_be_visible()
            page.get_by_label("Disagreements only").check()
            expect(button(page, "prime · Trial 1")).to_have_count(0)
            expect(button(page, "addition · Trial 1")).to_be_visible()
            expect(page.locator(".matrix-status.fail").first).to_be_visible()
            page.locator("#report-file").set_input_files({
                "name": "earlier.report.json", "mimeType": "application/json", "buffer": json.dumps(report).encode(),
            })
            expect(page.get_by_text("Saved report loaded.")).to_be_visible()
            button(page, "Compare two reports").click()
            editor = page.locator("#editor")
            editor.get_by_label("Baseline report").set_input_files({
                "name": "baseline.json", "mimeType": "application/json", "buffer": json.dumps(report).encode(),
            })
            regressed = json.loads(json.dumps(report))
            regressed["models"][0]["cases"][0].update(status="fail", score=0)
            regressed["models"][0]["metrics"].update(accuracy=0.75, errors=1, p95_latency_ms=100)
            editor.get_by_label("Candidate report").set_input_files({
                "name": "candidate.json", "mimeType": "application/json", "buffer": json.dumps(regressed).encode(),
            })
            button(page, "Compare reports").click()
            expect(page.get_by_text("1 regression", exact=True)).to_be_visible()
            expect(page.locator("#report-diff").get_by_text("75.0%", exact=True)).to_be_visible()
            expect(page.locator("#report-diff .diff-bad").get_by_text("-25.0 pp", exact=True)).to_be_visible()
            expect(page.locator("#report-diff .diff-bad").get_by_text("+1", exact=True)).to_be_visible()
            expect(page.locator("#report-diff").get_by_text("100.0 ms", exact=True)).to_be_visible()
            button(page, "Close comparison").click()

            button(page, "Builder").click()
            button(page, "Question list Independent prompts").click()
            page.locator("#upload").set_input_files({
                "name": "Arithmetic.csv", "mimeType": "text/csv",
                "buffer": b"prompt,expected,method,category\nWhat is 2 + 2?,4,numeric,arithmetic\nExplain 2 + 2.,Explain why two pairs make four.,manual,explanation\n",
            })
            expect(page.get_by_label("Benchmark name")).to_have_value("Arithmetic")
            button(page, "+ Add case").click()
            editor = page.locator("#editor")
            expect(editor).to_be_visible()
            editor.get_by_label("Prompt", exact=True).fill("What is 3 + 2?")
            editor.get_by_label("Evaluation method").select_option("numeric")
            editor.get_by_label("Expected number").fill("5")
            button(page, "Save changes").click()
            expect(editor).not_to_be_visible()
            expect(page.locator("#case-count")).to_have_text("3")
            button(page, "+ Add formula").click()
            page.locator(".formula").get_by_label("Name").fill("coverage_score")
            page.locator(".formula").get_by_label("Expression").fill("100 * weighted_score if coverage == 1 else 0")
            with page.expect_download() as download:
                button(page, "Export benchmark").click()
            definition = json.loads(download.value.path().read_bytes())
            assert definition["cases"][2]["turns"][0]["evaluate"]["expected"] == 5
            assert "coverage_score" in definition["scores"]
            page.locator("#upload").set_input_files({
                "name": "Arithmetic.json",
                "mimeType": "application/json",
                "buffer": json.dumps({**definition, "name": "Imported arithmetic"}).encode(),
            })
            expect(page.get_by_label("Benchmark name")).to_have_value("Imported arithmetic")

            button(page, "Remove model reference").click()
            button(page, "Remove model candidate").click()
            button(page, "+ Add model").click()
            editor.get_by_label("Model alias").fill("local-fixture")
            editor.get_by_label("Provider preset").select_option(label="Gemini")
            expect(editor.get_by_label("API key environment variable")).to_have_attribute("placeholder", "GEMINI_API_KEY")
            editor.get_by_label("Provider preset").select_option(label="Ollama")
            expect(editor.get_by_label("Provider", exact=True)).to_have_value("openai-compatible")
            expect(editor.get_by_label("API base URL")).to_have_value("http://localhost:11434/v1")
            editor.get_by_label("Provider model name").fill("target")
            editor.get_by_label("API base URL").fill(model_url + "/v1")
            editor.get_by_label("API key", exact=True).fill("local-test-key")
            button(page, "Test model").click()
            expect(editor.get_by_text("Connection OK", exact=False)).to_be_visible()
            button(page, "Save changes").click()
            expect(editor).not_to_be_visible()
            expect(page.get_by_text("Session key", exact=True)).to_be_visible()
            assert "local-test-key" not in page.evaluate("localStorage.getItem('benchbuilder.draft.v1') || ''")
            profile_page = context.new_page()
            profile_page.goto(base)
            expect(profile_page.get_by_text("No key", exact=True)).to_be_visible()
            button(profile_page, "Edit model local-fixture").click()
            expect(profile_page.get_by_label("API base URL")).to_have_value(model_url + "/v1")
            expect(profile_page.get_by_label("API key", exact=True)).to_have_value("")
            profile_page.close()
            page.get_by_label("Repeats").fill("1")
            button(page, "Run benchmark").click()
            expect(page.get_by_role("heading", name="local-fixture case results")).to_be_visible()
            with page.expect_download() as download:
                page.get_by_role("link", name="Download JSON").click()
            pending = download.value.path().read_bytes()
            page.get_by_text("case-2 · explanation · Trial 1 ·", exact=False).click()
            page.get_by_label("Manual score").fill("1")
            page.get_by_label("Review note").fill("The explanation is correct.")
            button(page, "Save rating").click()
            expect(page.get_by_text("Rating saved and scores recalculated.")).to_be_visible()
            expect(page.get_by_text("Review note: The explanation is correct.", exact=True)).to_be_visible()
            expect(page.get_by_text("100.00", exact=True)).to_be_visible()
            with page.expect_download() as download:
                page.get_by_role("link", name="Download JSON").click()
            report_text = download.value.path().read_text()
            assert "local-test-key" not in report_text
            assert json.loads(report_text)["models"][0]["metrics"]["usage"]["target"]["input_tokens"] == 21

            saved = json.loads(pending)
            second_model = json.loads(report_text)["models"][0]
            second_model["id"] = "second-model"
            saved["models"].append(second_model)
            page.locator("#report-file").set_input_files({
                "name": "pending.report.json", "mimeType": "application/json", "buffer": json.dumps(saved).encode(),
            })
            page.get_by_label("Disagreements only").check()
            button(page, "case-2 · Trial 1").click()
            button(page, "Review pending (1)").click()
            queue = page.get_by_role("dialog", name="Human review queue")
            queue.get_by_label("Hide model aliases").check()
            expect(queue.get_by_role("heading", name="case-2 · Trial 1", exact=True)).to_be_visible()
            queue.get_by_label("Queue review note").fill("Scored after reopening the report.")
            queue.get_by_role("button", name="Pass (1)", exact=True).focus()
            page.keyboard.press("1")
            expect(queue.get_by_text("0 pending ratings", exact=True)).to_be_visible()
            button(page, "Close queue").click()
            expect(page.get_by_label("Disagreements only")).to_be_checked()
            expect(page.locator(".matrix-inspection").get_by_role("heading", name="case-2 · Trial 1", exact=True)).to_be_visible()
            expect(button(page, "case-2 · Trial 1")).to_have_count(0)
            with page.expect_download() as download:
                button(page, "Download JSON").click()
            revised = json.loads(download.value.path().read_bytes())
            assert revised["models"][0]["cases"][1]["grades"][0]["note"] == "Scored after reopening the report."

            unseen = json.loads(pending)
            another = json.loads(pending)["models"][0]
            another["id"] = "other-model"
            another["cases"][1]["case_id"] = "other-answer"
            another["cases"][1]["grades"][0]["pass_threshold"] = 0.75
            unseen["models"].append(another)
            page.locator("#report-file").set_input_files({
                "name": "unseen.report.json", "mimeType": "application/json", "buffer": json.dumps(unseen).encode(),
            })
            page.evaluate("Math.random = () => 0")
            button(page, "Review pending (2)").click()
            expect(queue.get_by_role("heading", name="other-answer · Trial 1", exact=True)).to_be_visible()
            expect(queue.get_by_text("Pass threshold: 75.0%", exact=True)).to_be_visible()
            queue.get_by_role("button", name="Skip (S)", exact=True).click()
            expect(queue.get_by_role("heading", name="case-2 · Trial 1", exact=True)).to_be_visible()
            queue.get_by_role("button", name="Skip (S)", exact=True).click()
            queue.get_by_label("Custom score").fill("0.85")
            queue.get_by_label("Custom score").press("Enter")
            expect(queue.get_by_text("1 pending rating", exact=True)).to_be_visible()
            button(page, "Close queue").click()
            with page.expect_download() as download:
                button(page, "Download CSV").click()
            csv_text = download.value.path().read_text()
            assert "other-model,other-answer,explanation,1,pass,0.85" in csv_text

            request = page.request
            payload = {"benchmark": {
                "version": 1, "name": "Live conversation", "type": "conversation",
                "cases": [{"id": "planet", "turns": [
                    {"prompt": "Planet?"}, {"follow_up": "Ask about the planet's appearance.",
                                            "evaluate": {"method": "judge", "rubric": "Correctly describes the planet."}},
                ]}],
            }, "models": [connect(model_url, "target")], "follow_up_model": connect(model_url, "follow"), "judge": connect(model_url, "judge")}
            report = job_report(request, base, payload)
            row = report["models"][0]["cases"][0]
            assert row["score"] == 0.9 and row["transcript"][1]["source"] == "generated"
            assert [call["role"] for call in row["calls"]] == ["target", "follow_up", "target", "judge"]

            payload = {"benchmark": {"version": 1, "name": "Cancel", "type": "questions",
                                     "cases": [{"id": "slow", "turns": [{"prompt": "Slow?", "evaluate": {"method": "exact", "expected": "Done"}}]}]},
                       "models": [connect(model_url, "target")], "options": {"repetitions": 4, "concurrency": 1}}
            response = request.post(base + "/v1/runs", data=payload)
            assert response.status == 202, response.text()
            assert slow_started.wait(3)
            url = base + "/v1/runs/" + response.json()["id"]
            assert request.delete(url).status == 202
            for _ in range(120):
                if request.get(url).json()["status"] == "cancelled":
                    break
                time.sleep(0.025)
            report = request.get(url + "/report").json()
            assert report["models"][0]["metrics"]["cancelled"] == 3, report

            page.set_viewport_size({"width": 390, "height": 844})
            button(page, "Builder").click()
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            button(page, "Results").click()
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            assert not errors, errors
            browser.close()
