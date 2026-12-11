// Koios REST provider — product code written for the hackathon.
//
// Why not MeshJS's bundled KoiosProvider? In @meshsdk/core 2.0.1 it does not
// run under Node (its axios bundle reaches for XMLHttpRequest), which we
// verified while preparing the preprod deployment. This provider speaks to
// the same public Koios REST API (https://preprod.koios.rest/api/v1) with
// Node's global fetch, so preprod/preview work with no API key: the only
// remaining preprod requirement is test ADA in the wallet.
//
// It implements the Mesh IFetcher + ISubmitter + IEvaluator surface the
// VestFlow CLI/TxBuilder actually use (address UTxOs, tx outputs, protocol
// parameters, cost models, latest block, submit, Ogmios evaluation via
// Koios). Methods VestFlow never calls throw a clear "not implemented"
// instead of silently returning wrong data.

import {
  castProtocol,
  resolveRewardAddress,
  type AccountInfo,
  type Action,
  type Asset,
  type AssetMetadata,
  type BlockInfo,
  type GovernanceProposalInfo,
  type IEvaluator,
  type IFetcher,
  type IFetcherOptions,
  type ISubmitter,
  type Protocol,
  type TransactionInfo,
  type UTxO,
} from "@meshsdk/core";

export type KoiosNetwork = "preprod" | "preview" | "mainnet";

const BASE_URLS: Record<KoiosNetwork, string> = {
  preprod: "https://preprod.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
  mainnet: "https://api.koios.rest/api/v1",
};

/** Raw Koios UTxO row (address_info.utxo_set / tx_info.outputs element). */
export interface KoiosUtxo {
  tx_hash: string;
  tx_index: number;
  value: string;
  asset_list?: { policy_id: string; asset_name: string; quantity: string }[] | null;
  datum_hash?: string | null;
  inline_datum?: { bytes?: string } | null;
  reference_script?: { hash?: string; type?: string; bytes?: string } | null;
  payment_addr?: { bech32?: string };
}

/** Map one Koios UTxO row to Mesh's UTxO shape. Pure; unit-tested. */
export function mapKoiosUtxo(utxo: KoiosUtxo, address: string): UTxO {
  return {
    input: { txHash: utxo.tx_hash, outputIndex: utxo.tx_index },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: String(utxo.value) },
        ...(utxo.asset_list ?? []).map((a) => ({
          unit: `${a.policy_id}${a.asset_name}`,
          quantity: String(a.quantity),
        })),
      ],
      dataHash: utxo.datum_hash ?? undefined,
      plutusData: utxo.inline_datum?.bytes ?? undefined,
      // Reference-script CBOR re-encoding needs Mesh internals that are not
      // exported; VestFlow UTxOs carry no reference script (the validator is
      // provided in the spending tx), so we surface the hash only.
      scriptHash: utxo.reference_script?.hash ?? undefined,
    },
  };
}

/** Map a Koios epoch_params row to Mesh's Protocol shape. Pure; unit-tested. */
export function mapEpochParams(row: Record<string, unknown>): Protocol {
  const num = (v: unknown) => Number(v);
  const str = (v: unknown) => String(v);
  return castProtocol({
    epoch: num(row.epoch_no),
    minFeeA: num(row.min_fee_a),
    minFeeB: num(row.min_fee_b),
    maxBlockSize: num(row.max_block_size),
    maxTxSize: num(row.max_tx_size),
    maxBlockHeaderSize: num(row.max_bh_size),
    keyDeposit: num(row.key_deposit),
    poolDeposit: num(row.pool_deposit),
    decentralisation: num(row.decentralisation ?? 0),
    minPoolCost: str(row.min_pool_cost),
    priceMem: num(row.price_mem),
    priceStep: num(row.price_step),
    maxTxExMem: str(row.max_tx_ex_mem),
    maxTxExSteps: str(row.max_tx_ex_steps),
    maxBlockExMem: str(row.max_block_ex_mem),
    maxBlockExSteps: str(row.max_block_ex_steps),
    maxValSize: num(row.max_val_size),
    collateralPercent: num(row.collateral_percent),
    maxCollateralInputs: num(row.max_collateral_inputs),
    coinsPerUtxoSize: num(row.coins_per_utxo_size),
    minFeeRefScriptCostPerByte: num(row.min_fee_ref_script_cost_per_byte ?? 15),
  });
}

/** Map a Koios tip row to Mesh's BlockInfo shape. Pure; unit-tested. */
export function mapTip(row: Record<string, unknown>): BlockInfo {
  return {
    time: Number(row.block_time),
    hash: String(row.hash),
    slot: String(row.abs_slot),
    epoch: Number(row.epoch_no),
    epochSlot: String(row.epoch_slot),
    slotLeader: "",
    size: 0,
    txCount: 0,
    output: "0",
    fees: "0",
    previousBlock: "",
    nextBlock: "",
    confirmations: 0,
    operationalCertificate: "",
    VRFKey: "",
  };
}

