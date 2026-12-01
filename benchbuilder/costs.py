"""Estimates based on explicitly priced, successfully reported usage."""

import math
from dataclasses import asdict


PRICE_KEYS = ("input_cost_per_1m", "output_cost_per_1m")


def call_telemetry(config, reply):
    entry = asdict(reply)
    entry.pop("text")
    prices = [config.get(key) for key in PRICE_KEYS]
    counts = [reply.input_tokens, reply.output_tokens]
    if all(price is not None and (price == 0 or count is not None)
           for price, count in zip(prices, counts)):
        entry["estimated_cost_usd"] = math.fsum(
            price * (count or 0) / 1_000_000 for price, count in zip(prices, counts)
        )
    return entry


def cost_summary(calls, passed=0):
    values = [call["estimated_cost_usd"] for call in calls if call.get("estimated_cost_usd") is not None]
    estimated = math.fsum(values) if values else None
    missing = len(calls) - len(values)
    return {"estimated_usd": estimated, "priced_calls": len(values), "unpriced_calls": missing,
            "cost_per_passed_trial_usd": estimated / passed if estimated is not None and not missing and passed else None}


def attach_run_cost(report):
    models = report["models"]
    settings = [*models, *report.get("auxiliary_models", {}).values()]
    if not any(key in model for model in settings for key in PRICE_KEYS):
        return
    calls = [call for model in models for row in model["cases"] for call in row["calls"]]
    if "pairwise" in report:
        pairwise = report["pairwise"]
        extra = [call for match in pairwise["matches"] for call in match.get("calls", [])]
        pairwise["cost"] = cost_summary(extra)
        calls.extend(extra)
    report["cost"] = cost_summary(calls, sum(model["metrics"]["passed"] for model in models))
