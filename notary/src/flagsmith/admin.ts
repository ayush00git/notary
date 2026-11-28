// Client for the parts of Flagsmith's Management API that Notary uses, plus
// the mapping from Flagsmith's JSON to Notary's own types.

import { CONTROL } from '../types.ts';
import type {
  ExperimentInfo,
  Inference,
  MetricInfo,
  MetricResult,
  ReportedResults,
  VariantKey,
} from '../types.ts';

export class FlagsmithApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(method: string, path: string, status: number, body: unknown) {
    const detail = typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body);
    super(`${method} ${path} -> HTTP ${status}: ${detail}`);
    this.name = 'FlagsmithApiError';
    this.status = status;
    this.body = body;
  }
}

// --- Shapes of the Flagsmith responses we read (only the fields we use) ---

interface ApiOption {
  id: number;
  key: string | null;
}

interface ApiExperimentMetric {
  id: number;
  metric: number;
  metric_name: string;
  aggregation: MetricInfo['aggregation'];
  direction: MetricInfo['direction'];
  expected_direction: MetricInfo['expectedDirection'];
}

export interface ApiExperiment {
  id: number;
  name: string;
  hypothesis: string;
  status: ExperimentInfo['status'];
  feature: { id: number; name: string; multivariate_options: ApiOption[] };
  metrics: ApiExperimentMetric[];
  experiment_rollout: {
    rollout_percentage: number;
    multivariate_feature_state_values: { multivariate_feature_option: number; percentage_allocation: number }[];
  } | null;
  started_at: string | null;
  ended_at: string | null;
}

interface ApiInference {
  lift: number;
  ci_low: number;
  ci_high: number;
  chance_to_win: number;
}

export interface ApiResults {
  results: {
    as_of: string | null;
    is_final: boolean;
    payload: {
      srm_p_value: number | null;
      metrics: {
        metric_id: number;
        variants: Record<string, { n: number; sum: number; sum_squares: number }>;
        inference: Record<string, ApiInference | null>;
      }[];
    } | null;
  } | null;
}

// --- Mapping ---

const toDate = (value: string | null): Date | null => (value ? new Date(value) : null);

/**
 * Converts Flagsmith's experiment JSON. `metricEvents` maps a metric id to the
 * event name it aggregates, which lives on the metric, not on the experiment.
 */
export function toExperimentInfo(
  api: ApiExperiment,
  environmentKey: string,
  metricEvents: Map<number, string>,
): ExperimentInfo {
  const keyByOptionId = new Map<number, VariantKey>();
  const optionIds: Record<VariantKey, number> = {};
  for (const option of api.feature.multivariate_options) {
    // Flagsmith records no exposures for a variation without a key, so an
    // unkeyed one cannot take part in an experiment's results.
    if (option.key === null) {
      throw new Error(`Variation ${option.id} of flag "${api.feature.name}" has no key.`);
    }
    keyByOptionId.set(option.id, option.key);
    optionIds[option.key] = option.id;
  }

  const split: Record<VariantKey, number> = {};
  let allocated = 0;
  for (const value of api.experiment_rollout?.multivariate_feature_state_values ?? []) {
    const key = keyByOptionId.get(value.multivariate_feature_option);
    if (key === undefined) continue;
    split[key] = value.percentage_allocation / 100;
    allocated += value.percentage_allocation;
  }
  // Control takes whatever the variations do not.
  split[CONTROL] = (100 - allocated) / 100;

  const metrics: MetricInfo[] = api.metrics.map((m) => {
    const event = metricEvents.get(m.metric);
    if (event === undefined) throw new Error(`No event name known for metric ${m.metric}.`);
    return {
      experimentMetricId: m.id,
      metricId: m.metric,
      name: m.metric_name,
      event,
      aggregation: m.aggregation,
      direction: m.direction,
      expectedDirection: m.expected_direction,
      lowerIsBetter: m.direction === 'down',
      isGuardrail: m.expected_direction === 'not_increase' || m.expected_direction === 'not_decrease',
    };
  });

  return {
    id: api.id,
    name: api.name,
    hypothesis: api.hypothesis,
    status: api.status,
    environmentKey,
    featureId: api.feature.id,
    featureName: api.feature.name,
    startedAt: toDate(api.started_at),
    endedAt: toDate(api.ended_at),
    rolloutPercentage: api.experiment_rollout?.rollout_percentage ?? 0,
    split,
    optionIds,
    metrics,
  };
}

const toInference = (api: ApiInference | null): Inference | null =>
  api ? { lift: api.lift, ciLow: api.ci_low, ciHigh: api.ci_high, chanceToWin: api.chance_to_win } : null;

