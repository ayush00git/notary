// Recomputes which variant Flagsmith assigns to an identity, outside the app.
//
// The official Node SDK ships Flagsmith's evaluation engine. In local
// evaluation mode it downloads the environment document once (with a
// server-side key) and then buckets identities in this process, with the same
// hashing the server uses. No request is made per identity.

import { Flag, Flagsmith } from '@flagsmith/nodejs';
import { CONTROL } from '../types.ts';
import type { Assignment, VariantResolver } from '../types.ts';

type TraitValue = string | number | boolean;

/** The SDK accepts flat scalar traits; anything else is dropped. */
export function toSdkTraits(traits: Record<string, unknown> | null | undefined): Record<string, TraitValue> | undefined {
  if (!traits) return undefined;
  const clean: Record<string, TraitValue> = {};
  for (const [key, value] of Object.entries(traits)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') clean[key] = value;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export class EngineResolver implements VariantResolver {
  private readonly client: Flagsmith;
  private readonly featureName: string;

  constructor(options: { apiUrl: string; serverKey: string; featureName: string }) {
    if (!options.serverKey.startsWith('ser.')) {
      throw new Error('Local evaluation needs a server-side environment key (it starts with "ser.").');
    }
    this.featureName = options.featureName;
    this.client = new Flagsmith({
      environmentKey: options.serverKey,
      apiUrl: `${options.apiUrl.replace(/\/+$/, '')}/api/v1/`,
      enableLocalEvaluation: true,
    });
  }

  async resolve(identifier: string, traits?: Record<string, unknown> | null): Promise<Assignment> {
    const flags = await this.client.getIdentityFlags(identifier, toSdkTraits(traits));
    const flag = flags.getFlag(this.featureName);
    // The SDK hands back a bare default when the environment has no such flag.
    if (!(flag instanceof Flag)) {
      throw new Error(`Flag "${this.featureName}" was not found in this environment.`);
    }
    return {
      // The engine names the flag's own value "control"; a flag with no variations has no variant.
      variant: flag.variant ?? CONTROL,
      inExperiment: flag.experiment?.inExperiment ?? false,
    };
  }

  /** Stops the SDK's background refresh of the environment document. */
  async close(): Promise<void> {
    await this.client.close();
  }
}
