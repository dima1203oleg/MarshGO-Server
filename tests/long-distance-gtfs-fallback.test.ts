import test from 'node:test';
import assert from 'node:assert/strict';
import { searchGtfsWithNationalFallback } from '../server/journey/longDistanceGtfsFallback';
import type { GtfsWorkerProvider, GtfsWorkerSearchResult } from '../server/journey/gtfsSearchWorkerClient';
import type { GtfsItinerary, GtfsItinerarySearchInput } from '../server/journey/gtfsTimetable';

const cityProvider: GtfsWorkerProvider = { id: 'city', name: 'City', city: 'Львів', feedUrl: 'https://example.invalid/city.zip' };
const nationalProvider: GtfsWorkerProvider = { id: 'national', name: 'National', city: 'Україна', feedUrl: 'https://example.invalid/national.zip' };
const providerCoverage = [
  { id: cityProvider.id, last_report: { bbox: [23.5, 49.5, 24.5, 50.0] as [number, number, number, number] } },
  { id: nationalProvider.id, last_report: { bbox: [22.0, 44.0, 41.0, 53.0] as [number, number, number, number] } },
];
const searchInput: GtfsItinerarySearchInput = {
  providerId: 'worker', providerName: 'worker', origin: [24.03, 49.84], destination: [30.52, 50.45],
  earliestDeparture: new Date('2026-10-12T04:00:00Z'), latestDeparture: new Date('2026-10-13T04:00:00Z'),
  maximumJourneySeconds: 24 * 60 * 60, maximumWaitSeconds: 24 * 60 * 60, limit: 100,
};

function searchResult(itineraryCount: number, groupId: string, errors: GtfsWorkerSearchResult['errors'] = []): GtfsWorkerSearchResult {
  return {
    descriptors: [{ id: groupId, timezone: 'Europe/Kyiv', sources: [], routeTypes: [], hasMetro: false, transferStops: [] }],
    errors,
    searches: [{
      groupId,
      itineraries: Array.from({ length: itineraryCount }, (_, index) => ({ id: `${groupId}-${index}` }) as GtfsItinerary),
      searchTruncated: false,
      resultLimitReached: false,
      candidateGraphTruncated: false,
      truncation: {
        stopSelection: false, candidateGraph: false, searchBudget: false,
        searchStepLimit: false, candidatePoolLimit: false, candidateSampling: false, responsePage: false,
      },
    }],
  };
}

function request(search: (input: GtfsItinerarySearchInput, providers: GtfsWorkerProvider[]) => Promise<GtfsWorkerSearchResult>, overrides: {
  routeDistanceMeters?: number;
  providerCoverage?: typeof providerCoverage;
  onFallbackError?: (error: unknown) => void;
} = {}) {
  return searchGtfsWithNationalFallback({
    input: searchInput,
    providers: [cityProvider, nationalProvider],
    providerCoverage: overrides.providerCoverage ?? providerCoverage,
    routeDistanceMeters: overrides.routeDistanceMeters ?? 500_000,
    search,
    onFallbackError: overrides.onFallbackError,
  });
}

test('a failed national fallback preserves the empty primary result instead of raising a provider outage', async () => {
  const primary = searchResult(0, 'primary', [{ providerId: 'national', name: 'National', kind: 'schedule' }]);
  const fallbackError = new Error('worker capacity exhausted');
  const observedErrors: unknown[] = [];
  let calls = 0;
  const result = await request(async (input, providers) => {
    calls += 1;
    if (calls === 1) return primary;
    assert.deepEqual(providers, [nationalProvider]);
    assert.equal(input.maximumJourneySeconds, 36 * 60 * 60);
    assert.equal(input.maximumWaitSeconds, 36 * 60 * 60);
    assert.equal(input.latestDeparture.getTime() - searchInput.earliestDeparture.getTime(), 36 * 60 * 60 * 1000);
    throw fallbackError;
  }, { onFallbackError: (error) => observedErrors.push(error) });

  assert.equal(result, primary);
  assert.equal(calls, 2);
  assert.deepEqual(observedErrors, [fallbackError]);
});

test('a primary search rejection still propagates to the caller', async () => {
  const primaryError = new Error('primary worker unavailable');
  let fallbackErrors = 0;
  await assert.rejects(request(async () => { throw primaryError; }, {
    onFallbackError: () => { fallbackErrors += 1; },
  }), (error) => error === primaryError);
  assert.equal(fallbackErrors, 0);
});

test('an answered corridor never pays for the national fallback', async () => {
  const primary = searchResult(1, 'primary');
  let calls = 0;
  const result = await request(async () => {
    calls += 1;
    return primary;
  });
  assert.equal(result, primary);
  assert.equal(calls, 1);
});

test('a successful national fallback replaces searches and retains both error lists', async () => {
  const primary = searchResult(0, 'primary', [{ providerId: 'city', name: 'City', kind: 'schedule' }]);
  const fallback = searchResult(1, 'fallback', [{ providerId: 'national', name: 'National', kind: 'realtime' }]);
  let calls = 0;
  const result = await request(async (_input, providers) => {
    calls += 1;
    if (calls === 1) return primary;
    assert.deepEqual(providers, [nationalProvider]);
    return fallback;
  });
  assert.equal(result.searches, fallback.searches);
  assert.equal(result.descriptors, fallback.descriptors);
  assert.deepEqual(result.errors, [...primary.errors, ...fallback.errors]);
  assert.equal(calls, 2);
});

test('an empty national fallback keeps the primary result', async () => {
  const primary = searchResult(0, 'primary');
  let calls = 0;
  const result = await request(async () => {
    calls += 1;
    return calls === 1 ? primary : searchResult(0, 'fallback');
  });
  assert.equal(result, primary);
  assert.equal(calls, 2);
});

test('fallback requires both a long corridor and a national provider', async () => {
  const primary = searchResult(0, 'primary');
  let calls = 0;
  const search = async () => {
    calls += 1;
    return primary;
  };
  assert.equal(await request(search, { routeDistanceMeters: 299_999 }), primary);
  assert.equal(await request(search, { providerCoverage: [providerCoverage[0]!] }), primary);
  assert.equal(calls, 2);
});
