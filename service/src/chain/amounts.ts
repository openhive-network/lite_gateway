/**
 * Chain amounts as integers of the asset's smallest unit (bigint): HIVE and HBD have 3
 * decimals, VESTS 6. Conversions to plain numbers happen only at the JSON edge.
 */
export type AssetKind = 'HIVE' | 'HBD' | 'VESTS';

const ASSETS: Record<AssetKind, { nai: string; precision: number }> = {
  HIVE: { nai: '@@000000021', precision: 3 },
  HBD: { nai: '@@000000013', precision: 3 },
  VESTS: { nai: '@@000000037', precision: 6 }
};

export type NaiAmount = { amount: string; precision: number; nai: string };

export function nai(units: bigint, kind: AssetKind): NaiAmount {
  const { nai: id, precision } = ASSETS[kind];
  return { amount: units.toString(), precision, nai: id };
}

/** The units of an API asset ({ amount, precision, nai }); `amount` is already in units. */
export function unitsOf(asset: { amount: string | number }): bigint {
  return BigInt(asset.amount);
}

/** "12.345" (at most `precision` decimals) -> 12345n for precision 3. */
export function parseUnits(value: string, precision = 3): bigint {
  const [whole = '0', fraction = ''] = value.split('.');
  if (fraction.length > precision) throw new Error(`${value} has more than ${precision} decimals`);
  return BigInt(whole) * 10n ** BigInt(precision) + BigInt(fraction.padEnd(precision, '0') || '0');
}

/** 12345n HIVE -> "12.345 HIVE", the legacy text form (logs and the treasury log). */
export function formatAsset(units: bigint, kind: AssetKind): string {
  const { precision } = ASSETS[kind];
  const sign = units < 0n ? '-' : '';
  const abs = units < 0n ? -units : units;
  const scale = 10n ** BigInt(precision);
  return `${sign}${abs / scale}.${(abs % scale).toString().padStart(precision, '0')} ${kind}`;
}

/** 12345n -> 12.345 for precision 3 (for JSON answers only). */
export function toNumber(units: bigint, precision = 3): number {
  return Number(units) / 10 ** precision;
}

/** `units` of one asset in another at the price base/quote (`units` in quote), rounded down. */
export function convert(units: bigint, price: { base: bigint; quote: bigint }): bigint {
  return price.quote === 0n ? 0n : (units * price.base) / price.quote;
}
