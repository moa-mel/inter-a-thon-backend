export function dollarsToCents(amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('Invalid payment amount');
  }

  return BigInt(Math.round(amount * 100));
}

export function centsToDollars(cents: bigint): string {
  return (Number(cents) / 100).toFixed(2);
}