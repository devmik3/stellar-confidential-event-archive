# Stellar confidential event archive (Testnet)

This is the source of the public repository
`devmik3/stellar-confidential-event-archive`. It is developed and tested in the
app's repository (folder `archive-repo/`, tests in `tests/unit/archive-repo/`)
and copied to the archive repository. GitHub Pages serves the archive at
`https://devmik3.github.io/stellar-confidential-event-archive`.

It holds only public on-chain events of the Testnet confidential-token wrapper:
ledger, transaction hash, positions, emitter, and topic and value XDR, plus the
provenance of every ledger interval. It never holds keys, openings, signing
input, app state or balances. Testnet only: never use it for real funds.

> **Status, 2026-12-10.** The collector, the backfill and the app are pinned to
> the upstream `stellar-confidential` 0.8.0 Testnet token,
> `CA642WUED6PACAQGVKSXND3DRSXGR7DP2L7TRHZORPWEPNRVGGN4L4ED`, deployed at ledger
> 5,371,973. The backfill reads every ledger since that deployment from Stellar's
> public data lake; it uses no discovery service and no key. The archive has
> been live since 2026-12-10. **The collector is paused:** the Collect workflow
> is disabled and the archive stops at ledger 6,177,311. Resuming needs one
> repair run (see the runbook) and the workflow enabled again.

## Layout

- `site/`: the published archive. `manifest.json` is the only mutable file; every
  other file is immutable and named by the SHA-256 of its bytes.
- `state/retention.json`: writer-only grace bookkeeping (not published).
- `scripts/`: the collector and generation gate (`cli.ts collect`), the
  republish check (`cli.ts republish`), and `handoff.mjs`, the dependency-free
  writer: it checks the data handed on by the generate job, decides retention,
  and publishes. For the one-time backfill and any outage repair:
  `cli.ts backfill|repair`, which reads every ledger of the range from the
  public data lake (decoded with the pinned `@stellar/stellar-xdr-json` and
  discarded) and keeps every wrapper event of every successful transaction. A
  ledger whose bytes do not hold the wrapper's contract id has no wrapper event
  and is not decoded.
- `.github/workflows/collect.yml`: three jobs on fresh runners.
  - `generate` is read-only and the only job that installs dependencies. It
    hands on the next generation's derived files and nothing else.
  - `write` has `contents: write` and installs nothing. It verifies the
    handoff, reads the hosted manifest itself and decides retention with its
    own clock, commits and pushes, and confirms remote `main` is that commit
    (even when nothing changed). Only then does it upload that committed
    `site/` as the run's only Pages artifact.
  - `deploy` publishes the writer's Pages artifact.
- `.github/workflows/backfill.yml`: manual only (mode `backfill` or `repair`),
  two jobs on fresh runners, no secret, and it never deploys.
  - `generate` is read-only. It installs the pinned dependencies, scans the
    data lake (about half an hour for 550,000 ledgers; the job stops after two
    hours), checks the result against RPC, builds the generation, runs the gate
    and hands on its derived files only.
  - `push-review` has `contents: write` and installs nothing. It checks the
    handoff again and pushes it to `backfill/<run id>` only.

`site/` and `state/` were created by the one-time backfill. Without them the
collector stops without publishing anything.

## Before the first run

1. The workflows are pinned to this repository's numeric id, `1490874966`
   (`gh api repos/devmik3/stellar-confidential-event-archive --jq .id`). In any
   other repository, and while this one is private, every job is skipped before
   a runner starts. GitHub compares the ref in that job condition
   case-insensitively, so a branch named `Main` still gets a runner; each job's
   second step stops it before any checkout.
2. Settings → General → Change visibility → Public. GitHub Pages and free
   Actions minutes need a public repository on the free plan, and the data is
   public on-chain data.
3. Settings → Pages → Source: GitHub Actions.
4. Settings → Actions → General → Workflow permissions: read repository
   contents only, and do not allow Actions to create or approve pull requests.
5. Settings → Rules → Rulesets: one ruleset on the default branch that blocks
   force pushes and deletion. Do not require pull requests there: the `write`
   job pushes each generation to `main` as the Actions bot.

**Republish.** If a run committed to `main` but its upload or deploy failed, run
the workflow on `main` with mode `republish`. It revalidates the committed tree
unchanged against the live anchor and scans nothing. The writer checks that the
handoff is exactly the committed generation's derived files, leaves `site/` and
`state/` untouched (no retention step, so nothing is pruned even if a grace
period expired meanwhile), confirms remote `main` is still that commit, and
deploys that exact tree. The next ordinary collect applies any expiry. If `main`
has moved since the run started, the check fails and nothing deploys. The handoff
records the mode `generate` ran in, and the writer refuses one made in a different
mode, so a wiring mistake between the jobs fails closed.

**First-run check.** On the first manual run and the first scheduled run,
"working" means the `generate`, `write` and `deploy` jobs actually ran (not skipped)
and the hosted `manifest.json` shows the expected newer `scannedThroughLedger`
and a matching anchor. A green run alone is not enough. If any job is skipped,
don't relax the guard; investigate.

## Backfill and repair runbook (devmik)

Use this for the one-time backfill and for every outage repair. It needs no
key, secret or environment.

1. Check the workflow on `main` is the reviewed one.
2. Actions → Backfill → Run workflow on `main`. Choose mode `backfill`, or
   `repair` when the collector fell behind RPC's window. The run chooses its
   own range: from the deployment (or the archive's last ledger) to a ledger
   inside RPC's window.
3. Confirm both jobs ran (none skipped), the branch `backfill/<run id>`
   exists, and `generate`'s gate passed. Then serve the branch's `site/`
   locally and Sync a known account against it (read-only).
4. Review the branch and merge it into `main`. Nothing deploys from the review
   branch.
5. Dispatch the collect workflow on `main` (mode `collect`). It gates the
   merged tree again and deploys it. Confirm the hosted `manifest.json` shows
   the new `scannedThroughLedger` and a matching anchor.
6. Apply the first-run check above: `generate`, `write` and `deploy` actually
   ran and the hosted manifest advanced. A green run alone isn't enough; if any
   job was skipped, don't relax the guard; investigate.

`push-review`'s token has `contents: write`, and under the ruleset above the
Actions bot may also push to `main`. Pushing only to `backfill/<run id>` is
enforced by the reviewed `handoff.mjs`, not by the token's scope.

## Trust limit

The bootstrap and any outage repair are labelled `lake-scan`: every ledger of
the range was read from Stellar's public data lake, and the result was checked
against RPC only over the range's last 10,000 ledgers. An event the lake left
out earlier can't be detected here. The app still verifies both on-chain
commitments before showing a balance. Anyone with write access to this
repository could rewrite its history; they cannot sign for any wallet.
