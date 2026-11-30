"""A small, bounded arithmetic language for report scores."""

import ast
import math
import operator


class ScoreError(ValueError):
    pass


METRICS = frozenset({
    "accuracy", "mean_score", "weighted_score", "pass_rate", "coverage",
    "error_rate", "total", "passed", "failed", "errors", "evaluated", "review_pending", "cancelled",
    "mean_latency_ms", "p50_latency_ms", "p95_latency_ms", "input_tokens",
    "output_tokens", "wall_seconds",
})
BINARY = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.Mod: operator.mod, ast.Pow: operator.pow,
}
COMPARE = {
    ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt,
    ast.Gt: operator.gt, ast.LtE: operator.le, ast.GtE: operator.ge,
}
FUNCTIONS = {
    "min": (min, 2, 20), "max": (max, 2, 20), "abs": (abs, 1, 1),
    "sqrt": (math.sqrt, 1, 1), "log": (math.log, 1, 1),
    "clamp": (lambda value, low, high: max(low, min(high, value)), 3, 3),
}


def _number(value):
    if abs(value) > 1e100 or not math.isfinite(value):
        raise ScoreError("Score values must be finite and within ±1e100")
    return value


def compile_score(source, categories=()):
    if not isinstance(source, str) or not 0 < len(source) <= 500:
        raise ScoreError("Score expression must contain 1–500 characters")
    try:
        root = ast.parse(source.strip(), mode="eval").body
    except (SyntaxError, RecursionError):
        raise ScoreError("Invalid score expression syntax") from None
    if sum(1 for _ in ast.walk(root)) > 120:
        raise ScoreError("Score expression is too complex")

    def check(node):
        match node:
            case ast.Constant(value=value) if type(value) in (int, float, bool):
                _number(value)
            case ast.Name(id=name) if name in METRICS:
                pass
            case ast.BinOp(left=left, op=op, right=right) if type(op) in BINARY:
                check(left)
                check(right)
            case ast.UnaryOp(operand=value, op=(ast.UAdd() | ast.USub() | ast.Not())):
                check(value)
            case ast.BoolOp(values=values, op=(ast.And() | ast.Or())):
                for value in values:
                    check(value)
            case ast.Compare(left=left, ops=ops, comparators=values) if all(type(op) in COMPARE for op in ops):
                check(left)
                for value in values:
                    check(value)
            case ast.IfExp(test=test, body=body, orelse=other):
                for value in (test, body, other):
                    check(value)
            case ast.Call(func=ast.Name(id="metric"), args=[ast.Constant(value=cat), ast.Constant(value=key)], keywords=[]):
                if not isinstance(cat, str) or cat not in categories or not isinstance(key, str) or key not in METRICS:
                    raise ScoreError("metric() needs a known category and metric name")
            case ast.Call(func=ast.Name(id=name), args=args, keywords=[]) if name in FUNCTIONS:
                _, low, high = FUNCTIONS[name]
                if not low <= len(args) <= high:
                    raise ScoreError(f"Incorrect number of arguments to {name}()")
                for value in args:
                    check(value)
            case _:
                raise ScoreError("Unsupported operator, function, or metric name")

    check(root)
    return root


def score(root, overall, categories):
    def read(node):
        match node:
            case ast.Constant(value=value):
                return value
            case ast.Name(id=name):
                value = overall[name]
                if value is None:
                    raise ScoreError(f"Metric {name} is unavailable")
                return _number(value)
            case ast.Call(func=ast.Name(id="metric"), args=[cat, key]):
                value = categories[cat.value][key.value]
                if value is None:
                    raise ScoreError(f"Metric {cat.value}/{key.value} is unavailable")
                return _number(value)
            case ast.Call(func=ast.Name(id=name), args=args):
                return _number(FUNCTIONS[name][0](*(read(arg) for arg in args)))
            case ast.BinOp(left=left, op=op, right=right):
                left, right = read(left), read(right)
                if isinstance(op, ast.Pow) and abs(right) > 32:
                    raise ScoreError("Exponent magnitude must be at most 32")
                if isinstance(op, ast.Pow) and left < 0 and right % 1:
                    raise ScoreError("Complex scores are unsupported")
                return _number(BINARY[type(op)](left, right))
            case ast.UnaryOp(op=op, operand=value):
                value = read(value)
                if isinstance(op, ast.Not):
                    return not value
                return -value if isinstance(op, ast.USub) else +value
            case ast.BoolOp(op=ast.And(), values=values):
                return all(read(value) for value in values)
            case ast.BoolOp(op=ast.Or(), values=values):
                return any(read(value) for value in values)
            case ast.IfExp(test=test, body=body, orelse=other):
                return read(body if read(test) else other)
            case ast.Compare(left=left, ops=ops, comparators=values):
                previous = read(left)
                for op, value in zip(ops, values):
                    current = read(value)
                    if not COMPARE[type(op)](previous, current):
                        return False
                    previous = current
                return True
        raise AssertionError("Unvalidated expression node")

    try:
        return float(_number(read(root)))
    except (ArithmeticError, ValueError) as exc:
        raise ScoreError(str(exc)) from None
