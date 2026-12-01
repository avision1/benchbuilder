"""Command-line authoring, execution, and export."""

import argparse
import json
import sys
from pathlib import Path

from .library import csv_report, demo, questions_from_csv, template
from .pairwise import apply_pairwise_reviews
from .providers import ProviderError
from .report_diff import diff_reports
from .runner import apply_reviews, prepare, run
from .schema import KINDS, ValidationError, compile_benchmark, strict_json
from .server import serve


def read(path):
    return strict_json(sys.stdin.read() if path == "-" else Path(path).read_bytes())


def write(data, path):
    if path == "-":
        sys.stdout.write(data)
    else:
        Path(path).write_text(data, encoding="utf-8")


def write_json(data, path):
    write(json.dumps(data, indent=2, ensure_ascii=True, allow_nan=False) + "\n", path)


def progress(done, total):
    if sys.stderr.isatty():
        print(f"\rEvaluated {done}/{total} trials", end="\n" if done == total else "", file=sys.stderr, flush=True)


def port(value):
    value = int(value)
    if not 0 <= value <= 65535:
        raise argparse.ArgumentTypeError("expected a port from 0 to 65535")
    return value


def parser():
    root = argparse.ArgumentParser(prog="benchbuilder", description="Create and run local AI benchmarks")
    commands = root.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init", help="generate an editable benchmark template")
    init.add_argument("template", choices=KINDS)
    init.add_argument("-o", "--output", default="-")
    csv_import = commands.add_parser("import-csv", help="create a question benchmark from a CSV")
    csv_import.add_argument("input")
    csv_import.add_argument("--name", required=True)
    csv_import.add_argument("--require-categories", "--categorized", action="store_true")
    csv_import.add_argument("-o", "--output", default="-")
    validate = commands.add_parser("validate", help="validate a benchmark definition")
    validate.add_argument("benchmark")
    execute = commands.add_parser("run", help="run a benchmark against configured models")
    execute.add_argument("input", help="run request JSON, or benchmark JSON when --models is supplied")
    execute.add_argument("--models", help="JSON object containing models and optional auxiliary models or options")
    execute.add_argument("-o", "--output", default="-")
    execute.add_argument("--csv", help="write per-trial CSV")
    offline = commands.add_parser("demo", help="run a fixture-based benchmark without credentials")
    offline.add_argument("-o", "--output", default="-")
    offline.add_argument("--csv", help="write per-trial CSV")
    offline.add_argument("--pairwise", action="store_true", help="use the human A/B comparison fixture")
    review = commands.add_parser("review", help="apply human ratings to an exported JSON report")
    review.add_argument("report")
    review.add_argument("ratings")
    review.add_argument("-o", "--output", default="-")
    pairs = commands.add_parser("review-pairs", help="apply blind A/B decisions to an exported JSON report")
    pairs.add_argument("report")
    pairs.add_argument("ratings")
    pairs.add_argument("-o", "--output", default="-")
    export = commands.add_parser("export", help="export an existing JSON report to CSV")
    export.add_argument("report")
    export.add_argument("-o", "--output", default="-")
    diff = commands.add_parser("diff", help="compare two reports by model and trial")
    diff.add_argument("old")
    diff.add_argument("new")
    diff.add_argument("-o", "--output", default="-")
    diff.add_argument("--fail-on-regression", action="store_true")
    web = commands.add_parser("serve", help="start the localhost web interface and API")
    web.add_argument("--port", type=port, metavar="PORT", default=3000)
    return root


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        if args.command == "serve":
            serve(args.port)
        elif args.command == "init":
            write_json(template(args.template), args.output)
        elif args.command == "import-csv":
            source = sys.stdin.read() if args.input == "-" else Path(args.input).read_text(encoding="utf-8")
            write_json(questions_from_csv(source, args.name, args.require_categories), args.output)
        elif args.command == "validate":
            benchmark = read(args.benchmark)
            compile_benchmark(benchmark)
            print(f"Valid version 1 benchmark with {len(benchmark['cases'])} cases")
        elif args.command in ("demo", "run"):
            request = demo(args.pairwise) if args.command == "demo" else read(args.input)
            if args.command == "run" and args.models:
                config = read(args.models)
                if not isinstance(config, dict) or "benchmark" in config:
                    raise ValidationError("--models must be a JSON object without a benchmark property")
                request = {**config, "benchmark": request}
            if args.csv and (args.csv == args.output or
                             args.csv != "-" and args.output != "-" and Path(args.csv).resolve() == Path(args.output).resolve()):
                raise ValidationError("JSON and CSV need different output paths")
            report = run(prepare(request), progress=progress)
            write_json(report, args.output)
            if args.csv:
                write(csv_report(report), args.csv)
        elif args.command == "review":
            write_json(apply_reviews(read(args.report), read(args.ratings)), args.output)
        elif args.command == "review-pairs":
            write_json(apply_pairwise_reviews(read(args.report), read(args.ratings)), args.output)
        elif args.command == "export":
            write(csv_report(read(args.report)), args.output)
        elif args.command == "diff":
            result = diff_reports(read(args.old), read(args.new))
            write_json(result, args.output)
            if args.fail_on_regression and result["regressions"]:
                return 1
    except KeyboardInterrupt:
        return 130
    except (OSError, ValidationError, ProviderError, ValueError, KeyError, TypeError, RecursionError) as exc:
        print(f"benchbuilder: {exc}", file=sys.stderr)
        return 2
    return 0
