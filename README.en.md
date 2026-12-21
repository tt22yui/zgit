# ZGit

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

[简体中文](README.md) | **English**

A lightweight Git desktop client: it squeezes **browse history → edit → stage → commit → push/pull**
into a single screen. Every bit of data comes from your real repository, and every write operation
really runs `git.exe` — no terminal required.

> **It does one thing: put a better UI on top of Git.** No new semantics, no replacement for `git`,
> no taking over your repository — every button runs an ordinary `git` command, so anything you can
> do here, you can do in a terminal.

Tauri 2 (Rust) + React 19 + TypeScript. Windows is the primary target; macOS ships a universal dmg.

> This is the English entry point. The authoritative documentation (including all of `ai/`,
> `CONTRIBUTING.md` and `SECURITY.md`) is written in Chinese — corrections to this translation are welcome.

## Features

The left column is the UI region code; see [UI map](#ui-map) below.

| Region | Capability |
|---|---|
| D · History list | Lane graph for forks and merges, branch / remote / tag chips pinned to commit rows, virtual scrolling (10k+ commits), `/` search, load more |
| E · Commit detail | Hash / author / date / parents (click a parent to jump), list of changed files |
| D · Changes | Persistent "Unstaged / Staged" boxes, one-click stage or unstage per row (double-click also works); `Ctrl/Cmd+A` selects all changed files; only staged files get committed (`Ctrl+Enter`) |
| E · Commit box | The single primary button in the app; disabled with an explanation when the index is empty, the message is empty, or no identity is configured |
| Diff window | Side-by-side diff in a separate window (old left, new right), multiple windows, `Esc` to close |
| C · Branches | Fast-forward a stale branch to its upstream without switching to it, fetch, pull with optional rebase |
| B · Sync | Ahead / behind counts; the pull and push buttons carry live progress |
| C · Stash | Stash, inspect the source branch and diff, pop in one click |
| Conflict state · B–E | Takes over the screen: single column with the three sections inline, saves as you type, continue / abort (title bar A and status bar F stay) |
| A · Multiple repos | Tabs (session-persistent), pin / group / alias, recent list + folder picker |
| A · Settings | Themes: dark / light (graphite) / warm sand, `Ctrl+L` cycles, no white flash on first frame |
| B · Open locally | Explorer / terminal (Windows Terminal preferred) / VS Code — really launches, does not copy a path |
| F · Updates | Reads the manifest from GitHub Releases → verifies sha256 → replaces the exe in place (same directory, `data/` follows) |

**Deliberately not supported**: `git add -p`, filesystem watching (refresh happens on window focus,
after every successful git operation, or on `F5`), history rewriting beyond pull/push (`rebase -i`,
`cherry-pick`, …), auto-update on anything other than Windows.

## Principles: a layer on Git — local-only, no data collection, no accounts

The table above is *what it does today*; this section is *what will not change*. Features can be
added — these four will not. If you're planning a PR, treat this as the review bar.

**1. A layer on Git, nothing more.** The target reader is someone who already knows git and just
doesn't want a terminal — not someone trying to avoid git. So: no new semantics, no replacement
`git` implementation, no taking over your repository; no deep coupling to one hosting provider, and
no hosting, CI, issues or code review — those belong to someone else. Before adding a feature, ask:
**does this make an existing `git` command nicer to use?** Being faithful to the CLI and useful to
people who know it matters more than having more features.

**2. Local-only.** No server, no cloud storage, no "sign in to sync". There is exactly one place
for data: `data/` next to the executable (`prefs.json`, `logs/`, the WebView2 cache). Copy the
folder and you've migrated everything; delete it and you've wiped everything. Every feature works
offline. Besides git's own commands, only "check for updates" makes a network request (a GET for
`latest.json` on GitHub Releases, carrying no identifier) — and only when you click it.

**3. No data collection.** No telemetry, no crash reporting, no usage stats, no device
fingerprinting, no silent heartbeats. Logs stay in the local `data/logs/` (size-capped, rotated)
and are never uploaded.

The only sensitive thing is your access token, and **ZGit never persists one itself**: writes go
to whatever credential helper your system already has configured (GCM / manager / store), while
`prefs.json` keeps only metadata — `host`, `username`, timestamps, status. "Disconnect" asks the
helper to erase it. This metadata will become encrypted-at-rest later, but no matter how it
changes, the token will never be routed through cloud sync.

**4. No account sync.** No account system, no settings sync, no multi-device roaming, no team
collaboration panel. Moving machines means copying `data/`; if you don't want to sync, just keep
them separate.

### PRs that will be declined

Not because they're bad, but because they point the wrong way:

- third-party analytics / tracking / crash platforms (including "it only reports the version");
- anything requiring login, an account, or cloud-stored configuration; anything that uploads
  repository contents, diffs or commit history to an external service (cloud AI code analysis,
  hosting, collaboration, review);
