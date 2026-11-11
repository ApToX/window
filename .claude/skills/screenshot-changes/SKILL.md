---
name: screenshot-changes
description: After every change that can show up in the Window UI (web components, styles, API responses or backend behavior the UI displays), capture before/after screenshots of the running app and post them to the user. Use after finishing any such change, when asked for screenshots or visual proof, and before opening a PR that touches apps/web or what it renders.
---

# Post screenshots of every change

Every change that can be seen in the UI ends with screenshots sent to the user. No exceptions for "small" CSS tweaks.

## Which changes

- `apps/web/**` → screenshot the affected page(s), light and dark if styles changed.
- Backend change the UI shows (endpoint state, scans, threats, hashes, error responses) → screenshot the page that displays it.
- Nothing the UI renders (tests, tooling, docs, internal refactor) → no screenshot. Say so in one line ("no visible change, no screenshot") and post the proof that does apply (test output, `curl` response).

## Steps

1. **Stack up.** Use the `run-window` skill. Local mode (Vite :5173) is the default; use `--url http://localhost:8080` for the Docker stack. If pages are empty, start the simulator (`ENDPOINTS=3 INTERVAL_MS=5000 npm run simulate`, in the background) so the screenshot shows real rows.
2. **Before.** Ideally before editing, capture the page as it is now. If you already edited, `git stash` is not an option when other agents share the checkout; skip "before" and say so.
3. **Make the change**, wait for HMR (local) or rebuild (`docker compose up -d --build web`).
4. **After.** Capture the same page(s) with the same options.
5. **Look at each PNG yourself** (Read tool) before sending: right page, data loaded, no error banner, no half-rendered skeletons. Retake with `--wait 3000` if it caught a loading state.
6. **Post** with `SendUserFile` (`display: "render"`), one call with all images, caption naming the change and before/after order.

## Capturing

```bash
S=.claude/screenshots/$(date +%Y%m%d-%H%M)-<short-slug>
node .claude/skills/screenshot-changes/shoot.mjs --out $S/before-endpoints.png --tab Endpoints
node .claude/skills/screenshot-changes/shoot.mjs --out $S/after-endpoints.png --tab Endpoints
node .claude/skills/screenshot-changes/shoot.mjs --out $S/after-endpoints-dark.png --tab Endpoints --dark
node .claude/skills/screenshot-changes/shoot.mjs --out $S/after-hashes-mobile.png --tab "Malicious hashes" --width 375
```

Tabs (labels in `apps/web/src/app/App.tsx`): `Endpoints`, `Malicious hashes`; omit `--tab` for home. There is no URL routing, and the script only clicks a tab. For state behind more clicks (a dialog, a filter), add the clicks to `shoot.mjs` after the tab click (`page.getByRole(...).click()`); browser-pane screenshots (`mcp__Claude_Browser__computer`) only reach you, not the user, so they don't count as posted.

`.claude/screenshots/` is scratch output: don't commit it.

## Pull requests

`gh` is not installed and GitHub has no API to upload images, so screenshots can't be attached to a PR automatically. When opening a PR with visible changes, post the screenshots to the user in chat and add to the PR body a "Screenshots" section saying they were shared separately, so the user can drag them in. Don't push images to any branch without asking.
