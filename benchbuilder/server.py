"""Localhost HTTP API and static authoring interface."""

import json
import logging
import re
import secrets
import threading
from collections import OrderedDict
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files

from .library import csv_report, demo, questions_from_csv, template
from .providers import PROVIDERS, Model, ProviderError, validate_model
from .pairwise import apply_pairwise_reviews
from .report_diff import diff_reports
from .runner import apply_reviews, prepare, run
from .schema import KINDS, METHODS, ValidationError, compile_benchmark, obj, require, strict_json, summarize_requirements
from .scoring import METRICS

MAX_BODY = 8 * 1024 * 1024
MAX_REPORT_BODY = 65 * 1024 * 1024
ROUTE = re.compile(r"/v1/runs/([a-f0-9]{24})(/report(?:\.csv)?|/reviews|/pairwise-reviews)?\Z")
ASSETS = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css")}
ASSETS.update({f"/{name}.js": (f"{name}.js", "text/javascript")
               for name in ("app", "api", "ui", "builder", "results", "review")})


class Job:
    def __init__(self):
        self.id = secrets.token_hex(12)
        self.cancelled = threading.Event()
        self.lock = threading.RLock()
        self.state = {"id": self.id, "status": "queued", "completed": 0, "total": 0}
        self.report = None

    def start(self, plan):
        benchmark, _, targets, _, options = plan
        per_model = len(benchmark["cases"]) * options.get("repetitions", 1)
        models = {target.config["id"]: {"id": target.config["id"], "completed": 0, "total": per_model,
                                       "passed": 0, "failed": 0, "errors": 0, "pending_review": 0, "cancelled": 0, "ungraded": 0}
                  for target in targets}
        for target in targets:
            if target.variant is not None:
                models[target.config["id"]].update(base_id=target.base_id, variant={"id": target.variant["id"]})
        self.state.update(total=per_model * len(models), models=list(models.values()))
        if "pairwise" in benchmark:
            self.state["total"] += per_model
            self.state["pairwise"] = {"completed": 0, "total": per_model, "complete": 0,
                                      "review": 0, "error": 0, "cancelled": 0, "unavailable": 0}

        def worker():
            def on_trial(alias, status):
                counter = {"pass": "passed", "fail": "failed", "error": "errors",
                           "review": "pending_review", "cancelled": "cancelled", "ungraded": "ungraded"}[status]
                with self.lock:
                    self.state["completed"] += 1
                    models[alias]["completed"] += 1
                    models[alias][counter] += 1

            def on_match(status):
                with self.lock:
                    self.state["completed"] += 1
                    self.state["pairwise"]["completed"] += 1
                    self.state["pairwise"][status] += 1

            with self.lock:
                self.state["status"] = "running"
            try:
                report = run(plan, self.cancelled, on_trial=on_trial, on_match=on_match)
                with self.lock:
                    self.report = report
                    cancelled_trials = any(model["metrics"]["cancelled"] for model in report["models"])
                    cancelled_matches = self.state.get("pairwise", {}).get("cancelled", 0)
                    self.state["status"] = "cancelled" if cancelled_trials or cancelled_matches else "completed"
            except Exception:
                logging.error("Benchmark worker failed (%s)", self.id)
                with self.lock:
                    self.state.update(status="failed", error="Internal benchmark worker failure")

        threading.Thread(target=worker, daemon=True, name=f"run-{self.id}").start()


class Jobs:
    def __init__(self):
        self.lock = threading.Lock()
        self.jobs = OrderedDict()

    def create(self, plan):
        with self.lock:
            active = sum(job.state["status"] in ("queued", "running") for job in self.jobs.values())
            if active >= 2:
                return None
            if len(self.jobs) >= 10:
                first = next(key for key, job in self.jobs.items() if job.state["status"] not in ("queued", "running"))
                del self.jobs[first]
            job = Job()
            self.jobs[job.id] = job
            job.start(plan)
            return job

    def get(self, key):
        with self.lock:
            return self.jobs.get(key)


