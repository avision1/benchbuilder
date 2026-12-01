"""Built-in authoring templates and report exports."""

import csv
import io
from importlib.resources import files

from .schema import KINDS, strict_json
from .costs import cost_summary


def template(kind):
    if kind not in KINDS:
        raise KeyError(kind)
    return strict_json(files("benchbuilder").joinpath("examples", kind + ".json").read_bytes())


def demo(pairwise=False):
    asset = "pairwise-demo.json" if pairwise else "demo.json"
    return strict_json(files("benchbuilder").joinpath("examples", asset).read_bytes())


def csv_report(report):
    columns = ["model", "case_id", "category", "repetition", "status", "score", "weight", "error",
               "latency_ms", "input_tokens", "output_tokens"]
    pairwise = report.get("pairwise")
    sweep = bool(report.get("options", {}).get("sweep"))
    priced = "cost" in report
    if sweep:
        columns.extend(("base_model", "variant"))
    if priced:
        columns.extend(("estimated_cost_usd", "priced_calls", "unpriced_calls"))
    matches = {}
    if pairwise:
        columns.extend(("pairwise_opponent", "pairwise_status", "pairwise_result"))
        matches = {(match["case_id"], match["repetition"]): match for match in pairwise["matches"]}
    output = io.StringIO(newline="")
    writer = csv.DictWriter(output, fieldnames=columns, extrasaction="ignore")
    writer.writeheader()
    for model in report["models"]:
        for row in model["cases"]:
            record = {key: row.get(key) for key in columns}
            record["model"] = model["id"]
            if sweep:
                record["base_model"] = model.get("base_id")
                record["variant"] = model.get("variant", {}).get("id")
            if priced:
                cost = cost_summary(row.get("calls", []))
                record.update(estimated_cost_usd=cost["estimated_usd"], priced_calls=cost["priced_calls"],
                              unpriced_calls=cost["unpriced_calls"])
            match = matches.get((row["case_id"], row["repetition"]))
            if match:
                record["pairwise_opponent"] = next((alias for alias in pairwise["models"] if alias != model["id"]), None)
                record["pairwise_status"] = match["status"]
                if match["status"] == "complete":
                    winner = match["winner"]
                    if winner == "tie":
                        record["pairwise_result"] = "tie"
                    else:
                        record["pairwise_result"] = "win" if match["sides"][winner] == model["id"] else "loss"
            calls = [call for call in row.get("calls", []) if call["role"] == "target"]
            for key in ("latency_ms", "input_tokens", "output_tokens"):
                values = [call[key] for call in calls if call.get(key) is not None]
                record[key] = sum(values) if values else None
            for key, value in record.items():
                if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")):
                    record[key] = "'" + value
            writer.writerow(record)
    return output.getvalue()


def questions_from_csv(source, name, require_categories=False):
    """Import independent questions from a spreadsheet CSV."""
    from .schema import ValidationError, compile_benchmark

    reader = csv.DictReader(io.StringIO(source.removeprefix("\ufeff"), newline=""), strict=True)
    required = {"prompt", "expected"}
    allowed = required | {"id", "category", "method", "choices", "tolerance", "weight", "extract", "threshold"}
    cases = []
    try:
        headers = reader.fieldnames or []
        if len(headers) != len(set(headers)) or not required.issubset(headers) or set(headers) - allowed:
            raise ValidationError("CSV requires prompt and expected headers, with optional id, category, method, choices, tolerance, weight, extract, and threshold")
        for row in reader:
            if None in row or None in row.values():
                raise ValidationError(f"CSV line {reader.line_num}: column count differs from the header")
            if len(cases) >= 500:
                raise ValidationError("CSV supports a maximum of 500 cases")
            method = row.get("method", "").strip() or "exact"
            expected = row["expected"]
            if method not in ("exact", "choice", "contains", "excludes", "numeric", "json", "json_subset", "manual", "judge"):
                raise ValidationError(f"CSV line {reader.line_num}: unsupported evaluation method")
            if method in ("numeric", "json", "json_subset"):
                expected = strict_json(expected)
            if method in ("manual", "judge"):
                rule = {"method": method, "rubric": expected}
            else:
                rule = {"method": method, "expected": expected}
            for key in ("tolerance", "threshold"):
                if row.get(key, "").strip():
                    rule[key] = strict_json(row[key])
            if row.get("extract", "").strip():
                rule["extract"] = row["extract"].strip()
            turn = {"prompt": row["prompt"], "evaluate": rule}
            if row.get("choices", "").strip():
                turn["choices"] = strict_json(row["choices"])
            case = {"id": row.get("id", "").strip() or f"case-{len(cases) + 1}", "turns": [turn]}
            if row.get("category", "").strip():
                case["category"] = row["category"].strip()
            if row.get("weight", "").strip():
                case["weight"] = strict_json(row["weight"])
            cases.append(case)
    except csv.Error as exc:
        raise ValidationError(f"CSV line {reader.line_num}: {exc}") from None
    except ValueError as exc:
        if isinstance(exc, ValidationError):
            raise
        raise ValidationError(f"CSV line {reader.line_num}: {exc}") from None
    result = {"version": 1, "name": name, "type": "suite", "cases": cases}
    if require_categories:
        result["require_categories"] = True
    compile_benchmark(result)
    return result
