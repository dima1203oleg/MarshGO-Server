import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { catalogGtfsCandidates, probeGtfsCandidate } from '../tools/feed-discovery/probe-ukraine-feeds.mjs';
import type { GtfsProbeCandidate } from '../tools/feed-discovery/probe-ukraine-feeds.mjs';

const files: Record<string, string> = {
  'agency.txt': 'agency_id,agency_name,agency_url,agency_timezone\na,Test,https://example.test,Europe/Kyiv',
  'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\no,Origin,49.84,24.02\nd,Destination,49.85,24.03',
  'routes.txt': 'route_id,agency_id,route_short_name,route_long_name,route_type\nr,a,7,Test bus,3',
  'trips.txt': 'route_id,service_id,trip_id,trip_headsign\nr,w,t,Destination',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt,08:00:00,08:00:00,o,1\nt,08:40:00,08:40:00,d,2',
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nw,1,1,1,1,1,1,1,20261001,20261231',
};
const candidate: GtfsProbeCandidate = { name: 'Fixture', city: 'Київ', feedUrl: 'https://example.test/feed.zip', access: 'open', sourceRef: 'fixture' };
const fetchZip = (contents: Record<string, string>) => async () => new Response(zipSync(Object.fromEntries(
  Object.entries(contents).map(([name, text]) => [name, new TextEncoder().encode(text)]),
)));
const probe = (contents: Record<string, string>, date = '2026-11-28') => probeGtfsCandidate(candidate, {
  probeDate: date, fetchImpl: fetchZip(contents),
});

test('GTFS probe derives unique static candidates from the canonical catalog', () => {
  const candidates = catalogGtfsCandidates();
  assert.ok(candidates.length > 0);
  assert.equal(new Set(candidates.map(({ feedUrl }) => feedUrl)).size, candidates.length);
  assert.ok(candidates.every(({ access, sourceRef }) => access && sourceRef));
});

test('restricted and insecure catalog candidates are never fetched or approved', async () => {
  for (const access of ['requires_credentials', 'requires_partner_access', 'insecure_endpoint'] as const) {
    let calls = 0;
    const result = await probeGtfsCandidate({ ...candidate, access }, { fetchImpl: async () => { calls++; throw new Error('must not fetch'); } });
    assert.equal(calls, 0);
    assert.equal(result.status, 'not_fetched');
    assert.equal(result.commercialUseApproved, false);
    assert.equal(result.verdict, access === 'insecure_endpoint' ? 'INSECURE_ENDPOINT' : 'ACCESS_AUTHORIZATION_REQUIRED');
  }
});

test('a structurally valid GTFS fixture is not commercial-use approval and does not prove dated service', async () => {
  const result = await probe(files);
  assert.equal(result.verdict, 'STRUCTURAL_CALENDAR_OK_RIGHTS_UNVERIFIED');
  assert.equal(result.commercialUseApproved, false);
  assert.equal(result.datedServiceEvaluated, false);
  assert.equal(result.stops, 2);
  assert.equal(result.routes, 1);
  assert.equal(result.trips, 1);
  assert.equal(result.stopTimeRows, 2);
  assert.deepEqual(result.routeTypes, ['3']);
  assert.match(result.sha256!, /^[a-f0-9]{64}$/);
});

test('calendar_dates-only GTFS is accepted while expired and missing calendars are distinct failures', async () => {
  const { 'calendar.txt': _calendar, ...withoutCalendar } = files;
  const datesOnly = await probe({ ...withoutCalendar, 'calendar_dates.txt': 'service_id,date,exception_type\nw,20261128,1' });
  assert.equal(datesOnly.verdict, 'SHORT_CALENDAR_WINDOW');
  assert.equal(datesOnly.calendarWindowCoversProbeDate, true);
  const expired = await probe(files, '2027-01-01');
  assert.equal(expired.verdict, 'STALE_CALENDAR_WINDOW');
  const missing = await probe(withoutCalendar);
  assert.equal(missing.verdict, 'NOT_GTFS', JSON.stringify(missing));
  assert.ok(missing.missingFiles?.includes('calendar.txt|calendar_dates.txt'));
});

test('required agency, invalid archives and unreachable feeds fail closed', async () => {
  const { 'agency.txt': _agency, ...withoutAgency } = files;
  assert.equal((await probe(withoutAgency)).verdict, 'NOT_GTFS');
  const invalid = await probeGtfsCandidate(candidate, { fetchImpl: async () => new Response('not a zip') });
  assert.equal(invalid.verdict, 'NOT_GTFS_ARCHIVE');
  const corrupt = zipSync(Object.fromEntries(
    Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)]),
  ));
  const bytes = Buffer.from(corrupt);
  const nameOffset = bytes.indexOf('stops.txt');
  assert.ok(nameOffset > 30);
  const dataOffset = nameOffset + 'stops.txt'.length + bytes.readUInt16LE(nameOffset - 2);
  bytes[dataOffset] ^= 0xff;
  const unreadableMember = await probeGtfsCandidate(candidate, { fetchImpl: async () => new Response(bytes) });
  assert.ok(unreadableMember.files! >= Object.keys(files).length);
  assert.equal(unreadableMember.verdict, 'NOT_GTFS_ARCHIVE');
  assert.equal(unreadableMember.status, 'invalid');
  const unreachable = await probeGtfsCandidate(candidate, { fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(unreachable.verdict, 'DEAD_OR_UNREACHABLE');
});

test('probe removes temporary archives after successful and failed downloads', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-probe-test-'));
  const originalTmpdir = os.tmpdir;
  os.tmpdir = () => parent;
  try {
    await probe(files);
    await probeGtfsCandidate(candidate, { fetchImpl: async () => new Response('bad') });
    assert.deepEqual(fs.readdirSync(parent), []);
  } finally {
    os.tmpdir = originalTmpdir;
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
