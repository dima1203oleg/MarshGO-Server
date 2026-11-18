import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBicycleRouteEstimates,
  buildScooterRouteEstimates,
  type GeofenceSnapshotForRouting,
  type RentalRouteNetwork,
  type RentalRoutePoint,
} from '../server/journey/micromobilityEstimates';
import { micromobilityEstimateOptions, parseJourneySearchRequest } from '../server/journey/search';

const departureAt = new Date('2026-10-16T08:00:00+03:00');
const bicycleNetwork: RentalRouteNetwork = {
  networkId: 'nextbike-ua', providerIds: ['nextbike_ua'], compatibilityStatus: 'CONFIRMED',
  returnRule: 'ANY_NETWORK_LOCATION', returnRuleSource: 'OWNER_ATTESTED',
};
const points: RentalRoutePoint[] = [
  { id: 'a', providerId: 'nextbike_ua', providerName: 'Nextbike', networkId: 'nextbike-ua', name: 'start rack', coordinates: [30.50, 50.45], mode: 'BICYCLE', pickupAllowed: null, dropoffAllowed: null, availability: 'UNKNOWN', source: 'OSM' },
  { id: 'b', providerId: 'nextbike_ua', providerName: 'Nextbike', networkId: 'nextbike-ua', name: 'end rack', coordinates: [30.52, 50.45], mode: 'BICYCLE', pickupAllowed: null, dropoffAllowed: null, availability: 'UNKNOWN', source: 'OSM' },
  { id: 'c', providerId: 'bikenow', providerName: 'BikeNow', networkId: 'bikenow-ua', name: 'other provider', coordinates: [30.52, 50.45], mode: 'BICYCLE', pickupAllowed: null, dropoffAllowed: null, availability: 'UNKNOWN', source: 'OSM' },
];

test('bike estimates only use one owner-confirmed provider network and keep inventory unknown', () => {
  const estimates = buildBicycleRouteEstimates({
    origin: { name: 'A', coordinates: [30.50, 50.45] },
    destination: { name: 'B', coordinates: [30.52, 50.45] },
    points,
    networks: new Map([['nextbike-ua', bicycleNetwork]]),
    options: { departureAt, maxWalkToRentalMeters: 500, maxCandidates: 6 },
  });

  assert.equal(estimates.length, 1);
  assert.equal(estimates[0]?.providerId, 'nextbike_ua');
  assert.equal(estimates[0]?.availabilityStatus, 'UNKNOWN');
  assert.equal(estimates[0]?.priceMinor, null);
  assert.equal(estimates[0]?.legs.find((leg) => leg.mode === 'BICYCLE')?.metadata.bookingAvailable, false);
  assert.deepEqual(estimates[0]?.legs.find((leg) => leg.mode === 'BICYCLE')?.routeGeometry, [[30.5, 50.45], [30.52, 50.45]]);
});

test('rental provider filters stay isolated by mode', () => {
  const bicycle = buildBicycleRouteEstimates({
    origin: { name: 'A', coordinates: [30.50, 50.45] },
    destination: { name: 'B', coordinates: [30.52, 50.45] },
    points,
    networks: new Map([['nextbike-ua', bicycleNetwork]]),
    options: { departureAt, maxWalkToRentalMeters: 500, maxCandidates: 6, allowedProviderIds: [], allowedProviderIdsByMode: { SCOOTER: ['zelectra'] } },
  });
  assert.equal(bicycle.length, 1);
  assert.equal(bicycle[0]?.providerId, 'nextbike_ua');

  const scooter = buildScooterRouteEstimates({
    origin: { name: 'A', coordinates: [30.50, 50.45] }, destination: { name: 'B', coordinates: [30.52, 50.45] },
    providers: [{ providerId: 'zelectra', providerName: 'Zelectra', networkId: 'zelectra-66', snapshot: allowedZone(),
      assets: [{ location: [30.50, 50.45] as [number, number], available: true, vehicleTypeId: 'scooter' }] }],
    options: { departureAt, maxWalkToRentalMeters: 300, maxCandidates: 6, allowedProviderIds: [], allowedProviderIdsByMode: { BICYCLE: ['nextbike_ua'] } },
    now: Date.parse('2026-10-16T05:00:00Z'),
  });
  assert.equal(scooter.length, 1);
  assert.equal(scooter[0]?.providerId, 'zelectra');
});

test('per-mode request provider choices reach the matching rental estimators', () => {
  const parsed = parseJourneySearchRequest({
    origin: { name: 'A', coordinates: [30.50, 50.45] },
    destination: { name: 'B', coordinates: [30.52, 50.45] },
    departureAt: '2026-10-16T08:00:00+03:00', passengers: 1, strategy: 'BALANCED',
    preferences: { allowedProviderIdsByType: { bike: ['nextbike_ua'], scooter: ['zelectra'] } },
  }, new Date('2026-09-30T08:00:00Z'));
  const baseOptions = { departureAt, maxWalkToRentalMeters: 500, maxCandidates: 6 };
  const bikeOptions = micromobilityEstimateOptions(parsed.preferences, 'bike', baseOptions);
  const scooterOptions = micromobilityEstimateOptions(parsed.preferences, 'scooter', baseOptions);
  assert.ok(bikeOptions);
  assert.ok(scooterOptions);

  const bikeEstimates = buildBicycleRouteEstimates({
    origin: { name: 'A', coordinates: [30.50, 50.45] }, destination: { name: 'B', coordinates: [30.52, 50.45] },
    points, networks: new Map([['nextbike-ua', bicycleNetwork]]), options: bikeOptions,
  });
  const scooterEstimates = buildScooterRouteEstimates({
    origin: { name: 'A', coordinates: [30.50, 50.45] }, destination: { name: 'B', coordinates: [30.52, 50.45] },
    providers: [{ providerId: 'zelectra', providerName: 'Zelectra', networkId: 'zelectra-66', snapshot: allowedZone(),
      assets: [{ location: [30.50, 50.45] as [number, number], available: true, vehicleTypeId: 'scooter' }] }],
    options: scooterOptions, now: Date.parse('2026-10-16T05:00:00Z'),
  });
  assert.deepEqual(bikeEstimates.map((estimate) => estimate.providerId), ['nextbike_ua']);
  assert.deepEqual(scooterEstimates.map((estimate) => estimate.providerId), ['zelectra']);
});