- UI hard-wired to one hosting provider (GitHub / Gitee / …) — we only talk to the `git` binary;
- new semantics that `git` itself doesn't have — if the terminal can't reproduce it, it doesn't
  belong in the UI;
- capabilities that need a background daemon, a system service, or a browser extension to work.

### PRs that are welcome

- more accurate porcelain parsing, better diff / conflict UX, more purely local git capabilities;
- performance (10k+ commits, huge diffs), keyboard operation, accessibility;
- cross-platform details (Linux, macOS), robustness of packaging and the update path;
- docs, tests, and bug fixes with clear reproduction steps.

In one line: anything that makes editing code on **a machine with no network and no login** go
more smoothly is welcome.

## Download and install

Grab the latest build from [Releases](https://github.com/tt22yui/zgit/releases/latest):

| Platform | File | How to install |
|---|---|---|
| Windows 10/11 x64 | `zgit-v<ver>-win64.zip` | Unzip anywhere and run `zgit.exe`. Do **not** put it in `Program Files` — `data/` lives next to the exe, and a read-only directory cannot persist preferences |
| macOS (Intel + Apple Silicon) | `zgit-v<ver>-mac-universal.dmg` | Drag into `/Applications`. **Currently unsigned and not notarized**, so Gatekeeper blocks the first launch — see "macOS unsigned build" below |

The Windows build updates itself: open **Settings → About** and click check — it verifies sha256 against
`latest.json` and replaces the exe in place (same directory). It never checks on startup, and the version
number in the status bar is display-only. macOS has no auto-update; download a new dmg instead.

### macOS unsigned build

This project has no Apple Developer certificate, so the dmg is **unsigned and not notarized**.
Once copied into `/Applications` it carries the `com.apple.quarantine` flag:

- macOS 14 and earlier: right-click → Open lets it through once;
- **from macOS 15 (Sequoia) this no longer works** — you get "Apple cannot verify…" with no "Open Anyway" button.

If you need it, strip the flag yourself (once; double-click works afterwards):

```bash
xattr -dr com.apple.quarantine /Applications/zgit.app
```

**This bypasses the same Gatekeeper protection**, so only do it when you are sure the package came
from this project's Release page.

## UI map

One screen, six fixed regions, coded **A–F**. "Changes / History" are not two screens: only
**regions D and E swap content**, the other four stay identical — so always name the region first.

![Changes view: A title bar / B toolbar / C sidebar / D list panel / E detail panel / F status bar](assets/ui-map-changes.svg)

Above is the **changes view** (the everyday one): pick a branch in C → click the circle in D-1 to stage
a file → write the message in D-3 → commit.

![History view: D becomes a five-column commit list, E becomes commit detail](assets/ui-map-history.svg)

Above is the **history view**: D becomes a five-column commit list and E becomes commit detail
(hash / branches / author / date / status / parents + changed files).

> The interface screenshots show the Chinese UI; the region codes A–F are language-independent.

| Code | Name | What's inside | How we refer to it |
|---|---|---|---|
| **A** | Title bar | logo, repo tab strip (one tab per repo, drag the empty middle), `+` to open more, settings gear, minimize / maximize / close | "the tab strip in A" |
| **B** | Toolbar | left: branch control (switch / create); middle: `Changes / History` switch + pull / push (each with a caret menu); right: refresh, folder, terminal, editor | "pull in B", "the terminal at the far right" |
| **C** | Sidebar | filter box + four collapsible sections: local / remote / tags / stashes | "the tags section in C" |
| **D** | List panel | changes view: D-1 unstaged box + D-2 staged box; history view: D-1 commit list (lanes / message / date / author / hash) | "region D", "the second row of D-1" |
| **E** | Detail panel | changes view: D-3 commit box + file preview; history view: commit detail + changed file list | "the preview in E" |
| **F** | Status bar | branch, `↑↓` ahead/behind, staged / unstaged counts, unpushed and total commit counts for the current branch, encoding and line endings, version (click to check for updates), repo path | "the version in F" |

Sub-blocks inside D have their own codes:

| Code | Name | Where | Notes |
|---|---|---|---|
| **D-1** | Unstaged box / commit list | Top of D | "Unstaged" in the changes view; the commit list in the history view |
| **D-2** | Staged box | Bottom of D (changes view) | Only files here are committed |
| **D-3** | Commit box | **Top of E** (changes view) | Moved from D to E in v0.2.1 and kept the old code; `Shift+R` labels it as D-3 too |

A few persistent surfaces live outside the six regions: the standalone **diff window** (side-by-side,
`Esc` closes), the **settings modal**, context menus, the **Toast** centered above the status bar, and the
startup **Splash** overlay (covers everything below A; the three title-bar buttons still work).

> **Label it yourself**: in a dev build (`npm run tauri dev`) press `Shift+R` and the regions and codes are
> drawn over the UI. Screenshot that and you can say "the third row of D-1" without describing it. The
> overlay is tree-shaken out of production builds.

### Keep this in sync when you change the UI

- Layout, added / removed regions, renamed regions → update `assets/ui-map-changes.svg` and
  `assets/ui-map-history.svg`, then the two tables above;
- Copy-only changes → update the "What's inside" column only;
- New collapsible section or panel → also update `MAIN_REGIONS` and the sub-block list in
  `src/components/RegionLayer.tsx` so `Shift+R` can label it.

## Development

### Requirements

- Windows 10/11 (WebView2 is provided by the OS)
- [Git for Windows](https://git-scm.com/download/win) with `git --version` working on `PATH`
- Node.js 22.22.2+ (the `engines` floor of `jsdom@30`; 24 LTS recommended) and stable Rust (`rustup`)

### Run from source

The repository uses the **standard Tauri layout**: the frontend sits at the repository root, Rust in
`src-tauri/`. All commands run from the **repository root**:

```bash
npm install
npm run tauri dev      # dev: frontend HMR, Rust changes trigger a rebuild
```

| Command | What it does |
|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | full vitest suite |
| `npm run build` | frontend bundle (`tsc` + `vite build`), read by `tauri::generate_context!` |
| `npm run tauri build` / `npm run pack` | compile + package (Windows: `win64.zip` + bare exe + `latest.json`; macOS: dmg) |
| `cd src-tauri && cargo test` | Rust unit tests (backend parsing and platform decisions) |

Minimum bar before committing: `npx tsc --noEmit` clean + `npx vitest run` all green (plus
`cd src-tauri && cargo test` before tagging). CI only packages and publishes, it does not run tests.

Contributions: see [`CONTRIBUTING.md`](CONTRIBUTING.md) (requirements, commands, commit conventions,
PR bar; Chinese). Security issues: use the private channel described in [`SECURITY.md`](SECURITY.md) —
**do not open a public issue**.

## Repository layout

```
src/                     React frontend: components, zustand store, pure logic modules (lib/)
src-tauri/               Rust side: git subprocess, porcelain parsing, preferences, auto-update
scripts/                 build / release scripts (pack.mjs, tauri.mjs, bump_version.py, capture_window.py)
assets/                  diagrams used by the README (ui-map-changes.svg, ui-map-history.svg)
ai/                      AI collaboration knowledge base: conventions / lessons / decisions / skills
.github/workflows/       release.yml (the only CI: v* tag → build → attach to Release, no tests)
package.json / vite.config.ts / index.html / tsconfig*.json   frontend project (at the root)
AGENTS.md                minimal entry point for AI coding assistants and humans (content in ai/)
```

## Release

A release = bump the version + commit + tag. **No packaging, no upload, no push by default.** The full
rules live in the "发布" (release) section of `ai/01-conventions.md`.

```bash
python scripts/bump_version.py     # patch +1, syncs 5 files
git add package.json package-lock.json src-tauri/{tauri.conf.json,Cargo.toml,Cargo.lock}
git commit -m "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z · one-line title"
```

Pushing the tag triggers the GitHub Release (Windows zip + bare exe + `latest.json`, macOS dmg). The client
reads `releases/latest/download/latest.json` to check for updates, so **pushing the tag publishes the Release**.

## Documentation

**Working conventions** (read before touching code; `AGENTS.md` is the entry point) — Chinese

| Document | Contents |
|---|---|
| [`ai/README.md`](ai/README.md) | Index and versioning rules |
| [`ai/01-conventions.md`](ai/01-conventions.md) | Repo conventions: orientation table, commands, commits, release, UI changes |
| [`ai/02-lessons.md`](ai/02-lessons.md) | Lessons learned (by topic: symptom → cause → what to do) |
| [`ai/03-decisions.md`](ai/03-decisions.md) | Key architecture decisions (decision / rationale / cost / source) |

**Participation and governance**

| Document | Contents |
|---|---|
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Requirements, common commands, commit conventions, PR bar |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | Code of conduct (condensed Contributor Covenant 2.1); reporting only via GitHub |
| [`SECURITY.md`](SECURITY.md) | Security policy: private vulnerability reporting, the CSP allowlist |
| [`CHANGELOG.md`](CHANGELOG.md) | Per-version changelog; full details for each entry are in GitHub Releases |

## License

[AGPL-3.0-only](LICENSE) © 2026 tiantian

Strong copyleft: if you **distribute** a modified version, or make one **available as a network service**
(AGPL section 13), you must publish the complete source under the same license. Running it locally for
yourself is unaffected.

Third-party dependencies are mostly MIT / Apache-2.0 (React, Tauri, zustand, tokio, serde, …) and are
compatible with this project's AGPL-3.0; each dependency ships its own copyright and license notices — see
`package-lock.json` and `src-tauri/Cargo.lock` for the full list.
The app icon is a geometric rework of the Tauri template icon (the template is MIT-licensed); the
swimlane-node part is original to this project.
