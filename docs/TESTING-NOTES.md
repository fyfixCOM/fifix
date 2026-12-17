# Testing and known limitations

This source tree includes unreleased changes. Passing automated checks does not establish that a feature works on every Android device; test builds and releases are distinct.

- **#21, server settings:** the experimental native viewer can spoof client-side permission state. Write interception is best-effort, not a guaranteed read-only or security boundary. The Roles test build was reported working on one device; other devices and settings still need validation.
- **#22, session after minimizing:** under investigation, not fixed. Preserve legitimate logout and authentication rejection; a real-device reproduction and sanitized logs are needed.
- **#23, emoji corners:** under investigation, not fixed. The renderer used in the report has not been confirmed; ordinary media should not be changed speculatively.
- **Sensitive-media controls:** a complete policy across all media views has not been established or delivered. Existing Discord and Fifix settings are not a substitute for an audited full-coverage policy.
- Image zoom, GIF picker/tag interactions, dashboard background, translation scope, and previous-process diagnostics have automated or mocked coverage but still require Android device testing. Optional previous-process diagnostics can contain private data; capture explicitly and review before sharing.
- Some UI mock runs show a generic 404 without an identified source. Translations have not all been reviewed by native speakers.

Do not call an unsigned local build a release. Discord 355.10 compatibility, APK verification and tests do not replace real-device testing or release signing.