/** Null when Flagsmith has not computed results for the experiment yet. */
export function toReportedResults(api: ApiResults): ReportedResults | null {
  const payload = api.results?.payload;
  if (!api.results || !payload) return null;

  const metrics: MetricResult[] = payload.metrics.map((m) => ({
    metricId: m.metric_id,
    arms: Object.fromEntries(
      Object.entries(m.variants).map(([key, v]) => [key, { n: v.n, sum: v.sum, sumSquares: v.sum_squares }]),
    ),
    inference: Object.fromEntries(Object.entries(m.inference).map(([key, v]) => [key, toInference(v)])),
  }));

  return {
    asOf: toDate(api.results.as_of),
    isFinal: api.results.is_final,
    srmPValue: payload.srm_p_value,
    metrics,
  };
}

// --- Client ---

export interface NewExperiment {
  featureId: number;
  name: string;
  hypothesis: string;
  metrics: { metricId: number; expectedDirection: MetricInfo['expectedDirection'] }[];
  rolloutPercentage: number;
  /** Percentage (0..100) per variation option id. Control gets the rest. */
  allocations: Record<number, number>;
}

/** One row of an environment's list of experiments. */
export interface ExperimentSummary {
  id: number;
  name: string;
  featureName: string;
  status: ExperimentInfo['status'];
  /** Share of identities that enter the experiment, 0..100. Null when the experiment has no rollout (it is completed). */
  rolloutPercentage: number | null;
}

export type RefreshOutcome = { accepted: true } | { accepted: false; retryAfterSeconds: number | null };

/** What the flag serves once an experiment is completed. */
export type RolloutDecision = { decision: 'control' } | { decision: 'disable' } | { decision: 'variant'; optionId: number };

export class FlagsmithAdmin {
  private readonly apiUrl: string;
  private readonly adminKey: string;

