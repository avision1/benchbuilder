"""Versioned benchmark and run request validation."""

import math
import re

from .scoring import ScoreError, compile_score


KINDS = ("questions", "categorized", "conversation", "task", "mixed")
CASE_KINDS = ("questions", "conversation", "task")
METHODS = ("exact", "choice", "contains", "excludes", "numeric", "json", "json_subset", "judge", "manual", "all", "any")
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\Z")


class ValidationError(ValueError):
    pass


def require(condition, path, message):
    if not condition:
        raise ValidationError(f"{path}: {message}")


def obj(value, path, allowed, required=()):
    require(isinstance(value, dict), path, "expected an object")
    unknown = value.keys() - set(allowed.split())
    missing = set(required) - value.keys()
    require(not unknown, path, "unknown fields: " + ", ".join(sorted(unknown)))
    require(not missing, path, "missing fields: " + ", ".join(sorted(missing)))


def string(value, path, limit=20000):
    require(isinstance(value, str) and 0 < len(value) <= limit and bool(value.strip()),
            path, f"expected nonblank text of at most {limit} characters")


def identifier(value, path):
    require(isinstance(value, str) and bool(ID.fullmatch(value)), path, "invalid identifier")


def number(value, path, low, high, integer=False):
    valid_type = type(value) is int if integer else type(value) in (int, float)
    require(valid_type and low <= value <= high, path, f"expected {'an integer' if integer else 'a number'} from {low} to {high}")


def items(value, path, low, high):
    require(isinstance(value, list) and low <= len(value) <= high, path, f"expected {low}–{high} items")
    return enumerate(value)


def evaluator(rule, path, choices=None, depth=0):
    obj(rule, path, "method expected tolerance rubric threshold rules extract", ["method"])
    method = rule["method"]
    require(method in METHODS, path, "unknown evaluation method")
    fields = {
        "exact": "expected", "choice": "expected extract", "contains": "expected", "excludes": "expected",
        "numeric": "expected tolerance extract", "json": "expected", "json_subset": "expected",
        "judge": "rubric threshold expected", "manual": "rubric threshold", "all": "rules threshold", "any": "rules threshold",
    }
    obj(rule, path, "method " + fields[method], ["method"])
    expected = rule.get("expected")
    if method in ("exact", "contains", "excludes"):
        options = expected if isinstance(expected, list) else [expected]
        for i, option in items(options, path + ".expected", 1, 50):
            string(option, f"{path}.expected[{i}]")
    elif method == "choice":
        require(isinstance(expected, str) and choices and expected in choices, path, "expected a configured choice label")
    elif method == "numeric":
        number(expected, path + ".expected", -1e100, 1e100)
        number(rule.get("tolerance", 0), path + ".tolerance", 0, 1e100)
    elif method in ("json", "json_subset"):
        require("expected" in rule, path, "JSON evaluation requires expected")
        if method == "json_subset":
            require(isinstance(expected, dict), path, "JSON subset requires an object")
    elif method in ("judge", "manual"):
        string(rule.get("rubric"), path + ".rubric")
        if "expected" in rule:
            string(expected, path + ".expected")
    elif method in ("all", "any"):
        require(depth < 3, path, "rule nesting exceeds the limit")
        for i, child in items(rule.get("rules"), path + ".rules", 1, 20):
            evaluator(child, f"{path}.rules[{i}]", choices, depth + 1)
    if "threshold" in rule:
        number(rule["threshold"], path + ".threshold", 0, 1)
    if "extract" in rule:
        require(rule["extract"] == {"choice": "prefix", "numeric": "last_number"}[method],
                path + ".extract", "unsupported extraction mode for this method")


def uses_method(rule, method):
    return rule["method"] == method or any(uses_method(child, method) for child in rule.get("rules", []))


