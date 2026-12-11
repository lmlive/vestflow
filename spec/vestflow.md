# VestFlow specification

Team token vesting distribution on Cardano: a grantor locks a bundle of
assets per team member; each beneficiary claims whatever has vested,
whenever they like; the grantor recovers only what is left unclaimed after
a recovery window that starts after vesting ends.

## Actors

- **Locker (grantor)** — the project/treasury wallet. Creates plans, may
  `Cancel` after `recovery_time`. Cannot touch funds before then.
- **Beneficiary** — the team member. May `Claim` the vested portion from
  `start_time` onward, in as many partial claims as they like.
- Both are pluggable credentials in the underlying ContractsLibrary
  contract (key signature, or a script via withdraw-0 — e.g. a smart-wallet
  treasury as locker). VestFlow's CLI drives the key-credential path.

## Assets and datum

One UTxO per plan at the vesting script address, inline datum:

```
VestingDatum {
  beneficiary: Credential,
  locker: Credential,
  vesting: [{ policy_id, asset_name, total }],   // ada = ("", "")
  start_time: POSIX ms,   // cliff folded in: nothing claimable before
  end_time: POSIX ms,     // fully vested
  recovery_time: POSIX ms // > end_time; locker may cancel strictly after
}
```

The datum is immutable: every partial claim reproduces it byte-for-byte in
the continuation output. The bundle must be sorted, duplicate-free, fully
covered by the locked value, with no unprotected surplus — the lock
builder enforces this because the validator (by design) does not run at
lock time.

## Transactions

- **Lock** (off-chain construction, no script runs): bundle + datum to the
  script address. VestFlow validates the plan first (schedule order,
  positive totals, cliff inside the schedule).
- **Claim** (beneficiary): validity lower bound is the on-chain "now".
  Vested amount per asset is `floor(total * (now-start)/(end-start))`,
  clamped to `[0, total]`. Before `end_time` a continuation output keeps
  `total - vested` under the same datum; at/after `end_time` everything
  is released. Identical plans each keep their own continuation, so plans
  cannot be merged to over-release.
- **Cancel** (locker): validity lower bound strictly after
  `recovery_time`; the whole remainder goes to the locker, no
  continuation.

## Invariants

1. Only the beneficiary can claim; only the locker can cancel.
2. Cumulative claimed per asset never exceeds `vested(now)`.
3. The locker cannot recover anything before `recovery_time`, which is
   after `end_time` — the beneficiary always gets the full window.
4. A malformed lock (shortfall, surplus, bad schedule) is rejected by the
   builder before it can strand funds on-chain.
5. On-chain and off-chain agree on the script: our Aiken wrapper composes
   the ContractsLibrary predicates and compiles to the same hash the
   MeshJS builders pin (verified in docs/EVIDENCE.md).

## What is ours vs the library's

- **ContractsLibrary** (input-output-hk, Apache-2.0): the vesting
  validator logic (`contracts_library/vesting/linear.ak`), datum/redeemer
  encoding, and the MeshJS `lockParts/claimParts/cancelParts` builders.
- **VestFlow** (this repo, new for the hackathon): plan model with cliff
  semantics and validation, batch team-grant import (CSV/JSON), the CLI,
  the local plan registry, status/progress derivation, claim/cancel guard
  rails, the static frontend, and the devnet end-to-end suite.
