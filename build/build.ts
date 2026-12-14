#!/usr/bin/env node
/// <reference types="node" />

import https from 'node:https';
import type {
  DownloadResponse,
  DownloadResult,
  SearchResponse,
  SearchResult,
} from './api.ts';

type TCSamples = [number, number][];

type TCMotor = SearchResult & {
  samples?: TCSamples;
};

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
  const { results: allMotors } = await fetchJson<SearchResponse>(
    `${BASE}/search.json?maxResults=${MAX_RESULTS}`
  );

  // Normalize motor data
  const motors = allMotors.reduce(
    (map, motor) => map.set(motor.motorId, { ...motor }),
    new Map<string, TCMotor>()
  );

  // Fetch thrust samples
  const motorIds = allMotors.map(m => m.motorId);
  const { results: sampleResults } = await fetchJson<DownloadResponse>(
    `${BASE}/download.json`,
    {
      method: 'POST',
      body: JSON.stringify({
        motorIds,
        data: 'samples',
      }),
    }
  );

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
