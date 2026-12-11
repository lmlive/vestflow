// Unit tests for the Koios REST provider's pure mappers and request shaping.
// Live read-only verification against preprod.koios.rest is done via
// `cli.ts probe --network preprod` (see docs/EVIDENCE.md), not in unit tests.

import { describe, expect, it } from "vitest";

import { KoiosRestProvider, mapEpochParams, mapKoiosUtxo, mapTip } from "./koios.js";

describe("mapKoiosUtxo", () => {
  it("maps lovelace, assets, inline datum and script hash", () => {
    const utxo = mapKoiosUtxo(
      {
        tx_hash: "aa".repeat(32),
        tx_index: 1,
        value: "60000000",
        asset_list: [
          { policy_id: "bb".repeat(28), asset_name: "544f4b", quantity: "7" },
        ],
        datum_hash: "cc".repeat(32),
        inline_datum: { bytes: "d8799f182a01ff" },
        reference_script: { hash: "dd".repeat(28), type: "plutusV3" },
      },
      "addr_test1wqexample",
    );
    expect(utxo.input).toEqual({ txHash: "aa".repeat(32), outputIndex: 1 });
    expect(utxo.output.address).toBe("addr_test1wqexample");
    expect(utxo.output.amount).toEqual([
      { unit: "lovelace", quantity: "60000000" },
      { unit: `${"bb".repeat(28)}544f4b`, quantity: "7" },
    ]);
    expect(utxo.output.plutusData).toBe("d8799f182a01ff");
    expect(utxo.output.dataHash).toBe("cc".repeat(32));
    expect(utxo.output.scriptHash).toBe("dd".repeat(28));
  });

  it("tolerates null asset_list / datum fields (plain wallet UTxO)", () => {
    const utxo = mapKoiosUtxo(
      { tx_hash: "ee".repeat(32), tx_index: 0, value: "5000000", asset_list: null },
      "addr_test1qpexample",
    );
    expect(utxo.output.amount).toEqual([{ unit: "lovelace", quantity: "5000000" }]);
    expect(utxo.output.plutusData).toBeUndefined();
  });
});

describe("mapEpochParams / mapTip", () => {
  it("maps a preprod-shaped epoch_params row", () => {
    const protocol = mapEpochParams({
      epoch_no: 330,
      min_fee_a: 44,
      min_fee_b: 155381,
      max_block_size: 90112,
      max_tx_size: 16384,
      max_bh_size: 1100,
      key_deposit: "2000000",
      pool_deposit: "500000000",
      decentralisation: 0,
      min_pool_cost: "75000000",
      price_mem: 0.0577,
      price_step: 0.0000721,
      max_tx_ex_mem: 17500000,
      max_tx_ex_steps: 10000000000,
      max_block_ex_mem: 77500000,
      max_block_ex_steps: 20000000000,
      max_val_size: 5000,
      collateral_percent: 150,
      max_collateral_inputs: 3,
      coins_per_utxo_size: "4310",
      min_fee_ref_script_cost_per_byte: 15,
    });
    expect(protocol.epoch).toBe(330);
    expect(protocol.minFeeA).toBe(44);
    expect(protocol.coinsPerUtxoSize).toBe(4310);
    expect(protocol.maxTxExSteps).toBe("10000000000");
    expect(protocol.minFeeRefScriptCostPerByte).toBe(15);
  });

  it("maps a tip row", () => {
    const tip = mapTip({
      hash: "ba46dcd4",
      epoch_no: 330,
      abs_slot: 141294066,
      epoch_slot: 375666,
      block_time: 1796977266,
    });
    expect(tip.epoch).toBe(330);
    expect(tip.slot).toBe("141294066");
    expect(tip.time).toBe(1796977266);
  });
});

describe("KoiosRestProvider request shaping (stubbed fetch)", () => {
  it("fetchAddressUTxOs posts address_info and maps utxo_set; empty stays empty", async () => {
    const calls: { url: string; body?: string }[] = [];
    const provider = new KoiosRestProvider("preprod", {
      fetchFn: async (url, init) => {
        calls.push({ url: String(url), body: init?.body as string });
        return new Response(JSON.stringify([{ utxo_set: [] }]), { status: 200 });
      },
    });
    const utxos = await provider.fetchAddressUTxOs("addr_test1qpexample");
    expect(utxos).toEqual([]);
    expect(calls[0].url).toBe("https://preprod.koios.rest/api/v1/address_info");
    expect(JSON.parse(calls[0].body!)).toEqual({ _addresses: ["addr_test1qpexample"] });
  });

  it("get('blocks/latest') returns Blockfrost-shaped time/slot from tip", async () => {
    const provider = new KoiosRestProvider("preprod", {
      fetchFn: async () =>
        new Response(
          JSON.stringify([
            { hash: "ab", epoch_no: 330, abs_slot: 141294066, epoch_slot: 1, block_time: 1796977266 },
          ]),
          { status: 200 },
        ),
    });
    await expect(provider.get("blocks/latest")).resolves.toEqual({
      time: 1796977266,
      slot: 141294066,
      hash: "ab",
      epoch: 330,
    });
  });
});
