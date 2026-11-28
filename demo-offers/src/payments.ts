// A stand-in for the card processor. It knows the two test cards the store
// uses outside production and answers the way the real processor would.

import { randomUUID } from 'node:crypto';

export type ChargeResult =
  | { status: 'approved'; reference: string }
  | { status: 'declined'; reason: string }
  | { status: 'invalid'; reason: string };

const APPROVED_CARD = '4242';
const DECLINED_CARD = '0002';

/** Test cards are recognised by their last four digits. */
export function charge(card: string, amountCents: number): ChargeResult {
  const digits = card.replace(/[\s-]/g, '');
  if (!/^\d{4,19}$/.test(digits)) return { status: 'invalid', reason: 'card_number_malformed' };
  if (amountCents <= 0) return { status: 'invalid', reason: 'amount_not_positive' };

  const lastFour = digits.slice(-4);
  if (lastFour === APPROVED_CARD) return { status: 'approved', reference: `ch_${randomUUID()}` };
  if (lastFour === DECLINED_CARD) return { status: 'declined', reason: 'card_declined' };
  return { status: 'invalid', reason: 'card_not_supported' };
}
