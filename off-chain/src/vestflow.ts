// VestFlow contract layer — product code written for the hackathon.
//
// Wraps the ContractsLibrary linear-vesting builders (lockParts / claimParts
// / cancelParts from @contracts-library/meshjs) in the operations a grantor
// actually performs: create a plan, claim vested funds, cancel after the
// recovery window. Transaction construction, coin selection, collateral and
// change are Mesh's TxBuilder; script logic is the library's audited-shape
// validator (see on-chain/validators/vestflow_vesting.ak, which composes the
// same library predicates and compiles to the same script hash).

import {
  cancelParts,
  claimParts,
  lockParts,
  vestingScriptAddress,
  type VestingDatum,
} from "@contracts-library/meshjs";
import {
  deserializeAddress,
  TxBuilder,
  type BuiltTx,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import {
  assertCancellable,
  assertClaimable,
  planStatus,
  planToDatum,
  type PlanInput,
} from "./plan.js";

export type VestFlowProvider = IFetcher & ISubmitter;

export interface VestFlowInput {
  provider: VestFlowProvider;
  /** "preview" | "preprod" | "mainnet" | customNetwork(...) for a devnet. */
  network: NetworkInput;
  /** 0 = test networks (preview/preprod/devnet), 1 = mainnet. */
  networkId: 0 | 1;
  /** Wallet that pays fees and signs (locker for create/cancel, beneficiary for claim). */
  wallet: TxWallet;
}

/** Payment key hash of a bech32 address (or pass a raw 56-hex hash through). */
export function keyHashOf(addressOrHash: string): string {
  const value = addressOrHash.trim();
  if (/^[0-9a-f]{56}$/i.test(value)) return value.toLowerCase();
  const { pubKeyHash } = deserializeAddress(value);
  if (!pubKeyHash) {
    throw new Error(`"${value}" has no payment key credential (script address?)`);
  }
  return pubKeyHash;
}

export class VestFlow {
  private readonly provider: VestFlowProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  readonly networkId: 0 | 1;

  constructor(input: VestFlowInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.networkId = input.networkId;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** Address every VestFlow plan UTxO lives at. */
  scriptAddress(): string {
    return vestingScriptAddress(this.networkId);
  }

  /**
   * Create a vesting plan: lock the bundle at the vesting script with the
   * plan datum. Returns the built (unsigned) tx and the datum used; the
   * caller signs/submits and records `built.txHash` in the registry.
   */
  async createPlan(
    input: PlanInput,
  ): Promise<{ built: BuiltTx; datum: VestingDatum }> {
    const datum = planToDatum(input);
    const built = await this.builder.build(
      lockParts({ datum, networkId: this.networkId }),
      { payer: this.wallet },
    );
    return { built, datum };
  }

  /**
   * Claim everything vested so far. Partial claims return the unvested
   * remainder to the script under the same datum (the library builder
   * computes it); at/after endTime the whole bundle is released.
   * `validFrom` is the on-chain "now" — pass chain time on a devnet.
   */
  async claim(
    vestingUtxo: UTxO,
    datum: VestingDatum,
    opts: {
      validFrom: number;
      claimerKeyHash: string;
      claimedSoFar?: ReadonlyMap<string, bigint>;
    },
  ): Promise<BuiltTx> {
    assertClaimable(datum, opts.validFrom, opts.claimerKeyHash, opts.claimedSoFar);
    return this.builder.build(
      claimParts({ vestingUtxo, datum, validFrom: opts.validFrom }),
      { payer: this.wallet },
    );
  }

  /** Cancel after recoveryTime: the locker recovers whatever remains. */
  async cancel(
    vestingUtxo: UTxO,
    datum: VestingDatum,
    opts: { validFrom: number; claimerKeyHash: string },
  ): Promise<BuiltTx> {
    assertCancellable(datum, opts.validFrom, opts.claimerKeyHash);
    return this.builder.build(
      cancelParts({ vestingUtxo, datum, validFrom: opts.validFrom }),
      { payer: this.wallet },
    );
  }

  /** The vesting UTxO a lock (or partial-claim continuation) produced. */
  async findVestingUtxo(txHash: string): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchUTxOs(txHash);
    const script = this.scriptAddress();
    return utxos.find(
      (u) => u.output.address === script && u.output.plutusData !== undefined,
    );
  }

  /** Fetch a specific UTxO by reference (registry stores the reference). */
  async fetchUtxo(ref: { txHash: string; outputIndex: number }): Promise<UTxO> {
    const utxos = await this.provider.fetchUTxOs(ref.txHash);
    const utxo = utxos.find((u) => u.input.outputIndex === ref.outputIndex);
    if (!utxo) {
      throw new Error(
        `UTxO ${ref.txHash}#${ref.outputIndex} not found (already spent?)`,
      );
    }
    return utxo;
  }

  /** Status helper re-exported for CLI/frontend parity. */
  status(datum: VestingDatum, now: number) {
    return planStatus(datum, now);
  }
}
