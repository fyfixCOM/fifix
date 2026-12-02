## [0.1.0](https://github.com/fyfixCOM/fifix/compare/v0.1.0...v0.1.0) (2026-12-01)

### 🚀 Updated App Support

* **Discord - 355.10:** The port is built against Discord 355.10 (versionCode 355010). Other builds are refused with one line naming the version Fifix expects instead of a dozen fingerprint errors

### ✨ New Features

* **Discord - Safe screenshots:** Names become User 1, User 2 and so on, avatars go, and tokens, card numbers, e-mails, phone numbers and IP addresses are blanked, so a screenshot is safe to post and only this phone's view changes
* **Discord - Hide a message here:** A hold-menu row hides one message on this phone with a toast; nothing is deleted on Discord's side and a reload brings it back
* **Discord - Check before sending:** Asks once, before a message leaves the phone, when it looks like it carries an API token, a card number, an e-mail or a phone number
* **Discord - Save message attachments:** One hold-menu row sends a message's pictures and files to Downloads through Discord's own downloader, keeping the file name
* **Discord - Remind me later:** A hold-menu row with 1 hour, 8 hours, tomorrow and a week, kept in its own file so it still fires after Discord restarts
* **Discord - Pronouns next to names:** Discord's profile pronouns appear beside the name in chat; when a profile has none, PronounDB is asked with the user ID only, once per person
* **Discord - Avatars in the typing bar:** Small avatars of the people typing sit in front of the dots, a +N counts the rest, the count stops at the limit picked in settings and the typing text stays exactly where it was
* **Discord - Custom typing indicator:** Discord's own editor for the Nitro typing emoji, animation and suggestion opens without a subscription, with the perk's own check answering yes; the style is drawn on your phone and nothing is bought or faked
* **Discord - Three tiers on every switch:** Each row and patch now says Safe, Client-only or Account Risk, and separately Uses the internet for the six that reach an outside service

### 🐛 Bug Fixes

