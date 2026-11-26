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

/** Flagsmith implements an experiment's rollout as a system segment with this name. */
export function rolloutSegmentName(experimentId: number): string {
  return `experiment-${experimentId}-rollout`;
}

interface SegmentCondition {
  operator?: string;
  value?: unknown;
}
interface SegmentRule {
  conditions?: SegmentCondition[];
  rules?: SegmentRule[];
}

function setPercentageSplit(rules: SegmentRule[] | undefined, percentage: number): void {
  for (const rule of rules ?? []) {
    for (const condition of rule.conditions ?? []) {
      if (condition.operator === 'PERCENTAGE_SPLIT') condition.value = String(percentage);
    }
    setPercentageSplit(rule.rules, percentage);
  }
}

/**
 * Returns a copy of an environment document in which one experiment's rollout
 * covers `percentage` of identities. Enrolment is `hash(identity) <= rollout`,
 * so evaluating at the highest rollout the experiment ever had tells us who
 * was enrolled at any point, even if the rollout was lowered since.
 */
export function withRolloutPercentage<T>(document: T, experimentId: number, percentage: number): T {
  const copy = structuredClone(document) as { project?: { segments?: { name?: string; rules?: SegmentRule[] }[] } };
  for (const segment of copy.project?.segments ?? []) {
    if (segment.name === rolloutSegmentName(experimentId)) setPercentageSplit(segment.rules, percentage);
  }
  return copy as T;
}

/** A fetch that rewrites the environment document on its way to the SDK. */
function documentPatchingFetch(experimentId: number, percentage: number): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!response.ok || !url.includes('environment-document')) return response;
    const patched = withRolloutPercentage(await response.json(), experimentId, percentage);
    return new Response(JSON.stringify(patched), { status: response.status, headers: response.headers });
  };
}

export interface EngineResolverOptions {
  apiUrl: string;
  serverKey: string;
  featureName: string;
  experimentId: number;
  /**
   * Evaluate as if the rollout were this percentage instead of its current
   * value. Pass the highest rollout the experiment has had.
   */
  rolloutPercentage?: number;
}

export class EngineResolver implements VariantResolver {
  private readonly client: Flagsmith;
  private readonly featureName: string;
  private readonly segmentName: string;

  constructor(options: EngineResolverOptions) {
    if (!options.serverKey.startsWith('ser.')) {
      throw new Error('Local evaluation needs a server-side environment key (it starts with "ser.").');
    }
    this.featureName = options.featureName;
    this.segmentName = rolloutSegmentName(options.experimentId);
    this.client = new Flagsmith({
      environmentKey: options.serverKey,
      apiUrl: `${options.apiUrl.replace(/\/+$/, '')}/api/v1/`,
      enableLocalEvaluation: true,
      fetch:
        options.rolloutPercentage === undefined
          ? undefined
          : documentPatchingFetch(options.experimentId, options.rolloutPercentage),
    });
  }

  async resolve(identifier: string, traits?: Record<string, unknown> | null): Promise<Assignment> {
    const sdkTraits = toSdkTraits(traits);
    const flags = await this.client.getIdentityFlags(identifier, sdkTraits);
    const flag = flags.getFlag(this.featureName);
    // The SDK hands back a bare default when the environment has no such flag.
    if (!(flag instanceof Flag)) {
      throw new Error(`Flag "${this.featureName}" was not found in this environment.`);
    }
    // Enrolment is read from the rollout segment, not from the flag's experiment
    // metadata: Flagsmith drops that metadata while an experiment is paused,
    // although it keeps serving the variants.
    const segments = await this.client.getIdentitySegments(identifier, sdkTraits);
    return {
      // The engine names the flag's own value "control"; a flag with no variations has no variant.
      variant: flag.variant ?? CONTROL,
      inExperiment: segments.some((segment) => segment.name === this.segmentName),
    };
  }

  /** Stops the SDK's background refresh of the environment document. */
  async close(): Promise<void> {
    await this.client.close();
  }
}
