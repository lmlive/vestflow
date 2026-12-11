// End-to-end: VestFlow lock → partial claim → full claim, and lock → cancel,
// against a real local Yaci devnet. Gated on INDEXER_URL (written to ../.env
// by the devnet component) so `just test` stays green without a devnet;
// CARDANO_INIT_REQUIRE_DEVNET=1 turns a skip into a failure when one is live.

import { existsSync } from "node:fs";

import { cancelParts } from "@contracts-library/meshjs";
import { MeshWallet, TxBuilder, YaciProvider } from "@meshsdk/core";
import { config as loadDotenv } from "dotenv";
import { describe, expect, it } from "vitest";

import { chainNowMs, resolveNetwork, topupOnDevnet } from "./node.js";
import { planStatus } from "./plan.js";
import { keyHashOf, VestFlow } from "./vestflow.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl === "") {
  describe("VestFlow devnet e2e", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET", () => {
      throw new Error("CARDANO_INIT_REQUIRE_DEVNET set but INDEXER_URL is blank");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 90) {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for devnet state");
}

async function confirmed(provider: YaciProvider, txHash: string) {
  await poll(
    async () => {
      try {
        return await provider.fetchUTxOs(txHash);
      } catch {
        return [];
      }
    },
    (utxos) => utxos.length > 0,
  );
}

async function fundedWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await topupOnDevnet(provider, address, "10"); // collateral-sized UTxO
  await topupOnDevnet(provider, address, "10000"); // funds
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return { wallet, address, keyHash: keyHashOf(address) };
}

(indexerUrl ? describe : describe.skip)("VestFlow on a Yaci devnet", () => {
  it("locks, partially claims, fully claims; and cancels after recovery", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    const locker = await fundedWallet(provider);
    const beneficiary = await fundedWallet(provider);
    const asLocker = new VestFlow({
      provider,
      network,
      networkId: 0,
      wallet: locker.wallet,
    });
    const asBeneficiary = new VestFlow({
      provider,
      network,
      networkId: 0,
      wallet: beneficiary.wallet,
    });
    console.log(`script address: ${asLocker.scriptAddress()}`);

    // --- Plan A: 60 ADA over 120 s, already 30 s in at lock time. ---
    const t0 = await chainNowMs(provider);
    const planA = await asLocker.createPlan({
      label: "E2E Alice",
      beneficiaryKeyHash: beneficiary.keyHash,
      lockerKeyHash: locker.keyHash,
      assets: [{ policyId: "", assetName: "", total: 60_000_000n }],
      startTime: t0 - 30_000,
      endTime: t0 + 90_000,
      recoveryTime: t0 + 150_000,
    });
    await planA.built.sign();
    await planA.built.submit();
    await confirmed(provider, planA.built.txHash);
    console.log(`lock A tx: ${planA.built.txHash}`);
    const utxoA = await asLocker.findVestingUtxo(planA.built.txHash);
    expect(utxoA).toBeDefined();

    // Negative: the locker cannot claim the beneficiary's plan.
    await expect(
      asLocker.claim(utxoA!, planA.datum, {
        validFrom: await chainNowMs(provider),
        claimerKeyHash: locker.keyHash,
      }),
    ).rejects.toThrow(/only the beneficiary/);

    // Negative (on-chain): raw cancel before recovery must be rejected even
    // bypassing VestFlow's guard, straight through the library builder.
    const rawBuilder = new TxBuilder({ network, provider });
    await expect(
      (async () => {
        const built = await rawBuilder.build(
          cancelParts({
            vestingUtxo: utxoA!,
            datum: planA.datum,
            validFrom: await chainNowMs(provider),
          }),
          { payer: locker.wallet },
        );
        await built.sign();
        await built.submit();
      })(),
    ).rejects.toThrow();

    // Partial claim: ~25%+ vested already.
    const now1 = await chainNowMs(provider);
    const status1 = planStatus(planA.datum, now1);
    expect(status1.assets[0].vested).toBeGreaterThan(0n);
    expect(status1.assets[0].vested).toBeLessThan(60_000_000n);
    const claim1 = await asBeneficiary.claim(utxoA!, planA.datum, {
      validFrom: now1,
      claimerKeyHash: beneficiary.keyHash,
    });
    await claim1.sign();
    await claim1.submit();
    await confirmed(provider, claim1.txHash);
    console.log(
      `partial claim tx: ${claim1.txHash} (vested ${status1.assets[0].vested} lovelace)`,
    );
    const continuation = await asBeneficiary.findVestingUtxo(claim1.txHash);
    expect(continuation, "partial claim must leave a continuation").toBeDefined();
    const remaining = BigInt(
      continuation!.output.amount.find((a) => a.unit === "lovelace")!.quantity,
    );
    expect(remaining).toBeLessThan(60_000_000n);
    expect(remaining).toBeGreaterThan(0n);

    // Wait for full vesting, then claim the rest.
    await poll(
      () => chainNowMs(provider),
      (now) => now >= planA.datum.endTime + 2_000,
      180,
    );
    const claim2 = await asBeneficiary.claim(continuation!, planA.datum, {
      validFrom: await chainNowMs(provider),
      claimerKeyHash: beneficiary.keyHash,
      claimedSoFar: new Map([[":", status1.assets[0].vested]]),
    });
    await claim2.sign();
    await claim2.submit();
    await confirmed(provider, claim2.txHash);
    console.log(`full claim tx: ${claim2.txHash}`);
    expect(await asBeneficiary.findVestingUtxo(claim2.txHash)).toBeUndefined();

    // --- Plan B: beneficiary never claims; locker cancels after recovery. ---
    const t1 = await chainNowMs(provider);
    const planB = await asLocker.createPlan({
      label: "E2E Bob (cancelled)",
      beneficiaryKeyHash: beneficiary.keyHash,
      lockerKeyHash: locker.keyHash,
      assets: [{ policyId: "", assetName: "", total: 40_000_000n }],
      startTime: t1 - 10_000,
      endTime: t1 + 20_000,
      recoveryTime: t1 + 35_000,
    });
    await planB.built.sign();
    await planB.built.submit();
    await confirmed(provider, planB.built.txHash);
    console.log(`lock B tx: ${planB.built.txHash}`);
    const utxoB = await asLocker.findVestingUtxo(planB.built.txHash);
    expect(utxoB).toBeDefined();

    await poll(
      () => chainNowMs(provider),
      (now) => now > planB.datum.recoveryTime + 2_000,
      120,
    );
    const cancel = await asLocker.cancel(utxoB!, planB.datum, {
      validFrom: await chainNowMs(provider),
      claimerKeyHash: locker.keyHash,
    });
    await cancel.sign();
    await cancel.submit();
    await confirmed(provider, cancel.txHash);
    console.log(`cancel tx: ${cancel.txHash}`);
    expect(cancel.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 420_000);
});
