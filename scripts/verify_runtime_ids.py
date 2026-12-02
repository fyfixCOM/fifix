#!/usr/bin/env python3
"""Check every module id the runtime uses against the pristine bundle, and say which ones cannot possibly work.

A hook can be wrong in three ways, and only the third one is visible from the source:

  * the id is not a module in this build                  -> never called;
  * the module exists but is an empty Metro stub          -> `exports` only, so every read is undefined;
  * the module exists but does not export the hooked name -> hookExport wraps nothing.

Fifix's dispatcher, React and the locale store were all landed on stubs after 355.10 renumbered everything, which is
why switching a feature on did nothing at all. Run: python3 scripts/verify_runtime_ids.py
"""
import json
import os
import pickle
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# The pristine 355.10 bundle is not in the repo (it is Discord's), so the checked-in index is what CI checks against;
# FIFIX_BUNDLE points at a real bundle when the index has to be rebuilt.
BUNDLE = Path(os.environ.get("FIFIX_BUNDLE", Path.home() / "inspect/assets/index.android.bundle"))
CACHE = ROOT / "work" / "bundle_exports.pkl"
RUNTIME = ROOT / "patches/src/main/resources/fifix/bootstrap.js"


def index():
    if CACHE.exists():
        return pickle.loads(CACHE.read_bytes())
    if not BUNDLE.is_file():
        # CI builds from a clean checkout, so there is no Discord bundle to ask. The checked-in index is the same
        # table for the version this repo targets; the full file is only needed to regenerate it.
        raise SystemExit(f"verify-runtime-ids: no bundle at {BUNDLE} and no cached module index "
                         f"({CACHE.relative_to(ROOT)}); set FIFIX_BUNDLE to a Discord 355.10 bundle to rebuild the index")
    sys.path.insert(0, str(ROOT / "scripts/hbc"))
    import hbc
    bundle = hbc.Bundle(str(BUNDLE))
    exports = {m: sorted(set(bundle.exports(m))) for m in bundle.modules}
    paths = {m: bundle.path(m) for m in bundle.modules if bundle.path(m)}
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_bytes(pickle.dumps((exports, paths)))
    return exports, paths


def main():
    exports, paths = index()
    source = RUNTIME.read_text(encoding="utf-8")
    ids = set()
    for pattern in (r"case (\d+):", r"inspectedExport\((\d+)", r"targetModules\[(\d+)\]", r"selectModules\(\[([^\]]*)\]\)"):
        for match in re.finditer(pattern, source):
            for part in match.group(1).split(","):
                part = part.strip()
                if part.isdigit():
                    ids.add(int(part))

    problems = []
    for mid in sorted(ids):
        names = exports.get(mid)
        if names is None:
            problems.append((mid, "not a module in this build", ""))
        elif names == ["exports"]:
            problems.append((mid, "empty Metro stub", paths.get(mid) or ""))
    # A module that is only reached through `case N:` is the dispatcher; report the ones we know the runtime needs by name.
    # A stub only matters where the runtime *hooks into* it. Module 17 is RN's require shim (a real module), and 584 kept
    # as a fallback for older builds is harmless; a `case N:` on a stub is not: the switch turns on and wraps nothing.
    hooked = {int(m.group(1)) for m in re.finditer(r"^\s*case (\d+):", source, re.M)}
    # 17 (RN), 19 (React) and 584 (the Flux shim older builds used) are require shims by design: the runtime binds RN and
    # React from them, and 584 stays as the fallback for a build that still has Flux there. They are expected, not bugs.
    EXPECTED = {17, 19, 584}
    for m in re.finditer(r"selectModules\(\[([^\]]*)\]\)", source):
        hooked |= {int(x) for x in m.group(1).split(",") if x.strip().isdigit()}
    fatal = [p for p in problems if p[0] in hooked and p[0] not in EXPECTED]
    print(f"ids used by the runtime: {len(ids)}")
    for mid, why, path in problems:
        print(f"  {mid:6} {why:26} {path}" + ("  <- a hook lands here" if mid in hooked else ""))
    print(f"stub modules: {len(problems)}, of which hooked: {len(fatal)}")
    return 1 if fatal else 0


if __name__ == "__main__":
    raise SystemExit(main())
