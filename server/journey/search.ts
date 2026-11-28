import { canonicalJourneyTransportType, JOURNEY_STRATEGIES, JOURNEY_TRANSPORT_TYPES, journeyTransportTypeSelected, type JourneyPreferences, type JourneyStrategy } from './types';
import type { TransitJourneyMode } from './gtfsTimetable';
import type { RouteEstimateOptions } from './micromobilityEstimates';

export interface JourneySearchRequest {
  origin: { name: string; coordinates: [number, number] };
  destination: { name: string; coordinates: [number, number] };
  departureAt: Date;
  passengers: number;
  strategy: JourneyStrategy;
  preferences: JourneyPreferences;
}

export interface JourneySearchTruncationState {
  resultsTruncated: boolean;
  candidateGenerationTruncated: boolean;
  resultSamplingTruncated: boolean;
}

// The GTFS worker bounds intercity routing itself; an API-level distance cutoff
// would hide spatially eligible, authorized national rail and bus candidates.
export function shouldSearchGtfsTimetables(input: {
  routeDistanceMeters: number;
  eligibleProviderCount: number;
  hasMetroSource: boolean;
}): boolean {
  return Number.isFinite(input.routeDistanceMeters) && input.routeDistanceMeters >= 0
    && (input.eligibleProviderCount > 0 || input.hasMetroSource);
}

export function getJourneySearchTruncationState(input: {
  candidateGenerationTruncated: boolean;
  resultSamplingTruncated: boolean;
  rankedAlternativesOmitted: boolean;
}): JourneySearchTruncationState {
  const resultSamplingTruncated = input.resultSamplingTruncated || input.rankedAlternativesOmitted;
  return {
    resultsTruncated: input.candidateGenerationTruncated || resultSamplingTruncated,
    candidateGenerationTruncated: input.candidateGenerationTruncated,
    resultSamplingTruncated,
  };
}

export type JourneySearchPartialReason =
  | 'candidate_generation_truncated'
  | 'provider_error'
  | 'unsupported_preference'
  | 'walking_routing_unavailable'
  /** Every queried GTFS feed missed the access or egress side at the effective walk radius. */
  | 'no_stop_within_walking_distance'
  /**
   * Routes exist, but only through a stop outside the walking radius: the search accepted a longer
   * walk than its own reach bound, so the journey is real while the walk to it is unusually long.
   * Distinct from a missed side — the passenger is looking at routes, not at an empty screen.
   */
  | 'walk_reach_extended';

/**
 * Report whether the search is incomplete because of a known limitation.
 * A scheduled-only or Community result is not partial by itself: freshness,
 * fare certainty, and provider coverage are represented by their own fields.
 * An empty result can also be complete when every requested source was checked.
 */
export function getJourneySearchPartialReasons(input: {
  candidateGenerationTruncated: boolean;
  providerErrorCount: number;
  unsupportedPreferenceCount: number;
  scheduledCandidatesNeedWalkingRouting: boolean;
  noStopWithinWalkingDistance?: boolean | undefined;
  walkReachExtended?: boolean | undefined;
}): JourneySearchPartialReason[] {
  return [
    ...(input.candidateGenerationTruncated ? ['candidate_generation_truncated' as const] : []),
    ...(input.providerErrorCount > 0 ? ['provider_error' as const] : []),
    ...(input.unsupportedPreferenceCount > 0 ? ['unsupported_preference' as const] : []),
    ...(input.scheduledCandidatesNeedWalkingRouting ? ['walking_routing_unavailable' as const] : []),
    ...(input.noStopWithinWalkingDistance ? ['no_stop_within_walking_distance' as const] : []),
    ...(input.walkReachExtended ? ['walk_reach_extended' as const] : []),
  ];
}

/**
 * GTFS modes that may participate in a MARSHGO Journey. This is deliberately
 * narrower than the feed parser's enum: feed ingestion may understand other
 * GTFS route types for diagnostics, but a feed cannot add a product category.
 */
export const JOURNEY_SEARCH_TRANSIT_MODES: readonly TransitJourneyMode[] = [
  'BUS', 'MINIBUS', 'RAIL', 'TRAM', 'TROLLEYBUS', 'METRO',
];

