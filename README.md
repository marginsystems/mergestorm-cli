# Mergestorm CLI

Review a local git diff with Mergestorm without opening a GitHub PR — for local loops and CI. Diffs are reviewed by the same engine as PR reviews and are charged by usage from the same credit pool (1 credit per $0.04 of model cost). One credit is held while a review runs.

If Mergestorm is useful to you, please star [marginsystems/mergestorm-cli](https://github.com/marginsystems/mergestorm-cli) on GitHub: it helps other developers find it.

Requires **Node.js 22+**.

## Install

Recommended — install from npm (same package the one-liner uses):

```bash
npm install -g mergestorm
mergestorm --version   # confirm install
mergestorm login
# or the short alias (same binary):
mg login
```

Optional curl installer (checks Node 22+, then runs `npm install -g mergestorm`):

```bash
curl -fsSL https://mergestorm.ai/install.sh | bash
mergestorm login
```

After install, both `mergestorm` and `mg` invoke the same CLI.

## Source

This repository is the public source for the [`mergestorm`](https://www.npmjs.com/package/mergestorm) npm package (MIT). Tags match npm versions (`v0.3.108`, …).

```bash
git clone https://github.com/marginsystems/mergestorm-cli.git
cd mergestorm-cli
npm install
npm run build
node dist/cli.js --help
# optional local global link:
npm link
mergestorm
```

Development without a build step: `npm run dev`.

## Interactive shell

On a TTY, bare `mergestorm` (or `mergestorm shell`) opens a branded REPL: a compact **full-width** welcome panel (mark, version, status, usage bar) and a **full-width** bordered input box with a live `/` slash-command dropdown. The welcome panel reflows on terminal resize instead of wrapping or smearing. Non-TTY (CI/pipes) prints usage instead — no hanging prompt.

```
╭──────────────────────────────────────────────────────────────────────────────╮
│  ▀▀▀▀▀▀▀▀▀▀▘  mergestorm v0.3.108                                            │
│ ▀▀▀▀▀▀▀▀▀     ● msk_live_… · maelstrom                                       │
│  ▀▀▀▀▀▀       [████████░░░░░░░░░░░░░░░░░░░░░░] 25% used                      │
│   ▝▀▀▀▀▀      local reviews + stacked PRs · mergestorm.ai                    │
│     ▝▀▀▘      review a diff · usage for tabs · /help for all commands        │
│       ▀       New in v0.3.108: Work in your teams with `mg team`             │
╰──────────────────────────────────────────────────────────────────────────────╯
mergestorm
╭──────────────────────────────────────────────────────────────────────────────╮
│ › /re                                                                        │
╰──────────────────────────────────────────────────────────────────────────────╯
  /review       Review git diff (default origin/HEAD or main or master)

mergestorm> usage
mergestorm> branches
mergestorm> chain
mergestorm> exit
```

Bare command names still work exactly as before (`review`, `help`, `exit`, …) — typing `/` at the start of a line opens a compact autocomplete overlay (aliases folded onto the primary name, Up/Down scroll a viewport, Esc dismisses, Tab completes, Enter accepts a prefix or submits an exact name as typed, Left/Right move the cursor). Arrow-key history, Ctrl+A/E, Ctrl+U/K work as in a regular shell. At the idle prompt, **Ctrl+C twice** (within ~1.5s) exits the shell; a single Ctrl+C clears the line and shows a confirm hint. While `review` / `status` is waiting, Ctrl+C detaches or aborts that wait (job may keep running) — it does not exit the shell. Ctrl+D on an empty line, or `exit` / `quit`, also leave the shell. On a dumb terminal, without color, or when piped, the box falls back to plain ASCII borders (or no shell at all for non-TTY input).

`credits` / `usage` on a TTY open a tabbed **Status / Usage / Jobs / Config** browser (Usage selected): Left/Right switch tabs, Up/Down scroll or select, Enter on a job opens its `status` detail in place, Esc backs out, `q` closes. `status` with no job id opens the same browser on the Status tab. Piped / non-TTY output keeps the static panel: key · plan, a credit bar sized to the terminal, `Resets … (UTC)`, then the last five jobs; `--json` adds `recent_jobs` and is unchanged. `branches` (alias `chains`) lists recently reviewed branches; on a TTY you arrow-select one to open its review-chain timeline. `chain [slug]` shows that timeline directly (defaults to `local/<current-git-branch>`).

## Commands

One-shot subcommands work the same inside the shell and from argv (scripts/CI):

```
mergestorm                      Interactive shell (TTY only)
mergestorm shell                Explicit shell entry
mergestorm login                Sign in via browser and add the account (up to 3 saved)
mergestorm login --start        Print a sign-in URL and code, then exit (agents)
mergestorm login --finish       Store the API key once the code from --start is approved
mergestorm login --key          Paste an existing API key instead (headless/CI)
mergestorm logout               Log out of the active account (or --account <name>) and revoke its key
mergestorm account list [--json]  Saved accounts (up to 3), the active one marked
mergestorm account use <name>   Make <name> the active account
mergestorm account remove <name>  Log out of <name> and revoke its key
mergestorm team [--json]        The team in use
mergestorm team list [--json]   Your teams and your role in each
mergestorm team use <name|id|personal>  Team for commands that name no repository, saved for this login
mergestorm review [base] [head] Review git diff base...head (default: origin/HEAD or main or master)
mergestorm run [options] -- <command>  Run tests or builds on Mergestorm Cloud using Surge minutes
mergestorm box list [--json]    Mergestorm machines that run or wait for your worktrees
mergestorm box stop [<id>]      Stop this worktree's machine, or the one named
mergestorm pr <owner/repo>#<n>  Fetch the latest Vortex PR review (`--start`, `--wait`, `--after-sha`, `--pass`, `--after-pass`)
mergestorm status <job_id>      Fetch a review job (envelope; --json --wait --timeout)
mergestorm status               Tabbed Status / Usage / Jobs / Config browser (TTY)
mergestorm credits [--json]     Usage panel (bar + last 5 jobs); tabbed browser on a TTY
mergestorm jobs [n] [--json]    Recent review jobs (default 10, max 50)
mergestorm branches [n]         Recently reviewed branches (arrow-pick on TTY)
mergestorm chain [slug]         Branch review-chain timeline (default: current branch)
mergestorm whoami [--json]      Active account, key prefix, plan, API base, config path
mergestorm settings [--json]    Read or update account/repo automation toggles (`--repos`, `--repo <owner>/<repo>`; `mergestorm --help` lists every flag)
mergestorm settings --swarm on|off  Run the account's pull request reviews in Swarm mode (a paid plan, or pack credits that remain)
mergestorm settings --swarm-max on|off  Swarm plus a search of the rest of the repository for what the change breaks (charged by usage, more than Swarm)
mergestorm settings --review-language <code>  Language of Vortex review comments, summaries and suggested fixes on GitHub, such as ja or pt-BR (default en; your code stays unchanged; translated reviews use some extra credits; `--repo <owner>/<repo> --review-language <code>|inherit` for one repository)
mergestorm memory list|search|add|update|delete|mode  Manage saved Mergestorm memories (`--json`)
mergestorm skill install [name ...] --claude|--cursor|--agents  Copy the Mergestorm skills into this repo (`mergestorm-run` only by name)
mergestorm thread <slug>        Jobs in a review thread
mergestorm issue create --title <t>  Open a GitHub issue through Mergestorm, no `gh` (`--body`, `--body-file`, `--label`, `--repo`, `--wait`)
mergestorm issue wait <n>       Wait for the next Vortex verdict; exits 0 once approved, 4 with points, 8 stalled (`--after-round R`)
mergestorm issue watch <n>      Background issue wait: silent, then one MS-ISSUE READY / POINTS / STALLED line
mergestorm queue [list] [--json]  List live and recent bounced merge-queue entries
mergestorm queue add <stack-id> [--json]  Queue a stack for verified landing
mergestorm queue front <entry-id|stack-id> [--json]  Move a queued stack to the front of the merge queue (operator-requested)
mergestorm queue rm <entry-id|stack-id> [--json]  Cancel a live merge-queue entry (operator-requested; turns Auto land off)
mergestorm queue pause <owner/repo> [--reason <text>] [--for <90m|2h|1d>] [--json]  Pause the merge queue of a repository for everyone who lands there (operator-requested)
mergestorm queue resume <owner/repo> [--json]  Resume a paused merge queue (operator-requested)
mergestorm stack create [name]  New local stack layer (optional `--onto` / `--trunk` / `--extend` and policy flags)
mergestorm stack submit         Push layers, open PRs (with `gh` when it is signed in, else through the Surge App), register via adopt (optional `--extend`, `--server-side`, policy flags)
mergestorm stack publish        Publish the current branch through Mergestorm with no GitHub credentials (`--base <branch> --extend` to stack, `--status` to read it)
mergestorm stack list [--json]  List registered stacks
mergestorm stack status <stack-id> [--json]  Enriched stack status, checks, blockers, and agent state
mergestorm stack set <stack-id> [--auto-land on|off] [--auto-review|--auto-patch|--auto-resolve-conflicts|--auto-fix-ci on|off|default] [--json]  Per-stack policy
mergestorm stack adopt <owner/repo>#<pr>  Import an existing open PR chain
mergestorm stack restack <stack-id>  Restack descendants
mergestorm stack resume-seam <stack-id> [--json]  Re-queue a stuck seam review at the live head
mergestorm stack ensure-land-pr <stack-id> [--reopen] [--json]  Open or find the land PR for a fully promoted review unit (`--reopen`: also after someone closed it)
mergestorm stack sync <stack-id> [--json]  Re-sync stack topology, CI, and display state from GitHub
mergestorm stack land <stack-id>     Land / promote (into review unit when present)
mergestorm stack close <stack-id> [--yes] [--json]  Close every open PR of the stack without merging and remove the stack (see below)
mergestorm stack wait <stack-id> [--timeout <s>]  Wait for stack attention (default 45s, max 300s; 0 = one snapshot, no wait)
mergestorm stack watch <stack-id> [--until attention|landed] [--ignore <text>] [--max <min>] [--head <sha>] [--json]  Background stack watcher (see below)
mergestorm stack reset --force  Clear local authoring state (not branches/PRs)
mergestorm dismiss <owner/repo>#<n> --head <sha> [--review <id>] --preview   List a Vortex review's finding ids and the seam gate
mergestorm dismiss <owner/repo>#<n> --head <sha> [--review <id>] --finding <id> --reason <text>  Dismiss findings verified wrong, or declined or deferred by the author, the owner or someone with write access unless the account limits that to its owner (`--all` for the whole review, `--evidence <url>`, `--json`)
```

### Watching a stack in the background

`mg stack watch <stack-id>` is for agents that cannot hold a long turn open. Run it as a background command only after confirming that your host can resume the task on completion or output matching `MS-WATCH (ATTENTION|LANDED)`. The process monitors the stack; it does not itself resume a Codex, Claude Code, or Cursor conversation. Without a notification mechanism, keep using bounded `stack_wait` calls or explicitly report that automatic follow-up is unavailable. While it waits it spends no model tokens and talks only to the Mergestorm API, not GitHub.

- It calls `stack wait` in slices of at most 300s and carries the cursor (`enrolled_head_sha`, `after_finished_at`, `bounce_id`, `ci_failure_seen`, `ci_pending_seen`, `queue_stalled_seen`) from one slice to the next.
- It prints nothing while the stack is `waiting` or `in_progress`, including while Cyclone or Vortex holds the blocked PR (`busy[]`, `actAfter: "agents_idle"`).
- On attention it prints `MS-WATCH ATTENTION pr=<n> head=<sha> blocker="<blocker>" repair=<kind>` and exits 3. Attention names the lowest layer with a blocker an agent must fix, on any layer of the stack, not only the current candidate.
- A confirmed landing prints `MS-WATCH LANDED stack=<id> reason=landed` and exits 0. `closed`, `archived` and `not_found` end the watch with `MS-WATCH ATTENTION stack=<id> reason=<reason>` and exit 3. After cleanup, the watcher checks the landed queue record for this stack. A confirmed landing sets both `status` and `watch.reason` to `landed` in JSON. If the lookup fails, `landing_unconfirmed` exits 3. Verify the land PR merged into its target before reporting success.
- A permanent read error is retried once; if the retry fails too, it prints `MS-WATCH ATTENTION failed stack=<id> error="<message>"` and exits 3. Timeouts, 5xx and rate limits are retried, but after 15 minutes with no stack read it prints the same line and exits 3.
- A watch that cannot start (bad flags, a config it cannot read, a crash) prints `MS-WATCH ATTENTION failed` too, so the command never exits without an `MS-WATCH` line unless you stop it (Ctrl+C or an abort, exit 130). Pass each flag as its own word: in zsh an unquoted `$args` holding several flags stays one word and the command refuses it.
- `--head <sha>` enrolls the SHA you just pushed. After fixing a blocker, restart the watcher with it.
- `--ignore <text>` keeps it silent on the first attention whose blocker contains that text (case-insensitive), until the blocker, its PR or its head changes. Use it for a blocker a human has taken over. Repeat the flag for more than one.
- `--until landed` keeps running after an attention, printing each new attention once, and exits only when the watch is done or reads keep failing.
- `--max <minutes>` caps the whole watch; when it runs out it prints `MS-WATCH TIMEOUT` and exits 5. The stack is not landed then.
- `--json` writes exactly one JSON document to stdout: the final `mergestorm.stack_watch/v1` envelope, or `{ stackId, outcome }` when there is none (a repeated failed read, `--max` timeout, or abort). The MS-WATCH marker lines go to stderr, so do not merge the streams (2>&1) before parsing stdout.

```bash
mg stack watch 11111111-1111-4111-8111-111111111111 --head "$(git rev-parse HEAD)"
```

### Bounded stack recovery (`v0.3.73+`)

When a stack hits a recoverable server-side state with no active Vortex or Cyclone run, use the bounded recovery subcommands instead of closing or manually recreating the stack:

- `mg stack resume-seam <stack-id> [--json]` — re-queues a stuck seam review at the live head (`seam_review_stuck`).
- `mg stack ensure-land-pr <stack-id> [--reopen] [--json]` — opens or returns the land PR for a fully promoted review unit (`land_pr_unavailable`). A land PR closed without merging stays closed at that commit (`land_pr_closed`) and the command refuses; `--reopen` opens one again. Agents pass it only when the human says the work should still land.
- `mg stack sync <stack-id> [--json]` — re-syncs stack topology, CI, and display state from GitHub.
- `mg queue rm <entry-id|stack-id> [--json]` — operator-requested cancellation of a live merge-queue entry (turns Auto land off with reason `cancelled`; do not re-arm Auto land automatically unless requested).

Closing a stack stays out of automatic recovery, and a missing or closed stack is never treated as a confirmed landing.

### Pausing the merge queue

`mg queue pause <owner/repo>` holds the merge queue of one repository, for every account that lands there. Anyone who can push to the repository on GitHub can pause and resume it.

- While it is paused, no test and no landing starts, and nothing is sent back. Pull requests can still join, move to the front and leave.
- A CI run that is already going goes on. After the resume the queue reads its result, and lands without another run if the base branch has not moved. A landing that has begun finishes.
- `--for 2h` ends the pause by itself: a whole number with `m`, `h` or `d`, from 1 minute to 30 days. Without it the pause lasts until someone runs `mg queue resume <owner/repo>`.
- `--reason "<text>"` (at most 200 characters) is shown wherever the pause is. A second `pause` replaces the reason and the end.
- `mg queue` shows every paused repository above the entries, and `mg queue --json` has them in `pauses`. `mg queue add` says so when the queue it adds to is paused, and `--json` has that in `pause`.
- Merging on GitHub and `mg stack land` still work.

### Closing a stack

`mg stack close <stack-id>` does what Close does on the dashboard: it closes every open pull request of the stack on GitHub without merging, deletes the stack's `mg-stack-<n>` branch and removes the stack. Your own branches stay.

- It names the pull requests and asks first. `--yes` skips the question.
- With `--json`, or without a terminal, it cannot ask. It then closes nothing and exits 2 unless `--yes` is given.
- When GitHub refuses to close a pull request, it exits 1 and names the ones that are still open. Run it again to retry.
- An agent runs it with `--yes` only when the human asked to close that stack.

### Dismissing a finding

Use `mergestorm dismiss` when a Vortex finding is wrong and you have checked it against the code. It is recorded server side with your GitHub login, the reason, the evidence URL, the scope and the time. Rules:

- You need write access to the repository on GitHub, and the repository must be monitored by your Mergestorm account or the PR must be in one of your stacks.
- `--head` must be the PR's live head and `--review` a Vortex review made at that head. A moved head, another review, or a finding id that is not in that review is refused, and nothing is written.
- Retrying the same dismissal is safe; it reports the earlier record.
- The seam gate clears only when every finding of that integration review is dismissed and the review is still the current seam verdict.
- The Vortex gate at the head clears once every Vortex Blocker (error finding) at the live head is dismissed (every Core review merged into that head, not only the one named), and no Vortex review of the head is still running or incomplete: that head reads as approved for Auto land, the stack watch, the dashboard and Cyclone. A partial dismissal clears nothing. CI and Auto land policy still apply.
- Vortex does not raise a dismissed finding again on the same diff (the same head, or a restack with an unchanged diff).
- With `--json`, the result carries `gate` and, for a stack PR, `watch.next` (the next `stack_wait` call, plus `watch.next.background`, the `mg stack watch` command to run in the background instead).

`mg` is a short alias for `mergestorm` (same binary), e.g. `mg stack create`. Happy path: **create → commit → submit → restack → land**. On review-unit stacks, `stack land` **promotes** the tip into the unit (same gates as the dashboard); otherwise it lands the bottom open PR. `stack adopt` is for importing a chain that already exists on GitHub (legacy / Graphite). Restack/land use the same login key (`/api/v1/stacks`). Unattended landing goes through the merge queue: Auto land queues a stack once it is ready, or you queue it with `mg queue add`.

`stack create` always starts a new single PR from trunk unless you pass **`--extend`**, even when the worktree is still on an earlier PR's branch: it checks out the new branch from `origin/<trunk>` (or local trunk; from `HEAD` when trunk is checked out). It discovers trunk (`main` / `master` / `origin/HEAD`, overridable with `--trunk`) and records `{ branch, parentBranch }` in CLI-managed state under **`~/.mergestorm/stacks/<repo-id>/stack.json`**. The CLI updates this automatically; never edit it. Each worktree has its own authoring state; independent clones stay isolated too. Creating onto trunk with a non-empty active stack starts a new one.

Both paths are one command:

- New stack from trunk: `mg stack create <name>` (from any branch), then `mg stack submit`.
- Grow a stack: `mg stack create <name> --extend` on the branch to stack onto (or `--onto <branch> --extend`), then `mg stack submit --extend` when the parent is a layer of a registered stack. `mg stack publish --base <branch> --extend` does the same for publish.

`--onto` or `--base` with a branch other than trunk and no `--extend` is refused, so nothing is added to a stack by accident. Every create, submit and publish prints which one it made: a new single PR onto trunk, or a layer stacked on its parent.

`stack submit` walks the **active** local stack: `git push -u origin` each layer, opens a PR with `gh` (`--base` = parent or trunk; adopt then moves the bottom of a 2+ PR stack onto `mg-stack-<n>` — leave it there; skips heads that already have an open PR; body from the tip commit — its body under Summary as written, with hard-wrapped lines of a paragraph joined and Markdown unchanged, the subject only when the body is empty, `Co-Authored-By:` and `Signed-off-by:` dropped, then a Test plan stub unless the body has its own Test plan heading, and each Fixes/Closes/Resolves once), registers the stack with `POST /api/v1/stacks/adopt` internally (Mergestorm API key), then drops that local stack entry so the next create onto trunk is clean. Push is always your local `git` credentials. PRs open as you when `gh` is installed and `gh api user` succeeds; otherwise `stack submit` asks the Mergestorm API (`POST /api/v1/stacks/pulls`) to open them as the Mergestorm Surge App on your behalf, after checking your GitHub account has write access, and assigns you. Stacks, the merge queue and Auto land run through Surge, and Cyclone is the auto-patch App. Without Surge, submit stops before pushing and prints the server's message, which names the App to install and links its install page. `mg settings` prints a `Stacks, merge queue, Auto land` line when the server reports whether that App is ready.

#### Publishing without GitHub credentials

`mg stack submit --server-side` and `mg stack publish` are for a machine that can reach Mergestorm but cannot authenticate to GitHub, such as a cloud coding sandbox. They never run `gh`, `git push` or `git fetch`. `mg` reads your commits from the local repository and sends them to Mergestorm with your API key; Mergestorm writes those exact commits and the branch on GitHub as the Surge App, opens a ready pull request, and registers the stack. Surge must be installed on the repository and your linked GitHub account needs write access to it.

The stack is registered with Auto land on for a new stack (`--auto-land off` to keep it off). Inside a Breeze chat (`MERGESTORM_CHAT_ID`) a new stack starts with Auto land off instead, and `--auto-land on` turns it on. Auto patch and Auto review follow the stack, repository and account settings like any other stack; `--auto-patch` and `--auto-review` pin them on the stack after it is registered. Send later commits with `mg stack publish`.

```bash
mg issue create --title "The thing is broken" --body-file issue.md --label bug --json   # no gh
mg stack create my-fix --onto main      # local only
git commit -am "Fix the thing"
mg stack submit --server-side --json    # branch, PR and stack, no gh and no push
git commit -am "Address a finding"
mg stack publish --json                 # appends the new commit to the published branch
mg stack publish --status               # absent | pushed | opened | registered
```

- **Issues too.** `mg issue create` opens the issue a PR needs through the same Surge App, with existing labels only. Running it again with the same title returns the issue it already opened. Put `Fixes #<n>` in the commit message; `stack submit` carries it into the PR body.
- **Issue reviews first.** On a repository with Vortex issue reviews on, Vortex reviews each new issue before any PR. `mg issue wait <n>` (or `mg issue create --wait`) waits for that review: it exits 0 once the issue is approved, or exits 4 with the numbered points to answer. Reply once in a comment on the issue, accepting each blocking point's suggested fix or saying why not, then run the printed `mg issue wait <n> --after-round <r>` once: it never hands back the verdict you already saw, and exits 8 with `MS-ISSUE STALLED … reason=…` if no round starts within 10 minutes. An issue with no review at all stalls after 2 minutes with `reason=no_review_started`: tag `@mergestorm-vortex` once in a comment on the issue to start one, then wait once more. `mg issue watch <n>` is the same wait as a silent background command, like `mg stack watch`. Never poll GitHub with `gh` or sleep loops while you wait. Vortex re-checks only the blocking points, once, and approves the issue. Notes never block; the PR review checks them against the code. A person can approve early with an issue comment whose first line is `mergestorm-issue: approve`. `stack submit` refuses to open a PR whose tip commit links an issue that is not approved yet, or links no issue at all while issue reviews are on.
- **Exact contents.** Every commit travels with its Git tree SHA and the whole content of each changed file, so binaries, deletions, renames, executable bits and symlinks arrive unchanged. Mergestorm moves the branch only when GitHub builds the same tree, and `mg` checks the returned tree against your local branch.
- **Never overwrites surprises.** `mg` looks at the branch on GitHub first. If its files match one of your local commits, only the commits after that one are appended. If they match none (someone else pushed, or you rebased), `mg` stops with `head_changed`; `--replace-head <sha>` replaces exactly that head and nothing else. Mergestorm refuses `main`, `master`, the default branch, protected branches and its own `mg-stack-*`, `mg-park-*` and `mq-batch-*` branches.
- **Safe to run again.** After a timeout or an error, run the same command again. It finds the branch, pull request and stack it already made and finishes the missing step; it does not create duplicates.
- **Read-only home directory.** `mg` keeps the saved login and the local stack state of `stack create` / `stack submit` under `~/.mergestorm`. Where the home directory cannot be written, set `MERGESTORM_HOME` to a writable directory (outside the repository) and every command uses that instead. `MERGESTORM_API_KEY` supplies the key without `mg login`.
- **Several accounts.** `mg login` keeps up to three accounts signed in; `mg account use <name>` picks the active one, and `--account <name>` or `MERGESTORM_ACCOUNT` runs one command as another.
- **Limits.** 20 commits, 500 changed paths, 2 MiB a file and 8 MiB in total per publication. Submodules and merge commits are refused with the path or the reason. `stack submit --server-side` publishes the first two layers of a stack; a third layer needs a park freeze, which this mode does not create, so add it once the first two are registered.

If local authoring state is stale or malformed, use `mg stack reset --force`; this clears only pre-submit CLI state and never deletes branches, PRs, or registered stacks.

### `login`

Runs a browser device-authorization flow: prints a short code, opens `https://mergestorm.ai/cli/auth`, and — once you approve — mints an API key and saves it as an account in `~/.mergestorm/config.json` (mode `600`), or in `$MERGESTORM_HOME/config.json` when `MERGESTORM_HOME` is set. No key copy/paste needed. The account is named by its GitHub login (or its email when there is no GitHub login), as `mg whoami` reports it, and becomes the active account.

Up to three accounts can stay logged in at once. `mg login` again adds another account, or replaces the key of an account that is already saved. A fourth login is refused with the three names; remove one first. A login saved by an older `mg` migrates on first read into an account named by its key prefix (`msk_live_abcd`), and takes its real name the next time a command such as `mg whoami` reaches the API. The file also keeps the active account's key at its top level, so an older `mg` or `mergestorm-mcp` on the same machine keeps signing in as the active account.

For headless or CI environments, use `mergestorm login --key` to paste an existing `msk_live_…` key (create one on the dashboard [Settings → API keys](https://mergestorm.ai/settings#api)). On a TTY the paste is hidden (not echoed); the CLI verifies the key with the API before saving.

For an agent, which cannot sit in a prompt while a person signs in, use two steps. `mergestorm login --start` prints the URL and the short code and exits. Give both to the account owner, who opens [mergestorm.ai/cli/auth](https://mergestorm.ai/cli/auth) on any device, signs in, and approves the code. Then `mergestorm login --finish` stores the API key. The code lasts 10 minutes, and `--finish` can be run again if it is interrupted before the approval.

### `account`

```bash
mg account list            # saved accounts, the active one marked ● (--json for machines)
mg account use work        # make "work" the active account for every later command
mg account remove work     # log "work" out: revoke its API key and drop it
```

Every command runs as the active account. To run one command as another saved account without switching, pass `--account <name>` anywhere on the command line (`mg --account work stack submit`, `mg whoami --account work`), or set `MERGESTORM_ACCOUNT=<name>`; the flag wins over the variable, and both win over the active account. An unknown name stops the command and lists the saved accounts. `MERGESTORM_API_KEY` still overrides every saved account. The `mergestorm-mcp` server reads the same store, so `MERGESTORM_ACCOUNT` in its environment picks the account it serves.

### `team`

One login works for your own repositories and for every team you are in. A command about a repository, a review or a stack runs in the account that has it, uses that account's credits and follows your role there, as on the website. Your own account wins when it has the repository too. Nothing to set up.

Commands that name no repository (`credits`, `whoami`, `jobs`, `branches`, `settings`, `queue`, `stack list`) use your own account until you choose a team:

```bash
mg team list               # your teams, your role and their ids; the one in use marked ● (--json for machines)
mg team use "Acme"         # use Acme for these commands from now on (a name or an id)
mg team use personal       # back to your own account
mg --team Acme credits     # one command in Acme; anywhere on the command line
```

These commands print the team they used, and their `--json` output has a `workspace` object. `mg review` prints the team that pays.

- **Order.** `--team` wins over `MERGESTORM_TEAM`, and both win over the repository or id in the command. The team saved with `team use` comes last: it never moves a command about a repository that another account has. When several of your teams have the same repository, it decides; without one, the command stops and lists them.
- **Checked.** With `--team` or `MERGESTORM_TEAM`, `mg` checks that the server answered for that team and stops when it did not.
- **Yours only.** `run`, `box`, `memory`, `login`, `logout` and `account` always use your own account. They refuse `--team` and ignore `MERGESTORM_TEAM`.
- **Saved per login** in `~/.mergestorm/teams.json`. It is not used when `MERGESTORM_API_KEY` supplies the key; set `MERGESTORM_TEAM` there.
- **Sign-in rules.** A team can ask for two-factor, company sign-in or a fresh session. When it refuses a command for that, confirm your sign-in for the team on mergestorm.ai, then run `mg login` again.

### `logout`

Logs out of the active account (or the one named with `--account`): revokes that API key on the server when it can, then drops the account from the store. The next saved account, if any, becomes active. `mg account remove <name>` does the same for a named account.

### `review [base] [head]`

Collects `git diff base...head` (default: discovered trunk — `origin/HEAD`, `main`, or `master`), attaches the changed file contents (up to 40 files, skipping files > 400 KB), submits the job, and polls until it finishes (~8 min max — a swarm review can exceed 3 minutes). A review reads at most 40 changed files. When a diff has more, the output says `Files: 40 of 566 read in full, 526 not read`, the verdict is never `approve`, and `--json` lists the files in `findings.coverage`; review a smaller range to cover them. The thread slug defaults to the current branch (`local/<branch>`). In GitHub Actions, where the checkout is on no branch, each pull request has its own thread (`github/pull/<number>/<owner>/<repo>`); any other checkout on no branch uses the commit. Pass `--thread` to override so follow-ups chain on a chosen slug. The CLI still does not scan a repo folder for review context. Vortex reads house-rule files (`AGENTS.md`, `CLAUDE.md`, alwaysApply Cursor rules) on GitHub pull requests only; a local review does not.

```bash
mergestorm review              # discovered trunk (origin/HEAD, main, or master)...HEAD
mergestorm review develop      # develop...HEAD
mergestorm review main feat/x  # main...feat/x
mergestorm review main --swarm on
mergestorm review --swarm-max  # search the whole repository for what the change breaks
mergestorm review --json --context "focus on auth" --context-file docs/adr/007.md
```

`--swarm` turns Swarm mode on or off for the first review: `off` runs a standard Vortex review; `on` enables Swarm mode for deeper first-pass coverage. Both are charged by usage. `normal` and `max` are older names for `on` and still work. Omit it to use the signed-in user's saved swarm mode, set in the dashboard or with `mergestorm settings --swarm on|off`. Swarm needs a paid plan, or pack credits that remain; without either the review runs as `off`. Status and job output show `Swarm: <mode>`.

`--swarm-max` runs Swarm Max, the deepest mode: Swarm runs as usual, and Vortex also searches the rest of the repository for what the change breaks and lists more findings. It runs only when you pass the flag, takes no value, is charged by usage (more than Swarm), and needs a paid plan or pack credits that remain. The CLI packs the files of the head commit and the diff and uploads them; uncommitted and ignored files are never sent, and images, archives, build output, dependency folders and files over 1.5 MB are left out. The limits are 100 MB compressed, 1 GB and 200,000 files unpacked, and a 32 MB diff. The upload is deleted when the review finishes, or after 24 hours. The wait is 30 minutes unless you pass `--timeout`. The further findings are printed last, under "More findings", and have `listed: true` in `--json`.

`--router` and `--specialists` are no longer used: Vortex specialists were replaced by swarm mode. Both flags are still accepted so old scripts keep working; passing either prints one notice on stderr and sends nothing for it.

`--context` is author guidance (or `--context -` to read stdin). `--context-file` is repeatable up to 10 files (16 KB each, 60 KB total). `--idempotency-key` replays a prior 202 for the same key. `--webhook-url` must be https; the one-time `webhook_secret` is printed only in `--json` output. Webhook delivery is best-effort (no retry).

Exit codes for `review` and `status`:

| Exit | Meaning |
|------|---------|
| 0 | Success (`completed` or `no_changes`) |
| 2 | Usage / bad flags |
| 3 | Quota (`402` or `quota_exceeded`) |
| 4 | Failed job or other submission error |
| 5 | Poll / request timeout |
| 6 | Auth (missing or invalid API key) |
| 7 | Rate limited (`429`) — wait `retry_after_seconds`, or check a running review with `mergestorm jobs` / `status` |

In the interactive shell, Ctrl+C during the wait detaches (job keeps running) — use `status <job_id>` later.

### `run` / `box`

`mergestorm run -- <command>` runs a command on Linux, streams the output to your terminal and returns the command's exit code. For a remote browser and interactive input, connect the [local MCP server](https://github.com/marginsystems/mergestorm-mcp#client-setup).

[Mergestorm Cloud](https://mergestorm.ai/docs#mergestorm-cloud) is available with an active paid plan, a paid-plan trial or a [minute pack](https://mergestorm.ai/billing) from $5 with no subscription. Sign in with the account owner's key. A delegated team key does not unlock machines. NVIDIA access is restricted.

Linux browsers and command machines share one limit per account.

| Concurrent machines | Billing plan | API plan key |
| --- | --- | --- |
| 2 | Starter, Builder, Solo (legacy) | `starter`, `builder`, `solo` |
| 4 | Team, Team (Legacy), Pro, Ultra | `scale`, `team`, `pro`, `maelstrom` |

Linux uses the same Surge minutes as CI, included minutes first and purchased minutes second. The default machine (4 vCPUs) uses 2 Surge minutes per billed minute and initially holds 20. A full machine (8 vCPUs) uses 4 per billed minute and initially holds 40. The balance and spend cap need room for the hold. Unused minutes are released when the machine ends.

Setup, builds and time with a browser open count. A process a finished command leaves behind counts only for the processor time it uses. Queue time is free. We round total usage up to whole minutes once per machine. For example, 3 minutes and 10 seconds on the default machine use 8 Surge minutes.

```bash
mergestorm run -- npm test
mergestorm run -- "npm run build && npm test"        # one quoted argument is a shell line
mergestorm run --size full --timeout 1800 -- npm run test:e2e
mergestorm run --env API_TOKEN --fetch 'coverage/**' -- npm run coverage
mergestorm run --fetch 'coverage/**'                 # only bring files of an earlier run back
mergestorm run --resume <run id>                     # read a run again after the connection was lost
mergestorm box list
mergestorm box stop                                  # end this worktree's machines now
```

- **What is sent.** Mergestorm sends a Git snapshot of your worktree, including uncommitted changes and untracked files. Your files and Git index stay untouched. Git-ignored untracked files stay local, and so do the temporary files of a `--fetch` (`.mergestorm-fetch-*`). Tracked files can still upload even if an ignore rule matches them. Git LFS content and submodules are not sent.
- **Secret files.** Of files that look like secrets, Mergestorm sends only the version in `HEAD`. New ones and local edits to them stay on your machine, and stderr names each one. These names count: variables (`.env`, `.env.*`, `prod.env`, `.envrc`, `.dev.vars`), private keys (`*.pem`, `*.key`, `id_ed25519`), logins (`.netrc`, `.git-credentials`, `.pypirc`, `.pgpass`, `.htpasswd`, `credentials.json`, `client_secret*.json`, `service-account.json`, `.aws/credentials`, `.kube/config`, `.docker/config.json`) and Terraform state. Examples such as `.env.example` are sent. So is `.npmrc`, because an install of private packages needs it. Other names are not recognized, so check your worktree. To keep any other new file on your machine, ignore it in Git. `.git/info/exclude` does that without a change to the repository.
- **Local disk space.** Each run or browser preview stores new snapshot objects in a temporary directory and removes it after sync. Large uploads still need free space while they run. A later upload to the same machine can use a bounded local list of Git object IDs to skip content the machine already has. If the machine reports missing objects, Mergestorm retries with a full upload.
- **Size limits.** One upload of source can have 510 MiB, compressed. With more, the command does not run: add large files that it does not need to `.gitignore` or `.git/info/exclude`. When Git already tracks one, also remove it with `git rm --cached` and commit that. One file that comes back can have 510 MiB too. A larger one is named, and the others still come back.
- **Where it runs.** Each worktree has its own box. A run that follows within 2 minutes (6 on `nvidia`) finds the installed dependencies still there, and build output that Git ignores. It removes other files that earlier commands left behind, so fetch those first. Without another run the box ends after that time, so put related commands in one run, and end it yourself with `mergestorm box stop` when the work is done, unless another session still uses this worktree. The command starts in the same subfolder. JavaScript dependencies are installed first, and again when the lockfile changes or `node_modules` is gone. `--setup <command>` replaces that step. It runs again when the command or a lockfile in its folder or above it changes (`uv.lock`, `requirements.txt`, `Cargo.lock` and others count too), or when the `node_modules` or `.venv` it made is gone. `--no-setup` skips the step. The command gets no input.
- **Several runs at once.** Runs of one worktree share its box. With the same files they go side by side. When files changed in between, the new run waits until the earlier commands have ended and the files they bring back are here. Then it gets the files as they were when you started it. stderr says why it waits, and the wait counts toward `--timeout`. To test two states at the same time, use two git worktrees: each has its own box.
- **Options.** `--size large|full` is 4 or 8 vCPU (default `large`). `--size nvidia` is a second box of the worktree with a real graphics card, see below. `--timeout <seconds>` limits the command (default 3600, at most 21600, which is 6 hours). `--wait <seconds>` limits the wait for a machine (default 1800). `--env NAME` passes the local value of one variable and can be repeated. Names that start with `MERGESTORM_` are refused, so that your API key stays on your computer.
- **Waiting.** Each account has separate limits for assigned machines and queued requests. If the queue fills, `mergestorm run` retries automatically. The same `--wait` budget covers joining the queue and getting a machine. Use `--wait 0` for one immediate request or Ctrl-C to stop waiting.
- **Files back.** `--fetch <pattern>` (repeatable) brings back files the command wrote, whatever its exit code. A pattern is relative to the current folder: `*` and `?` stay in one folder, `**` crosses folders, and everything else is literal. Quote it so your shell does not expand it. Broad patterns such as `**`, `*.json` or `./*` leave hidden names (`.mcp.json`, `.github/`) and git hooks in the box, and stderr names them. A pattern brings them back when it starts with a name, such as `dist/**`, or has a name in it that starts with a dot, such as `.github/**` or `**/.vite/*`. A file that was sent and that changed here while the command ran keeps your version and counts as a file that did not come back. stderr names the sent files that were replaced. Files that were not sent, such as build output, are replaced without a question. Files are only written inside the worktree, never through a symlink and never into `.git`.
- **Files of an earlier run.** `mergestorm run --fetch <pattern>` without `--` and a command only brings files back from this worktree's running box (with `--size nvidia` from the NVIDIA one). It sends nothing, starts nothing and changes nothing in the box. It works until the box ends. When your worktree changed since the last run, a file that was sent is never replaced: move your version away to get the one from the box. It exits 0 only when every pattern matched and every file came back.
- **Lost connection.** After 3 minutes without an answer `mergestorm run` exits with 75, and the command goes on in the box. It does the same when the output cannot be written, for example to a file on a full disk. stderr then names `mergestorm run --resume <run id>`. Call it in the same worktree: it prints the output from the start, waits for the end and exits with the command's exit code. It sends nothing and starts nothing. `--fetch` and `--json` work with it, and Ctrl-C stops the command as in a normal run. Closing the output (`| head`) leaves it running. The box knows the commands that still run and the last 30 that ended, until the box ends. Closing your terminal leaves a command running too. When you do not have its id, pass a made-up one of at least 8 letters, such as `mergestorm run --resume last-runs`: the answer names the last runs the box knows.
- **Restricted GPU access.** `--size nvidia` runs the command on Windows with an NVIDIA GPU, usually an L4, and 4 vCPU, to measure or look at WebGL and WebGPU pages. A day has a limited number of GPU minutes. A run prints how many are left and which card it got. Compare frame rates only between runs on the same card. Chrome, Firefox, Node and Git are installed, the command runs in Git's `bash`, and packages with native parts are installed again there. `measure-page <address or folder>` is installed there: it opens the page in Chrome and reports frames per second, frame times, draw calls, the load of the card and the processor, and a picture, for example `mergestorm run --size nvidia --fetch 'measure/**' -- "npm run build && measure-page dist"`. When you start a browser yourself, open it with a window and without `--use-gl` or `--use-angle`, and trust a number only when the WebGL renderer names NVIDIA. There are few of these machines and they are often sold out, so the wait can be long.
- **What a machine has used.** `mergestorm box list` shows the Surge minutes of each machine so far. A machine that says `running (no Surge minutes left)` or `running (spend cap reached)` takes no new command and ends within 10 minutes, unless you buy minutes or raise the cap. Fetch the files you need before then. With `--json` the fields are `surge_minutes` and `billing_hold` (`balance`, `cap` or `null`).
- **Stopping.** The first Ctrl-C (or SIGTERM) requests a stop and keeps printing until the command ends. A second one requests a forced stop and exits. If the box does not confirm it within 2 seconds, stderr says so and names `--resume`.
- **`--json`** prints a summary (`box_id`, `run_id`, `exit_code`, `timed_out`, `started`, seconds waiting, syncing and running, `bytes_sent`, `fetch`) as the last line of stderr. `started` is false when the command never ran, also when its run was stopped or reached its time limit while it waited for an earlier one. `timed_out` is true only when the box reports a timeout. A command can also exit with 124 on its own. stdout stays the command's own. `fetch` is `null` when no files were asked for or the command gave no result. Otherwise it holds `complete`, the number of files `written`, the names in `replaced`, `kept` (private files of yours) and `hidden` (left in the box), `failed` with a `path` and a `reason` each, the patterns in `not_found`, and `error` when fetching stopped as a whole.

`mergestorm skill install mergestorm-run --claude` (or `--cursor`, `--agents`) copies a skill into the repository that makes a coding agent send its tests, builds and typechecks to a machine by itself.

For interactive previews, the [Mergestorm stdio MCP server](https://github.com/marginsystems/mergestorm-mcp) provides `browser_queue`, `browser_open`, `browser_act`, `browser_snapshot` and `browser_close`. Each browser has its own profile and starts muted. Linux gets a dedicated box by default. Set `size: "nvidia"` for visual checks in Chrome on a GPU shared with other browsers on your account. Use `browser_queue` to check shared capacity without joining or starting a machine. While waiting for a slot, pass `next_args` to `browser_snapshot` for your queue position. Builds run on Linux. For frame timings, batch measurements on an exclusive GPU with `mergestorm run --size nvidia`. Close your preview with `browser_close`. Stopping the regular boxes by worktree leaves browser sessions alone.

`mergestorm run` never runs the command on your computer. When there is no machine, it says that the command did not run and exits 75, and you decide what to do.

| Exit | Meaning |
|------|---------|
| the command's | The command ran and ended (128 + n when a signal ended it) |
| 2 | Usage / bad flags |
| 75 | The command did not run, its result is unknown because the connection or the box was lost, the output could not be written or `mergestorm box stop` ended it, or it passed but a `--fetch` file did not come back; stderr says which. Without a command: not every file came back |
| 124 | `--timeout` ended the command |
| 130 | A second Ctrl-C, or one before the command started (143 for SIGTERM) |

### `status <job_id>`

Fetches a job by id. One-shot default (and `--json` in either mode) prints the same `mergestorm.review_job/v1` object as `review --json`. `--wait [--timeout seconds]` polls until the job finishes; timeout is exit 5 with the id in the object. In the shell, default output is pretty (swarm mode and models, specialists that ran on older jobs, and credits).

### `credits` / `jobs` / `whoami`

Require a logged-in key and API support for `GET /api/v1/me` and `GET /api/v1/reviews`. Older API deployments degrade gracefully (banner shows local key only).

### `branches` / `chain`

`branches` calls `GET /api/v1/threads` for recently active review threads (branches). On a TTY it opens an arrow-key selector; Enter loads that thread's job timeline. `chain [slug]` is the direct timeline view — omit the slug to use `local/<current-git-branch>` (same slug `review` stamps).

## Environment

| Variable | Purpose | Default |
|----------|---------|---------|
| `MERGESTORM_API_KEY` | API key (overrides every saved account) | — |
| `MERGESTORM_ACCOUNT` | Saved account to run as; `--account <name>` on a command wins over it | the active account |
| `MERGESTORM_TEAM` | Team to run in, by name or id, or `personal`; `--team <name>` on a command wins over it | the account that has the repository, else the team saved with `team use`, else your own |
| `MERGESTORM_API_URL` | API base URL | `https://api.mergestorm.ai` |
| `MERGESTORM_HOME` | Directory for the saved login and local stack state, for machines whose home directory is read-only | `~/.mergestorm` |
| `NO_COLOR` | Disable ANSI colors | — |

## Verify (public source vs npm)

Build **only** from [marginsystems/mergestorm-cli](https://github.com/marginsystems/mergestorm-cli). Tags there (`vX.Y.Z`) match npm versions. Compare your local pack to the registry hashes below (or `npm view mergestorm@VERSION dist`).

| npm | Public git tag | Public commit | npm `dist.shasum` (sha1) | npm `dist.integrity` |
|-----|----------------|---------------|--------------------------|----------------------|
| `0.3.9` | [`v0.3.9`](https://github.com/marginsystems/mergestorm-cli/tree/v0.3.9) | `89eaebc29cf793db52baf3e9af0f2bed6e42e458` | `f904f4f642a07c0f9716fe36ed9e5a813be47530` | `sha512-zkbEhwkog13xC70LcM77bWFzLTyoE7Q81daaxz/1Gk3IqVyEoyhKpR+PAtfTp+Mk3MqJ7yVhvZ8/9UG4hpT/Dw==` |

```bash
git clone https://github.com/marginsystems/mergestorm-cli.git
cd mergestorm-cli
git checkout v0.3.9
git rev-parse HEAD   # expect 89eaebc29cf793db52baf3e9af0f2bed6e42e458
npm ci
npm run build
npm pack
shasum -a 1 mergestorm-0.3.9.tgz
# expect f904f4f642a07c0f9716fe36ed9e5a813be47530
# also: npm view mergestorm@0.3.9 dist.shasum dist.integrity
```

After each release, the new row’s git commit is the public `v*` tag tip; shasum/integrity come from the npm registry for that version.

## See also

- [Public source — mergestorm-cli](https://github.com/marginsystems/mergestorm-cli)
- [Docs — Review Jobs API & CLI](https://mergestorm.ai/docs#review-jobs-api) — product docs on the site.
- [npm — mergestorm](https://www.npmjs.com/package/mergestorm)
