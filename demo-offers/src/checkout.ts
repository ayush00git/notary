// Checkout: pricing the cart with the shopper's offer, then taking payment.

import type { OfferFlags } from './flags.ts';
import { priceCart } from './offers.ts';
import type { Offer, Quote } from './offers.ts';
import { charge } from './payments.ts';

interface OpenCheckout {
  offer: Offer;
  quote: Quote;
  openedAt: number;
}

const CHECKOUT_TTL_MS = 30 * 60 * 1000;

/** Checkouts that were started and not yet paid, one per shopper. Kept in memory. */
export class Checkouts {
  private readonly open = new Map<string, OpenCheckout>();

  start(user: string, offer: Offer, quote: Quote): void {
    this.dropExpired();
    this.open.set(user, { offer, quote, openedAt: Date.now() });
  }

  find(user: string): OpenCheckout | undefined {
    const checkout = this.open.get(user);
    if (checkout && Date.now() - checkout.openedAt > CHECKOUT_TTL_MS) {
      this.open.delete(user);
      return undefined;
    }
    return checkout;
  }

  finish(user: string): void {
    this.open.delete(user);
  }

  private dropExpired(): void {
    const cutoff = Date.now() - CHECKOUT_TTL_MS;
    for (const [user, checkout] of this.open) {
      if (checkout.openedAt < cutoff) this.open.delete(user);
    }
  }
}

export interface CheckoutView {
  user: string;
  offer: Offer;
  subtotal_cents: number;
  shipping_cents: number;
  discount_cents: number;
  total_cents: number;
}

/** POST /api/checkout: opens the checkout page with the shopper's offer applied. */
export async function startCheckout(flags: OfferFlags, checkouts: Checkouts, user: string): Promise<CheckoutView> {
  const decision = await flags.decide(user);
  const quote = priceCart(decision.offer);
  // Shoppers without an offer get no banner. The regular price on the checkout
  // page is the first thing they see of their side of the test.
  if (decision.offer === 'control') flags.markSeen(decision);
  checkouts.start(user, decision.offer, quote);
  return {
    user,
    offer: decision.offer,
    subtotal_cents: quote.subtotalCents,
    shipping_cents: quote.shippingCents,
    discount_cents: quote.discountCents,
    total_cents: quote.totalCents,
  };
}

export type PaymentView =
  | { httpStatus: 200; body: { user: string; status: 'paid'; total_cents: number; reference: string } }
  | { httpStatus: 400 | 402 | 409; body: { user: string; status: 'declined' | 'invalid' | 'no_checkout'; reason: string } };

/** POST /api/pay: charges the card for the shopper's open checkout. */
export function pay(flags: OfferFlags, checkouts: Checkouts, user: string, card: string): PaymentView {
  const checkout = checkouts.find(user);
  if (!checkout) {
    return { httpStatus: 409, body: { user, status: 'no_checkout', reason: 'start a checkout first' } };
  }

  const result = charge(card, checkout.quote.totalCents);
  if (result.status === 'approved') {
    flags.recordPurchase(user, checkout.quote.totalCents);
    checkouts.finish(user);
    return {
      httpStatus: 200,
      body: { user, status: 'paid', total_cents: checkout.quote.totalCents, reference: result.reference },
    };
  }
  if (result.status === 'declined') {
    // The checkout stays open so the shopper can try another card.
    flags.recordCheckoutError(user, result.reason);
    return { httpStatus: 402, body: { user, status: 'declined', reason: result.reason } };
  }
  return { httpStatus: 400, body: { user, status: 'invalid', reason: result.reason } };
}
