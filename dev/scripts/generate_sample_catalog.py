#!/usr/bin/env python3
"""Generate sample catalog entities (Systems, Components, APIs, Resources) owned by the sample teams.

DEVELOPMENT ONLY. Reads sample-org/structure.json and writes dev/catalog/entities.yaml, which is
loaded only by app-config.yaml (never the production config or image). Deterministic.

Deliberate imperfections give the ownership checks something to find:
  * 4 components owned by groups that do not exist (departed teams)
  * 1 dependsOn cycle between two components
  * 1 deprecated component, 1 experimental one

Usage: generate_sample_catalog.py <structure.json> <out.yaml>
"""
import json
import random
import sys
from pathlib import Path

rnd = random.Random(7)
structure = json.loads(Path(sys.argv[1]).read_text())
groups = {g["name"]: g for g in structure["groups"]}
products = [g for g in structure["groups"] if g["type"] == "product"]
teams_of = {}
for g in structure["groups"]:
    if g["type"] == "team":
        teams_of.setdefault(g["parent"], []).append(g)

# component archetypes: (suffix, type, title, lifecycle weights)
KINDS = [("api", "service", "API"), ("web", "website", "Web app"), ("lib", "library", "Shared library"),
         ("worker", "service", "Background worker"), ("batch", "service", "Batch jobs")]

OPENAPI = "openapi: 3.0.0\ninfo:\n  title: Sample API\n  version: 1.0.0\npaths:\n  /health:\n    get:\n      summary: Health check\n      responses:\n        '200':\n          description: OK\n"

entities = []


def add(kind, name, spec, title=None, description=None, annotations=None, tags=None):
    meta = {"name": name}
    if title:
        meta["title"] = title
    if description:
        meta["description"] = description
    if tags:
        meta["tags"] = tags
    if annotations:
        meta["annotations"] = annotations
    entities.append({"apiVersion": "backstage.io/v1alpha1", "kind": kind, "metadata": meta, "spec": spec})


def owner(team):
    return f"group:default/{team}"


components = []  # (name, product, team, type)
for prod in products:
    pname = prod["name"]
    short = prod["displayName"]
    system = f"{pname}-system"
    add("System", system, {"owner": owner(teams_of[pname][0]["name"]), "domain": None},
        title=f"{short} platform", description=f"Everything that makes up {short}.")
    entities[-1]["spec"].pop("domain")
    db = f"{pname}-db"
    add("Resource", db, {"type": "database", "owner": owner(teams_of[pname][0]["name"]), "system": system},
        title=f"{short} Postgres", description="Primary relational store.")
    if rnd.random() < 0.6:
        add("Resource", f"{pname}-queue", {"type": "message-queue", "owner": owner(teams_of[pname][0]["name"]), "system": system},
            title=f"{short} queue", description="Async work queue.")
    team = teams_of[pname][0]["name"]
    for suffix, ctype, label in rnd.sample(KINDS, 3):
        name = f"{pname}-{suffix}"
        spec = {"type": ctype, "lifecycle": rnd.choices(["production", "experimental"], [8, 1])[0],
                "owner": owner(team), "system": system, "dependsOn": [f"resource:default/{db}"]}
        add("Component", name, spec, title=f"{short} {label}", description=f"{label} for {short}.",
            tags=[ctype, pname.split("-")[0]])
        components.append((name, pname, team, ctype))

# APIs: every service exposes one; one or two components in other products consume it
services = [c for c in components if c[3] == "service"]
for name, pname, team, _ in services:
    api = f"{name}-rest"
    add("API", api, {"type": "openapi", "lifecycle": "production", "owner": owner(team), "system": f"{pname}-system",
                     "definition": OPENAPI},
        title=f"{name} API")
    comp = next(e for e in entities if e["kind"] == "Component" and e["metadata"]["name"] == name)
    comp["spec"]["providesApis"] = [api]
    others = [c for c in components if c[1] != pname]
    for cname, *_ in rnd.sample(others, 2):
        e = next(x for x in entities if x["kind"] == "Component" and x["metadata"]["name"] == cname)
        e["spec"].setdefault("consumesApis", []).append(api)

comps = [e for e in entities if e["kind"] == "Component"]
# ---- planted problems -------------------------------------------------------------------
for i, c in enumerate(rnd.sample(comps, 4)):
    c["spec"]["owner"] = owner(["former-checkout-team", "former-reporting-team", "former-legacy-team", "former-growth-pod"][i])
    c["metadata"]["description"] = (c["metadata"].get("description", "") + " (owner left the company)").strip()
a, b = rnd.sample([c for c in comps if not c["spec"]["owner"].startswith("group:default/former")], 2)
a["spec"]["dependsOn"].append(f"component:default/{b['metadata']['name']}")
b["spec"]["dependsOn"].append(f"component:default/{a['metadata']['name']}")
rest = [c for c in comps if c not in (a, b) and not c["spec"]["owner"].startswith("group:default/former")]
rest[0]["spec"]["lifecycle"] = "deprecated"
rest[1]["spec"]["lifecycle"] = "experimental"


def dump(v, ind=0):
    pad = "  " * ind
    if isinstance(v, dict):
        lines = []
        for k, x in v.items():
            if isinstance(x, (dict, list)) and x:
                lines.append(f"{pad}{k}:")
                lines.extend(dump(x, ind + 1))
            else:
                lines.append(f"{pad}{k}: {scalar(x)}")
        return lines
    if isinstance(v, list):
        return [f"{pad}- {scalar(x)}" if not isinstance(x, (dict, list)) else f"{pad}-\n" + "\n".join(dump(x, ind + 1)) for x in v]
    return [f"{pad}{scalar(v)}"]


def scalar(x):
    return json.dumps(x) if isinstance(x, str) else ("[]" if x == [] else "{}" if x == {} else json.dumps(x))


out = ["# GENERATED by dev/scripts/generate_sample_catalog.py. DEVELOPMENT ONLY: never loaded in production.\n"]
for e in entities:
    out.append("---\n" + "\n".join(dump(e)) + "\n")
Path(sys.argv[2]).write_text("".join(out))
from collections import Counter
print(dict(Counter(e["kind"] for e in entities)), len(entities), "entities")
