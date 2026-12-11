// VestFlow CLI — product code written for the hackathon.
//
//   npx tsx src/cli.ts status
//   npx tsx src/cli.ts create --label "Alice — eng" --beneficiary addr_test1… \
//       --ada 12000 --start 2027-01-01 --cliff 2028-01-01 \
//       --end 2031-01-01 --recovery 2031-07-01
//   npx tsx src/cli.ts batch team-grants.csv        # whole team, one file
//   npx tsx src/cli.ts list
//   npx tsx src/cli.ts claim  --plan alice-eng       # beneficiary wallet
//   npx tsx src/cli.ts cancel --plan alice-eng       # locker, after recovery
//
// Wallet/provider come from the environment (see .env.example): a local
// Yaci devnet when INDEXER_URL is set in ../.env, else Demeter/Blockfrost.
// Plans are indexed in ./vestflow-plans.json (override with --registry).

import { readFileSync } from "node:fs";

import { vestingScriptAddress } from "@contracts-library/meshjs";

import { KoiosRestProvider, type KoiosNetwork } from "./koios.js";
import {
  chainNowMs,
  createVestFlowFromEnv,
  loadEnv,
  topupOnDevnet,
  type VestFlowEnv,
} from "./node.js";
import {
  adaToLovelace,
  lovelaceToAda,
  planStatus,
  planToDatum,
  type PlanInput,
} from "./plan.js";
import {
  datumToRecord,
  parseBatch,
  parseTime,
  planId,
  recordToDatum,
  Registry,
  rowToPlanInput,
  type PlanRecord,
} from "./registry.js";
import { keyHashOf } from "./vestflow.js";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function requireFlag(args: string[], name: string): string {
  const value = flag(args, name);
  if (!value) throw new Error(`missing --${name}`);
  return value;
}

