// VestFlow plan model — the product layer we wrote for the hackathon.
//
// A "plan" is one team member's token grant: a bundle of assets locked in a
// ContractsLibrary linear-vesting UTxO, released to the beneficiary between
// startTime and endTime, recoverable by the locker after recoveryTime.
// This module is pure (no chain access): validation, schedule math and
// status derivation, so it is unit-testable and reusable by the CLI, the
// static frontend's data format and any future service.

import {
  sortVestingBundle,
  vestedQuantity,
  type VestedAsset,
  type VestingDatum,
} from "@contracts-library/meshjs";

export const LOVELACE_PER_ADA = 1_000_000n;

/** What a grantor types in (CLI flags, batch file, or the web form). */
export interface PlanInput {
  /** Human label, e.g. "Alice — engineering, 4y/1y cliff". */
  label: string;
  /** Beneficiary payment key hash (56 hex chars). */
  beneficiaryKeyHash: string;
  /** Locker (grantor) payment key hash (56 hex chars). */
  lockerKeyHash: string;
  /** Assets to vest. Ada is `{ policyId: "", assetName: "", total }`. */
  assets: VestedAsset[];
  /** POSIX ms when streaming starts. */
  startTime: number;
  /** POSIX ms when fully vested. Must be > startTime. */
  endTime: number;
  /** POSIX ms after which the locker may recover the remainder. > endTime. */
  recoveryTime: number;
  /**
   * Optional cliff (POSIX ms, startTime <= cliff < endTime). Nothing is
   * claimable before the cliff; from the cliff the full amount streams
   * linearly to endTime. Implemented by moving the on-chain start to the
   * cliff, which is exactly the ContractsLibrary schedule shape.
   */
  cliffTime?: number;
}

export type PlanPhase =
  | "cliff" // before the effective start: nothing claimable
  | "streaming" // partially vested
  | "fully-vested" // now >= endTime, remainder still claimable
  | "recoverable"; // now > recoveryTime: locker may cancel

export interface AssetStatus {
  policyId: string;
  assetName: string;
  total: bigint;
  /** Vested by `now` under the schedule (what the beneficiary may take). */
  vested: bigint;
  /** Still locked if nothing has been claimed yet: total - vested. */
  unvested: bigint;
}

export interface PlanStatus {
  phase: PlanPhase;
  /** 0..1 fraction of the schedule elapsed (clamped). */
  progress: number;
  assets: AssetStatus[];
}

const KEY_HASH_RE = /^[0-9a-f]{56}$/i;

/** Throw with a grantor-readable message unless the plan is well-formed. */
export function assertValidPlan(input: PlanInput): void {
  if (!input.label.trim()) throw new Error("plan label must not be empty");
  for (const [role, hash] of [
    ["beneficiary", input.beneficiaryKeyHash],
    ["locker", input.lockerKeyHash],
  ] as const) {
    if (!KEY_HASH_RE.test(hash)) {
      throw new Error(
        `${role} key hash must be 56 hex characters, got "${hash}"`,
      );
    }
  }
  if (input.assets.length === 0) {
    throw new Error("plan must vest at least one asset");
  }
  for (const a of input.assets) {
    if (a.total <= 0n) {
      throw new Error(
        `asset ${a.policyId || "ada"} total must be positive, got ${a.total}`,
      );
    }
  }
  const { startTime, endTime, recoveryTime, cliffTime } = input;
  for (const [name, t] of [
    ["startTime", startTime],
    ["endTime", endTime],
    ["recoveryTime", recoveryTime],
  ] as const) {
    if (!Number.isSafeInteger(t) || t <= 0) {
      throw new Error(`${name} must be a positive POSIX-ms integer, got ${t}`);
    }
  }
  if (!(startTime < endTime)) {
    throw new Error("startTime must be before endTime");
  }
  if (!(endTime < recoveryTime)) {
    throw new Error(
      "recoveryTime must be after endTime (otherwise the locker could " +
        "recover funds the beneficiary has not had a chance to claim)",
    );
  }
  if (cliffTime !== undefined) {
    if (!(startTime <= cliffTime && cliffTime < endTime)) {
      throw new Error("cliffTime must satisfy startTime <= cliff < endTime");
    }
  }
}

