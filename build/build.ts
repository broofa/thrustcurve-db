#!/usr/bin/env node
import type {
  DownloadResult,
  SearchResult,
} from '@thrustcurve/api1';
import { ThrustCurveAPI } from '@thrustcurve/api1';

type TCSamples = [number, number][];

type TCMotor = SearchResult & {
  samples?: TCSamples;
};

const MAX_RESULTS = 9999;
const USER_AGENT =
  'thrustcurve-db-build (+https://github.com/broofa/thrustcurve-db)';
const api = new ThrustCurveAPI({ userAgent: USER_AGENT });

/**
 * Replacer for sorting keys alphabetically
 */
function motorReducer(_k: string, v: unknown): unknown {
  if (v === false) {
    // Remove `false` values
    return undefined;
  } else if (_k === 'samples' && Array.isArray(v)) {
    return JSON.stringify(v, motorReducer);
  } else if (v && typeof v === 'object' && v.constructor === Object) {
    // Object keys get sorted alphabetically
    return Object.fromEntries(
      Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    );
  } else if (typeof v === 'number') {
    // Numbers get rounded to 4 significant digits
    return parseFloat(v.toPrecision(4));
  }

  return v;
}
/**
 * Easy-to-read name for a motor
 */
function motorName(motor: TCMotor): string {
  return `${motor.manufacturerAbbrev} ${motor.designation}`;
}

// Compare download results to pick the "best" one.  Look at `source` first
// (prefer 'cert' over 'mfr' over 'user').  Then look at uploadDate, preferring
// most recent
function compareDownloadResults(a: DownloadResult, b: DownloadResult): number {
  const order = { cert: 0, mfr: 1, user: 2 };
  const aOrder = a.source ? order[a.source] : 3;
  const bOrder = b.source ? order[b.source] : 3;
  if (aOrder !== bOrder) {
    return aOrder - bOrder;
  }

  return Date.parse(b.uploadDate) - Date.parse(a.uploadDate);
}

/**
 * log to stderr (so stdout can redirect to file)
 */
function log(...args: unknown[]): void {
  process.stderr.write(args.join(' '));
  process.stderr.write('\n');
}

(async function main(_lite = false) {
  const { results: allMotors } = await api.searchMotors({
    maxResults: MAX_RESULTS,
  });

  // Normalize motor data
  const motors = allMotors.reduce(
    (map, motor) => map.set(motor.motorId, { ...motor }),
    new Map<string, TCMotor>()
  );

  // Fetch thrust samples
  const motorIds = allMotors.map(m => m.motorId);
  const { results: sampleResults } = await api.downloadMotorData({
    motorIds,
    data: 'samples',
  });

  log(`Received ${sampleResults.length} thrust sample sets`);

  // Process thrust data files
  type PreferredInfo = {
    result: DownloadResult;
    samples: TCSamples;
  };
  const preferredSamplesByMotorId = new Map<string, DownloadResult>();
  for (const sampleResult of sampleResults) {
    // Skip if we already have a preferred sample for this motor
    const existing = preferredSamplesByMotorId.get(sampleResult.motorId);
    if (existing && compareDownloadResults(sampleResult, existing) >= 0) {
      continue;
    }

    preferredSamplesByMotorId.set(sampleResult.motorId, sampleResult);

    const { samples: origSamples } = sampleResult;
    if (!origSamples || origSamples.length === 0) {
      log(`Sample for motor ${sampleResult.motorId} has no samples`);
      continue;
    }

    const motor = motors.get(sampleResult.motorId);
    if (!motor) {
      // We don't expect to get ere
      log(`Sample for unknown motor: ${sampleResult.motorId}`);
      continue;
    }

    const samples = origSamples.map(({ time, thrust }) => [
      time,
      thrust,
    ]) as TCSamples;

    let ignitionTime = 0;

    // Clean up pre-ignition sample data
    const minThrust = (motor.avgThrustN ?? 0) * 0.001;
    while (samples[0] !== undefined) {
      // Zero out insignificant thrust samples at start (thrust < 0.1% average thrust)
      if (samples[0][1] < minThrust) {
        samples[0][1] = 0;
      }

      // Stop at first significant sample;
      if (samples[0][1] > 0) break;

      // Ignition starts at the last non-significant sample
      ignitionTime = samples[0][0];

      // Drop sample
      samples.shift();
    }

    // 'Need at least two samples for a meaningful curve... right???
    const firstSample = samples[0];
    if (samples.length < 2 || !firstSample) {
      log(sampleResult.infoUrl, ': Not enough valid samples(?)');
      continue;
    }

    if (firstSample[0] === 0 && firstSample[1] !== 0) {
      // Non-zero thrust at T=0, so we need to shift the samples to start at T=0
      ignitionTime = -0.001; // shift samples ever-so-slightly to the right

      // ... But we don't complain unless the thrust is significant
      if (firstSample[1] > 4 * minThrust) {
        log(sampleResult.infoUrl, ': Non-zero thrust at T = 0');
      }
    } else if (ignitionTime !== 0) {
      log(
        sampleResult.source,
        `: Ignition at T=${parseFloat(ignitionTime.toPrecision(4))}`
      );
    }

    // Adjust time of first sample to match ignition
    if (ignitionTime !== 0) {
      for (const sample of samples) {
        sample[0] -= ignitionTime;
      }
    }

    // Put [0, 0] point back
    samples.unshift([0, 0]);

    // Use best sample
    motor.samples = samples;
  }

  // Check for motors with names & designations that don't match
  const mismatchedNames = [...motors.values()].filter((m: TCMotor) => {
    return !m.designation
      ?.toLowerCase()
      .replace(/\W/g, '')
      .includes(m.commonName.replace(/\W/g, '').toLowerCase());
  });
  if (mismatchedNames.length) {
    log(`Mismatched commonName <-> designation:`);
    mismatchedNames.forEach(motor =>
      log(
        `${motor.manufacturerAbbrev} "${motor.commonName}".vs. "${motor.designation}"`
      )
    );
  }

  const thrustless = [...motors.values()].filter((m: TCMotor) => !m.samples);
  if (thrustless.length) {
    const names = thrustless.map(motorName).sort();
    log(`Motors missing thrust data:`);
    names.forEach(name => log('  - ', name));
  }

  const sortedMotors = [...motors.values()].sort((a, b) =>
    a.motorId < b.motorId ? -1 : a.motorId > b.motorId ? 1 : 0
  );

  process.stdout.write(JSON.stringify(sortedMotors, motorReducer, 2));
  process.stdout.write('\n');
})().catch((err: unknown) => {
  if (err instanceof Error && err.message === 'HTTP error! status: 403') {
    log(
      'thrustcurve.org returned 403 (likely Cloudflare bot protection blocking this IP / user agent).'
    );
  }
  if (err instanceof Error) {
    log(err.message);
    log(err.stack);
  } else {
    log(String(err));
  }
  process.exit(1);
});