class Handler(BaseHTTPRequestHandler):
    server_version = "BenchBuilder"
    sys_version = ""

    def log_message(self, *_):
        pass

    def address_is_valid(self):
        return self.headers.get("Host") in {
            f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"
        }

    def respond(self, status, value, mime="application/json", filename=None):
        if mime == "application/json":
            data = json.dumps(value, ensure_ascii=True, allow_nan=False).encode()
        else:
            data = value if isinstance(value, bytes) else value.encode()
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(data)

    def body(self, limit=MAX_BODY):
        length = self.headers.get("Content-Length", "")
        if not length.isascii() or not length.isdecimal() or len(length) > 10:
            raise HttpError(411, "A valid Content-Length is required")
        if not 0 < int(length) <= limit:
            raise HttpError(413, f"Expected a JSON request body of at most {limit // (1024 * 1024)} MiB")
        if self.headers.get_content_type() != "application/json":
            raise HttpError(415, "Content-Type must be application/json")
        return strict_json(self.rfile.read(int(length)))

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method):
        if not self.address_is_valid():
            return self.respond(403, {"error": "Use the loopback server address and port"})
        origin = self.headers.get("Origin")
        if origin is not None and origin != "http://" + self.headers["Host"]:
            return self.respond(403, {"error": "Cross-origin requests are disabled"})
        try:
            self.route(method, self.path)
        except HttpError as exc:
            self.respond(exc.status, {"error": str(exc)})
        except (ValidationError, ProviderError, ValueError, RecursionError) as exc:
            message = str(exc) if not isinstance(exc, RecursionError) else "JSON is nested too deeply"
            self.respond(422, {"error": message})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def route(self, method, path):
        if method == "GET":
            if path in ASSETS:
                file, mime = ASSETS[path]
                return self.respond(200, files("benchbuilder").joinpath("static", file).read_bytes(), mime)
            if path == "/v1":
                return self.respond(200, {"benchmark_types": ("suite",), "legacy_benchmark_types": KINDS,
                                          "templates": KINDS, "evaluation_methods": METHODS,
                                          "pairwise_methods": ("manual", "judge"),
                                          "providers": PROVIDERS, "score_metrics": sorted(METRICS)})
            if path == "/v1/templates/demo":
                return self.respond(200, demo())
            if path == "/v1/templates/pairwise-demo":
                return self.respond(200, demo(pairwise=True))
            if path.startswith("/v1/templates/"):
                kind = path.rsplit("/", 1)[-1]
                if kind in KINDS:
                    return self.respond(200, template(kind))
        if method == "POST" and path == "/v1/benchmarks/validate":
            benchmark = self.body()
            formulas = compile_benchmark(benchmark)
            return self.respond(200, {"valid": True, "cases": len(benchmark["cases"]),
                                      "scores": list(formulas), "requires": summarize_requirements(benchmark)})
        if method == "POST" and path == "/v1/benchmarks/import-csv":
            payload = self.body()
            obj(payload, "import", "csv name categorized require_categories", ["csv", "name"])
            require(isinstance(payload["csv"], str), "csv", "expected CSV text")
            require(not ("categorized" in payload and "require_categories" in payload), "import", "provide only one category option")
            categories = payload.get("require_categories", payload.get("categorized", False))
            require(type(categories) is bool, "require_categories", "expected true or false")
            return self.respond(200, questions_from_csv(payload["csv"], payload["name"], categories))
        if method == "POST" and path == "/v1/models/test":
            config = self.body()
            validate_model(config, "model")
            require(config["provider"] != "replay", "model", "model test requires an HTTP provider")
            cap = {**config, "max_tokens": min(config.get("max_tokens", 16), 16), "retries": 0,
                   "timeout_seconds": min(config.get("timeout_seconds", 15), 15)}
            try:
                reply = Model(cap).chat([{"role": "user", "content": "Reply with OK."}], threading.Event())
            except ProviderError as exc:
                raise HttpError(502, str(exc)) from None
            return self.respond(200, {"ok": True, "latency_ms": reply.latency_ms})
        if method == "POST" and path in ("/v1/reports/reviews", "/v1/reports/pairwise-reviews", "/v1/reports/diff", "/v1/reports/export.csv"):
            payload = self.body(MAX_REPORT_BODY)
            try:
                if path.endswith(("/reviews", "/pairwise-reviews")):
                    obj(payload, "reviews", "report ratings", ["report", "ratings"])
                    review = apply_pairwise_reviews if path.endswith("/pairwise-reviews") else apply_reviews
                    result = review(payload["report"], payload["ratings"])
                elif path.endswith("/diff"):
                    obj(payload, "diff", "baseline candidate", ["baseline", "candidate"])
                    result = diff_reports(payload["baseline"], payload["candidate"])
                else:
                    obj(payload, "export", "report", ["report"])
                    report = payload["report"]
                    require(isinstance(report, dict) and report.get("report_version") == 1,
                            "report", "expected a version 1 report")
                    result = csv_report(report)
            except (KeyError, TypeError, AttributeError, IndexError, OverflowError):
                raise HttpError(422, "The supplied report has an invalid structure") from None
            if path.endswith(".csv"):
                return self.respond(200, result, "text/csv", "benchmark-results.csv")
            return self.respond(200, result)
        if method == "POST" and path == "/v1/runs":
            job = self.server.jobs.create(prepare(self.body()))
            if job is None:
                raise HttpError(429, "Two runs are already active")
            with job.lock:
                return self.respond(202, dict(job.state))
        match = ROUTE.fullmatch(path)
        if match:
            job = self.server.jobs.get(match[1])
            if job is None:
                raise HttpError(404, "Run ID not found")
            suffix = match[2]
            if method == "POST" and suffix in ("/reviews", "/pairwise-reviews"):
                payload = self.body()
                obj(payload, "reviews", "ratings", ["ratings"])
                with job.lock:
                    if job.report is None:
                        raise HttpError(409, "Run report is still unavailable")
                    review = apply_pairwise_reviews if suffix == "/pairwise-reviews" else apply_reviews
                    job.report = review(job.report, payload["ratings"])
                    report = job.report
                return self.respond(200, report)
            with job.lock:
                if method == "GET" and suffix is None:
                    return self.respond(200, dict(job.state))
                if method == "DELETE" and suffix is None:
                    if job.report is None and job.state["status"] != "failed":
                        job.cancelled.set()
                    return self.respond(202, dict(job.state))
                if method == "GET" and suffix in ("/report", "/report.csv"):
                    if job.report is None:
                        raise HttpError(409, "Run report is still unavailable")
                    report = job.report
                else:
                    raise HttpError(405, HTTPStatus.METHOD_NOT_ALLOWED.phrase)
            if suffix == "/report":
                return self.respond(200, report, filename="benchmark.report.json")
            return self.respond(200, csv_report(report), "text/csv", "benchmark-results.csv")
        raise HttpError(404, "Route not found")


class HttpError(Exception):
    def __init__(self, status, message):
        self.status = status
        super().__init__(message)


def create_server(port):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.jobs = Jobs()
    return server


def serve(port):
    with create_server(port) as server:
        print(f"BenchBuilder is running at http://127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()