/** The on-chain datum for a plan (cliff folded into the start). */
export function planToDatum(input: PlanInput): VestingDatum {
  assertValidPlan(input);
  return {
    beneficiary: { kind: "key", hash: input.beneficiaryKeyHash.toLowerCase() },
    locker: { kind: "key", hash: input.lockerKeyHash.toLowerCase() },
    vesting: sortVestingBundle(input.assets),
    startTime: input.cliffTime ?? input.startTime,
    endTime: input.endTime,
    recoveryTime: input.recoveryTime,
  };
}

/** Schedule status of a datum at `now` (POSIX ms). Pure. */
export function planStatus(datum: VestingDatum, now: number): PlanStatus {
  const { startTime, endTime, recoveryTime } = datum;
  const phase: PlanPhase =
    now > recoveryTime
      ? "recoverable"
      : now >= endTime
        ? "fully-vested"
        : now >= startTime
          ? "streaming"
          : "cliff";
  const progress = Math.min(
    1,
    Math.max(0, (now - startTime) / (endTime - startTime)),
  );
  return {
    phase,
    progress,
    assets: datum.vesting.map((a) => {
      const vested = vestedQuantity(a.total, startTime, endTime, now);
      return {
        policyId: a.policyId,
        assetName: a.assetName,
        total: a.total,
        vested,
        unvested: a.total - vested,
      };
    }),
  };
}

/**
 * Guard rails the CLI applies before building a claim, mirroring what the
 * validator would reject on-chain — failing fast with a readable reason
 * instead of a script error. `claimedSoFar` is per-asset lovelace/quantity
 * already taken in earlier partial claims (from the local registry).
 */
export function assertClaimable(
  datum: VestingDatum,
  now: number,
  claimerKeyHash: string,
  claimedSoFar: ReadonlyMap<string, bigint> = new Map(),
): void {
  if (datum.beneficiary.kind !== "key") {
    throw new Error("script beneficiaries claim via their authorizer, not the CLI");
  }
  if (claimerKeyHash.toLowerCase() !== datum.beneficiary.hash.toLowerCase()) {
    throw new Error(
      "only the beneficiary can claim this plan " +
        `(beneficiary ${datum.beneficiary.hash}, wallet ${claimerKeyHash})`,
    );
  }
  const status = planStatus(datum, now);
  const claimable = status.assets.some(
    (a) => a.vested - (claimedSoFar.get(assetKey(a.policyId, a.assetName)) ?? 0n) > 0n,
  );
  if (!claimable) {
    throw new Error(
      status.phase === "cliff"
        ? `nothing has vested yet (streaming starts ${new Date(datum.startTime).toISOString()})`
        : "nothing new has vested since the last claim",
    );
  }
}

/** Guard rails before building a cancel (locker recovery). */
export function assertCancellable(
  datum: VestingDatum,
  now: number,
  claimerKeyHash: string,
): void {
  if (datum.locker.kind !== "key") {
    throw new Error("script lockers cancel via their authorizer, not the CLI");
  }
  if (claimerKeyHash.toLowerCase() !== datum.locker.hash.toLowerCase()) {
    throw new Error(
      "only the locker can cancel this plan " +
        `(locker ${datum.locker.hash}, wallet ${claimerKeyHash})`,
    );
  }
  // The validator requires the validity lower bound strictly after
  // recoveryTime; equality is rejected on-chain.
  if (now <= datum.recoveryTime) {
    throw new Error(
      `plan is not recoverable until after ${new Date(datum.recoveryTime).toISOString()} ` +
        "(the beneficiary keeps the full window to claim first)",
    );
  }
}

export function assetKey(policyId: string, assetName: string): string {
  return `${policyId.toLowerCase()}:${assetName.toLowerCase()}`;
}

/** Parse an ADA amount like "1250.5" into lovelace, exactly. */
export function adaToLovelace(ada: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(ada.trim());
  if (!m) throw new Error(`invalid ADA amount "${ada}" (use e.g. 1250.5)`);
  const frac = (m[2] ?? "").padEnd(6, "0");
  return BigInt(m[1]) * LOVELACE_PER_ADA + BigInt(frac || "0");
}

/** Format lovelace as an ADA decimal string. */
export function lovelaceToAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  const whole = abs / LOVELACE_PER_ADA;
  const frac = (abs % LOVELACE_PER_ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
}
