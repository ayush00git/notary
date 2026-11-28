// Shared contracts. Every check, data source and report in Notary is written
// against these types, so the pieces can be built and tested independently.
//
// Source files run directly on Node (type stripping), so: no enums, no
// parameter properties, and relative imports must end in ".ts".

/** A variant's key. The flag's own value is always the reserved key "control". */
export type VariantKey = string;
export const CONTROL: VariantKey = 'control';

export type Aggregation = 'occurrence' | 'count' | 'sum' | 'mean';
export type MetricDirection = 'up' | 'down' | 'informational';
export type ExpectedDirection = 'increase' | 'decrease' | 'not_increase' | 'not_decrease';
export type ExperimentStatus = 'created' | 'running' | 'paused' | 'completed';

export interface MetricInfo {
  /** Id of the experiment-to-metric link. */
  experimentMetricId: number;
  /** Id of the metric itself; this is the id Flagsmith's results are keyed by. */
  metricId: number;
  name: string;
  /** Event name the metric aggregates. Case-sensitive. */
  event: string;
  aggregation: Aggregation;
  direction: MetricDirection;
  expectedDirection: ExpectedDirection;
  /** Flagsmith flips chance-to-win for these (direction === 'down'). */
  lowerIsBetter: boolean;
  /** expectedDirection is not_increase or not_decrease. */
  isGuardrail: boolean;
}

export interface ExperimentInfo {
  id: number;
  name: string;
  hypothesis: string;
  status: ExperimentStatus;
  environmentKey: string;
  featureId: number;
  featureName: string;
  startedAt: Date | null;
  endedAt: Date | null;
  /** Share of identities that enter the experiment, 0..100. */
  rolloutPercentage: number;
  /**
   * Configured split inside the rollout as shares that sum to 1, control
   * included. Example: { control: 0.5, buy_now: 0.5 }.
   */
  split: Record<VariantKey, number>;
  /** Variant key -> multivariate option id. Control has no option id. */
  optionIds: Record<VariantKey, number>;
  metrics: MetricInfo[];
}

/**
 * Per-arm running totals, exactly as Flagsmith stores them. For an occurrence
 * metric each identity contributes 0 or 1, so `sum` is the conversion count.
 */
export interface ArmStats {
  n: number;
  sum: number;
  sumSquares: number;
}

/** A treatment compared with control. Lift is relative: 0.12 means +12%. */
export interface Inference {
  lift: number;
  ciLow: number;
  ciHigh: number;
  /** 0..1. Already flipped for lower-is-better metrics, as Flagsmith reports it. */
  chanceToWin: number;
}

export interface MetricResult {
  metricId: number;
  arms: Record<VariantKey, ArmStats>;
  /** Keyed by treatment variant. Null when Flagsmith withholds inference. */
  inference: Record<VariantKey, Inference | null>;
}

/** What Flagsmith itself reports for an experiment. */
export interface ReportedResults {
  /**
   * When Flagsmith computed these results. While an experiment runs, this is
   * also the end of the window they cover, so pass it as the window end when
   * rebuilding results from raw events.
   */
  asOf: Date | null;
  isFinal: boolean;
  /** Null in the standard flow on current Flagsmith; see Flagsmith/flagsmith#9128. */
  srmPValue: number | null;
  metrics: MetricResult[];
}

/** One stored `$flag_exposure` event: what the app SAID the identity saw. */
export interface ExposureEvent {
  identifier: string;
  /** The reported variant key. Null if the app sent none. */
  variant: VariantKey | null;
  timestamp: Date;
  traits: Record<string, unknown> | null;
}

/** One stored conversion event. */
export interface ConversionEvent {
  identifier: string;
  event: string;
  /** Numeric value sent with the event, for sum and mean metrics. */
  value: number | null;
  timestamp: Date;
}

export interface TimeWindow {
  from?: Date;
  to?: Date;
}

/** Reads raw experiment events. Implemented over Flagsmith's Postgres. */
export interface EventStore {
  exposures(query: { environmentKey: string; featureName: string } & TimeWindow): Promise<ExposureEvent[]>;
  conversions(query: { environmentKey: string; events: string[] } & TimeWindow): Promise<ConversionEvent[]>;
}

/** What Flagsmith's own bucketing says an identity should get. */
export interface Assignment {
  variant: VariantKey;
  /** False when the identity falls outside the experiment's rollout or audience. */
  inExperiment: boolean;
}

/** Recomputes assignments with Flagsmith's evaluation engine, outside the app. */
export interface VariantResolver {
  resolve(identifier: string, traits?: Record<string, unknown> | null): Promise<Assignment>;
}

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skipped';

/** The uniform output of every check. The report and the verdict are built from these. */
export interface CheckResult {
  /** Stable machine id, e.g. "assignment", "srm", "multiplicity". */
  id: string;
  /** Short human title. */
  title: string;
  status: CheckStatus;
  /** One or two plain sentences a developer can act on. */
  summary: string;
  /** The numbers behind the summary. Must be JSON-serialisable. */
  evidence: Record<string, unknown>;
  /**
   * Set when a failure concerns particular variants only, such as a breached
   * guardrail. Those variants are ruled out; the others are judged as usual.
   */
  affects?: VariantKey[];
}
