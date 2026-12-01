"""Expand run-level prompt and temperature variants into target configurations."""

import hashlib
import json

from .providers import Model, validate_model
from .schema import identifier, items, number, obj, require


def sweep_targets(configs, variants):
    ids = set()
    for i, variant in items(variants, "options.sweep", 1, 8):
        path = f"options.sweep[{i}]"
        obj(variant, path, "id system_prompt temperature", ["id"])
        identifier(variant["id"], path + ".id")
        require(variant["id"] not in ids, path, "duplicate variant ID")
        ids.add(variant["id"])
        require("system_prompt" in variant or "temperature" in variant, path, "define a prompt or temperature override")
        if "system_prompt" in variant:
            prompt = variant["system_prompt"]
            require(isinstance(prompt, str) and len(prompt) <= 20000, path + ".system_prompt",
                    "expected text of at most 20000 characters")
        if "temperature" in variant:
            number(variant["temperature"], path + ".temperature", 0, 2)
    targets = []
    for config in configs:
        for variant in variants:
            identity = json.dumps([config["id"], variant["id"]], ensure_ascii=True, separators=(",", ":"))
            fingerprint = hashlib.sha256(identity.encode()).hexdigest()[:16]
            effective = {**config, "id": f"{config['id'][:28]}--{variant['id'][:28]}--{fingerprint}"}
            if "temperature" in variant:
                effective["temperature"] = variant["temperature"]
            validate_model(effective, f"variant {variant['id']} for model {config['id']}")
            targets.append(Model(effective, base_id=config["id"], variant=variant))
    return targets


def variant_metadata(variant):
    data = {key: variant[key] for key in ("id", "temperature") if key in variant}
    if "system_prompt" in variant:
        text = json.dumps(variant["system_prompt"], ensure_ascii=True)
        data["system_prompt_sha256"] = hashlib.sha256(text.encode()).hexdigest()
    return data