const gtfsRouteTypesByJourneyMode: Record<TransitJourneyMode, readonly string[]> = {
  BUS: ['bus', 'intercity_bus'],
  MINIBUS: ['marshrutka'],
  RAIL: ['train', 'suburban', 'city_train'],
  TRAM: ['tram'],
  TROLLEYBUS: ['trolleybus'],
  METRO: ['metro'],
  FERRY: ['ferry'],
  FUNICULAR: ['funicular'],
};

/** A feed URL/reachability probe is not proof that the feed contains a searchable route. */
export function hasGtfsRouteEvidence(
  mode: TransitJourneyMode,
  counts: Readonly<Record<string, number>> | null | undefined,
): boolean {
  if (!counts) return false;
  return gtfsRouteTypesByJourneyMode[mode].some((type) => Number(counts[`routes_${type}`] ?? 0) > 0);
}

/**
 * One bound for every place label a journey can carry — search, offers, demands
 * and navigation destinations all store the string the address picker returns,
 * so a limit that is narrower than another endpoint's rejects a trip the user
 * was just allowed to search for.
 */
export const MAX_PLACE_NAME_LENGTH = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePlace(value: unknown, name: string): JourneySearchRequest['origin'] {
  if (!isRecord(value) || typeof value.name !== 'string' || value.name.trim().length < 1 || value.name.trim().length > MAX_PLACE_NAME_LENGTH
    || !Array.isArray(value.coordinates) || value.coordinates.length !== 2) {
    throw new TypeError(`${name} must include a name and [longitude, latitude] coordinates`);
  }
  const [longitude, latitude] = value.coordinates;
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180
    || typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
    throw new TypeError(`${name} coordinates must be valid WGS84 longitude and latitude`);
  }
  return { name: value.name.trim(), coordinates: [longitude, latitude] };
}

const preferenceBounds: Record<string, [number, number]> = {
  maxPriceMinor: [0, 100_000_000],
  maxTotalDurationSeconds: [60, 7 * 24 * 60 * 60],
  maxTransfers: [0, 20],
  maxWalkingMeters: [0, 100_000],
  minimumTransferBufferSeconds: [0, 7200],
  maxCommunityDetourSeconds: [0, 7200],
  maxCommunityDetourMeters: [0, 100_000],
  maxWalkToRentalMeters: [0, 10_000],
  maxRentalDurationSeconds: [60, 24 * 60 * 60],
};