  constructor(options: { apiUrl: string; adminKey: string }) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, '');
    this.adminKey = options.adminKey;
  }

  private async send(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const response = await fetch(`${this.apiUrl}/api/v1${path}`, {
      method,
      headers: { Authorization: `Api-Key ${this.adminKey}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    return { status: response.status, json };
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { status, json } = await this.send(method, path, body);
    if (status >= 400) throw new FlagsmithApiError(method, path, status, json);
    return json as T;
  }

  async getExperiment(environmentKey: string, experimentId: number): Promise<ExperimentInfo> {
    const base = `/environments/${environmentKey}`;
    const api = await this.request<ApiExperiment>('GET', `${base}/experiments/${experimentId}/`);
    const metricEvents = new Map<number, string>();
    for (const m of api.metrics) {
      const metric = await this.request<{ definition: { event: string } }>(
        'GET',
        `${base}/experiment-metrics/${m.metric}/`,
      );
      metricEvents.set(m.metric, metric.definition.event);
    }
    return toExperimentInfo(api, environmentKey, metricEvents);
  }

  /**
   * Every experiment in the environment, in Flagsmith's order (newest first).
   * The list endpoint is paginated and leaves the rollout out, so each page is
   * followed and the rollout is read from the experiment itself.
   */
  async listExperiments(environmentKey: string): Promise<ExperimentSummary[]> {
    const base = `/environments/${environmentKey}/experiments/`;
    type Listed = { id: number; name: string; status: ExperimentInfo['status']; feature: { name: string } };
    const listed: Listed[] = [];
    for (let page = 1; ; page++) {
      const body = await this.request<{ next: string | null; results: Listed[] }>('GET', `${base}?page=${page}`);
      listed.push(...body.results);
      if (!body.next || body.results.length === 0) break;
    }

    const summaries: ExperimentSummary[] = [];
    // A few at a time, so a large environment does not open a request per experiment at once.
    for (let start = 0; start < listed.length; start += 8) {
      const batch = listed.slice(start, start + 8).map(async (experiment) => {
        // Completing an experiment removes its rollout, so there is nothing to read.
        const detail =
          experiment.status === 'completed'
            ? null
            : await this.request<Pick<ApiExperiment, 'experiment_rollout'>>('GET', `${base}${experiment.id}/`);
        return {
          id: experiment.id,
          name: experiment.name,
          featureName: experiment.feature.name,
          status: experiment.status,
          rolloutPercentage: detail?.experiment_rollout?.rollout_percentage ?? null,
        };
      });
      summaries.push(...(await Promise.all(batch)));
    }
    return summaries;
  }

  async getReportedResults(environmentKey: string, experimentId: number): Promise<ReportedResults | null> {
    const api = await this.request<ApiResults>(
      'GET',
      `/environments/${environmentKey}/experiments/${experimentId}/results/`,
    );
    return toReportedResults(api);
  }

  /** Flagsmith allows one refresh per experiment every 5 minutes and answers 429 otherwise. */
  async refreshResults(environmentKey: string, experimentId: number): Promise<RefreshOutcome> {
    const path = `/environments/${environmentKey}/experiments/${experimentId}/results/refresh/`;
    const { status, json } = await this.send('POST', path, {});
    if (status === 429) {
      const detail = typeof json === 'object' && json !== null ? String((json as { detail?: unknown }).detail ?? '') : '';
      const seconds = /(\d+)\s*seconds/.exec(detail);
      return { accepted: false, retryAfterSeconds: seconds ? Number(seconds[1]) : null };
    }
    if (status >= 400) throw new FlagsmithApiError('POST', path, status, json);
    return { accepted: true };
  }

  /**
   * Changes the share of identities that enter the experiment. Flagsmith's
   * rollout endpoint rejects a partial body, so the current rollout is read
   * and sent back whole with only the percentage changed.
   */
  async setRolloutPercentage(environmentKey: string, experimentId: number, percentage: number): Promise<void> {
    const base = `/environments/${environmentKey}/experiments/${experimentId}`;
    const api = await this.request<{ experiment_rollout: Record<string, unknown> | null }>('GET', `${base}/`);
    const rollout = api.experiment_rollout;
    if (!rollout) throw new Error(`Experiment ${experimentId} has no rollout to change.`);
    await this.request('PATCH', `${base}/rollout/`, {
      enabled: rollout.enabled,
      rollout_percentage: percentage,
      feature_state_value: rollout.feature_state_value,
      multivariate_feature_state_values: rollout.multivariate_feature_state_values,
    });
  }

  /**
   * Stops enrolment and exposure recording. It does NOT stop the variants
   * being served: identities already inside the rollout keep getting them.
   */
  async pauseExperiment(environmentKey: string, experimentId: number): Promise<void> {
    await this.request('POST', `/environments/${environmentKey}/experiments/${experimentId}/pause/`, {});
  }

  /** Ends the experiment and sets what the flag serves from now on. This cannot be undone. */
  async completeExperiment(environmentKey: string, experimentId: number, decision: RolloutDecision): Promise<void> {
    await this.request('POST', `/environments/${environmentKey}/experiments/${experimentId}/complete/`, {
      rollout_decision: decision.decision,
      ...(decision.decision === 'variant' ? { rollout_variant: decision.optionId } : {}),
    });
  }

  /** Status and, once completed, the decision that was applied. */
  async getExperimentState(
    environmentKey: string,
    experimentId: number,
  ): Promise<{ status: ExperimentInfo['status']; rolloutDecision: string | null; rolloutVariant: number | null }> {
    const api = await this.request<{ status: ExperimentInfo['status']; rollout_decision: string | null; rollout_variant: number | null }>(
      'GET',
      `/environments/${environmentKey}/experiments/${experimentId}/`,
    );
    return { status: api.status, rolloutDecision: api.rollout_decision, rolloutVariant: api.rollout_variant };
  }

  // The methods below create experiments. Notary's known-answer test uses them
  // to stand up a throwaway experiment whose true effect it controls.

  async createMultivariateFlag(projectId: number, name: string): Promise<{ id: number }> {
    return this.request('POST', `/projects/${projectId}/features/`, {
      name,
      type: 'MULTIVARIATE',
      initial_value: CONTROL,
      default_enabled: true,
    });
  }

  async addVariation(projectId: number, featureId: number, key: VariantKey): Promise<{ id: number }> {
    return this.request('POST', `/projects/${projectId}/features/${featureId}/mv-options/`, {
      feature: featureId,
      type: 'unicode',
      string_value: key,
      key,
      default_percentage_allocation: 0,
    });
  }

  async createMetric(
    environmentKey: string,
    metric: { name: string; event: string; aggregation: MetricInfo['aggregation']; direction: MetricInfo['direction'] },
  ): Promise<{ id: number }> {
    return this.request('POST', `/environments/${environmentKey}/experiment-metrics/`, {
      name: metric.name,
      aggregation: metric.aggregation,
      direction: metric.direction,
      definition: { version: 1, event: metric.event },
    });
  }

  async createExperiment(environmentKey: string, experiment: NewExperiment): Promise<{ id: number }> {
    return this.request('POST', `/environments/${environmentKey}/experiments/`, {
      feature: experiment.featureId,
      name: experiment.name,
      hypothesis: experiment.hypothesis,
      metrics: experiment.metrics.map((m) => ({ metric: m.metricId, expected_direction: m.expectedDirection })),
      experiment_rollout: {
        enabled: true,
        rollout_percentage: experiment.rolloutPercentage,
        feature_state_value: { type: 'string', value: CONTROL },
        multivariate_feature_state_values: Object.entries(experiment.allocations).map(([optionId, percentage]) => ({
          multivariate_feature_option: Number(optionId),
          percentage_allocation: percentage,
        })),
      },
    });
  }

  /** Starts a created experiment; also resumes a paused one. */
  async startExperiment(environmentKey: string, experimentId: number): Promise<{ status: string }> {
    return this.request('POST', `/environments/${environmentKey}/experiments/${experimentId}/start/`, {});
  }
}
