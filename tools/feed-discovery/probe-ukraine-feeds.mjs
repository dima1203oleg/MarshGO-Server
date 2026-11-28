#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ukraineCatalog, ukraineCatalogWave2, ukraineCatalogWave3 } from '../../server/mobility/ukraineCatalog.ts';

const REQUIRED_FILES = ['agency.txt', 'stops.txt', 'routes.txt', 'trips.txt', 'stop_times.txt'];
const compact = (date) => date.replace(/-/g, '');

export function catalogGtfsCandidates() {
  const seen = new Set();
  return [...ukraineCatalog, ...ukraineCatalogWave2, ...ukraineCatalogWave3]
    .filter((entry) => entry.sourceType === 'gtfs' && !seen.has(entry.feedUrl) && seen.add(entry.feedUrl))
    .map(({ name, city, feedUrl, license, access, sourceRef }) => ({ name, city, feedUrl, license, access, sourceRef }));
}

export const unzipList = (zipPath) => execFileSync('unzip', ['-Z1', zipPath], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024,
}).split('\n').filter(Boolean);
export const unzipText = (zipPath, name) => execFileSync('unzip', ['-p', zipPath, name], {
  encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
});
export function readCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const split = (line) => line.match(/("([^"]|"")*"|[^,]*)(,|$)/g)?.slice(0, -1).map((cell) => cell.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')) ?? [];
  const header = split(lines[0]).map((cell) => cell.trim());
  return lines.slice(1).map((line) => Object.fromEntries(split(line).map((cell, i) => [header[i] ?? `col${i}`, cell])));
};
export async function probeGtfsCandidate(candidate, options = {}) {
  const probeDate = options.probeDate ?? new Date().toISOString().slice(0, 10);
  const fetchImpl = options.fetchImpl ?? fetch;
  const result = {
    ...candidate, checkedAt: new Date().toISOString(), status: 'unknown', verdict: 'UNKNOWN',
    commercialUseApproved: false, datedServiceEvaluated: false, reasons: [],
  };
  if (candidate.access !== 'open') {
    result.status = 'not_fetched';
    result.verdict = candidate.access === 'insecure_endpoint' ? 'INSECURE_ENDPOINT' : 'ACCESS_AUTHORIZATION_REQUIRED';
    result.reasons.push(`доступ ${candidate.access}; права комерційного використання не підтверджені`);
    return result;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-probe-'));
  const zipPath = path.join(dir, 'feed.zip');
  try {
    let res;
    try {
      res = await fetchImpl(candidate.feedUrl, { signal: AbortSignal.timeout(90000), redirect: 'follow' });
    } catch (error) {
      result.status = 'unreachable';
      result.verdict = 'DEAD_OR_UNREACHABLE';
      result.reasons.push(String(error?.name ?? error));
      return result;
    }
    result.httpStatus = res.status;
    if (!res.ok) {
      result.status = 'unreachable';
      result.verdict = res.status === 401 || res.status === 403 ? 'ACCESS_AUTHORIZATION_REQUIRED' : 'DEAD_OR_UNREACHABLE';
      result.reasons.push(`HTTP ${res.status}`);
      return result;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(zipPath, buffer);
    result.bytes = buffer.byteLength;
    result.sha256 = createHash('sha256').update(buffer).digest('hex');
    let files;
    try {
      files = unzipList(zipPath);
      result.files = files.length;
      execFileSync('unzip', ['-tqq', zipPath], { stdio: 'ignore', maxBuffer: 256 * 1024 * 1024 });
    } catch {
      result.status = 'invalid';
      result.verdict = 'NOT_GTFS_ARCHIVE';
      result.reasons.push('архів не читається');
      return result;
    }
    const base = (name) => name.split('/').pop();
    const has = (name) => files.some((file) => base(file) === name);
    const missing = REQUIRED_FILES.filter((name) => !has(name));
    if (!has('calendar.txt') && !has('calendar_dates.txt')) missing.push('calendar.txt|calendar_dates.txt');
    result.missingFiles = missing;
    if (missing.length) result.reasons.push(`відсутні ${missing.join(', ')}`);
    const get = (name) => (has(name) ? unzipText(zipPath, files.find((file) => base(file) === name)) : '');

    let stops;
    let routes;
    let trips;
    let stopTimes;
    let calendar;
    let calendarDates;
    try {
      stops = readCsv(get('stops.txt'));
      routes = readCsv(get('routes.txt'));
      trips = readCsv(get('trips.txt'));
      stopTimes = readCsv(get('stop_times.txt'));
      calendar = readCsv(get('calendar.txt'));
      calendarDates = readCsv(get('calendar_dates.txt'));
    } catch {
      result.status = 'invalid';
      result.verdict = 'NOT_GTFS_ARCHIVE';
      result.reasons.push('архів містить нечитаний файл');
      return result;
    }
    result.stops = stops.length;
    result.routes = routes.length;
    result.trips = trips.length;
    result.stopTimeRows = stopTimes.length;
    result.routeTypes = [...new Set(routes.map((row) => row.route_type))].sort();

    const windows = [
      ...calendar.map((row) => ({ start: row.start_date, end: row.end_date })),
      ...calendarDates.filter((row) => row.exception_type === '1').map((row) => ({ start: row.date, end: row.date })),
    ].filter((window) => /^\d{8}$/.test(window.start) && /^\d{8}$/.test(window.end) && window.start <= window.end);
    const starts = windows.map((window) => window.start).sort();
    const ends = windows.map((window) => window.end).sort();
    result.serviceWindow = windows.length ? { firstStart: starts[0], lastEnd: ends.at(-1), windows: windows.length } : null;
    const today = compact(probeDate);
    const nextWeek = compact(new Date(Date.parse(`${probeDate}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10));
    result.calendarWindowCoversProbeDate = windows.some((window) => window.start <= today && today <= window.end);
    result.calendarWindowCoversNextSevenDays = windows.some((window) => window.start <= today && nextWeek <= window.end);
    if (!result.calendarWindowCoversProbeDate) result.reasons.push(`календарне вікно не покриває ${probeDate}`);
    else if (!result.calendarWindowCoversNextSevenDays) result.reasons.push('календарне вікно коротше за 7 днів — перевірити щоденний ресинк');

    const feedInfo = readCsv(get('feed_info.txt'))[0] ?? {};
    result.feedPublisher = feedInfo.feed_publisher_name ? `${feedInfo.feed_publisher_name} ${feedInfo.feed_publisher_url ?? ''}`.trim() : null;

    const structural = missing.length === 0 && stops.length > 0 && routes.length > 0 && trips.length > 0 && stopTimes.length > 0;
    result.status = structural ? 'parsed' : 'invalid';
    if (!structural) result.verdict = 'NOT_GTFS';
    else if (!result.calendarWindowCoversProbeDate) result.verdict = 'STALE_CALENDAR_WINDOW';
    else if (!result.calendarWindowCoversNextSevenDays) result.verdict = 'SHORT_CALENDAR_WINDOW';
    else result.verdict = 'STRUCTURAL_CALENDAR_OK_RIGHTS_UNVERIFIED';
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const probeDate = opt('date', new Date().toISOString().slice(0, 10));
  const out = opt('out', 'feed-discovery-report.json');
  const report = { generatedAt: new Date().toISOString(), probeDate, datedServiceEvaluated: false, candidates: [] };
  for (const candidate of catalogGtfsCandidates()) {
    const result = await probeGtfsCandidate(candidate, { probeDate });
    report.candidates.push(result);
    console.log(`${result.verdict.padEnd(40)} ${candidate.city.padEnd(18)} ${candidate.name} — ${result.reasons.join('; ') || 'структура перевірена; права окремо'}`);
  }
  report.tally = report.candidates.reduce((acc, item) => ({ ...acc, [item.verdict]: (acc[item.verdict] ?? 0) + 1 }), {});
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\n${JSON.stringify(report.tally)}\nreport: ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
