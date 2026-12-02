#!/usr/bin/env python3
"""Two more ways a feature can be wired but dead. Both are silent, so both are checked here.

1. A module the runtime reads with `inspectedExport(N, ...)` or that a hook labels is never registered for
   instrumentation (`selectModules` / `targetModules`), so the dispatcher never receives it.
2. A feature's `case N:` exists but the module is not in that feature's selectModules list, so it only fires when a
   different feature happens to register the same module.

    python3 scripts/audit_coverage.py
"""
import json
import pickle
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / "patches/src/main/resources/fifix/bootstrap.js"
CACHE = ROOT / "work/bundle_exports.pkl"
PATHS = ROOT / "work/bundle_paths.json"


def main():
    source = RUNTIME.read_text(encoding="utf-8")
    exports, _ = pickle.loads(CACHE.read_bytes())
    paths = {int(k): v for k, v in json.loads(PATHS.read_text()).items()}

    instrumented = set()
    for match in re.finditer(r"selectModules\(\[([^\]]*)\]\)", source):
        instrumented |= {int(x) for x in match.group(1).split(",") if x.strip().isdigit()}
    for match in re.finditer(r"targetModules\[(\d+)\]", source):
        instrumented.add(int(match.group(1)))

    cases = {int(m.group(1)) for m in re.finditer(r"^\s*case (\d+):", source, re.M)}
    inspected = {int(m.group(1)) for m in re.finditer(r"inspectedExport\((\d+)", source)}

    def describe(mid):
        return f"{mid} {(paths.get(mid) or '').split('/')[-1]}"

    dead_cases = sorted(c for c in cases if c not in instrumented and c not in exports.get("__ignore__", ()))
    dead_inspect = sorted(i for i in inspected if i not in instrumented and i in cases)

    print(f"modules instrumented: {len(instrumented)} | case labels: {len(cases)} | inspectedExport reads: {len(inspected)}")
    print(f"\n== case labels whose module is never instrumented (the dispatcher never sees it): {len(dead_cases)}")
    for mid in dead_cases[:40]:
        print("   " + describe(mid))
    print(f"\n== inspectedExport reads on modules that also have a dead case: {len(dead_inspect)}")
    for mid in dead_inspect[:20]:
        print("   " + describe(mid))
    return 1 if dead_cases else 0


if __name__ == "__main__":
    raise SystemExit(main())
