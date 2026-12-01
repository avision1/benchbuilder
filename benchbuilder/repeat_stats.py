"""Case-level reliability and paired analysis for repeated trials."""

import math
import statistics
from collections import defaultdict


def repeat_reliability(rows, repeats):
    groups = defaultdict(list)
    for row in rows:
        groups[row["case_id"]].append(row)
    complete = [trials for trials in groups.values() if len(trials) == repeats and
                all(row["status"] in ("pass", "fail") and row["score"] is not None for row in trials)]
    count = len(complete)
    result = {"k": repeats, "complete_cases": count, "total_cases": len(groups),
              "mean_score_stddev": None, "pass_at_k": None, "pass_all_k": None, "pass_at_k_ci95": None}
    if not count:
        return result
    passes = [sum(row["status"] == "pass" for row in trials) for trials in complete]
    rate = sum(value > 0 for value in passes) / count
    # Wilson score interval on the proportion of complete cases with at least one pass.
    z = 1.959963984540054
    denominator = 1 + z**2 / count
    center = (rate + z**2 / (2 * count)) / denominator
    radius = z * math.sqrt((rate * (1 - rate) + z**2 / (4 * count)) / count) / denominator
    result.update(
        mean_score_stddev=statistics.fmean(statistics.stdev(row["score"] for row in trials) for trials in complete),
        pass_at_k=rate,
        pass_all_k=passes.count(repeats) / count,
        pass_at_k_ci95=[max(0, center - radius), min(1, center + radius)],
    )
    return result


def paired_case_test(case_deltas, repeats):
    """Exact two-sided sign test, using one mean delta per complete case."""
    differences = [statistics.fmean(deltas) for deltas in case_deltas.values() if len(deltas) == repeats]
    positive = sum(value > 0 for value in differences)
    negative = sum(value < 0 for value in differences)
    non_tied = positive + negative
    p_value = None
    if non_tied:
        tail = sum(math.comb(non_tied, n) for n in range(min(positive, negative) + 1))
        p_value = min(1, 2 * tail / 2**non_tied)
    return {"method": "exact_sign_test", "paired_cases": len(differences), "non_tied_cases": non_tied,
            "p_value": p_value}
