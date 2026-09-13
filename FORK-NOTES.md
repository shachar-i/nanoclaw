# Fork Notes

Working notes for maintaining **this** personal fork of `nanocoai/nanoclaw` across upstream syncs. Audience is Shachar and future Claude sessions working in this repo — not for upstream contribution.

This is a different concern from [`docs/BRANCH-FORK-MAINTENANCE.md`](docs/BRANCH-FORK-MAINTENANCE.md), which is upstream's own maintainer doc for merging `main` into the `channels`/`providers` registry branches. The principles there (small frequent merges, always build+test after a merge, mechanical per-file recipes) carry over, but the file list and specifics are about their branches, not this fork's local customizations.

Local-only commits use the `(local)` tag convention already established in this repo's history (`feat(local): ...`, `fix(local): ...`) — grep `git log --oneline | grep '(local)'` to find them all.

## Branch model (since 2026-09-13)

The public fork is [`shachar-i/nanoclaw`](https://github.com/shachar-i/nanoclaw). Two long-lived branches, both on the server checkout and on the fork:

| Branch | What it is | Tracks | Rules |
|--------|-----------|--------|-------|
| `local` | The customized line — what the server actually runs. Checked out on the server. | `origin/local` | All `(local)` work and every upstream merge land here. `/update-nanoclaw` merges into whichever branch is checked out (controller: `symbolic-ref HEAD`), so keep `local` checked out on the server. |
| `main` | Pristine mirror of `upstream/main`. | `upstream/main` | Never commit here. Exists so upstream-contribution branches can fork off a clean base. `remote.pushDefault=origin`, so on `main` `git pull` refreshes from nanocoai and `git push` mirrors to the fork. |

Remotes: `origin` = the fork (fetch over HTTPS, push over SSH), `upstream` = `nanocoai/nanoclaw`. Keep the name `upstream` — the update skill looks for it by name. The controller's `--upstream-ref` decides tag vs tip per upgrade (the v2.3.0 upgrade passed the tag explicitly; the skill's default is `upstream/main`).

After every upgrade or local commit: `git push origin local`. GitHub's "Sync fork" button only touches `main`, which is fine under this model.