const allowedZone = (rideThroughAllowed: boolean | null = null): GeofenceSnapshotForRouting => ({
  geofences: [{
    id: 'allowed-area', geometry: { type: 'Polygon', coordinates: [[
      [30.49, 50.44], [30.53, 50.44], [30.53, 50.46], [30.49, 50.46], [30.49, 50.44],
    ]] },
    rules: [{ vehicleTypeIds: ['scooter'], rideStartAllowed: true, rideEndAllowed: true, rideThroughAllowed, maximumSpeedKph: null, startAt: null, endAt: null }],
  }],
  globalRules: [], lastUpdated: Date.parse('2026-10-16T04:59:00Z'), staleAfterSeconds: 300,
});

test('scooter estimates require fresh same-provider start and end zones', () => {
  const options = { departureAt, maxWalkToRentalMeters: 300, maxCandidates: 6 };
  const estimates = buildScooterRouteEstimates({
    origin: { name: 'A', coordinates: [30.50, 50.45] as [number, number] }, destination: { name: 'B', coordinates: [30.52, 50.45] as [number, number] },
    providers: [{ providerId: 'zelectra', providerName: 'Zelectra', networkId: 'zelectra-66', snapshot: allowedZone(),
      assets: [{ location: [30.50, 50.45] as [number, number], available: true, vehicleTypeId: 'scooter' }] }],
    options, now: Date.parse('2026-10-16T05:00:00Z'),
  });

  assert.equal(estimates.length, 1);
  assert.equal(estimates[0]?.mode, 'SCOOTER');
  assert.equal(estimates[0]?.availabilityStatus, 'UNKNOWN');
  assert.equal(estimates[0]?.legs.find((leg) => leg.mode === 'SCOOTER')?.metadata.bookingAvailable, false);
  assert.equal(estimates[0]?.legs.find((leg) => leg.mode === 'SCOOTER')?.metadata.returnRuleSource, 'PROVIDER_GBFS_GEOFENCE');
});

test('scooter estimates reject stale geofences and routes crossing explicitly forbidden zones', () => {
  const request = {
    origin: { name: 'A', coordinates: [30.50, 50.45] as [number, number] }, destination: { name: 'B', coordinates: [30.52, 50.45] as [number, number] },
    providers: [{ providerId: 'zelectra', providerName: 'Zelectra', networkId: 'zelectra-66', snapshot: allowedZone(false),
      assets: [{ location: [30.50, 50.45] as [number, number], available: true, vehicleTypeId: 'scooter' }] }],
    options: { departureAt, maxWalkToRentalMeters: 300, maxCandidates: 6 },
  };
  assert.deepEqual(buildScooterRouteEstimates({ ...request, now: Date.parse('2026-10-16T05:00:00Z') }), []);
  assert.deepEqual(buildScooterRouteEstimates({
    ...request, providers: [{ ...request.providers[0]!, snapshot: { ...allowedZone(), lastUpdated: Date.parse('2026-10-16T04:00:00Z') } }],
    now: Date.parse('2026-10-16T05:00:00Z'),
  }), []);
});

test('scooter estimates require a fresh available vehicle near the selected origin', () => {
  const request = {
    origin: { name: 'A', coordinates: [30.50, 50.45] as [number, number] },
    destination: { name: 'B', coordinates: [30.52, 50.45] as [number, number] },
    providers: [{ providerId: 'zelectra', providerName: 'Zelectra', networkId: 'zelectra-66', snapshot: allowedZone(),
      assets: [{ location: [30.50, 50.45] as [number, number], available: true, vehicleTypeId: 'scooter' }] }],
    options: { departureAt, maxWalkToRentalMeters: 300, maxCandidates: 6 },
    now: Date.parse('2026-10-16T05:00:00Z'),
  };
  assert.equal(buildScooterRouteEstimates(request).length, 1);
  assert.deepEqual(buildScooterRouteEstimates({
    ...request, providers: [{ ...request.providers[0]!, assets: [] }],
  }), [], 'a zone rule without a real available vehicle must not fabricate a pickup');
  assert.deepEqual(buildScooterRouteEstimates({
    ...request, providers: [{ ...request.providers[0]!, assets: [{ location: [30.52, 50.45], available: true, vehicleTypeId: 'scooter' }] }],
  }), [], 'an available scooter outside the walking pickup limit cannot serve as the origin vehicle');
});
