import { describe, expect, it } from "vitest";

import {
  adaToLovelace,
  assertCancellable,
  assertClaimable,
  assertValidPlan,
  lovelaceToAda,
  planStatus,
  planToDatum,
  type PlanInput,
} from "./plan.js";
import { parseBatch, parseTime, planId, rowToPlanInput } from "./registry.js";

const BEN = "aa".repeat(28);
const LOCKER = "bb".repeat(28);
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2027, 0, 1);

function plan(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    label: "Alice — engineering",
    beneficiaryKeyHash: BEN,
    lockerKeyHash: LOCKER,
    assets: [{ policyId: "", assetName: "", total: 100_000_000n }],
    startTime: T0,
    endTime: T0 + 100 * DAY,
    recoveryTime: T0 + 130 * DAY,
    ...overrides,
  };
}

describe("plan validation", () => {
  it("accepts a well-formed plan and folds the cliff into the datum start", () => {
    const datum = planToDatum(plan({ cliffTime: T0 + 25 * DAY }));
    expect(datum.startTime).toBe(T0 + 25 * DAY);
    expect(datum.beneficiary).toEqual({ kind: "key", hash: BEN });
  });

  it("rejects recovery before end (locker could claw back claimable funds)", () => {
    expect(() => assertValidPlan(plan({ recoveryTime: T0 + 50 * DAY }))).toThrow(
      /recoveryTime must be after endTime/,
    );
  });

  it("rejects inverted schedules, bad key hashes and empty bundles", () => {
    expect(() => assertValidPlan(plan({ endTime: T0 }))).toThrow(/startTime/);
    expect(() => assertValidPlan(plan({ beneficiaryKeyHash: "xyz" }))).toThrow(
      /56 hex/,
    );
    expect(() => assertValidPlan(plan({ assets: [] }))).toThrow(/at least one/);
    expect(() =>
      assertValidPlan(
        plan({ assets: [{ policyId: "", assetName: "", total: 0n }] }),
      ),
    ).toThrow(/positive/);
  });

  it("rejects a cliff outside the schedule", () => {
    expect(() => assertValidPlan(plan({ cliffTime: T0 + 100 * DAY }))).toThrow(
      /cliff/,
    );
  });
});

describe("schedule status", () => {
  const datum = planToDatum(plan());

  it("is in cliff phase before start with nothing vested", () => {
    const s = planStatus(datum, T0 - DAY);
    expect(s.phase).toBe("cliff");
    expect(s.assets[0].vested).toBe(0n);
    expect(s.progress).toBe(0);
  });

  it("streams linearly: half the time, half the amount", () => {
    const s = planStatus(datum, T0 + 50 * DAY);
    expect(s.phase).toBe("streaming");
    expect(s.assets[0].vested).toBe(50_000_000n);
    expect(s.assets[0].unvested).toBe(50_000_000n);
    expect(s.progress).toBeCloseTo(0.5);
  });

  it("is fully vested at end and recoverable only after recovery", () => {
    expect(planStatus(datum, T0 + 100 * DAY).phase).toBe("fully-vested");
    expect(planStatus(datum, T0 + 100 * DAY).assets[0].vested).toBe(100_000_000n);
    expect(planStatus(datum, T0 + 130 * DAY).phase).toBe("fully-vested");
    expect(planStatus(datum, T0 + 130 * DAY + 1).phase).toBe("recoverable");
  });
});

describe("claim / cancel guards (negative cases)", () => {
  const datum = planToDatum(plan());

  it("rejects a claim before anything has vested", () => {
    expect(() => assertClaimable(datum, T0 - 1, BEN)).toThrow(/nothing has vested/);
  });

  it("rejects a claim by anyone but the beneficiary", () => {
    expect(() => assertClaimable(datum, T0 + 50 * DAY, LOCKER)).toThrow(
      /only the beneficiary/,
    );
  });

  it("rejects a second claim when nothing new has vested (over-claim guard)", () => {
    const claimed = new Map([[":", 50_000_000n]]);
    expect(() => assertClaimable(datum, T0 + 50 * DAY, BEN, claimed)).toThrow(
      /nothing new/,
    );
    // …but a day later there is more to take.
    expect(() =>
      assertClaimable(datum, T0 + 51 * DAY, BEN, claimed),
    ).not.toThrow();
  });

  it("rejects cancel by the beneficiary and cancel before recovery", () => {
    expect(() => assertCancellable(datum, T0 + 131 * DAY, BEN)).toThrow(
      /only the locker/,
    );
    expect(() => assertCancellable(datum, T0 + 130 * DAY, LOCKER)).toThrow(
      /not recoverable/,
    );
    expect(() => assertCancellable(datum, T0 + 130 * DAY + 1, LOCKER)).not.toThrow();
  });
});

describe("amount parsing", () => {
  it("parses and formats ADA exactly", () => {
    expect(adaToLovelace("1250.5")).toBe(1_250_500_000n);
    expect(adaToLovelace("0.000001")).toBe(1n);
    expect(() => adaToLovelace("1.0000001")).toThrow(/invalid ADA/);
    expect(() => adaToLovelace("-5")).toThrow(/invalid ADA/);
    expect(lovelaceToAda(1_250_500_000n)).toBe("1250.5");
    expect(lovelaceToAda(100_000_000n)).toBe("100");
  });
});

describe("batch import", () => {
  const csv = [
    "label,beneficiary,ada,start,end,recovery,cliff",
    `"Alice, eng",${BEN},12000,2027-01-01,2031-01-01,2031-07-01,2028-01-01`,
    `Bob,${"cc".repeat(28)},6000.5,2027-01-01,2030-01-01,2030-07-01,`,
  ].join("\n");

  it("parses CSV with quoted labels and optional cliff", () => {
    const rows = parseBatch(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0].label).toBe("Alice, eng");
    const input = rowToPlanInput(rows[0], LOCKER, (b) => b);
    expect(input.assets[0].total).toBe(12_000_000_000n);
    expect(input.cliffTime).toBe(Date.UTC(2028, 0, 1));
    expect(() => assertValidPlan(input)).not.toThrow();
  });

  it("parses JSON batches and rejects rows with missing fields", () => {
    const rows = parseBatch(
      JSON.stringify([
        {
          label: "Carol",
          beneficiary: BEN,
          ada: "100",
          start: "2027-01-01",
          end: "2028-01-01",
          recovery: "2028-06-01",
        },
      ]),
    );
    expect(rows[0].label).toBe("Carol");
    expect(() => parseBatch('[{"label":"x"}]')).toThrow(/missing/);
  });

  it("parses dates and epoch ms", () => {
    expect(parseTime("2027-01-01")).toBe(Date.UTC(2027, 0, 1));
    expect(parseTime("1798761600000")).toBe(1798761600000);
    expect(() => parseTime("next tuesday")).toThrow(/invalid date/);
  });

  it("derives unique plan ids", () => {
    expect(planId("Alice — Engineering!", [])).toBe("alice-engineering");
    expect(planId("Alice", [{ id: "alice" } as never])).toBe("alice-2");
  });
});