export function parseJourneySearchRequest(value: unknown, now = new Date()): JourneySearchRequest {
  if (!isRecord(value)) throw new TypeError('request must be an object');
  const origin = parsePlace(value.origin, 'origin');
  const destination = parsePlace(value.destination, 'destination');
  if (origin.coordinates[0] === destination.coordinates[0] && origin.coordinates[1] === destination.coordinates[1]) {
    throw new TypeError('origin and destination must differ');
  }
  if (typeof value.departureAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value.departureAt)) {
    throw new TypeError('departureAt must be an ISO date-time with an explicit timezone');
  }
  const departureAt = new Date(value.departureAt);
  if (!Number.isFinite(departureAt.getTime()) || departureAt <= now) throw new TypeError('departureAt must be in the future');
  if (!Number.isInteger(value.passengers) || (value.passengers as number) < 1 || (value.passengers as number) > 20) {
    throw new TypeError('passengers must be an integer from 1 to 20');
  }
  if (typeof value.strategy !== 'string' || !(JOURNEY_STRATEGIES as readonly string[]).includes(value.strategy)) {
    throw new TypeError('strategy is not supported');
  }
  const rawPreferences = value.preferences === undefined ? {} : value.preferences;
  if (!isRecord(rawPreferences)) throw new TypeError('preferences must be an object');
  const allowedPreferences = new Set([
    ...Object.keys(preferenceBounds), 'minDriverRating','preferredVehicleClass',
    'allowCommunity','allowTaxi','allowBus','allowMinibus','allowRail','allowPublicTransport','allowCarsharing','allowTransfer','allowBicycle','allowScooter','requireVerifiedReturn','allowStaticRentalDiscovery','allowedProviderIds','allowedProviderIdsByType','blockedProviderIds','allowedTransportTypes','allowedTransitProviders','allowedTransitProvidersByType',
  ]);
  const unknownPreference = Object.keys(rawPreferences).find((key) => !allowedPreferences.has(key));
  if (unknownPreference) throw new TypeError(`unsupported preference: ${unknownPreference}`);
  const preferences: JourneyPreferences = {};
  for (const [key, bounds] of Object.entries(preferenceBounds)) {
    const raw = rawPreferences[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < bounds[0] || raw > bounds[1]) {
      throw new TypeError(`${key} is outside the supported range`);
    }
    if (key === 'maxPriceMinor') preferences.maxPriceMinor = raw;
    else if (key === 'maxTotalDurationSeconds') preferences.maxTotalDurationSeconds = raw;
    else if (key === 'maxTransfers') preferences.maxTransfers = raw;
    else if (key === 'maxWalkingMeters') preferences.maxWalkingMeters = raw;
    else if (key === 'minimumTransferBufferSeconds') preferences.minimumTransferBufferSeconds = raw;
    else if (key === 'maxCommunityDetourSeconds') preferences.maxCommunityDetourSeconds = raw;
    else if (key === 'maxCommunityDetourMeters') preferences.maxCommunityDetourMeters = raw;
    else if (key === 'maxWalkToRentalMeters') preferences.maxWalkToRentalMeters = raw;
    else if (key === 'maxRentalDurationSeconds') preferences.maxRentalDurationSeconds = raw;
  }
  for (const key of ['allowCommunity','allowTaxi','allowBus','allowMinibus','allowRail','allowPublicTransport','allowCarsharing','allowTransfer','allowBicycle','allowScooter','requireVerifiedReturn','allowStaticRentalDiscovery'] as const) {
    const raw = rawPreferences[key];
    if (raw !== undefined && typeof raw !== 'boolean') throw new TypeError(`${key} must be a boolean`);
    if (typeof raw === 'boolean') preferences[key] = raw;
  }
  for (const key of ['allowedProviderIds','blockedProviderIds'] as const) {
    const raw = rawPreferences[key];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || raw.length > 100
      || raw.some((provider) => typeof provider !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,79}$/.test(provider))
      || new Set(raw).size !== raw.length) throw new TypeError(`${key} is invalid`);
    preferences[key] = raw as string[];
  }
  if (rawPreferences.allowedProviderIdsByType !== undefined) {
    const rawByType = rawPreferences.allowedProviderIdsByType;
    if (!isRecord(rawByType) || Object.keys(rawByType).some((type) => type !== 'bike' && type !== 'scooter')) {
      throw new TypeError('allowedProviderIdsByType is invalid');
    }
    const normalized: NonNullable<JourneyPreferences['allowedProviderIdsByType']> = {};
    for (const type of ['bike', 'scooter'] as const) {
      const providers = rawByType[type];
      if (providers === undefined) continue;
      if (!Array.isArray(providers) || providers.length > 100
        || providers.some((provider) => typeof provider !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,79}$/.test(provider))
        || new Set(providers).size !== providers.length) throw new TypeError('allowedProviderIdsByType is invalid');
      normalized[type] = providers as string[];
    }
    preferences.allowedProviderIdsByType = normalized;
  }
  if (rawPreferences.allowedTransportTypes !== undefined) {
    const types = rawPreferences.allowedTransportTypes;
    if (!Array.isArray(types) || types.length > JOURNEY_TRANSPORT_TYPES.length + 3
      || types.some((type) => typeof type !== 'string')) throw new TypeError('allowedTransportTypes is invalid');
    // An empty selection cannot match any leg; searching it only burns the timetable worker.
    if (types.length === 0) throw new TypeError('allowedTransportTypes must select at least one transport type');
    const normalized = (types as string[]).map(canonicalJourneyTransportType);
    if (normalized.some((type) => type === null) || new Set(normalized).size !== normalized.length) {
      throw new TypeError('allowedTransportTypes is invalid');
    }
    preferences.allowedTransportTypes = normalized as NonNullable<JourneyPreferences['allowedTransportTypes']>;
  }
  if (rawPreferences.allowedTransitProviders !== undefined) {
    const providers = rawPreferences.allowedTransitProviders;
    if (!Array.isArray(providers) || providers.length > 100
      || providers.some((provider) => typeof provider !== 'string' || provider.trim().length < 2 || provider.trim().length > 120)
      || new Set(providers).size !== providers.length) throw new TypeError('allowedTransitProviders is invalid');
    preferences.allowedTransitProviders = providers as string[];
  }
  if (rawPreferences.allowedTransitProvidersByType !== undefined) {
    const providersByType = rawPreferences.allowedTransitProvidersByType;
    if (!isRecord(providersByType) || Object.keys(providersByType).length > JOURNEY_TRANSPORT_TYPES.length + 3) {
      throw new TypeError('allowedTransitProvidersByType is invalid');
    }
    const normalized: NonNullable<JourneyPreferences['allowedTransitProvidersByType']> = {};
    for (const [type, providers] of Object.entries(providersByType)) {
      const category = canonicalJourneyTransportType(type);
      if (!category || !Array.isArray(providers) || providers.length > 100
        || providers.some((provider) => typeof provider !== 'string' || provider.trim().length < 2 || provider.trim().length > 120)
        || new Set(providers).size !== providers.length) throw new TypeError('allowedTransitProvidersByType is invalid');
      normalized[category] = [...new Set([...(normalized[category] ?? []), ...(providers as string[]).map((provider) => provider.trim())])];
    }
    preferences.allowedTransitProvidersByType = normalized;
  }
  if (rawPreferences.minDriverRating !== undefined) {
    const rating = rawPreferences.minDriverRating;
    if (typeof rating !== 'number' || !Number.isFinite(rating) || rating < 0 || rating > 5) throw new TypeError('minDriverRating must be from 0 to 5');
    preferences.minDriverRating = rating;
  }
  if (rawPreferences.preferredVehicleClass !== undefined) {
    const value = rawPreferences.preferredVehicleClass;
    if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 40) throw new TypeError('preferredVehicleClass is invalid');
    preferences.preferredVehicleClass = value.trim();
  }
  return { origin, destination, departureAt, passengers: value.passengers as number, strategy: value.strategy as JourneyStrategy, preferences };
}

