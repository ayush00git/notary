// The checkout offers and what each one does to the price of the cart.

import type { OfferFlags } from './flags.ts';

export const OFFERS = ['control', 'free_shipping', 'ten_off'] as const;
export type Offer = (typeof OFFERS)[number];

/** Maps a flag value to an offer. Anything unknown means no offer. */
export function toOffer(value: unknown): Offer {
  return OFFERS.find((offer) => offer === value) ?? 'control';
}

export interface Banner {
  headline: string;
  detail: string;
}

const BANNERS: Record<Exclude<Offer, 'control'>, Banner> = {
  free_shipping: { headline: 'Free shipping today', detail: 'We cover delivery on this order.' },
  ten_off: { headline: '10% off your order', detail: 'Taken off automatically at checkout.' },
};

/** The banner the store shows above the cart. There is none without an offer. */
export function bannerFor(offer: Offer): Banner | null {
  return offer === 'control' ? null : BANNERS[offer];
}

// Every shopper has the same cart: the Camp Store starter kit.
const CART_SUBTOTAL_CENTS = 4800;
const SHIPPING_CENTS = 600;
const TEN_OFF_RATE = 0.1;

export interface Quote {
  subtotalCents: number;
  shippingCents: number;
  discountCents: number;
  totalCents: number;
}

export function priceCart(offer: Offer): Quote {
  const shippingCents = offer === 'free_shipping' ? 0 : SHIPPING_CENTS;
  const discountCents = offer === 'ten_off' ? Math.round(CART_SUBTOTAL_CENTS * TEN_OFF_RATE) : 0;
  return {
    subtotalCents: CART_SUBTOTAL_CENTS,
    shippingCents,
    discountCents,
    totalCents: CART_SUBTOTAL_CENTS + shippingCents - discountCents,
  };
}

export interface OfferView {
  user: string;
  offer: Offer;
  banner: Banner | null;
}

/** GET /api/offer: the offer for a shopper's cart page. */
export async function showOffer(flags: OfferFlags, user: string): Promise<OfferView> {
  const decision = await flags.decide(user);
  const banner = bannerFor(decision.offer);
  // The store renders the banner as soon as this response arrives, so this is
  // when a shopper with an offer sees it.
  if (banner) flags.markSeen(decision);
  return { user, offer: decision.offer, banner };
}
