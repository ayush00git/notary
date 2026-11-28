// Everything the service asks of Flagsmith: which offer a shopper gets, and the
// events the offer experiment is measured with.

import { Flag, Flagsmith } from '@flagsmith/nodejs';
import type { Config } from './config.ts';
import { toOffer } from './offers.ts';
import type { Offer } from './offers.ts';

/** Events the experiment's metrics count. */
export const PURCHASE_EVENT = 'purchase';
export const CHECKOUT_ERROR_EVENT = 'checkout_error';

export interface OfferDecision {
  user: string;
  /** The offer to serve. */
  offer: Offer;
  /** The variant key Flagsmith bucketed the shopper into, if it reported one. */
  variant: string | null;
  /** The running experiment the shopper is enrolled in, or null if there is none. */
  experimentId: number | null;
}

export class OfferFlags {
  private readonly client: Flagsmith;
  private readonly flagName: string;

  constructor(config: Config) {
    this.flagName = config.flagName;
    this.client = new Flagsmith({
      environmentKey: config.environmentKey,
      apiUrl: `${config.apiUrl}/api/v1/`,
      enableEvents: true,
      // A self-hosted Flagsmith receives events on its own API.
      eventProcessorConfig: { eventsApiUrl: `${config.apiUrl}/api/` },
    });
  }

  /** Evaluates the offer flag for a shopper. This only reads the flag; nothing is recorded. */
  async decide(user: string): Promise<OfferDecision> {
    const flags = await this.client.getIdentityFlags(user);
    const flag = flags.getFlag(this.flagName);
    if (!(flag instanceof Flag) || !flag.enabled) {
      return { user, offer: 'control', variant: null, experimentId: null };
    }
    return {
      user,
      offer: toOffer(flag.value),
      variant: flag.variant ?? null,
      experimentId: flag.experiment?.inExperiment ? flag.experiment.id : null,
    };
  }

  /**
   * Records that the shopper has now seen their side of the offer experiment.
   * Shoppers outside the experiment are served an offer too, but are not part
   * of its results, so nothing is recorded for them.
   */
  markSeen(decision: OfferDecision): void {
    if (decision.experimentId === null || decision.variant === null) return;
    this.client.trackExposureEvent(this.flagName, {
      identifier: decision.user,
      value: decision.variant,
      metadata: { experiment_id: decision.experimentId },
    });
  }

  recordPurchase(user: string, amountCents: number): void {
    this.client.trackEvent(PURCHASE_EVENT, { identifier: user, value: amountCents });
  }

  recordCheckoutError(user: string, reason: string): void {
    this.client.trackEvent(CHECKOUT_ERROR_EVENT, { identifier: user, metadata: { reason } });
  }

  /** Sends everything still buffered and stops the client. */
  async close(): Promise<void> {
    await this.client.flushEvents();
    await this.client.close();
  }
}