/** Per-mode provider choices take precedence; the flat list remains for older clients. */
export function transitProviderAllowed(preferences: JourneyPreferences, transportType: string, providerName: string): boolean {
  const operator = providerName.split(' — ')[0];
  const category = canonicalJourneyTransportType(transportType);
  const selectedForType = category ? preferences.allowedTransitProvidersByType?.[category] : undefined;
  if (selectedForType !== undefined) return selectedForType.includes(operator);
  return !preferences.allowedTransitProviders?.length || preferences.allowedTransitProviders.includes(operator);
}

/** Per-rental-mode choices take precedence; an explicit empty list excludes that mode. */
export function micromobilityEstimateOptions(
  preferences: JourneyPreferences,
  mode: 'bike' | 'scooter',
  options: RouteEstimateOptions,
): RouteEstimateOptions | null {
  const selectedForMode = preferences.allowedProviderIdsByType?.[mode];
  if (selectedForMode?.length === 0) return null;
  if (selectedForMode !== undefined) return { ...options, allowedProviderIds: selectedForMode };
  if (preferences.allowedProviderIds?.length) return { ...options, allowedProviderIds: preferences.allowedProviderIds };
  return options;
}

const transportTypesByTransitMode: Record<TransitJourneyMode, readonly NonNullable<JourneyPreferences['allowedTransportTypes']>[number][]> = {
  BUS: ['bus'], MINIBUS: ['marshrutka'], RAIL: ['train'],
  TRAM: ['tram'], TROLLEYBUS: ['trolleybus'], METRO: ['metro'], FERRY: [], FUNICULAR: [],
};

/** Apply specific selected modes first; legacy booleans only gate their matching mode. */
export function transitModeAllowed(mode: TransitJourneyMode, preferences: JourneyPreferences): boolean {
  if (preferences.allowPublicTransport === false) return false;
  if (preferences.allowedTransportTypes !== undefined) {
    return transportTypesByTransitMode[mode].some((type) => journeyTransportTypeSelected(type, preferences.allowedTransportTypes));
  }
  if (mode === 'BUS') return preferences.allowBus !== false;
  if (mode === 'MINIBUS') return preferences.allowMinibus !== false;
  if (mode === 'RAIL') return preferences.allowRail !== false;
  return true;
}

/** Product route-search guard; unsupported feed modes never become journeys. */
export function journeySearchTransitModeAllowed(mode: TransitJourneyMode, preferences: JourneyPreferences): boolean {
  return JOURNEY_SEARCH_TRANSIT_MODES.includes(mode) && transitModeAllowed(mode, preferences);
}
