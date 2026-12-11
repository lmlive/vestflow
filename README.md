# VestFlow — team token vesting on Cardano

**Linear vesting distribution for Cardano teams, built with
[cardano-init](https://github.com/input-output-hk/cardano-init) +
[ContractsLibrary](https://github.com/input-output-hk/contracts-library).**

Every Cardano project that pays contributors in tokens needs vesting, and
most teams still run it from a spreadsheet and manual transfers. VestFlow
turns a team's grant table into on-chain vesting plans in one command:
each member's bundle is locked in a ContractsLibrary linear-vesting UTxO,
streams to them linearly (with an optional cliff), can be claimed in part
or in full at any time, and can only be recovered by the grantor after a
recovery window that starts *after* vesting ends. No custodian, no
spreadsheet, no "trust us, it's locked".

Built for the Cardano DevX Hackathon (Dec 2026).

## Team

- Ming Li ([@lmlive](https://github.com/lmlive)) — product, protocol integration, frontend

## How it works

```
grant table (CSV/JSON) ──► VestFlow CLI ──► lock tx per member
                                              │
                              vesting UTxO (inline datum, script address)
                                              │
              beneficiary ──claim (partial/full, any time)──► vested portion
              locker ──────cancel (only after recovery)────► remainder
```

- **Plan** = one member's grant: beneficiary, asset bundle (ADA and/or
  native tokens), start, optional cliff, end, recovery time.
- **Cliff**: nothing claimable before the cliff; from the cliff the full
  amount streams linearly to the end.
- **Registry**: a plain JSON index (`vestflow-plans.json`) of plans,
  datums, UTxO references and claim history. No secrets; share it with
  the team or import it into the frontend.
- **Frontend** (`web/`): static dashboard — progress bars, claimable
  amounts, registry import, plan form that generates the exact CLI
  command. It never signs; signing stays in the CLI/wallet.

## Quick start

Prerequisites: `just`, Aiken v1.1.24, Node ≥ 22, a JDK/JRE 21 for the
local devnet. `cardano-init doctor` checks your machine.

```bash
just build          # on-chain (Aiken) + off-chain (MeshJS)
just test-on-chain  # aiken check
just test-off-chain # unit tests (plan math, guards, batch import)
```

### Run the full loop on a local devnet

```bash
just -f devnet/Justfile dev        # Yaci devnet; writes INDEXER_URL to .env
cd off-chain
cp .env.example .env.local         # set MNEMONIC to any throwaway wallet
npx tsx src/cli.ts status
npx tsx src/cli.ts create --label "Alice — engineering" \
  --beneficiary addr_test1… --ada 12000 \
  --start 2027-01-01 --cliff 2028-01-01 \
  --end 2031-01-01 --recovery 2031-07-01
npx tsx src/cli.ts batch ../examples/team-grants.csv   # whole team at once
npx tsx src/cli.ts list
npx tsx src/cli.ts claim  --plan alice-engineering     # beneficiary wallet
npx tsx src/cli.ts cancel --plan alice-engineering     # locker, after recovery
```

### End-to-end test (devnet)

```bash
just test-integration   # spins up Yaci, runs lock→partial→full claim + cancel
```

### Frontend

```bash
just frontend   # serves web/ at http://localhost:8081
```

### Public testnet (preprod/preview)

No API key needed: with `INDEXER_URL` blank and no `DEMETER_API_KEY`, the
CLI uses our keyless Koios REST provider (`off-chain/src/koios.ts`;
MeshJS's bundled KoiosProvider does not run under Node). Verify read-only,
no mnemonic required:

```bash
cd off-chain
npx tsx src/cli.ts probe --network preprod
npx tsx src/cli.ts probe --network preprod --address addr_test1…
```

To create a plan on preprod, fund a wallet with test ADA, put its
`MNEMONIC` in `off-chain/.env.local`, and run e.g.
`npx tsx src/cli.ts create --network preprod --beneficiary addr_test1… …`.
(`DEMETER_API_KEY` still works and takes precedence when set;
`VESTFLOW_PROVIDER=koios|demeter` forces a provider.)
The vesting script address is the same on every test network:
`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`.

**Live on preprod** (2026-12-11): plan `vestflow-preprod-demo-grant`
(10 ADA, cliff 2026-12-13, linear to 2026-12-18, recovery after
2027-01-18) locked in tx
[`f8dd2447a259d91c3a4e88baee0cd9a42284ddc4907ce0d1d108f50c542d28aa`](https://preprod.cardanoscan.io/transaction/f8dd2447a259d91c3a4e88baee0cd9a42284ddc4907ce0d1d108f50c542d28aa)
at the script address above. See `docs/EVIDENCE.md` for the full
devnet + preprod evidence.

![VestFlow frontend (demo data)](docs/frontend.png)

## Architecture

| Component | Stack | What it does |
|---|---|---|
| `on-chain/` | Aiken v1.1.24, Plutus V3 | `vestflow_vesting` validator: thin dispatch over ContractsLibrary predicates |
| `off-chain/` | MeshJS 2 + `@contracts-library/meshjs` 0.2 | Plan model, batch import, registry, CLI, tx building |
| `devnet/` | Yaci DevKit | Local chain for integration tests |
| `web/` | Static HTML/CSS/JS | Dashboard, registry import, CLI command generator |
| `spec/` | Markdown | Protocol specification and invariants |

**Script address & policy ID:** the vesting validator is a spending
validator (no minting policy), so its script hash is the identifier:
`22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`.
Script address (test networks):
`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`;
mainnet: `addr1wy3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg5n02j9`.

**Script-hash coherence:** our Aiken wrapper compiles to
`22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` — byte-identical
to the validator the ContractsLibrary MeshJS builders pin. On-chain and
off-chain cannot silently drift; see [docs/EVIDENCE.md](docs/EVIDENCE.md).

## What we built vs what we used

Rules require clear attribution; only new functionality is judged.

**New in this repo (VestFlow):** plan model with cliff semantics and
grantor-readable validation (`off-chain/src/plan.ts`), batch team-grant
import from CSV/JSON and the JSON plan registry (`registry.ts`), the
`VestFlow` client and full CLI (`vestflow.ts`, `cli.ts`), claim/cancel
guard rails that fail fast with readable reasons, status/progress
derivation, the static frontend (`web/`), the Aiken dispatch wrapper and
its composition, the spec, and the devnet end-to-end suite including
negative cases (non-beneficiary claim, pre-recovery cancel rejected
on-chain).

**From ContractsLibrary** (input-output-hk, Apache-2.0, unaudited
preview): the linear-vesting validator logic
(`contracts_library/vesting/linear.ak` via `contracts-library-aiken`
v0.2.0), datum/redeemer encoding, schedule math, and the MeshJS
`lockParts` / `claimParts` / `cancelParts` builders
(`@contracts-library/meshjs` 0.2.0).

**From cardano-init:** the project scaffold (first commit), component
layout, `just` orchestration, blueprint/`.env` interface contract, and
the Yaci devnet component.

## Safety notes

- The validator does not run at lock time, so VestFlow validates every
  plan before locking: schedule order (`start < end < recovery`), cliff
  inside the schedule, positive totals, full bundle coverage, no
  unprotected surplus (the library builder enforces the last two).
- The locker cannot recover anything before `recovery_time`, and
  `recovery_time > end_time` is enforced — beneficiaries always get the
  full window to claim.
- ContractsLibrary is an unaudited preview. Do not lock mainnet funds
  you cannot afford to lose.

## Roadmap

- Smart-wallet treasury as locker (multisig + spending limits via
  ContractsLibrary smart wallet / withdraw-0 authorization — the datum
  already supports script credentials).
- Settings-governed default schedules; CIP-30 wallet signing in the
  frontend; reference-script deployment to cut claim fees.
- Vesting-as-a-service for DAOs: hosted registry + notifications.

## License

Apache-2.0.
