// VestFlow local plan registry — product code written for the hackathon.
//
// The chain is the source of truth for funds, but a grantor needs an index:
// which plans exist, their labels, the datum each was locked with, and how
// much has been claimed so far. That index is a plain JSON file the CLI
// maintains (default ./vestflow-plans.json). It contains no secrets — only
// public key hashes, datums and transaction hashes — so it can be shared
// with the team or imported into the static frontend.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import type { VestingDatum } from "@contracts-library/meshjs";

import { adaToLovelace, type PlanInput } from "./plan.js";

export interface PlanRecord {
  id: string;
  label: string;
  /** Bech32 beneficiary address as entered (for display). */
  beneficiaryAddress?: string;
  datum: {
    beneficiary: { kind: "key"; hash: string };
    locker: { kind: "key"; hash: string };
    vesting: { policyId: string; assetName: string; total: string }[];
    startTime: number;
    endTime: number;
    recoveryTime: number;
  };
  /** Transaction that created the vesting UTxO. */
  lockTxHash: string;
  /** Current vesting UTxO (moves on every partial claim). */
  utxo: { txHash: string; outputIndex: number };
  /** Per-asset quantity already claimed, keyed "policyId:assetName". */
  claimed: Record<string, string>;
  history: { action: "lock" | "claim" | "cancel"; txHash: string; at: number }[];
  closed?: "claimed-full" | "cancelled";
}

export function datumToRecord(datum: VestingDatum): PlanRecord["datum"] {
  if (datum.beneficiary.kind !== "key" || datum.locker.kind !== "key") {
    throw new Error("registry only stores key-credential plans");
  }
  return {
    beneficiary: { kind: "key", hash: datum.beneficiary.hash },
    locker: { kind: "key", hash: datum.locker.hash },
    vesting: datum.vesting.map((a) => ({
      policyId: a.policyId,
      assetName: a.assetName,
      total: a.total.toString(),
    })),
    startTime: datum.startTime,
    endTime: datum.endTime,
    recoveryTime: datum.recoveryTime,
  };
}

export function recordToDatum(record: PlanRecord): VestingDatum {
  return {
    beneficiary: record.datum.beneficiary,
    locker: record.datum.locker,
    vesting: record.datum.vesting.map((a) => ({
      policyId: a.policyId,
      assetName: a.assetName,
      total: BigInt(a.total),
    })),
    startTime: record.datum.startTime,
    endTime: record.datum.endTime,
    recoveryTime: record.datum.recoveryTime,
  };
}

export class Registry {
  constructor(private readonly path: string) {}

  load(): PlanRecord[] {
    if (!existsSync(this.path)) return [];
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error(`${this.path} is not a VestFlow registry (expected a JSON array)`);
    }
    return parsed as PlanRecord[];
  }

  save(records: PlanRecord[]): void {
    writeFileSync(this.path, JSON.stringify(records, null, 2) + "\n");
  }

  add(record: PlanRecord): void {
    const records = this.load();
    if (records.some((r) => r.id === record.id)) {
      throw new Error(`plan id "${record.id}" already exists in ${this.path}`);
    }
    records.push(record);
    this.save(records);
  }

  update(id: string, mutate: (r: PlanRecord) => void): PlanRecord {
    const records = this.load();
    const record = records.find((r) => r.id === id);
    if (!record) throw new Error(`no plan with id "${id}" in ${this.path}`);
    mutate(record);
    this.save(records);
    return record;
  }

  get(id: string): PlanRecord {
    const record = this.load().find((r) => r.id === id);
    if (!record) throw new Error(`no plan with id "${id}" in ${this.path}`);
    return record;
  }
}

/** Slug-ish plan id from a label, unique within the registry. */
export function planId(label: string, existing: PlanRecord[]): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "plan";
  let id = base;
  for (let n = 2; existing.some((r) => r.id === id); n++) id = `${base}-${n}`;
  return id;
}

// ---------------------------------------------------------------------------
// Batch import: a whole team's grants in one file.
//
// JSON: [{ "label": "...", "beneficiary": "addr_test1..." | "<56-hex key hash>",
//          "ada": "12000", "start": "2027-01-01", "end": "2031-01-01",
//          "recovery": "2031-07-01", "cliff": "2028-01-01" }, ...]
// CSV with the same column names as a header row works too.
// ---------------------------------------------------------------------------

export interface BatchRow {
  label: string;
  beneficiary: string;
  ada: string;
  start: string;
  end: string;
  recovery: string;
  cliff?: string;
}

export function parseBatch(text: string): BatchRow[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    const rows = JSON.parse(trimmed) as BatchRow[];
    if (!Array.isArray(rows)) throw new Error("batch JSON must be an array of rows");
    return rows.map((r, i) => requireRow(r, i));
  }
  const [headerLine, ...lines] = trimmed.split(/\r?\n/).filter((l) => l.trim());
  const headers = splitCsv(headerLine).map((h) => h.trim().toLowerCase());
  return lines.map((line, i) => {
    const cells = splitCsv(line);
    const row = Object.fromEntries(
      headers.map((h, j) => [h, (cells[j] ?? "").trim()]),
    ) as unknown as BatchRow;
    return requireRow(row, i);
  });
}

function requireRow(row: BatchRow, index: number): BatchRow {
  for (const field of ["label", "beneficiary", "ada", "start", "end", "recovery"] as const) {
    if (!row[field]?.trim()) {
      throw new Error(`batch row ${index + 1}: missing "${field}"`);
    }
  }
  return row;
}

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else cell += ch;
  }
  cells.push(cell);
  return cells;
}

/** Parse a date ("2027-01-01", ISO datetime, or epoch ms) to POSIX ms. */
export function parseTime(value: string): number {
  if (/^\d{10,}$/.test(value.trim())) return Number(value.trim());
  const t = Date.parse(value.trim());
  if (Number.isNaN(t)) {
    throw new Error(`invalid date "${value}" (use YYYY-MM-DD or ISO datetime)`);
  }
  return t;
}

/**
 * Turn a batch row into a PlanInput. `resolveKeyHash` maps a bech32 address
 * (or a raw 56-hex key hash) to the beneficiary key hash — injected so this
 * module stays free of address-codec dependencies in unit tests.
 */
export function rowToPlanInput(
  row: BatchRow,
  lockerKeyHash: string,
  resolveKeyHash: (beneficiary: string) => string,
): PlanInput {
  return {
    label: row.label,
    beneficiaryKeyHash: resolveKeyHash(row.beneficiary),
    lockerKeyHash,
    assets: [{ policyId: "", assetName: "", total: adaToLovelace(row.ada) }],
    startTime: parseTime(row.start),
    endTime: parseTime(row.end),
    recoveryTime: parseTime(row.recovery),
    cliffTime: row.cliff?.trim() ? parseTime(row.cliff) : undefined,
  };
}
