/**
 * Heal and recording metrics (ADR-0040): read back through an in-memory reader. Their attributes
 * are outcomes, tiers and timing only, never an id.
 */
import { expect } from 'chai';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type DataPoint,
  type Histogram,
} from '@opentelemetry/sdk-metrics';
import {
  METRIC,
  recordHealAttempt,
  recordRecordingPart,
  resetInstrumentsForTest,
} from '../../src/telemetry/tracing';

describe('heal and recording metrics', () => {
  let exporter: InMemoryMetricExporter;
  let reader: PeriodicExportingMetricReader;
  let provider: MeterProvider;

  beforeEach(() => {
    exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
    provider = new MeterProvider({ readers: [reader] });
    // The global provider is set once per process: clear whatever is there first.
    metrics.disable();
    metrics.setGlobalMeterProvider(provider);
    resetInstrumentsForTest();
  });

  afterEach(async () => {
    await provider.shutdown();
    metrics.disable();
    resetInstrumentsForTest();
  });

  /** Every point of one metric, by its attributes. */
  async function points(name: string): Promise<DataPoint<any>[]> {
    await reader.forceFlush();
    const found = exporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((s) => s.metrics)
      .filter((m) => m.descriptor.name === name);
    return found.length ? found[found.length - 1].dataPoints : [];
  }

  it('counts the heals a tier ran by outcome (healed, none, error) and tier, and times them', async () => {
    recordHealAttempt('healed', 'Fuzzy XML', 120);
    recordHealAttempt('healed', 'OCR', 900);
    recordHealAttempt('none', 'none', 400);
    recordHealAttempt('none', 'none', 600);
    recordHealAttempt('error', 'none', 40_000);

    const attempts = await points(METRIC.HEAL_ATTEMPTS);
    const count = (outcome: string, tier: string) =>
      attempts.find((p) => p.attributes.outcome === outcome && p.attributes.tier === tier)?.value;
    expect(count('healed', 'Fuzzy XML')).to.equal(1);
    expect(count('healed', 'OCR')).to.equal(1);
    expect(count('none', 'none')).to.equal(2);
    expect(count('error', 'none')).to.equal(1);

    const durations = await points(METRIC.HEAL_MS);
    const none = durations.find((p) => p.attributes.outcome === 'none')!.value as Histogram;
    expect(none.count).to.equal(2);
    expect(none.sum).to.equal(1000);
    for (const p of [...attempts, ...durations]) {
      expect(Object.keys(p.attributes).sort()).to.deep.equal(['outcome', 'tier']);
    }
  });

  it('counts recording parts by outcome and timing, and the bytes of stored ones', async () => {
    recordRecordingPart('stored', 'exact', 1_000);
    recordRecordingPart('stored', 'approximate', 500);
    recordRecordingPart('stored', 'exact', 2_000);
    recordRecordingPart('rejected', 'exact', 9_999);

    const parts = await points(METRIC.RECORDING_PARTS);
    const count = (outcome: string, timing: string) =>
      parts.find((p) => p.attributes.outcome === outcome && p.attributes.timing === timing)?.value;
    expect(count('stored', 'exact')).to.equal(2);
    expect(count('stored', 'approximate')).to.equal(1);
    expect(count('rejected', 'exact')).to.equal(1);

    const bytes = await points(METRIC.RECORDING_BYTES);
    const of = (timing: string) => bytes.find((p) => p.attributes.timing === timing)?.value;
    // A rejected part's bytes were never kept.
    expect(of('exact')).to.equal(3_000);
    expect(of('approximate')).to.equal(500);
  });

  it('names its metrics in METRIC only', () => {
    expect(METRIC).to.include({
      HEAL_ATTEMPTS: 'xenon.healing.attempts',
      HEAL_MS: 'xenon.healing.duration_ms',
      RECORDING_PARTS: 'xenon.recordings.parts',
      RECORDING_BYTES: 'xenon.recordings.bytes',
    });
  });
});
