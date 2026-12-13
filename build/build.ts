#!/usr/bin/env node
/// <reference types="node" />

import https from 'node:https';

type TCSample = [number, number];

type TCSampleSource = 'mfr' | 'user' | 'cert';

type DownloadSampleResult = {
  motorId: string;
  infoUrl: string;
  source: TCSampleSource;
  samples: Array<{
    time: number;
    thrust: number;
  }>;
};

type TCSamples = TCSample[] & {
  source?: TCSampleSource;
};

type TCMotor = {
  motorId: string;
  avgThrustN: number;
  manufacturerAbbrev: string;
  designation: string;
  commonName: string;
  samples?: TCSamples;
} & Record<string, unknown>;

const BASE = 'https://www.thrustcurve.org/api/v1';
const MAX_RESULTS = 9999;
const USER_AGENT =
  'thrustcurve-db-build (+https://github.com/broofa/thrustcurve-db)';

// Identify ourselves honestly so the site owner can allowlist (or contact) us
// rather than treating this as an anonymous bot behind Cloudflare.
class HttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Request failed with status code ${status}`);
    this.status = status;
  }
}

// Uses node:https (not fetch) because fetch adds browser-style headers such as
// `sec-fetch-mode` that Cloudflare's bot protection flags. Only the headers
// below are sent.
function fetchJson<T>(
  url: string,
  init?: { method?: string; body?: string }
): Promise<T> {
  const body = init?.body;
  const headers: Record<string, string | number> = {
    'User-Agent': USER_AGENT,
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }

  return new Promise<T>((resolve, reject) => {
    const req = https.request(
      url,
      { method: init?.method ?? 'GET', headers },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new HttpError(status));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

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

// Compare source types.  'cert' is most reliable, followed by 'mfr', then 'user'
function compareSampleSources(a?: TCSamples, b?: TCSamples): number {
  const order = { cert: 0, mfr: 1, user: 2 };
  const aSource = a?.source;
  const bSource = b?.source;
  return (
    (aSource ? (order[aSource] ?? 3) : 3) -
    (bSource ? (order[bSource] ?? 3) : 3)
  );
}

/**
 * log to stderr (so stdout can redirect to file)
 */
function log(...args: unknown[]): void {
  process.stderr.write(args.join(' '));
  process.stderr.write('\n');
}

(async function main(_lite = false) {
  const { results: allMotors } = await fetchJson<{ results: TCMotor[] }>(
    `${BASE}/search.json?maxResults=${MAX_RESULTS}`
  );

  // Normalize motor data
  const motors = allMotors.reduce(
    (map, motor) => map.set(motor.motorId, { ...motor }),
    new Map<string, TCMotor>()
  );

  // Fetch thrust samples
  const motorIds = allMotors.map(m => m.motorId);
  const { results: sampleResults } = await fetchJson<{
    results: DownloadSampleResult[];
  }>(`${BASE}/download.json`, {
    method: 'POST',
    body: JSON.stringify({
      motorIds,
      data: 'samples',
    }),
  });

  log(`Received ${sampleResults.length} thrust sample sets`);

  // Normalize thrust data
  for (const sampleResult of sampleResults) {
    const motor = motors.get(sampleResult.motorId);
    if (!motor) {
      // We don't expect to get ere
      log(`Sample for unknown motor: ${sampleResult.motorId}`);
      continue;
    }

    const samples = sampleResult.samples.map(({ time, thrust }) => [
      time,
      thrust,
    ]) as TCSamples;

    let ignitionTime = 0;

    // Clean up pre-ignition sample data
    const MIN_THRUST = motor.avgThrustN * 0.001;
    while (samples[0] !== undefined) {
      // Zero out insignificant thrust samples at start (thrust < 0.1% average thrust)
      if (samples[0][1] < MIN_THRUST) {
        samples[0][1] = 0;
      }

      // Stop at first significant sample;
      if (samples[0][1] > 0) break;

      // Ignition starts at the last non-significant sample
      ignitionTime = samples[0][0];

      // Drop sample
      samples.shift();
    }

    const sampleUrl = `https://thrustcurve.org${sampleResult.infoUrl} (${sampleResult.source})`;

    // 'Need at least two samples for a meaningful curve... right???
    const firstSample = samples[0];
    if (samples.length < 2 || !firstSample) {
      log(sampleUrl, ': Not enough valid samples(?)');
      continue;
    }

    if (firstSample[0] === 0 && firstSample[1] !== 0) {
      // Non-zero thrust at T=0, so we need to shift the samples to start at T=0
      ignitionTime = -0.001; // shift samples ever-so-slightly to the right

      // ... But we don't complain unless the thrust is significant
      if (firstSample[1] > 4 * MIN_THRUST) {
        log(sampleUrl, ': Non-zero thrust at T = 0');
      }
    } else if (ignitionTime !== 0) {
      log(
        sampleUrl,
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

    // Remember source, as it's useful in selecting which samples to retain
    samples.source = sampleResult.source;

    // Use best sample
    if (compareSampleSources(samples, motor.samples) <= 0) {
      motor.samples = samples;
    }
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
  if (err instanceof HttpError && err.status === 403) {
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