function requireEnv(): VestFlowEnv {
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function confirmed(
  provider: { fetchUTxOs(txHash: string): Promise<unknown[]> },
  txHash: string,
): Promise<void> {
  for (let i = 0; i < 90; i++) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await wait(1000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

async function connect() {
  const env = requireEnv();
  const { vestflow, wallet, provider } = await createVestFlowFromEnv({ env });
  const address = await wallet.getChangeAddress();
  // Devnet only: make sure a fresh wallet can pay. No-op on public networks.
  await topupOnDevnet(provider, address, "10000").catch(() => false);
  return { env, vestflow, wallet, provider, address, keyHash: keyHashOf(address) };
}

async function createOne(
  ctx: Awaited<ReturnType<typeof connect>>,
  registry: Registry,
  input: PlanInput,
  beneficiaryAddress?: string,
): Promise<PlanRecord> {
  const { built, datum } = await ctx.vestflow.createPlan(input);
  await built.sign();
  await built.submit();
  await confirmed(ctx.provider, built.txHash);
  const utxo = await ctx.vestflow.findVestingUtxo(built.txHash);
  if (!utxo) throw new Error(`lock tx ${built.txHash} produced no vesting UTxO`);
  const record: PlanRecord = {
    id: planId(input.label, registry.load()),
    label: input.label,
    beneficiaryAddress,
    datum: datumToRecord(datum),
    lockTxHash: built.txHash,
    utxo: { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex },
    claimed: {},
    history: [{ action: "lock", txHash: built.txHash, at: Date.now() }],
  };
  registry.add(record);
  return record;
}

function printRecord(record: PlanRecord, now: number): void {
  const datum = recordToDatum(record);
  const status = planStatus(datum, now);
  const ada = status.assets.find((a) => a.policyId === "");
  const claimed = BigInt(record.claimed[":"] ?? "0");
  console.log(`${record.id}  [${record.closed ?? status.phase}]  ${record.label}`);
  if (ada) {
    console.log(
      `  total ${lovelaceToAda(ada.total)} ADA · vested ${lovelaceToAda(ada.vested)} · ` +
        `claimed ${lovelaceToAda(claimed)} · claimable ${lovelaceToAda(ada.vested - claimed)} · ` +
        `${(status.progress * 100).toFixed(1)}% of schedule`,
    );
  }
  console.log(
    `  ${new Date(datum.startTime).toISOString().slice(0, 10)} → ` +
      `${new Date(datum.endTime).toISOString().slice(0, 10)} · recovery after ` +
      `${new Date(datum.recoveryTime).toISOString().slice(0, 10)} · lock tx ${record.lockTxHash}`,
  );
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  // --network preprod|preview|mainnet overrides CARDANO_NETWORK (and, with
  // no INDEXER_URL/DEMETER_API_KEY, selects the keyless Koios provider).
  const networkFlag = flag(args, "network");
  if (networkFlag) process.env.CARDANO_NETWORK = networkFlag;
  const registry = new Registry(flag(args, "registry") ?? "vestflow-plans.json");

  switch (command) {
    case undefined:
    case "status": {
      console.log("VestFlow — linear vesting for Cardano team tokens");
      console.log(`  vesting script (testnet): ${vestingScriptAddress(0)}`);
      console.log(`  vesting script (mainnet): ${vestingScriptAddress(1)}`);
      const env = loadEnv();
      console.log(
        env.ok
          ? `  environment ready (${env.env.network}, ${env.env.provider.kind})`
          : `  environment incomplete: ${env.missing.join(", ")} (see .env.example)`,
      );
      console.log("  commands: create | batch <file> | list | claim --plan <id> | cancel --plan <id> | probe [--network preprod] [--address addr]");
      return;
    }

    case "probe": {
      // Read-only provider check; no mnemonic, no submission. Defaults to
      // preprod Koios so `probe --network preprod` works keyless.
      const network = (flag(args, "network") ?? "preprod") as KoiosNetwork;
      if (!["preprod", "preview", "mainnet"].includes(network)) {
        throw new Error(`probe --network must be preprod|preview|mainnet, got ${network}`);
      }
      const provider = new KoiosRestProvider(network);
      const tip = await provider.fetchTip();
      console.log(`koios ${network}: tip epoch ${tip.epoch} slot ${tip.slot} block ${tip.hash}`);
      console.log(`  chain time ${new Date(tip.time * 1000).toISOString()}`);
      const params = await provider.fetchProtocolParameters();
      console.log(
        `  protocol params: minFeeA ${params.minFeeA} minFeeB ${params.minFeeB} ` +
          `coinsPerUtxoSize ${params.coinsPerUtxoSize} maxTxExSteps ${params.maxTxExSteps}`,
      );
      const costModels = await provider.fetchCostModels();
      console.log(`  cost models: ${costModels.map((m) => m.length).join("/")} entries (V1/V2/V3)`);
      const address = flag(args, "address");
      if (address) {
        const utxos = await provider.fetchAddressUTxOs(address);
        const lovelace = utxos.reduce(
          (sum, u) =>
            sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
          0n,
        );
        console.log(`  ${address}: ${utxos.length} UTxOs, ${lovelaceToAda(lovelace)} ADA`);
      }
      return;
    }

    case "create": {
      const ctx = await connect();
      const beneficiary = requireFlag(args, "beneficiary");
      const input: PlanInput = {
        label: flag(args, "label") ?? `Grant to ${beneficiary.slice(0, 16)}…`,
        beneficiaryKeyHash: keyHashOf(beneficiary),
        lockerKeyHash: ctx.keyHash,
        assets: [
          { policyId: "", assetName: "", total: adaToLovelace(requireFlag(args, "ada")) },
        ],
        startTime: parseTime(requireFlag(args, "start")),
        endTime: parseTime(requireFlag(args, "end")),
        recoveryTime: parseTime(requireFlag(args, "recovery")),
        cliffTime: flag(args, "cliff") ? parseTime(flag(args, "cliff")!) : undefined,
      };
      planToDatum(input); // validate before touching the chain
      const record = await createOne(ctx, registry, input, beneficiary);
      console.log(`Plan created: ${record.id}`);
      printRecord(record, await chainNowMs(ctx.provider));
      return;
    }

    case "batch": {
      const file = args.find((a) => !a.startsWith("--"));
      if (!file) throw new Error("usage: batch <team-grants.csv|json>");
      const rows = parseBatch(readFileSync(file, "utf8"));
      const ctx = await connect();
      console.log(`Creating ${rows.length} plans from ${file}…`);
      for (const row of rows) {
        const input = rowToPlanInput(row, ctx.keyHash, keyHashOf);
        planToDatum(input);
        const record = await createOne(ctx, registry, input, row.beneficiary);
        console.log(`  ✓ ${record.id}  lock tx ${record.lockTxHash}`);
      }
      return;
    }

    case "list": {
      const records = registry.load();
      if (records.length === 0) {
        console.log("No plans in the registry yet. Create one with `create` or `batch`.");
        return;
      }
      let now = Date.now();
      const env = loadEnv();
      if (env.ok) {
        const { provider } = await createVestFlowFromEnv({ env: env.env });
        now = await chainNowMs(provider).catch(() => now);
      }
      for (const record of records) printRecord(record, now);
      return;
    }

    case "claim":
    case "cancel": {
      const id = requireFlag(args, "plan");
      const record = registry.get(id);
      if (record.closed) throw new Error(`plan ${id} is already ${record.closed}`);
      const ctx = await connect();
      const datum = recordToDatum(record);
      const now = await chainNowMs(ctx.provider);
      const utxo = await ctx.vestflow.fetchUtxo(record.utxo);
      const claimedSoFar = new Map(
        Object.entries(record.claimed).map(([k, v]) => [k, BigInt(v)]),
      );
      const built =
        command === "claim"
          ? await ctx.vestflow.claim(utxo, datum, {
              validFrom: now,
              claimerKeyHash: ctx.keyHash,
              claimedSoFar,
            })
          : await ctx.vestflow.cancel(utxo, datum, {
              validFrom: now,
              claimerKeyHash: ctx.keyHash,
            });
      await built.sign();
      await built.submit();
      await confirmed(ctx.provider, built.txHash);

      const status = planStatus(datum, now);
      registry.update(id, (r) => {
        r.history.push({ action: command, txHash: built.txHash, at: Date.now() });
        if (command === "cancel") {
          r.closed = "cancelled";
        } else if (status.phase === "fully-vested" || status.phase === "recoverable") {
          r.closed = "claimed-full";
          for (const a of status.assets) {
            r.claimed[`${a.policyId}:${a.assetName}`] = a.total.toString();
          }
        } else {
          for (const a of status.assets) {
            r.claimed[`${a.policyId}:${a.assetName}`] = a.vested.toString();
          }
        }
      });
      if (command === "claim" && !registry.get(id).closed) {
        const continuation = await ctx.vestflow.findVestingUtxo(built.txHash);
        if (!continuation) throw new Error("partial claim produced no continuation UTxO");
        registry.update(id, (r) => {
          r.utxo = {
            txHash: continuation.input.txHash,
            outputIndex: continuation.input.outputIndex,
          };
        });
      }
      console.log(`${command} submitted for ${id}: ${built.txHash}`);
      printRecord(registry.get(id), now);
      return;
    }

    default:
      throw new Error(`unknown command "${command}" (create|batch|list|claim|cancel|status)`);
  }
}

main().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
