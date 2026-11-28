import type { GtfsItinerarySearchInput } from './gtfsTimetable';
import type {
  GtfsWorkerMetroSources,
  GtfsWorkerProvider,
  GtfsWorkerSearchResult,
} from './gtfsSearchWorkerClient';

const LONG_DISTANCE_FALLBACK_HORIZON_SECONDS = 36 * 60 * 60;
const LONG_DISTANCE_FALLBACK_MIN_METERS = 300_000;

type GtfsSearch = (
  input: GtfsItinerarySearchInput,
  providers: GtfsWorkerProvider[],
  metro?: GtfsWorkerMetroSources,
) => Promise<GtfsWorkerSearchResult>;

interface ProviderCoverage {
  id: string;
  last_report?: { bbox?: readonly [number, number, number, number] } | null;
}

export async function searchGtfsWithNationalFallback(input: {
  input: GtfsItinerarySearchInput;
  providers: GtfsWorkerProvider[];
  providerCoverage: readonly ProviderCoverage[];
  routeDistanceMeters: number;
  metro?: GtfsWorkerMetroSources;
  search: GtfsSearch;
  onFallbackError?: (error: unknown) => void;
}): Promise<GtfsWorkerSearchResult> {
  const primary = await input.search(input.input, input.providers, input.metro);
  const primaryItineraryCount = primary.searches.reduce((total, entry) => total + entry.itineraries.length, 0);
  if (primaryItineraryCount > 0 || input.routeDistanceMeters < LONG_DISTANCE_FALLBACK_MIN_METERS) return primary;

  const coverageById = new Map(input.providerCoverage.map((provider) => [provider.id, provider]));
  const nationalProviders = input.providers.filter((provider) => {
    const box = coverageById.get(provider.id)?.last_report?.bbox;
    return Boolean(box && (box[2] - box[0] > 3 || box[3] - box[1] > 3));
  });
  if (nationalProviders.length === 0) return primary;

  const fallbackInput: GtfsItinerarySearchInput = {
    ...input.input,
    latestDeparture: new Date(input.input.earliestDeparture.getTime() + LONG_DISTANCE_FALLBACK_HORIZON_SECONDS * 1000),
    maximumJourneySeconds: LONG_DISTANCE_FALLBACK_HORIZON_SECONDS,
    maximumWaitSeconds: LONG_DISTANCE_FALLBACK_HORIZON_SECONDS,
  };
  try {
    const fallback = await input.search(fallbackInput, nationalProviders, input.metro);
    if (!fallback.searches.some((entry) => entry.itineraries.length > 0)) return primary;
    return {
      descriptors: fallback.descriptors,
      errors: [...primary.errors, ...fallback.errors],
      searches: fallback.searches,
    };
  } catch (error) {
    // A failed optional retry must not turn a valid empty primary result into a provider outage.
    input.onFallbackError?.(error);
    return primary;
  }
}
