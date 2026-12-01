"""Compare portable reports by model alias, case ID, and repetition."""

from .schema import require


def _index(values, key):
    result = {}
    for item in values:
        identifier = key(item)
        require(identifier not in result, "report", "duplicate model or trial identifier")
        result[identifier] = item
    return result


def diff_reports(previous, current):
    for report in (previous, current):
        require(isinstance(report, dict) and report.get("report_version") == 1,
                "report", "expected a version 1 report")
    before = _index(previous["models"], lambda model: model["id"])
    after = _index(current["models"], lambda model: model["id"])
    changes = []
    regressions = 0
    for model in sorted(before.keys() & after.keys()):
        def index_trials(report_model):
            return _index(report_model["cases"], lambda row: (row["case_id"], row["repetition"]))

        left, right = index_trials(before[model]), index_trials(after[model])
        trials = []
        for key in sorted(left.keys() | right.keys()):
            old, new = left.get(key), right.get(key)
            prior = {field: old[field] for field in ("status", "score")} if old is not None else None
            latest = {field: new[field] for field in ("status", "score")} if new is not None else None
            if prior == latest:
                continue
            regression = False
            if prior is not None and latest is not None:
                prior_score, latest_score = prior["score"], latest["score"]
                regression = (
                    prior["status"] == "pass" and latest["status"] != "pass"
                    or prior_score is not None and latest_score is not None and latest_score < prior_score
                )
            regressions += regression
            trials.append({"case_id": key[0], "repetition": key[1], "before": prior, "after": latest,
                           "regression": regression})
        metrics = {}
        for key in ("accuracy", "coverage", "mean_score", "weighted_score", "p95_latency_ms", "errors"):
            prior = before[model]["metrics"].get(key)
            latest = after[model]["metrics"].get(key)
            metrics[key] = {"before": prior, "after": latest,
                            "delta": latest - prior if prior is not None and latest is not None else None}
        change = {"model": model, "metrics": metrics, "trials": trials}
        if "variant" in before[model] or "variant" in after[model]:
            change["variant_changed"] = before[model].get("variant") != after[model].get("variant")
        changes.append(change)
    return {
        "same_benchmark": previous["benchmark"]["sha256"] == current["benchmark"]["sha256"],
        "added_models": sorted(after.keys() - before.keys()),
        "removed_models": sorted(before.keys() - after.keys()),
        "regressions": regressions,
        "models": changes,
    }