def compile_benchmark(data):
    obj(data, "benchmark", "version name description type system_prompt cases scores require_categories pairwise", ["version", "name", "type", "cases"])
    require(type(data["version"]) is int and data["version"] == 1, "version", "expected schema version 1")
    string(data["name"], "name", 160)
    kind = data["type"]
    require(kind in (*KINDS, "suite"), "type", "unknown benchmark type")
    require(type(data.get("require_categories", False)) is bool, "require_categories", "expected true or false")
    if "pairwise" in data:
        pairwise = data["pairwise"]
        obj(pairwise, "pairwise", "method rubric", ["method", "rubric"])
        require(pairwise["method"] in ("manual", "judge"), "pairwise.method", "expected manual or judge")
        string(pairwise["rubric"], "pairwise.rubric")
    for key in ("description", "system_prompt"):
        if key in data:
            string(data[key], key)
    categories, ids = set(), set()
    for index, case in items(data["cases"], "cases", 1, 500):
        path = f"cases[{index}]"
        obj(case, path, "id kind category weight system_prompt turns checks", ["id", "turns"])
        identifier(case["id"], path + ".id")
        require(case["id"] not in ids, path, "duplicate case ID")
        ids.add(case["id"])
        default_kind = "questions" if kind in ("categorized", "suite") else kind
        case_kind = case.get("kind", default_kind)
        require(case_kind in CASE_KINDS, path, "expected questions, conversation, or task")
        require(kind in ("mixed", "suite") or case_kind == default_kind,
                path, "case kind conflicts with benchmark type")
        if "category" in case or kind == "categorized" or data.get("require_categories"):
            string(case.get("category"), path + ".category", 80)
        categories.add(case.get("category", "uncategorized"))
        number(case.get("weight", 1), path + ".weight", 0.000001, 1e6)
        if "system_prompt" in case:
            string(case["system_prompt"], path + ".system_prompt")
        min_turns, max_turns = {"questions": (1, 1), "conversation": (2, 20), "task": (1, 20)}[case_kind]
        graded = False
        for i, turn in items(case["turns"], path + ".turns", min_turns, max_turns):
            sub = f"{path}.turns[{i}]"
            obj(turn, sub, "prompt follow_up choices evaluate")
            require(("prompt" in turn) != ("follow_up" in turn), sub, "provide either prompt or follow_up")
            if "prompt" in turn:
                string(turn["prompt"], sub + ".prompt")
            else:
                require(i > 0, sub, "first turn requires a prompt")
                string(turn["follow_up"], sub + ".follow_up", 2000)
            choices = turn.get("choices")
            if "choices" in turn:
                require(isinstance(choices, dict) and 2 <= len(choices) <= 26, sub, "expected 2–26 choices")
                for label, value in choices.items():
                    require(bool(re.fullmatch(r"[A-Z]", label)), sub, "choice labels must be A–Z")
                    string(value, sub + ".choices." + label, 2000)
            if "evaluate" in turn:
                evaluator(turn["evaluate"], sub + ".evaluate", choices)
                graded = True
        if "checks" in case:
            require(case_kind == "task", path, "checks are only available for task cases")
            for i, check in items(case["checks"], path + ".checks", 1, 30):
                sub = f"{path}.checks[{i}]"
                obj(check, sub, "name target evaluate weight", ["name", "target", "evaluate"])
                string(check["name"], sub + ".name", 120)
                number(check.get("weight", 1), sub + ".weight", 0.000001, 1e6)
                require(check["target"] in ("final", "transcript"), sub, "expected final or transcript")
                evaluator(check["evaluate"], sub + ".evaluate", case["turns"][-1].get("choices") if check["target"] == "final" else None)
                graded = True
        require(graded or "pairwise" in data, path, "define at least one evaluation or task check")
    scores = data.get("scores", {})
    require(isinstance(scores, dict) and len(scores) <= 20, "scores", "expected up to 20 named formulas")
    compiled = {}
    for name, source in scores.items():
        identifier(name, "scores")
        try:
            compiled[name] = compile_score(source, categories)
        except ScoreError as exc:
            raise ValidationError(f"scores.{name}: {exc}") from None
    return compiled


def summarize_requirements(data):
    rules = []
    follow_up = False
    for case in data["cases"]:
        for turn in case["turns"]:
            follow_up |= "follow_up" in turn
            if "evaluate" in turn:
                rules.append(turn["evaluate"])
        rules.extend(check["evaluate"] for check in case.get("checks", []))
    pairwise_method = data.get("pairwise", {}).get("method")
    return {
        "judge": pairwise_method == "judge" or any(uses_method(rule, "judge") for rule in rules),
        "follow_up": follow_up,
        "manual": pairwise_method == "manual" or any(uses_method(rule, "manual") for rule in rules),
    }


def strict_json(text):
    import json

    def pairs(entries):
        result = {}
        for key, value in entries:
            if key in result:
                raise ValueError(f"Duplicate JSON key: {key[:80]}")
            result[key] = value
        return result

    def float_value(value):
        result = float(value)
        if not math.isfinite(result):
            raise ValueError("JSON numbers must be finite")
        return result

    def invalid_constant(_):
        raise ValueError("JSON numbers must be finite")

    return json.loads(text, object_pairs_hook=pairs, parse_float=float_value, parse_constant=invalid_constant)
