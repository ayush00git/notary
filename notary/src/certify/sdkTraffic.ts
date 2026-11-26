// A traffic driver that plays synthetic users through the official Node SDK:
// each user asks for the experiment flag (which records the exposure) and then
// converts or not at the true rate planted for the variant they got.
//
// It returns the ledger of what really happened. A browser-driven script that
// uses a real app can stand in for this driver as long as it produces the same
// ledger shape.

import { Flag, Flagsmith } from '@flagsmith/nodejs';
import { createRng } from '../stats/random.ts';
import { CONTROL } from '../types.ts';
import type { VariantKey } from '../types.ts';
import type { Ledger, LedgerUser } from './ledger.ts';

export interface TrafficContext {
  apiUrl: string;
  /** Client-side environment key: the same one a real app would use. */
  environmentKey: string;
  flagName: string;
  /** The conversion event the experiment's metric counts. */
  eventName: string;
}

/** Anything that sends users through an experiment and reports what really happened. */
export type TrafficDriver = (context: TrafficContext) => Promise<Ledger>;

export interface SdkTrafficOptions {
  users: number;
  /** True conversion rate per variant. A variant that is not listed never converts. */
  planted: Record<VariantKey, number>;
  seed: number;
  /** Prefix for the synthetic users' identifiers, so separate runs never collide. */
  identifierPrefix: string;
  concurrency?: number;
}

export function sdkTraffic(options: SdkTrafficOptions): TrafficDriver {
  return async (context) => {
    const apiUrl = context.apiUrl.replace(/\/+$/, '');
    const client = new Flagsmith({
      environmentKey: context.environmentKey,
      apiUrl: `${apiUrl}/api/v1/`,
      enableEvents: true,
      // A self-hosted instance using its own database receives events itself.
      eventProcessorConfig: { eventsApiUrl: `${apiUrl}/api/` },
    });

    // Every user's dice roll is drawn up front, so the outcome depends only on
    // the seed and never on the order in which requests happen to finish.
    const rng = createRng(options.seed);
    const rolls = Array.from({ length: options.users }, () => rng.uniform());
    const users: LedgerUser[] = new Array(options.users);

    let next = 0;
    async function worker(): Promise<void> {
      while (next < options.users) {
        const index = next++;
        const identifier = `${options.identifierPrefix}_${index}`;
        const flag = await client.getExperimentFlag(context.flagName, identifier);
        if (!(flag instanceof Flag)) {
          throw new Error(`Flag "${context.flagName}" was not found in this environment.`);
        }
        const variant = flag.variant ?? CONTROL;
        const converted = rolls[index]! < (options.planted[variant] ?? 0);
        if (converted) client.trackEvent(context.eventName, { identifier });
        users[index] = { identifier, variant, converted };
      }
    }

    try {
      await Promise.all(Array.from({ length: options.concurrency ?? 8 }, worker));
    } finally {
      // Sends whatever is still buffered; without this the last events are dropped.
      await client.close();
    }
    return { users };
  };
}
