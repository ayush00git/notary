// The ledger is the ground truth of a known-answer run: what each synthetic
// user actually experienced and did, written down by whatever drove the
// traffic. Everything Flagsmith reports is later compared against it.

import type { VariantKey } from '../types.ts';

export interface LedgerUser {
  identifier: string;
  /** The variant the user actually experienced. */
  variant: VariantKey;
  /** Whether the user did the thing the metric counts. */
  converted: boolean;
}

export interface Ledger {
  users: LedgerUser[];
}

export interface ArmTotals {
  users: number;
  conversions: number;
}

export function ledgerTotals(ledger: Ledger): Record<VariantKey, ArmTotals> {
  const totals: Record<VariantKey, ArmTotals> = {};
  for (const user of ledger.users) {
    const arm = (totals[user.variant] ??= { users: 0, conversions: 0 });
    arm.users += 1;
    if (user.converted) arm.conversions += 1;
  }
  return totals;
}

/**
 * Validates a ledger produced outside this process (for example by a
 * browser-driven traffic script) and rejects anything that would make the
 * comparison meaningless, such as the same user appearing twice.
 */
export function parseLedger(raw: unknown): Ledger {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { users?: unknown }).users)) {
    throw new Error('A ledger must be an object with a "users" array.');
  }
  const seen = new Set<string>();
  const users = (raw as { users: unknown[] }).users.map((entry, index) => {
    const user = entry as Partial<LedgerUser> | null;
    if (
      typeof user !== 'object' ||
      user === null ||
      typeof user.identifier !== 'string' ||
      user.identifier === '' ||
      typeof user.variant !== 'string' ||
      user.variant === '' ||
      typeof user.converted !== 'boolean'
    ) {
      throw new Error(`Ledger user ${index} needs a string identifier, a string variant and a boolean converted.`);
    }
    if (seen.has(user.identifier)) {
      throw new Error(`Ledger user "${user.identifier}" appears more than once.`);
    }
    seen.add(user.identifier);
    return { identifier: user.identifier, variant: user.variant, converted: user.converted };
  });
  return { users };
}
