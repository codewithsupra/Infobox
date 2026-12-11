---
description: Verify the current build unit (typecheck, tests, scope of changed files). Report only, never fixes.
argument-hint: "[unit number 1-7]"
allowed-tools: Bash(npx tsc --noEmit:*), Bash(npm test:*), Bash(git diff --name-only:*), Bash(git ls-files --others --exclude-standard:*), Read
---

Run the three verification checks below for build unit `$ARGUMENTS` (a number from BUILD_SEQUENCE.md; if no argument is given, read BUILD_SEQUENCE.md and ask which unit is current before running anything).

**Report only. Do not fix, edit, stage, commit, install, or retry anything**, even if a failure looks trivial. Run each check, record the result, and move on to the next check even if an earlier one fails.

## Check 1: Typecheck

Run `npx tsc --noEmit`.

- Exit 0: report PASS.
- Non-zero: report FAIL and list each type error (file, line, message). Report the exit code too, since `TS18003: No inputs were found` is a failure if the unit should have added source files.

## Check 2: Tests

Run `npm test`.

- Report the number of tests passed, the number failed, and the number skipped.
- For every failure, quote the test name and its failure message.
- Report FAIL if the command exits non-zero, any test fails, or any test is skipped (the build sequence requires no skipped tests). Otherwise PASS.

## Check 3: Scope of changes

Run `git diff --name-only` to list tracked files modified since the last commit. Also run `git ls-files --others --exclude-standard` to list new untracked files (`git diff` alone does not show files a unit newly creates). List every file from both commands.

Flag any file outside the expected scope for the current unit. Expected scope comes from CLAUDE.md and CONTRACT.md §6:

- The server logic session owns `src/` and `api/` (including `src/db/` and `src/types/`); tests go in `tests/`.
- The schema session owns `migrations/` and `types/` and must never touch `src/db/`.
- Per unit: 1 `src/providers/` and `src/types/`; 2 `src/providers/gmail/`, `src/db/`, `src/middleware/`, `api/v1/auth/`; 3 `src/sync/` and `src/types/`; 4 `src/webhook/`, `src/sync/`, `api/webhook/`; 5 `src/send/` and `src/providers/gmail/`; 6 `api/` and `src/middleware/`; 7 `tests/integration/`.
- Always acceptable: matching tests under `tests/unit/` or `tests/integration/`, and `package.json` / `package-lock.json` only when the unit genuinely adds a dependency or script.
- Always unexpected: `CONTRACT.md`, `BUILD_SEQUENCE.md`, `CLAUDE.md`, `.env*`, `tsconfig.json`, anything under `migrations/` or `types/` during a server-logic unit, and files for a later unit. Flag these by name with the reason.

Check 3 is PASS only if no file is flagged.

## Output

Print a short table of the three checks with PASS or FAIL, then the details above for anything that failed or was flagged. End with exactly one of:

- `UNIT VERIFIED`: all three checks pass and no unexpected file modifications.
- `UNIT FAILED`: followed by a bulleted list of the specific failures (failed check, error or test names, flagged files).