**Contributing something upstream:** branch off the mirror and cherry-pick from `local` — `git checkout -b feat/<x> main && git cherry-pick <local-commit>` — resolve against current upstream, push to `origin`, open the PR against `nanocoai/nanoclaw`. The entries in the reach-ins log below are the candidates (pip support → #3217).

## Local reach-ins log

Direct source edits that diverge from upstream `main` (as opposed to skills, which don't). Each entry: what, why, files, upstream status.

### pip package support in `install_packages` (2026-09-13)

**Why:** `install_packages` / `container_configs` only modeled `apt` and `npm` packages. A pip-installed tool (`faster-whisper`, for audio transcription) had no persistence path — an agent's ad hoc `pip install` inside the container survives only until the next restart or image rebuild, since `buildAgentGroupImage` only bakes apt/npm into the derived image. Added a third `pip` category mirroring the existing two end-to-end (DB column, image build, MCP tool, approval card, admin CLI, docs).

**Files:** `src/types.ts`, `src/db/container-configs.ts`, `src/db/migrations/024-container-config-pip.ts`, `src/container-config.ts`, `src/container-runner.ts` (`buildAgentGroupImage`), `src/modules/self-mod/{request,apply}.ts`, `src/backfill-container-configs.ts`, `src/cli/resources/groups.ts`, `container/agent-runner/src/mcp-tools/self-mod.ts` (+ test), docs: `src/modules/self-mod/{agent,project}.md`, `container/agent-runner/src/mcp-tools/self-mod.instructions.md`, `container/skills/self-customize/SKILL.md`.

**Upstream status:** Not a coincidence — this exact gap is tracked as [nanocoai/nanoclaw#3217](https://github.com/nanocoai/nanoclaw/issues/3217) (open, unaddressed as of 2026-08-09). The issue author held back from sending a PR because `CONTRIBUTING.md` scopes source changes to fixes/simplifications, not capabilities — same tension that applies here. If this ever goes upstream, frame it as closing #3217's "option 2" rather than as a new feature, and consider their "option 3" (generic `RUN` escape hatch) instead of a per-ecosystem column if starting over.

## Known conflict recipes

Mechanical resolutions for files this fork's local changes are likely to conflict with on the next `Merge upstream vX.Y.Z into local customizations`. Confirmed via `git merge-tree` simulation against `upstream/main` on 2026-09-13 (see [Simulating a merge before doing it](#simulating-a-merge-before-doing-it)).

| File | Trigger | Resolution |
|------|---------|------------|
| `src/db/migrations/index.ts` | Both sides add a migration using the same number (upstream moves fast — it was already 2 numbers ahead of what looked like the next free slot) | Renumber the local migration to run *after* upstream's highest number, rename the exported `migrationNN` symbol so it doesn't collide with upstream's identically-named export, keep the `name:` field descriptive and globally unique (it's the permanent applied identity — never rename it after it's shipped to any install). |
| `src/db/container-configs.ts` | Both sides add a column to `container_configs` in the same release window (happened here: local added `packages_pip`, upstream added `speed`) | Additive, not either/or — merge both new columns into `SCALAR_COLUMNS`/`JSON_COLUMNS`, the `createContainerConfig` INSERT column list, and its `@param` VALUES list. |
| `package.json` | Pre-existing, from local channel/proxy work (WhatsApp residential proxy, Telegram) | Take upstream's version + re-apply branch-specific deps on top — same recipe upstream's own `BRANCH-FORK-MAINTENANCE.md` uses for its registry branches. |
| `container/agent-runner/src/providers/claude.ts` | Pre-existing, from local channel/proxy work | No established recipe yet — derive one at the next merge and add it here. |

Files that showed up as "both sides changed this" in the simulation but auto-merged cleanly (no markers): `src/types.ts`, `src/container-config.ts`, `src/container-runner.ts`, `src/backfill-container-configs.ts`, `src/cli/resources/groups.ts`, `src/modules/self-mod/apply.ts`, `src/db/db-v2.test.ts`, `src/provider-surfaces.test.ts`. Don't assume clean-merge forever — re-check each at the next sync, since upstream may land something on adjacent lines by then.

## Pre-merge checklist

Before adding a new local migration or touching a hot shared file (`container_configs`, `self-mod/*`, `container-runner.ts`):

1. `git fetch upstream`
2. Check `git ls-tree upstream/main -- src/db/migrations/` for the actual highest migration number before assigning your own — don't just increment from what's in your local tree, upstream is almost always ahead.
3. Preview conflicts without touching the working tree or committing anything:
   ```bash
   git add -A && STASH=$(git stash create "merge preview") && git reset
   MB=$(git merge-base HEAD upstream/main)
   git merge-tree $MB $STASH upstream/main | grep -n "changed in both\|<<<<<<<"
   ```
   `"changed in both"` alone means git auto-merged it (still worth a diff read); a literal `<<<<<<<` marker means a real conflict needing manual resolution — cross-check against the table above.
4. Build and test both sides after the real merge: host (`pnpm run build && pnpm test`), container (`cd container/agent-runner && bun install && bun test`). Auto-merged code can be silently wrong even when git reports no conflicts (upstream's own doc calls this out too).
5. Check `docs/BRANCH-FORK-MAINTENANCE.md`'s conflict table for anything not covered above.

## Simulating a merge before doing it

`git merge-tree <merge-base> <ours> <theirs>` (legacy 3-arg form, not `--write-tree`) does a real 3-way merge purely in memory — no working tree or index changes, nothing to clean up. Useful for asking "will this conflict?" before committing to a change, not just before the actual sync. `git stash create` bundles uncommitted changes (staged + tracked) into a dangling commit object without touching `HEAD` or the working tree, which is what makes step 3 above safe to run mid-task.
