# Porting from the wider patch family

Fifix, Venus, Bettercord and the forks around them descend from the same upstream, so the same bug usually
exists in several of them. This page records what was taken from
[Kevz-ozz/Bettercord-Patches issues](https://github.com/Kevz-ozz/Bettercord-Patches/issues) (checked
2026-12-01), what was already fixed here, and what is deliberately not taken.

Status legend: **fixed here** (came in with 0.1.2), **already fine** (this bundle never had the bug),
**open** (real, not done yet), **not ours** (belongs to Bettercord or Discord itself).

| # | Reported | Status | What it was, and what happened here |
|--:|:--|:--|:--|
| [#1](https://github.com/Kevz-ozz/Bettercord-Patches/issues/1) | App crashes on launch | already fine | `Invariant Violation: TurboModuleRegistry.getEnforcing('AppState')` on Discord 352.17. Our runtime never calls native modules before React's environment is ready, and 0.1.0/0.1.1 fixed the two `VerifyError`s that closed this app instead. |
| [#2](https://github.com/Kevz-ozz/Bettercord-Patches/issues/2) | Emoji picker crash with Hide Nitro upsells | **fixed here** | The upsell hook rewrote whatever object Discord returned. Now it returns the original object untouched unless `shouldShowUpsell` is a boolean, and only flips that flag. |
| [#3](https://github.com/Kevz-ozz/Bettercord-Patches/issues/3) | Auto-mute new servers: mute new events | **fixed here** | The option "Mute server indefinitely" already existed, but the new-server seed was never called, so after every restart the server list was empty and the first `GUILD_CREATE` muted a server you were already in. Seeded on subscribe now. |
| [#4](https://github.com/Kevz-ozz/Bettercord-Patches/issues/4) | Crash when opening the emoji picker | **fixed here** | Same root cause as #2 and #8. |
| [#5](https://github.com/Kevz-ozz/Bettercord-Patches/issues/5) | Very thick highlights left bar, even when off | **fixed here** | Two bugs: the decoder re-encoded an "off" row back to the widest bar, and there was no way to keep colours without a bar. `Off` is now a width, and existing saved settings are migrated once. |
| [#6](https://github.com/Kevz-ozz/Bettercord-Patches/issues/6) | Settings shortcut next to the notification bell | already fine | That is our **Fifix button on profile bar** (`youBarSettings`), on by default in the settings screen. Closed upstream as not planned. |
| [#7](https://github.com/Kevz-ozz/Bettercord-Patches/issues/7) | Discord Achievements feature | open | Nothing here reads Discord's achievement store yet. A port would be a new patch, not a fix: hours of fingerprinting for a feature Discord is still rolling out. |
| [#8](https://github.com/Kevz-ozz/Bettercord-Patches/issues/8) | Emoji button crash | **fixed here** | Same root cause as #2 and #4; the reporter had already narrowed it to Hide Nitro upsells. |

## How a port is checked

A report from another patch set is not trusted as-is, because the fingerprints, the Discord version and the
runtime differ. For each one:

1. Reproduce the logic in `patches/src/main/resources/fifix/bootstrap.js` under the same conditions.
2. Fix it there, or record why this bundle cannot have the bug.
3. Keep the fix small: the same three-line shape as the original, no refactor riding along.
4. `python3 scripts/build.py` must stay green, and the affected page must render in the UI audit.
5. Note it in `CHANGELOG.md` under *Bug Fixes* with the reporter's symptom, not the internal name.

## What is still open here

* **#7 Achievements** — new feature, needs its own fingerprints.
* **32-bit only builds** — the APKM used for verification carries only the `armeabi-v7a` split, so the
  published patched APK has no `arm64-v8a` libraries. Patch your own arm64 APKM with Morphe until the
  verification input changes.