* **Discord - Every switch now takes effect the moment Discord builds the module:** Fixed the last way a switched-on feature could stay silent. Hooks used to wait for React Native's initializer (module 120) to return, but Discord opens the chat inside its very first import, long before that: by the time the hook ran, the chat had already captured the unpatched exports, so the wrap landed on a value nobody read. Modules are now dispatched the moment Metro builds them, an unarmed dispatcher no longer parks them in a queue that never drains, and the module table is big enough for 355.10's highest ids (it was 32,768, so anything above it was silently dropped). tests/early_modules_behaviour.cjs imports a module before the initializer returns and fails the build if it is not hooked
* **Discord - Features did nothing:** Fixed the dispatcher addressing modules 355.10 no longer uses, so a switch turned on a feature that hooked nothing. Two separate faults: 193 of 227 hook ids were still on 352.17 numbers, and 45 more pointed at modules Discord reduced to empty `module.exports = require(...)` shims (584 instead of the Flux object at 504, 589/590/591 instead of the colour tables at 575/579/578, 10107 instead of the message menu at 12633). Every stub is now listed, replaced and gated: scripts/verify_runtime_ids.py fails the build if any hook lands on one again
* **Discord - Keep deleted messages:** Fixed the feature not working even with the switch on: the dispatcher wrapper was installed on the empty shim at 584, so MESSAGE_DELETE never reached it, and the message store was wrapped on `exports.default` instead of the object the chat reads from. Both are now armed on the real modules, in whichever order they load, and a behaviour test (tests/keep_deleted.cjs) deletes a message and asks the store for it back
* **Discord - 33 hooks that could never run:** Fixed hooks that named an export the module does not have, so they wrapped nothing: Permissions (read from the token manager instead of shared/Constants), shouldAnimateSticker, useFavoriteGIFsMobile, getMobileOptimizedSrc, canUserUse, canUsePremiumAppIcons, getAttachmentPayload, MediaEngineContextTypes, MobileAudioSound, maybeFetchSoundboardSounds, uploadEmoji, ClearAfterValues, LegacyScrollView, toSettingListItems, useSearchSegmentedControlState and the guild header height hook. scripts/audit_hooks.py now checks all 623 hooks against the bundle and fails the build if one cannot work
* **Discord - 13 modules the dispatcher never received:** Fixed feature modules that had a hook but were never registered for instrumentation (GameGenres, IdGenerator, BaseIconImage, TrackedHTTPUtils, CardTokens, Clipboard, useNameplate, EntitlementFeatureNames, DoubleTapToReactUtils, MessageImpressionAnalyticsHelpers, showVoiceChannelCall, SettingRendererUtils, useSearchSegmentedControlState), so they only ran when another feature happened to load the same module. scripts/audit_coverage.py keeps that list empty
* **Discord - Switches that wrote nowhere:** Fixed four more helpers asking for an export their module does not have: the message-length gate (PremiumPerkGates has no default export), the voice call timer (`getChannelId` is not exported anywhere in 355.10), the icon tables (one source was an empty require shim), and Guild lurk (`joinGuild` does not exist, so it now says the server can't be previewed instead of pretending to join). scripts/audit_hooks.py fails the build on any such request
* **Discord - Behaviour tests:** Fixed the suite only proving that hooks ran, not that they change anything: tests/features_behaviour.cjs now plays Discord and checks six features against Discord's own code (keep deleted, hide upsells, hide quests, theme tables, quick delete, Flux reachability)
* **Discord - Removal mode:** Fixed all 45 removal-mode labels (chat buttons, profile cards, guild header, quest bar, you tab) being on 352.17 numbers, so marking something did nothing; they now point at this build's components
* **Discord - Fifix missing from Settings:** Fixed every Fifix hook being deferred forever: React Native's initializer (Metro module 120) had been left out of the hooked-module list, so the flag every other hook waits on never turned on and Settings had no Fifix entry
* **Discord - Blank feature icons:** Fixed menu and feature rows drawing an empty square: icon modules were still addressed by 352.17 numbers. Icons now resolve through a per-build table built from the module map, with the raw id tried first so a future port still shows icons
* **Discord - Crash preview and Export logs:** Fixed both failing with "Couldn't open": the file module was looked up at 1164, which is Discord's rich-text module on 355.10. The real file module is 1149, so storage never came up and every write failed silently
* **Discord - App icon switches:** Fixed the app-icons gate still pointing at 14083, a module that does not exist in 355.10; it now hooks canUsePremiumAppIcons and the icon manager on 10081
* **Discord - Channel info row:** Fixed the hidden-channels info sheet hooking a named export 355.10 does not have, which left the default path unwrapped
* **Discord - Emoji picker crash:** Fixed Hide Nitro and Shop upsells rewriting the object Discord's upsell hook returns, which closed the app the moment the emoji picker opened
* **Discord - Thick left bar:** Fixed the message highlight bar staying at its widest after the feature was switched off, and added an Off width so colours survive without a bar
* **Discord - Auto-mute seeding:** Fixed auto-mute treating servers you were already in as brand new after every restart
* **Discord - Billing crash:** Fixed the VerifyError thrown by com.discord.billing.BillingManagerModule on the first purchase check, which closed the app right after launch on some phones
* **Discord - Update check crash:** Fixed the update-check hook picking a Future-returning billing helper instead of Discord's own bundle-update dispatch
* **Discord - Guard registers:** Fixed the injected early-return using a parameter register that could hold a long or double, which dalvik rejected as a type error
* **Discord - Probe report for a missing settings menu:** Fixed nothing yet: this build writes what the runtime actually found to Android/data/com.discord/files/fifix-probe.txt, so a phone where the Fifix entry does not appear can be diagnosed with one `adb pull` instead of guesswork
* **Discord - Settings had no Fifix entry:** Fixed Discord 355.10 renumbering the four modules that put Fifix into its settings (SettingRendererConfig 15865 -> 17062, createSettingsList 11240 -> 12408, SettingsList 16013 -> 17216, UserProfileBio 11192 -> 15481). Every hook addressed the old numbers, so the patched app worked but added nothing to Settings, and the settings shortcut beside the notification bell opened Discord's own settings. All four are now on the ids 355.10 uses
* **Discord - Copy and expand bios:** Fixed the same renumbering left the profile bio hooks on 11192; they now run again
* **Discord - Wrong APKM:** Fixed a mismatched Discord build reporting a dozen "ABI changed" fingerprint errors instead of one clear message naming the version Fifix expects

### 🔧 Improvements

* **Discord - Self-test on the phone:** About now runs the patch self-test against the modules this build hooked and writes the result to fifix-probe.txt, so a feature that says 0/N can be spotted without guessing which switch is dead
* **Discord - Probe report:** The on-device report records the RN initializer, the settings modules and the module ids the runtime bound, written twice: once early and once a few seconds in, when the self-test rows mean something
* **Discord - Module map in the build:** data/modmap.json records every module id the port resolved and how sure it is, and scripts/relocate_hook_ids.py refuses to move a hook without a file to stand on
* **Discord - Settings chain is a gate:** the build and tests/module_map.cjs fail if the settings modules drift off 17062/12408/17216, which is the failure that made the settings menu disappear
* **Discord - Build identity:** Patched apps carry the commit and build time they were built from, and Copy diagnostics shows it
* **Discord - Package name:** The patched app installs as com.discord by default, so it replaces the Play Store app; the side-by-side com.discord.fifix copy is an option you pick yourself
* **Discord - Launcher name:** Custom branding only touches the icon unless you also change the name, so a plain run keeps "Discord" on the home screen
* **Discord - Build downloads:** Fixed the module map check reading a path that no longer exists after the map moved to data/modmap.json
* **Discord - Build downloads:** Fixed the build failing when a registry refuses urllib's default user agent
* **Discord - Build identity:** Patched apps now carry the commit and build time they were built from, and Copy diagnostics shows it, so a bug report names one build instead of one version
* **Discord - Release script:** scripts/release.sh runs the whole release in order and stops at the first failed check instead of relying on a checklist
* **Discord - Launcher name:** Custom branding now only touches the icon unless you also change the name, so a plain run keeps "Discord" on the home screen
* **Discord - Build check:** Every patched APK and every release bundle now passes a full dalvik verifier sweep before it is published, which would have caught both crashes without a phone
* **Discord - Version lock:** Patching uses Discord 355.10 (355010) and says so up front instead of failing later
