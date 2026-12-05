import { BigNumber } from "bignumber.js";

/**
 * Upstream 1.6.0 validator/src/utilities/pg_numeric.ts roundPgNumeric: round a decimal to
 * PostgreSQL NUMERIC(precision, scale). Returns undefined for invalid input or overflow.
 */
export function roundPgNumeric(value: unknown, precision: number, scale: number): BigNumber | undefined {
  if (!Number.isInteger(precision) || precision < 1 || precision > 1000 || !Number.isInteger(scale) || scale < -1000 || scale > 1000) {
    throw new RangeError(`Invalid PostgreSQL numeric(${precision},${scale}) declaration.`);
  }
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return;
  const decimal = new BigNumber(value);
  if (!decimal.isFinite()) return;
  // Check whether the rounded value fits the column's precision.
  const units = decimal.shiftedBy(scale).integerValue(BigNumber.ROUND_HALF_UP);
  if (units.abs().gte(new BigNumber(1).shiftedBy(precision))) return;
  return units.isZero() ? new BigNumber(0) : units.shiftedBy(-scale);
}

/** Upstream price_feed.ts roundPriceForNumeric12_6: a positive price that fits numeric(12,6). */
export function roundPriceForNumeric12_6(value: unknown): number | undefined {
  const price = roundPgNumeric(value, 12, 6);
  return price?.gt(0) ? price.toNumber() : undefined;
}