type FetchFn = typeof fetch;

export class KoiosRestProvider implements IFetcher, ISubmitter, IEvaluator {
  readonly network: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchFn;

  constructor(
    network: KoiosNetwork,
    options: { baseUrl?: string; fetchFn?: FetchFn } = {},
  ) {
    this.network = network;
    this.baseUrl = (options.baseUrl ?? BASE_URLS[network]).replace(/\/$/, "");
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchFn(`${this.baseUrl}/${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Koios ${path} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, { method: "POST", body: JSON.stringify(body) });
  }

  /** Chain tip (latest block) — also the CLI's read-only preprod probe. */
  async fetchTip(): Promise<BlockInfo> {
    const rows = await this.request<Record<string, unknown>[]>("tip");
    if (!rows?.[0]) throw new Error("Koios tip returned no rows");
    return mapTip(rows[0]);
  }

  async fetchLatestBlock(): Promise<BlockInfo> {
    return this.fetchTip();
  }

  async fetchBlockInfo(hash: string): Promise<BlockInfo> {
    const rows = await this.post<Record<string, unknown>[]>("block_info", {
      _block_hashes: [hash],
    });
    const b = rows?.[0];
    if (!b) throw new Error(`Koios block_info: block ${hash} not found`);
    return {
      ...mapTip({
        block_time: b.block_time,
        hash: b.hash,
        abs_slot: b.abs_slot,
        epoch_no: b.epoch_no,
        epoch_slot: b.epoch_slot,
      }),
      slotLeader: String(b.pool ?? ""),
      size: Number(b.block_size ?? 0),
      txCount: Number(b.tx_count ?? 0),
      output: String(b.total_output ?? "0"),
      fees: String(b.total_fees ?? "0"),
      previousBlock: String(b.parent_hash ?? ""),
      nextBlock: String(b.child_hash ?? ""),
    };
  }

  private async epochParams(epoch?: number): Promise<Record<string, unknown>> {
    const target =
      epoch === undefined || Number.isNaN(epoch)
        ? (await this.fetchTip()).epoch
        : epoch;
    const rows = await this.request<Record<string, unknown>[]>(
      `epoch_params?_epoch_no=${target}`,
    );
    if (!rows?.[0]) throw new Error(`Koios epoch_params: no params for epoch ${target}`);
    return rows[0];
  }

  async fetchProtocolParameters(epoch?: number): Promise<Protocol> {
    return mapEpochParams(await this.epochParams(epoch));
  }

  async fetchCostModels(epoch?: number): Promise<number[][]> {
    const row = await this.epochParams(epoch);
    const cm = (row.cost_models ?? {}) as Record<string, unknown>;
    return ["PlutusV1", "PlutusV2", "PlutusV3"]
      .filter((v) => Array.isArray(cm[v]) && (cm[v] as unknown[]).length > 0)
      .map((v) => cm[v] as number[]);
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const rows = await this.post<{ utxo_set?: KoiosUtxo[] }[]>("address_info", {
      _addresses: [address],
    });
    const utxos = (rows ?? []).flatMap((info) =>
      (info.utxo_set ?? []).map((u) => mapKoiosUtxo(u, address)),
    );
    return asset === undefined
      ? utxos
      : utxos.filter((u) => u.output.amount.some((a) => a.unit === asset));
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const rows = await this.post<{ outputs?: KoiosUtxo[] }[]>("tx_info", {
      _tx_hashes: [hash],
      _assets: true,
      _scripts: true,
      _bytecode: true,
    });
    const outputs = rows?.[0]?.outputs;
    if (!outputs) throw new Error(`Koios tx_info: tx ${hash} not found`);
    const utxos = outputs.map((u) => mapKoiosUtxo(u, u.payment_addr?.bech32 ?? ""));
    return index === undefined
      ? utxos
      : utxos.filter((u) => u.input.outputIndex === index);
  }

  async fetchTxInfo(hash: string): Promise<TransactionInfo> {
    const rows = await this.post<Record<string, unknown>[]>("tx_info", {
      _tx_hashes: [hash],
    });
    const tx = rows?.[0];
    if (!tx) throw new Error(`Koios tx_info: tx ${hash} not found`);
    return {
      index: Number(tx.tx_block_index ?? 0),
      block: String(tx.block_hash ?? ""),
      hash: String(tx.tx_hash),
      slot: String(tx.absolute_slot ?? ""),
      fees: String(tx.fee ?? "0"),
      size: Number(tx.tx_size ?? 0),
      deposit: String(tx.deposit ?? "0"),
      invalidBefore: tx.invalid_before?.toString() ?? "",
      invalidAfter: tx.invalid_after?.toString() ?? "",
      inputs: [],
      outputs: ((tx.outputs ?? []) as KoiosUtxo[]).map((u) =>
        mapKoiosUtxo(u, u.payment_addr?.bech32 ?? ""),
      ),
      validContract:
        typeof tx.valid_contract === "boolean" ? tx.valid_contract : undefined,
    };
  }

  async fetchAccountInfo(address: string): Promise<AccountInfo> {
    const rewardAddress = address.startsWith("addr")
      ? resolveRewardAddress(address)
      : address;
    const rows = await this.post<Record<string, unknown>[]>("account_info", {
      _stake_addresses: [rewardAddress],
    });
    const info = rows?.[0];
    if (!info) throw new Error(`Koios account_info: ${rewardAddress} not found`);
    return {
      poolId: (info.delegated_pool as string) ?? undefined,
      active: info.status === "registered",
      balance: String(info.total_balance ?? "0"),
      rewards: String(info.rewards_available ?? "0"),
      withdrawals: String(info.withdrawals ?? "0"),
    };
  }

  async fetchAddressTxs(
    address: string,
    options?: IFetcherOptions,
  ): Promise<TransactionInfo[]> {
    const rows = await this.post<{ tx_hash: string }[]>("address_txs", {
      _addresses: [address],
    });
    const hashes = (rows ?? []).slice(0, options?.maxPage ?? 100).map((r) => r.tx_hash);
    return Promise.all(hashes.map((h) => this.fetchTxInfo(h)));
  }

  async submitTx(tx: string): Promise<string> {
    const bytes = Uint8Array.from(
      tx.match(/.{1,2}/g)?.map((b) => parseInt(b, 16)) ?? [],
    );
    const res = await this.fetchFn(`${this.baseUrl}/submittx`, {
      method: "POST",
      headers: { "Content-Type": "application/cbor" },
      body: bytes,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Koios submittx failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    // Koios returns the tx hash as a JSON string.
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.trim().replace(/^"|"$/g, "");
    }
  }

  /** Script evaluation through Koios's Ogmios endpoint (claim/cancel need it). */
  async evaluateTx(
    tx: string,
    additionalUtxos?: UTxO[],
  ): Promise<Omit<Action, "data">[]> {
    const additionalUtxo = (additionalUtxos ?? []).map((u) => ({
      transaction: { id: u.input.txHash },
      index: u.input.outputIndex,
      address: u.output.address,
      value: {
        ada: {
          lovelace: Number(
            u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0,
          ),
        },
      },
      ...(u.output.plutusData
        ? { datum: u.output.plutusData }
        : u.output.dataHash
          ? { datumHash: u.output.dataHash }
          : {}),
    }));
    const data = await this.post<{
      result?: { validator: { index: number; purpose: string }; budget: { memory: number; cpu: number } }[];
      error?: unknown;
    }>("ogmios", {
      jsonrpc: "2.0",
      method: "evaluateTransaction",
      params: { transaction: { cbor: tx }, additionalUtxo },
    });
    if (data.error) {
      throw new Error(`Koios ogmios evaluate failed: ${JSON.stringify(data.error).slice(0, 300)}`);
    }
    return (data.result ?? []).map((val) => ({
      index: val.validator.index,
      tag: (val.validator.purpose.toUpperCase() === "PUBLISH"
        ? "CERT"
        : val.validator.purpose.toUpperCase()) as Action["tag"],
      budget: { mem: val.budget.memory, steps: val.budget.cpu },
    }));
  }

  /**
   * Generic GET, kept compatible with the Blockfrost-shaped calls the CLI
   * makes (`blocks/latest` for chain time).
   */
  async get(url: string): Promise<unknown> {
    if (url === "blocks/latest") {
      const tip = await this.fetchTip();
      return { time: tip.time, slot: Number(tip.slot), hash: tip.hash, epoch: tip.epoch };
    }
    return this.request(url);
  }

  // --- Not used by VestFlow; fail loudly rather than guess. ---
  async fetchAssetAddresses(_asset: string): Promise<{ address: string; quantity: string }[]> {
    throw new Error("KoiosRestProvider.fetchAssetAddresses is not implemented");
  }
  async fetchAssetMetadata(_asset: string): Promise<AssetMetadata> {
    throw new Error("KoiosRestProvider.fetchAssetMetadata is not implemented");
  }
  async fetchCollectionAssets(
    _policyId: string,
  ): Promise<{ assets: Asset[]; next?: string | number | null }> {
    throw new Error("KoiosRestProvider.fetchCollectionAssets is not implemented");
  }
  async fetchGovernanceProposal(
    _txHash: string,
    _certIndex: number,
  ): Promise<GovernanceProposalInfo> {
    throw new Error("KoiosRestProvider.fetchGovernanceProposal is not implemented");
  }
}
