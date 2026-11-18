import 'dotenv/config';
import { gzipSync } from 'node:zlib';
import crypto from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import express, { NextFunction, Request, Response, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { Pool, PoolClient } from 'pg';
import { observePgPoolClientErrors } from './database/poolClientErrors';
import { WebSocket, WebSocketServer } from 'ws';
import { createClient } from 'redis';
import { RedisRateLimitStore } from './redisRateLimitStore';
import { getBuildInfo } from './buildInfo';
import { smartCache } from './cache/cacheService';
import { routingMetricsPrometheus } from './routing/osrmGateway';
import { parseBearerToken } from './auth/bearer';
import { validateEmail, validatePassword, hashPassword, verifyPassword } from './auth/passwords';
import type { Duplex } from 'node:stream';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { calculateCanonicalRoute, getRoadRoute, getRoadRouteThroughPoints, getWalkingRoute, RoutingUnavailableError } from './routing';
import { routeRequestSchema } from '../shared/navigation/contracts';
import { calculatePlatformFee } from './fees';
import { getTrustedProxyHops, validateRuntimeConfig } from './config';
import { getJourneySearchPartialReasons, getJourneySearchTruncationState, JOURNEY_SEARCH_TRANSIT_MODES, journeySearchTransitModeAllowed, MAX_PLACE_NAME_LENGTH, micromobilityEstimateOptions, parseJourneySearchRequest, shouldSearchGtfsTimetables, transitProviderAllowed } from './journey/search';
import { composeCommunityTransitJourneys, type CommunityRideOption } from './journey/communityComposition';
import { resolveDirectOnlyWalkingPolicy, searchWalkingReachUntilFeasible } from './journey/directOnlyWalkingPolicy';
import { priceStatusFor, scaleGtfsFareForPassengers } from './journey/gtfsFares';
import { scaleCashFareForPassengers } from './mobility/transportTariffs';
import { cachedGtfsTimetable, DEFAULT_MAX_ACCESS_WALKING_METERS, DEFAULT_MAX_EGRESS_WALKING_METERS, DEFAULT_MAX_TRANSFER_WALKING_METERS, DEFAULT_MINIMUM_TRANSFER_BUFFER_SECONDS, effectiveGtfsSourceFreshAt, effectiveWalkingReachMeters, MAX_PREFERENCE_WALKING_RADIUS_METERS, resolveTransitCandidateBudget, summarizeGtfsWalkReach, MAX_GTFS_TRANSFERS, maximumGtfsWaitWithinJourney, selectGtfsCandidatesForCrossProviderSearch, type GtfsItinerary, type GtfsItinerarySearchTruncation, type GtfsTimetableFeed, type TransitJourneyMode } from './journey/gtfsTimetable';
import { gtfsSearchWorker, type GtfsWorkerMetroSources, type GtfsWorkerGroup } from './journey/gtfsSearchWorkerClient';
import { applyRoutedWalkingPaths, createWalkingRejectionReasons, createWalkingRouteBudget, hasPedestrianRouterCoverage, routePedestrianPath, STREET_WALKING_DETOUR_ALLOWANCE, walkingEndpointFor, walkingRouteCandidateBatchSize, walkingRoutingConfiguredFor, walkingRoutingEnabled, type WalkingRoutedItinerary } from './journey/walkingRoutes';
import { enrichMicromobilityLegGeometry } from './journey/micromobilityGeometry';
import { routeBicyclePath } from './journey/bicycleRoutes';
import { geofenceRulesAt, rideThroughForbiddenOnSegment } from './mobility/gbfsGeofences';
import { createDirectWalkingCandidate, directWalkingGeometryConnectsEndpoints, MAX_DIRECT_WALK_CANDIDATE_STRAIGHT_LINE_METERS, type DirectWalkingCandidate } from './journey/directWalkingCandidate';
import { routeMultimodalWalks } from './journey/multimodalWalkRouter';
import { buildLiveJourneySegment } from './journey/liveJourneySegments';
import { legProvenanceMetadata, sanitizePersistedJourney, trustedRouteGeometry } from './journey/legGeometryProvenance';
import { cachedGtfsRealtimeTripUpdates } from './journey/gtfsRealtime';
import { bboxIntersectsRouteCorridor, selectGtfsProvidersInRouteCorridor } from './journey/providerCoverage';
import { projectNotification } from './notifications';
import { optimizeStopInsertion, type NavigationStop } from './navigation/stopOptimizer';
import { matchRouteProgress, type LonLat, type PreviousProgress } from './navigation/routeProgress';
import { paretoFrontier, selectStrategyAlternatives, strategiesWithComparablePrices } from './journey/scoring';
import { buildSearchCompleteness, routeTypesWithUsableProviderData } from './journey/searchCompleteness';
import { journeyTransportTypeSelected, type JourneyLegMode, type JourneyOption, type JourneyStrategy } from './journey/types';
import { getRendezvousSettings, isWithinPickupGeofence, resolveRendezvousAction, type RendezvousAction, type RendezvousState } from './rendezvous';
import { cachedSnapshot, selectNearby } from './mobility/nearby';
import { aggregateDataQuality, cachedGeoJsonNetwork, cachedGtfsRouteTypes, cachedNetwork, cachedVehicles, geoJsonMode, inBbox, intersects, isLineType, isRequestedVehicleType, layerFailures, mergeRouteTypeEntries, parseBbox, providerFailureReason, redactFeedUrls, routeInBbox, scheduledDataQuality, selectFreshVehicles, vehicleDataQuality, type LineType, type NetworkRoute, type RequestedVehicleType } from './mobility/transportLayers';
import { buildTransportCities } from './mobility/cities';
import { buildTransportLayerAvailability } from './mobility/transportLayerAvailability';
import { canOfferStaticBikeEstimate, selectTileProviders, transportTileDefinitions, type TransportTileProviderRow } from './mobility/transportTileAvailability';
import { loadKyivSchedules, type KyivScheduleKind } from './mobility/kyivSchedule';
import { getTransportFareCatalog } from './mobility/transportTariffs';
import { getAllRegions, findRegion, findRegionByCoordinates, getTransportCatalogForCity } from './mobility/ukraineRegionalCatalog';
import { bboxContains } from './mobility/types';
import type { MobilityAssetType } from './mobility/types';
import { canRent, type RentalLocation, type RentalNetworkRule } from './mobility/rentalCompatibility';
import { composeUkraineMultimodalChains, type MultimodalJourney } from './journey/multimodalChainEngine';
import { isStaticMultimodalFallbackEnabled } from './journey/staticMultimodalFallbackPolicy';
import { buildBicycleRouteEstimates, buildScooterRouteEstimates, roadRouteMicromobilityEstimate, type MicromobilityRouteEstimate, type RentalRouteNetwork, type RentalRoutePoint, type ScooterRouteProvider } from './journey/micromobilityEstimates';
import { micromobilityJourneyFareMinor } from './journey/micromobilityFare';
import { memoizeRequestSearch } from './journey/requestSearchMemo';
import { buildMicromobilityGeofenceFeatures, buildMicromobilityPointFeatures, buildStaticRentalPointFeature } from './mobility/micromobilityFeatures';
import { buildKiwitaxiAffiliateUrl, intuiTravelStatus, kiwitaxiStatus } from './mobility/transferAdapters';
import { normalizePlate } from './vehiclePlate';
import { isExactVehiclePhotoOrder } from './vehiclePhotos';
import { shouldGrantAdmin } from './adminPhones';
import { testProviderConnection } from './mobility/connection';
import { refreshProviderHealth } from './mobility/healthMonitor';
import { assertPublicHttpsUrl, UnsafeUrlError } from './mobility/safeFetch';
import { GeocodingUnavailableError, isGeocoderReady, probeGeocoder, reverseGeocode, suggestPlaces } from './geocoding';
import { retainNavigationSessions } from './navigation/sessionRetention';
import { expireDueProposals } from './proposals/expiry';
import {
  WHOLE_ROUTE_BOARDING, WHOLE_ROUTE_ALIGHTING, MAX_PARTIAL_ALIGHTING,
  maxOccupancyOverInterval, globalMaxOccupancy, recordOccupancy, releaseOccupancy, releaseOfferOccupancy, refreshAvailableSeats,
  routeIntervalViolation,
} from './bookings/seatInventory';
import {
  createVehiclePhotoUpload, createVerificationEvidenceUpload, deleteStoredVehiclePhoto, getVehiclePhotoUrl,
  getVerificationEvidenceUrl, isAllowedPhotoType, isAllowedVerificationEvidenceType, ObjectStorageUnavailableError, StoredEvidenceUnavailableError,
  verifyVehiclePhotoObject, verifyVerificationEvidenceObject, putPhotoObject, readPhotoObject, verifyMediaRequest,
} from './objectStorage';
import { createPartnerPlatformRouter } from './partner/router';

// A nationwide long-distance query may only connect on the next service day and
// may need the sparse national feeds on their own; both bounds live here so the
// fallback search and its tests read the same numbers.
const LONG_DISTANCE_FALLBACK_HORIZON_SECONDS = 36 * 60 * 60;
const LONG_DISTANCE_FALLBACK_MIN_METERS = 300_000;
const app = express();
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();
validateRuntimeConfig(process.env);
app.set('trust proxy', getTrustedProxyHops(process.env));
const rendezvousSettings = getRendezvousSettings(process.env);
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 12, idleTimeoutMillis: 30_000 });
pool.on('error', (error: Error) => {
  console.error(JSON.stringify({ level: 'error', event: 'database.pool_idle_client_error', message: error.message }));
});
observePgPoolClientErrors(pool);
type RealtimeTicket = { userId: string; sessionId: string; expiresAt: number };
type RealtimeMessage = { id: string; conversation_id: string; sender_id: string; sender_name: string; body: string; created_at: Date };
const realtimeTickets = new Map<string, RealtimeTicket>();
const realtimeClients = new Map<string, Set<WebSocket>>();
const realtimeInstanceId = crypto.randomUUID();
const realtimeChannel = 'marshgo:realtime:v1';
const realtimeTicketKey = (hash: string) => `marshgo:realtime-ticket:${hash}`;
type RedisConnection = ReturnType<typeof createClient>;
let realtimeRedis: RedisConnection | undefined;
let realtimeSubscriber: RedisConnection | undefined;
const realtimeSessionBySocket = new WeakMap<WebSocket, string>();
const aliveRealtimeSockets = new WeakSet<WebSocket>();
const realtimeServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 });
let realtimeOutboxTimer: NodeJS.Timeout | undefined;
let realtimeOutboxDispatch: Promise<void> | undefined;
function closeRealtimeConnectionsLocally(userId: string, sessionId?: string) {
  for (const client of realtimeClients.get(userId) ?? []) {
    if (!sessionId || realtimeSessionBySocket.get(client) === sessionId) client.close(1008, 'session revoked');
  }
}
function closeRealtimeConnections(userId: string, sessionId?: string) {
  closeRealtimeConnectionsLocally(userId, sessionId);
  if (process.env.REDIS_URL && realtimeRedis?.isReady) {
    void realtimeRedis.publish(realtimeChannel, JSON.stringify({ instanceId: realtimeInstanceId, kind: 'session.revoke', userId, sessionId }))
      .catch((error: unknown) => console.error(JSON.stringify({ level: 'error', event: 'realtime.revoke_publish_failed', message: error instanceof Error ? error.message : 'unknown_error' })));
  }
}
function deliverRealtime(userIds: string[], event: string) {
  for (const userId of userIds) {
    for (const client of realtimeClients.get(userId) ?? []) {
      if (client.readyState === WebSocket.OPEN) client.send(event);
    }
  }
}
const supportedOutboxEvents = new Set([
  'conversation.message.created', 'booking.confirmed', 'booking.cancelled', 'booking.changed', 'booking.change-requested', 'trip.updated', 'trip.cancelled',
  'proposal.created', 'proposal.countered', 'proposal.updated', 'proposal.accepted', 'proposal.closed', 'proposal.expired',
  'navigation.match.driver-interested', 'navigation.match.passenger-confirmed', 'navigation.route-updated',
  'journey.updated', 'journey.started', 'journey.leg.started', 'journey.leg.completed', 'journey.completed',
  'rendezvous.activated', 'rendezvous.driver.approaching', 'rendezvous.passenger.approaching',
  'rendezvous.driver.arrived', 'rendezvous.passenger.arrived', 'rendezvous.driver.delayed', 'rendezvous.passenger.delayed',
  'rendezvous.driver.will-arrive', 'rendezvous.passenger.will-arrive', 'rendezvous.driver.cannot-make-it', 'rendezvous.passenger.cannot-make-it',
  'rendezvous.driver.location-consent-granted', 'rendezvous.driver.location-consent-revoked',
  'rendezvous.passenger.location-consent-granted', 'rendezvous.passenger.location-consent-revoked', 'rendezvous.location-sharing.enabled',
  'rendezvous.both-nearby', 'rendezvous.boarding', 'rendezvous.completed', 'rendezvous.cancelled',
]);
async function insertRealtimeOutbox(
  client: PoolClient,
  eventType: string,
  dedupeKey: string,
  recipientIds: string[],
  payload: Record<string, unknown>,
) {
  if (!supportedOutboxEvents.has(eventType) || recipientIds.length === 0) throw new Error('invalid realtime outbox event');
  await client.query(
    `INSERT INTO realtime_outbox(event_type,dedupe_key,recipient_ids,payload,created_at)
     VALUES($1,$2,$3,$4::jsonb,clock_timestamp())`,
    [eventType, dedupeKey, [...new Set(recipientIds)], JSON.stringify(payload)],
  );
}
async function broadcastRealtime(userIds: string[], type: string, data: unknown) {
  const event = JSON.stringify({ type, data });
  if (process.env.REDIS_URL) {
    if (!realtimeRedis?.isReady) throw new Error('Redis is not ready for realtime event delivery');
    await realtimeRedis.publish(realtimeChannel, JSON.stringify({ instanceId: realtimeInstanceId, kind: 'event', userIds, event }));
  }
  deliverRealtime(userIds, event);
}
type RealtimeOutboxRow = { id: string; event_type: string; recipient_ids: string[]; payload: unknown; attempt_count: number; created_at: Date };
let lastRealtimeOutboxCleanupAt = 0;
async function dispatchRealtimeOutbox() {
  if (process.env.REDIS_URL && !realtimeRedis?.isReady) throw new Error('Redis is not ready for realtime outbox delivery');
  if (Date.now() - lastRealtimeOutboxCleanupAt > 60 * 60 * 1000) {
    await pool.query(
      `DELETE FROM realtime_outbox WHERE id IN (
         SELECT id FROM realtime_outbox WHERE published_at<now()-interval '7 days' ORDER BY published_at LIMIT 1000
       )`,
    );
    lastRealtimeOutboxCleanupAt = Date.now();
  }
  const client = await pool.connect();
  let rows: RealtimeOutboxRow[];
  try {
    await client.query('BEGIN');
    const claimed = await client.query<RealtimeOutboxRow>(
      `WITH available AS (
         SELECT id FROM realtime_outbox
          WHERE published_at IS NULL AND available_at<=now() AND (locked_until IS NULL OR locked_until<now())
          ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 25
       )
       UPDATE realtime_outbox o SET locked_until=now()+interval '30 seconds',attempt_count=o.attempt_count+1
        FROM available WHERE o.id=available.id
       RETURNING o.id,o.event_type,o.recipient_ids::text[] AS recipient_ids,o.payload,o.attempt_count,o.created_at`,
    );
    rows = claimed.rows;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }

  for (const row of rows) {
    try {
      if (!supportedOutboxEvents.has(row.event_type)) throw new Error(`unsupported realtime outbox event type: ${row.event_type}`);
      if (!Array.isArray(row.recipient_ids) || row.recipient_ids.length === 0) throw new Error(`invalid realtime outbox recipients: ${typeof row.recipient_ids}`);
      // A recipient account may be deleted after this transactional event was
      // committed. Do not let that stale UUID poison delivery to every other
      // participant or keep the outbox row retrying forever.
      const { rows: activeRecipients } = await pool.query<{ id: string }>(
        'SELECT id::text AS id FROM users WHERE id=ANY($1::uuid[])', [row.recipient_ids],
      );
      const recipientIds = activeRecipients.map((recipient) => recipient.id);
      if (recipientIds.length > 0) {
        const notification = projectNotification(row.event_type, row.payload);
        if (notification) {
          for (const userId of recipientIds) {
          await pool.query(
            `INSERT INTO user_notifications(user_id,source_dedupe_key,event_type,title,body,payload,created_at)
             VALUES($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT(user_id,source_dedupe_key) DO NOTHING`,
            [userId, `${row.id}:${row.event_type}`, row.event_type, notification.title, notification.body, JSON.stringify(notification.payload), row.created_at],
          );
          }
        }
        await broadcastRealtime(recipientIds, row.event_type, row.payload);
      }
      await pool.query('UPDATE realtime_outbox SET published_at=now(),locked_until=NULL,last_error=NULL WHERE id=$1', [row.id]);
    } catch (error) {
      const retrySeconds = Math.min(300, 2 ** Math.min(Number(row.attempt_count) || 1, 8));
      await pool.query(
        `UPDATE realtime_outbox SET available_at=now()+($2::double precision*interval '1 second'),locked_until=NULL,last_error=$3 WHERE id=$1`,
        [row.id, retrySeconds, error instanceof Error ? error.message.slice(0, 500) : 'unknown_error'],
      );
      console.error(JSON.stringify({ level: 'error', event: 'realtime.outbox_retry', outboxId: row.id, attempt: row.attempt_count, retrySeconds }));
    }
  }
}
const port = Number(process.env.API_PORT || 3002);
const host = process.env.API_HOST || '127.0.0.1';
const allowedOrigins = new Set((process.env.CORS_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000,capacitor://localhost').split(',').map((origin) => origin.trim()));
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const accessLifetimeMs = 15 * 60 * 1000;
const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const rateLimitPrefix = process.env.API_RATE_LIMIT_PREFIX || 'marshgo:rate-limit:v1:';
const placeSearchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  ...(process.env.REDIS_URL ? { store: new RedisRateLimitStore(() => realtimeRedis, `${rateLimitPrefix}place-search:`) } : {}),
});
const apiRateLimitWindowMs = Number(process.env.API_RATE_LIMIT_WINDOW_MS) || (process.env.NODE_ENV === 'production' ? 15 * 60 * 1000 : 60 * 1000);
const apiRateLimitLimit = Number(process.env.API_RATE_LIMIT_LIMIT) || (process.env.NODE_ENV === 'production' ? 300 : 50000);
const apiRateLimitStore = process.env.REDIS_URL ? new RedisRateLimitStore(() => realtimeRedis, rateLimitPrefix) : undefined;

app.disable('x-powered-by');
app.use((req, res, next) => {
  const requestId = crypto.randomUUID();
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
});
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,Idempotency-Key');
    return res.sendStatus(204);
  }
  next();
});
app.use(express.json({ limit: '32kb', strict: true }));
app.use('/api', rateLimit({
  windowMs: apiRateLimitWindowMs,
  limit: apiRateLimitLimit,
  ...(apiRateLimitStore ? { store: apiRateLimitStore } : {}),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  handler: (_req, res) => res.status(429).json({ error: { code: 'rate_limit_exceeded', message: 'Too many requests', requestId: res.locals.requestId } }),
}));

type AuthenticatedRequest = Request & { userId?: string; sessionId?: string };
function sha256(value: string) { return crypto.createHash('sha256').update(value).digest('hex'); }
function _otpHash(phone: string, code: string) { return crypto.createHmac('sha256', sessionSecret).update(`${phone}:${code}`).digest('hex'); }
function token() { return crypto.randomBytes(32).toString('base64url'); }
type BookingTicketClaims = { bookingId: string; expiresAt: number; nonce: string; version: 1 };
function createBookingTicket(bookingId: string, departureAt: Date) {
  const expiresAt = Math.floor((departureAt.getTime() + 24 * 60 * 60 * 1000) / 1000);
  const claims: BookingTicketClaims = { bookingId, expiresAt, nonce: token(), version: 1 };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return { token: `${payload}.${signature}`, expiresAt: new Date(expiresAt * 1000).toISOString() };
}
function validBookingTicket(value: unknown, bookingId: string) {
  if (typeof value !== 'string') return false;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url'));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return false;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as BookingTicketClaims;
    return claims.version === 1 && claims.bookingId === bookingId && Number.isInteger(claims.expiresAt) && claims.expiresAt > Math.floor(Date.now() / 1000);
  } catch { return false; }
}
function cookieValue(req: Request, name: string) {
  const value = req.get('cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
  return value ? decodeURIComponent(value) : undefined;
}
function setRefreshCookie(res: Response, value: string, maxAgeMs: number) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.append('Set-Cookie', `mg_refresh=${encodeURIComponent(value)}; Path=/api/v1/auth; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`);
}
function clearRefreshCookie(res: Response) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.append('Set-Cookie', `mg_refresh=; Path=/api/v1/auth; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
}
async function insertSession(client: PoolClient, userId: string, familyId: string = crypto.randomUUID()) {
  const accessToken = token();
  const refreshToken = token();
  const accessExpiresAt = new Date(Date.now() + accessLifetimeMs);
  const refreshExpiresAt = new Date(Date.now() + refreshLifetimeMs);
  await client.query(
    `INSERT INTO sessions(user_id,token_hash,expires_at,refresh_token_hash,refresh_expires_at,family_id)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [userId, sha256(accessToken), accessExpiresAt.toISOString(), sha256(refreshToken), refreshExpiresAt.toISOString(), familyId],
  );
  return { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt };
}
function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const bearer = parseBearerToken(req.get('authorization'));
  if (bearer) {
    pool.query<{ id: string; user_id: string }>(
      `SELECT s.id,s.user_id FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.account_status='active'`,
      [sha256(bearer)],
    ).then(({ rows }) => {
      if (!rows[0]) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required', requestId: res.locals.requestId } });
      req.userId = rows[0].user_id;
      req.sessionId = rows[0].id;
      next();
    }).catch(next);
    return;
  }

  // Explicit local-only escape hatch for API development; never accepted in production.
  const devUserId = req.get('x-dev-user-id');
  if (process.env.NODE_ENV === 'development' && process.env.AUTH_DEV_BYPASS === 'true' && devUserId) {
    const isDirectLoopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && !req.get('x-forwarded-for');
    if (isDirectLoopback) {
      req.userId = devUserId;
      next();
      return;
    }
  }
  res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required', requestId: res.locals.requestId } });
}
function optionalAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const bearer = parseBearerToken(req.get('authorization'));
  if (bearer) {
    pool.query<{ id: string; user_id: string }>(
      `SELECT s.id,s.user_id FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.account_status='active'`,
      [sha256(bearer)],
    ).then(({ rows }) => {
      if (rows[0]) {
        req.userId = rows[0].user_id;
        req.sessionId = rows[0].id;
      }
      next();
    }).catch(next);
    return;
  }
  const devUserId = req.get('x-dev-user-id');
  if (process.env.NODE_ENV === 'development' && process.env.AUTH_DEV_BYPASS === 'true' && devUserId) {
    const isDirectLoopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && !req.get('x-forwarded-for');
    if (isDirectLoopback) {
      req.userId = devUserId;
    }
  }
  next();
}
class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code = message.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')) { super(message); }
}
async function usersBlockEachOther(userA: string, userB: string, executor: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = pool) {
  const { rows } = await executor.query<{ blocked: boolean }>(
    'SELECT EXISTS(SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)) AS blocked',
    [userA, userB],
  );
  return rows[0]?.blocked === true;
}
const asyncHandler = (handler: (req: AuthenticatedRequest, res: Response) => Promise<void>) =>
  (req: AuthenticatedRequest, res: Response, next: NextFunction) => { void handler(req, res).catch(next); };
function requireRole(role: 'driver' | 'passenger') {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    pool.query<{ allowed: boolean }>('SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role=$2) AS allowed', [req.userId, role])
      .then(({ rows }) => {
        if (!rows[0]) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required', requestId: res.locals.requestId } });
        if (!rows[0].allowed) return res.status(403).json({ error: { code: 'forbidden', message: 'Required role is missing', requestId: res.locals.requestId } });
        next();
      }).catch(next);
  };
}
function requireStaff(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  pool.query<{ allowed: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role IN ('admin','moderator')) AS allowed`, [req.userId],
  ).then(({ rows }) => {
    if (!rows[0]) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required', requestId: res.locals.requestId } });
    if (!rows[0].allowed) return res.status(403).json({ error: { code: 'forbidden', message: 'Staff role is required', requestId: res.locals.requestId } });
    next();
  }).catch(next);
}

// `users.roles` is a denormalised mirror of `user_roles`, but requireRole/requireStaff/requireAdmin
// enforce from `user_roles`. Any client-visible role list must come from the enforced relation,
// otherwise a row written out of band (seed or manual SQL) unlocks portal UI whose API calls then 403.
const ENFORCED_ROLES_SQL = `(SELECT COALESCE(ARRAY_AGG(er.role ORDER BY er.role), ARRAY[]::text[]) FROM user_roles er WHERE er.user_id = users.id)`;

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  pool.query<{ allowed: boolean }>(`SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role='admin') AS allowed`, [req.userId])
    .then(({ rows }) => {
      if (!rows[0]?.allowed) return res.status(403).json({ error: { code: 'forbidden', message: 'Admin role is required', requestId: res.locals.requestId } });
      next();
    }).catch(next);
}

app.use('/api/v1', createPartnerPlatformRouter({
  pool,
  requireAuth: requireAuth as RequestHandler,
  requireAdmin: requireAdmin as RequestHandler,
  ApiError,
}));

const providerTypes = ['public_transit', 'bike', 'ebike', 'scooter', 'moped', 'carsharing', 'taxi', 'carpool', 'on_demand', 'other'];
const sourceTypes = ['gtfs', 'gtfs_rt', 'gbfs', 'gofs', 'rest', 'graphql', 'websocket', 'json', 'csv', 'geojson', 'marshgo'];
const providerColumns = 'id,name,city,country,provider_type,source_type,feed_url,realtime_url,priority,status,health,access,license,update_frequency,coverage,source_ref,commercial_use,attribution_required,last_verified_at,discovery_status,last_checked_at,last_sync_at,last_error,last_report,created_at,updated_at';
function redactMobilitySecretText(value: string | null | undefined) {
  if (!value) return value ?? null;
  return value
    .replace(/\b(Bearer\s+)[^\s,;]+/gi, '$1[redacted]')
    .replace(/([?&][^=&#\s]*(?:token|key|secret|signature|auth)[^=&#\s]*=)[^&#\s]*/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (rawUrl) => {
      try { return `${new URL(rawUrl).origin}/[redacted]`; } catch { return '[redacted-url]'; }
    });
}
function mobilityHost(value: unknown) {
  if (typeof value !== 'string') return null;
  try { return new URL(value).host; } catch { return null; }
}
function publicMobilityProvider(row: Record<string, unknown>) {
  const { feed_url, realtime_url, source_ref, last_error, last_report, ...safe } = row;
  const report = last_report && typeof last_report === 'object' ? last_report as Record<string, unknown> : {};
  const checks = Array.isArray(report.checks) ? report.checks.flatMap((check) => {
    if (!check || typeof check !== 'object') return [];
    const item = check as Record<string, unknown>;
    return [{ name: item.name, ok: item.ok, detail: redactMobilitySecretText(typeof item.detail === 'string' ? item.detail : null) }];
  }) : [];
  return {
    ...safe,
    source_ref: redactMobilitySecretText(typeof source_ref === 'string' ? source_ref : null),
    feed_host: mobilityHost(feed_url),
    realtime_host: mobilityHost(realtime_url),
    last_error: redactMobilitySecretText(typeof last_error === 'string' ? last_error : null),
    last_report: {
      counts: report.counts && typeof report.counts === 'object' ? report.counts : {},
      responseMs: typeof report.responseMs === 'number' ? report.responseMs : null,
      bbox: Array.isArray(report.bbox) ? report.bbox : null,
      checks,
    },
  };
}
async function auditMobility(actorId: string | undefined, action: string, providerId: string, details: Record<string, unknown>) {
  await pool.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,$3,$4,$5)', [actorId, action, 'mobility_provider', providerId, JSON.stringify(details)]);
}

const rentalTypeMap: Record<string, { providerTypes: string[]; assetTypes: MobilityAssetType[] }> = {
  bike: { providerTypes: ['bike', 'ebike'], assetTypes: ['BIKE', 'EBIKE'] },
  scooter: { providerTypes: ['scooter'], assetTypes: ['SCOOTER'] },
  moped: { providerTypes: ['moped'], assetTypes: ['MOPED'] },
  carsharing: { providerTypes: ['carsharing'], assetTypes: ['CARSHARING'] },
};

/** What the client may offer: rental modes backed by healthy GBFS providers and public-transit types backed by healthy GTFS feeds. */
app.get('/api/v1/mobility/availability', requireAuth, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query<{ provider_type: string; source_type: string; city: string; last_report: { counts?: Record<string, number> } }>(
    `SELECT provider_type,source_type,city,last_report FROM mobility_providers WHERE status='enabled' AND health IN ('healthy','degraded') AND commercial_use IS TRUE AND license IS NOT NULL AND source_type IN ('gbfs','gtfs','gtfs_rt','json','geojson')`);
  const { rows: staticBikeRows } = await pool.query<{ city: string; enabled: boolean; integration_status: string; commercial_permissions: string }>(
    `SELECT DISTINCT r.city,mo.enabled,mo.integration_status,mo.commercial_permissions
       FROM rental_locations r JOIN mobility_operators mo ON mo.provider_id=r.provider_id
       JOIN mobility_networks n ON n.network_id=r.network_id
      WHERE r.mode='BICYCLE' AND r.source IN ('OSM','MANUAL') AND r.city IS NOT NULL
        AND mo.enabled IS TRUE AND mo.integration_status IN ('ACTIVE_STATIC','ACTIVE_LIVE')
        AND mo.commercial_permissions IN ('CONFIRMED','ATTRIBUTION_REQUIRED')
        AND n.compatibility_status='CONFIRMED' AND n.return_rule='ANY_NETWORK_LOCATION'
        AND n.return_rule_source='OWNER_ATTESTED' AND r.provider_id=ANY(n.provider_ids)`);
  const searchableBikeCities = [...new Set(staticBikeRows.filter(canOfferStaticBikeEstimate).map((row) => row.city))];
  const modes = Object.entries(rentalTypeMap).map(([mode, config]) => {
    const matching = rows.filter((row) => row.source_type === 'gbfs' && config.providerTypes.includes(row.provider_type));
    const cities = [...new Set([...matching.map((row) => row.city), ...(mode === 'bike' ? searchableBikeCities : [])])].sort();
    return { mode, available: cities.length > 0, cities, ...(mode === 'bike' ? { availability: 'UNKNOWN' as const, bookingAvailable: false } : {}) };
  });
  const transit: Record<string, { available: boolean; cities: string[] }> = {};
  for (const type of ['bus', 'marshrutka', 'tram', 'trolleybus', 'metro', 'train', 'suburban', 'city_train', 'funicular', 'ferry']) {
    const cities = [...new Set(rows.filter((row) => row.provider_type === 'public_transit' && ((row.last_report?.counts?.[`routes_${type}`] ?? 0) > 0 || (row.last_report?.counts?.[`vehicles_${type}`] ?? 0) > 0)).map((row) => row.city))].sort();
    transit[type] = { available: cities.length > 0, cities };
  }
  res.json({ data: { modes, transit } });
}));

/**
 * Providers per transport tile for a search area. Registry → connected (enabled, healthy) → covers the point (source coverage box) → serves the tile.
 * Every tile is always returned (with an empty provider list when nothing serves it) so the client can keep it visible.
 * The tile list and the row→provider selection are in `mobility/transportTileAvailability.ts` so the availability gate is testable without a live feed.
 */
app.get('/api/v1/mobility/providers', optionalAuth, asyncHandler(async (req, res) => {
  const lat = req.query.lat === undefined ? null : Number(req.query.lat), lon = req.query.lon === undefined ? null : Number(req.query.lon);
  if ((lat !== null && (!Number.isFinite(lat) || Math.abs(lat) > 90)) || (lon !== null && (!Number.isFinite(lon) || Math.abs(lon) > 180))) throw new ApiError(400, 'lat and lon must be valid coordinates', 'invalid_coordinate');
  const { rows } = await pool.query<TransportTileProviderRow>(
    `SELECT name,city,provider_type,source_type,last_report FROM mobility_providers WHERE status='enabled' AND health IN ('healthy','degraded') AND commercial_use IS TRUE AND license IS NOT NULL ORDER BY priority,name`);
  const data = transportTileDefinitions.map((tile) => {
    if (tile.id === 'carpool') return { transportType: tile.id, providers: [{ id: 'carpool:MARSHGO', name: 'MARSHGO Community', available: true, cities: [], sources: ['marshgo'], services: [] }] };
    // Only advertise rental providers that have the same confirmed network
    // rules consumed by the journey estimator. Static bicycles are routable as
    // estimates; scooters require a connected GBFS source and return geofence.
    if (tile.id === 'bike') {
      return pool.query<{ provider_id: string; provider_name: string; cities: string[]; enabled: boolean; integration_status: string; commercial_permissions: string }>(
        `SELECT mo.provider_id,mo.provider_name,array_remove(array_agg(DISTINCT r.city),NULL) AS cities,
                mo.enabled,mo.integration_status,mo.commercial_permissions
           FROM rental_locations r
           JOIN mobility_operators mo ON mo.provider_id=r.provider_id
           JOIN mobility_networks n ON n.network_id=r.network_id
          WHERE r.mode='BICYCLE' AND r.source IN ('OSM','MANUAL')
            AND mo.enabled IS TRUE AND mo.integration_status IN ('ACTIVE_STATIC','ACTIVE_LIVE')
            AND mo.commercial_permissions IN ('CONFIRMED','ATTRIBUTION_REQUIRED')
            AND n.compatibility_status='CONFIRMED' AND n.return_rule='ANY_NETWORK_LOCATION'
            AND n.return_rule_source='OWNER_ATTESTED' AND r.provider_id=ANY(n.provider_ids)
            AND ($1::double precision IS NULL OR $2::double precision IS NULL OR ST_DWithin(r.geom::geography,ST_SetSRID(ST_MakePoint($2,$1),4326)::geography,25000))
          GROUP BY mo.provider_id,mo.provider_name ORDER BY mo.provider_name`, [lat, lon],
      ).then(({ rows: bikeRows }) => ({ transportType: tile.id, providers: bikeRows.filter(canOfferStaticBikeEstimate).map((row) => ({
        id: `${tile.id}:${row.provider_id}`, name: row.provider_name, available: true as const,
        cities: row.cities, sources: ['static-bike-network-estimate'], services: ['bike'],
        availabilityStatus: 'UNKNOWN' as const, bookingAvailable: false,
      })) }));
    }
    if (tile.id === 'scooter') {
      return pool.query<{ provider_id: string; provider_name: string; city: string; bbox: [number, number, number, number] | null }>(
        `SELECT DISTINCT mo.provider_id,mo.provider_name,mp.city,mp.last_report->'bbox' AS bbox
           FROM mobility_providers mp
           JOIN mobility_operators mo ON mo.provider_id=mp.operator_id
           JOIN mobility_networks n ON mo.provider_id=ANY(n.provider_ids)
          WHERE mp.provider_type='scooter' AND mp.source_type='gbfs'
            AND mp.status='enabled' AND mp.health IN ('healthy','degraded') AND mp.commercial_use IS TRUE AND mp.license IS NOT NULL
            AND n.compatibility_status='CONFIRMED' AND n.return_rule='FREE_FLOATING_ZONE'
          ORDER BY mo.provider_name,mp.city`,
      ).then(({ rows: scooterRows }) => {
        const entries = new Map<string, { id: string; name: string; available: true; cities: Set<string>; sources: Set<string>; services: Set<string> }>();
        for (const row of scooterRows.filter((item) => lat === null || lon === null || item.city === 'Україна'
          || Boolean(item.bbox && bboxContains(item.bbox, lon, lat)))) {
          const entry = entries.get(row.provider_id) ?? { id: `${tile.id}:${row.provider_id}`, name: row.provider_name,
            available: true as const, cities: new Set<string>(), sources: new Set<string>(), services: new Set<string>() };
          if (row.city) entry.cities.add(row.city);
          entry.sources.add('gbfs'); entry.services.add('scooter'); entries.set(row.provider_id, entry);
        }
        return { transportType: tile.id, providers: [...entries.values()].map((entry) => ({ ...entry,
          cities: [...entry.cities], sources: [...entry.sources], services: [...entry.services] })) };
      });
    }
    const tileProviders = selectTileProviders({ tile, rows, lat, lon });
    return { transportType: tile.id, providers: tileProviders };
  });
  res.json({ data: await Promise.all(data) });
}));

app.get('/api/v1/mobility/regions', optionalAuth, asyncHandler(async (_req, res) => {
  res.json({ regions: getAllRegions() });
}));

app.get('/api/v1/mobility/regional-catalog', optionalAuth, asyncHandler(async (req, res) => {
  const city = typeof req.query.city === 'string' ? req.query.city : undefined;
  const oblast = typeof req.query.oblast === 'string' ? req.query.oblast : undefined;
  const lat = req.query.lat !== undefined && req.query.lat !== '' ? Number(req.query.lat) : undefined;
  const lon = req.query.lon !== undefined && req.query.lon !== '' ? Number(req.query.lon) : undefined;

  let queryTarget = city || oblast;
  if (!queryTarget && lat !== undefined && lon !== undefined && Number.isFinite(lat) && Number.isFinite(lon)) {
    const region = findRegionByCoordinates(lon, lat);
    if (region) queryTarget = region.id;
  }
  const catalog = getTransportCatalogForCity(queryTarget);
  const matchedRegion = queryTarget ? findRegion(queryTarget) : undefined;
  res.json({
    region: matchedRegion ? { id: matchedRegion.id, name: matchedRegion.name, capital: matchedRegion.capital, bbox: matchedRegion.bbox } : null,
    transportModes: catalog,
  });
}));

app.get('/api/v1/mobility/nearby', requireAuth, placeSearchLimiter, asyncHandler(async (req, res) => {
  const mode = typeof req.query.mode === 'string' ? req.query.mode : '';
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  const radiusM = req.query.radiusM === undefined ? 1000 : Number(req.query.radiusM);
  const config = rentalTypeMap[mode];
  if (!config || !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180 || !Number.isFinite(radiusM) || radiusM < 100 || radiusM > 3000) {
    throw new ApiError(400, 'mode, lat, lon and radiusM (100-3000) are required', 'invalid_nearby_query');
  }
  const { rows: providers } = await pool.query<{ id: string; name: string; feed_url: string }>(
    `SELECT id,name,feed_url FROM mobility_providers WHERE status='enabled' AND health='healthy' AND commercial_use IS TRUE AND license IS NOT NULL AND source_type='gbfs' AND provider_type = ANY($1) ORDER BY priority`, [config.providerTypes]);
  const settled = await Promise.allSettled(providers.map(async (provider) => ({ providerId: provider.id, providerName: provider.name, snapshot: await cachedSnapshot(provider.id, provider.feed_url) })));
  const snapshots = settled.flatMap((item) => item.status === 'fulfilled' ? [item.value] : []);
  // A count alone cannot tell an operator which rental feed broke; each failure is named with a redacted reason code.
  const failures = settled.flatMap((item, index) => item.status === 'fulfilled' ? [] : [{
    id: providers[index].id, name: providers[index].name.split(' — ')[0], sourceType: 'gbfs', layer: 'availability', reason: providerFailureReason(item.reason),
  }]);
  const result = selectNearby(snapshots, [lon, lat], radiusM, config.assetTypes);
  res.json({ data: { mode, radiusM, providers: providers.length, failedProviders: failures, failedProviderCount: failures.length, ...result } });
}));

/** Canonical service-operator registry; legacy feed registry remains available at /mobility/providers. */
app.get('/api/v1/mobility/operators', optionalAuth, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT provider_id,provider_name,provider_group,data_source,source_url,integration_status,data_freshness_seconds,
            booking_method,pricing_capability,live_availability_capability,commercial_permissions,attribution_requirements,
            enabled,last_successful_sync,last_sync_error,api_key_configured,
            COALESCE((SELECT count(*) FROM rental_locations rl WHERE rl.provider_id=mo.provider_id),0)::int AS location_count,
            COALESCE((SELECT count(*) FROM rental_locations rl WHERE rl.provider_id=mo.provider_id AND rl.availability='AVAILABLE'
              AND rl.availability_checked_at > now()-interval '5 minutes'),0)::int AS live_available_count
     FROM mobility_operators mo ORDER BY provider_group,provider_name`,
  );
  const kiwi = kiwitaxiStatus(), intui = intuiTravelStatus();
  const data = rows.map((row) => {
    const transferStatus = row.provider_id === 'kiwitaxi' ? kiwi : row.provider_id === 'intui_travel' ? intui : null;
    return transferStatus ? { ...row, integration_status: transferStatus.status, api_key_configured: transferStatus.providerId === 'kiwitaxi' ? Boolean(process.env.KIWITAXI_SECURITY_TOKEN?.trim()) : Boolean(process.env.INTUI_API_LIGHT_CREDENTIALS?.trim()), status_message: transferStatus.message } : { ...row, status_message: null };
  });
  res.json({ data });
}));

app.patch('/api/v1/admin/mobility/operators/:providerId', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const providerId = req.params.providerId;
  const enabled = req.body?.enabled;
  if (!/^[a-z0-9][a-z0-9_-]{1,79}$/.test(providerId) || typeof enabled !== 'boolean') throw new ApiError(400, 'providerId and enabled boolean are required', 'invalid_operator_update');
  const current = await pool.query<{ integration_status: string; enabled: boolean }>('SELECT integration_status,enabled FROM mobility_operators WHERE provider_id=$1', [providerId]);
  if (!current.rows[0]) throw new ApiError(404, 'Mobility operator not found', 'operator_not_found');
  if (enabled && !['ACTIVE_LIVE','ACTIVE_STATIC'].includes(current.rows[0].integration_status)) throw new ApiError(409, 'Only verified live or static operators can be enabled', 'operator_not_ready');
  const { rows } = await pool.query('UPDATE mobility_operators SET enabled=$2,updated_at=now() WHERE provider_id=$1 RETURNING provider_id,provider_name,integration_status,enabled', [providerId, enabled]);
  await auditMobility(req.userId, 'mobility.operator.updated', providerId, { old: { enabled: current.rows[0].enabled }, new: { enabled } });
  res.json({ data: rows[0] });
}));

/** Static points are discoverable here, but only fresh, verified availability is exposed as live. */
app.get('/api/v1/mobility/rental-locations', requireAuth, placeSearchLimiter, asyncHandler(async (req, res) => {
  const box = parseBbox(req.query.bbox, 0.6);
  const modeRaw = typeof req.query.mode === 'string' ? req.query.mode.toUpperCase() : null;
  const mode = modeRaw === 'BIKE' ? 'BICYCLE' : modeRaw;
  const providerId = typeof req.query.provider_id === 'string' ? req.query.provider_id : null;
  const networkId = typeof req.query.network_id === 'string' ? req.query.network_id : null;
  const sourceStatus = typeof req.query.source_status === 'string' ? req.query.source_status : null;
  const limit = req.query.limit === undefined ? 500 : Number(req.query.limit);
  const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
  if (!box || (mode !== null && mode !== 'BICYCLE' && mode !== 'SCOOTER')
    || (providerId !== null && !/^[a-z0-9][a-z0-9_-]{1,79}$/.test(providerId))
    || (networkId !== null && !/^[a-z0-9][a-z0-9_-]{1,99}$/.test(networkId))
    || (sourceStatus !== null && !['LIVE','STATIC','UNKNOWN'].includes(sourceStatus))
    || !Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(offset) || offset < 0 || offset > 100_000) {
    throw new ApiError(400, 'bbox, valid mode/provider/network filters and bounded pagination are required', 'invalid_rental_location_query');
  }
  const { rows } = await pool.query(
    `SELECT r.id,r.provider_id AS "providerId",o.provider_name AS "providerName",r.network_id AS "networkId",r.mode,
            r.rental_model AS "rentalModel",r.source,r.external_id AS "externalId",r.object_type AS "objectType",r.name,
            r.operator_name AS "operatorName",r.network_name AS "networkName",r.brand,r.reference,r.city,r.region,r.address,
            r.opening_hours AS "openingHours",r.access,r.website,r.phone,r.capacity,r.vehicle_types AS "vehicleTypes",
            r.pickup_allowed AS "pickupAllowed",r.dropoff_allowed AS "dropoffAllowed",r.geofence_allows_pickup AS "geofenceAllowsPickup",
            r.geofence_allows_dropoff AS "geofenceAllowsDropoff",r.one_way_return AS "oneWayReturn",
            CASE WHEN r.availability='AVAILABLE' AND r.availability_checked_at > now()-make_interval(secs => greatest(coalesce(n.maximum_snapshot_age_seconds,300),1)) THEN 'AVAILABLE'
                 WHEN r.availability='UNAVAILABLE' AND r.availability_checked_at > now()-make_interval(secs => greatest(coalesce(n.maximum_snapshot_age_seconds,300),1)) THEN 'UNAVAILABLE'
                 ELSE 'UNKNOWN' END AS availability,
            CASE WHEN r.availability_checked_at > now()-make_interval(secs => greatest(coalesce(n.maximum_snapshot_age_seconds,300),1)) THEN r.available_vehicles ELSE NULL END AS "availableVehicles",
            CASE WHEN r.availability_checked_at > now()-make_interval(secs => greatest(coalesce(n.maximum_snapshot_age_seconds,300),1)) THEN r.available_docks ELSE NULL END AS "availableDocks",
            r.availability_checked_at AS "availabilityCheckedAt",r.source_updated_at AS "sourceUpdatedAt",r.source_imported_at AS "sourceImportedAt",
            r.source_quality AS "sourceQuality",ST_X(ST_PointOnSurface(r.geom)::geometry) AS lon,ST_Y(ST_PointOnSurface(r.geom)::geometry) AS lat,
            CASE WHEN r.availability_checked_at IS NOT NULL AND r.availability_checked_at > now()-interval '5 minutes' THEN 'LIVE' WHEN r.source='OSM' OR r.source='MANUAL' THEN 'STATIC' ELSE 'UNKNOWN' END AS "sourceStatus"
     FROM rental_locations r JOIN mobility_operators o ON o.provider_id=r.provider_id
     LEFT JOIN mobility_networks n ON n.network_id=r.network_id
     WHERE ST_Intersects(r.geom,ST_MakeEnvelope($1,$2,$3,$4,4326))
       AND ($5::text IS NULL OR r.mode=$5) AND ($6::text IS NULL OR r.provider_id=$6)
       AND ($7::text IS NULL OR r.network_id=$7)
       AND ($8::text IS NULL OR CASE WHEN r.availability_checked_at IS NOT NULL AND r.availability_checked_at > now()-interval '5 minutes' THEN 'LIVE' WHEN r.source IN ('OSM','MANUAL') THEN 'STATIC' ELSE 'UNKNOWN' END=$8)
     ORDER BY r.provider_id,r.name NULLS LAST LIMIT $9 OFFSET $10`,
    [box[0], box[1], box[2], box[3], mode, providerId, networkId, sourceStatus, limit, offset],
  );
  res.json({ data: rows, meta: { count: rows.length, limit, offset, truncated: rows.length === limit, attribution: '© OpenStreetMap contributors, ODbL 1.0 where source=osm' } });
}));

/** Refuses a rental if operator/network, live stock, return capacity or applicable rules are unknown. */
app.post('/api/v1/mobility/rental-compatibility', requireAuth, placeSearchLimiter, asyncHandler(async (req, res) => {
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'request must be an object', 'invalid_rental_request');
  const value = body as Record<string, unknown>;
  const pickupId = value.pickupLocationId, dropoffId = value.dropoffLocationId, vehicleType = value.vehicleType;
  const parseDate = (raw: unknown) => typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? new Date(raw) : null;
  const departureAt = parseDate(value.departureAt), arrivalAt = parseDate(value.arrivalAt);
  if (typeof pickupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(pickupId) || typeof dropoffId !== 'string' || !/^[0-9a-f-]{36}$/i.test(dropoffId)
    || typeof vehicleType !== 'string' || vehicleType.length < 1 || vehicleType.length > 80 || !departureAt || !arrivalAt || !Number.isFinite(departureAt.getTime()) || !Number.isFinite(arrivalAt.getTime())
    || typeof value.requireVerifiedReturn !== 'undefined' && typeof value.requireVerifiedReturn !== 'boolean') {
    throw new ApiError(400, 'pickup/dropoff IDs, vehicleType and timezone-qualified rental times are required', 'invalid_rental_request');
  }
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT r.id,r.provider_id AS "providerId",r.network_id AS "networkId",r.mode,r.rental_model AS "rentalModel",r.name,
            r.pickup_allowed AS "pickupAllowed",r.dropoff_allowed AS "dropoffAllowed",r.geofence_allows_pickup AS "geofenceAllowsPickup",
            r.geofence_allows_dropoff AS "geofenceAllowsDropoff",r.availability,r.available_vehicles AS "availableVehicles",r.available_docks AS "availableDocks",
            r.vehicle_types AS "vehicleTypes",r.availability_checked_at AS "availabilityCheckedAt",r.opening_hours AS "openingHours",
            n.return_rule AS "returnRule",n.return_rule_source AS "returnRuleSource",n.compatibility_status AS "compatibilityStatus",n.cross_provider_return_confirmed AS "crossProviderReturnConfirmed",
            n.provider_ids AS "providerIds",n.maximum_snapshot_age_seconds AS "maximumSnapshotAgeSeconds"
     FROM rental_locations r LEFT JOIN mobility_networks n ON n.network_id=r.network_id WHERE r.id=ANY($1::uuid[])`,
    [[pickupId, dropoffId]],
  );
  const pickupRow = rows.find((row) => row.id === pickupId), dropoffRow = rows.find((row) => row.id === dropoffId);
  if (!pickupRow || !dropoffRow) throw new ApiError(404, 'Rental location not found');
  const dateValue = (raw: unknown) => raw instanceof Date ? raw : typeof raw === 'string' ? new Date(raw) : null;
  const boolValue = (raw: unknown) => typeof raw === 'boolean' ? raw : null;
  const rentalLocation = (row: Record<string, unknown>): RentalLocation => ({
    id: String(row.id), providerId: String(row.providerId), networkId: typeof row.networkId === 'string' ? row.networkId : null,
    mode: row.mode === 'BICYCLE' || row.mode === 'SCOOTER' ? row.mode : 'BICYCLE',
    rentalModel: ['STATION_BASED','FREE_FLOATING','STAFFED','CONFIRMED_ONE_WAY'].includes(String(row.rentalModel)) ? row.rentalModel as RentalLocation['rentalModel'] : 'UNKNOWN',
    name: typeof row.name === 'string' ? row.name : String(row.id), pickupAllowed: boolValue(row.pickupAllowed), dropoffAllowed: boolValue(row.dropoffAllowed),
    availability: row.availability === 'AVAILABLE' || row.availability === 'UNAVAILABLE' ? row.availability : 'UNKNOWN',
    availableVehicles: typeof row.availableVehicles === 'number' ? row.availableVehicles : null,
    availableDocks: typeof row.availableDocks === 'number' ? row.availableDocks : null,
    vehicleTypes: Array.isArray(row.vehicleTypes) ? row.vehicleTypes.filter((item): item is string => typeof item === 'string') : [],
    availabilityCheckedAt: dateValue(row.availabilityCheckedAt),
    // Staffed opening-hours parsing is intentionally fail-closed until a verified hours evaluator is available.
    openingAtPickup: row.rentalModel === 'STAFFED' ? null : true,
    openingAtDropoff: row.rentalModel === 'STAFFED' ? null : true,
    geofenceAllowsPickup: boolValue(row.geofenceAllowsPickup), geofenceAllowsDropoff: boolValue(row.geofenceAllowsDropoff),
  });
  const pickup = rentalLocation(pickupRow), dropoff = rentalLocation(dropoffRow);
  const firstCheckedAt = pickup.availabilityCheckedAt;
  const networkRule: RentalNetworkRule | null = typeof pickupRow.networkId === 'string' && pickupRow.networkId === dropoffRow.networkId ? {
    networkId: pickupRow.networkId, providerIds: Array.isArray(pickupRow.providerIds) ? pickupRow.providerIds.filter((item): item is string => typeof item === 'string') : [],
    status: pickupRow.compatibilityStatus === 'CONFIRMED' ? 'CONFIRMED' : pickupRow.compatibilityStatus === 'DISABLED' ? 'DISABLED' : 'UNKNOWN',
    returnRule: ['SAME_LOCATION','ANY_NETWORK_LOCATION','FREE_FLOATING_ZONE','ONE_WAY_CONFIRMED'].includes(String(pickupRow.returnRule)) ? pickupRow.returnRule as RentalNetworkRule['returnRule'] : 'UNKNOWN',
    returnRuleSource: ['OWNER_ATTESTED','PROVIDER_API','PROVIDER_DOCUMENTATION'].includes(String(pickupRow.returnRuleSource)) ? pickupRow.returnRuleSource as RentalNetworkRule['returnRuleSource'] : 'UNKNOWN',
    crossProviderReturnConfirmed: pickupRow.crossProviderReturnConfirmed === true,
    maximumSnapshotAgeSeconds: typeof pickupRow.maximumSnapshotAgeSeconds === 'number' ? pickupRow.maximumSnapshotAgeSeconds : null,
  } : null;
  const compatibility = canRent({ pickup, dropoff, vehicleType, departureAt, arrivalAt, networkRule, requireVerifiedReturn: value.requireVerifiedReturn !== false, now: new Date() });
  // The top-level timestamp follows the limiting snapshot so clients can explain the freshness of the decision.
  res.json({ data: { ...compatibility, availabilityCheckedAt: firstCheckedAt?.toISOString() ?? null } });
}));

/** Search only imported provider catalog rows. This does not call partners or imply a live quote/booking. */
app.post('/api/v1/mobility/transfers/search', requireAuth, placeSearchLimiter, asyncHandler(async (req, res) => {
  const value: unknown = req.body;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'request must be an object', 'invalid_transfer_search');
  const body = value as Record<string, unknown>;
  const placeId = (raw: unknown) => typeof raw === 'string' && /^[0-9a-f-]{36}$/i.test(raw);
  const passengerCount = body.passengerCount === undefined ? 1 : Number(body.passengerCount);
  const providerIds = body.providerIds === undefined ? null : Array.isArray(body.providerIds)
    && body.providerIds.length <= 10 && body.providerIds.every((id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{1,79}$/.test(id)) ? body.providerIds as string[] : undefined;
  if (!placeId(body.originPlaceId) || !placeId(body.destinationPlaceId) || body.originPlaceId === body.destinationPlaceId
    || !Number.isInteger(passengerCount) || passengerCount < 1 || passengerCount > 16 || providerIds === undefined) {
    throw new ApiError(400, 'originPlaceId, destinationPlaceId, passengerCount and providerIds are invalid', 'invalid_transfer_search');
  }
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT tr.id AS "offerId",tr.provider_id AS "providerId",o.provider_name AS "providerName",
            a.external_id AS "originExternalId",a.city AS "originCity",b.external_id AS "destinationExternalId",b.city AS "destinationCity",
            tr.vehicle_class AS "vehicleClass",tr.seats,tr.luggage,tr.price_minor AS "priceMinor",tr.currency,tr.price_status AS "priceStatus",
            tr.source_updated_at AS "sourceUpdatedAt",tr.attributes->>'booking_url' AS "bookingUrl"
       FROM transfer_routes tr JOIN mobility_operators o ON o.provider_id=tr.provider_id
       JOIN transfer_places a ON a.id=tr.origin_place_id JOIN transfer_places b ON b.id=tr.destination_place_id
      WHERE tr.origin_place_id=$1 AND tr.destination_place_id=$2 AND ($3::text[] IS NULL OR tr.provider_id=ANY($3::text[]))
        AND (tr.seats IS NULL OR tr.seats >= $4)
      ORDER BY CASE WHEN tr.price_status='DYNAMIC' THEN 0 WHEN tr.price_status='CATALOG' THEN 1 ELSE 2 END,
               tr.price_minor NULLS LAST LIMIT 100`,
    [body.originPlaceId, body.destinationPlaceId, providerIds, passengerCount],
  );
  const offers = rows.map((row) => {
    let bookingUrl: string | null = null;
    if (row.providerId === 'kiwitaxi' && typeof row.bookingUrl === 'string') {
      try { bookingUrl = buildKiwitaxiAffiliateUrl(row.bookingUrl); } catch { bookingUrl = null; }
    }
    const sourceUpdatedAt = row.sourceUpdatedAt instanceof Date ? row.sourceUpdatedAt.toISOString() : typeof row.sourceUpdatedAt === 'string' ? row.sourceUpdatedAt : null;
    return { ...row, sourceUpdatedAt, quoteStatus: row.priceStatus === 'DYNAMIC' ? 'DYNAMIC' : row.priceStatus === 'CATALOG' ? 'CATALOG_ONLY' : 'UNKNOWN', availabilityStatus: 'UNKNOWN', bookingUrl, bookingAvailable: false };
  });
  res.json({ data: offers, providers: [kiwitaxiStatus(), intuiTravelStatus()], meta: { catalogOnly: true, liveQuotes: false, bookingAvailable: false, count: offers.length } });
}));

// ---- Map layers (2D). Everything is loaded per viewport and per layer; the client asks only for layers the user switched on. ----
type LayerProviderRow = { id: string; name: string; city: string; country: string; provider_type: string; source_type: string; feed_url: string; operator_id: string | null; source_version: string | null; last_report: { bbox?: [number, number, number, number]; counts?: Record<string, number> } };
const layerProviders = async (sourceTypes: string[], providerTypes: string[]) => (await pool.query<LayerProviderRow>(
  `SELECT mp.id,COALESCE(mo.provider_name,mp.name) AS name,mp.city,mp.country,mp.provider_type,mp.source_type,mp.feed_url,mp.operator_id,mp.last_report->>'sourceVersion' AS source_version,mp.last_report
     FROM mobility_providers mp LEFT JOIN mobility_operators mo ON mo.provider_id=mp.operator_id
    WHERE mp.status='enabled' AND mp.health IN ('healthy','degraded') AND mp.commercial_use IS TRUE AND mp.license IS NOT NULL AND mp.source_type = ANY($1) AND mp.provider_type = ANY($2) ORDER BY mp.priority,mp.name`, [sourceTypes, providerTypes],
)).rows;
const providerTouches = (row: LayerProviderRow, box: [number, number, number, number]) => row.city === 'Україна' || !row.last_report?.bbox || intersects(box, [row.last_report.bbox[0] - .15, row.last_report.bbox[1] - .1, row.last_report.bbox[2] + .15, row.last_report.bbox[3] + .1]);
/** Map layers can be hundreds of KB of GeoJSON; compress when the client accepts it. Coordinates are rounded to ~1 m. */
const sendLayerJson = (req: express.Request, res: express.Response, payload: unknown) => {
  const body = Buffer.from(JSON.stringify(payload).replace(/(\d+\.\d{5})\d+/g, '$1'));
  res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('cache-control', 'private, max-age=10');
  if (String(req.headers['accept-encoding'] ?? '').includes('gzip')) { res.setHeader('content-encoding', 'gzip'); res.setHeader('vary', 'accept-encoding'); res.end(gzipSync(body)); return; }
  res.end(body);
};
const typesParam = (raw: unknown): LineType[] => (typeof raw === 'string' ? raw.split(',').filter(isLineType) : []);
const vehicleTypesParam = (raw: unknown): RequestedVehicleType[] => (typeof raw === 'string' ? raw.split(',').filter(isRequestedVehicleType) : []);
const layerFetch = <T>(task: Promise<T>, context = { provider: 'unknown', layer: 'unknown' }) => task
  .then((value) => ({ ok: true as const, value }), (error: unknown) => {
    // The client only sees a safe reason code; the server log keeps the redacted detail so an operator can tell provider outage from MARSHGO bug.
    const detail = redactFeedUrls(error instanceof Error ? `${error.name}: ${error.message} cause=${String((error as Error & { cause?: Error }).cause?.name ?? '')} ${(error as Error & { cause?: Error }).cause?.message ?? ''}` : String(error)).slice(0, 300);
    console.log(JSON.stringify({ level: 'warn', event: 'transport.layer.failed', provider: context.provider, layer: context.layer, reason: providerFailureReason(error), detail }));
    return { ok: false as const, reason: providerFailureReason(error) };
  });
const layerContext = (row: { name: string }, layer: string) => ({ provider: row.name.split(' — ')[0], layer });

/** Which layers can show anything right now (from the connected feeds), so the client can grey out the rest. */
app.get('/api/v1/transport/layers', requireAuth, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query<{ provider_type: string; source_type: string; last_report: { counts?: Record<string, number> } }>(
    `SELECT provider_type,source_type,last_report FROM mobility_providers WHERE status='enabled' AND health IN ('healthy','degraded') AND commercial_use IS TRUE AND license IS NOT NULL`);
  const { rows: rentalRows } = await pool.query<{ available: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM rental_locations WHERE mode='BICYCLE' AND source IN ('OSM','MANUAL')) AS available`);
  const lines = new Set<string>(); const micro = new Set<string>(); let stationsAvailable = false;
  for (const row of rows) {
    if (row.provider_type === 'public_transit') for (const [key, count] of Object.entries(row.last_report?.counts ?? {})) { const match = /^(routes|vehicles)_(\w+)$/.exec(key); if (match && count > 0) lines.add(match[2]); }
    else { micro.add(row.provider_type); if ((row.last_report?.counts?.stations ?? 0) > 0) stationsAvailable = true; }
  }
  res.json({ data: buildTransportLayerAvailability({ lines, micro, stationsAvailable, staticBikeLocationsAvailable: rentalRows[0]?.available ?? false }) });
}));

/** Cities are discovered from healthy enabled GTFS providers and their validated coverage, not hardcoded in the client. */
app.get('/api/v1/transport/cities', requireAuth, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query<{ name: string; city: string; source_type: string; license: string | null; source_ref: string | null; last_report: { bbox?: [number, number, number, number]; counts?: Record<string, number> } | null }>(
    `SELECT name,city,source_type,license,source_ref,last_report FROM mobility_providers
      WHERE provider_type='public_transit' AND source_type IN ('gtfs','gtfs_rt','geojson') AND status='enabled' AND health IN ('healthy','degraded') AND commercial_use IS TRUE AND license IS NOT NULL
      ORDER BY priority,name`);
  res.json({ data: buildTransportCities(rows) });
}));

/** Read-only registry exposes audited licensing and discovery state without leaking feed credentials or internal error text. */
app.get('/api/v1/transport/providers', requireAuth, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id,name,city,provider_type AS "providerType",source_type AS "sourceType",access,license,
       commercial_use AS "commercialUse",attribution_required AS "attributionRequired",source_ref AS "sourceRef",
       update_frequency AS "updateFrequency",discovery_status AS "discoveryStatus",health,status,
       last_checked_at AS "lastCheckedAt",last_sync_at AS "lastSyncAt",last_report->'counts' AS counts
     FROM mobility_providers ORDER BY city,priority,name`);
  res.json({ data: rows });
}));

app.get('/api/v1/transport/health', requireAuth, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT name,city,source_type AS "sourceType",discovery_status AS "discoveryStatus",health,status,access,
       last_checked_at AS "lastCheckedAt",last_sync_at AS "lastSyncAt",last_report->'counts' AS counts
     FROM mobility_providers ORDER BY city,priority,name`);
  res.json({ data: rows, checkedAt: new Date().toISOString() });
}));

/** Verified published fares plus explicit dynamic-price requirements; no vendor secret is returned. */
app.get('/api/v1/transport/fares', requireAuth, asyncHandler(async (req, res) => {
  const city = typeof req.query.city === 'string' ? req.query.city.trim().slice(0, 80) : undefined;
  const mode = typeof req.query.mode === 'string' ? req.query.mode.trim().toLocaleLowerCase('uk-UA').slice(0, 40) : undefined;
  res.json({ data: getTransportFareCatalog({ city, mode }), currency: 'UAH', lastVerifiedAt: '2026-10-13' });
}));

/** Official Kyiv metro, city-rail and funicular timetable data; these are static schedules, not realtime predictions. */
app.get('/api/v1/transport/schedules', requireAuth, asyncHandler(async (req, res) => {
  const rawKind = typeof req.query.mode === 'string' ? req.query.mode : '';
  if (!['city_train', 'metro', 'funicular'].includes(rawKind)) throw new ApiError(400, 'mode must be city_train, metro, or funicular', 'invalid_transport_query');
  const station = typeof req.query.station === 'string' ? req.query.station.trim().slice(0, 100) : undefined;
  const { rows } = await pool.query<{ id: string; name: string; feed_url: string; source_ref: string | null }>(
    `SELECT id,name,feed_url,source_ref FROM mobility_providers
      WHERE city='Київ' AND provider_type='public_transit' AND source_type='rest' AND status='enabled' AND health IN ('healthy','degraded') AND commercial_use IS TRUE AND license IS NOT NULL
      ORDER BY priority,name`);
  const result = await loadKyivSchedules(rows, rawKind as KyivScheduleKind, station || undefined);
  sendLayerJson(req, res, result);
}));

const loadRoutes = async (box: [number, number, number, number], types: LineType[] = []) => {
  // Skip feeds that contain none of the requested transport types (e.g. a national rail feed when the user asked for trams).
  const hasTypes = (row: LayerProviderRow) => types.length === 0 || types.some((type) => (row.last_report?.counts?.[`routes_${type}`] ?? 0) > 0);
  const providers = (await layerProviders(['gtfs', 'geojson'], ['public_transit'])).filter((row) => providerTouches(row, box) && hasTypes(row));
  const settled = await Promise.all(providers.map(async (row) => ({ row, layer: 'network', ...(await layerFetch(row.source_type === 'gtfs'
    ? cachedNetwork(row.id, row.feed_url, row.source_version).then((network) => ({ row, network }))
    : (() => { const mode = geoJsonMode(row.name); return mode ? cachedGeoJsonNetwork(row.id, row.feed_url, mode, row.source_version).then((network) => ({ row, network })) : Promise.reject(new Error('Unknown GeoJSON transport mode')); })(), layerContext(row, 'network'))) })));
  return { settled, loaded: settled.flatMap((item) => item.ok ? [item.value] : []) };
};

app.get('/api/v1/transport/routes', requireAuth, asyncHandler(async (req, res) => {
  const box = parseBbox(req.query.bbox); const types = typesParam(req.query.types);
  if (!box || types.length === 0) throw new ApiError(400, 'bbox (west,south,east,north, at most 2 degrees) and types are required', 'invalid_transport_query');
  const { settled, loaded } = await loadRoutes(box, types);
  const features = loaded.flatMap(({ row, network }) => network.routes.filter((route: NetworkRoute) => types.includes(route.type) && routeInBbox(route, box))
    .map((route) => ({ type: 'Feature' as const, properties: { id: `${row.id}:${route.id}`, name: route.name, direction: route.direction, stopCount: route.stopCount, transport: route.type, provider: row.name.split(' — ')[0] }, geometry: { type: 'LineString' as const, coordinates: route.coordinates } })));
  const served = features.slice(0, 600);
  sendLayerJson(req, res, { data: { type: 'FeatureCollection', features: served }, meta: { failedProviders: layerFailures(settled), failedProviderCount: settled.length - loaded.length, truncated: features.length > 600,
    dataQuality: scheduledDataQuality(served.length) } });
}));

app.get('/api/v1/transport/stops', requireAuth, asyncHandler(async (req, res) => {
  const box = parseBbox(req.query.bbox, 0.5); const types = typesParam(req.query.types);
  if (!box || types.length === 0) throw new ApiError(400, 'bbox (west,south,east,north, at most 0.5 degree) and types are required; zoom in to see stops', 'invalid_transport_query');
  const { settled, loaded } = await loadRoutes(box, types);
  const metroStationProviders = types.includes('metro')
    ? (await layerProviders(['geojson'], ['public_transit'])).filter((row) => row.city === 'Київ'
      && row.name.toLocaleLowerCase('uk-UA').includes('метро (станції)') && providerTouches(row, box)) : [];
  const metroStationSettled = await Promise.all(metroStationProviders.map(async (row) => {
    const outcome = await layerFetch(cachedGeoJsonNetwork(row.id, row.feed_url, 'metro').then((network) => ({ row, network })), layerContext(row, 'network'));
    return { row, layer: 'network', ...outcome };
  }));
  const metroStationNetworks = metroStationSettled.flatMap((item) => item.ok ? [item.value] : []);
  const features = loaded.flatMap(({ row, network }) => network.stops.filter((stop) => inBbox(box, stop.lon, stop.lat) && stop.types.some((type) => types.includes(type)))
    .map((stop) => ({ type: 'Feature' as const, properties: { id: `${row.id}:${stop.id}`, name: stop.name, routes: stop.routes.slice(0, 12).join(', '), transports: stop.types.join(','), provider: row.name.split(' — ')[0] }, geometry: { type: 'Point' as const, coordinates: [stop.lon, stop.lat] } })));
  features.push(...metroStationNetworks.flatMap(({ row, network }) => network.stops.filter((stop) => inBbox(box, stop.lon, stop.lat))
    .map((stop) => ({ type: 'Feature' as const, properties: { id: `${row.id}:${stop.id}`, name: stop.name, routes: stop.routes.slice(0, 12).join(', '), transports: 'metro', provider: row.name.split(' — ')[0], station: true }, geometry: { type: 'Point' as const, coordinates: [stop.lon, stop.lat] } }))));
  const served = features.slice(0, 2500);
  const failedOutcomes = layerFailures([...settled, ...metroStationSettled]);
  // Stops come from published timetables and static station feeds, so the label is
  // SCHEDULED; without it a client could not tell a stop dot from live telemetry.
  sendLayerJson(req, res, { data: { type: 'FeatureCollection', features: served }, meta: { failedProviders: failedOutcomes, failedProviderCount: failedOutcomes.length, truncated: features.length > 2500,
    dataQuality: scheduledDataQuality(served.length) } });
}));

/**
 * Compatibility endpoint used by the legacy map UI. Stop IDs emitted by the
 * stop layer are provider-scoped (`providerUuid:gtfsStopId`); predictions are
 * read from that exact provider's schedule and fresh GTFS-Realtime updates.
 */
app.get('/api/v1/transit/stops/:stopId/arrivals', asyncHandler(async (req, res) => {
  const scopedStopId = req.params.stopId;
  const separator = scopedStopId.indexOf(':');
  if (separator < 1 || separator === scopedStopId.length - 1 || scopedStopId.length > 380) {
    throw new ApiError(400, 'stop ID must include its provider scope', 'invalid_stop_id');
  }
  const providerId = scopedStopId.slice(0, separator);
  const stopId = scopedStopId.slice(separator + 1);
  if (!/^[0-9a-f-]{36}$/i.test(providerId) || stopId.length > 255) {
    throw new ApiError(400, 'invalid provider-scoped stop ID', 'invalid_stop_id');
  }
  const latRaw = typeof req.query.lat === 'string' ? req.query.lat.trim() : '';
  const lonRaw = typeof req.query.lon === 'string' ? req.query.lon.trim() : '';
  const lat = Number(latRaw); const lon = Number(lonRaw);
  if (!latRaw || !lonRaw || !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) {
    throw new ApiError(400, 'lat and lon are required', 'invalid_coordinates');
  }
  const requestedLimit = req.query.limit === undefined ? 20 : Number(req.query.limit);
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 50) {
    throw new ApiError(400, 'limit must be between 1 and 50', 'invalid_limit');
  }
  const routeId = typeof req.query.routeId === 'string' ? req.query.routeId.trim() : '';
  const headsign = typeof req.query.headsign === 'string' ? req.query.headsign.trim() : '';
  if (routeId.length > 255 || headsign.length > 255) {
    throw new ApiError(400, 'routeId and headsign must contain at most 255 characters', 'invalid_arrival_filter');
  }

  const { rows } = await pool.query<{ id: string; name: string; city: string; feed_url: string; realtime_url: string | null; source_type: string }>(
    `SELECT id,name,city,feed_url,realtime_url,source_type FROM mobility_providers
      WHERE id=$1 AND provider_type='public_transit' AND access='open' AND status='enabled' AND commercial_use IS TRUE AND license IS NOT NULL
        AND health IN ('healthy','degraded')`, [providerId]);
  const provider = rows[0];
  if (!provider) throw new ApiError(404, 'transit provider is unavailable', 'provider_unavailable');
  if (provider.source_type !== 'gtfs') {
    res.json({ data: { stopId: scopedStopId, lat, lon, arrivals: [] },
      meta: { availability: 'SCHEDULE_UNSUPPORTED', realtimeStatus: 'NOT_CONFIGURED' } });
    return;
  }

  let timetable: Awaited<ReturnType<typeof gtfsSearchWorker.stopArrivals>>;
  try {
    timetable = await gtfsSearchWorker.stopArrivals({ id: provider.id, name: provider.name, city: provider.city,
      feedUrl: provider.feed_url, ...(provider.realtime_url ? { realtimeUrl: provider.realtime_url } : {}) },
    stopId, new Date(), requestedLimit, { ...(routeId ? { routeId } : {}), ...(headsign ? { headsign } : {}) });
  } catch {
    console.error(JSON.stringify({ level: 'warn', event: 'transit.stop_arrivals.schedule_unavailable', providerId }));
    throw new ApiError(503, 'transit schedule is temporarily unavailable', 'schedule_unavailable');
  }
  const arrivals = timetable.arrivals.map((arrival) => {
    const etaMinutes = Math.ceil(arrival.etaSeconds / 60);
    const routeName = arrival.routeName || arrival.routeId;
    const live = arrival.source === 'TRIP_UPDATE';
    return {
      stopId: scopedStopId, routeId: arrival.routeId, routeName, headsign: arrival.headsign, mode: arrival.transportType,
      tripId: arrival.tripId, scheduledArrival: arrival.scheduledArrivalAt.toISOString(),
      predictedArrival: arrival.predictedArrivalAt.toISOString(), arrivalSource: arrival.source,
      confidence: arrival.confidence, ...(arrival.realtimeUpdatedAt ? { realtimeUpdatedAt: arrival.realtimeUpdatedAt.toISOString() } : {}),
      isRealtime: live, etaSeconds: arrival.etaSeconds,
      displayLabel: live ? `${routeName} — орієнтовно ${etaMinutes} хв · GTFS-RT` : `${routeName} — ${etaMinutes} хв за розкладом`,
    };
  });
  const stopKnown = timetable.stopKnown;
  res.json({ data: { stopId: scopedStopId, lat, lon, arrivals },
    meta: { availability: stopKnown ? 'AVAILABLE' : 'STOP_NOT_IN_FEED', scheduleUpdatedAt: timetable.scheduleUpdatedAt.toISOString(),
      realtimeStatus: timetable.realtimeStatus,
      ...(timetable.realtimeUpdatedAt ? { realtimeUpdatedAt: timetable.realtimeUpdatedAt.toISOString() } : {}),
      ...(timetable.realtimeFeedTimestamp ? { realtimeFeedTimestamp: timetable.realtimeFeedTimestamp.toISOString() } : {}) } });
}));

app.get('/api/v1/transport/vehicles', requireAuth, asyncHandler(async (req, res) => {
  const box = parseBbox(req.query.bbox); const types = vehicleTypesParam(req.query.types);
  if (!box || types.length === 0) throw new ApiError(400, 'bbox (west,south,east,north, at most 2 degrees) and types are required', 'invalid_transport_query');
  const realtime = (await layerProviders(['gtfs_rt', 'json'], ['public_transit'])).filter((row) => providerTouches(row, box));
  // National feeds first, municipal last: a city feed's own route IDs win over an umbrella mirror that reuses them.
  const statics = (await layerProviders(['gtfs', 'geojson'], ['public_transit']))
    .filter((row) => providerTouches(row, box))
    .sort((a, b) => (a.city === 'Україна' ? 0 : 1) - (b.city === 'Україна' ? 0 : 1));
  const geoJsonRows = statics.filter((row) => row.source_type === 'geojson' && geoJsonMode(row.name));
  const gtfsRows = statics.filter((row) => !geoJsonRows.includes(row));
  const indexes = await Promise.all(gtfsRows.map(async (row) => ({ row, layer: 'route_index', ...(await layerFetch(cachedGtfsRouteTypes(row.id, row.feed_url, row.source_version), layerContext(row, 'route_index'))) })));
  const names = mergeRouteTypeEntries(indexes.flatMap((item) => item.ok ? [item.value] : []));
  const geoJsonNetworks = await Promise.all(geoJsonRows.map(async (row) => ({ row, layer: 'route_index', ...(await layerFetch(cachedGeoJsonNetwork(row.id, row.feed_url, geoJsonMode(row.name)!, row.source_version), layerContext(row, 'route_index'))) })));
  for (const network of geoJsonNetworks.flatMap((item) => item.ok ? [item.value] : [])) for (const route of network.routes) names.set(route.id.split('|')[0], { name: route.name, type: route.type });
  const settled = await Promise.all(realtime.map(async (row) => ({ row, layer: 'positions', ...(await layerFetch(cachedVehicles(row.id, row.source_type, row.feed_url, names, row.country), layerContext(row, 'positions'))) })));
  const received = settled.flatMap((item) => item.ok ? item.value : []);
  const { vehicles, stale, unclassified } = selectFreshVehicles(received, box, types);
  const served = vehicles.slice(0, 1500);
  const qualities = served.map((vehicle) => vehicleDataQuality(vehicle.timestamp));
  const features = served.map((vehicle, index) => ({ type: 'Feature' as const, properties: { id: vehicle.id, route: vehicle.route, transport: vehicle.type,
    bearing: vehicle.bearing, speed: vehicle.speed, updatedAt: vehicle.timestamp?.toISOString(),
    dataQuality: qualities[index]!.level, positionAgeMs: qualities[index]!.ageMs }, geometry: { type: 'Point' as const, coordinates: [vehicle.lon, vehicle.lat] } }));
  sendLayerJson(req, res, { data: { type: 'FeatureCollection', features }, meta: { failedProviders: layerFailures([...indexes, ...geoJsonNetworks, ...settled]),
    failedProviderCount: [...indexes, ...geoJsonNetworks, ...settled].filter((item) => !item.ok).length,
    providersQueried: { positions: settled.length, routeIndexes: indexes.length + geoJsonNetworks.length },
    filteredStaleVehicles: stale, unclassifiedVehicles: unclassified, truncated: vehicles.length > 1500,
    dataQuality: aggregateDataQuality(qualities) } });
}));

app.get('/api/v1/transport/micromobility', requireAuth, asyncHandler(async (req, res) => {
  const box = parseBbox(req.query.bbox, 0.6);
  const wanted = typeof req.query.types === 'string' ? req.query.types.split(',') : [];
  const assetTypes = new Set<MobilityAssetType>(wanted.flatMap((type): MobilityAssetType[] => type === 'bike' ? ['BIKE', 'EBIKE'] : type === 'scooter' ? ['SCOOTER'] : type === 'carsharing' ? ['CARSHARING'] : []));
  const wantStations = wanted.includes('stations');
  if (!box || (assetTypes.size === 0 && !wantStations)) throw new ApiError(400, 'bbox (at most 0.6 degree) and types (bike, scooter, carsharing, stations) are required', 'invalid_transport_query');
  const providers = (await layerProviders(['gbfs'], ['bike', 'ebike', 'scooter', 'carsharing'])).filter((row) => providerTouches(row, box));
  const settled = await Promise.all(providers.map(async (row) => ({ row, layer: 'availability', ...(await layerFetch(cachedSnapshot(row.id, row.feed_url, row.country).then((snapshot) => ({ row, snapshot })), layerContext(row, 'availability'))) })));
  const features: unknown[] = [];
  let staleAssets = 0;
  for (const item of settled) {
    if (!item.ok) continue;
    const provider = { id: item.value.row.id, name: item.value.row.name, operatorId: item.value.row.operator_id };
    const mapped = buildMicromobilityPointFeatures(provider, item.value.snapshot, { west: box[0], south: box[1], east: box[2], north: box[3] }, assetTypes, { includeStations: wantStations });
    features.push(...mapped);
    const timestamp = item.value.snapshot.lastUpdated;
    const staleAfter = item.value.snapshot.staleAfterSeconds ?? 60;
    if (timestamp === null || timestamp === undefined || Date.now() - timestamp > staleAfter * 1000) staleAssets += item.value.snapshot.assets.length;
  }
  if (assetTypes.has('BIKE') || assetTypes.has('EBIKE')) {
    const { rows: rentals } = await pool.query<Record<string, unknown>>(
      `SELECT r.id,r.provider_id AS "providerId",o.provider_name AS "providerName",r.network_id AS "networkId",r.mode,
              r.rental_model AS "rentalModel",r.source,r.name,r.operator_name AS "operatorName",r.city,r.address,
              r.pickup_allowed AS "pickupAllowed",r.dropoff_allowed AS "dropoffAllowed",r.availability,
              r.availability_checked_at AS "availabilityCheckedAt",r.source_updated_at AS "sourceUpdatedAt",r.source_imported_at AS "sourceImportedAt",
              CASE WHEN r.availability_checked_at IS NOT NULL AND r.availability_checked_at > now()-interval '5 minutes' THEN 'LIVE'
                   WHEN r.source IN ('OSM','MANUAL') THEN 'STATIC' ELSE 'UNKNOWN' END AS "sourceStatus",
              ST_X(ST_PointOnSurface(r.geom)::geometry) AS lon,ST_Y(ST_PointOnSurface(r.geom)::geometry) AS lat
         FROM rental_locations r JOIN mobility_operators o ON o.provider_id=r.provider_id
        WHERE r.mode='BICYCLE' AND (o.enabled=true OR r.source='OSM') AND ST_Intersects(r.geom,ST_MakeEnvelope($1,$2,$3,$4,4326))
        ORDER BY r.provider_id,r.name NULLS LAST LIMIT 3000`, [box[0], box[1], box[2], box[3]],
    );
    for (const row of rentals) { const feature = buildStaticRentalPointFeature(row); if (feature) features.push(feature); }
  }
  sendLayerJson(req, res, { data: { type: 'FeatureCollection', features: features.slice(0, 3000) }, meta: { failedProviders: layerFailures(settled), failedProviderCount: settled.length - settled.filter((item) => item.ok).length, filteredStaleAssets: staleAssets, truncated: features.length > 3000, attribution: 'Zelectra GBFS; © OpenStreetMap contributors, ODbL 1.0 where source=OSM' } });
}));

app.get('/api/v1/transport/micromobility/geofences', requireAuth, asyncHandler(async (req, res) => {
  const box = parseBbox(req.query.bbox, 0.6);
  if (!box) throw new ApiError(400, 'bbox (at most 0.6 degree) is required', 'invalid_transport_query');
  const providers = (await layerProviders(['gbfs'], ['scooter'])).filter((row) => providerTouches(row, box));
  const settled = await Promise.all(providers.map(async (row) => ({ row, layer: 'availability', ...(await layerFetch(cachedSnapshot(row.id, row.feed_url, row.country).then((snapshot) => ({ row, snapshot })), layerContext(row, 'availability'))) })));
  const features = settled.flatMap((item) => item.ok ? buildMicromobilityGeofenceFeatures(
    { id: item.value.row.id, name: item.value.row.name, operatorId: item.value.row.operator_id }, item.value.snapshot,
    { west: box[0], south: box[1], east: box[2], north: box[3] },
  ) : []);
  sendLayerJson(req, res, { data: { type: 'FeatureCollection', features: features.slice(0, 1000) }, meta: { failedProviders: layerFailures(settled), failedProviderCount: settled.length - settled.filter((item) => item.ok).length, truncated: features.length > 1000, attribution: 'Zelectra GBFS; Mobility Database catalog reports CC BY 4.0' } });
}));

app.get('/api/v1/admin/mobility/providers', requireAuth, requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(`SELECT ${providerColumns} FROM mobility_providers ORDER BY city, priority, name`);
  res.json({ data: rows.map((row) => publicMobilityProvider(row)) });
}));

app.post('/api/v1/admin/mobility/providers', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const { name, city, providerType, sourceType, feedUrl, realtimeUrl, priority } = req.body ?? {};
  if (typeof name !== 'string' || name.trim().length < 2 || name.length > 120 || typeof city !== 'string' || city.trim().length < 2 || city.length > 120 ||
      !providerTypes.includes(providerType) || !sourceTypes.includes(sourceType) || typeof feedUrl !== 'string' ||
      (realtimeUrl !== undefined && realtimeUrl !== null && typeof realtimeUrl !== 'string') ||
      (priority !== undefined && (!Number.isInteger(priority) || priority < 1 || priority > 1000))) {
    throw new ApiError(400, 'invalid mobility provider', 'invalid_provider');
  }
  try { await assertPublicHttpsUrl(feedUrl); if (realtimeUrl) await assertPublicHttpsUrl(realtimeUrl); }
  catch (error) { if (error instanceof UnsafeUrlError) throw new ApiError(400, error.message, 'unsafe_url'); throw error; }
  try {
    const { rows } = await pool.query(
      `INSERT INTO mobility_providers(name,city,provider_type,source_type,feed_url,realtime_url,priority,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${providerColumns}`,
      [name.trim(), city.trim(), providerType, sourceType, feedUrl, realtimeUrl || null, priority ?? 100, req.userId],
    );
    await auditMobility(req.userId, 'mobility.provider.created', rows[0].id, { name: rows[0].name, city: rows[0].city, sourceType });
    res.status(201).json({ data: publicMobilityProvider(rows[0]) });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ApiError(409, 'A provider with this name already exists in the city', 'provider_exists');
    throw error;
  }
}));

app.patch('/api/v1/admin/mobility/providers/:id', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new ApiError(400, 'invalid provider id', 'invalid_provider_id');
  const { status, priority } = req.body ?? {};
  if ((status !== undefined && !['enabled', 'disabled', 'paused'].includes(status)) || (priority !== undefined && (!Number.isInteger(priority) || priority < 1 || priority > 1000)) || (status === undefined && priority === undefined)) {
    throw new ApiError(400, 'status or priority is required', 'invalid_provider_update');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT status,priority,health,access,license,commercial_use,last_verified_at,discovery_status FROM mobility_providers WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!current.rows[0]) throw new ApiError(404, 'provider not found', 'provider_not_found');
    if (status === 'enabled' && current.rows[0].access !== 'open') throw new ApiError(409, 'This source needs credentials or a secure endpoint before it can be enabled', 'provider_access_required');
    if (status === 'enabled' && current.rows[0].health === 'offline') throw new ApiError(409, 'Run a successful connection test before enabling an offline provider', 'provider_offline');
    if (status === 'enabled' && (!current.rows[0].license || current.rows[0].commercial_use !== true || !current.rows[0].last_verified_at || !['VALIDATED','ENABLED'].includes(current.rows[0].discovery_status))) throw new ApiError(409, 'Record the source licence and validate commercial-use terms before enabling this provider', 'provider_license_unverified');
    const { rows } = await client.query(`UPDATE mobility_providers SET status=COALESCE($2,status),discovery_status=CASE WHEN $2='enabled' THEN 'ENABLED' ELSE discovery_status END,priority=COALESCE($3,priority),updated_at=now() WHERE id=$1 RETURNING ${providerColumns}`, [req.params.id, status ?? null, priority ?? null]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,$3,$4,$5)',
      [req.userId, 'mobility.provider.updated', 'mobility_provider', req.params.id, JSON.stringify({ old: { status: current.rows[0].status, priority: current.rows[0].priority }, new: { status: rows[0].status, priority: rows[0].priority } })]);
    await client.query('COMMIT');
    res.json({ data: publicMobilityProvider(rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}));

app.delete('/api/v1/admin/mobility/providers/:id', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new ApiError(400, 'invalid provider id', 'invalid_provider_id');
  const { rows } = await pool.query('DELETE FROM mobility_providers WHERE id=$1 RETURNING name,city', [req.params.id]);
  if (!rows[0]) throw new ApiError(404, 'provider not found', 'provider_not_found');
  await auditMobility(req.userId, 'mobility.provider.deleted', req.params.id, { name: rows[0].name, city: rows[0].city });
  res.status(204).end();
}));

app.post('/api/v1/admin/mobility/providers/:id/test', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new ApiError(400, 'invalid provider id', 'invalid_provider_id');
  const found = await pool.query<{ id: string; name: string; source_type: string; feed_url: string; country: string }>('SELECT id,name,source_type,feed_url,country FROM mobility_providers WHERE id=$1', [req.params.id]);
  if (!found.rows[0]) throw new ApiError(404, 'provider not found', 'provider_not_found');
  const report = await testProviderConnection(found.rows[0]);
  const safeReport = {
    health: report.health,
    checks: report.checks.map((check) => ({ ...check, detail: redactMobilitySecretText(check.detail) })),
    counts: report.counts,
    responseMs: report.responseMs,
    ...(report.bbox ? { bbox: report.bbox } : {}),
    ...(report.error ? { error: redactMobilitySecretText(report.error) } : {}),
  };
  const { rows } = await pool.query(
    `UPDATE mobility_providers SET health=$2,last_checked_at=now(),last_sync_at=CASE WHEN $2='healthy' THEN now() ELSE last_sync_at END,last_error=$3,last_report=$4,
       status=CASE WHEN $2='offline' AND status='enabled' THEN 'paused' ELSE status END,updated_at=now() WHERE id=$1 RETURNING ${providerColumns}`,
    [req.params.id, report.health, safeReport.error ?? null, JSON.stringify(safeReport)],
  );
  await auditMobility(req.userId, 'mobility.provider.tested', req.params.id, { health: report.health, error: safeReport.error ?? null });
  res.json({ data: { provider: publicMobilityProvider(rows[0]), report: safeReport } });
}));

app.get('/api/v1/admin/mobility/audit', requireAuth, requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT a.id,a.action,a.entity_id,a.details,a.created_at,u.display_name AS actor FROM audit_events a LEFT JOIN users u ON u.id=a.actor_id
      WHERE a.entity_type='mobility_provider' ORDER BY a.created_at DESC,a.id DESC LIMIT 100`,
  );
  res.json({ data: rows });
}));

app.get('/api/v1/admin/audit', requireAuth, requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT a.id,a.action,a.entity_type,a.entity_id,a.created_at,u.display_name AS actor
       FROM audit_events a LEFT JOIN users u ON u.id=a.actor_id
      WHERE a.entity_type IN ('mobility_provider','organization')
         OR a.action IN ('role.admin.granted_by_config','role.enabled','user.blocked','user.unblocked')
      ORDER BY a.created_at DESC,a.id DESC LIMIT 100`,
  );
  res.json({ data: rows });
}));

app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
app.get('/version', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(getBuildInfo());
});
app.get('/api/v1/version', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ data: getBuildInfo() });
});
app.get('/api/v1/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/metrics', (req, res) => {
  const configuredToken = process.env.METRICS_BEARER_TOKEN;
  const suppliedToken = req.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!configuredToken || !suppliedToken) return res.sendStatus(404);
  const expected = Buffer.from(configuredToken);
  const supplied = Buffer.from(suppliedToken);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return res.sendStatus(404);
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  const eventLoopP95Ms = eventLoopDelay.percentile(95) / 1_000_000;
  const runtimeMetrics = [
    `marshgo_process_uptime_seconds ${process.uptime()}`,
    `marshgo_process_resident_memory_bytes ${memory.rss}`,
    `marshgo_process_heap_used_bytes ${memory.heapUsed}`,
    `marshgo_process_heap_total_bytes ${memory.heapTotal}`,
    `marshgo_process_cpu_user_seconds_total ${cpu.user / 1_000_000}`,
    `marshgo_process_cpu_system_seconds_total ${cpu.system / 1_000_000}`,
    `marshgo_event_loop_delay_p95_ms ${Number.isFinite(eventLoopP95Ms) ? eventLoopP95Ms : 0}`,
    `marshgo_postgres_pool_total ${pool.totalCount}`,
    `marshgo_postgres_pool_idle ${pool.idleCount}`,
    `marshgo_postgres_pool_waiting ${pool.waitingCount}`,
  ].join('\n') + '\n';
  res.type('text/plain; version=0.0.4; charset=utf-8').send(smartCache.toPrometheus() + routingMetricsPrometheus() + runtimeMetrics);
});
app.get('/readyz', asyncHandler(async (_req, res) => {
  await pool.query('SELECT 1');
  const redisReady = !process.env.REDIS_URL || realtimeRedis?.isReady === true;
  // A geocoder outage disables place autocomplete, not routing or bookings, so
  // it is reported always but only fails readiness when the deployment declares
  // the geocoder required (otherwise a provider incident would restart the API).
  const geocoder = await probeGeocoder();
  const geocoderRequired = process.env.GEOCODER_READY_REQUIRED === 'true';
  const geocoderReady = isGeocoderReady(geocoderRequired, geocoder.state);
  const ready = redisReady && geocoderReady;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'degraded',
    database: 'connected',
    realtime: redisReady ? 'connected' : 'disconnected',
    geocoder: geocoder.state,
    geocoderCheckedAt: geocoder.checkedAt,
    ...(geocoderRequired ? { geocoderRequired: true } : {}),
  });
}));

app.get('/api/v1/admin/ops/realtime', requireAuth, requireStaff, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query<{
    pending_count: string;
    retrying_count: string;
    max_attempt_count: number;
    oldest_pending_seconds: number | null;
    oldest_locked_seconds: number | null;
    last_published_at: Date | null;
  }>(
    `SELECT count(*) FILTER (WHERE published_at IS NULL)::text AS pending_count,
       count(*) FILTER (WHERE published_at IS NULL AND attempt_count>0)::text AS retrying_count,
       COALESCE(max(attempt_count) FILTER (WHERE published_at IS NULL),0)::int AS max_attempt_count,
       EXTRACT(EPOCH FROM (now()-min(created_at) FILTER (WHERE published_at IS NULL)))::int AS oldest_pending_seconds,
       EXTRACT(EPOCH FROM (now()-(min(locked_until) FILTER (WHERE published_at IS NULL AND locked_until>now())-interval '30 seconds')))::int AS oldest_locked_seconds,
       max(published_at) AS last_published_at
     FROM realtime_outbox`,
  );
  res.json({ data: {
    ...rows[0],
    pending_count: Number(rows[0].pending_count),
    retrying_count: Number(rows[0].retrying_count),
    redis: process.env.REDIS_URL ? (realtimeRedis?.isReady ? 'connected' : 'disconnected') : 'single_process_development',
  } });
}));

app.get('/api/v1/notifications', requireAuth, asyncHandler(async (req, res) => {
  const rawLimit = req.query.limit === undefined ? 30 : Number(req.query.limit);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) throw new ApiError(400, 'limit must be an integer from 1 to 50');
  let cursor: { createdAt: string; id: string } | null = null;
  if (typeof req.query.cursor === 'string') {
    try {
      const decoded = Buffer.from(req.query.cursor, 'base64url').toString('utf8');
      const separator = decoded.lastIndexOf('|');
      const createdAt = decoded.slice(0, separator);
      const id = decoded.slice(separator + 1);
      if (separator < 1 || !Number.isFinite(new Date(createdAt).getTime())
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new Error('invalid cursor');
      cursor = { createdAt, id };
    } catch { throw new ApiError(400, 'cursor is invalid'); }
  }
  const [page, unread] = await Promise.all([
    pool.query<{ id: string; event_type: string; title: string; body: string; payload: Record<string, unknown>; created_at: Date; read_at: Date | null }>(
      `SELECT id,event_type,title,body,payload,created_at,read_at FROM user_notifications
        WHERE user_id=$1 AND expires_at>now() AND ($2::timestamptz IS NULL OR (created_at,id)<($2::timestamptz,$3::uuid))
        ORDER BY created_at DESC,id DESC LIMIT $4`, [req.userId, cursor?.createdAt ?? null, cursor?.id ?? null, rawLimit + 1],
    ),
    pool.query<{ unread_count: string }>('SELECT count(*)::text AS unread_count FROM user_notifications WHERE user_id=$1 AND read_at IS NULL AND expires_at>now()', [req.userId]),
  ]);
  const hasMore = page.rows.length > rawLimit;
  const items = page.rows.slice(0, rawLimit);
  const last = items.at(-1);
  res.json({ data: {
    items,
    nextCursor: hasMore && last ? Buffer.from(`${new Date(last.created_at).toISOString()}|${last.id}`).toString('base64url') : null,
    unreadCount: Number(unread.rows[0]?.unread_count ?? 0),
  } });
}));

app.post('/api/v1/notifications/read-all', requireAuth, asyncHandler(async (req, res) => {
  const result = await pool.query(
    'UPDATE user_notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL AND expires_at>now()', [req.userId],
  );
  res.json({ data: { updated: result.rowCount ?? 0 } });
}));

app.post('/api/v1/notifications/:id/read', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    throw new ApiError(400, 'invalid notification ID');
  }
  const { rows } = await pool.query<{ id: string; read_at: Date }>(
    'UPDATE user_notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND user_id=$2 AND expires_at>now() RETURNING id,read_at',
    [req.params.id, req.userId],
  );
  if (!rows[0]) throw new ApiError(404, 'notification not found');
  res.json({ data: rows[0] });
}));

app.post('/api/v1/routing/route', requireAuth, asyncHandler(async (req, res) => {
  const { origin, destination } = req.body ?? {};
  const isPoint = (point: unknown) => Array.isArray(point) && point.length === 2 && point.every((value) => typeof value === 'number' && Number.isFinite(value));
  if (!isPoint(origin) || !isPoint(destination) || Math.abs(origin[0]) > 180 || Math.abs(origin[1]) > 90 || Math.abs(destination[0]) > 180 || Math.abs(destination[1]) > 90) {
    throw new ApiError(400, 'origin and destination must be WGS84 coordinate pairs');
  }
  try {
    res.json({ data: await getRoadRoute(origin as [number, number], destination as [number, number]) });
  } catch (error) {
    if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, 'routing_unavailable');
    throw error;
  }
}));

// Compressed canonical v1 contract. Keep /routing/route as a legacy compatibility boundary.
app.post('/api/v1/routing/calculate', requireAuth, asyncHandler(async (req, res) => {
  const parsed = routeRequestSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'Route request does not match the v1 schema', 'ROUTING_INVALID_REQUEST');
  try { res.json({ data: await calculateCanonicalRoute(parsed.data) }); }
  catch (error) {
    if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, error.detail.code);
    throw error;
  }
}));

// Nearest projections retain every segment occurrence; legacy progress is inferred only on simple open routes.
const navigationCorridorSql = `
  WITH segments AS MATERIALIZED (
    SELECT path[1] AS ordinal,geom,
      ST_LineLocatePoint(geom,s.current_location::geometry) AS driver_fraction,
      ST_LineLocatePoint(geom,d.origin::geometry) AS pickup_fraction,
      ST_LineLocatePoint(geom,d.destination::geometry) AS dropoff_fraction,
      ST_Distance(geom::geography,s.current_location) AS driver_distance_m,
      ST_Distance(geom::geography,d.origin) AS pickup_distance_m,
      ST_Distance(geom::geography,d.destination) AS dropoff_distance_m
    FROM ST_DumpSegments(s.route) WHERE ST_Length(geom)>0
  ), current_progress AS (
    SELECT ordinal-1+driver_fraction AS position FROM segments
    WHERE (s.progress_status='RELIABLE' AND ordinal=s.progress_ordinal)
       OR (s.progress_status IS NULL AND ST_IsSimple(s.route) AND NOT ST_IsClosed(s.route))
    ORDER BY driver_distance_m,ordinal LIMIT 1
  ), projections AS (
    SELECT *,MIN(pickup_distance_m) OVER () AS nearest_pickup_m,
      MIN(dropoff_distance_m) OVER () AS nearest_dropoff_m FROM segments
  ), pickups AS (
    SELECT p.ordinal-1+p.pickup_fraction AS position,p.pickup_distance_m
    FROM projections p CROSS JOIN current_progress c
    WHERE p.ordinal-1+p.pickup_fraction>c.position
      AND p.pickup_distance_m<=p.nearest_pickup_m+0.001
      AND p.pickup_distance_m<=limits.corridor_m
  ), dropoffs AS (
    SELECT p.ordinal-1+p.dropoff_fraction AS position,p.dropoff_distance_m
    FROM projections p CROSS JOIN current_progress c
    WHERE p.ordinal-1+p.dropoff_fraction>c.position
      AND p.dropoff_distance_m<=p.nearest_dropoff_m+0.001
      AND p.dropoff_distance_m<=limits.corridor_m
  )
  SELECT p.pickup_distance_m,d2.dropoff_distance_m
  FROM pickups p JOIN dropoffs d2 ON d2.position>p.position
  ORDER BY p.pickup_distance_m+d2.dropoff_distance_m,p.position,d2.position LIMIT 1`;

type NavigationMatch = {
  demandId: string; pickupEta: Date; detourDistanceM: number; detourDurationS: number;
  expiresAt: Date; pickupOrdinal: number; dropoffOrdinal: number;
};

async function listNavigationMatches(sessionId: string, driverId: string) {
  const { rows } = await pool.query(
    `SELECT c.id,c.demand_id,c.status,c.detour_distance_m,c.detour_duration_s,c.pickup_eta,c.computed_at,c.expires_at,c.pickup_ordinal,c.dropoff_ordinal,
       d.origin_name,d.destination_name,d.earliest_departure,d.latest_departure,d.passenger_count,d.budget_minor,d.budget_type,d.notes,d.requirements,
       v.make AS vehicle_make,v.model AS vehicle_model
     FROM navigation_match_candidates c
     JOIN navigation_sessions s ON s.id=c.navigation_session_id AND s.driver_id=$2
     JOIN passenger_demands d ON d.id=c.demand_id
     LEFT JOIN vehicles v ON v.id=s.vehicle_id
     WHERE c.navigation_session_id=$1 AND s.state IN ('active','paused') AND c.status NOT IN ('dismissed','expired') AND c.expires_at>now() AND d.status='open'
       AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=s.driver_id) OR (b.blocker_id=s.driver_id AND b.blocked_id=d.passenger_id))
     ORDER BY c.status='driver_interested' DESC,c.detour_duration_s,c.pickup_eta LIMIT 20`, [sessionId, driverId],
  );
  return rows;
}

async function refreshNavigationMatches(sessionId: string, driverId: string) {
  const { rows: sessions } = await pool.query<{
    state: string; opt_in: boolean; vehicle_seat_count: number | null; current_location: [number, number] | null;
    current_location_at: Date | null; location_revision: string | null; destination: [number, number] | null; route_version: number; progress_status: string | null;
  }>(
    `SELECT state,opt_in,vehicle_seat_count,route_version,progress_status,current_location_at::text AS location_revision,
       CASE WHEN current_location IS NULL THEN NULL ELSE ARRAY[ST_X(current_location::geometry),ST_Y(current_location::geometry)] END AS current_location,
       CASE WHEN destination IS NULL THEN NULL ELSE ARRAY[ST_X(destination::geometry),ST_Y(destination::geometry)] END AS destination,
       current_location_at
     FROM navigation_sessions WHERE id=$1 AND driver_id=$2`, [sessionId, driverId],
  );
  const session = sessions[0];
  if (!session) throw new ApiError(404, 'navigation session unavailable');
  if (session.state !== 'active' || !session.opt_in) throw new ApiError(409, 'Pause navigation and opt in before looking for passengers', 'matching_not_enabled');
  if (!session.vehicle_seat_count) throw new ApiError(409, 'A verified active vehicle is required for passenger matching', 'verified_vehicle_required');
  if (!session.destination) throw new ApiError(409, 'Choose a destination so MARSHGO can build the route and look for passengers along it', 'destination_required');
  if (!session.current_location || !session.current_location_at || Date.now() - new Date(session.current_location_at).getTime() > 60_000) {
    throw new ApiError(409, 'A fresh GPS fix is required for route matching', 'location_stale');
  }
  // An ambiguous loop/crossing fix or an off-route fix must not spawn new LIVE candidates.
  // Existing confirmed bookings and prior candidates are preserved untouched.
  if (session.progress_status === 'UNCERTAIN' || session.progress_status === 'OFF_ROUTE') return listNavigationMatches(sessionId, driverId);

  const corridorMeters = Math.max(500, Math.min(10_000, Number(process.env.NAVIGATION_MATCH_CORRIDOR_METERS) || 3_000));
  const maxDetourMeters = Math.max(1_000, Math.min(100_000, Number(process.env.NAVIGATION_MATCH_MAX_DETOUR_METERS) || 25_000));
  const maxDetourSeconds = Math.max(300, Math.min(7_200, Number(process.env.NAVIGATION_MATCH_MAX_DETOUR_SECONDS) || 1_800));
  const { rows: demands } = await pool.query<{
    id: string; origin_name: string; destination_name: string; origin: [number, number]; destination: [number, number];
    earliest_departure: Date; latest_departure: Date; passenger_count: number;
  }>(
    `SELECT d.id,d.origin_name,d.destination_name,
       ARRAY[ST_X(d.origin::geometry),ST_Y(d.origin::geometry)] AS origin,
       ARRAY[ST_X(d.destination::geometry),ST_Y(d.destination::geometry)] AS destination,
       d.earliest_departure,d.latest_departure,d.passenger_count
     FROM passenger_demands d JOIN navigation_sessions s ON s.id=$1
     CROSS JOIN (SELECT $3::float8 AS corridor_m) limits
     CROSS JOIN LATERAL (${navigationCorridorSql}) corridor
     WHERE s.driver_id=$2 AND s.state='active' AND s.opt_in=true AND d.status='open' AND d.passenger_id<>$2
       AND s.current_location_at>now()-interval '60 seconds'
       AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=$2) OR (b.blocker_id=$2 AND b.blocked_id=d.passenger_id))
       AND d.latest_departure>now() AND d.earliest_departure<now()+interval '12 hours'
       AND ST_DWithin(s.route::geography,d.origin,$3)
       AND ST_DWithin(s.route::geography,d.destination,$3)
     ORDER BY d.earliest_departure LIMIT 8`, [sessionId, driverId, corridorMeters],
  );
  if (!demands.length) return [];

  const waypointResult = await pool.query<{
    booking_id: string; candidate_id: string; kind: 'pickup' | 'dropoff'; place_name: string;
    longitude: number; latitude: number; seat_count: number; state: 'scheduled' | 'visited' | 'skipped';
  }>(
    `SELECT w.booking_id,w.candidate_id,w.kind,w.place_name,
       ST_X(w.location::geometry) AS longitude,ST_Y(w.location::geometry) AS latitude,b.seat_count,w.state
       FROM navigation_waypoints w JOIN bookings b ON b.id=w.booking_id
      WHERE w.navigation_session_id=$1 AND b.status IN ('confirmed','boarding','in_progress')
      ORDER BY w.ordinal`, [sessionId],
  );
  const existingStops = waypointResult.rows.filter((stop) => stop.state === 'scheduled').map((stop) => ({
    bookingId: stop.booking_id, candidateId: stop.candidate_id, kind: stop.kind, placeName: stop.place_name,
    coordinates: [Number(stop.longitude), Number(stop.latitude)] as [number, number], seats: Number(stop.seat_count),
  }));
  const onboardSeats = waypointResult.rows.reduce((sum, stop) => {
    if (stop.kind !== 'pickup' || stop.state !== 'visited') return sum;
    const dropoff = waypointResult.rows.find((next) => next.booking_id === stop.booking_id && next.kind === 'dropoff');
    return dropoff && dropoff.state !== 'visited' ? sum + Number(stop.seat_count) : sum;
  }, 0);
  const onboardBookingIds = [...new Set(waypointResult.rows
    .filter((stop) => stop.kind === 'pickup' && stop.state === 'visited'
      && waypointResult.rows.some((next) => next.booking_id === stop.booking_id && next.kind === 'dropoff' && next.state === 'scheduled'))
    .map((stop) => stop.booking_id))];
  if (onboardSeats > Number(session.vehicle_seat_count)) throw new ApiError(409, 'Navigation seat occupancy is inconsistent', 'navigation_capacity_inconsistent');
  const now = Date.now();
  const evaluated = await Promise.all(demands.map(async (demand): Promise<NavigationMatch | null> => {
    try {
      const candidateId = crypto.randomUUID();
      const bookingId = `candidate:${demand.id}`;
      const currentLocation: [number, number] = [Number(session.current_location![0]), Number(session.current_location![1])];
      const destination: [number, number] = [Number(session.destination![0]), Number(session.destination![1])];
      const plan = await optimizeStopInsertion({
        currentLocation, destination, existingStops,
        onboardSeats, onboardBookingIds, vehicleCapacity: Number(session.vehicle_seat_count), now: new Date(now),
        maxDetourMeters, maxDetourSeconds,
        candidate: {
          bookingId, candidateId, seats: Number(demand.passenger_count),
          pickup: { placeName: demand.origin_name, coordinates: [Number(demand.origin[0]), Number(demand.origin[1])] },
          dropoff: { placeName: demand.destination_name, coordinates: [Number(demand.destination[0]), Number(demand.destination[1])] },
          earliestPickupAt: new Date(demand.earliest_departure), latestPickupAt: new Date(demand.latest_departure),
        },
      }, getRoadRouteThroughPoints);
      if (!plan) return null;
      return {
        demandId: demand.id, pickupEta: plan.pickupEta, detourDistanceM: plan.detourDistanceM, detourDurationS: plan.detourDurationS,
        expiresAt: new Date(Math.min(new Date(demand.latest_departure).getTime() + 30 * 60_000, now + 5 * 60_000)),
        pickupOrdinal: plan.pickupOrdinal, dropoffOrdinal: plan.dropoffOrdinal,
      };
    } catch (error) {
      if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, 'routing_unavailable');
      throw error;
    }
  }));
  const matches = evaluated.filter((match): match is NavigationMatch => Boolean(match));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query<{
      state: string; opt_in: boolean; route_version: number; progress_status: string | null; location_fresh: boolean; same_location: boolean;
    }>(
      `SELECT state,opt_in,route_version,progress_status,
         current_location_at>clock_timestamp()-interval '60 seconds' AS location_fresh,
         current_location_at=$3::timestamptz AS same_location
       FROM navigation_sessions WHERE id=$1 AND driver_id=$2 FOR UPDATE`, [sessionId, driverId, session.location_revision],
    );
    if (!current.rows[0] || current.rows[0].state !== 'active' || !current.rows[0].opt_in || Number(current.rows[0].route_version) !== Number(session.route_version)
      || current.rows[0].progress_status !== session.progress_status || !current.rows[0].location_fresh || !current.rows[0].same_location) {
      throw new ApiError(409, 'Navigation session changed during matching; refresh candidates', 'navigation_session_changed');
    }
    await client.query(
      `UPDATE navigation_match_candidates SET status='expired' WHERE navigation_session_id=$1 AND status='suggested' AND expires_at<=now()`, [sessionId],
    );
    for (const match of matches) {
      await client.query(
        `INSERT INTO navigation_match_candidates(navigation_session_id,demand_id,route_version,detour_distance_m,detour_duration_s,pickup_eta,expires_at,pickup_ordinal,dropoff_ordinal)
         SELECT $1,d.id,$3,$4,$5,$6,$7,$8,$9 FROM passenger_demands d WHERE d.id=$2 AND d.status='open' AND d.latest_departure>now()
         ON CONFLICT(navigation_session_id,demand_id) DO UPDATE SET route_version=EXCLUDED.route_version,
           detour_distance_m=EXCLUDED.detour_distance_m,detour_duration_s=EXCLUDED.detour_duration_s,pickup_eta=EXCLUDED.pickup_eta,
           computed_at=now(),expires_at=EXCLUDED.expires_at,pickup_ordinal=EXCLUDED.pickup_ordinal,dropoff_ordinal=EXCLUDED.dropoff_ordinal
         WHERE navigation_match_candidates.status IN ('suggested','expired')`,
        [sessionId, match.demandId, session.route_version, match.detourDistanceM, match.detourDurationS, match.pickupEta.toISOString(), match.expiresAt.toISOString(), match.pickupOrdinal, match.dropoffOrdinal],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  return listNavigationMatches(sessionId, driverId);
}

// Foreground navigation stores only the driver's latest location. It is private to the
// authenticated driver and removed when the session ends. Matching starts opt-in only.
app.post('/api/v1/navigation/sessions', requireAuth, asyncHandler(async (req, res) => {
  const { origin, destination, destinationName } = req.body ?? {};
  const pointValid = (point: unknown) => Array.isArray(point) && point.length === 2 &&
    point.every((value) => typeof value === 'number' && Number.isFinite(value)) &&
    Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90;
  // Navigation is for everyone; only passenger matching needs a verified vehicle (enforced below). Navigation may start without a destination ("just drive"); the road route, and with it passenger matching, starts once one is chosen.
  const freeDrive = destination === undefined || destination === null;
  if (!pointValid(origin)) throw new ApiError(400, 'A GPS origin is required');
  if (!freeDrive) {
    if (!pointValid(destination)) throw new ApiError(400, 'Destination must be a [longitude, latitude] pair inside WGS84 bounds', 'invalid_destination');
    if (typeof destinationName !== 'string' || destinationName.trim().length < 1) throw new ApiError(400, 'A destination name is required with its coordinates', 'destination_name_required');
    if (destinationName.trim().length > MAX_PLACE_NAME_LENGTH) throw new ApiError(400, `Destination name must contain at most ${MAX_PLACE_NAME_LENGTH} characters`, 'destination_name_too_long');
  }
  let route: Awaited<ReturnType<typeof getRoadRoute>> | null = null;
  if (!freeDrive) {
    try { route = await getRoadRoute(origin as [number, number], destination as [number, number]); }
    catch (error) {
      if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, 'routing_unavailable');
      throw error;
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.userId]);
    const active = await client.query('SELECT id FROM navigation_sessions WHERE driver_id=$1 AND state IN (\'active\',\'paused\')', [req.userId]);
    if (active.rows[0]) throw new ApiError(409, 'End the existing navigation session before starting another', 'navigation_already_active');
    const verifiedVehicle = await client.query<{ id: string; seat_count: number }>(
      `SELECT id,seat_count FROM vehicles WHERE owner_id=$1 AND is_active=true AND trust_level>=1 AND archived_at IS NULL
       ORDER BY created_at DESC LIMIT 1 FOR SHARE`, [req.userId],
    );
    const matchingVehicle = verifiedVehicle.rows[0];
    const { rows } = await client.query(
      `INSERT INTO navigation_sessions(driver_id,vehicle_id,vehicle_seat_count,destination_name,destination,route,route_distance_m,route_duration_s,maneuvers)
       VALUES($1,$2,$3,$4,CASE WHEN $5::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($5,$6),4326)::geography END,
         CASE WHEN $7::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($7),4326) END,$8,$9,$10::jsonb)
       RETURNING id,state,destination_name,route_distance_m,route_duration_s,route_version,opt_in,started_at,vehicle_id,vehicle_seat_count,(vehicle_id IS NOT NULL) AS matching_vehicle_available,maneuvers,
         progress_status,progress_ordinal,progress_fraction,last_reliable_fix_at`,
      [req.userId, matchingVehicle?.id ?? null, matchingVehicle ? Number(matchingVehicle.seat_count) : null, freeDrive ? null : destinationName.trim(), freeDrive ? null : destination[0], freeDrive ? null : destination[1],
        route ? JSON.stringify({ type: 'LineString', coordinates: route.geometry }) : null, route ? Math.round(route.distanceMeters) : null, route ? Math.round(route.durationSeconds) : null, JSON.stringify(route?.maneuvers ?? [])],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'navigation.started', 'navigation_session', rows[0].id]);
    await client.query('COMMIT');
    res.status(201).json({ data: { ...rows[0], route: route?.geometry ?? null, current_location: origin, current_location_accuracy_m: null, current_location_at: null } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/api/v1/navigation/sessions/active', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id,state,destination_name,route_distance_m,route_duration_s,route_version,opt_in,started_at,ended_at,vehicle_id,vehicle_seat_count,(vehicle_id IS NOT NULL) AS matching_vehicle_available,
       ST_AsGeoJSON(route)::json->'coordinates' AS route,maneuvers,
       CASE WHEN current_location IS NULL THEN NULL ELSE json_build_array(ST_X(current_location::geometry),ST_Y(current_location::geometry)) END AS current_location,
       current_location_accuracy_m,current_location_at,
       progress_status,progress_ordinal,progress_fraction,last_reliable_fix_at
     FROM navigation_sessions WHERE driver_id=$1 AND state IN ('active','paused') LIMIT 1`, [req.userId],
  );
  res.json({ data: rows[0] ?? null });
}));

app.patch('/api/v1/navigation/sessions/:id/matching', requireAuth, asyncHandler(async (req, res) => {
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') throw new ApiError(400, 'enabled must be a boolean');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ state: string; vehicle_id: string | null; vehicle_seat_count: number | null }>(
      `SELECT state,vehicle_id,vehicle_seat_count FROM navigation_sessions WHERE id=$1 AND driver_id=$2 FOR UPDATE`, [req.params.id, req.userId],
    );
    const session = rows[0];
    if (!session || !['active','paused'].includes(session.state)) throw new ApiError(404, 'navigation session unavailable');
    if (enabled && (!session.vehicle_id || !session.vehicle_seat_count)) throw new ApiError(409, 'A verified active vehicle is required before passenger matching can be enabled', 'verified_vehicle_required');
    await client.query('UPDATE navigation_sessions SET opt_in=$3,last_activity_at=now() WHERE id=$1 AND driver_id=$2', [req.params.id, req.userId, enabled]);
    if (!enabled) await client.query(
      `UPDATE navigation_match_candidates SET status='expired' WHERE navigation_session_id=$1 AND status IN ('suggested','driver_interested','passenger_confirmed')`, [req.params.id],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)',
      [req.userId, enabled ? 'navigation.matching.enabled' : 'navigation.matching.disabled', 'navigation_session', req.params.id]);
    await client.query('COMMIT');
    res.json({ data: { id: req.params.id, enabled, default: false } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/navigation/sessions/:id/pause', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE navigation_sessions SET state='paused',last_activity_at=now() WHERE id=$1 AND driver_id=$2 AND state='active'
     RETURNING id,state,opt_in,current_location_at`, [req.params.id, req.userId],
  );
  if (!rows[0]) throw new ApiError(409, 'Only active navigation can be paused');
  res.json({ data: rows[0] });
}));

app.post('/api/v1/navigation/sessions/:id/resume', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE navigation_sessions SET state='active',last_activity_at=now() WHERE id=$1 AND driver_id=$2 AND state='paused'
     RETURNING id,state,opt_in,current_location_at`, [req.params.id, req.userId],
  );
  if (!rows[0]) throw new ApiError(409, 'Only a paused navigation session can be resumed');
  res.json({ data: rows[0] });
}));

app.put('/api/v1/navigation/sessions/:id/destination', requireAuth, asyncHandler(async (req, res) => {
  const { destination, destinationName } = req.body ?? {};
  const valid = Array.isArray(destination) && destination.length === 2 && destination.every((v) => typeof v === 'number' && Number.isFinite(v)) && Math.abs(destination[0]) <= 180 && Math.abs(destination[1]) <= 90;
  if (!valid || typeof destinationName !== 'string' || destinationName.trim().length < 1 || destinationName.trim().length > MAX_PLACE_NAME_LENGTH) throw new ApiError(400, 'Destination coordinates and name are required');
  const { rows } = await pool.query<{ state: string; route_version: number; current_location_at: Date | null; current_lon: number | null; current_lat: number | null }>(
    `SELECT state,route_version,current_location_at,
       CASE WHEN current_location IS NULL THEN NULL ELSE ST_X(current_location::geometry) END AS current_lon,
       CASE WHEN current_location IS NULL THEN NULL ELSE ST_Y(current_location::geometry) END AS current_lat
     FROM navigation_sessions WHERE id=$1 AND driver_id=$2`, [req.params.id, req.userId],
  );
  const snapshot = rows[0];
  if (!snapshot || snapshot.state !== 'active') throw new ApiError(409, 'Only an active owned navigation session can get a destination', 'NAVIGATION_STATE_CONFLICT');
  if (!snapshot.current_location_at || snapshot.current_lon === null || snapshot.current_lat === null || Date.now() - new Date(snapshot.current_location_at).getTime() > 90_000) throw new ApiError(409, 'A fresh GPS fix is required to build the route', 'GPS_STALE');
  let route: Awaited<ReturnType<typeof getRoadRoute>>;
  try { route = await getRoadRoute([snapshot.current_lon, snapshot.current_lat], destination as [number, number]); }
  catch (error) {
    if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, error.detail.code);
    throw error;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE navigation_sessions SET destination_name=$3,destination=ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,route=ST_SetSRID(ST_GeomFromGeoJSON($6),4326),
         route_distance_m=$7,route_duration_s=$8,route_version=route_version+1,last_activity_at=now(),maneuvers=$10::jsonb,
         progress_ordinal=NULL,progress_offset_m=NULL,progress_cumulative_m=NULL,progress_fraction=NULL,
         progress_status=NULL,progress_uncertainty_m=NULL,last_reliable_fix_at=NULL
       WHERE id=$1 AND driver_id=$2 AND state='active' AND route_version=$9
       RETURNING id,state,destination_name,route_distance_m,route_duration_s,route_version,opt_in,started_at,ended_at,
         vehicle_id,vehicle_seat_count,(vehicle_id IS NOT NULL) AS matching_vehicle_available,
         ST_AsGeoJSON(route)::json->'coordinates' AS route,maneuvers,
         json_build_array(ST_X(current_location::geometry),ST_Y(current_location::geometry)) AS current_location,
         current_location_accuracy_m,current_location_at,
         progress_status,progress_ordinal,progress_fraction,last_reliable_fix_at`,
      [req.params.id, req.userId, destinationName.trim(), destination[0], destination[1], JSON.stringify({ type: 'LineString', coordinates: route.geometry }), Math.round(route.distanceMeters), Math.round(route.durationSeconds), snapshot.route_version, JSON.stringify(route.maneuvers ?? [])],
    );
    if (!updated.rows[0]) throw new ApiError(409, 'Navigation changed; retry', 'NAVIGATION_STATE_CONFLICT');
    await client.query(`UPDATE navigation_match_candidates SET status='expired' WHERE navigation_session_id=$1 AND status IN ('suggested','driver_interested','passenger_confirmed')`, [req.params.id]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'navigation.destination_set', 'navigation_session', req.params.id]);
    await client.query('COMMIT');
    res.json({ data: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/navigation/sessions/:id/reroute', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query<{
    state: string; route_version: number; current_location_at: Date | null; current_lon: number | null; current_lat: number | null;
    destination_lon: number; destination_lat: number; destination_name: string; opt_in: boolean;
  }>(
    `SELECT state,route_version,current_location_at,
       CASE WHEN current_location IS NULL THEN NULL ELSE ST_X(current_location::geometry) END AS current_lon,
       CASE WHEN current_location IS NULL THEN NULL ELSE ST_Y(current_location::geometry) END AS current_lat,
       ST_X(destination::geometry) AS destination_lon,ST_Y(destination::geometry) AS destination_lat,destination_name,opt_in
     FROM navigation_sessions WHERE id=$1 AND driver_id=$2`, [req.params.id, req.userId],
  );
  const snapshot = rows[0];
  if (!snapshot || snapshot.state !== 'active') throw new ApiError(409, 'Only an active owned navigation session can be rerouted', 'NAVIGATION_STATE_CONFLICT');
  if (!snapshot.current_location_at || snapshot.current_lon === null || snapshot.current_lat === null || Date.now() - new Date(snapshot.current_location_at).getTime() > 90_000) {
    throw new ApiError(409, 'A fresh GPS fix is required to reroute', 'GPS_STALE');
  }
  let route: Awaited<ReturnType<typeof getRoadRoute>>;
  try { route = await getRoadRoute([snapshot.current_lon, snapshot.current_lat], [snapshot.destination_lon, snapshot.destination_lat]); }
  catch (error) {
    if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, error.detail.code);
    throw error;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE navigation_sessions SET route=ST_SetSRID(ST_GeomFromGeoJSON($4),4326),route_distance_m=$5,route_duration_s=$6,
         route_version=route_version+1,opt_in=false,last_activity_at=now(),maneuvers=$8::jsonb,
         progress_ordinal=NULL,progress_offset_m=NULL,progress_cumulative_m=NULL,progress_fraction=NULL,
         progress_status=NULL,progress_uncertainty_m=NULL,last_reliable_fix_at=NULL
       WHERE id=$1 AND driver_id=$2 AND state='active' AND route_version=$3 AND current_location_at=$7
       RETURNING id,state,destination_name,route_distance_m,route_duration_s,route_version,opt_in,started_at,ended_at,
         vehicle_id,vehicle_seat_count,(vehicle_id IS NOT NULL) AS matching_vehicle_available,
         ST_AsGeoJSON(route)::json->'coordinates' AS route,maneuvers,
         json_build_array(ST_X(current_location::geometry),ST_Y(current_location::geometry)) AS current_location,
         current_location_accuracy_m,current_location_at,
         progress_status,progress_ordinal,progress_fraction,last_reliable_fix_at`,
      [req.params.id, req.userId, snapshot.route_version, JSON.stringify({ type: 'LineString', coordinates: route.geometry }), Math.round(route.distanceMeters), Math.round(route.durationSeconds), snapshot.current_location_at, JSON.stringify(route.maneuvers ?? [])],
    );
    if (!updated.rows[0]) throw new ApiError(409, 'Navigation changed while rerouting; retry with the latest GPS fix', 'NAVIGATION_STATE_CONFLICT');
    await client.query(`UPDATE navigation_match_candidates SET status='expired' WHERE navigation_session_id=$1 AND status IN ('suggested','driver_interested','passenger_confirmed')`, [req.params.id]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'navigation.rerouted', 'navigation_session', req.params.id]);
    await client.query('COMMIT');
    res.json({ data: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/api/v1/navigation/sessions/:id/matches', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const owned = await pool.query('SELECT id FROM navigation_sessions WHERE id=$1 AND driver_id=$2', [req.params.id, req.userId]);
  if (!owned.rows[0]) throw new ApiError(404, 'navigation session unavailable');
  res.json({ data: await listNavigationMatches(req.params.id, req.userId!) });
}));

app.post('/api/v1/navigation/sessions/:id/matches/refresh', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  res.json({ data: await refreshNavigationMatches(req.params.id, req.userId!) });
}));

app.post('/api/v1/navigation/sessions/:id/matches/:candidateId/interest', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; demand_id: string; passenger_id: string; status: string; pickup_eta: Date; detour_distance_m: number; detour_duration_s: number }>(
      `UPDATE navigation_match_candidates c SET status='driver_interested'
       FROM navigation_sessions s,passenger_demands d
       WHERE c.id=$1 AND c.navigation_session_id=$2 AND s.id=c.navigation_session_id AND s.driver_id=$3
         AND s.state='paused' AND s.opt_in=true AND s.current_location_at>now()-interval '2 minutes'
         AND d.id=c.demand_id AND d.status='open' AND c.status='suggested' AND c.expires_at>now()
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=s.driver_id) OR (b.blocker_id=s.driver_id AND b.blocked_id=d.passenger_id))
       RETURNING c.id,c.demand_id,d.passenger_id,c.status,c.pickup_eta,c.detour_distance_m,c.detour_duration_s`,
      [req.params.candidateId, req.params.id, req.userId],
    );
    const candidate = rows[0];
    if (!candidate) throw new ApiError(409, 'Candidate expired or unavailable. Pause the car and refresh matches.', 'candidate_unavailable');
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)',
      [req.userId, 'navigation.match.driver_interested', 'navigation_match', candidate.id]);
    await insertRealtimeOutbox(client, 'navigation.match.driver-interested', `navigation.match.driver-interested:${candidate.id}`,
      [candidate.passenger_id], { candidate_id: candidate.id, demand_id: candidate.demand_id, status: candidate.status });
    await client.query('COMMIT');
    res.json({ data: {
      id: candidate.id, demand_id: candidate.demand_id, status: candidate.status, pickup_eta: candidate.pickup_eta,
      detour_distance_m: candidate.detour_distance_m, detour_duration_s: candidate.detour_duration_s,
    } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/api/v1/demands/mine/navigation-matches', requireAuth, requireRole('passenger'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id AS candidate_id,c.demand_id,c.status,c.detour_distance_m,c.detour_duration_s,c.pickup_eta,c.expires_at,
       d.origin_name,d.destination_name,d.earliest_departure,d.latest_departure,d.passenger_count,d.budget_minor,d.budget_type,
       CASE WHEN c.status='passenger_confirmed' THEN u.display_name ELSE NULL END AS driver_name,
       CASE WHEN c.status='passenger_confirmed' THEN v.make ELSE NULL END AS vehicle_make,
       CASE WHEN c.status='passenger_confirmed' THEN v.model ELSE NULL END AS vehicle_model
     FROM navigation_match_candidates c JOIN passenger_demands d ON d.id=c.demand_id
     JOIN navigation_sessions s ON s.id=c.navigation_session_id JOIN users u ON u.id=s.driver_id
     LEFT JOIN vehicles v ON v.id=s.vehicle_id
     WHERE d.passenger_id=$1 AND d.status='open' AND c.status IN ('driver_interested','passenger_confirmed')
       AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=s.driver_id) OR (b.blocker_id=s.driver_id AND b.blocked_id=d.passenger_id))
       AND c.expires_at>now() AND s.state IN ('active','paused')
     ORDER BY c.status='passenger_confirmed' DESC,c.pickup_eta LIMIT 50`, [req.userId],
  );
  res.json({ data: rows });
}));

// S1 corridor prefilter (inverse of refreshNavigationMatches): privacy-safe cards, no GPS/route geometry; S2 stop/walking/capacity feasibility runs later at interest/accept.
app.get('/api/v1/demands/:id/live-drivers', requireAuth, requireRole('passenger'), asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    throw new ApiError(400, 'invalid demand ID', 'invalid_demand_id');
  }
  const { rows: demandRows } = await pool.query<{ id: string; passenger_id: string; status: string }>(
    'SELECT id,passenger_id,status FROM passenger_demands WHERE id=$1', [req.params.id],
  );
  const demand = demandRows[0];
  if (!demand || demand.passenger_id !== req.userId) throw new ApiError(404, 'demand unavailable');
  if (demand.status !== 'open') throw new ApiError(409, 'Only an open demand can search for live drivers', 'demand_not_open');
  const corridorMeters = Math.max(500, Math.min(10_000, Number(process.env.NAVIGATION_MATCH_CORRIDOR_METERS) || 3_000));
  const { rows } = await pool.query<{
    session_id: string; route_version: number; driver_name: string;
    vehicle_make: string | null; vehicle_model: string | null;
    available_seats: number; origin_corridor_m: number; destination_corridor_m: number;
  }>(
    `WITH d AS (
       SELECT id,passenger_id,origin,destination,passenger_count,latest_departure
       FROM passenger_demands WHERE id=$1
    ), occupancy AS (
       SELECT w.navigation_session_id,COALESCE(SUM(b.seat_count),0)::int AS onboard_seats
       FROM navigation_waypoints w JOIN bookings b ON b.id=w.booking_id
       WHERE w.kind='pickup' AND w.state='visited' AND b.status IN ('confirmed','boarding','in_progress')
         AND EXISTS(SELECT 1 FROM navigation_waypoints d2
           WHERE d2.navigation_session_id=w.navigation_session_id AND d2.booking_id=w.booking_id
             AND d2.kind='dropoff' AND d2.state<>'visited')
       GROUP BY w.navigation_session_id
     )
     SELECT s.id AS session_id,s.route_version,u.display_name AS driver_name,
       v.make AS vehicle_make,v.model AS vehicle_model,
       (s.vehicle_seat_count-COALESCE(o.onboard_seats,0))::int AS available_seats,
       ROUND(corridor.pickup_distance_m)::int AS origin_corridor_m,
       ROUND(corridor.dropoff_distance_m)::int AS destination_corridor_m
     FROM d JOIN navigation_sessions s ON s.driver_id<>d.passenger_id
     CROSS JOIN (SELECT $2::float8 AS corridor_m) limits
     CROSS JOIN LATERAL (${navigationCorridorSql}) corridor
     JOIN users u ON u.id=s.driver_id
     LEFT JOIN vehicles v ON v.id=s.vehicle_id
     LEFT JOIN occupancy o ON o.navigation_session_id=s.id
     WHERE d.latest_departure>now()
       AND s.state='active' AND s.opt_in=true AND s.route IS NOT NULL AND s.destination IS NOT NULL
       AND s.current_location IS NOT NULL AND s.vehicle_seat_count>0
       AND s.current_location_at>now()-interval '60 seconds'
       AND s.progress_status IS DISTINCT FROM 'UNCERTAIN'
       AND s.progress_status IS DISTINCT FROM 'OFF_ROUTE'
       AND NOT EXISTS(SELECT 1 FROM user_blocks b
         WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=s.driver_id) OR (b.blocker_id=s.driver_id AND b.blocked_id=d.passenger_id))
       AND ST_DWithin(s.route::geography,d.origin,$2)
       AND ST_DWithin(s.route::geography,d.destination,$2)
       AND (s.vehicle_seat_count-COALESCE(o.onboard_seats,0))>=d.passenger_count
     ORDER BY origin_corridor_m ASC LIMIT 20`, [req.params.id, corridorMeters],
  );
  res.json({ data: rows.map((row) => ({ ...row, match_kind: 'LIVE', confidence: 'GIS_PREFILTER', requires_confirmation: true })) });
}));

app.post('/api/v1/navigation/matches/:candidateId/passenger-confirm', requireAuth, requireRole('passenger'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; demand_id: string; passenger_id: string; driver_id: string; status: string; expires_at: Date }>(
      `SELECT c.id,c.demand_id,d.passenger_id,s.driver_id,c.status,c.expires_at
       FROM navigation_match_candidates c JOIN passenger_demands d ON d.id=c.demand_id
       JOIN navigation_sessions s ON s.id=c.navigation_session_id
       WHERE c.id=$1 AND s.state='paused' AND s.opt_in=true AND s.current_location_at>now()-interval '2 minutes'
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=s.driver_id) OR (b.blocker_id=s.driver_id AND b.blocked_id=d.passenger_id))
         AND d.status='open' FOR UPDATE OF c,d`, [req.params.candidateId],
    );
    const candidate = rows[0];
    if (!candidate || candidate.passenger_id !== req.userId) throw new ApiError(404, 'navigation match unavailable');
    if (candidate.status === 'passenger_confirmed') {
      await client.query('COMMIT');
      res.json({ data: { id: candidate.id, demandId: candidate.demand_id, status: candidate.status }, replayed: true });
      return;
    }
    if (candidate.status !== 'driver_interested' || new Date(candidate.expires_at) <= new Date()) throw new ApiError(409, 'The driver has not expressed current interest in this match');
    await client.query("UPDATE navigation_match_candidates SET status='passenger_confirmed' WHERE id=$1", [candidate.id]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'navigation.match.passenger_confirmed', 'navigation_match', candidate.id]);
    await insertRealtimeOutbox(client, 'navigation.match.passenger-confirmed', `navigation.match.passenger-confirmed:${candidate.id}`,
      [candidate.driver_id], { candidate_id: candidate.id, demand_id: candidate.demand_id, status: 'passenger_confirmed' });
    await client.query('COMMIT');
    res.json({ data: { id: candidate.id, demandId: candidate.demand_id, status: 'passenger_confirmed', nextStep: 'price_negotiation' } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/api/v1/navigation/sessions/:id', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id,state,destination_name,route_distance_m,route_duration_s,route_version,opt_in,started_at,ended_at,vehicle_id,vehicle_seat_count,(vehicle_id IS NOT NULL) AS matching_vehicle_available,
       ST_AsGeoJSON(route)::json->'coordinates' AS route,maneuvers,
       CASE WHEN current_location IS NULL THEN NULL ELSE json_build_array(ST_X(current_location::geometry),ST_Y(current_location::geometry)) END AS current_location,
       current_location_accuracy_m,current_location_at,
       progress_status,progress_ordinal,progress_fraction,last_reliable_fix_at
     FROM navigation_sessions WHERE id=$1 AND driver_id=$2 AND state IN ('active','paused')`, [req.params.id, req.userId],
  );
  if (!rows[0]) throw new ApiError(404, 'navigation session unavailable');
  res.json({ data: rows[0] });
}));

app.post('/api/v1/navigation/sessions/:id/location', requireAuth, asyncHandler(async (req, res) => {
  const { coordinates, accuracyMeters, capturedAt, headingDeg } = req.body ?? {};
  const validPoint = Array.isArray(coordinates) && coordinates.length === 2 && coordinates.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    Math.abs(coordinates[0]) <= 180 && Math.abs(coordinates[1]) <= 90;
  const captured = new Date(capturedAt);
  const now = Date.now();
  if (!validPoint || typeof accuracyMeters !== 'number' || !Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 100 ||
      !Number.isFinite(captured.getTime()) || captured.getTime() < now - 60_000 || captured.getTime() > now + 15_000) {
    throw new ApiError(400, 'GPS point is invalid, inaccurate, stale or has an invalid timestamp', 'invalid_location');
  }
  const heading = typeof headingDeg === 'number' && Number.isFinite(headingDeg) ? ((headingDeg % 360) + 360) % 360 : undefined;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const session = await client.query<{ current_location_at: Date | null; current_location_accuracy_m: number | null; state: string; route_coords: LonLat[] | null; progress_ordinal: number | null; progress_cumulative_m: number | null }>(
      `SELECT state,current_location_at,current_location_accuracy_m,
        CASE WHEN route IS NULL THEN NULL ELSE ST_AsGeoJSON(route)::json->'coordinates' END AS route_coords,
        progress_ordinal,progress_cumulative_m
       FROM navigation_sessions WHERE id=$1 AND driver_id=$2 FOR UPDATE`, [req.params.id, req.userId],
    );
    const current = session.rows[0];
    if (!current) throw new ApiError(404, 'navigation session unavailable');
    if (current.state !== 'active') throw new ApiError(409, 'navigation session is not active', 'navigation_not_active');
    if (current.current_location_at && captured <= new Date(current.current_location_at)) throw new ApiError(409, 'GPS sample is out of order', 'location_out_of_order');
    if (current.current_location_at) {
      const previous = await client.query<{ distance_m: number; elapsed_s: number }>(
        `SELECT ST_Distance(current_location,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography) AS distance_m,
         EXTRACT(EPOCH FROM ($4::timestamptz-current_location_at)) AS elapsed_s
         FROM navigation_sessions WHERE id=$1`, [req.params.id, coordinates[0], coordinates[1], captured.toISOString()],
      );
      const elapsedS = Math.max(0, Number(previous.rows[0]?.elapsed_s));
      const maxMeters = Math.max(250, elapsedS * 80 + accuracyMeters + Number(current.current_location_accuracy_m ?? 0));
      if (Number(previous.rows[0]?.distance_m) > maxMeters) throw new ApiError(422, 'GPS movement is implausible; navigation paused for safety', 'implausible_location');
    }
    const routeCoords = Array.isArray(current.route_coords) ? (current.route_coords as LonLat[]) : null;
    const previousProgress: PreviousProgress | null = current.progress_ordinal != null && current.progress_cumulative_m != null
      ? { ordinal: current.progress_ordinal, cumulativeM: current.progress_cumulative_m } : null;
    const progress = routeCoords && routeCoords.length >= 2
      ? matchRouteProgress(routeCoords, { coordinates: [coordinates[0], coordinates[1]], accuracyM: accuracyMeters, headingDeg: heading }, previousProgress)
      : null;
    const update = await client.query<{
      on_route: boolean; current_location_at: Date; progress_status: string | null; progress_ordinal: number | null; progress_fraction: number | null;
    }>(
      `UPDATE navigation_sessions SET current_location=ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,
        current_location_accuracy_m=$5,current_location_at=$6,last_activity_at=now(),
        progress_ordinal=CASE WHEN $11='RELIABLE' THEN $7 ELSE progress_ordinal END,
        progress_offset_m=CASE WHEN $11='RELIABLE' THEN $8 ELSE progress_offset_m END,
        progress_cumulative_m=CASE WHEN $11='RELIABLE' THEN $9 ELSE progress_cumulative_m END,
        progress_fraction=CASE WHEN $11='RELIABLE' THEN $10 ELSE progress_fraction END,
        progress_status=$11,progress_uncertainty_m=$12,
        last_reliable_fix_at=CASE WHEN $11='RELIABLE' THEN $6::timestamptz ELSE last_reliable_fix_at END
       WHERE id=$1 AND driver_id=$2
       RETURNING ST_DWithin(route::geography,current_location,500) AS on_route,current_location_at,progress_status,progress_ordinal,progress_fraction`,
      [req.params.id, req.userId, coordinates[0], coordinates[1], accuracyMeters, captured.toISOString(),
        progress?.ordinal ?? null, progress?.offsetM ?? null, progress?.cumulativeM ?? null, progress?.fraction ?? null,
        progress?.status ?? null, progress?.uncertaintyM ?? null],
    );
    const nextStop = await client.query<{ id: string; kind: string; place_name: string; distance_m: number }>(
      `SELECT id,kind,place_name,ST_Distance(location,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography) AS distance_m
         FROM navigation_waypoints WHERE navigation_session_id=$1 AND state='scheduled'
        ORDER BY ordinal LIMIT 1 FOR UPDATE`, [req.params.id, coordinates[0], coordinates[1]],
    );
    const waypointVisited = nextStop.rows[0] && Number(nextStop.rows[0].distance_m) <= Math.max(100, accuracyMeters + 40)
      ? await client.query(`UPDATE navigation_waypoints SET state='visited' WHERE id=$1 AND state='scheduled'`, [nextStop.rows[0].id]) : null;
    await client.query('COMMIT');
    res.json({ data: { accepted: true, onRoute: update.rows[0].on_route ?? true, capturedAt: update.rows[0].current_location_at,
      progressStatus: update.rows[0].progress_status, progressOrdinal: update.rows[0].progress_ordinal, progressFraction: update.rows[0].progress_fraction,
      visitedStop: waypointVisited?.rowCount ? { kind: nextStop.rows[0].kind, placeName: nextStop.rows[0].place_name } : null } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/navigation/sessions/:id/end', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE navigation_sessions SET state='ended',opt_in=false,ended_at=COALESCE(ended_at,now()),destination_name=NULL,destination=NULL,route=NULL,
       current_location=NULL,current_location_accuracy_m=NULL,current_location_at=NULL,
       progress_ordinal=NULL,progress_offset_m=NULL,progress_cumulative_m=NULL,progress_fraction=NULL,
       progress_status=NULL,progress_uncertainty_m=NULL,last_reliable_fix_at=NULL
     WHERE id=$1 AND driver_id=$2 AND state<>'ended' RETURNING id,state,ended_at`, [req.params.id, req.userId],
  );
  if (!rows[0]) {
    const existing = await pool.query('SELECT id FROM navigation_sessions WHERE id=$1 AND driver_id=$2', [req.params.id, req.userId]);
    if (!existing.rows[0]) throw new ApiError(404, 'navigation session unavailable');
    res.json({ data: { id: req.params.id, state: 'ended', replayed: true } });
    return;
  }
  await pool.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'navigation.ended', 'navigation_session', req.params.id]);
  res.json({ data: rows[0] });
}));

async function expireStaleNavigationSessions() {
  await retainNavigationSessions(pool);
}
async function expireStaleProposals() {
  await expireDueProposals(pool, (client, proposal) => insertRealtimeOutbox(
    client,
    'proposal.expired',
    `proposal.expired:${proposal.id}`,
    [proposal.driver_id, proposal.passenger_id],
    { proposal_id: proposal.id, demand_id: proposal.demand_id, status: 'expired' },
  ));
}

async function _grantConfiguredAdmin(client: PoolClient, userId: string, phone: string): Promise<boolean> {
  if (!shouldGrantAdmin(phone)) return false;
  const inserted = await client.query('INSERT INTO user_roles(user_id,role) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, 'admin']);
  await client.query(`UPDATE users SET roles=(SELECT ARRAY(SELECT DISTINCT unnest(roles || ARRAY['admin']::text[]) ORDER BY 1)) WHERE id=$1 AND NOT ('admin' = ANY(roles))`, [userId]);
  if (inserted.rowCount) await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$1)', [userId, 'role.admin.granted_by_config', 'user']);
  return true;
}

async function recordFailedAuthAttempt(identifier: string, attemptType = 'login') {
  try {
    await pool.query(
      `INSERT INTO auth_failed_attempts (identifier, attempt_type, attempted_at) VALUES ($1, $2, now())`,
      [identifier, attemptType],
    );
  } catch (err) {
    console.error('Failed to log auth attempt:', err);
  }
}

async function isAuthLockedOut(identifier: string, ipHash: string): Promise<boolean> {
  if (process.env.NODE_ENV !== 'production' || process.env.AUTH_DEV_BYPASS === 'true') {
    return false;
  }
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int as count FROM auth_failed_attempts 
     WHERE (identifier = $1 OR identifier = $2) AND attempted_at > now() - interval '15 minutes'`,
    [identifier, ipHash],
  );
  return (rows[0]?.count ?? 0) >= 5;
}

async function clearFailedAuthAttempts(identifier: string, ipHash: string) {
  try {
    await pool.query(
      `DELETE FROM auth_failed_attempts WHERE identifier = $1 OR identifier = $2 OR attempted_at < now() - interval '24 hours'`,
      [identifier, ipHash],
    );
  } catch (err) {
    console.error('Failed to clear failed attempts:', err);
  }
}

app.post('/api/v1/auth/register', asyncHandler(async (req, res) => {
  const { email, password, displayName, role } = req.body ?? {};

  const emailResult = validateEmail(email);
  if (!emailResult.valid || !emailResult.normalized) {
    throw new ApiError(400, emailResult.reason || 'Некоректний email', 'invalid_email');
  }
  const normalizedEmail = emailResult.normalized;

  const passwordResult = validatePassword(password);
  if (!passwordResult.valid) {
    throw new ApiError(400, passwordResult.reason || 'Пароль не відповідає вимогам безпеки', 'invalid_password');
  }

  if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 80) {
    throw new ApiError(400, 'Ім’я має містити від 2 до 80 символів', 'invalid_display_name');
  }
  const cleanName = displayName.trim();

  const userRole = role === 'driver' ? 'driver' : 'passenger';

  const client = await pool.connect();
  let session: Awaited<ReturnType<typeof insertSession>> | undefined;
  let user: { id: string; display_name: string; email: string; phone_e164: string | null; roles: string[] } | undefined;

  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; password_hash: string | null; roles: string[] }>(
      `SELECT id, password_hash, roles FROM users WHERE lower(email) = $1 FOR UPDATE`,
      [normalizedEmail],
    );

    const pwdHash = await hashPassword(password);

    if (existing.rows[0]) {
      throw new ApiError(409, 'Користувач із цією електронною поштою вже зареєстрований. Скористайтеся відновленням пароля для безпечного входу.', 'email_already_registered');
    }

    const inserted = await client.query<{ id: string; display_name: string; email: string; phone_e164: string | null; roles: string[] }>(
      `INSERT INTO users (email, password_hash, display_name, roles, email_verified, is_verified, account_status)
       VALUES ($1, $2, $3, ARRAY[$4]::text[], false, false, 'active')
       RETURNING id, display_name, email, phone_e164, roles`,
      [normalizedEmail, pwdHash, cleanName, userRole],
    );
    user = inserted.rows[0];
    await client.query('INSERT INTO user_roles (user_id, role) VALUES ($1, $2)', [user.id, userRole]);

    session = await insertSession(client, user.id);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  if (!session || !user) throw new ApiError(500, 'Не вдалося створити сесію');
  setRefreshCookie(res, session.refreshToken, refreshLifetimeMs);
  res.status(201).json({
    data: {
      user,
      accessToken: session.accessToken,
      accessExpiresAt: session.accessExpiresAt.toISOString(),
    },
  });
}));

app.post('/api/v1/auth/login', asyncHandler(async (req, res) => {
  const { email, password } = req.body ?? {};

  const emailResult = validateEmail(email);
  if (!emailResult.valid || !emailResult.normalized) {
    throw new ApiError(400, 'Вкажіть дійсну електронну пошту', 'invalid_email');
  }
  const normalizedEmail = emailResult.normalized;

  if (typeof password !== 'string' || !password) {
    throw new ApiError(400, 'Вкажіть пароль', 'invalid_password');
  }

  const requestIpHash = sha256(`${sessionSecret}:${req.ip}`);

  const locked = await isAuthLockedOut(normalizedEmail, requestIpHash);
  if (locked) {
    throw new ApiError(429, 'Забагато невдалих спроб входу. Зачекайте 15 хвилин або скористайтеся відновленням пароля', 'too_many_failed_attempts');
  }

  const { rows } = await pool.query<{
    id: string;
    display_name: string;
    email: string;
    phone_e164: string | null;
    roles: string[];
    password_hash: string | null;
    account_status: string;
  }>(
    `SELECT id, display_name, email, phone_e164, ${ENFORCED_ROLES_SQL} AS roles, password_hash, account_status
     FROM users WHERE lower(email) = $1`,
    [normalizedEmail],
  );

  const user = rows[0];

  if (!user || !user.password_hash) {
    await verifyPassword(password, 'scrypt$16384$8$1$00000000000000000000000000000000$00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
    await recordFailedAuthAttempt(normalizedEmail);
    await recordFailedAuthAttempt(requestIpHash);
    throw new ApiError(401, 'Невірний email або пароль', 'invalid_credentials');
  }

  if (user.account_status !== 'active') {
    throw new ApiError(403, 'Обліковий запис заблоковано або деактивовано', 'account_unavailable');
  }

  const passwordOk = await verifyPassword(password, user.password_hash);
  if (!passwordOk) {
    await recordFailedAuthAttempt(normalizedEmail);
    await recordFailedAuthAttempt(requestIpHash);
    throw new ApiError(401, 'Невірний email або пароль', 'invalid_credentials');
  }

  await clearFailedAuthAttempts(normalizedEmail, requestIpHash);

  const client = await pool.connect();
  let session: Awaited<ReturnType<typeof insertSession>>;
  try {
    session = await insertSession(client, user.id);
  } finally {
    client.release();
  }

  const { password_hash: _discard, account_status: _as, ...safeUser } = user;
  setRefreshCookie(res, session.refreshToken, refreshLifetimeMs);
  res.json({
    data: {
      user: safeUser,
      accessToken: session.accessToken,
      accessExpiresAt: session.accessExpiresAt.toISOString(),
    },
  });
}));

app.post('/api/v1/auth/guest', (_req, res) => {
  res.status(410).json({ error: { code: 'guest_auth_disabled', message: 'Гостьовий вхід вимкнено. Створіть обліковий запис або увійдіть за email і паролем.' } });
});

app.post('/api/v1/auth/password-reset/request', asyncHandler(async (req) => {
  const { email } = req.body ?? {};
  const emailResult = validateEmail(email);
  if (!emailResult.valid || !emailResult.normalized) {
    throw new ApiError(400, 'Вкажіть дійсну електронну пошту', 'invalid_email');
  }
  // Email delivery is not configured. Keep recovery fail-closed rather than issuing
  // an unusable token or reporting success in any runtime environment.
  throw new ApiError(
    503,
    'Відновлення пароля тимчасово недоступне. Сервіс надсилання електронної пошти не налаштований.',
    'password_recovery_unavailable',
  );
}));

app.post('/api/v1/auth/password-reset/confirm', asyncHandler(async (req, res) => {
  const { token: resetToken, newPassword } = req.body ?? {};
  if (typeof resetToken !== 'string' || resetToken.length < 20 || resetToken.length > 200) {
    throw new ApiError(400, 'Недійсний токен відновлення', 'invalid_token');
  }

  const passwordResult = validatePassword(newPassword);
  if (!passwordResult.valid) {
    throw new ApiError(400, passwordResult.reason || 'Новий пароль не відповідає вимогам', 'invalid_password');
  }

  const tokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM password_reset_tokens 
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now() FOR UPDATE`,
      [tokenHash],
    );

    if (!rows[0]) {
      throw new ApiError(400, 'Посилання для відновлення пароля недійсне або його термін дії закінчився', 'invalid_or_expired_token');
    }

    const { id: resetId, user_id: userId } = rows[0];
    const newHash = await hashPassword(newPassword);

    await client.query(
      `UPDATE users SET password_hash = $1, email_verified = true, updated_at = now() WHERE id = $2`,
      [newHash, userId],
    );

    await client.query(
      `UPDATE password_reset_tokens SET consumed_at = now() WHERE id = $1`,
      [resetId],
    );

    await client.query(
      `UPDATE sessions SET revoked_at = now() WHERE user_id = $1`,
      [userId],
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  res.json({ data: { success: true, message: 'Пароль успішно змінено. Будь ласка, увійдіть.' } });
}));

app.post('/api/v1/auth/change-password', requireAuth, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new ApiError(400, 'Вкажіть поточний пароль', 'invalid_current_password');
  }

  const passwordResult = validatePassword(newPassword);
  if (!passwordResult.valid) {
    throw new ApiError(400, passwordResult.reason || 'Новий пароль не відповідає вимогам безпеки', 'invalid_password');
  }

  const { rows } = await pool.query<{ password_hash: string | null }>(
    `SELECT password_hash FROM users WHERE id = $1`,
    [req.userId],
  );

  if (!rows[0]?.password_hash) {
    throw new ApiError(400, 'Пароль для цього акаунту ще не встановлено. Скористайтеся відновленням пароля.', 'no_password_set');
  }

  const matches = await verifyPassword(currentPassword, rows[0].password_hash);
  if (!matches) {
    throw new ApiError(401, 'Невірний поточний пароль', 'invalid_current_password');
  }

  const newHash = await hashPassword(newPassword);
  await pool.query(
    `UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2`,
    [newHash, req.userId],
  );

  if (req.sessionId) {
    await pool.query(
      `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2`,
      [req.userId, req.sessionId],
    );
  }

  res.json({ data: { success: true, message: 'Пароль успішно оновлено' } });
}));

app.post('/api/v1/auth/otp/request', (_req, res) => {
  res.status(410).json({
    error: {
      code: 'otp_deprecated',
      message: 'OTP автентифікацію повністю відключено на вимогу політики безпеки MARSHGO. Будь ласка, використовуйте Email та пароль (/api/v1/auth/register або /api/v1/auth/login).',
    },
  });
});

app.post('/api/v1/auth/otp/verify', (_req, res) => {
  res.status(410).json({
    error: {
      code: 'otp_deprecated',
      message: 'OTP автентифікацію повністю відключено на вимогу політики безпеки MARSHGO. Будь ласка, використовуйте Email та пароль (/api/v1/auth/register або /api/v1/auth/login).',
    },
  });
});

function firebaseAuth() {
  const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY } = process.env;
  if (!FIREBASE_PROJECT_ID || !FIREBASE_CLIENT_EMAIL || !FIREBASE_PRIVATE_KEY) return null;
  const app = getApps()[0] ?? initializeApp({ credential: cert({ projectId: FIREBASE_PROJECT_ID, clientEmail: FIREBASE_CLIENT_EMAIL, privateKey: FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n') }) });
  return getAuth(app);
}

app.post('/api/v1/auth/firebase/verify', asyncHandler(async (req, res) => {
  const idToken = req.body?.idToken;
  const displayName = req.body?.displayName;
  if (typeof idToken !== 'string' || idToken.length > 4096) throw new ApiError(400, 'Firebase ID token is required');
  if (displayName !== undefined && (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 80)) {
    throw new ApiError(400, 'Name must contain 2–80 characters');
  }
  const auth = firebaseAuth();
  if (!auth) throw new ApiError(503, 'Firebase sign-in is not configured', 'firebase_unavailable');

  let decodedToken;
  try {
    decodedToken = await auth.verifyIdToken(idToken, true);
  } catch {
    throw new ApiError(401, 'Invalid Firebase ID token', 'otp_invalid');
  }

  const phone = decodedToken.phone_number;
  if (!phone) throw new ApiError(400, 'Firebase account must have a phone number');

  const client = await pool.connect();
  let session: Awaited<ReturnType<typeof insertSession>> | undefined;
  let user: { id: string; display_name: string; phone_e164: string; roles: string[] } | undefined;
  let unavailableAccount = false;

  try {
    await client.query('BEGIN');
    const found = await client.query<{ id: string; display_name: string; phone_e164: string; roles: string[]; account_status: string }>(
      `SELECT id,display_name,phone_e164,${ENFORCED_ROLES_SQL} AS roles,account_status FROM users WHERE phone_e164=$1 FOR UPDATE`, [phone],
    );
    if (found.rows[0]?.account_status !== undefined && found.rows[0].account_status !== 'active') {
      unavailableAccount = true;
    } else {
      if (found.rows[0]) {
        user = found.rows[0];
        await client.query('UPDATE users SET is_verified=true,updated_at=now() WHERE id=$1', [user.id]);
      } else {
        const inserted = await client.query<{ id: string; display_name: string; phone_e164: string; roles: string[] }>(
          `INSERT INTO users(phone_e164,display_name,roles,is_verified)
           VALUES ($1,$2,ARRAY['passenger']::text[],true) RETURNING id,display_name,phone_e164,roles`,
          [phone, typeof displayName === 'string' ? displayName.trim() : 'Новий користувач'],
        );
        user = inserted.rows[0];
        await client.query('INSERT INTO user_roles(user_id,role) VALUES ($1,$2)', [user.id, 'passenger']);
      }
      if (user) session = await insertSession(client, user.id);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  if (unavailableAccount || !user || !session) throw new ApiError(403, 'Account is not available', 'account_unavailable');
  setRefreshCookie(res, session.refreshToken, refreshLifetimeMs);
  res.json({ data: { user, accessToken: session.accessToken, accessExpiresAt: session.accessExpiresAt.toISOString() } });
}));

app.post('/api/v1/auth/refresh', asyncHandler(async (req, res) => {
  const refreshToken = cookieValue(req, 'mg_refresh');
  if (!refreshToken) throw new ApiError(401, 'Refresh session is missing', 'refresh_invalid');
  const client = await pool.connect();
  let rotated: Awaited<ReturnType<typeof insertSession>> | undefined;
  let userId: string | undefined;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{
      id: string; user_id: string; family_id: string; revoked_at: Date | null; refresh_expires_at: Date | null;
    }>(
      'SELECT id,user_id,family_id,revoked_at,refresh_expires_at FROM sessions WHERE refresh_token_hash=$1 FOR UPDATE', [sha256(refreshToken)],
    );
    const current = rows[0];
    if (!current) throw new ApiError(401, 'Refresh session is invalid', 'refresh_invalid');
    if (current.revoked_at) {
      await client.query('UPDATE sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE family_id=$1', [current.family_id]);
      await client.query('COMMIT');
      clearRefreshCookie(res);
      throw new ApiError(401, 'Refresh token reuse detected; sign in again', 'refresh_reuse_detected');
    }
    if (!current.refresh_expires_at || new Date(current.refresh_expires_at) <= new Date()) throw new ApiError(401, 'Refresh session expired', 'refresh_expired');
    const account = await client.query<{ account_status: string }>('SELECT account_status FROM users WHERE id=$1', [current.user_id]);
    if (account.rows[0]?.account_status !== 'active') throw new ApiError(401, 'Account is not active', 'account_unavailable');
    await client.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [current.id]);
    rotated = await insertSession(client, current.user_id, current.family_id);
    userId = current.user_id;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (!rotated || !userId) throw new ApiError(401, 'Refresh session is invalid', 'refresh_invalid');
  const { rows: users } = await pool.query(`SELECT id,display_name,phone_e164,${ENFORCED_ROLES_SQL} AS roles FROM users WHERE id=$1`, [userId]);
  setRefreshCookie(res, rotated.refreshToken, refreshLifetimeMs);
  res.json({ data: { user: users[0], accessToken: rotated.accessToken, accessExpiresAt: rotated.accessExpiresAt.toISOString() } });
}));

app.post('/api/v1/auth/logout', requireAuth, asyncHandler(async (req, res) => {
  if (req.sessionId) await pool.query('UPDATE sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1', [req.sessionId]);
  if (req.userId && req.sessionId) closeRealtimeConnections(req.userId, req.sessionId);
  clearRefreshCookie(res);
  res.json({ data: { loggedOut: true } });
}));

app.post('/api/v1/auth/logout-all', requireAuth, asyncHandler(async (req, res) => {
  await pool.query('UPDATE sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE user_id=$1', [req.userId]);
  if (req.userId) closeRealtimeConnections(req.userId);
  clearRefreshCookie(res);
  res.json({ data: { loggedOut: true } });
}));

app.get('/api/v1/users/me', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id,phone_e164,display_name,email,${ENFORCED_ROLES_SQL} AS roles,is_verified,account_status,created_at,driver_photo_key
       FROM users WHERE id=$1 AND account_status='active'`, [req.userId],
  );
  if (!rows[0]) throw new ApiError(404, 'user unavailable');
  const { driver_photo_key: photoKey, ...user } = rows[0];
  res.json({ data: { ...user, driver_photo_url: photoKey ? await getVehiclePhotoUrl(photoKey).catch(() => null) : null } });
}));

// ---- Driver face photo (one per person; separate from vehicle photos) ----
const storageError = (error: unknown) => error instanceof ObjectStorageUnavailableError || (error instanceof Error && error.name === 'CredentialsProviderError');
app.post('/api/v1/users/me/driver-photo/upload-url', requireAuth, asyncHandler(async (req, res) => {
  const contentType = req.body?.contentType;
  if (!isAllowedPhotoType(contentType)) throw new ApiError(400, 'Only JPEG, PNG and WebP photos are allowed', 'invalid_photo_type');
  const key = `driver-photos/${req.userId}/${crypto.randomUUID()}`;
  try { res.json({ data: { key, ...(await createVehiclePhotoUpload(key, contentType)) } }); }
  catch (error) { if (storageError(error)) throw new ApiError(503, 'Photo storage is not configured', 'object_storage_unavailable'); throw error; }
}));
const registerDriverPhotoFn = async (req: AuthenticatedRequest, res: Response) => {
  const { key, contentType } = req.body ?? {};
  const prefix = `driver-photos/${req.userId}/`;
  if (typeof key !== 'string' || !key.startsWith(prefix) || !/^[0-9a-f-]{36}$/i.test(key.slice(prefix.length)) || !isAllowedPhotoType(contentType)) throw new ApiError(400, 'invalid driver photo reference');
  let url: string;
  try {
    if (!await verifyVehiclePhotoObject(key, contentType)) { await deleteStoredVehiclePhoto(key).catch(() => undefined); throw new ApiError(400, 'Uploaded file does not match the required image type or size', 'invalid_driver_photo'); }
    url = await getVehiclePhotoUrl(key);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (storageError(error)) throw new ApiError(503, 'Photo storage is not configured', 'object_storage_unavailable');
    throw new ApiError(503, 'Uploaded photo could not be verified', 'driver_photo_verification_failed');
  }
  const { rows } = await pool.query<{ previous: string | null }>(
    'UPDATE users u SET driver_photo_key=$2 FROM (SELECT driver_photo_key AS previous FROM users WHERE id=$1 FOR UPDATE) old WHERE u.id=$1 RETURNING old.previous', [req.userId, key]);
  if (rows[0]?.previous && rows[0].previous !== key) await deleteStoredVehiclePhoto(rows[0].previous).catch(() => undefined);
  await pool.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'driver.photo.updated', 'user', req.userId]);
  res.status(201).json({ data: { driver_photo_url: url } });
};
const registerDriverPhoto = asyncHandler(registerDriverPhotoFn);
app.post('/api/v1/users/me/driver-photo', requireAuth, registerDriverPhoto);
const photoBody = express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '10mb' });
const storeUploaded = async (key: string, req: AuthenticatedRequest) => {
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0];
  if (!Buffer.isBuffer(req.body) || !isAllowedPhotoType(contentType)) throw new ApiError(400, 'Send a JPEG, PNG or WebP photo up to 10 MB', 'invalid_photo');
  try { await putPhotoObject(key, req.body, contentType); }
  catch (error) {
    if (storageError(error)) throw new ApiError(503, 'Photo storage is not configured', 'object_storage_unavailable');
    throw new ApiError(400, 'The file is not a valid photo', 'invalid_photo');
  }
  req.body = { key, contentType };
};
// Browser → API → storage: works behind tunnels/CDNs where the storage endpoint itself is not reachable from the phone.
app.post('/api/v1/users/me/driver-photo/file', requireAuth, photoBody, asyncHandler(async (req, res) => {
  await storeUploaded(`driver-photos/${req.userId}/${crypto.randomUUID()}`, req);
  await registerDriverPhotoFn(req, res);
}));
app.delete('/api/v1/users/me/driver-photo', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query<{ previous: string | null }>(
    'UPDATE users u SET driver_photo_key=NULL FROM (SELECT driver_photo_key AS previous FROM users WHERE id=$1 FOR UPDATE) old WHERE u.id=$1 RETURNING old.previous', [req.userId]);
  if (rows[0]?.previous) await deleteStoredVehiclePhoto(rows[0].previous).catch(() => undefined);
  res.json({ data: { driver_photo_url: null } });
}));

app.get('/api/v1/places/suggest', optionalAuth, placeSearchLimiter, asyncHandler(async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (query.length < 3 || query.length > 120) throw new ApiError(400, 'place query must contain 3–120 characters');
  const rawLatitude = typeof req.query.lat === 'string' && req.query.lat.trim() ? req.query.lat.trim() : undefined;
  const rawLongitude = typeof req.query.lon === 'string' && req.query.lon.trim() ? req.query.lon.trim() : undefined;
  if ((rawLatitude === undefined) !== (rawLongitude === undefined)) {
    throw new ApiError(400, 'lat and lon must be provided together', 'invalid_coordinate');
  }
  let bias: { latitude: number; longitude: number } | undefined;
  if (rawLatitude !== undefined && rawLongitude !== undefined) {
    const latitude = Number(rawLatitude);
    const longitude = Number(rawLongitude);
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
      throw new ApiError(400, 'lat and lon must be valid WGS84 coordinates', 'invalid_coordinate');
    }
    bias = { latitude, longitude };
  }
  try {
    const data = await suggestPlaces(query, bias);
    res.json({ data });
  } catch (error) {
    if (error instanceof GeocodingUnavailableError) throw new ApiError(503, error.message, 'geocoder_unavailable');
    throw error;
  }
}));

app.get('/api/v1/places/reverse', optionalAuth, placeSearchLimiter, asyncHandler(async (req, res) => {
  const latitude = typeof req.query.lat === 'string' ? Number(req.query.lat) : NaN;
  const longitude = typeof req.query.lon === 'string' ? Number(req.query.lon) : NaN;
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
    throw new ApiError(400, 'lat and lon must be valid WGS84 coordinates', 'invalid_coordinate');
  }
  try { res.json({ data: await reverseGeocode(latitude, longitude) }); }
  catch (error) {
    if (error instanceof GeocodingUnavailableError) throw new ApiError(503, error.message, 'geocoder_unavailable');
    throw error;
  }
}));

app.patch('/api/v1/users/me', requireAuth, asyncHandler(async (req, res) => {
  const { displayName, email } = req.body ?? {};
  if (displayName !== undefined && (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 80)) {
    throw new ApiError(400, 'Name must contain 2–80 characters');
  }
  if (email !== undefined && email !== null && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new ApiError(400, 'Email address is invalid');
  }
  const { rows } = await pool.query(
    `UPDATE users SET display_name=COALESCE($2,display_name),email=CASE WHEN $3::boolean THEN $4 ELSE email END,updated_at=now()
      WHERE id=$1 AND account_status='active'
      RETURNING id,phone_e164,display_name,email,roles,is_verified,created_at`,
    [req.userId, displayName?.trim() ?? null, email !== undefined, email === null ? null : email?.toLowerCase()],
  );
  if (!rows[0]) throw new ApiError(404, 'user unavailable');
  res.json({ data: rows[0] });
}));

app.get('/api/v1/users/me/blocks', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT b.blocked_id AS user_id,u.display_name,b.created_at
       FROM user_blocks b JOIN users u ON u.id=b.blocked_id
      WHERE b.blocker_id=$1 ORDER BY b.created_at DESC`, [req.userId],
  );
  res.json({ data: rows });
}));

app.post('/api/v1/users/:id/block', requireAuth, asyncHandler(async (req, res) => {
  const targetId = req.params.id;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetId) || targetId === req.userId) {
    throw new ApiError(400, 'invalid user to block');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: users } = await client.query('SELECT id FROM users WHERE id=$1 AND account_status=\'active\'', [targetId]);
    if (!users[0]) throw new ApiError(404, 'user unavailable');
    await client.query('INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.userId, targetId]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'user.blocked', 'user', targetId]);
    await client.query('COMMIT');
    res.status(204).end();
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.delete('/api/v1/users/:id/block', requireAuth, asyncHandler(async (req, res) => {
  const targetId = req.params.id;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetId) || targetId === req.userId) {
    throw new ApiError(400, 'invalid user to unblock');
  }
  const { rowCount } = await pool.query('DELETE FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2', [req.userId, targetId]);
  if (rowCount) await pool.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'user.unblocked', 'user', targetId]);
  res.status(204).end();
}));

app.post('/api/v1/users/me/roles', requireAuth, asyncHandler(async (req, res) => {
  const role = req.body?.role;
  if (role !== 'passenger' && role !== 'driver') throw new ApiError(400, 'Only passenger and driver roles can be self-enabled');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO user_roles(user_id,role) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.userId, role]);
    const { rows } = await client.query(
      `UPDATE users SET roles=(SELECT ARRAY(SELECT DISTINCT unnest(roles || ARRAY[$2]::text[]) ORDER BY 1)),updated_at=now()
        WHERE id=$1 AND account_status='active' RETURNING id,roles`, [req.userId, role],
    );
    if (!rows[0]) throw new ApiError(404, 'user unavailable');
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$1)', [req.userId, 'role.enabled', 'user']);
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/v1/users/me/export', requireAuth, asyncHandler(async (req, res) => {
  const [profile, vehicles, bookings, demands] = await Promise.all([
    pool.query(`SELECT id,phone_e164,display_name,email,${ENFORCED_ROLES_SQL} AS roles,is_verified,created_at FROM users WHERE id=$1`, [req.userId]),
    pool.query('SELECT id,make,model,model_year,seat_count,verification_status,plate,trust_level,created_at FROM vehicles WHERE owner_id=$1', [req.userId]),
    pool.query(
      `SELECT b.id,b.offer_id,b.seat_count,b.total_price_minor,b.currency,b.fee_class,b.platform_fee_minor,b.fee_rule_version,b.status,b.created_at
         FROM bookings b JOIN offers o ON o.id=b.offer_id WHERE b.passenger_id=$1 OR o.driver_id=$1`, [req.userId],
    ),
    pool.query('SELECT id,origin_name,destination_name,earliest_departure,latest_departure,passenger_count,budget_minor,status,created_at FROM passenger_demands WHERE passenger_id=$1', [req.userId]),
  ]);
  if (!profile.rows[0]) throw new ApiError(404, 'user unavailable');
  res.json({ data: { profile: profile.rows[0], vehicles: vehicles.rows, bookings: bookings.rows, demands: demands.rows } });
}));

app.get('/api/v1/users/me/deletion-request', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id,status,requested_at,cooling_off_until,cancelled_at
       FROM account_deletion_requests WHERE user_id=$1
      ORDER BY requested_at DESC,id DESC LIMIT 1`, [req.userId],
  );
  res.json({ data: rows[0] ?? null });
}));

app.post('/api/v1/users/me/deletion-requests', requireAuth, asyncHandler(async (req, res) => {
  const configuredDays = Number(process.env.ACCOUNT_DELETION_COOLING_OFF_DAYS ?? 30);
  const coolingOffDays = Number.isInteger(configuredDays) && configuredDays >= 7 && configuredDays <= 90 ? configuredDays : 30;
  const { rows } = await pool.query(
    `INSERT INTO account_deletion_requests(user_id,status,cooling_off_until)
     VALUES ($1,'cooling_off',now()+($2::int*interval '1 day'))
     ON CONFLICT (user_id) WHERE status IN ('cooling_off','approved','processing') DO NOTHING
     RETURNING id,status,requested_at,cooling_off_until`, [req.userId,coolingOffDays],
  );
  if (!rows[0]) throw new ApiError(409, 'An account deletion request is already active');
  res.status(202).json({ data: rows[0] });
}));

app.post('/api/v1/users/me/deletion-requests/cancel', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE account_deletion_requests SET status='cancelled',cancelled_at=now()
      WHERE user_id=$1 AND status='cooling_off'
      RETURNING id,status,requested_at,cooling_off_until,cancelled_at`, [req.userId],
  );
  if (rows[0]) { res.json({ data: rows[0] }); return; }
  const latest = await pool.query<{ id: string; status: string; requested_at: Date; cooling_off_until: Date | null; cancelled_at: Date | null }>(
    `SELECT id,status,requested_at,cooling_off_until,cancelled_at FROM account_deletion_requests
      WHERE user_id=$1 ORDER BY requested_at DESC,id DESC LIMIT 1`, [req.userId],
  );
  if (latest.rows[0]?.status === 'cancelled') { res.json({ data: latest.rows[0], replayed: true }); return; }
  if (!latest.rows[0]) throw new ApiError(404, 'No account deletion request exists');
  throw new ApiError(409, 'The account deletion request can no longer be cancelled', 'deletion_request_not_cancellable');
}));

// Return only published, future inventory from the database. This route has no seed-data fallback.
app.get('/api/v1/offers/mine', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id,o.origin_name,o.destination_name,o.departure_at,o.arrival_at,o.distance_m,o.duration_s,o.route_source,
            o.price_per_seat_minor,o.fare_basis,o.currency,o.available_seats,o.total_seats,u.display_name AS driver_name,
            ratings.average_rating,ratings.review_count,o.status,o.vehicle_id,photo.object_key AS vehicle_photo_key
       FROM offers o JOIN users u ON u.id=o.driver_id
       LEFT JOIN vehicle_photos photo ON photo.vehicle_id=o.vehicle_id AND photo.is_primary=true
       LEFT JOIN LATERAL (SELECT round(avg(r.rating)::numeric,2) AS average_rating,count(*)::int AS review_count
                            FROM reviews r WHERE r.target_id=o.driver_id) ratings ON true
      WHERE o.driver_id=$1 ORDER BY o.departure_at DESC LIMIT 100`, [req.userId],
  );
  res.json({ data: await Promise.all(rows.map(async ({ vehicle_photo_key, ...offer }) => ({
    ...offer, vehicle_photo_url: vehicle_photo_key ? await getVehiclePhotoUrl(vehicle_photo_key).catch(() => null) : null,
  }))) });
}));

// ---- Editing a published trip ----------------------------------------------------------------------------------------
/** A departure shift above this, a price increase or another vehicle needs each booked passenger's approval. */
const SIGNIFICANT_DEPARTURE_SHIFT_MS = 30 * 60_000;
type ChangeSummary = { price?: { old: number; new: number }; departure?: { old: string; new: string }; vehicle?: { old: string; new: string }; seats?: { old: number; new: number } };

app.patch('/api/v1/offers/:id', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const body = req.body ?? {};
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 300) : null;
  const wantsPrice = body.pricePerSeatMinor !== undefined, wantsDeparture = body.departureAt !== undefined, wantsSeats = body.totalSeats !== undefined, wantsVehicle = body.vehicleId !== undefined;
  if (!wantsPrice && !wantsDeparture && !wantsSeats && !wantsVehicle) throw new ApiError(400, 'Nothing to change', 'offer_change_empty');
  if (wantsPrice && (!Number.isInteger(body.pricePerSeatMinor) || body.pricePerSeatMinor < 0 || body.pricePerSeatMinor > 10_000_000)) throw new ApiError(400, 'pricePerSeatMinor must be a whole amount in kopiyky', 'invalid_price');
  const newDeparture = wantsDeparture ? new Date(body.departureAt) : null;
  if (newDeparture && (!Number.isFinite(newDeparture.getTime()) || newDeparture.getTime() < Date.now() + 10 * 60_000 || newDeparture.getTime() > Date.now() + 180 * 86_400_000)) throw new ApiError(400, 'Departure must be at least 10 minutes ahead and within 180 days', 'invalid_departure');
  if (wantsSeats && (!Number.isInteger(body.totalSeats) || body.totalSeats < 1 || body.totalSeats > 20)) throw new ApiError(400, 'totalSeats must be 1-20', 'invalid_seats');
  if (wantsVehicle && typeof body.vehicleId !== 'string') throw new ApiError(400, 'vehicleId must be a vehicle id', 'invalid_vehicle');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: offers } = await client.query<{ id: string; status: string; departure_at: Date; arrival_at: Date | null; price_per_seat_minor: number; total_seats: number; available_seats: number; vehicle_id: string }>(
      'SELECT id,status,departure_at,arrival_at,price_per_seat_minor,total_seats,available_seats,vehicle_id FROM offers WHERE id=$1 AND driver_id=$2 FOR UPDATE', [req.params.id, req.userId]);
    const offer = offers[0];
    if (!offer) throw new ApiError(404, 'offer unavailable');
    if (offer.status !== 'published' || new Date(offer.departure_at).getTime() <= Date.now()) throw new ApiError(409, 'Only an upcoming published trip can be edited', 'offer_not_editable');
    const booked = await globalMaxOccupancy(client, offer.id);
    const changes: Array<{ field: 'price' | 'departure' | 'seats' | 'vehicle'; old: string; next: string; significant: boolean }> = [];
    const summary: ChangeSummary = {};
    let price = offer.price_per_seat_minor, departure = new Date(offer.departure_at), arrival = offer.arrival_at ? new Date(offer.arrival_at) : null, total = offer.total_seats, vehicleId = offer.vehicle_id;

    if (wantsPrice && body.pricePerSeatMinor !== offer.price_per_seat_minor) {
      price = body.pricePerSeatMinor;
      changes.push({ field: 'price', old: String(offer.price_per_seat_minor), next: String(price), significant: price > offer.price_per_seat_minor });
      summary.price = { old: offer.price_per_seat_minor, new: price };
    }
    if (newDeparture && Math.abs(newDeparture.getTime() - departure.getTime()) >= 60_000) {
      const shift = newDeparture.getTime() - departure.getTime();
      changes.push({ field: 'departure', old: departure.toISOString(), next: newDeparture.toISOString(), significant: Math.abs(shift) > SIGNIFICANT_DEPARTURE_SHIFT_MS });
      summary.departure = { old: departure.toISOString(), new: newDeparture.toISOString() };
      if (arrival) arrival = new Date(arrival.getTime() + shift);
      departure = newDeparture;
    }
    if (wantsSeats && body.totalSeats !== offer.total_seats) {
      if (body.totalSeats < booked) throw new ApiError(409, `${booked} seats are already booked; the trip cannot offer fewer`, 'seats_below_booked');
      total = body.totalSeats;
      changes.push({ field: 'seats', old: String(offer.total_seats), next: String(total), significant: false });
      summary.seats = { old: offer.total_seats, new: total };
    }
    if (wantsVehicle && body.vehicleId !== offer.vehicle_id) {
      const { rows: vehicles } = await client.query<{ id: string; seat_count: number; make: string; model: string }>(
        'SELECT id,seat_count,make,model FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL AND trust_level>=1', [body.vehicleId, req.userId]);
      const vehicle = vehicles[0];
      if (!vehicle) throw new ApiError(409, 'Choose one of your vehicles with a plate and a photo', 'vehicle_not_usable');
      if (vehicle.seat_count < total) throw new ApiError(409, 'This vehicle has fewer seats than the trip offers', 'vehicle_too_small');
      const { rows: old } = await client.query<{ make: string; model: string }>('SELECT make,model FROM vehicles WHERE id=$1', [offer.vehicle_id]);
      vehicleId = vehicle.id;
      changes.push({ field: 'vehicle', old: offer.vehicle_id, next: vehicle.id, significant: true });
      summary.vehicle = { old: old[0] ? `${old[0].make} ${old[0].model}` : '—', new: `${vehicle.make} ${vehicle.model}` };
    }
    if (changes.length === 0) { await client.query('COMMIT'); res.json({ data: { id: offer.id, changed: false, approvalsRequested: 0, bookingsNotified: 0 } }); return; }

    const { rows: updated } = await client.query(
      `UPDATE offers SET price_per_seat_minor=$2,departure_at=$3,arrival_at=$4,total_seats=$5::int,available_seats=$5::int-$6::int,vehicle_id=$7 WHERE id=$1
       RETURNING id,origin_name,destination_name,departure_at,arrival_at,price_per_seat_minor,currency,total_seats,available_seats,status,vehicle_id`,
      [offer.id, price, departure.toISOString(), arrival?.toISOString() ?? null, total, booked, vehicleId]);
    for (const change of changes) {
      await client.query('INSERT INTO offer_changes(offer_id,changed_by,field,old_value,new_value,significant,reason) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [offer.id, req.userId, change.field, change.old, change.next, change.significant, reason]);
    }
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'offer.updated', 'offer', offer.id]);

    // Each confirmed booking: a cheaper price applies at once; significant changes wait for the passenger's decision.
    const significant = changes.some((change) => change.significant);
    const { rows: bookings } = await client.query<{ id: string; passenger_id: string; seat_count: number; unit_price_minor: number }>(
      "SELECT id,passenger_id,seat_count,unit_price_minor FROM bookings WHERE offer_id=$1 AND status='confirmed' FOR UPDATE", [offer.id]);
    let approvalsRequested = 0;
    for (const booking of bookings) {
      if (summary.price && price < booking.unit_price_minor) {
        await client.query("UPDATE bookings SET unit_price_minor=$2,total_price_minor=$2*(CASE WHEN fare_basis='TOTAL_ALL' THEN 1 ELSE seat_count END) WHERE id=$1", [booking.id, price]);
      }
      if (significant) {
        const { rows: previous } = await client.query<{ summary: ChangeSummary; new_unit_price_minor: number | null }>(
          "UPDATE booking_change_approvals SET status='superseded',decided_at=now() WHERE booking_id=$1 AND status='pending' RETURNING summary,new_unit_price_minor", [booking.id]);
        // A newer edit keeps the original "before" values the passenger agreed to, so they always compare with their booking.
        const merged: ChangeSummary = { ...summary };
        const earlier = previous[0]?.summary;
        if (earlier?.price && merged.price) merged.price = { old: earlier.price.old, new: merged.price.new };
        else if (earlier?.price && !merged.price) merged.price = { old: earlier.price.old, new: price };
        if (earlier?.departure) merged.departure = { old: earlier.departure.old, new: departure.toISOString() };
        if (earlier?.vehicle) merged.vehicle = { old: earlier.vehicle.old, new: merged.vehicle?.new ?? earlier.vehicle.new };
        const newUnit = price > booking.unit_price_minor ? price : null;
        const { rows: approval } = await client.query<{ id: string }>(
          'INSERT INTO booking_change_approvals(booking_id,summary,new_unit_price_minor) VALUES($1,$2::jsonb,$3) RETURNING id', [booking.id, JSON.stringify(merged), newUnit]);
        await insertRealtimeOutbox(client, 'booking.change-requested', `booking.change-requested:${approval[0].id}`, [booking.passenger_id], { booking_id: booking.id, offer_id: offer.id, status: 'pending' });
        approvalsRequested++;
      } else {
        await insertRealtimeOutbox(client, 'trip.updated', `trip.updated:${offer.id}:${booking.id}:${Date.now()}`, [booking.passenger_id], { booking_id: booking.id, offer_id: offer.id });
      }
    }
    await client.query('COMMIT');
    res.json({ data: { ...updated[0], changed: true, approvalsRequested, bookingsNotified: bookings.length } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/offers/:id/cancel', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim().slice(0, 300) : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; status: string }>('SELECT id,status FROM offers WHERE id=$1 AND driver_id=$2 FOR UPDATE', [req.params.id, req.userId]);
    const offer = rows[0];
    if (!offer) throw new ApiError(404, 'offer unavailable');
    if (offer.status === 'cancelled') { await client.query('COMMIT'); res.json({ data: { id: offer.id, status: 'cancelled', cancelledBookings: 0 }, replayed: true }); return; }
    if (offer.status !== 'published') throw new ApiError(409, 'Only a trip that has not started can be cancelled', 'offer_not_cancellable');
    await client.query("UPDATE offers SET status='cancelled',available_seats=total_seats WHERE id=$1", [offer.id]);
    await releaseOfferOccupancy(client, offer.id);
    await client.query("INSERT INTO offer_changes(offer_id,changed_by,field,old_value,new_value,significant,reason) VALUES($1,$2,'status','published','cancelled',true,$3)", [offer.id, req.userId, reason]);
    const { rows: bookings } = await client.query<{ id: string; passenger_id: string }>(
      "UPDATE bookings SET status='cancelled',cancelled_at=now() WHERE offer_id=$1 AND status='confirmed' RETURNING id,passenger_id", [offer.id]);
    for (const booking of bookings) {
      await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id,reason) VALUES ($1,'confirmed','cancelled',$2,'driver_cancelled_trip')", [booking.id, req.userId]);
      await client.query("UPDATE booking_change_approvals SET status='superseded',decided_at=now() WHERE booking_id=$1 AND status='pending'", [booking.id]);
      await client.query(`UPDATE rendezvous_sessions SET state='CANCELLED',location_sharing_enabled=false,cancelled_at=COALESCE(cancelled_at,now()),updated_at=now()
        WHERE booking_id=$1 AND state NOT IN ('COMPLETED','CANCELLED','EXPIRED')`, [booking.id]);
      await insertRealtimeOutbox(client, 'trip.cancelled', `trip.cancelled:${offer.id}:${booking.id}`, [booking.passenger_id], { booking_id: booking.id, offer_id: offer.id, status: 'cancelled' });
    }
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'offer.cancelled', 'offer', offer.id]);
    await client.query('COMMIT');
    res.json({ data: { id: offer.id, status: 'cancelled', cancelledBookings: bookings.length } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/api/v1/offers/:id/changes', requireAuth, asyncHandler(async (req, res) => {
  const { rows: access } = await pool.query(
    `SELECT 1 FROM offers o WHERE o.id=$1 AND (o.driver_id=$2 OR EXISTS(SELECT 1 FROM bookings b WHERE b.offer_id=o.id AND b.passenger_id=$2))`, [req.params.id, req.userId]);
  if (!access[0]) throw new ApiError(404, 'offer unavailable');
  const { rows } = await pool.query('SELECT id,field,old_value,new_value,significant,reason,created_at FROM offer_changes WHERE offer_id=$1 ORDER BY created_at DESC,id LIMIT 200', [req.params.id]);
  res.json({ data: rows });
}));

const decideBookingChange = (accept: boolean) => asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; status: string; booking_id: string; new_unit_price_minor: number | null; passenger_id: string; driver_id: string; offer_id: string; seat_count: number; booking_status: string }>(
      `SELECT a.id,a.status,a.booking_id,a.new_unit_price_minor,b.passenger_id,o.driver_id,b.offer_id,b.seat_count,b.status AS booking_status
         FROM booking_change_approvals a JOIN bookings b ON b.id=a.booking_id JOIN offers o ON o.id=b.offer_id
        WHERE a.id=$1 AND b.passenger_id=$2 FOR UPDATE OF a,b,o`, [req.params.id, req.userId]);
    const approval = rows[0];
    if (!approval) throw new ApiError(404, 'change unavailable');
    if (approval.status !== 'pending' || approval.booking_status !== 'confirmed') throw new ApiError(409, 'This change was already decided or replaced by a newer one', 'change_not_pending');
    if (accept) {
      if (approval.new_unit_price_minor !== null) await client.query("UPDATE bookings SET unit_price_minor=$2,total_price_minor=$2*(CASE WHEN fare_basis='TOTAL_ALL' THEN 1 ELSE seat_count END) WHERE id=$1", [approval.booking_id, approval.new_unit_price_minor]);
      await client.query("UPDATE booking_change_approvals SET status='accepted',decided_at=now() WHERE id=$1", [approval.id]);
      await insertRealtimeOutbox(client, 'booking.changed', `booking.change-accepted:${approval.id}`, [approval.driver_id], { booking_id: approval.booking_id, offer_id: approval.offer_id, status: 'confirmed' });
    } else {
      // Declining a significant change is a free cancellation: the seats go back to the trip.
      await client.query("UPDATE booking_change_approvals SET status='rejected',decided_at=now() WHERE id=$1", [approval.id]);
      await client.query("UPDATE bookings SET status='cancelled',cancelled_at=now() WHERE id=$1", [approval.booking_id]);
      await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id,reason) VALUES ($1,'confirmed','cancelled',$2,'passenger_declined_change')", [approval.booking_id, req.userId]);
      await releaseOccupancy(client, approval.booking_id);
      await refreshAvailableSeats(client, approval.offer_id);
      await insertRealtimeOutbox(client, 'booking.cancelled', `booking.change-rejected:${approval.id}`, [approval.driver_id], { booking_id: approval.booking_id, offer_id: approval.offer_id, status: 'cancelled' });
    }
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, accept ? 'booking.change.accepted' : 'booking.change.rejected', 'booking', approval.booking_id]);
    await client.query('COMMIT');
    res.json({ data: { id: approval.id, status: accept ? 'accepted' : 'rejected', bookingStatus: accept ? 'confirmed' : 'cancelled' } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
});
app.post('/api/v1/booking-changes/:id/accept', requireAuth, decideBookingChange(true));
app.post('/api/v1/booking-changes/:id/reject', requireAuth, decideBookingChange(false));

app.get('/api/v1/offers', asyncHandler(async (req, res) => {
  const origin = String(req.query.origin || '').trim();
  const destination = String(req.query.destination || '').trim();
  const date = req.query.date === undefined ? null : String(req.query.date);
  const seats = req.query.seats === undefined ? 1 : Number(req.query.seats);
  const coordinateKeys = ['originLon', 'originLat', 'destinationLon', 'destinationLat'] as const;
  const suppliedCoordinates = coordinateKeys.map((key) => req.query[key] !== undefined);
  const hasCoordinates = suppliedCoordinates.every(Boolean);
  if (suppliedCoordinates.some(Boolean) && !hasCoordinates) throw new ApiError(400, 'all four route coordinates are required');
  const coordinates = hasCoordinates ? coordinateKeys.map((key) => Number(req.query[key])) : [];
  // Geocoder addresses are full postal strings («вулиця…, громада, область, індекс»),
  // so the guard only bounds abuse; offers.origin_name is an unrestricted text column.
  if (!origin || !destination || origin.length > MAX_PLACE_NAME_LENGTH || destination.length > MAX_PLACE_NAME_LENGTH) {
    throw new ApiError(400, 'origin and destination are required');
  }
  if (!Number.isInteger(seats) || seats < 1 || seats > 20 || (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) ||
      (hasCoordinates && (coordinates.some((coordinate) => !Number.isFinite(coordinate)) ||
        Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90 || Math.abs(coordinates[2]) > 180 || Math.abs(coordinates[3]) > 90))) {
    throw new ApiError(400, 'invalid date or passenger count');
  }
  const routeFilter = hasCoordinates
    ? `AND (
         (ST_DWithin(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,20000)
          AND ST_DWithin(o.destination,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,20000))
         OR (o.route IS NOT NULL
             AND ST_DWithin(o.route::geography,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,15000)
             AND ST_DWithin(o.route::geography,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,15000)
             AND ST_LineLocatePoint(o.route,ST_SetSRID(ST_MakePoint($1,$2),4326))
               < ST_LineLocatePoint(o.route,ST_SetSRID(ST_MakePoint($3,$4),4326)))
       )`
    : 'AND lower(o.origin_name)=lower($1) AND lower(o.destination_name)=lower($2)';
  const dateParameter = hasCoordinates ? 5 : 3;
  const seatsParameter = hasCoordinates ? 6 : 4;
  const filters = [
    routeFilter,
    `AND ($${dateParameter}::date IS NULL OR (o.departure_at AT TIME ZONE 'Europe/Kyiv')::date=$${dateParameter}::date)`,
    `AND o.available_seats >= $${seatsParameter}`,
  ].join('\n');
  const parameters = hasCoordinates ? [...coordinates, date, seats] : [origin, destination, date, seats];
  const searchOffers = (extraFilters: string, extraParameters: unknown[], limit: number) => pool.query(
    `SELECT o.id, o.origin_name, o.destination_name, o.departure_at, o.arrival_at,o.distance_m,o.duration_s,o.route_source,o.price_per_seat_minor,
            o.fare_basis, o.currency, o.available_seats, o.total_seats, u.display_name AS driver_name,
            ratings.average_rating,ratings.review_count,photo.object_key AS vehicle_photo_key
       FROM offers o JOIN users u ON u.id = o.driver_id
       LEFT JOIN vehicle_photos photo ON photo.vehicle_id=o.vehicle_id AND photo.is_primary=true
       LEFT JOIN LATERAL (SELECT round(avg(r.rating)::numeric,2) AS average_rating,count(*)::int AS review_count FROM reviews r WHERE r.target_id=o.driver_id) ratings ON true
      WHERE o.status = 'published' AND o.departure_at > now() AND o.available_seats > 0
        ${extraFilters}
      ORDER BY o.departure_at ASC LIMIT ${limit}`,
    extraParameters,
  );
  let { rows } = await searchOffers(filters, parameters, 100);
  let otherDate = false;
  if (rows.length === 0 && date !== null) {
    const seatsParameterWithoutDate = hasCoordinates ? 5 : 3;
    const withoutDate = [routeFilter, `AND o.available_seats >= $${seatsParameterWithoutDate}`].join('\n');
    rows = (await searchOffers(withoutDate, hasCoordinates ? [...coordinates, seats] : [origin, destination, seats], 20)).rows;
    otherDate = rows.length > 0;
  }
  res.json({ data: await Promise.all(rows.map(async ({ vehicle_photo_key, ...offer }) => ({
    ...offer,
    other_date: otherDate,
    vehicle_photo_url: vehicle_photo_key ? await getVehiclePhotoUrl(vehicle_photo_key).catch(() => null) : null,
  }))) });
}));

app.get('/api/v1/offers/:id', asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    throw new ApiError(400, 'invalid offer ID', 'invalid_offer_id');
  }
  const { rows } = await pool.query(
    `SELECT o.id,o.origin_name,o.destination_name,o.departure_at,o.arrival_at,o.distance_m,o.duration_s,o.route_source,
            o.price_per_seat_minor,o.fare_basis,o.currency,o.available_seats,o.total_seats,u.display_name AS driver_name,
            ratings.average_rating,ratings.review_count,photo.object_key AS vehicle_photo_key,
            CASE WHEN o.route IS NULL THEN NULL ELSE ST_AsGeoJSON(o.route::geometry)::json->'coordinates' END AS route_geometry
       FROM offers o JOIN users u ON u.id=o.driver_id
       LEFT JOIN vehicle_photos photo ON photo.vehicle_id=o.vehicle_id AND photo.is_primary=true
       LEFT JOIN LATERAL (SELECT round(avg(r.rating)::numeric,2) AS average_rating,count(*)::int AS review_count FROM reviews r WHERE r.target_id=o.driver_id) ratings ON true
      WHERE o.id=$1 AND o.status='published' AND o.departure_at>now() AND o.available_seats>0`, [req.params.id],
  );
  const offer = rows[0];
  if (!offer) throw new ApiError(404, 'Offer not found');
  const { vehicle_photo_key, ...publicOffer } = offer;
  res.json({ data: { ...publicOffer, vehicle_photo_url: vehicle_photo_key ? await getVehiclePhotoUrl(vehicle_photo_key).catch(() => null) : null } });
}));

const journeySelect = `SELECT j.id,j.user_id,j.origin_name,j.destination_name,
       json_build_array(ST_X(j.origin::geometry),ST_Y(j.origin::geometry)) AS origin_coordinates,
       json_build_array(ST_X(j.destination::geometry),ST_Y(j.destination::geometry)) AS destination_coordinates,
       j.requested_departure_at,j.requested_arrival_at,j.strategy,j.state,j.passenger_count,j.total_price_minor,
       j.confirmed_price_minor,j.estimated_price_min_minor,j.estimated_price_max_minor,j.total_duration_s,
       j.walking_distance_m,j.transfer_count,j.reliability_score,j.comfort_score,j.current_leg_id,j.started_at AS "startedAt",
       j.completed_at AS "completedAt",j.created_at,j.updated_at,
       GREATEST(j.total_duration_s-COALESCE(SUM(l.duration_s),0),0)::int AS "waitingSeconds",
       COALESCE(json_agg(json_build_object(
         'id',l.id,'ordinal',l.ordinal,'mode',l.mode,'originName',l.origin_name,'originCoordinates',
         json_build_array(ST_X(l.origin::geometry),ST_Y(l.origin::geometry)),'destinationName',l.destination_name,
         'destinationCoordinates',json_build_array(ST_X(l.destination::geometry),ST_Y(l.destination::geometry)),
         'departureAt',CASE WHEN l.predicted_departure_at IS NOT NULL AND l.data_source='gtfs-realtime-trip-updates'
           AND l.last_updated_at >= now()-interval '5 minutes' THEN l.predicted_departure_at ELSE l.scheduled_departure_at END,
         'arrivalAt',CASE WHEN l.predicted_arrival_at IS NOT NULL AND l.data_source='gtfs-realtime-trip-updates'
           AND l.last_updated_at >= now()-interval '5 minutes' THEN l.predicted_arrival_at ELSE l.scheduled_arrival_at END,
         'scheduledDepartureAt',l.scheduled_departure_at,'scheduledArrivalAt',l.scheduled_arrival_at,
         'predictedDepartureAt',l.predicted_departure_at,'predictedArrivalAt',l.predicted_arrival_at,
         'liveStatus',CASE WHEN (l.predicted_departure_at IS NOT NULL OR l.predicted_arrival_at IS NOT NULL)
           AND l.data_source='gtfs-realtime-trip-updates' AND l.last_updated_at >= now()-interval '5 minutes'
           THEN 'PREDICTED' ELSE 'SCHEDULED' END,
         'durationSeconds',l.duration_s,
         'distanceMeters',l.distance_m,'priceMinor',l.price_minor,'priceMinMinor',l.price_min_minor,
         'priceMaxMinor',l.price_max_minor,'currency',l.currency,'priceStatus',l.price_status,
         'availabilityStatus',l.availability_status,'providerType',l.provider_type,'providerId',l.provider_id,'offerId',l.offer_id,
         'routeId',l.metadata->>'routeId','routeName',l.metadata->>'routeName','transportType',l.metadata->>'transportType','headsign',l.metadata->>'headsign',
         'fareProductId',l.metadata->>'fareProductId','fareSource',l.metadata->>'fareSource',
         'fareIncludedByPreviousSegment',COALESCE((l.metadata->>'fareIncludedByPreviousSegment')::boolean,false),
         'cashPriceMinor',(l.metadata->>'cashPriceMinor')::int,'cashCurrency',l.metadata->>'cashCurrency',
         'cashFareProductId',l.metadata->>'cashFareProductId','cashFareSource',l.metadata->>'cashFareSource',
         'scheduleSemantics',l.metadata->>'scheduleSemantics',
         'bookingId',l.booking_id,'demandId',l.demand_id,'state',l.state,'dataSource',l.data_source,
         'lastUpdatedAt',l.last_updated_at,'source',l.data_source,
         'metadata',l.metadata,'routeGeometry',l.metadata->'routeGeometry','stops',l.metadata->'stops'
       ) ORDER BY l.ordinal) FILTER (WHERE l.id IS NOT NULL),'[]'::json) AS legs
  FROM journeys j LEFT JOIN journey_legs l ON l.journey_id=j.id`;

app.get('/api/v1/journeys/me', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`${journeySelect} WHERE j.user_id=$1 GROUP BY j.id ORDER BY j.updated_at DESC LIMIT 50`, [req.userId]);
  res.json({ data: rows.map((journey) => sanitizePersistedJourney(journey)) });
}));

app.get('/api/v1/journeys/:id', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    throw new ApiError(400, 'invalid Journey ID', 'invalid_journey_id');
  }
  const { rows } = await pool.query(`${journeySelect} WHERE j.user_id=$1 AND j.id=$2 GROUP BY j.id`, [req.userId, req.params.id]);
  if (!rows[0]) throw new ApiError(404, 'Journey not found');
  res.json({ data: sanitizePersistedJourney(rows[0]) });
}));

app.get('/api/v1/journeys/:id/live', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    throw new ApiError(400, 'invalid Journey ID', 'invalid_journey_id');
  }
  const requestedLegId = typeof req.query.legId === 'string' ? req.query.legId : null;
  if (requestedLegId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedLegId)) {
    throw new ApiError(400, 'invalid Journey leg ID', 'invalid_journey_leg_id');
  }
  const { rows } = await pool.query<{
    journey_id: string; leg_id: string; mode: string; provider_id: string | null; provider_country: string | null; vehicle_position_url: string | null;
    provider_feed_url: string | null; provider_realtime_url: string | null; provider_source_type: string | null;
    metadata: Record<string, unknown>; scheduled_departure_at: Date | null; scheduled_arrival_at: Date | null;
  }>(
    `SELECT j.id AS journey_id,l.id AS leg_id,l.mode,l.provider_id,p.country AS provider_country,
       CASE WHEN p.status='enabled' AND p.health IN ('healthy','degraded') AND p.commercial_use IS TRUE AND p.license IS NOT NULL THEN p.vehicle_position_url ELSE NULL END AS vehicle_position_url,
       CASE WHEN p.status='enabled' AND p.health IN ('healthy','degraded') AND p.commercial_use IS TRUE AND p.license IS NOT NULL AND p.source_type='gtfs' THEN p.feed_url ELSE NULL END AS provider_feed_url,
       CASE WHEN p.status='enabled' AND p.health IN ('healthy','degraded') AND p.commercial_use IS TRUE AND p.license IS NOT NULL AND p.source_type='gtfs' THEN p.realtime_url ELSE NULL END AS provider_realtime_url,
       p.source_type AS provider_source_type,
       l.metadata,l.scheduled_departure_at,l.scheduled_arrival_at
     FROM journeys j JOIN journey_legs l ON l.journey_id=j.id
     LEFT JOIN mobility_providers p ON p.id=l.provider_id
     WHERE j.id=$1 AND j.user_id=$2
       AND ($3::uuid IS NULL OR l.id=$3::uuid)
       AND l.mode IN ('BUS','URBAN_BUS','MINIBUS','RAIL','TRAM','TROLLEYBUS','METRO','FERRY','FUNICULAR')
     ORDER BY l.ordinal`, [req.params.id, req.userId, requestedLegId],
  );
  if (rows.length === 0) {
    const journey = await pool.query('SELECT 1 FROM journeys WHERE id=$1 AND user_id=$2', [req.params.id, req.userId]);
    if (!journey.rows[0]) throw new ApiError(404, 'Journey not found');
    if (requestedLegId) throw new ApiError(404, 'Journey transit leg not found');
  }

  const now = Date.now();
  type ProviderLiveData = {
    vehicles: Awaited<ReturnType<typeof cachedVehicles>> | null;
    network: Awaited<ReturnType<typeof cachedNetwork>> | null;
    timetable: GtfsTimetableFeed | null;
  };
  const providerFeeds = new Map<string, Promise<ProviderLiveData>>();
  for (const leg of rows) {
    if (!leg.provider_id || providerFeeds.has(leg.provider_id)) continue;
    const vehicles = leg.vehicle_position_url
      ? cachedVehicles(leg.provider_id, 'gtfs_rt', leg.vehicle_position_url, new Map(), leg.provider_country ?? undefined).catch(() => null)
      : Promise.resolve(null);
    const network = leg.provider_feed_url
      ? cachedNetwork(leg.provider_id, leg.provider_feed_url).catch(() => null)
      : Promise.resolve(null);
    const timetable = leg.provider_feed_url
      ? cachedGtfsTimetable(leg.provider_id, leg.provider_feed_url).catch(() => null)
      : Promise.resolve(null);
    const tripUpdates = leg.provider_realtime_url
      ? cachedGtfsRealtimeTripUpdates(leg.provider_id, leg.provider_realtime_url).catch(() => null)
      : Promise.resolve(null);
    providerFeeds.set(leg.provider_id, Promise.all([vehicles, network, timetable, tripUpdates]).then(([liveVehicles, routeNetwork, staticFeed, realtime]) => ({
      vehicles: liveVehicles, network: routeNetwork,
      timetable: staticFeed ? { ...staticFeed, ...(realtime?.fresh ? { realtimeTripUpdates: realtime.updates } : {}) } : null,
    })));
  }

  const segments = await Promise.all(rows.map(async (leg) => buildLiveJourneySegment({
    id: leg.leg_id,
    providerId: leg.provider_id,
    metadata: leg.metadata,
    scheduledDepartureAt: leg.scheduled_departure_at,
    scheduledArrivalAt: leg.scheduled_arrival_at,
  }, leg.provider_id ? await providerFeeds.get(leg.provider_id)! : {
    vehicles: null, network: null, timetable: null,
  }, now)));
  res.json({ data: { journeyId: req.params.id, checkedAt: new Date(now).toISOString(), segments } });
}));

// Passenger navigation lifecycle owns journeys.state and its navigation pointer only.
// Booking and journey-leg business states remain controlled by their dedicated APIs.
app.post('/api/v1/journeys/:id/activate', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    throw new ApiError(400, 'invalid Journey ID', 'invalid_journey_id');
  }
  const requestedLegId = req.body?.legId;
  if (requestedLegId !== undefined && requestedLegId !== null
    && (typeof requestedLegId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedLegId))) {
    throw new ApiError(400, 'invalid Journey leg ID', 'invalid_journey_leg_id');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ state: string; current_leg_id: string | null; started_at: Date | null }>(
      'SELECT state,current_leg_id,started_at FROM journeys WHERE id=$1 AND user_id=$2 FOR UPDATE', [req.params.id, req.userId],
    );
    const journey = rows[0];
    if (!journey) throw new ApiError(404, 'Journey not found');

    let requestedLeg: string | null = null;
    if (typeof requestedLegId === 'string') {
      const leg = await client.query<{ id: string }>(
        'SELECT id FROM journey_legs WHERE id=$1 AND journey_id=$2 FOR SHARE', [requestedLegId, req.params.id],
      );
      if (!leg.rows[0]) throw new ApiError(400, 'Journey leg does not belong to this journey', 'invalid_journey_leg');
      requestedLeg = leg.rows[0].id;
    }

    if (journey.state === 'ACTIVE' || journey.state === 'TRANSFER') {
      await client.query('COMMIT');
      res.json({ data: { id: req.params.id, state: journey.state, currentLegId: journey.current_leg_id, startedAt: journey.started_at }, replayed: true });
      return;
    }
    if (['COMPLETED','CANCELLED','FAILED'].includes(journey.state)) {
      throw new ApiError(409, 'a finished journey cannot be activated', 'journey_already_finished');
    }

    let currentLegId = requestedLeg ?? journey.current_leg_id;
    if (!currentLegId) {
      const firstLeg = await client.query<{ id: string }>(
        'SELECT id FROM journey_legs WHERE journey_id=$1 ORDER BY ordinal LIMIT 1 FOR SHARE', [req.params.id],
      );
      currentLegId = firstLeg.rows[0]?.id ?? null;
    }
    const activated = await client.query<{ started_at: Date }>(
      `UPDATE journeys SET state='ACTIVE',started_at=COALESCE(started_at,now()),current_leg_id=$2,updated_at=now()
       WHERE id=$1 AND user_id=$3 RETURNING started_at`, [req.params.id, currentLegId, req.userId],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)',
      [req.userId, 'journey.activated', 'journey', req.params.id]);
    await insertRealtimeOutbox(client, 'journey.updated', `journey.updated:activate:${req.params.id}:${crypto.randomUUID()}`,
      [req.userId!], { journey_id: req.params.id, ...(currentLegId ? { journey_leg_id: currentLegId } : {}), state: 'ACTIVE' });
    await client.query('COMMIT');
    res.json({ data: { id: req.params.id, state: 'ACTIVE', currentLegId, startedAt: activated.rows[0]?.started_at ?? null } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/journeys/:id/end', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    throw new ApiError(400, 'invalid Journey ID', 'invalid_journey_id');
  }
  const outcome = req.body?.outcome;
  if (outcome !== 'COMPLETED' && outcome !== 'CANCELLED') {
    throw new ApiError(400, 'outcome must be COMPLETED or CANCELLED', 'invalid_journey_outcome');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Booking lifecycle endpoints lock booking rows before they lock journeys. Keep the
    // same lock order here to avoid a journey↔booking deadlock during start/completion.
    await client.query(
      `SELECT b.id FROM journey_legs l JOIN journeys j ON j.id=l.journey_id
         JOIN bookings b ON b.id=l.booking_id
        WHERE j.id=$1 AND j.user_id=$2 AND b.status IN ('confirmed','boarding','in_progress')
        ORDER BY b.id FOR UPDATE OF b`, [req.params.id, req.userId],
    );
    const { rows } = await client.query<{ state: string; started_at: Date | null; completed_at: Date | null }>(
      'SELECT state,started_at,completed_at FROM journeys WHERE id=$1 AND user_id=$2 FOR UPDATE', [req.params.id, req.userId],
    );
    const journey = rows[0];
    if (!journey) throw new ApiError(404, 'Journey not found');

    // Recheck after acquiring the journey lock: a booking creation transaction can hold
    // the journey first, insert its booking, and commit before this transaction locks it.
    const activeBookings = await client.query<{ id: string; status: string }>(
      `SELECT b.id,b.status FROM journey_legs l JOIN bookings b ON b.id=l.booking_id
        WHERE l.journey_id=$1 AND b.status IN ('confirmed','boarding','in_progress')
        ORDER BY b.id`, [req.params.id],
    );
    if (activeBookings.rows.length > 0) {
      throw new ApiError(409, 'end or cancel linked bookings before ending this journey', 'booking_lifecycle_active');
    }

    if (journey.state === outcome) {
      await client.query('COMMIT');
      res.json({ data: { id: req.params.id, state: journey.state, startedAt: journey.started_at, completedAt: journey.completed_at }, replayed: true });
      return;
    }
    if (!['PLANNED','PARTIALLY_RESERVED','READY','ACTIVE','TRANSFER','REPLANNING'].includes(journey.state)) {
      throw new ApiError(409, 'a finished journey cannot be ended again', 'journey_already_finished');
    }
    if (outcome === 'COMPLETED' && !journey.started_at) {
      throw new ApiError(409, 'start the journey before completing it', 'journey_not_started');
    }

    const written = await client.query<{ started_at: Date | null; completed_at: Date | null }>(
      `UPDATE journeys SET state=$2,completed_at=CASE WHEN $2='COMPLETED' THEN COALESCE(completed_at,now()) ELSE completed_at END,updated_at=now()
       WHERE id=$1 AND user_id=$3 RETURNING started_at,completed_at`, [req.params.id, outcome, req.userId],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)',
      [req.userId, `journey.${outcome === 'COMPLETED' ? 'completed' : 'cancelled'}`, 'journey', req.params.id]);
    await insertRealtimeOutbox(client, 'journey.updated', `journey.updated:end:${req.params.id}:${outcome}`,
      [req.userId!], { journey_id: req.params.id, state: outcome });
    await client.query('COMMIT');
    const result = written.rows[0] ?? { started_at: journey.started_at, completed_at: journey.completed_at };
    res.json({ data: { id: req.params.id, state: outcome, startedAt: result.started_at, completedAt: result.completed_at } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/journeys/search', requireAuth, asyncHandler(async (req, res) => {
  let search;
  try {
    search = parseJourneySearchRequest(req.body);
  } catch (error) {
    if (error instanceof TypeError) throw new ApiError(400, error.message, 'invalid_journey_search');
    throw error;
  }
  const [originLon, originLat] = search.origin.coordinates;
  const [destinationLon, destinationLat] = search.destination.coordinates;
  const routeDistanceMeters = (() => {
    const radians = (value: number) => value * Math.PI / 180;
    const dLat = radians(destinationLat - originLat), dLon = radians(destinationLon - originLon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(originLat)) * Math.cos(radians(destinationLat)) * Math.sin(dLon / 2) ** 2;
    return 6_371_000 * 2 * Math.asin(Math.sqrt(h));
  })();
  // City transit should be bounded to a useful passenger search horizon by
  // default. Intercity journeys keep the full-day horizon; an explicit user
  // preference always overrides this default.
  const maximumSearchDurationSeconds = search.preferences.maxTotalDurationSeconds
    ?? (routeDistanceMeters <= 30_000 ? 6 * 60 * 60 : 24 * 60 * 60);
  const corridorWidthMeters = Math.max(12_000, Math.min(60_000, routeDistanceMeters * 0.2));
  const { rows } = await pool.query<{
    offer_id: string; driver_id: string; driver_name: string; vehicle_id: string;
    origin_name: string; destination_name: string; origin_lon: number; origin_lat: number;
    destination_lon: number; destination_lat: number; departure_at: Date; arrival_at: Date | null;
    duration_s: number; distance_m: number; route_source: string; price_per_seat_minor: number; fare_basis: string;
    currency: string; available_seats: number; average_rating: number | null; review_count: number;
    vehicle_make: string; vehicle_model: string; created_at: Date; snapshot_at: Date;
    origin_offset_m: number; destination_offset_m: number; route_geojson: string | null;
  }>(
    `SELECT o.id AS offer_id,o.driver_id,u.display_name AS driver_name,o.vehicle_id,
            o.origin_name,o.destination_name,ST_X(o.origin::geometry) AS origin_lon,ST_Y(o.origin::geometry) AS origin_lat,
            ST_X(o.destination::geometry) AS destination_lon,ST_Y(o.destination::geometry) AS destination_lat,
            ST_Distance(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography) AS origin_offset_m,
            ST_Distance(o.destination,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography) AS destination_offset_m,
            o.departure_at,o.arrival_at,o.duration_s,o.distance_m,o.route_source,o.price_per_seat_minor,o.fare_basis,o.currency,o.available_seats,
            ST_AsGeoJSON(o.route) AS route_geojson,
            ratings.average_rating,ratings.review_count,v.make AS vehicle_make,v.model AS vehicle_model,o.created_at,now() AS snapshot_at
       FROM offers o JOIN users u ON u.id=o.driver_id JOIN vehicles v ON v.id=o.vehicle_id
       LEFT JOIN LATERAL (SELECT round(avg(r.rating)::numeric,2) AS average_rating,count(*)::int AS review_count FROM reviews r WHERE r.target_id=o.driver_id) ratings ON true
      WHERE o.status='published' AND o.departure_at >= $5 AND o.departure_at <= $5::timestamptz+interval '120 minutes'
        AND o.available_seats >= $6 AND o.driver_id<>$7 AND o.route IS NOT NULL
        AND o.duration_s IS NOT NULL AND o.duration_s>0 AND o.distance_m IS NOT NULL AND o.distance_m>0
        AND o.route_source IS NOT NULL AND o.route_source<>'development_unrouted' AND $8::boolean
        AND ((ST_DWithin(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,25000)
              AND ST_DWithin(o.destination,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,25000))
          OR ST_DWithin(o.route::geography,
              ST_MakeLine(ST_SetSRID(ST_MakePoint($1,$2),4326),ST_SetSRID(ST_MakePoint($3,$4),4326))::geography,$9))
        AND o.departure_at>now()
      ORDER BY o.departure_at ASC LIMIT 101`,
    [search.origin.coordinates[0], search.origin.coordinates[1], search.destination.coordinates[0], search.destination.coordinates[1], search.departureAt, search.passengers, req.userId ?? '00000000-0000-0000-0000-000000000000',
      search.preferences.allowCommunity !== false && journeyTransportTypeSelected('carpool', search.preferences.allowedTransportTypes), corridorWidthMeters],
  );

  let candidateGenerationTruncated = rows.length > 100;
  let resultSamplingTruncated = false;
  const gtfsTruncation: GtfsItinerarySearchTruncation = {
    stopSelection: false, candidateGraph: false, searchBudget: false, searchStepLimit: false,
    candidatePoolLimit: false, candidateSampling: false, responsePage: false,
  };
  const recordGtfsTruncation = (truncation: GtfsItinerarySearchTruncation) => {
    for (const key of Object.keys(gtfsTruncation) as Array<keyof GtfsItinerarySearchTruncation>) {
      gtfsTruncation[key] ||= truncation[key];
    }
  };
  const candidates = rows.slice(0, 100).flatMap((offer): Array<JourneyOption & { source: typeof offer; departureAt: Date; arrivalAt: Date; totalPriceMinor: number; waitingSeconds: number }> => {
    if (search.preferences.preferredVehicleClass || search.preferences.allowCommunity === false
      || !journeyTransportTypeSelected('carpool', search.preferences.allowedTransportTypes)) return [];
    const maxDirectCarpoolOffset = routeDistanceMeters > 30_000 ? 5_000 : 2_500;
    if (offer.origin_offset_m > maxDirectCarpoolOffset || offer.destination_offset_m > maxDirectCarpoolOffset) return [];
    const arrivalAt = offer.arrival_at ?? new Date(offer.departure_at.getTime() + offer.duration_s * 1000);
    const durationSeconds = Math.ceil((arrivalAt.getTime() - search.departureAt.getTime()) / 1000);
    const waitingSeconds = Math.max(0, Math.ceil((offer.departure_at.getTime() - search.departureAt.getTime()) / 1000));
    const totalPriceMinor = offer.fare_basis === 'TOTAL_ALL'
      ? Number(offer.price_per_seat_minor)
      : Number(offer.price_per_seat_minor) * search.passengers;
    const rating = offer.average_rating === null ? null : Number(offer.average_rating);
    if (!Number.isSafeInteger(totalPriceMinor) || totalPriceMinor < 0 || durationSeconds <= 0) return [];
    if (search.preferences.maxPriceMinor !== undefined && totalPriceMinor > search.preferences.maxPriceMinor) return [];
    if (search.preferences.maxTotalDurationSeconds !== undefined && durationSeconds > search.preferences.maxTotalDurationSeconds) return [];
    if (search.preferences.minDriverRating !== undefined && search.preferences.minDriverRating > 0
      && (rating === null || offer.review_count < 1 || rating < search.preferences.minDriverRating)) return [];
    return [{
      id: offer.offer_id, diversityKey: `offer:${offer.offer_id}`, source: offer, departureAt: offer.departure_at, arrivalAt,
      durationSeconds, waitingSeconds, priceMinor: totalPriceMinor, transfers: 0, walkingMeters: 0,
      reliability: null, transferRisk: 0, comfort: null, legs: [{ mode: 'COMMUNITY' }], totalPriceMinor,
    }];
  });

  const userFacingStrategies: JourneyStrategy[] = ['BALANCED', 'FASTEST', 'CHEAPEST'];
  const strategies: JourneyStrategy[] = [search.strategy, ...userFacingStrategies.filter((strategy) => strategy !== search.strategy)];
  const preferenceValues = search.preferences;
  const configuredTransferBufferSeconds = Math.max(
    preferenceValues.minimumTransferBufferSeconds ?? DEFAULT_MINIMUM_TRANSFER_BUFFER_SECONDS,
    DEFAULT_MINIMUM_TRANSFER_BUFFER_SECONDS,
  );
  const walkingRoutingConfigured = walkingRoutingEnabled();
  const walkingRouteBudget = createWalkingRouteBudget();
  const providerErrors: string[] = [];
  // Door-to-door walking is a real route option, not merely a connector between transit stops.
  // Keep this bounded to local trips and only accept measured geometry from the configured foot graph.
  let directWalkingCandidate: DirectWalkingCandidate | null = null;
  const directWalkingEndpoint = routeDistanceMeters > 0 && routeDistanceMeters <= MAX_DIRECT_WALK_CANDIDATE_STRAIGHT_LINE_METERS
    ? walkingEndpointFor(search.origin.coordinates, search.destination.coordinates) : null;
  if (walkingRoutingConfigured && routeDistanceMeters > 0 && routeDistanceMeters <= MAX_DIRECT_WALK_CANDIDATE_STRAIGHT_LINE_METERS) {
    const walkingEndpoint = directWalkingEndpoint;
    if (walkingEndpoint) {
      const path = await routePedestrianPath(search.origin.coordinates, search.destination.coordinates,
        walkingEndpoint, walkingRouteBudget);
      const geometryConnectsEndpoints = path ? directWalkingGeometryConnectsEndpoints({
        path, origin: search.origin.coordinates, destination: search.destination.coordinates,
      }) : false;
      directWalkingCandidate = path && geometryConnectsEndpoints ? createDirectWalkingCandidate({
        id: `walking:${search.origin.coordinates.join(',')}>${search.destination.coordinates.join(',')}`,
        path,
        origin: search.origin.coordinates,
        destination: search.destination.coordinates,
        maximumWalkingMeters: preferenceValues.maxWalkingMeters,
        maximumDurationSeconds: preferenceValues.maxTotalDurationSeconds,
      }) : null;
      if (!path) providerErrors.push('Пішохідний маршрутизатор не підтвердив прямий шлях; показано лише інші перевірені варіанти.');
      else if (!geometryConnectsEndpoints) providerErrors.push('Пішохідний маршрутизатор прив’язав точки до дороги надто далеко; неповну геометрію не показано як точний маршрут.');
    } else providerErrors.push('Немає налаштованої пішохідної мережі для цих точок; пішохідний варіант не перевірено.');
  }
  let gtfsSecondarySearchUnavailable = false;
  const { rows: discoveredGtfsProviders } = await pool.query<{ id: string; name: string; city: string; feed_url: string; realtime_url: string | null; last_report: { bbox?: [number, number, number, number]; counts?: Record<string, number> } }>(
    `SELECT id,name,city,feed_url,realtime_url,last_report FROM mobility_providers
      WHERE provider_type='public_transit' AND source_type='gtfs' AND access='open'
        AND status='enabled' AND health IN ('healthy','degraded')
      ORDER BY priority,name`,
  );
  const transitAllowed = (mode: TransitJourneyMode) => journeySearchTransitModeAllowed(mode, search.preferences);
  const allowedTransitModes = JOURNEY_SEARCH_TRANSIT_MODES.filter(transitAllowed);
  const providerSelection = selectGtfsProvidersInRouteCorridor(
    allowedTransitModes.length > 0 ? discoveredGtfsProviders : [],
    search.origin.coordinates, search.destination.coordinates, corridorWidthMeters,
  );
  if (providerSelection.truncated) candidateGenerationTruncated = true;
  // Do not prune a feed by cached `last_report.counts`: a validated report can
  // predate a feed refresh or route classifier fix. The worker parses the
  // current feed and applies the selected modes to actual scheduled itineraries.
  const eligibleGtfsProviders = providerSelection.providers;
  const providerMetadata = new Map<string, { name: string; routeGeometrySource?: 'gtfs_shape' | 'official_geojson' }>(
    eligibleGtfsProviders.map((provider) => [provider.id, { name: provider.name }]),
  );
  const makeGtfsLegMetadata = (input: {
    mode: string;
    source: string;
    routeGeometry?: Array<[number, number]>;
    routeGeometrySource?: 'gtfs_shape' | 'official_geojson';
    stops?: unknown;
    metadata: Record<string, unknown>;
  }) => legProvenanceMetadata({
    mode: input.mode,
    source: input.source,
    routeGeometry: input.routeGeometry,
    stops: input.stops,
    metadata: {
      ...input.metadata,
      ...(input.routeGeometry ? {
        routeGeometrySource: input.routeGeometrySource ?? 'gtfs_shape',
        routeGeometry: input.routeGeometry,
      } : {}),
    },
  });
  const kyivMetroBounds: [number, number, number, number] = [30.1, 50.1, 31.0, 50.8];
  const shouldLoadKyivMetro = allowedTransitModes.includes('METRO')
    && bboxIntersectsRouteCorridor(kyivMetroBounds, search.origin.coordinates, search.destination.coordinates, corridorWidthMeters);
  // Pass the source definitions to the worker so it owns the parsed schedule and
  // keeps CPU-heavy timetable searches away from the API event loop.
  const kyivMetroSourcesTask = shouldLoadKyivMetro ? (async (): Promise<GtfsWorkerMetroSources> => {
    const { rows } = await pool.query<{ id: string; name: string; city: string; feed_url: string; source_ref: string | null; source_type: string }>(
      `SELECT id,name,city,feed_url,source_ref,source_type FROM mobility_providers
        WHERE city='Київ' AND provider_type='public_transit' AND source_type IN ('rest','geojson')
          AND status='enabled' AND name ILIKE '%метро%'
        ORDER BY priority,name`);
    const stations = rows.find((row) => row.source_type === 'geojson' && row.name.toLocaleLowerCase('uk-UA').includes('метро (станції)'));
    const route = rows.find((row) => row.source_type === 'geojson' && row.name.toLocaleLowerCase('uk-UA').includes('метро (геометрія ліній)'));
    const scheduleSources = rows.filter((row) => row.source_type === 'rest' && row.name.toLocaleLowerCase('uk-UA').includes('метро'));
    if (!stations || !route || scheduleSources.length < 3) throw new Error('Київські джерела станцій, геометрії, розкладу або пересадок не зареєстровані чи вимкнені');
    return { stationSource: stations, routeSource: route, scheduleSources };
  })() : null;
  type SearchItinerary = GtfsItinerary & Partial<Pick<WalkingRoutedItinerary,
    'accessWalk' | 'egressWalk' | 'transferWalks' | 'walkingRoutesVerified' | 'walkingRoutesUnconfirmed' | 'walkReachExtended'>>;
  const fareForPassengerCount = (itinerary: SearchItinerary): SearchItinerary => {
    if (search.passengers === 1) return itinerary;
    const fare = itinerary.fare ? scaleGtfsFareForPassengers(itinerary.fare, search.passengers) : null;
    const cashFare = scaleCashFareForPassengers(itinerary.cashFare, search.passengers);
    if (fare === itinerary.fare && cashFare === itinerary.cashFare) return itinerary;
    return { ...itinerary, fare, cashFare };
  };
  let metroSources: GtfsWorkerMetroSources | undefined;
  if (kyivMetroSourcesTask) {
    try {
      metroSources = await kyivMetroSourcesTask;
      providerMetadata.set(metroSources.routeSource.id, { name: 'Київ — метро (офіційний інтервальний розклад)',
        routeGeometrySource: 'official_geojson' });
    } catch (error) {
      providerErrors.push(`Київське метро: ${error instanceof Error ? error.message : 'відкриті дані тимчасово недоступні'}`);
    }
  }
  let gtfsWorkerSearch: Awaited<ReturnType<typeof gtfsSearchWorker.search>> = { descriptors: [], errors: [], searches: [] };
  let transitSearchFailed = false;
  const transitCandidateBudget = resolveTransitCandidateBudget(process.env.JOURNEY_TRANSIT_CANDIDATE_LIMIT);
  // Oblast centres routinely sit several kilometres from their railway station
  // (Zaporizhzhia 9.1 km, Vinnytsia 6.4 km). A 5 km intercity reach dropped
  // every such region from the timetable graph even where a direct train exists.
  const intercityEndpointWalkingMeters = routeDistanceMeters > 30_000 ? 15_000 : undefined;
  const standardTransitAccessWalkingMeters = intercityEndpointWalkingMeters ?? DEFAULT_MAX_ACCESS_WALKING_METERS;
  const standardTransitEgressWalkingMeters = intercityEndpointWalkingMeters ?? DEFAULT_MAX_EGRESS_WALKING_METERS;
  // The walking preference is a reach bound too: a pin in the middle of a block must not read
  // as "no routes" while a stop sits 1.2 km away. Capped expansion, never a shrink.
  const transitAccessWalkingMeters = effectiveWalkingReachMeters(
    intercityEndpointWalkingMeters ?? DEFAULT_MAX_ACCESS_WALKING_METERS, search.preferences.maxWalkingMeters);
  const transitEgressWalkingMeters = effectiveWalkingReachMeters(
    intercityEndpointWalkingMeters ?? DEFAULT_MAX_EGRESS_WALKING_METERS, search.preferences.maxWalkingMeters);
  // Those two numbers are straight-line stop-reach radii: they decide which stops the timetable
  // search may look at. The legs they then cap are street paths, and a confirmed foot route leaves
  // a block at more than the crow-flight line. Without the allowance the Lviv search measured at
  // 2026-11-03 generated 100 real itineraries and returned none, because a 1 594 m walk to a stop
  // 1 243 m away was rejected by the 1 500 m line that had selected that very stop.
  const walkStreetDetourAllowance = search.preferences.maxWalkingMeters === undefined
    ? STREET_WALKING_DETOUR_ALLOWANCE : 1;
  // A walk limit the passenger typed is a street distance and stays a hard cap. The engine's own
  // radii are not a request at all, so when no stop lies inside one, the closest stop there is
  // becomes the fallback budget — bounded by the same ceiling a passenger may explicitly ask for,
  // and every journey built on it is disclosed as needing a longer walk than planned.
  const explicitWalkLimit = search.preferences.maxWalkingMeters !== undefined;
  const directOnlyWalkingPolicy = resolveDirectOnlyWalkingPolicy({
    maximumTransfers: search.preferences.maxTransfers,
    walkingRoutingConfigured,
    standardAccessMeters: standardTransitAccessWalkingMeters,
    standardEgressMeters: standardTransitEgressWalkingMeters,
    baseAccessMeters: transitAccessWalkingMeters,
    baseEgressMeters: transitEgressWalkingMeters,
    explicitTotalWalkingLimitMeters: search.preferences.maxWalkingMeters,
  });
  const extendedTransitAccessWalkingMeters = explicitWalkLimit
    ? Math.max(transitAccessWalkingMeters, directOnlyWalkingPolicy.maximumAccessMeters)
    : Math.max(transitAccessWalkingMeters, directOnlyWalkingPolicy.maximumAccessMeters, MAX_PREFERENCE_WALKING_RADIUS_METERS);
  const extendedTransitEgressWalkingMeters = explicitWalkLimit
    ? Math.max(transitEgressWalkingMeters, directOnlyWalkingPolicy.maximumEgressMeters)
    : Math.max(transitEgressWalkingMeters, directOnlyWalkingPolicy.maximumEgressMeters, MAX_PREFERENCE_WALKING_RADIUS_METERS);
  const shouldRunWorkerSearch = shouldSearchGtfsTimetables({
    routeDistanceMeters,
    eligibleProviderCount: eligibleGtfsProviders.length,
    hasMetroSource: Boolean(metroSources),
  });
  const gtfsSearchInput = {
    providerId: 'worker', providerName: 'worker', origin: search.origin.coordinates, destination: search.destination.coordinates,
    earliestDeparture: search.departureAt,
    latestDeparture: new Date(search.departureAt.getTime() + (routeDistanceMeters > 30_000 ? Math.min(maximumSearchDurationSeconds, 24 * 3600) * 1000 : 120 * 60_000)),
    limit: transitCandidateBudget,
    maximumJourneySeconds: maximumSearchDurationSeconds,
    maximumTransfers: Math.min(search.preferences.maxTransfers ?? MAX_GTFS_TRANSFERS, MAX_GTFS_TRANSFERS),
    maximumWaitSeconds: routeDistanceMeters > 30_000
      ? maximumSearchDurationSeconds
      : maximumGtfsWaitWithinJourney(maximumSearchDurationSeconds),
    minimumTransferBufferSeconds: configuredTransferBufferSeconds,
    maximumAccessWalkingMeters: transitAccessWalkingMeters,
    maximumEgressWalkingMeters: transitEgressWalkingMeters,
    maximumTransferWalkingMeters: DEFAULT_MAX_TRANSFER_WALKING_METERS,
    ...(search.preferences.maxWalkingMeters !== undefined
      ? { maximumTotalWalkingMeters: search.preferences.maxWalkingMeters } : {}),
    allowedModes: allowedTransitModes, allowedTransportTypes: search.preferences.allowedTransportTypes,
  };
  const gtfsWorkerProviders = eligibleGtfsProviders.map((provider) => ({ id: provider.id, name: provider.name, city: provider.city,
    feedUrl: provider.feed_url, ...(provider.realtime_url ? { realtimeUrl: provider.realtime_url } : {}) }));
  try {
    if (shouldRunWorkerSearch) {
      gtfsWorkerSearch = await gtfsSearchWorker.search(gtfsSearchInput, gtfsWorkerProviders, metroSources);
      // A long intercity timetable may only be reachable on the next service day:
      // the earliest departure inside 24 h can be a connection that the 24 h
      // journey horizon still cuts off, and a nationwide rail query can exhaust
      // the shared segment budget before its sparse long-distance trips are
      // admitted. Retry once, with national feeds only and a 36 h window, when
      // the first pass produced nothing at all — an answered corridor never pays
      // for a second search, and city feeds cannot multiply the retry graph.
      const primaryItineraryCount = gtfsWorkerSearch.searches.reduce((total, entry) => total + entry.itineraries.length, 0);
      if (!transitSearchFailed && primaryItineraryCount === 0 && routeDistanceMeters >= LONG_DISTANCE_FALLBACK_MIN_METERS) {
        const nationalProviders = gtfsWorkerProviders.filter((provider) => {
          const source = eligibleGtfsProviders.find((item) => item.id === provider.id);
          const box = source?.last_report?.bbox;
          return Boolean(box && (box[2] - box[0] > 3 || box[3] - box[1] > 3));
        });
        if (nationalProviders.length) {
          const fallbackInput = {
            ...gtfsSearchInput,
            latestDeparture: new Date(search.departureAt.getTime() + LONG_DISTANCE_FALLBACK_HORIZON_SECONDS * 1000),
            maximumJourneySeconds: LONG_DISTANCE_FALLBACK_HORIZON_SECONDS,
            maximumWaitSeconds: LONG_DISTANCE_FALLBACK_HORIZON_SECONDS,
          };
          const fallback = await gtfsSearchWorker.search(fallbackInput, nationalProviders, metroSources);
          if (fallback.searches.some((entry) => entry.itineraries.length > 0)) {
            gtfsWorkerSearch = {
              descriptors: fallback.descriptors,
              errors: [...gtfsWorkerSearch.errors, ...fallback.errors],
              searches: fallback.searches,
            };
          }
        }
      }
    }
  } catch (error) {
    // The worker rejecting means no transit provider was searched at all; the corridor says
    // nothing about provider coverage, so this must not degrade into "no routes here".
    transitSearchFailed = true;
    // The passenger-visible message stays generic, but the reason must be observable: without
    // it a worker that searched 100 itineraries and then threw looks like an empty corridor.
    console.log(JSON.stringify({
      level: 'warn',
      event: 'journey.transit_search_failed',
      errorName: error instanceof Error ? error.name : 'unknown',
      errorMessage: error instanceof Error ? error.message : String(error),
      providers: eligibleGtfsProviders.length,
      candidateBudget: transitCandidateBudget,
    }));
    providerErrors.push(`GTFS-пошук тимчасово недоступний${error instanceof Error && error.message.includes('capacity') ? ': черга заповнена' : ''}; інші типи маршрутів перевіряються окремо`);
  }
  let mergedFeedGroups: GtfsWorkerGroup[] = gtfsWorkerSearch.descriptors;
  const recordedGtfsErrors = new Set<string>();
  const recordGtfsErrors = (errors: typeof gtfsWorkerSearch.errors): void => {
    for (const error of errors) {
      const key = `${error.providerId ?? ''}:${error.kind}:${error.name}:${error.detail ?? ''}`;
      if (recordedGtfsErrors.has(key)) continue;
      recordedGtfsErrors.add(key);
      if (error.kind === 'realtime') providerErrors.push(`${error.name}: GTFS-Realtime відхилено (${error.detail ?? 'дані неповні'}); використовується розклад`);
      else if (error.providerId && providerMetadata.has(error.providerId)) providerErrors.push(`${error.name}: розклад тимчасово недоступний`);
      else providerErrors.push(`${error.name}: відкриті дані тимчасово недоступні`);
    }
  };
  recordGtfsErrors(gtfsWorkerSearch.errors);
  let scheduledCandidates: SearchItinerary[] = [];
  let pedestrianRoutesUnavailable = false;
  let pedestrianCandidatesRejected = false;
  let pedestrianRoutingCoverageUnavailable = false;
  let hasUnpricedTransitCandidates = false;
  let walkReachExtendedCandidates = 0;
  const walkRejections = createWalkingRejectionReasons();
  const routeTransitItinerary = async (
    itinerary: GtfsItinerary,
    origin: [number, number],
    destination: [number, number],
    routeBudget: ReturnType<typeof createWalkingRouteBudget>,
    requireMeasuredWalks: boolean,
  ): Promise<SearchItinerary | null> => {
    const first = itinerary.segments[0];
    const last = itinerary.segments.at(-1);
    if (!first || !last) return null;
    const requiredWalkingConnections = [
      ...(first.distanceToOriginStopMeters > 0 ? [{ from: origin, to: first.originStop.coordinates }] : []),
      ...(last.distanceFromDestinationStopMeters > 0 ? [{ from: last.destinationStop.coordinates, to: destination }] : []),
      ...itinerary.transferWalkingMeters.flatMap((meters, index) => {
        const previous = itinerary.segments[index];
        const next = itinerary.segments[index + 1];
        return previous && next && !itinerary.transferInSeat[index] && meters > 0 && !itinerary.transferWalkingGeometries[index]
          ? [{ from: previous.destinationStop.coordinates, to: next.originStop.coordinates }]
          : [];
      }),
    ];
    // The router list can cover several cities without covering all of Ukraine.
    // Do not discard a valid published timetable because another region has no
    // foot graph; keep its walk distance marked estimated and publish no path line.
    if (!hasPedestrianRouterCoverage(requiredWalkingConnections)) {
      if (requireMeasuredWalks) return null;
      pedestrianRoutingCoverageUnavailable = true;
      return itinerary;
    }
    if (!walkingRoutingConfigured) {
      if (requireMeasuredWalks && (first.distanceToOriginStopMeters > 0 || last.distanceFromDestinationStopMeters > 0
        || itinerary.transferWalkingMeters.some((meters, index) => meters > 0 && !itinerary.transferInSeat[index]
          && !itinerary.transferWalkingGeometries[index]))) return null;
      return itinerary;
    }
    // Each leg resolves its own foot graph. When a configured graph set does not cover the
    // pair, that walk is unroutable and must not fall through to a global fallback router;
    // it stays null so the leg keeps its estimate and is reported as unconfirmed.
    const routeLeg = (from: [number, number], to: [number, number]) => {
      const endpoint = walkingEndpointFor(from, to);
      if (!endpoint) {
        walkRejections.unroutableWalkPair += 1;
        return Promise.resolve(null);
      }
      return routePedestrianPath(from, to, endpoint, routeBudget);
    };
    const transferRequests = itinerary.transferWalkingMeters.map(async (meters, index) => {
      const previous = itinerary.segments[index];
      const next = itinerary.segments[index + 1];
      if (!previous || !next || itinerary.transferInSeat[index] || meters <= 0 || itinerary.transferWalkingGeometries[index]) return null;
      return routeLeg(previous.destinationStop.coordinates, next.originStop.coordinates);
    });
    const [access, egress, ...transfers] = await Promise.all([
      first.distanceToOriginStopMeters > 0
        ? routeLeg(origin, first.originStop.coordinates) : null,
      last.distanceFromDestinationStopMeters > 0
        ? routeLeg(last.destinationStop.coordinates, destination) : null,
      ...transferRequests,
    ]);
    // A carpool pickup has no timetable to fall back on: an unmeasured walk to the
    // meeting point can make the whole combination impossible, so it stays hidden.
    if (requireMeasuredWalks && ((first.distanceToOriginStopMeters > 0 && !access)
      || (last.distanceFromDestinationStopMeters > 0 && !egress)
      || itinerary.transferWalkingMeters.some((meters, index) => meters > 0 && !itinerary.transferInSeat[index]
        && !itinerary.transferWalkingGeometries[index] && !transfers[index]))) return null;
    const routed = applyRoutedWalkingPaths(itinerary, { access, egress, transfers }, {
      maximumAccessMeters: directOnlyWalkingPolicy.requiresConfirmedWalks
        ? directOnlyWalkingPolicy.standardAccessMeters : transitAccessWalkingMeters,
      maximumEgressMeters: directOnlyWalkingPolicy.requiresConfirmedWalks
        ? directOnlyWalkingPolicy.standardEgressMeters : transitEgressWalkingMeters,
      maximumTransferMeters: DEFAULT_MAX_TRANSFER_WALKING_METERS,
      streetDetourAllowance: walkStreetDetourAllowance,
      extendedMaximumAccessMeters: extendedTransitAccessWalkingMeters,
      extendedMaximumEgressMeters: extendedTransitEgressWalkingMeters,
    }, walkRejections);
    if (routed?.walkReachExtended) walkReachExtendedCandidates += 1;
    return routed;
  };

  const directOnlyWalkExceedsStandardReach = (itinerary: SearchItinerary): boolean => {
    const first = itinerary.segments[0];
    const last = itinerary.segments.at(-1);
    return Boolean(first && last && (first.distanceToOriginStopMeters > directOnlyWalkingPolicy.standardAccessMeters
      || last.distanceFromDestinationStopMeters > directOnlyWalkingPolicy.standardEgressMeters));
  };

  for (const itinerarySearch of gtfsWorkerSearch.searches) {
    // Reaching the requested top-N result count is normal ranking behavior;
    // a stop, graph, or search-budget cap means candidate generation was cut short.
    candidateGenerationTruncated ||= itinerarySearch.searchTruncated;
    resultSamplingTruncated ||= itinerarySearch.resultLimitReached;
    recordGtfsTruncation(itinerarySearch.truncation);
    const itineraries = itinerarySearch.itineraries.map(fareForPassengerCount);
    const feasibleItineraries = itineraries.filter((candidate) => candidate.segments.every((segment) => transitAllowed(segment.mode)
      && journeyTransportTypeSelected(segment.transportType, search.preferences.allowedTransportTypes))
      && candidate.segments.every((segment) => transitProviderAllowed(search.preferences, segment.transportType, segment.providerName))
      // Without a foot router, direct-only expansion must not make a nearest-stop estimate look confirmed.
      && (search.preferences.maxTransfers !== 0 || walkingRoutingConfigured
        || ((candidate.segments[0]?.distanceToOriginStopMeters ?? 0) <= standardTransitAccessWalkingMeters
          && (candidate.segments.at(-1)?.distanceFromDestinationStopMeters ?? 0) <= standardTransitEgressWalkingMeters))
      && (walkingRoutingConfigured || (search.preferences.maxWalkingMeters === undefined && search.preferences.maxTotalDurationSeconds === undefined)
        || (candidate.segments[0]?.distanceToOriginStopMeters === 0
          && candidate.segments.at(-1)?.distanceFromDestinationStopMeters === 0
          && candidate.transferWalkingMeters.every((meters, index) => meters === 0 || candidate.transferInSeat[index]
            || Boolean(candidate.transferWalkingGeometries[index]))))
      && (walkingRoutingConfigured || search.preferences.maxWalkingMeters === undefined || candidate.walkingMeters <= search.preferences.maxWalkingMeters)
      && (search.preferences.maxTransfers === undefined || candidate.transfers <= search.preferences.maxTransfers));
    for (const itinerary of feasibleItineraries) {
      const comparableUahFare = itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null;
      if (search.preferences.maxPriceMinor !== undefined) {
        if (comparableUahFare === null) {
          hasUnpricedTransitCandidates = true;
          continue;
        }
        if (comparableUahFare > search.preferences.maxPriceMinor) continue;
      }
      scheduledCandidates.push(itinerary);
    }
  }
  if (walkingRoutingConfigured) {
    const routeStartedAt = Date.now();
    const routeCandidate = async (itinerary: SearchItinerary): Promise<SearchItinerary | null> => {
      const routed = await routeTransitItinerary(itinerary, search.origin.coordinates, search.destination.coordinates, walkingRouteBudget, false);
      if (!routed) {
        pedestrianCandidatesRejected = true;
        return null;
      }
      if (directOnlyWalkingPolicy.requiresConfirmedWalks && directOnlyWalkExceedsStandardReach(routed)
        && !routed.walkingRoutesVerified) {
        pedestrianCandidatesRejected = true;
        return null;
      }
      if (routed.walkingRoutesUnconfirmed && walkingRouteBudget.remaining > 0) pedestrianRoutesUnavailable = true;
      return routed;
    };
    // Route in bounded waves. Issuing the whole candidate pool at once overflows the routing
    // queue, whose rejection path also spends the request budget, so the search would pay for
    // routes that never reached a foot graph and still show estimated walks.
    const candidateBatchSize = walkingRouteCandidateBatchSize();
    const routedCandidates: Array<SearchItinerary | null> = [];
    for (let index = 0; index < scheduledCandidates.length; index += candidateBatchSize) {
      const batch = scheduledCandidates.slice(index, index + candidateBatchSize);
      routedCandidates.push(...await Promise.all(batch.map(routeCandidate)));
    }
    const routed = routedCandidates.filter((itinerary): itinerary is SearchItinerary => itinerary !== null);
    const withinPreferences = routed.filter((itinerary) => {
      if (search.preferences.maxWalkingMeters !== undefined && itinerary.walkingMeters > search.preferences.maxWalkingMeters) {
        walkRejections.overPreferenceWalk += 1;
        return false;
      }
      if (search.preferences.maxTotalDurationSeconds !== undefined
        && itinerary.durationSeconds > search.preferences.maxTotalDurationSeconds) {
        walkRejections.overPreferenceDuration += 1;
        return false;
      }
      return true;
    });
    scheduledCandidates = withinPreferences;
    if (process.env.MARSHGO_GTFS_SEARCH_DEBUG === '1') {
      const walked = withinPreferences.map((itinerary) => itinerary.walkingMeters);
      console.info(JSON.stringify({ event: 'walking.route.debug', candidates: routedCandidates.length,
        retained: scheduledCandidates.length, budgetLimit: walkingRouteBudget.limit, requestsSpent: walkingRouteBudget.spent,
        exhausted: walkingRouteBudget.exhausted, unconfirmed: pedestrianRoutesUnavailable,
        rejected: pedestrianCandidatesRejected, durationMs: Date.now() - routeStartedAt,
        accessCapMeters: transitAccessWalkingMeters, egressCapMeters: transitEgressWalkingMeters,
        preferenceWalkMeters: search.preferences.maxWalkingMeters ?? null,
        streetDetourAllowance: walkStreetDetourAllowance,
        extendedAccessCapMeters: extendedTransitAccessWalkingMeters,
        extendedEgressCapMeters: extendedTransitEgressWalkingMeters,
        beyondStandardReachCandidates: walkReachExtendedCandidates,
        rejections: walkRejections,
        // How close the best confirmed candidate was, so a cap can be judged against reality.
        bestWalkedMeters: walked.length ? Math.min(...walked) : (routed.length ? Math.min(...routed.map(i => i.walkingMeters)) : null) }));
    }
  }

  // A scheduled direct itinerary is usable only after its real street walks are validated. When
  // standard reach produced no feasible direct option, retry bounded endpoint tiers via the same
  // worker singleton and provider list. The worker retains its feed cache across these searches.
  let directOnlyExpansionSkippedByWalkBudget = false;
  if (directOnlyWalkingPolicy.reachTiersMeters.length > 0 && scheduledCandidates.length === 0
    && (eligibleGtfsProviders.length > 0 || metroSources)) {
    try {
      const outcome = await searchWalkingReachUntilFeasible(
        directOnlyWalkingPolicy.reachTiersMeters,
        async (tier) => {
          const radius = Math.max(transitAccessWalkingMeters, transitEgressWalkingMeters, tier);
          const expandedSearch = await gtfsSearchWorker.search({
            ...gtfsSearchInput,
            maximumAccessWalkingMeters: radius,
            maximumEgressWalkingMeters: radius,
          }, gtfsWorkerProviders, metroSources);
          mergedFeedGroups = expandedSearch.descriptors;
          recordGtfsErrors(expandedSearch.errors);
          const expandedCandidates: SearchItinerary[] = [];
          for (const itinerarySearch of expandedSearch.searches) {
            candidateGenerationTruncated ||= itinerarySearch.searchTruncated;
            resultSamplingTruncated ||= itinerarySearch.resultLimitReached;
            recordGtfsTruncation(itinerarySearch.truncation);
            for (const candidate of itinerarySearch.itineraries.map(fareForPassengerCount)) {
              const allowed = candidate.transfers === 0
                && candidate.segments.every((segment) => transitAllowed(segment.mode)
                  && journeyTransportTypeSelected(segment.transportType, search.preferences.allowedTransportTypes)
                  && transitProviderAllowed(search.preferences, segment.transportType, segment.providerName))
                && (search.preferences.maxWalkingMeters === undefined || candidate.walkingMeters <= search.preferences.maxWalkingMeters);
              if (!allowed) continue;
              const comparableUahFare = candidate.fare?.currency === 'UAH' ? candidate.fare.priceMinor : null;
              if (search.preferences.maxPriceMinor !== undefined) {
                if (comparableUahFare === null) {
                  hasUnpricedTransitCandidates = true;
                  continue;
                }
                if (comparableUahFare > search.preferences.maxPriceMinor) continue;
              }
              expandedCandidates.push(candidate);
            }
          }
          return expandedCandidates;
        },
        async (expandedCandidates) => {
          const candidateBatchSize = walkingRouteCandidateBatchSize();
          const feasibleAtTier: SearchItinerary[] = [];
          for (let index = 0; index < expandedCandidates.length; index += candidateBatchSize) {
            const batch = expandedCandidates.slice(index, index + candidateBatchSize);
            const routedBatch = await Promise.all(batch.map(async (candidate) => {
              const routed = await routeTransitItinerary(candidate, search.origin.coordinates, search.destination.coordinates,
                walkingRouteBudget, false);
              if (!routed || (directOnlyWalkExceedsStandardReach(routed) && !routed.walkingRoutesVerified)) {
                pedestrianCandidatesRejected = true;
                return null;
              }
              if (routed.walkingRoutesUnconfirmed && walkingRouteBudget.remaining > 0) pedestrianRoutesUnavailable = true;
              if (search.preferences.maxWalkingMeters !== undefined && routed.walkingMeters > search.preferences.maxWalkingMeters) {
                walkRejections.overPreferenceWalk += 1;
                return null;
              }
              if (search.preferences.maxTotalDurationSeconds !== undefined
                && routed.durationSeconds > search.preferences.maxTotalDurationSeconds) {
                walkRejections.overPreferenceDuration += 1;
                return null;
              }
              return routed;
            }));
            feasibleAtTier.push(...routedBatch.filter((candidate): candidate is SearchItinerary => candidate !== null));
          }
          return feasibleAtTier;
        },
        () => !walkingRouteBudget.exhausted && walkingRouteBudget.remaining > 0,
      );
      scheduledCandidates = outcome.candidates;
      directOnlyExpansionSkippedByWalkBudget = outcome.stoppedByBudget;
      if (process.env.MARSHGO_GTFS_SEARCH_DEBUG === '1') {
        console.info(JSON.stringify({ event: 'journey.direct_only_walk_expansion', tierMeters: outcome.reachMeters,
          attempts: outcome.attempts, feasibleCandidates: outcome.candidates.length,
          stoppedByBudget: outcome.stoppedByBudget, walkingRequestsRemaining: walkingRouteBudget.remaining }));
      }
    } catch (error) {
      transitSearchFailed = true;
      providerErrors.push(`Розширений пошук прямого маршруту тимчасово недоступний${error instanceof Error && error.message.includes('capacity') ? ': черга заповнена' : ''}.`);
    }
  }
  if (walkingRoutingConfigured && pedestrianRoutesUnavailable) {
    providerErrors.push('Пішохідний маршрутизатор не повернув підтверджений шлях для частини варіантів; їхні піші ділянки залишено як оцінку.');
  }
  if (walkingRoutingConfigured && pedestrianCandidatesRejected) {
    providerErrors.push('Частину варіантів відхилено: фактичний час або відстань пішохідного шляху не дозволяє здійснити маршрут.');
  }
  if (walkingRoutingConfigured && (walkingRouteBudget.exhausted || directOnlyExpansionSkippedByWalkBudget)) {
    candidateGenerationTruncated = true;
    providerErrors.push(`Пішохідний маршрутизатор обмежив пошук ${walkingRouteBudget.limit} маршрутами; частину альтернатив не перевірено.`);
  }

  type MicromobilityCandidate = JourneyOption & {
    kind: 'micromobility' | 'micromobility-transit';
    estimate: MicromobilityRouteEstimate;
    itinerary?: SearchItinerary;
    microPosition?: 'before-transit' | 'after-transit';
    departureAt: Date;
    arrivalAt: Date;
    waitingSeconds: number;
    totalPriceMinor: number | null;
  };
  const micromobilityCandidates: MicromobilityCandidate[] = [];
  let hasUnpricedMicromobilityCandidates = false;
  const wantsBike = search.preferences.allowBicycle !== false && journeyTransportTypeSelected('bike', search.preferences.allowedTransportTypes);
  const wantsScooter = search.preferences.allowScooter !== false && journeyTransportTypeSelected('scooter', search.preferences.allowedTransportTypes);
  const rentalProviderFilters = search.preferences.allowedProviderIdsByType;
  const allowedProviderIdsByMode = rentalProviderFilters ? {
    ...(rentalProviderFilters.bike !== undefined ? { BICYCLE: rentalProviderFilters.bike } : {}),
    ...(rentalProviderFilters.scooter !== undefined ? { SCOOTER: rentalProviderFilters.scooter } : {}),
  } : undefined;
  const micromobilityOptions = {
    departureAt: search.departureAt,
    maxWalkToRentalMeters: search.preferences.maxWalkToRentalMeters ?? 900,
    ...(search.preferences.maxWalkingMeters !== undefined ? { maxWalkingMeters: search.preferences.maxWalkingMeters } : {}),
    maxRentalDurationSeconds: search.preferences.maxRentalDurationSeconds ?? 2 * 60 * 60,
    maxCandidates: 6,
    ...(search.preferences.allowedProviderIds ? { allowedProviderIds: search.preferences.allowedProviderIds } : {}),
    ...(allowedProviderIdsByMode ? { allowedProviderIdsByMode } : {}),
    ...(search.preferences.blockedProviderIds ? { blockedProviderIds: search.preferences.blockedProviderIds } : {}),
  };
  const microPoints: RentalRoutePoint[] = [];
  const microNetworks = new Map<string, RentalRouteNetwork>();
  if (wantsBike) {
    const bikeRows = await pool.query<{
      id: string; provider_id: string; provider_name: string; network_id: string; compatibility_status: RentalRouteNetwork['compatibilityStatus'];
      return_rule: RentalRouteNetwork['returnRule']; return_rule_source: RentalRouteNetwork['returnRuleSource']; provider_ids: string[];
      enabled: boolean; integration_status: string; commercial_permissions: string;
      name: string | null; lon: number; lat: number; pickup_allowed: boolean | null; dropoff_allowed: boolean | null; availability: RentalRoutePoint['availability']; source: string;
    }>(
      `SELECT r.id::text,r.provider_id,mo.provider_name,n.network_id,n.compatibility_status,n.return_rule,n.return_rule_source,n.provider_ids,
              mo.enabled,mo.integration_status,mo.commercial_permissions,
              r.name,ST_X(ST_PointOnSurface(r.geom)::geometry) AS lon,ST_Y(ST_PointOnSurface(r.geom)::geometry) AS lat,
              r.pickup_allowed,r.dropoff_allowed,r.availability,r.source
         FROM rental_locations r JOIN mobility_operators mo ON mo.provider_id=r.provider_id
         JOIN mobility_networks n ON n.network_id=r.network_id
        WHERE r.mode='BICYCLE' AND r.source IN ('OSM','MANUAL') AND n.compatibility_status='CONFIRMED'
          AND mo.enabled IS TRUE AND mo.integration_status IN ('ACTIVE_STATIC','ACTIVE_LIVE')
          AND mo.commercial_permissions IN ('CONFIRMED','ATTRIBUTION_REQUIRED')
          AND n.return_rule='ANY_NETWORK_LOCATION' AND n.return_rule_source='OWNER_ATTESTED'
          AND r.provider_id=ANY(n.provider_ids)
          AND ST_DWithin(r.geom::geography,ST_MakeLine(ST_SetSRID(ST_MakePoint($1,$2),4326),ST_SetSRID(ST_MakePoint($3,$4),4326))::geography,$5)
        ORDER BY ST_Distance(r.geom::geography,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography) LIMIT 2000`,
      [originLon, originLat, destinationLon, destinationLat, Math.max(15_000, corridorWidthMeters)],
    );
    for (const row of bikeRows.rows) {
      microNetworks.set(row.network_id, { networkId: row.network_id, providerIds: row.provider_ids,
        compatibilityStatus: row.compatibility_status, returnRule: row.return_rule, returnRuleSource: row.return_rule_source });
      microPoints.push({ id: row.id, providerId: row.provider_id, providerName: row.provider_name, networkId: row.network_id,
        name: row.name ?? row.provider_name, coordinates: [Number(row.lon), Number(row.lat)], mode: 'BICYCLE',
        pickupAllowed: row.pickup_allowed, dropoffAllowed: row.dropoff_allowed, availability: row.availability, source: row.source });
    }
  }
  const scooterRouteProviders: ScooterRouteProvider[] = [];
  if (wantsScooter) {
    const { rows: scooterProviders } = await pool.query<{
      id: string; provider_id: string; provider_name: string; feed_url: string; country: string; network_id: string;
      provider_ids: string[]; compatibility_status: RentalRouteNetwork['compatibilityStatus']; return_rule: RentalRouteNetwork['returnRule'];
    }>(
      `SELECT mp.id,mo.provider_id,mo.provider_name,mp.feed_url,mp.country,n.network_id,n.provider_ids,n.compatibility_status,n.return_rule
         FROM mobility_providers mp JOIN mobility_operators mo ON mo.provider_id=mp.operator_id
         JOIN mobility_networks n ON mo.provider_id=ANY(n.provider_ids)
        WHERE mp.provider_type='scooter' AND mp.source_type='gbfs' AND mp.country='UA'
          AND mp.status='enabled' AND mp.health IN ('healthy','degraded')
          AND n.compatibility_status='CONFIRMED' AND n.return_rule='FREE_FLOATING_ZONE'
        ORDER BY mp.priority,mp.name LIMIT 30`,
    );
    const snapshots = await Promise.allSettled(scooterProviders.map(async (provider) => ({ provider, snapshot: await cachedSnapshot(provider.id, provider.feed_url, provider.country) })));
    snapshots.forEach((result, index) => {
      const provider = scooterProviders[index];
      if (result.status === 'rejected') {
        providerErrors.push(`${provider?.provider_name ?? 'Самокати'}: зони завершення поїздки тимчасово недоступні`);
        return;
      }
      const snapshot = result.value.snapshot;
      const snapshotAgeMs = snapshot.lastUpdated == null ? Number.POSITIVE_INFINITY : Date.now() - snapshot.lastUpdated;
      const hasFreshScooterSnapshot = snapshotAgeMs >= -30_000 && snapshotAgeMs <= (snapshot.staleAfterSeconds ?? 60) * 1000;
      const localAvailableScooters = hasFreshScooterSnapshot
        ? snapshot.assets.filter((asset) => asset.type === 'SCOOTER' && asset.available
          && bboxIntersectsRouteCorridor(
            [asset.location[0], asset.location[1], asset.location[0], asset.location[1]],
            search.origin.coordinates, search.destination.coordinates, corridorWidthMeters,
          ))
        : [];
      // A country-level GBFS provider is not proof that it operates in this corridor.
      // Require a fresh, available scooter in the actual search area before exposing its
      // zone rules to routing or reporting the mode as locally available.
      if (localAvailableScooters.length === 0) return;
      scooterRouteProviders.push({ providerId: result.value.provider.provider_id, providerName: result.value.provider.provider_name,
        networkId: result.value.provider.network_id, snapshot: {
          geofences: snapshot.geofences ?? [], globalRules: snapshot.globalRules ?? [],
          lastUpdated: snapshot.lastUpdated ?? null, staleAfterSeconds: snapshot.staleAfterSeconds ?? 60,
        }, assets: localAvailableScooters.map((asset) => ({ location: asset.location, available: asset.available,
          ...(asset.vehicleTypeId ? { vehicleTypeId: asset.vehicleTypeId } : {}) })) });
    });
  }
  const transitPreferenceAllowed = (itinerary: GtfsItinerary) => itinerary.segments.every((segment) =>
    transitAllowed(segment.mode) && journeyTransportTypeSelected(segment.transportType, search.preferences.allowedTransportTypes)
      && transitProviderAllowed(search.preferences, segment.transportType, segment.providerName));
  const straightMicromobilityEstimates = (mode: 'BICYCLE' | 'SCOOTER', origin: { name: string; coordinates: [number, number] }, destination: { name: string; coordinates: [number, number] }, departureAt: Date) => {
    const options = micromobilityEstimateOptions(search.preferences, mode === 'BICYCLE' ? 'bike' : 'scooter', {
      ...micromobilityOptions, departureAt,
    });
    if (!options) return [];
    return mode === 'BICYCLE'
      ? buildBicycleRouteEstimates({ origin, destination, points: microPoints, networks: microNetworks, options })
      : buildScooterRouteEstimates({ origin, destination, providers: scooterRouteProviders, options });
  };
  const micromobilityRoadRejections = new Set<string>();
  const roadRoutedRides = new Map<string, ReturnType<typeof routeBicyclePath>>();
  const scooterRideThrough = (estimate: MicromobilityRouteEstimate, point: [number, number]) => {
    const provider = scooterRouteProviders.find((entry) => entry.providerId === estimate.providerId);
    const ride = estimate.legs.find((leg) => leg.mode === 'SCOOTER');
    const vehicleTypeId = typeof ride?.metadata.vehicleTypeId === 'string' ? ride.metadata.vehicleTypeId : '__provider_wide__';
    return !provider || geofenceRulesAt(provider.snapshot, point, vehicleTypeId, estimate.departureAt.getTime()).rideThroughAllowed !== false;
  };
  const scooterRideThroughSegment = (estimate: MicromobilityRouteEstimate, from: [number, number], to: [number, number]) => {
    const provider = scooterRouteProviders.find((entry) => entry.providerId === estimate.providerId);
    const ride = estimate.legs.find((leg) => leg.mode === 'SCOOTER');
    const vehicleTypeId = typeof ride?.metadata.vehicleTypeId === 'string' ? ride.metadata.vehicleTypeId : '__provider_wide__';
    return !provider || !rideThroughForbiddenOnSegment(provider.snapshot, from, to, vehicleTypeId, estimate.departureAt.getTime());
  };
  const estimateMicromobility = async (mode: 'BICYCLE' | 'SCOOTER', origin: { name: string; coordinates: [number, number] }, destination: { name: string; coordinates: [number, number] }, departureAt: Date) => {
    const routed: MicromobilityRouteEstimate[] = [];
    for (const estimate of straightMicromobilityEstimates(mode, origin, destination, departureAt)) {
      const outcome = await roadRouteMicromobilityEstimate(estimate, {
        routeRide: (from, to) => {
          const key = `${from.join(',')}>${to.join(',')}`;
          if (!roadRoutedRides.has(key)) roadRoutedRides.set(key, routeBicyclePath(from, to));
          return roadRoutedRides.get(key)!;
        },
        ...(mode === 'SCOOTER' ? { rideThroughAllowed: scooterRideThrough, rideThroughSegmentAllowed: scooterRideThroughSegment } : {}),
      }, micromobilityOptions);
      if (outcome.estimate) routed.push(outcome.estimate);
      else micromobilityRoadRejections.add(`${mode === 'BICYCLE' ? 'bike' : 'scooter'}:${outcome.rejected}`);
    }
    return routed;
  };
  const pushMicromobilityCandidate = (estimate: MicromobilityRouteEstimate, itinerary?: SearchItinerary,
    microPosition?: 'before-transit' | 'after-transit') => {
    const arrivalAt = microPosition === 'before-transit' && itinerary ? itinerary.arrivalAt : estimate.arrivalAt;
    const departureAt = microPosition === 'after-transit' && itinerary ? itinerary.departureAt : search.departureAt;
    const durationSeconds = Math.ceil((arrivalAt.getTime() - departureAt.getTime()) / 1000);
    const transitFareMinor = itinerary?.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null;
    const priceMinor = itinerary
      ? micromobilityJourneyFareMinor(transitFareMinor, null)
      : null;
    // Micromobility prices are not available as a complete rental quote yet.
    // A transit fare on one leg is only a partial subtotal, never the journey total.
    hasUnpricedMicromobilityCandidates = true;
    const walkingMeters = estimate.walkingMeters + (itinerary?.walkingMeters ?? 0);
    const transfers = (itinerary?.transfers ?? 0) + (itinerary ? 1 : 0);
    const waitingSeconds = itinerary
      ? itinerary.waitingSeconds + configuredTransferBufferSeconds
      : 0;
    if (durationSeconds <= 0 || (search.preferences.maxTotalDurationSeconds !== undefined && durationSeconds > search.preferences.maxTotalDurationSeconds)
      || (search.preferences.maxWalkingMeters !== undefined && walkingMeters > search.preferences.maxWalkingMeters)
      || (search.preferences.maxTransfers !== undefined && transfers > search.preferences.maxTransfers)) return;
    if (search.preferences.maxPriceMinor !== undefined) {
      // The unknown rental amount means a route-level price cap cannot be
      // validated against a transit-only subtotal.
      return;
    }
    const microLegs = estimate.legs.map((leg) => ({ mode: leg.mode as JourneyLegMode, ...(leg.providerId ? { providerId: leg.providerId } : {}) }));
    const transitLegs = itinerary?.segments.map((segment) => ({ mode: segment.mode as JourneyLegMode, providerId: segment.providerId })) ?? [];
    const legs = microPosition === 'after-transit' ? [...transitLegs, ...microLegs] : [...microLegs, ...transitLegs];
    const transitKey = itinerary?.segments.map((segment) => `${segment.providerId}:${segment.routeId}`).join('>') ?? '';
    micromobilityCandidates.push({
      id: `${estimate.id}${itinerary ? `|${microPosition}|${itinerary.id}` : ''}`,
      diversityKey: `${estimate.diversityKey}${transitKey ? `|${transitKey}` : ''}`,
      durationSeconds, priceMinor, transfers, walkingMeters, reliability: null, transferRisk: transfers ? 0.4 : 0,
      comfort: null, legs, kind: itinerary ? 'micromobility-transit' : 'micromobility', estimate,
      ...(itinerary ? { itinerary, microPosition } : {}), departureAt, arrivalAt, waitingSeconds, totalPriceMinor: null,
    });
  };
  const requestedMicromobilityModes = [
    ...(wantsBike ? ['BICYCLE' as const] : []), ...(wantsScooter ? ['SCOOTER' as const] : []),
  ];
  for (const mode of requestedMicromobilityModes) {
    const estimates = await estimateMicromobility(mode, search.origin, search.destination, search.departureAt);
    for (const estimate of estimates) pushMicromobilityCandidate(estimate);
    const label = mode === 'BICYCLE' ? 'bike' : 'scooter';
    const corridorHasSupply = mode === 'BICYCLE' ? microPoints.length > 0 : scooterRouteProviders.length > 0;
    if (estimates.length === 0 && corridorHasSupply && ![...micromobilityRoadRejections].some((reason) => reason.startsWith(`${label}:`))) {
      micromobilityRoadRejections.add(`${label}:no-eligible-rental-trip`);
    }
  }

  // Connect real rental estimates to nearby stops from any selected timetable mode.
  // The worker bounds each endpoint to two stops within 8 km; the route search
  if (requestedMicromobilityModes.length && allowedTransitModes.length > 0) {
    const stationPathSearch = (group: GtfsWorkerGroup, providerId: string, providerName: string) => memoizeRequestSearch(
      (origin: [number, number], destination: [number, number], earliestDeparture: Date) => JSON.stringify([
        origin, destination, earliestDeparture.getTime(), providerId, group.id,
      ]),
      async (origin: [number, number], destination: [number, number], earliestDeparture: Date) => {
        try { return await gtfsSearchWorker.searchGroup(group.id, {
        providerId, providerName, origin, destination, earliestDeparture,
        latestDeparture: new Date(search.departureAt.getTime() + 120 * 60_000), limit: 18,
        maximumJourneySeconds: Math.max(60, maximumSearchDurationSeconds - Math.max(0, Math.ceil((earliestDeparture.getTime() - search.departureAt.getTime()) / 1000))),
        maximumTransfers: Math.min(search.preferences.maxTransfers ?? MAX_GTFS_TRANSFERS, MAX_GTFS_TRANSFERS),
        maximumWaitSeconds: maximumGtfsWaitWithinJourney(Math.max(60,
          maximumSearchDurationSeconds - Math.max(0, Math.ceil((earliestDeparture.getTime() - search.departureAt.getTime()) / 1000)))),
        minimumTransferBufferSeconds: configuredTransferBufferSeconds,
        maximumAccessWalkingMeters: DEFAULT_MAX_ACCESS_WALKING_METERS, maximumEgressWalkingMeters: DEFAULT_MAX_EGRESS_WALKING_METERS,
        maximumTransferWalkingMeters: DEFAULT_MAX_TRANSFER_WALKING_METERS, allowedModes: allowedTransitModes,
        allowedTransportTypes: search.preferences.allowedTransportTypes,
        }); } catch {
          gtfsSecondarySearchUnavailable = true;
          return { itineraries: [], searchTruncated: false, resultLimitReached: false, candidateGraphTruncated: false,
            truncation: { stopSelection: false, candidateGraph: false, searchBudget: false,
              searchStepLimit: false, candidatePoolLimit: false, candidateSampling: false, responsePage: false } };
        }
      },
    );
    for (const group of mergedFeedGroups.filter(({ routeTypes, transferStops }) => routeTypes.length > 0 && transferStops.length > 0)) {
      const providerId = group.sources[0]?.providerId;
      const providerName = group.sources[0]?.providerName ?? 'Громадський транспорт';
      if (!providerId) continue;
      const searchStationPath = stationPathSearch(group, providerId, providerName);

      const originStations = group.transferStops.filter((stop) => stop.endpoint === 'origin');
      for (const station of originStations) {
        const stationPlace = { name: station.name, coordinates: station.coordinates };
        for (const mode of requestedMicromobilityModes) {
          const estimates = await estimateMicromobility(mode, search.origin, stationPlace, search.departureAt);
          for (const estimate of estimates) {
            const earliest = new Date(estimate.arrivalAt.getTime() + configuredTransferBufferSeconds * 1000);
            if (earliest.getTime() > search.departureAt.getTime() + 120 * 60_000) continue;
            const found = await searchStationPath(station.coordinates, search.destination.coordinates, earliest);
            candidateGenerationTruncated ||= found.searchTruncated;
            resultSamplingTruncated ||= found.resultLimitReached;
            recordGtfsTruncation(found.truncation);
            for (const itinerary of found.itineraries) {
              if (!itinerary.segments.length || !transitPreferenceAllowed(itinerary)) continue;
              const routed = await routeTransitItinerary(itinerary, station.coordinates, search.destination.coordinates, walkingRouteBudget, false);
              if (routed) pushMicromobilityCandidate(estimate, fareForPassengerCount(routed), 'before-transit');
            }
          }
        }
      }

      const destinationStations = group.transferStops.filter((stop) => stop.endpoint === 'destination');
      for (const station of destinationStations) {
        const stationPlace = { name: station.name, coordinates: station.coordinates };
        const hasEstimates = requestedMicromobilityModes.some((mode) =>
          straightMicromobilityEstimates(mode, stationPlace, search.destination, search.departureAt).length > 0
        );
        if (!hasEstimates) continue;
        const found = await searchStationPath(search.origin.coordinates, station.coordinates, search.departureAt);
        candidateGenerationTruncated ||= found.searchTruncated;
        resultSamplingTruncated ||= found.resultLimitReached;
        recordGtfsTruncation(found.truncation);
        for (const itinerary of found.itineraries) {
          if (!itinerary.segments.length || !transitPreferenceAllowed(itinerary)) continue;
          const routed = await routeTransitItinerary(itinerary, search.origin.coordinates, station.coordinates, walkingRouteBudget, false);
          if (!routed) continue;
          for (const mode of requestedMicromobilityModes) {
            const estimateDeparture = new Date(routed.arrivalAt.getTime() + configuredTransferBufferSeconds * 1000);
            const estimates = await estimateMicromobility(mode, stationPlace, search.destination, estimateDeparture);
            for (const estimate of estimates) pushMicromobilityCandidate(estimate, fareForPassengerCount(routed), 'after-transit');
          }
        }
      }
    }
  }
  if (walkingRouteBudget.exhausted && micromobilityCandidates.some((candidate) => candidate.itinerary)) {
    candidateGenerationTruncated = true;
    providerErrors.push(`Пішохідний маршрутизатор обмежив перевірку мікромобільних пересадок ${walkingRouteBudget.limit} шляхами.`);
  }

  const MAX_COMMUNITY_COMPOSITION_OFFERS = 6;
  const MAX_COMMUNITY_TRANSIT_PATHS_PER_SIDE = 2;
  const MAX_COMMUNITY_TRANSIT_CANDIDATES = 24;
  const communityTransferBufferSeconds = Math.max(configuredTransferBufferSeconds, 600);
  const communityWalkingBudget = createWalkingRouteBudget(24);
  const communityTransitCandidates: Array<ReturnType<typeof composeCommunityTransitJourneys>[number]> = [];
  const parseOfferGeometry = (value: string | null): Array<[number, number]> | null => {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as { type?: unknown; coordinates?: unknown };
      if (parsed.type !== 'LineString' || !Array.isArray(parsed.coordinates) || parsed.coordinates.length < 2) return null;
      const coordinates = parsed.coordinates.flatMap((point): Array<[number, number]> =>
        Array.isArray(point) && point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1])
          && Math.abs(point[0] as number) <= 180 && Math.abs(point[1] as number) <= 90
          ? [[point[0] as number, point[1] as number]] : []);
      return coordinates.length >= 2 ? coordinates : null;
    } catch {
      return null;
    }
  };
  const searchTransitBetween = async (
    origin: { name: string; coordinates: [number, number] },
    destination: { name: string; coordinates: [number, number] },
    earliestDeparture: Date,
    latestDeparture: Date,
  ): Promise<SearchItinerary[]> => {
    if (allowedTransitModes.length === 0 || latestDeparture < earliestDeparture) return [];
    const paths: SearchItinerary[] = [];
    for (const group of mergedFeedGroups) {
      const source = group.sources[0];
      if (!source) continue;
      let searchResult;
      try { searchResult = await gtfsSearchWorker.searchGroup(group.id, {
        providerId: source.providerId, providerName: source.providerName, origin: origin.coordinates,
        destination: destination.coordinates, earliestDeparture, latestDeparture,
        limit: MAX_COMMUNITY_TRANSIT_PATHS_PER_SIDE,
        maximumJourneySeconds: Math.max(60, maximumSearchDurationSeconds
          - Math.max(0, Math.ceil((earliestDeparture.getTime() - search.departureAt.getTime()) / 1000))),
        maximumTransfers: Math.min(search.preferences.maxTransfers ?? MAX_GTFS_TRANSFERS, MAX_GTFS_TRANSFERS),
        maximumWaitSeconds: maximumGtfsWaitWithinJourney(Math.max(60, maximumSearchDurationSeconds
          - Math.max(0, Math.ceil((earliestDeparture.getTime() - search.departureAt.getTime()) / 1000)))),
        minimumTransferBufferSeconds: configuredTransferBufferSeconds,
        maximumAccessWalkingMeters: DEFAULT_MAX_ACCESS_WALKING_METERS,
        maximumEgressWalkingMeters: DEFAULT_MAX_EGRESS_WALKING_METERS,
        maximumTransferWalkingMeters: DEFAULT_MAX_TRANSFER_WALKING_METERS,
        allowedModes: allowedTransitModes,
        allowedTransportTypes: search.preferences.allowedTransportTypes,
      }); } catch {
        gtfsSecondarySearchUnavailable = true;
        continue;
      }
      candidateGenerationTruncated ||= searchResult.searchTruncated;
      resultSamplingTruncated ||= searchResult.resultLimitReached;
      recordGtfsTruncation(searchResult.truncation);
      const allowedPaths = searchResult.itineraries.map(fareForPassengerCount).filter((itinerary) => itinerary.segments.every((segment) =>
        transitAllowed(segment.mode)
        && journeyTransportTypeSelected(segment.transportType, search.preferences.allowedTransportTypes)
        && transitProviderAllowed(search.preferences, segment.transportType, segment.providerName)));
      for (const itinerary of allowedPaths) {
        const routed = await routeTransitItinerary(itinerary, origin.coordinates, destination.coordinates, communityWalkingBudget, true);
        if (routed) paths.push(routed);
        else if (communityWalkingBudget.remaining > 0) pedestrianRoutesUnavailable = true;
        if (paths.length >= MAX_COMMUNITY_TRANSIT_PATHS_PER_SIDE) break;
      }
      if (paths.length >= MAX_COMMUNITY_TRANSIT_PATHS_PER_SIDE) break;
    }
    return [...new Map(paths.map((path) => [path.id, path])).values()]
      .sort((a, b) => a.arrivalAt.getTime() - b.arrivalAt.getTime() || a.durationSeconds - b.durationSeconds)
      .slice(0, MAX_COMMUNITY_TRANSIT_PATHS_PER_SIDE);
  };

  if (!search.preferences.preferredVehicleClass && search.preferences.allowCommunity !== false
    && journeyTransportTypeSelected('carpool', search.preferences.allowedTransportTypes) && mergedFeedGroups.length > 0) {
    const composableOffers = rows.filter((offer) => {
      const rating = offer.average_rating === null ? null : Number(offer.average_rating);
      return (search.preferences.minDriverRating === undefined || search.preferences.minDriverRating <= 0
        || (rating !== null && offer.review_count > 0 && rating >= search.preferences.minDriverRating))
        && offer.route_source === 'osrm'
        && parseOfferGeometry(offer.route_geojson) !== null;
    });
    if (composableOffers.length > MAX_COMMUNITY_COMPOSITION_OFFERS) candidateGenerationTruncated = true;
    for (const offer of composableOffers.slice(0, MAX_COMMUNITY_COMPOSITION_OFFERS)) {
      const arrivalAt = offer.arrival_at ?? new Date(offer.departure_at.getTime() + offer.duration_s * 1000);
      if (!Number.isFinite(arrivalAt.getTime()) || arrivalAt <= offer.departure_at) continue;
      const ride: CommunityRideOption = {
        id: offer.offer_id, driverId: offer.driver_id,
        departureAt: offer.departure_at, arrivalAt,
        origin: { name: offer.origin_name, coordinates: [offer.origin_lon, offer.origin_lat] },
        destination: { name: offer.destination_name, coordinates: [offer.destination_lon, offer.destination_lat] },
        distanceMeters: Number(offer.distance_m), pricePerSeatMinor: Number(offer.price_per_seat_minor),
        fareBasis: offer.fare_basis === 'TOTAL_ALL' ? 'TOTAL_ALL' : 'PER_SEAT',
        currency: offer.currency.trim().toUpperCase(), availableSeats: Number(offer.available_seats),
        routeGeometry: parseOfferGeometry(offer.route_geojson), snapshotAt: offer.snapshot_at,
        metadata: { routeGeometrySource: 'osrm-car-route', driverName: offer.driver_name, vehicleId: offer.vehicle_id,
          vehicleMake: offer.vehicle_make, vehicleModel: offer.vehicle_model,
          rating: offer.average_rating === null ? null : Number(offer.average_rating),
          reviewCount: offer.review_count, offerCreatedAt: offer.created_at },
      };
      const pickupExact = offer.origin_offset_m <= 5;
      const dropoffExact = offer.destination_offset_m <= 5;
      const prefixLatest = new Date(Math.min(search.departureAt.getTime() + 120 * 60_000, offer.departure_at.getTime()));
      const suffixEarliest = new Date(arrivalAt.getTime() + communityTransferBufferSeconds * 1000);
      const [prefixes, suffixes] = await Promise.all([
        pickupExact ? Promise.resolve([]) : searchTransitBetween(search.origin, ride.origin, search.departureAt, prefixLatest),
        dropoffExact ? Promise.resolve([]) : searchTransitBetween(ride.destination, search.destination, suffixEarliest, new Date(suffixEarliest.getTime() + 4 * 60 * 60_000)),
      ]);
      const combinations = composeCommunityTransitJourneys({
        offer: ride, prefixes, suffixes, requestedDepartureAt: search.departureAt,
        origin: search.origin.coordinates, destination: search.destination.coordinates,
        passengers: search.passengers, minimumTransferBufferSeconds: communityTransferBufferSeconds,
        maximumDurationSeconds: maximumSearchDurationSeconds,
        maximumWalkingMeters: search.preferences.maxWalkingMeters,
        maximumResults: 6,
      }).filter((journey) => search.preferences.maxTransfers === undefined || journey.transfers <= search.preferences.maxTransfers);
      for (const combination of combinations) {
        if (search.preferences.maxPriceMinor !== undefined) {
          if (combination.priceMinor === null) {
            hasUnpricedTransitCandidates = true;
            continue;
          }
          if (combination.priceMinor > search.preferences.maxPriceMinor) continue;
        }
        communityTransitCandidates.push(combination);
        if (communityTransitCandidates.length >= MAX_COMMUNITY_TRANSIT_CANDIDATES) {
          candidateGenerationTruncated = true;
          break;
        }
      }
      if (communityTransitCandidates.length >= MAX_COMMUNITY_TRANSIT_CANDIDATES) break;
      if (communityWalkingBudget.exhausted) {
        candidateGenerationTruncated = true;
        break;
      }
    }
    if (pedestrianRoutesUnavailable) {
      providerErrors.push('Пішохідний маршрутизатор не підтвердив шлях до точки посадки/висадки попутки; такі комбінації приховано.');
    }
    if (communityWalkingBudget.exhausted) {
      candidateGenerationTruncated = true;
      providerErrors.push(`Пішохідний маршрутизатор обмежив перевірку комбінацій ${communityWalkingBudget.limit} шляхами; частину варіантів не перевірено.`);
    }
  }
  // Keep the pre-cap size: selectGtfsCandidatesForCrossProviderSearch below rewrites the pool to
  // the configured transit budget, the same value the worker is limited to, and the completeness
  // counters must show how many chains were really generated.
  const generatedTransitCandidateCount = scheduledCandidates.length;
  if (scheduledCandidates.length > transitCandidateBudget) candidateGenerationTruncated = true;
  const crossProviderRankingContext: JourneyOption[] = [
    ...candidates,
    ...communityTransitCandidates,
    ...micromobilityCandidates,
  ];
  scheduledCandidates = selectGtfsCandidatesForCrossProviderSearch(scheduledCandidates, transitCandidateBudget, crossProviderRankingContext);
  const transitRouteChainKey = (itinerary: GtfsItinerary) => {
    const routes: string[] = [];
    for (const segment of itinerary.segments) {
      const key = `${segment.providerId}:${segment.routeId}`;
      if (routes.at(-1) !== key) routes.push(key);
    }
    return routes.join('>');
  };

  type MultimodalCandidate = JourneyOption & {
    kind: 'multimodal';
    journey: MultimodalJourney;
  };
  const multimodalCandidates: MultimodalCandidate[] = [];
  const allowUnverifiedStaticMultimodal = isStaticMultimodalFallbackEnabled({
    nodeEnv: process.env.NODE_ENV,
    allowUnverifiedEstimates: process.env.MARSHGO_ALLOW_UNVERIFIED_MULTIMODAL_ESTIMATES,
  });
  const shouldRunUkraineMultimodal = allowUnverifiedStaticMultimodal
    && (routeDistanceMeters >= 20_000 || (scheduledCandidates.length === 0 && candidates.length === 0));
  if (shouldRunUkraineMultimodal) {
    try {
      const generatedMultimodal = await composeUkraineMultimodalChains({
        origin: search.origin,
        destination: search.destination,
        departureAt: search.departureAt,
        passengers: search.passengers,
        strategy: search.strategy,
        preferences: search.preferences,
      });
      let multimodalWalksRejected = false;
      const multimodalWalkBatchSize = walkingRouteCandidateBatchSize();
      for (let offset = 0; offset < generatedMultimodal.length; offset += multimodalWalkBatchSize) {
        const batch = generatedMultimodal.slice(offset, offset + multimodalWalkBatchSize);
        const routedBatch = await Promise.all(batch.map((candidate) => routeMultimodalWalks(candidate, {
          departureAt: search.departureAt,
          budget: walkingRouteBudget,
          maximumWalkingMeters: search.preferences.maxWalkingMeters,
          maximumDurationSeconds: search.preferences.maxTotalDurationSeconds,
          resolveEndpoint: (from, to) => walkingEndpointFor(from, to) ?? null,
          route: routePedestrianPath,
        })));
        for (const result of routedBatch) {
          if (!result.journey) {
            if (result.rejected !== 'walking_preference' && result.rejected !== 'duration_preference') {
              multimodalWalksRejected = true;
            }
            continue;
          }
          const mm = result.journey;
          if (search.preferences.maxPriceMinor !== undefined && mm.totalPriceMinor !== null && mm.totalPriceMinor > search.preferences.maxPriceMinor) continue;
          if (search.preferences.maxTotalDurationSeconds !== undefined && mm.totalDurationSeconds > search.preferences.maxTotalDurationSeconds) continue;
          if (search.preferences.maxTransfers !== undefined && mm.transfers > search.preferences.maxTransfers) continue;
          if (search.preferences.maxWalkingMeters !== undefined && mm.walkingMeters > search.preferences.maxWalkingMeters) continue;

          multimodalCandidates.push({
            id: mm.id,
            diversityKey: `multimodal:${mm.legs.map((l) => l.mode).join('>')}`,
            durationSeconds: mm.totalDurationSeconds,
            priceMinor: mm.totalPriceMinor,
            transfers: mm.transfers,
            walkingMeters: mm.walkingMeters,
            reliability: mm.reliabilityScore,
            transferRisk: mm.transfers > 0 ? Math.min(mm.transfers * 0.1, 0.4) : 0,
            comfort: mm.comfortScore,
            legs: mm.legs.map((l) => ({ mode: l.mode, providerId: l.providerId })),
            kind: 'multimodal',
            journey: mm,
          });
        }
      }
      if (multimodalWalksRejected) {
        providerErrors.push('Деякі мультимодальні маршрути приховано: пішохідний шлях не підтверджено або на пересадку не вистачає часу.');
      }
      if (walkingRouteBudget.exhausted) {
        candidateGenerationTruncated = true;
        providerErrors.push(`Пішохідний маршрутизатор вичерпав бюджет ${walkingRouteBudget.limit} маршрутів; частину мультимодальних варіантів не перевірено.`);
      }
    } catch {
      // Fallback if multimodal engine encounters unexpected data
    }
  }

  const rankedCandidates = [
    ...(directWalkingCandidate ? [{ ...directWalkingCandidate }] : []),
    ...candidates.map((candidate) => ({ ...candidate, kind: 'community' as const, offer: candidate.source })),
    ...communityTransitCandidates.map((candidate) => ({ ...candidate, kind: 'community-transit' as const })),
    ...micromobilityCandidates.map((candidate) => ({ ...candidate })),
    ...multimodalCandidates.map((candidate) => ({ ...candidate })),
    ...scheduledCandidates.map((itinerary) => ({
      id: itinerary.id,
      diversityKey: `transit:${transitRouteChainKey(itinerary)}`,
      durationSeconds: itinerary.durationSeconds,
      priceMinor: itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null,
      transfers: itinerary.transfers,
      walkingMeters: itinerary.walkingMeters,
      reliability: null,
      transferRisk: itinerary.transfers ? 0.3 : 0,
      comfort: null,
      legs: [
        ...(itinerary.segments[0].distanceToOriginStopMeters > 0 ? [{ mode: 'WALK' as const }] : []),
        ...itinerary.segments.flatMap((segment, index) => [
          ...(index > 0 && itinerary.transferWalkingMeters[index - 1] > 0 ? [{ mode: 'WALK' as const }] : []),
          { mode: segment.mode, providerId: segment.providerId },
        ]),
        ...(itinerary.segments.at(-1)!.distanceFromDestinationStopMeters > 0 ? [{ mode: 'WALK' as const }] : []),
      ],
      kind: 'gtfs' as const,
      itinerary,
    })),
  ];
  const availableStrategies = strategiesWithComparablePrices(rankedCandidates, strategies);
  const alternativeLimitPerStrategy = 12;
  const paretoCandidates = paretoFrontier(rankedCandidates);
  const representatives = selectStrategyAlternatives(rankedCandidates, availableStrategies, alternativeLimitPerStrategy);
  const selectedCandidateIds = new Set(representatives.map(({ journey }) => journey.id));
  const routePlannerTypes = new Set<string>(routeTypesWithUsableProviderData({
    timetableTypes: mergedFeedGroups.flatMap((group) => group.routeTypes),
    communityOffers: candidates.length,
    bicycleInventory: wantsBike ? microPoints.length : 0,
    scooterProviderInventory: wantsScooter ? scooterRouteProviders.length : 0,
  }));
  // A feasible chain is proof that its constituent mode was usable for this request;
  // retain the corridor provider inventory above for modes without a feasible leg.
  for (const mc of multimodalCandidates) {
    for (const leg of mc.journey.legs) {
      if (leg.mode === 'RAIL') routePlannerTypes.add('train');
      if (leg.mode === 'TAXI') routePlannerTypes.add('taxi');
      if (leg.mode === 'METRO') routePlannerTypes.add('metro');
      if (leg.mode === 'TRAM') routePlannerTypes.add('tram');
      if (leg.mode === 'BUS') routePlannerTypes.add('bus');
      if (leg.mode === 'COMMUNITY') routePlannerTypes.add('carpool');
    }
  }
  const canonicalRouteTypes = ['bus','marshrutka','trolleybus','tram','metro','carpool','taxi','train','bike','scooter','carsharing','transfer'] as const;
  // Only an explicit category selection is a passenger preference. An unrestricted search asks
  // for everything, so reporting twelve unmet conditions would be invented noise: categories with
  // no provider in this corridor are already disclosed through completeness.modesUnavailable.
  const requestedRouteTypes = search.preferences.allowedTransportTypes ?? [];
  const unsupportedSelectedTypes = requestedRouteTypes
    .filter((type) => !routePlannerTypes.has(type))
    .map((type) => `transportType:${type}:no-routed-provider-in-corridor`);
  const blockedProviders = [
    ...canonicalRouteTypes.filter((type) => !routePlannerTypes.has(type))
      .map((type) => `transportType:${type}:no-routed-provider-in-corridor`),
    ...(!walkingRoutingConfigured ? ['door-to-door-walking:requires-WALKING_ROUTING_URL-or-WALKING_ROUTING_URLS'] : []),
    ...(walkingRoutingConfigured && routeDistanceMeters > 0
      && routeDistanceMeters <= MAX_DIRECT_WALK_CANDIDATE_STRAIGHT_LINE_METERS && !directWalkingEndpoint
      ? ['door-to-door-walking:no-foot-graph-covers-origin-and-destination'] : []),
    ...(walkingRoutingConfigured && routeDistanceMeters > MAX_DIRECT_WALK_CANDIDATE_STRAIGHT_LINE_METERS
      ? ['door-to-door-walking:local-distance-cap-exceeded'] : []),
    'walking-transfers-between-unmatched-stops',
    'community-intermediate-pickup:requires-explicit-driver-approved-stop',
    ...[...micromobilityRoadRejections].sort().map((reason) => `micromobility:${reason}`),
  ];
  const effectiveUserId = req.userId ?? '00000000-0000-0000-0000-000000000001';
  const client = await pool.connect();
  const journeys: Array<Record<string, unknown>> = [];
  let returnedWalkReachExtendedCount = 0;
  try {
    await client.query('BEGIN');
    for (const representative of representatives) {
      const candidate = representative.journey;
      if (candidate.kind === 'multimodal') {
        const mmCandidate = candidate as MultimodalCandidate;
        const mmJourney = mmCandidate.journey;
        const stored = await client.query<{ id: string }>(
          `INSERT INTO journeys(user_id,origin,origin_name,destination,destination_name,requested_departure_at,strategy,state,passenger_count,total_price_minor,estimated_price_min_minor,estimated_price_max_minor,total_duration_s,walking_distance_m,transfer_count,reliability_score,comfort_score)
           VALUES($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,'PLANNED',$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
          [effectiveUserId, search.origin.coordinates[0], search.origin.coordinates[1], search.origin.name,
            search.destination.coordinates[0], search.destination.coordinates[1], search.destination.name,
            search.departureAt, representative.strategy, search.passengers,
            mmJourney.totalPriceMinor !== null ? Math.round(mmJourney.totalPriceMinor) : null,
            mmJourney.estimatedPriceMinMinor !== null ? Math.round(mmJourney.estimatedPriceMinMinor) : (mmJourney.totalPriceMinor !== null ? Math.round(mmJourney.totalPriceMinor) : null),
            mmJourney.estimatedPriceMaxMinor !== null ? Math.round(mmJourney.estimatedPriceMaxMinor) : (mmJourney.totalPriceMinor !== null ? Math.round(mmJourney.totalPriceMinor) : null),
            Math.round(mmJourney.totalDurationSeconds), Math.round(mmJourney.walkingMeters), Math.round(mmJourney.transfers),
            mmJourney.reliabilityScore, mmJourney.comfortScore],
        );
        const journeyId = stored.rows[0].id;
        await client.query(
          `INSERT INTO journey_preferences(journey_id,max_price_minor,max_total_duration_s,max_transfers,max_walking_distance_m,min_driver_rating,allow_community,allow_taxi,allow_bus,allow_minibus,allow_rail,allow_public_transport,allow_carsharing,allow_transfer,preferred_vehicle_class,minimum_transfer_buffer_s,max_community_detour_s,max_community_detour_m,allowed_transport_types,allowed_transit_providers,allowed_transit_providers_by_type)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,
          [journeyId, preferenceValues.maxPriceMinor ?? null, preferenceValues.maxTotalDurationSeconds ?? null,
            preferenceValues.maxTransfers ?? null, preferenceValues.maxWalkingMeters ?? null, preferenceValues.minDriverRating ?? null,
            preferenceValues.allowCommunity ?? true, preferenceValues.allowTaxi ?? true, preferenceValues.allowBus ?? true,
            preferenceValues.allowMinibus ?? true, preferenceValues.allowRail ?? true, preferenceValues.allowPublicTransport ?? true,
            preferenceValues.allowCarsharing ?? false, preferenceValues.allowTransfer ?? true, preferenceValues.preferredVehicleClass ?? null,
            configuredTransferBufferSeconds, preferenceValues.maxCommunityDetourSeconds ?? 900,
            preferenceValues.maxCommunityDetourMeters ?? 10000, preferenceValues.allowedTransportTypes ?? [], preferenceValues.allowedTransitProviders ?? [],
            JSON.stringify(preferenceValues.allowedTransitProvidersByType ?? {})],
        );
        const responseLegs: Array<Record<string, unknown>> = [];
        let ordinal = 0;
        let firstServiceLegId: string | null = null;

        for (const leg of mmJourney.legs) {
          const legGeometry = trustedRouteGeometry({ mode: leg.mode, source: leg.source,
            routeGeometry: leg.routeGeometry, metadata: leg.metadata });
          const estimatedWalk = leg.mode === 'WALK' && !legGeometry;
          const unverifiedCorridor = leg.mode === 'RAIL' && leg.source === 'uz-timetable';
          const persistedGeometry = estimatedWalk || unverifiedCorridor ? undefined : legGeometry;
          const legSource = estimatedWalk ? 'walking-grid-estimate' : leg.source;
          const legStops = unverifiedCorridor ? undefined : leg.stops;
          const legPriceStatus = leg.priceStatus === 'LOCKED' ? 'ESTIMATED' : leg.priceStatus;
          const legAvailabilityStatus = 'UNKNOWN' as const;
          // Stops are waypoints, not a substitute route line. Grid-generated walking
          // paths and hard-coded intercity corridors are not provider geometry.
          const legMetadata = {
            ...leg.metadata,
            stops: legStops,
            dataQuality: 'UNVERIFIED_STATIC_GRAPH',
            ...(estimatedWalk ? { routeAccuracy: 'ESTIMATED' } : {}),
            routeGeometry: persistedGeometry,
          };

          const inserted = await client.query<{ id: string }>(
            `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,duration_s,distance_m,walking_distance_m,currency,price_minor,price_min_minor,price_max_minor,price_status,availability_status,provider_id,provider_type,state,data_source,last_updated_at,metadata)
             VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9,$10,$11,$12,$13,$14,'UAH',$15,$15,$15,$16,$17,
               (SELECT id FROM mobility_providers WHERE operator_id=$18 ORDER BY (status='enabled') DESC,priority,id LIMIT 1),
               $19,'SUGGESTED',$20,now(),$21::jsonb) RETURNING id`,
            [journeyId, ordinal++, leg.mode, leg.origin.coordinates[0], leg.origin.coordinates[1], leg.origin.name,
              leg.destination.coordinates[0], leg.destination.coordinates[1], leg.destination.name,
              leg.departureAt, leg.arrivalAt,
              Math.round(leg.durationSeconds),
              Math.round(leg.distanceMeters),
              Math.round(leg.walkingDistanceMeters ?? (leg.mode === 'WALK' ? leg.distanceMeters : 0)),
              leg.priceMinor !== null ? Math.round(leg.priceMinor) : null,
              legPriceStatus, legAvailabilityStatus, leg.providerId ?? null,
              leg.providerType, legSource, JSON.stringify(legMetadata)],
          );
          if (leg.mode !== 'WALK') firstServiceLegId ??= inserted.rows[0].id;

          responseLegs.push({
            id: inserted.rows[0].id,
            mode: leg.mode,
            transportType: leg.metadata?.transportType ?? (leg.mode === 'RAIL' ? 'train' : leg.mode === 'TAXI' ? 'taxi' : leg.mode === 'METRO' ? 'metro' : leg.mode === 'TRAM' ? 'tram' : leg.mode === 'WALK' ? 'walk' : 'bus'),
            origin: leg.origin,
            destination: leg.destination,
            departureAt: leg.departureAt,
            arrivalAt: leg.arrivalAt,
            scheduledDepartureAt: leg.departureAt,
            scheduledArrivalAt: leg.arrivalAt,
            durationSeconds: leg.durationSeconds,
            distanceMeters: leg.distanceMeters,
            walkingDistanceMeters: leg.walkingDistanceMeters ?? (leg.mode === 'WALK' ? leg.distanceMeters : 0),
            priceMinor: leg.priceMinor,
            currency: leg.currency,
            providerName: leg.providerName,
            routeName: leg.routeName,
            headsign: leg.headsign ?? leg.destination.name,
            driver: leg.driver ?? null,
            vehicle: leg.vehicle ?? null,
            ...leg.metadata,
            // Keep validated provenance authoritative over stale metadata.
            stops: legStops ?? null,
            routeGeometry: legGeometry,
            source: legSource,
            dataQuality: 'UNVERIFIED_STATIC_GRAPH',
            priceStatus: legPriceStatus,
            availabilityStatus: legAvailabilityStatus,
            liveStatus: 'UNVERIFIED',
          });
        }

        if (firstServiceLegId) await client.query('UPDATE journeys SET current_leg_id=$2 WHERE id=$1', [journeyId, firstServiceLegId]);

        journeys.push({
          id: journeyId,
          offerId: mmJourney.offerId ?? null,
          origin: search.origin,
          destination: search.destination,
          strategy: representative.strategy,
          requestedDepartureAt: search.departureAt.toISOString(),
          waitingSeconds: Math.max(0, Math.round((mmJourney.legs[0]?.departureAt.getTime() - search.departureAt.getTime()) / 1000)),
          recommendedStrategies: representative.recommendedStrategies,
          strategyRanks: representative.strategyRanks,
          score: representative.score,
          state: 'PLANNED',
          source: mmJourney.source,
          providerName: mmJourney.providerName,
          totalDurationSeconds: mmJourney.totalDurationSeconds,
          totalPriceMinor: mmJourney.totalPriceMinor,
          confirmedPriceMinor: mmJourney.confirmedPriceMinor,
          estimatedPriceMinMinor: mmJourney.estimatedPriceMinMinor ?? mmJourney.totalPriceMinor,
          estimatedPriceMaxMinor: mmJourney.estimatedPriceMaxMinor ?? mmJourney.totalPriceMinor,
          currency: 'UAH',
          priceStatus: mmJourney.totalPriceMinor ? 'ESTIMATED' : 'UNKNOWN',
          availabilityStatus: 'UNKNOWN',
          liveStatus: 'UNVERIFIED',
          dataQuality: 'UNVERIFIED_STATIC_GRAPH',
          walkingMeters: mmJourney.walkingMeters,
          transfers: mmJourney.transfers,
          reliabilityScore: mmJourney.reliabilityScore,
          comfortScore: mmJourney.comfortScore,
          legs: responseLegs,
        });
        continue;
      }
      if (candidate.kind === 'walking') {
        const walking = candidate as DirectWalkingCandidate;
        const journeyRow = await client.query<{ id: string }>(
          `INSERT INTO journeys(user_id,origin,origin_name,destination,destination_name,requested_departure_at,strategy,state,passenger_count,total_price_minor,confirmed_price_minor,estimated_price_min_minor,estimated_price_max_minor,total_duration_s,walking_distance_m,transfer_count)
           VALUES($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,'PLANNED',$10,0,0,0,0,$11,$12,0) RETURNING id`,
          [effectiveUserId, search.origin.coordinates[0], search.origin.coordinates[1], search.origin.name,
            search.destination.coordinates[0], search.destination.coordinates[1], search.destination.name,
            search.departureAt, representative.strategy, search.passengers, walking.durationSeconds, walking.walkingMeters],
        );
        const journeyId = journeyRow.rows[0]!.id;
        await client.query(
          `INSERT INTO journey_preferences(journey_id,max_price_minor,max_total_duration_s,max_transfers,max_walking_distance_m,min_driver_rating,allow_community,allow_taxi,allow_bus,allow_minibus,allow_rail,allow_public_transport,allow_carsharing,allow_transfer,preferred_vehicle_class,minimum_transfer_buffer_s,max_community_detour_s,max_community_detour_m,allowed_transport_types,allowed_transit_providers,allowed_transit_providers_by_type)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,
          [journeyId, preferenceValues.maxPriceMinor ?? null, preferenceValues.maxTotalDurationSeconds ?? null,
            preferenceValues.maxTransfers ?? null, preferenceValues.maxWalkingMeters ?? null, preferenceValues.minDriverRating ?? null,
            preferenceValues.allowCommunity ?? true, preferenceValues.allowTaxi ?? true, preferenceValues.allowBus ?? true,
            preferenceValues.allowMinibus ?? true, preferenceValues.allowRail ?? true, preferenceValues.allowPublicTransport ?? true,
            preferenceValues.allowCarsharing ?? false, preferenceValues.allowTransfer ?? true, preferenceValues.preferredVehicleClass ?? null,
            configuredTransferBufferSeconds, preferenceValues.maxCommunityDetourSeconds ?? 900,
            preferenceValues.maxCommunityDetourMeters ?? 10000, preferenceValues.allowedTransportTypes ?? [], preferenceValues.allowedTransitProviders ?? [],
            JSON.stringify(preferenceValues.allowedTransitProvidersByType ?? {})],
        );
        const departureAt = search.departureAt;
        const arrivalAt = new Date(departureAt.getTime() + walking.durationSeconds * 1000);
        const geometry = trustedRouteGeometry({ mode: 'WALK', source: 'osrm-foot-route', routeGeometry: walking.path.geometry });
        if (!geometry) throw new Error('walking router returned invalid route geometry');
        const metadata = legProvenanceMetadata({ mode: 'WALK', source: 'osrm-foot-route', routeGeometry: geometry,
          metadata: { routeGeometrySource: 'osrm-foot-route', routeAccuracy: 'SOURCE_GEOMETRY', walkingSpeedMetersPerSecond: walking.walkingMeters / walking.durationSeconds } });
        const legRow = await client.query<{ id: string }>(
          `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,duration_s,distance_m,walking_distance_m,price_minor,price_min_minor,price_max_minor,currency,price_status,availability_status,provider_type,state,data_source,last_updated_at,metadata)
           VALUES($1,0,'WALK',ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,$10,$11,$11,0,0,0,'UAH','LOCKED','AVAILABLE','walking','SUGGESTED','osrm-foot-route',now(),$12::jsonb) RETURNING id`,
          [journeyId, search.origin.coordinates[0], search.origin.coordinates[1], search.origin.name,
            search.destination.coordinates[0], search.destination.coordinates[1], search.destination.name,
            departureAt, arrivalAt, walking.durationSeconds, walking.walkingMeters, JSON.stringify(metadata)],
        );
        journeys.push({ id: journeyId, offerId: null, origin: search.origin, destination: search.destination,
          strategy: representative.strategy, requestedDepartureAt: departureAt.toISOString(), waitingSeconds: 0,
          recommendedStrategies: representative.recommendedStrategies, strategyRanks: representative.strategyRanks,
          score: representative.score, state: 'PLANNED', source: 'osrm-foot-route', totalDurationSeconds: walking.durationSeconds,
          totalPriceMinor: 0, confirmedPriceMinor: 0, estimatedPriceMinMinor: 0, estimatedPriceMaxMinor: 0,
          currency: 'UAH', priceStatus: 'LOCKED', walkingMeters: walking.walkingMeters, transfers: 0, reliabilityScore: null,
          legs: [{ id: legRow.rows[0]!.id, mode: 'WALK', transportType: 'walk', origin: search.origin, destination: search.destination,
            departureAt, arrivalAt, durationSeconds: walking.durationSeconds, distanceMeters: walking.walkingMeters,
            walkingDistanceMeters: walking.walkingMeters, priceMinor: 0, currency: 'UAH', priceStatus: 'LOCKED',
            availabilityStatus: 'AVAILABLE', source: 'osrm-foot-route', routeGeometry: geometry, metadata,
            lastUpdatedAt: new Date().toISOString(), dataFreshnessSeconds: 0, liveStatus: 'UNVERIFIED', driver: null, vehicle: null }],
        });
        continue;
      }
      if (candidate.kind === 'micromobility' || candidate.kind === 'micromobility-transit') {
        const route = candidate as MicromobilityCandidate;
        const stored = await client.query<{ id: string }>(
          `INSERT INTO journeys(user_id,origin,origin_name,destination,destination_name,requested_departure_at,strategy,state,passenger_count,total_price_minor,estimated_price_min_minor,estimated_price_max_minor,total_duration_s,walking_distance_m,transfer_count,reliability_score,comfort_score)
           VALUES($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,'PLANNED',$10,$11,$11,$11,$12,$13,$14,NULL,NULL) RETURNING id`,
          [effectiveUserId, search.origin.coordinates[0], search.origin.coordinates[1], search.origin.name,
            search.destination.coordinates[0], search.destination.coordinates[1], search.destination.name,
            search.departureAt, representative.strategy, search.passengers, route.totalPriceMinor, route.durationSeconds,
            route.walkingMeters, route.transfers],
        );
        const journeyId = stored.rows[0].id;
        await client.query(
          `INSERT INTO journey_preferences(journey_id,max_price_minor,max_total_duration_s,max_transfers,max_walking_distance_m,min_driver_rating,allow_community,allow_taxi,allow_bus,allow_minibus,allow_rail,allow_public_transport,allow_carsharing,allow_transfer,preferred_vehicle_class,minimum_transfer_buffer_s,max_community_detour_s,max_community_detour_m,allowed_transport_types,allowed_transit_providers,allowed_transit_providers_by_type)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,
          [journeyId, preferenceValues.maxPriceMinor ?? null, preferenceValues.maxTotalDurationSeconds ?? null,
            preferenceValues.maxTransfers ?? null, preferenceValues.maxWalkingMeters ?? null, preferenceValues.minDriverRating ?? null,
            preferenceValues.allowCommunity ?? true, preferenceValues.allowTaxi ?? true, preferenceValues.allowBus ?? true,
            preferenceValues.allowMinibus ?? true, preferenceValues.allowRail ?? true, preferenceValues.allowPublicTransport ?? true,
            preferenceValues.allowCarsharing ?? false, preferenceValues.allowTransfer ?? true, preferenceValues.preferredVehicleClass ?? null,
            configuredTransferBufferSeconds, preferenceValues.maxCommunityDetourSeconds ?? 900,
            preferenceValues.maxCommunityDetourMeters ?? 10000, preferenceValues.allowedTransportTypes ?? [], preferenceValues.allowedTransitProviders ?? [],
            JSON.stringify(preferenceValues.allowedTransitProvidersByType ?? {})],
        );

        const responseLegs: Array<Record<string, unknown>> = [];
        let ordinal = 0;
        let firstServiceLegId: string | null = null;
        const insertEstimatedLeg = async (input: {
          mode: 'WALK' | 'BICYCLE' | 'SCOOTER'; from: { name: string; coordinates: [number, number] };
          to: { name: string; coordinates: [number, number] }; departureAt: Date; durationSeconds: number;
          distanceMeters: number; providerId?: string | null; providerName?: string | null;
          source: string; routeGeometry?: Array<[number, number]>; metadata: Record<string, unknown>;
        }) => {
          const arrivalAt = new Date(input.departureAt.getTime() + input.durationSeconds * 1000);
          const isWalk = input.mode === 'WALK';
          const legGeometry = trustedRouteGeometry({ mode: input.mode, source: input.source,
            routeGeometry: input.routeGeometry, metadata: input.metadata });
          const legMetadata = legProvenanceMetadata({ mode: input.mode, source: input.source,
            routeGeometry: input.routeGeometry, metadata: input.metadata });
          const routeAccuracy = legGeometry ? 'SOURCE_GEOMETRY' : 'STRAIGHT_LINE_ESTIMATE';
          legMetadata.routeAccuracy = routeAccuracy;
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,duration_s,distance_m,walking_distance_m,currency,price_status,availability_status,provider_id,provider_type,state,data_source,data_freshness_seconds,last_updated_at,metadata)
             VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9,$10,$11,$12,$13,$14,'UAH','UNKNOWN',$15,
               (SELECT id FROM mobility_providers WHERE operator_id=$16 ORDER BY (status='enabled') DESC,priority,id LIMIT 1),
               $17,'SUGGESTED',$18,NULL,$19,$20::jsonb) RETURNING id`,
            [journeyId, ordinal++, input.mode, input.from.coordinates[0], input.from.coordinates[1], input.from.name,
              input.to.coordinates[0], input.to.coordinates[1], input.to.name, input.departureAt, arrivalAt,
              input.durationSeconds, input.distanceMeters, isWalk ? input.distanceMeters : 0,
              isWalk ? 'AVAILABLE' : 'UNKNOWN', input.providerId ?? null,
              isWalk ? 'walking' : input.mode === 'BICYCLE' ? 'bike' : 'scooter', input.source,
              input.metadata.geofenceSnapshotUpdatedAt ? new Date(String(input.metadata.geofenceSnapshotUpdatedAt)) : null,
              JSON.stringify(legMetadata)],
          );
          if (!isWalk) firstServiceLegId ??= inserted.rows[0].id;
          responseLegs.push({ id: inserted.rows[0].id, mode: input.mode,
            transportType: isWalk ? 'walk' : input.mode === 'BICYCLE' ? 'bike' : 'scooter',
            origin: input.from, destination: input.to, departureAt: input.departureAt, arrivalAt,
            durationSeconds: input.durationSeconds, distanceMeters: input.distanceMeters,
            priceMinor: null, currency: null, priceStatus: 'UNKNOWN', availabilityStatus: isWalk ? 'AVAILABLE' : 'UNKNOWN',
            source: input.source, ...(input.providerId ? { providerId: input.providerId } : {}),
            ...(input.providerName ? { providerName: input.providerName } : {}),
            routeAccuracy, bookingAvailable: false,
            lastUpdatedAt: input.metadata.geofenceSnapshotUpdatedAt ?? null, dataFreshnessSeconds: null,
            liveStatus: 'UNVERIFIED', driver: null, vehicle: null, ...legMetadata,
            ...(legGeometry ? { routeGeometry: legGeometry } : {}) });
        };
        const insertMicromobility = async () => {
          let departureAt = route.estimate.departureAt;
          const microGeometryDeps = {
            routeFoot: async (from: [number, number], to: [number, number]) =>
              walkingRoutingConfiguredFor(from, to) ? routePedestrianPath(from, to, walkingEndpointFor(from, to)) : Promise.resolve(null),
            routeBike: (from: [number, number], to: [number, number]) => routeBicyclePath(from, to),
          };
          for (const leg of route.estimate.legs) {
            const enriched = await enrichMicromobilityLegGeometry(leg, microGeometryDeps);
            const routed = enriched.source === 'osrm-bike-route' || enriched.source === 'osrm-foot-route';
            await insertEstimatedLeg({
              mode: leg.mode, from: leg.origin, to: leg.destination, departureAt, durationSeconds: enriched.durationSeconds,
              distanceMeters: enriched.distanceMeters, providerId: leg.providerId, providerName: leg.providerName,
              source: enriched.source,
              routeGeometry: enriched.routeGeometry, metadata: {
                ...leg.metadata,
                ...(routed ? { routeGeometrySource: enriched.source, geometryMethod: enriched.source } : {}),
                networkId: route.estimate.mode === 'BICYCLE'
                  ? leg.metadata.networkId ?? route.estimate.diversityKey.split(':').at(-1) : leg.metadata.networkId,
                availabilityStatus: leg.mode === 'WALK' ? 'AVAILABLE' : 'UNKNOWN', bookingAvailable: false },
            });
            departureAt = new Date(departureAt.getTime() + enriched.durationSeconds * 1000);
          }
        };
        const insertTransit = async (path: SearchItinerary) => {
          const first = path.segments[0]; const last = path.segments.at(-1);
          if (!first || !last) return;
          const insertWalk = async (from: { name: string; coordinates: [number, number] }, to: { name: string; coordinates: [number, number] },
            departureAt: Date, meters: number, seconds: number, geometry?: Array<[number, number]> | null,
            geometrySource?: 'osrm-foot-route' | 'gtfs-pathway') => {
            if (meters <= 0) return;
            const sourceGeometry = geometrySource ? trustedRouteGeometry({ mode: 'WALK', source: geometrySource,
              routeGeometry: geometry }) : undefined;
            const estimated = !sourceGeometry;
            const source = estimated ? 'walking-grid-estimate' : geometrySource ?? 'walking-grid-estimate';
            await insertEstimatedLeg({ mode: 'WALK', from, to, departureAt, durationSeconds: seconds || Math.ceil(meters / 1.25),
              distanceMeters: meters, source,
              ...(sourceGeometry ? { routeGeometry: sourceGeometry } : {}),
              metadata: { routeAccuracy: estimated ? 'ESTIMATED' : 'SOURCE_GEOMETRY', availabilityStatus: 'AVAILABLE' } });
          };
          if (path.accessWalk || first.distanceToOriginStopMeters > 0) {
            await insertWalk({ name: route.microPosition === 'before-transit' ? route.estimate.legs.at(-1)?.destination.name ?? first.originStop.name : search.origin.name,
              coordinates: route.microPosition === 'before-transit' ? route.estimate.legs.at(-1)?.destination.coordinates ?? first.originStop.coordinates : search.origin.coordinates },
            { name: first.originStop.name, coordinates: first.originStop.coordinates }, path.departureAt,
            path.accessWalk?.distanceMeters ?? first.distanceToOriginStopMeters, path.accessWalk?.durationSeconds ?? Math.ceil(first.distanceToOriginStopMeters / 1.25),
            path.accessWalk?.geometry ?? null, path.accessWalk ? 'osrm-foot-route' : undefined);
          }
          for (const [segmentIndex, segment] of path.segments.entries()) {
            if (segmentIndex > 0) {
              const previous = path.segments[segmentIndex - 1]!;
              const transferWalk = path.transferWalks?.[segmentIndex - 1];
              const pathwayGeometry = path.transferWalkingGeometries[segmentIndex - 1] ?? null;
              await insertWalk({ name: previous.destinationStop.name, coordinates: previous.destinationStop.coordinates },
                { name: segment.originStop.name, coordinates: segment.originStop.coordinates }, previous.arrivalAt,
                path.transferWalkingMeters[segmentIndex - 1] ?? 0, path.transferWalkingSeconds[segmentIndex - 1] ?? 0,
                transferWalk?.geometry ?? pathwayGeometry,
                transferWalk ? 'osrm-foot-route' : pathwayGeometry ? 'gtfs-pathway' : undefined);
            }
            const allocation = path.fare?.allocations[segmentIndex] ?? null;
            const durationSeconds = Math.max(0, Math.round((segment.arrivalAt.getTime() - segment.departureAt.getTime()) / 1000));
            const provider = providerMetadata.get(segment.providerId);
            const segmentSource = segment.realtimeUpdatedAt ? 'gtfs-realtime-trip-updates' : 'gtfs-static';
            const segmentMetadata = makeGtfsLegMetadata({
              mode: segment.mode, source: segmentSource, routeGeometry: segment.routeGeometry,
              routeGeometrySource: provider?.routeGeometrySource, stops: segment.stops,
              metadata: { providerName: segment.providerName, routeId: segment.routeId, routeName: segment.routeName,
                transportType: segment.transportType, sourceRouteType: segment.sourceRouteType,
                ...(segment.staticFeedSha256 ? { staticFeedSha256: segment.staticFeedSha256 } : {}),
                ...(segment.routeClassification ? { routeClassification: segment.routeClassification } : {}),
                headsign: segment.headsign?.trim() || segment.destinationStop?.name || segment.routeName || 'Прямий рейс', tripId: segment.tripId,
                serviceDate: segment.serviceDate, scheduleSemantics: segment.scheduleSemantics,
                fromStopId: segment.originStop.id, toStopId: segment.destinationStop.id,
                fromStopFeedId: segment.originTransferNodeIds[0] ?? segment.originStop.id,
                toStopFeedId: segment.destinationTransferNodeIds[0] ?? segment.destinationStop.id,
                ...(segment.stops ? { stops: segment.stops } : {}) },
            });
            const inserted = await client.query<{ id: string }>(
              `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,predicted_departure_at,predicted_arrival_at,duration_s,price_minor,price_min_minor,price_max_minor,currency,price_status,availability_status,provider_id,provider_type,state,data_source,last_updated_at,metadata,distance_m)
               VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9,$10,$11,NULL,NULL,$12,$13,$13,$13,$14,$15,'UNKNOWN',$16,'public_transit','SUGGESTED',$17,$18,$19::jsonb,$20) RETURNING id`,
              [journeyId, ordinal++, segment.mode, segment.originStop.coordinates[0], segment.originStop.coordinates[1], segment.originStop.name,
                segment.destinationStop.coordinates[0], segment.destinationStop.coordinates[1], segment.destinationStop.name,
                segment.scheduledDepartureAt, segment.scheduledArrivalAt, durationSeconds, allocation?.priceMinor ?? null,
                path.fare?.currency ?? 'UAH', priceStatusFor(allocation?.priceMinor), segment.providerId,
                segmentSource,
                effectiveGtfsSourceFreshAt(segment),
                JSON.stringify(segmentMetadata),
                    segment.shapeDistanceMeters ?? null],
            );
            firstServiceLegId ??= inserted.rows[0].id;
            responseLegs.push({ id: inserted.rows[0].id, mode: segment.mode, transportType: segment.transportType,
              origin: { name: segment.originStop.name, coordinates: segment.originStop.coordinates },
              destination: { name: segment.destinationStop.name, coordinates: segment.destinationStop.coordinates },
              departureAt: segment.departureAt, arrivalAt: segment.arrivalAt, scheduledDepartureAt: segment.scheduledDepartureAt,
              scheduledArrivalAt: segment.scheduledArrivalAt, durationSeconds, distanceMeters: segment.shapeDistanceMeters ?? null,
              priceMinor: allocation?.priceMinor ?? null, currency: allocation ? path.fare?.currency ?? null : null,
              priceStatus: priceStatusFor(allocation?.priceMinor), availabilityStatus: 'UNKNOWN', source: 'gtfs-static',
              providerName: segment.providerName, routeName: segment.routeName, headsign: segment.headsign?.trim() || segment.destinationStop?.name || segment.routeName || 'Прямий рейс',
              scheduleSemantics: segment.scheduleSemantics, metadata: segmentMetadata,
              ...(segmentMetadata.stops ? { stops: segmentMetadata.stops } : {}),
              ...(segmentMetadata.routeGeometry ? { routeGeometry: segmentMetadata.routeGeometry } : {}),
              liveStatus: 'SCHEDULED', dataFreshnessSeconds: Math.max(0, Math.floor((Date.now() - segment.sourceFreshAt.getTime()) / 1000)),
              lastUpdatedAt: segment.sourceFreshAt, driver: null, vehicle: null });
          }
          if (path.egressWalk || last.distanceFromDestinationStopMeters > 0) {
            await insertWalk({ name: last.destinationStop.name, coordinates: last.destinationStop.coordinates },
              { name: route.microPosition === 'after-transit' ? route.estimate.legs[0]?.origin.name ?? last.destinationStop.name : search.destination.name,
                coordinates: route.microPosition === 'after-transit' ? route.estimate.legs[0]?.origin.coordinates ?? last.destinationStop.coordinates : search.destination.coordinates },
              last.arrivalAt, path.egressWalk?.distanceMeters ?? last.distanceFromDestinationStopMeters,
              path.egressWalk?.durationSeconds ?? Math.ceil(last.distanceFromDestinationStopMeters / 1.25),
              path.egressWalk?.geometry ?? null, path.egressWalk ? 'osrm-foot-route' : undefined);
          }
        };

        if (route.itinerary && route.microPosition === 'after-transit') {
          await insertTransit(route.itinerary); await insertMicromobility();
        } else {
          await insertMicromobility(); if (route.itinerary) await insertTransit(route.itinerary);
        }
        if (firstServiceLegId) await client.query('UPDATE journeys SET current_leg_id=$2 WHERE id=$1', [journeyId, firstServiceLegId]);
        journeys.push({ id: journeyId, offerId: null, origin: search.origin, destination: search.destination, strategy: representative.strategy,
          requestedDepartureAt: search.departureAt.toISOString(), waitingSeconds: route.waitingSeconds,
          recommendedStrategies: representative.recommendedStrategies, strategyRanks: representative.strategyRanks,
          score: representative.score, state: 'PLANNED',
          source: route.itinerary ? 'micromobility+metro-estimate' : 'micromobility-estimate',
          totalDurationSeconds: route.durationSeconds, totalPriceMinor: null, confirmedPriceMinor: null,
          estimatedPriceMinMinor: null, estimatedPriceMaxMinor: null,
          currency: null,
          priceStatus: 'UNKNOWN', walkingMeters: route.walkingMeters,
          transfers: route.transfers, reliabilityScore: null, routeAccuracy: route.estimate.routeAccuracy, legs: responseLegs });
        continue;
      }
      if (candidate.kind === 'community-transit') {
        const composition = candidate;
        const offer = composition.offer;
        const stored = await client.query<{ id: string }>(
          `INSERT INTO journeys(user_id,origin,origin_name,destination,destination_name,requested_departure_at,strategy,state,passenger_count,total_price_minor,estimated_price_min_minor,estimated_price_max_minor,total_duration_s,walking_distance_m,transfer_count,reliability_score,comfort_score)
           VALUES($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,'PLANNED',$10,$11,$11,$11,$12,$13,$14,NULL,NULL)
           RETURNING id`,
          [effectiveUserId, search.origin.coordinates[0], search.origin.coordinates[1], search.origin.name,
            search.destination.coordinates[0], search.destination.coordinates[1], search.destination.name,
            search.departureAt, representative.strategy, search.passengers, composition.priceMinor, composition.durationSeconds,
            composition.walkingMeters, composition.transfers],
        );
        const journeyId = stored.rows[0].id;
        await client.query(
          `INSERT INTO journey_preferences(journey_id,max_price_minor,max_total_duration_s,max_transfers,max_walking_distance_m,min_driver_rating,allow_community,allow_taxi,allow_bus,allow_minibus,allow_rail,allow_public_transport,allow_carsharing,allow_transfer,preferred_vehicle_class,minimum_transfer_buffer_s,max_community_detour_s,max_community_detour_m,allowed_transport_types,allowed_transit_providers,allowed_transit_providers_by_type)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,
          [journeyId, preferenceValues.maxPriceMinor ?? null, preferenceValues.maxTotalDurationSeconds ?? null,
            preferenceValues.maxTransfers ?? null, preferenceValues.maxWalkingMeters ?? null, preferenceValues.minDriverRating ?? null,
            preferenceValues.allowCommunity ?? true, preferenceValues.allowTaxi ?? true, preferenceValues.allowBus ?? true,
            preferenceValues.allowMinibus ?? true, preferenceValues.allowRail ?? true, preferenceValues.allowPublicTransport ?? true,
            preferenceValues.allowCarsharing ?? false, preferenceValues.allowTransfer ?? true, preferenceValues.preferredVehicleClass ?? null,
            configuredTransferBufferSeconds, preferenceValues.maxCommunityDetourSeconds ?? 900,
            preferenceValues.maxCommunityDetourMeters ?? 10000, preferenceValues.allowedTransportTypes ?? [], preferenceValues.allowedTransitProviders ?? [],
            JSON.stringify(preferenceValues.allowedTransitProvidersByType ?? {})],
        );

        const responseLegs: Array<Record<string, unknown>> = [];
        let ordinal = 0;
        let firstServiceLegId: string | null = null;
        const insertWalk = async (
          from: { name: string; coordinates: [number, number] },
          to: { name: string; coordinates: [number, number] },
          departureAt: Date,
          distanceMeters: number,
          durationSeconds: number,
          source: string,
          geometry?: Array<[number, number]> | null,
        ) => {
          if (distanceMeters <= 0) return;
          const sourceGeometry = source === 'osrm-foot-route' || source === 'gtfs-pathway'
            ? trustedRouteGeometry({ mode: 'WALK', source, routeGeometry: geometry }) : undefined;
          const resolvedSource = sourceGeometry ? source : 'walking-grid-estimate';
          const arrivalAt = new Date(departureAt.getTime() + durationSeconds * 1000);
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,duration_s,distance_m,walking_distance_m,currency,price_status,availability_status,provider_type,state,data_source,last_updated_at,metadata)
             VALUES($1,$2,'WALK',ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5,ST_SetSRID(ST_MakePoint($6,$7),4326)::geography,$8,$9,$10,$11,$12,$12,'UAH','UNKNOWN','AVAILABLE','walking','SUGGESTED',$13,now(),$14::jsonb) RETURNING id`,
            [journeyId, ordinal++, from.coordinates[0], from.coordinates[1], from.name,
              to.coordinates[0], to.coordinates[1], to.name, departureAt, arrivalAt, durationSeconds,
              distanceMeters, resolvedSource, JSON.stringify({ routeAccuracy: sourceGeometry ? 'SOURCE_GEOMETRY' : 'ESTIMATED',
                ...(sourceGeometry ? { routeGeometry: sourceGeometry } : {}) })],
          );
          responseLegs.push({ id: inserted.rows[0].id, mode: 'WALK', offerId: null, origin: from, destination: to,
            departureAt, arrivalAt, durationSeconds, distanceMeters, priceMinor: null, currency: null,
            priceStatus: 'UNKNOWN', availabilityStatus: 'AVAILABLE', source: resolvedSource,
            ...(sourceGeometry ? { routeGeometry: sourceGeometry } : {}),
            lastUpdatedAt: new Date().toISOString(), dataFreshnessSeconds: 0, liveStatus: 'UNVERIFIED',
            driver: null, vehicle: null });
        };
        const insertTransitPath = async (path: SearchItinerary, startFrom?: { name: string; coordinates: [number, number] },
          endAt?: { name: string; coordinates: [number, number] }) => {
          const first = path.segments[0];
          const last = path.segments.at(-1);
          if (!first || !last) return;
          const accessWalk = path.accessWalk ?? null;
          if (accessWalk && startFrom) {
            await insertWalk(startFrom, { name: first.originStop.name, coordinates: first.originStop.coordinates },
              path.departureAt, accessWalk.distanceMeters, accessWalk.durationSeconds, 'osrm-foot-route', accessWalk.geometry);
          }
          for (const [segmentIndex, segment] of path.segments.entries()) {
            if (segmentIndex > 0) {
              const previous = path.segments[segmentIndex - 1]!;
              const meters = path.transferWalkingMeters[segmentIndex - 1] ?? 0;
              const seconds = path.transferWalkingSeconds[segmentIndex - 1] ?? 0;
              const transferWalk = path.transferWalks?.[segmentIndex - 1];
              const pathwayGeometry = path.transferWalkingGeometries[segmentIndex - 1] ?? null;
              const geometry = transferWalk?.geometry ?? pathwayGeometry;
              const geometrySource = transferWalk ? 'osrm-foot-route'
                : pathwayGeometry ? 'gtfs-pathway' : 'walking-straight-line-estimate';
              if (meters > 0 && !path.transferInSeat[segmentIndex - 1]) {
                await insertWalk({ name: previous.destinationStop.name, coordinates: previous.destinationStop.coordinates },
                  { name: segment.originStop.name, coordinates: segment.originStop.coordinates },
                  previous.arrivalAt, meters, seconds, geometrySource, geometry);
              }
            }
            const allocation = path.fare?.allocations[segmentIndex] ?? null;
            const durationSeconds = Math.max(0, Math.round((segment.arrivalAt.getTime() - segment.departureAt.getTime()) / 1000));
            const provider = providerMetadata.get(segment.providerId);
            const segmentSource = segment.realtimeUpdatedAt ? 'gtfs-realtime-trip-updates' : 'gtfs-static';
            const segmentMetadata = makeGtfsLegMetadata({
              mode: segment.mode, source: segmentSource, routeGeometry: segment.routeGeometry,
              routeGeometrySource: provider?.routeGeometrySource, stops: segment.stops,
              metadata: { providerName: segment.providerName, routeId: segment.routeId, routeName: segment.routeName,
                transportType: segment.transportType, sourceRouteType: segment.sourceRouteType,
                ...(segment.staticFeedSha256 ? { staticFeedSha256: segment.staticFeedSha256 } : {}),
                ...(segment.routeClassification ? { routeClassification: segment.routeClassification } : {}),
                headsign: segment.headsign?.trim() || segment.destinationStop?.name || segment.routeName || 'Прямий рейс', tripId: segment.tripId,
                serviceDate: segment.serviceDate, scheduleSemantics: segment.scheduleSemantics,
                fromStopId: segment.originStop.id, toStopId: segment.destinationStop.id,
                fromStopFeedId: segment.originTransferNodeIds[0] ?? segment.originStop.id,
                toStopFeedId: segment.destinationTransferNodeIds[0] ?? segment.destinationStop.id,
                ...(allocation ? { fareProductId: allocation.fareProductId,
                  fareIncludedByPreviousSegment: allocation.includedByPreviousFare, fareSource: path.fare?.source } : {}),
                ...(segment.stops ? { stops: segment.stops } : {}) },
            });
            const inserted = await client.query<{ id: string }>(
              `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,predicted_departure_at,predicted_arrival_at,duration_s,price_minor,price_min_minor,price_max_minor,currency,price_status,availability_status,provider_id,provider_type,state,data_source,last_updated_at,metadata,distance_m)
               VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9,$10,$11,$12,$13,$14,$15,$15,$15,$16,$17,'UNKNOWN',$18,'public_transit','SUGGESTED',$19,$20,$21::jsonb,$22) RETURNING id`,
              [journeyId, ordinal++, segment.mode, segment.originStop.coordinates[0], segment.originStop.coordinates[1], segment.originStop.name,
                segment.destinationStop.coordinates[0], segment.destinationStop.coordinates[1], segment.destinationStop.name,
                segment.scheduledDepartureAt, segment.scheduledArrivalAt,
                segment.realtimeUpdatedAt ? segment.departureAt : null, segment.realtimeUpdatedAt ? segment.arrivalAt : null,
                durationSeconds, allocation?.priceMinor ?? null, path.fare?.currency ?? 'UAH', priceStatusFor(allocation?.priceMinor),
                segment.providerId, segmentSource,
                effectiveGtfsSourceFreshAt(segment),
                JSON.stringify(segmentMetadata),
                    segment.shapeDistanceMeters ?? null],
            );
            firstServiceLegId ??= inserted.rows[0].id;
            responseLegs.push({ id: inserted.rows[0].id, mode: segment.mode, offerId: null,
              providerId: segment.providerId, routeId: segment.routeId,
              origin: { name: segment.originStop.name, coordinates: segment.originStop.coordinates },
              destination: { name: segment.destinationStop.name, coordinates: segment.destinationStop.coordinates },
              departureAt: segment.departureAt, arrivalAt: segment.arrivalAt,
              scheduledDepartureAt: segment.scheduledDepartureAt, scheduledArrivalAt: segment.scheduledArrivalAt,
              ...(segment.realtimeUpdatedAt ? { predictedDepartureAt: segment.departureAt, predictedArrivalAt: segment.arrivalAt } : {}),
              durationSeconds, distanceMeters: segment.shapeDistanceMeters ?? null, priceMinor: allocation?.priceMinor ?? null,
              currency: allocation ? path.fare?.currency ?? null : null,
              priceStatus: priceStatusFor(allocation?.priceMinor), availabilityStatus: 'UNKNOWN',
              ...(allocation ? { fareProductId: allocation.fareProductId,
                fareIncludedByPreviousSegment: allocation.includedByPreviousFare, fareSource: path.fare?.source } : {}),
              metadata: segmentMetadata,
              ...(segmentMetadata.stops ? { stops: segmentMetadata.stops } : {}),
              liveStatus: segment.realtimeUpdatedAt ? 'PREDICTED' : 'SCHEDULED',
              dataFreshnessSeconds: Math.max(0, Math.floor((Date.now() - (segment.realtimeUpdatedAt ?? segment.sourceFreshAt).getTime()) / 1000)),
              source: segment.realtimeUpdatedAt ? 'gtfs-realtime-trip-updates' : 'gtfs-static',
              lastUpdatedAt: segment.realtimeUpdatedAt ?? segment.sourceFreshAt, providerName: segment.providerName,
              routeName: segment.routeName, transportType: segment.transportType, headsign: segment.headsign?.trim() || segment.destinationStop?.name || segment.routeName || 'Прямий рейс',
              scheduleSemantics: segment.scheduleSemantics,
              ...(segmentMetadata.routeGeometry ? { routeGeometry: segmentMetadata.routeGeometry } : {}), driver: null, vehicle: null });
          }
          const egressWalk = path.egressWalk ?? null;
          if (egressWalk && endAt) {
            await insertWalk({ name: last.destinationStop.name, coordinates: last.destinationStop.coordinates }, endAt,
              last.arrivalAt, egressWalk.distanceMeters, egressWalk.durationSeconds, 'osrm-foot-route', egressWalk.geometry);
          }
        };

        const prefix = composition.prefix as SearchItinerary | null;
        const suffix = composition.suffix as SearchItinerary | null;
        if (prefix) await insertTransitPath(prefix, search.origin, offer.origin);
        const communityPriceMinor = offer.fareBasis === 'TOTAL_ALL' ? offer.pricePerSeatMinor : offer.pricePerSeatMinor * search.passengers;
        const safeCommunityPriceMinor = Number.isSafeInteger(communityPriceMinor) && communityPriceMinor >= 0 ? communityPriceMinor : null;
        const communityMetadata = legProvenanceMetadata({ mode: 'COMMUNITY', source: 'community-offer',
          routeGeometry: offer.routeGeometry, metadata: { ...offer.metadata, driverId: offer.driverId,
            routeGeometry: offer.routeGeometry, pricePerSeatMinor: offer.pricePerSeatMinor,
            availableSeatsAtSearch: offer.availableSeats } });
        const communityInserted = await client.query<{ id: string }>(
          `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,duration_s,distance_m,price_minor,price_min_minor,price_max_minor,currency,price_status,availability_status,provider_type,offer_id,state,data_source,data_freshness_seconds,last_updated_at,metadata)
           VALUES($1,$2,'COMMUNITY',ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5,ST_SetSRID(ST_MakePoint($6,$7),4326)::geography,$8,$9,$10,$11,$12,$13,$13,$13,$14,$15,'AVAILABLE','community',$16,'SELECTED','community-offer',0,$17,$18::jsonb) RETURNING id`,
          [journeyId, ordinal++, offer.origin.coordinates[0], offer.origin.coordinates[1], offer.origin.name,
            offer.destination.coordinates[0], offer.destination.coordinates[1], offer.destination.name,
            offer.departureAt, offer.arrivalAt, Math.ceil((offer.arrivalAt.getTime() - offer.departureAt.getTime()) / 1000),
            offer.distanceMeters, safeCommunityPriceMinor,
            offer.currency, offer.currency === 'UAH' && safeCommunityPriceMinor !== null ? 'ESTIMATED' : 'UNKNOWN', offer.id, offer.snapshotAt,
            JSON.stringify(communityMetadata)],
        );
        firstServiceLegId ??= communityInserted.rows[0].id;
        responseLegs.push({ id: communityInserted.rows[0].id, mode: 'COMMUNITY', offerId: offer.id,
          origin: offer.origin, destination: offer.destination, departureAt: offer.departureAt, arrivalAt: offer.arrivalAt,
          durationSeconds: Math.ceil((offer.arrivalAt.getTime() - offer.departureAt.getTime()) / 1000),
          distanceMeters: offer.distanceMeters, priceMinor: offer.currency === 'UAH' ? safeCommunityPriceMinor : null,
          pricePerSeatMinor: offer.pricePerSeatMinor, currency: offer.currency,
          priceStatus: offer.currency === 'UAH' && safeCommunityPriceMinor !== null ? 'ESTIMATED' : 'UNKNOWN', availabilityStatus: 'AVAILABLE',
          source: 'community-offer', metadata: communityMetadata,
          ...(communityMetadata.routeGeometry ? { routeGeometry: communityMetadata.routeGeometry } : {}), lastUpdatedAt: offer.snapshotAt,
          dataFreshnessSeconds: Math.max(0, Math.floor((Date.now() - offer.snapshotAt.getTime()) / 1000)),
          liveStatus: 'SCHEDULED', availableSeats: offer.availableSeats, driver: offer.metadata });
        if (suffix) await insertTransitPath(suffix, offer.destination, search.destination);
        if (firstServiceLegId) await client.query('UPDATE journeys SET current_leg_id=$2 WHERE id=$1', [journeyId, firstServiceLegId]);
        journeys.push({ id: journeyId, offerId: offer.id, origin: search.origin, destination: search.destination, strategy: representative.strategy,
          requestedDepartureAt: search.departureAt.toISOString(), waitingSeconds: composition.waitingSeconds,
          recommendedStrategies: representative.recommendedStrategies, strategyRanks: representative.strategyRanks,
          score: representative.score, state: 'PLANNED', source: 'community-transit',
          totalDurationSeconds: composition.durationSeconds, totalPriceMinor: composition.priceMinor,
          confirmedPriceMinor: null, estimatedPriceMinMinor: composition.priceMinor, estimatedPriceMaxMinor: composition.priceMinor,
          currency: composition.currency, priceStatus: composition.priceMinor === null ? 'UNKNOWN' : 'ESTIMATED',
          walkingMeters: composition.walkingMeters, transfers: composition.transfers, reliabilityScore: null, legs: responseLegs });
        continue;
      }
      if (candidate.kind !== 'community') continue;
      const offer = candidate.offer;
      const stored = await client.query<{ id: string }>(
        `INSERT INTO journeys(user_id,origin,origin_name,destination,destination_name,requested_departure_at,strategy,state,passenger_count,total_price_minor,estimated_price_min_minor,estimated_price_max_minor,total_duration_s,walking_distance_m,transfer_count,reliability_score,comfort_score)
         VALUES($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,'PLANNED',$10,$11,$11,$11,$12,0,0,NULL,NULL)
         RETURNING id`,
        [effectiveUserId, search.origin.coordinates[0], search.origin.coordinates[1], search.origin.name,
          search.destination.coordinates[0], search.destination.coordinates[1], search.destination.name,
          search.departureAt, representative.strategy, search.passengers, candidate.totalPriceMinor, candidate.durationSeconds],
      );
      const journeyId = stored.rows[0].id;
      await client.query(
        `INSERT INTO journey_preferences(journey_id,max_price_minor,max_total_duration_s,max_transfers,max_walking_distance_m,min_driver_rating,allow_community,allow_taxi,allow_bus,allow_minibus,allow_rail,allow_public_transport,allow_carsharing,allow_transfer,preferred_vehicle_class,minimum_transfer_buffer_s,max_community_detour_s,max_community_detour_m,allowed_transport_types,allowed_transit_providers,allowed_transit_providers_by_type)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,
        [journeyId, preferenceValues.maxPriceMinor ?? null, preferenceValues.maxTotalDurationSeconds ?? null,
          preferenceValues.maxTransfers ?? null, preferenceValues.maxWalkingMeters ?? null, preferenceValues.minDriverRating ?? null,
          preferenceValues.allowCommunity ?? true, preferenceValues.allowTaxi ?? true, preferenceValues.allowBus ?? true,
          preferenceValues.allowMinibus ?? true, preferenceValues.allowRail ?? true, preferenceValues.allowPublicTransport ?? true,
          preferenceValues.allowCarsharing ?? false, preferenceValues.allowTransfer ?? true, preferenceValues.preferredVehicleClass ?? null,
          configuredTransferBufferSeconds, preferenceValues.maxCommunityDetourSeconds ?? 900,
          preferenceValues.maxCommunityDetourMeters ?? 10000, preferenceValues.allowedTransportTypes ?? [], preferenceValues.allowedTransitProviders ?? [],
          JSON.stringify(preferenceValues.allowedTransitProvidersByType ?? {})],
      );
      const leg = await client.query<{ id: string }>(
        `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,predicted_departure_at,predicted_arrival_at,duration_s,eta_uncertainty_seconds,distance_m,price_minor,price_min_minor,price_max_minor,currency,price_status,availability_status,provider_type,offer_id,reliability_score,transfer_risk_score,state,data_source,data_freshness_seconds,last_updated_at,metadata)
         VALUES($1,0,'COMMUNITY',ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,NULL,NULL,$10,NULL,$11,$12,$12,$12,$13,'ESTIMATED','AVAILABLE','community',$14,NULL,NULL,'SELECTED','community-offer',0,$15,$16::jsonb)
         RETURNING id`,
        [journeyId, offer.origin_lon, offer.origin_lat, offer.origin_name, offer.destination_lon, offer.destination_lat,
          offer.destination_name, offer.departure_at, candidate.arrivalAt, offer.duration_s, offer.distance_m,
          candidate.totalPriceMinor, offer.currency, offer.offer_id, offer.snapshot_at,
          JSON.stringify({ ...(offer.route_source === 'osrm' ? {
            routeGeometrySource: 'osrm-car-route', routeGeometry: parseOfferGeometry(offer.route_geojson),
          } : {}), driverId: offer.driver_id, driverName: offer.driver_name, vehicleId: offer.vehicle_id,
            vehicleMake: offer.vehicle_make, vehicleModel: offer.vehicle_model, rating: offer.average_rating,
            reviewCount: offer.review_count, availableSeatsAtSearch: offer.available_seats, offerCreatedAt: offer.created_at })],
      );
      await client.query('UPDATE journeys SET current_leg_id=$2 WHERE id=$1', [journeyId, leg.rows[0].id]);
      journeys.push({
        id: journeyId, offerId: offer.offer_id, origin: search.origin, destination: search.destination, strategy: representative.strategy,
        requestedDepartureAt: search.departureAt.toISOString(), waitingSeconds: candidate.waitingSeconds,
        recommendedStrategies: representative.recommendedStrategies, strategyRanks: representative.strategyRanks,
        score: representative.score, state: 'PLANNED',
        source: 'community-offer',
        totalDurationSeconds: candidate.durationSeconds, totalPriceMinor: candidate.totalPriceMinor,
        confirmedPriceMinor: null, estimatedPriceMinMinor: candidate.totalPriceMinor, estimatedPriceMaxMinor: candidate.totalPriceMinor,
        walkingMeters: 0, transfers: 0, reliabilityScore: null,
        legs: [{ id: leg.rows[0].id, mode: 'COMMUNITY', offerId: offer.offer_id,
          origin: { name: offer.origin_name, coordinates: [offer.origin_lon, offer.origin_lat] },
          destination: { name: offer.destination_name, coordinates: [offer.destination_lon, offer.destination_lat] },
          departureAt: offer.departure_at, arrivalAt: candidate.arrivalAt, durationSeconds: offer.duration_s,
          distanceMeters: offer.distance_m, priceMinor: candidate.totalPriceMinor, priceStatus: 'ESTIMATED',
          availabilityStatus: 'AVAILABLE', source: 'community-offer',
          ...(offer.route_source === 'osrm' && parseOfferGeometry(offer.route_geojson)
            ? { routeGeometry: parseOfferGeometry(offer.route_geojson), metadata: {
              routeGeometrySource: 'osrm-car-route', routeGeometry: parseOfferGeometry(offer.route_geojson),
            } } : {}),
          lastUpdatedAt: offer.snapshot_at,
          transportType: 'carpool', liveStatus: 'SCHEDULED',
          dataFreshnessSeconds: Math.max(0, Math.floor((Date.now() - offer.snapshot_at.getTime()) / 1000)),
          driver: { id: offer.driver_id, name: offer.driver_name,
            averageRating: offer.average_rating === null ? null : Number(offer.average_rating), reviewCount: offer.review_count },
          vehicle: { id: offer.vehicle_id, make: offer.vehicle_make, model: offer.vehicle_model } }],
      });
    }
    for (const representative of representatives) {
      const ranked = representative.journey;
      if (ranked.kind !== 'gtfs') continue;
      const itinerary: SearchItinerary = ranked.itinerary;
      const first = itinerary.segments[0];
      const last = itinerary.segments.at(-1)!;
      const stored = await client.query<{ id: string }>(
        `INSERT INTO journeys(user_id,origin,origin_name,destination,destination_name,requested_departure_at,strategy,state,passenger_count,total_price_minor,estimated_price_min_minor,estimated_price_max_minor,total_duration_s,walking_distance_m,transfer_count,reliability_score,comfort_score)
         VALUES($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,$7,$8,$9,'PLANNED',$10,$14,$15,$16,$11,$12,$13,NULL,NULL) RETURNING id`,
        [effectiveUserId, search.origin.coordinates[0], search.origin.coordinates[1], search.origin.name,
          search.destination.coordinates[0], search.destination.coordinates[1], search.destination.name,
          search.departureAt, representative.strategy, search.passengers, itinerary.durationSeconds,
          itinerary.walkingMeters, itinerary.transfers,
          itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null,
          itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinMinor ?? itinerary.fare.priceMinor : null,
          itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMaxMinor ?? itinerary.fare.priceMinor : null],
      );
      const journeyId = stored.rows[0].id;
      await client.query(
        `INSERT INTO journey_preferences(journey_id,max_price_minor,max_total_duration_s,max_transfers,max_walking_distance_m,min_driver_rating,allow_community,allow_taxi,allow_bus,allow_minibus,allow_rail,allow_public_transport,allow_carsharing,allow_transfer,preferred_vehicle_class,minimum_transfer_buffer_s,max_community_detour_s,max_community_detour_m,allowed_transport_types,allowed_transit_providers,allowed_transit_providers_by_type)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,
        [journeyId, preferenceValues.maxPriceMinor ?? null, preferenceValues.maxTotalDurationSeconds ?? null,
          preferenceValues.maxTransfers ?? null, preferenceValues.maxWalkingMeters ?? null, preferenceValues.minDriverRating ?? null,
          preferenceValues.allowCommunity ?? true, preferenceValues.allowTaxi ?? true, preferenceValues.allowBus ?? true,
          preferenceValues.allowMinibus ?? true, preferenceValues.allowRail ?? true, preferenceValues.allowPublicTransport ?? true,
          preferenceValues.allowCarsharing ?? false, preferenceValues.allowTransfer ?? true, preferenceValues.preferredVehicleClass ?? null,
          configuredTransferBufferSeconds, preferenceValues.maxCommunityDetourSeconds ?? 900,
          preferenceValues.maxCommunityDetourMeters ?? 10000, preferenceValues.allowedTransportTypes ?? [], preferenceValues.allowedTransitProviders ?? [],
          JSON.stringify(preferenceValues.allowedTransitProvidersByType ?? {})],
      );

      const responseLegs: Array<Record<string, unknown>> = [];
      let ordinal = 0;
      let firstTransitLegId: string | null = null;
      const saveWalkLeg = async (
        origin: { name: string; coordinates: [number, number] },
        destination: { name: string; coordinates: [number, number] },
        departureAt: Date,
        meters: number,
        label: string,
        options: { durationSeconds?: number; routeGeometry?: Array<[number, number]> | null; source?: string } = {},
      ) => {
        if (meters <= 0) return;
        const durationSeconds = options.durationSeconds ?? Math.ceil(meters / 1.25);
        const arrivalAt = new Date(departureAt.getTime() + durationSeconds * 1000);
        const walkGeometry = options.source ? trustedRouteGeometry({ mode: 'WALK', source: options.source,
          routeGeometry: options.routeGeometry }) : undefined;
        const estimated = !options.source || !walkGeometry;
        const walkSource = estimated ? 'walking-grid-estimate' : options.source;
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,duration_s,distance_m,walking_distance_m,currency,price_status,availability_status,provider_type,state,data_source,last_updated_at,metadata)
           VALUES($1,$2,'WALK',ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5,ST_SetSRID(ST_MakePoint($6,$7),4326)::geography,$8,$9,$10,$11,$12,$12,'UAH','UNKNOWN','AVAILABLE','walking','SUGGESTED',$14,now(),$13::jsonb) RETURNING id`,
          [journeyId, ordinal++, origin.coordinates[0], origin.coordinates[1], origin.name,
            destination.coordinates[0], destination.coordinates[1], destination.name, departureAt, arrivalAt,
            durationSeconds, meters, JSON.stringify({ estimate: estimated, method: walkSource,
              routeAccuracy: estimated ? 'ESTIMATED' : 'SOURCE_GEOMETRY',
              ...(walkGeometry ? { routeGeometry: walkGeometry } : {}),
              ...(estimated ? { walkingSpeedMetersPerSecond: 1.25 } : {}) }),
            walkSource],
        );
        responseLegs.push({ id: inserted.rows[0].id, mode: 'WALK', offerId: null, origin, destination,
          departureAt, arrivalAt, durationSeconds, distanceMeters: meters, priceMinor: null,
          priceStatus: 'UNKNOWN', availabilityStatus: 'AVAILABLE', source: walkSource,
          ...(walkGeometry ? { routeGeometry: walkGeometry } : {}),
          lastUpdatedAt: new Date().toISOString(), dataFreshnessSeconds: 0, liveStatus: 'UNVERIFIED',
          driver: null, vehicle: null, title: label });
      };

      await saveWalkLeg(
        { name: search.origin.name, coordinates: search.origin.coordinates },
        { name: first.originStop.name, coordinates: first.originStop.coordinates },
        itinerary.departureAt, itinerary.accessWalk?.distanceMeters ?? first.distanceToOriginStopMeters, 'До першої зупинки',
        itinerary.accessWalk ? { durationSeconds: itinerary.accessWalk.durationSeconds, routeGeometry: itinerary.accessWalk.geometry, source: 'osrm-foot-route' } : {},
      );
      for (const [segmentIndex, segment] of itinerary.segments.entries()) {
        if (segmentIndex > 0) {
          const previous = itinerary.segments[segmentIndex - 1];
          await saveWalkLeg(
            { name: previous.destinationStop.name, coordinates: previous.destinationStop.coordinates },
            { name: segment.originStop.name, coordinates: segment.originStop.coordinates },
            previous.arrivalAt, itinerary.transferWalkingMeters[segmentIndex - 1], 'Пересадка між зупинками',
            { durationSeconds: itinerary.transferWalkingSeconds[segmentIndex - 1],
              routeGeometry: itinerary.transferWalks?.[segmentIndex - 1]?.geometry ?? itinerary.transferWalkingGeometries[segmentIndex - 1],
              source: itinerary.transferWalks?.[segmentIndex - 1] ? 'osrm-foot-route'
                : itinerary.transferWalkingGeometries[segmentIndex - 1] ? 'gtfs-pathway' : undefined },
          );
        }
        const durationSeconds = Math.max(0, Math.round((segment.arrivalAt.getTime() - segment.departureAt.getTime()) / 1000));
        // Only publish geometry supplied by GTFS/provider data. Fabricating a line
        // from stop coordinates would make a shape-less transit leg look routed.
        const segmentSource = segment.realtimeUpdatedAt ? 'gtfs-realtime-trip-updates' : 'gtfs-static';
        const provider = providerMetadata.get(segment.providerId);
        const cashAllocation = itinerary.cashFare?.allocations[segmentIndex] ?? null;
        const segmentMetadata = makeGtfsLegMetadata({
          mode: segment.mode, source: segmentSource, routeGeometry: segment.routeGeometry,
          routeGeometrySource: provider?.routeGeometrySource, stops: segment.stops,
          metadata: { providerName: segment.providerName, routeId: segment.routeId, routeName: segment.routeName, transportType: segment.transportType,
            ...(segment.staticFeedSha256 ? { staticFeedSha256: segment.staticFeedSha256 } : {}),
            sourceRouteType: segment.sourceRouteType,
            ...(segment.routeClassification ? { routeClassification: segment.routeClassification } : {}),
            headsign: segment.headsign?.trim() || segment.destinationStop?.name || segment.routeName || 'Прямий рейс', tripId: segment.tripId, serviceDate: segment.serviceDate,
            scheduleSemantics: segment.scheduleSemantics,
            fromStopId: segment.originStop.id, toStopId: segment.destinationStop.id,
            fromStopFeedId: segment.originTransferNodeIds[0] ?? segment.originStop.id,
            toStopFeedId: segment.destinationTransferNodeIds[0] ?? segment.destinationStop.id,
            ...(itinerary.fare?.allocations[segmentIndex] ? { fareProductId: itinerary.fare.allocations[segmentIndex].fareProductId,
              fareIncludedByPreviousSegment: itinerary.fare.allocations[segmentIndex].includedByPreviousFare,
              fareSource: itinerary.fare.source } : {}),
            ...(cashAllocation ? { cashPriceMinor: cashAllocation.priceMinor, cashCurrency: cashAllocation.currency,
              cashFareProductId: cashAllocation.fareProductId, cashFareSource: itinerary.cashFare?.source } : {}),
            ...(segment.stops ? { stops: segment.stops } : {}) },
        });
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO journey_legs(journey_id,ordinal,mode,origin,origin_name,destination,destination_name,scheduled_departure_at,scheduled_arrival_at,predicted_departure_at,predicted_arrival_at,duration_s,price_minor,price_min_minor,price_max_minor,currency,price_status,availability_status,provider_id,provider_type,state,data_source,last_updated_at,metadata,distance_m)
           VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9,$10,$11,$12,$13,$14,$15,$15,$15,$16,$17,'UNKNOWN',$18,'public_transit','SUGGESTED',$19,$20,$21::jsonb,$22) RETURNING id`,
          [journeyId, ordinal++, segment.mode, segment.originStop.coordinates[0], segment.originStop.coordinates[1], segment.originStop.name,
            segment.destinationStop.coordinates[0], segment.destinationStop.coordinates[1], segment.destinationStop.name,
            segment.scheduledDepartureAt, segment.scheduledArrivalAt,
            segment.realtimeUpdatedAt ? segment.departureAt : null,
            segment.realtimeUpdatedAt ? segment.arrivalAt : null,
            durationSeconds,
            itinerary.fare?.allocations[segmentIndex]?.priceMinor ?? null,
            itinerary.fare?.currency ?? 'UAH', priceStatusFor(itinerary.fare?.allocations[segmentIndex]?.priceMinor), segment.providerId,
            segmentSource,
            effectiveGtfsSourceFreshAt(segment),
          JSON.stringify(segmentMetadata),
                segment.shapeDistanceMeters ?? null],
        );
        firstTransitLegId ??= inserted.rows[0].id;
        responseLegs.push({ id: inserted.rows[0].id, mode: segment.mode, offerId: null,
          providerId: segment.providerId, routeId: segment.routeId,
          origin: { name: segment.originStop.name, coordinates: segment.originStop.coordinates },
          destination: { name: segment.destinationStop.name, coordinates: segment.destinationStop.coordinates },
          departureAt: segment.departureAt, arrivalAt: segment.arrivalAt,
          scheduledDepartureAt: segment.scheduledDepartureAt, scheduledArrivalAt: segment.scheduledArrivalAt,
          ...(segment.realtimeUpdatedAt ? { predictedDepartureAt: segment.departureAt, predictedArrivalAt: segment.arrivalAt } : {}),
          durationSeconds,
          distanceMeters: segment.shapeDistanceMeters ?? null, priceMinor: itinerary.fare?.allocations[segmentIndex]?.priceMinor ?? null,
          currency: itinerary.fare?.currency ?? null, priceStatus: priceStatusFor(itinerary.fare?.allocations[segmentIndex]?.priceMinor), availabilityStatus: 'UNKNOWN',
          ...(itinerary.fare?.allocations[segmentIndex] ? {
            fareProductId: itinerary.fare.allocations[segmentIndex].fareProductId,
            fareIncludedByPreviousSegment: itinerary.fare.allocations[segmentIndex].includedByPreviousFare,
            fareSource: itinerary.fare.source,
          } : {}),
          ...(cashAllocation ? {
            cashPriceMinor: cashAllocation.priceMinor,
            cashCurrency: cashAllocation.currency,
            cashFareProductId: cashAllocation.fareProductId,
            cashFareSource: itinerary.cashFare?.source,
          } : {}),
          metadata: segmentMetadata,
          liveStatus: segment.realtimeUpdatedAt ? 'PREDICTED' : 'SCHEDULED',
          dataFreshnessSeconds: Math.max(0, Math.floor((Date.now() - (segment.realtimeUpdatedAt ?? segment.sourceFreshAt).getTime()) / 1000)),
          source: segment.realtimeUpdatedAt ? 'gtfs-realtime-trip-updates' : 'gtfs-static',
          lastUpdatedAt: segment.realtimeUpdatedAt ?? segment.sourceFreshAt, providerName: segment.providerName,
          routeName: segment.routeName, transportType: segment.transportType, headsign: segment.headsign?.trim() || segment.destinationStop?.name || segment.routeName || 'Прямий рейс',
          scheduleSemantics: segment.scheduleSemantics,
          ...(segmentMetadata.stops ? { stops: segmentMetadata.stops } : {}),
          ...(segmentMetadata.routeGeometry ? { routeGeometry: segmentMetadata.routeGeometry } : {}), driver: null, vehicle: null });
      }
      await saveWalkLeg(
        { name: last.destinationStop.name, coordinates: last.destinationStop.coordinates },
        { name: search.destination.name, coordinates: search.destination.coordinates },
        last.arrivalAt, itinerary.egressWalk?.distanceMeters ?? last.distanceFromDestinationStopMeters, 'Від останньої зупинки',
        itinerary.egressWalk ? { durationSeconds: itinerary.egressWalk.durationSeconds, routeGeometry: itinerary.egressWalk.geometry, source: 'osrm-foot-route' } : {},
      );
      if (firstTransitLegId) await client.query('UPDATE journeys SET current_leg_id=$2 WHERE id=$1', [journeyId, firstTransitLegId]);
      journeys.push({ id: journeyId, offerId: null, origin: search.origin, destination: search.destination, source: 'gtfs-static', providerName: itinerary.providerName,
        requestedDepartureAt: search.departureAt.toISOString(), waitingSeconds: itinerary.waitingSeconds,
        strategy: representative.strategy, recommendedStrategies: representative.recommendedStrategies,
        strategyRanks: representative.strategyRanks,
        score: representative.score, state: 'PLANNED',
        totalDurationSeconds: itinerary.durationSeconds,
        totalPriceMinor: itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null, confirmedPriceMinor: null,
        estimatedPriceMinMinor: itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null,
        estimatedPriceMaxMinor: itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null,
        currency: itinerary.fare?.currency ?? null, priceStatus: priceStatusFor(itinerary.fare?.currency === 'UAH' ? itinerary.fare.priceMinor : null), walkingMeters: itinerary.walkingMeters,
        transfers: itinerary.transfers, reliabilityScore: null, legs: responseLegs });
      if (itinerary.walkReachExtended || (!walkingRoutingConfigured
        && (first.distanceToOriginStopMeters > transitAccessWalkingMeters
          || last.distanceFromDestinationStopMeters > transitEgressWalkingMeters))) {
        returnedWalkReachExtendedCount += 1;
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (gtfsSecondarySearchUnavailable) {
    providerErrors.push('Частину додаткових мультимодальних пересадок не вдалося перевірити; основні результати залишено без непідтверджених комбінацій.');
  }
  const unsupportedPreferences = [
    ...unsupportedSelectedTypes,
    ...(search.preferences.preferredVehicleClass ? ['preferredVehicleClass'] : []),
    ...(hasUnpricedTransitCandidates ? ['maxPriceMinor:public-transit-fare-unavailable'] : []),
    ...(hasUnpricedMicromobilityCandidates ? ['maxPriceMinor:micromobility-price-unavailable'] : []),
    ...(search.strategy === 'CHEAPEST' && (scheduledCandidates.length > 0 || hasUnpricedTransitCandidates || hasUnpricedMicromobilityCandidates) ? ['CHEAPEST:unpriced-route-segments-unavailable'] : []),
    ...(search.preferences.maxTransfers !== undefined && search.preferences.maxTransfers > MAX_GTFS_TRANSFERS ? [`maxTransfers:limited-to-${MAX_GTFS_TRANSFERS}`] : []),
  ];
  // Only searched groups measure reach; a thrown search is a failure, not an empty corridor,
  // so the reason must not turn a worker crash into "no stops nearby".
  const walkReachSummary = transitSearchFailed ? null : summarizeGtfsWalkReach(gtfsWorkerSearch.searches);
  const noStopWithinWalkingDistance = walkReachSummary?.blocked === true;
  // Disclose only selected GTFS journeys that were actually persisted and returned. The raw
  // worker summary and routed candidate counter may describe candidates later filtered or unranked.
  const walkReachExtended = returnedWalkReachExtendedCount > 0;
  const partialReasons = getJourneySearchPartialReasons({
    candidateGenerationTruncated,
    providerErrorCount: providerErrors.length,
    unsupportedPreferenceCount: unsupportedPreferences.length,
    scheduledCandidatesNeedWalkingRouting: pedestrianRoutingCoverageUnavailable
      || (scheduledCandidates.length > 0 && (!walkingRoutingConfigured || pedestrianRoutesUnavailable)),
    noStopWithinWalkingDistance,
    walkReachExtended,
  });
  const truncationState = getJourneySearchTruncationState({
    candidateGenerationTruncated,
    resultSamplingTruncated,
    rankedAlternativesOmitted: paretoCandidates.some((candidate) => !selectedCandidateIds.has(candidate.id)),
  });
  // A realtime fallback still produced schedule-based results, so it is not a failed provider.
  const failedTransitProviderIds = new Set(gtfsWorkerSearch.errors
    .filter((error) => error.kind !== 'realtime' && error.providerId)
    .map((error) => error.providerId as string));
  const completeness = buildSearchCompleteness({
    providersQueried: eligibleGtfsProviders.length,
    providersFailed: failedTransitProviderIds.size,
    routeTypesInCorridor: routePlannerTypes,
    requestedRouteTypes: search.preferences.allowedTransportTypes,
    candidatesGenerated: generatedTransitCandidateCount + candidates.length + communityTransitCandidates.length + micromobilityCandidates.length
      + (directWalkingCandidate ? 1 : 0),
    candidatesValidated: rankedCandidates.length,
    candidatesDeduplicated: paretoCandidates.length,
    resultsReturned: journeys.length,
    searchTruncated: Object.values(truncationState).some(Boolean),
    transitSearchFailed,
    ...((noStopWithinWalkingDistance || walkReachExtended) ? { walkingReach: {
      nearestOriginStopMeters: walkReachSummary?.nearestOriginStopMeters ?? null,
      nearestDestinationStopMeters: walkReachSummary?.nearestDestinationStopMeters ?? null,
      // The routes are shown even though the walk overshoots the standard reach; the client needs
      // the fact and the distance to say so instead of leaving a long walk unsuspicious.
      ...(walkReachExtended ? { extended: true, journeysWithExtendedReach: returnedWalkReachExtendedCount } : {}),
    } } : {}),
  });
  res.json({ data: {
    journeys: journeys.map((journey) => sanitizePersistedJourney(journey as Record<string, unknown> & { legs?: unknown })),
    requestedStrategy: search.strategy,
    availableStrategies,
    candidateCount: rankedCandidates.length,
    paretoCount: paretoCandidates.length,
    returnedCount: journeys.length,
    alternativeLimitPerStrategy,
    gtfsTruncation,
    completeness,
    ...truncationState,
    partial: partialReasons.length > 0,
    partialReasons,
    blockedProviders,
    unsupportedPreferences,
    providerErrors,
  } });
}));

app.get('/api/v1/vehicles', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, make, model, model_year, seat_count, verification_status, plate, trust_level, is_active, created_at
       FROM vehicles WHERE owner_id = $1 AND archived_at IS NULL ORDER BY is_active DESC,created_at DESC`, [req.userId],
  );
  res.json({ data: rows });
}));

app.get('/api/v1/users/me/verification', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (verification_type,vehicle_id)
            id,verification_type,vehicle_id,status,created_at,reviewed_at,review_note
       FROM verification_records WHERE user_id=$1
      ORDER BY verification_type,vehicle_id,created_at DESC,id DESC`, [req.userId],
  );
  res.json({ data: rows });
}));

app.post('/api/v1/vehicles/:id/verification/evidence/upload-url', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const contentType = req.body?.contentType;
  if (!isAllowedVerificationEvidenceType(contentType)) throw new ApiError(400, 'Only JPEG, PNG, and PDF verification evidence is allowed');
  const { rows } = await pool.query('SELECT 1 FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL', [req.params.id, req.userId]);
  if (!rows[0]) throw new ApiError(404, 'vehicle unavailable');
  const key = `verification-evidence/${req.userId}/${req.params.id}/${crypto.randomUUID()}`;
  try {
    const upload = await createVerificationEvidenceUpload(key, contentType);
    res.json({ data: { key, ...upload } });
  } catch (error) {
    if (error instanceof ObjectStorageUnavailableError || (error instanceof Error && (error.name === 'CredentialsProviderError' || error.message.includes('ECONNREFUSED')))
        || (error as { code?: string })?.code === 'ECONNREFUSED' || (error as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED') {
      throw new ApiError(503, 'Private verification evidence storage is not configured', 'verification_storage_unavailable');
    }
    throw error;
  }
}));

app.post('/api/v1/vehicles/:id/verification', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const vehicleId = req.params.id;
  const vehiclePrefix = `verification-evidence/${req.userId}/${vehicleId}/`;
  const registrationKey = req.body?.registrationEvidenceKey;
  const licenseKey = req.body?.driverLicenseEvidenceKey;
  const validKey = (key: unknown): key is string => typeof key === 'string' && key.startsWith(vehiclePrefix) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key.slice(vehiclePrefix.length));
  const registrationType = req.body?.registrationContentType;
  const licenseType = req.body?.driverLicenseContentType;
  if (!validKey(registrationKey) || !validKey(licenseKey) || registrationKey === licenseKey ||
      !isAllowedVerificationEvidenceType(registrationType) || !isAllowedVerificationEvidenceType(licenseType)) {
    throw new ApiError(400, 'Vehicle registration and driver license evidence are required');
  }

  try {
    const [registrationValid, licenseValid] = await Promise.all([
      verifyVerificationEvidenceObject(registrationKey, registrationType),
      verifyVerificationEvidenceObject(licenseKey, licenseType),
    ]);
    if (!registrationValid || !licenseValid) throw new ApiError(400, 'Evidence does not match the required document format or size', 'invalid_verification_evidence');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof ObjectStorageUnavailableError || (error instanceof Error && (error.name === 'CredentialsProviderError' || error.message.includes('ECONNREFUSED')))
        || (error as { code?: string })?.code === 'ECONNREFUSED' || (error as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED') {
      throw new ApiError(503, 'Private verification evidence storage is not configured', 'verification_storage_unavailable');
    }
    throw new ApiError(503, 'Uploaded evidence could not be verified', 'verification_evidence_check_failed');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vehicle = await client.query('SELECT id FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE', [vehicleId, req.userId]);
    if (!vehicle.rows[0]) throw new ApiError(404, 'vehicle unavailable');
    const pending = await client.query(
      `SELECT verification_type FROM verification_records
        WHERE user_id=$1 AND vehicle_id=$2 AND verification_type IN ('vehicle','driver_license') AND status='pending'`, [req.userId, vehicleId],
    );
    if (pending.rowCount) throw new ApiError(409, 'A verification review is already pending', 'verification_already_pending');
    await client.query(
      `INSERT INTO verification_records(user_id,vehicle_id,verification_type,evidence_ref)
       VALUES ($1,$2,'vehicle',$3),($1,$2,'driver_license',$4)`, [req.userId, vehicleId, registrationKey, licenseKey],
    );
    await client.query("UPDATE vehicles SET verification_status='pending' WHERE id=$1", [vehicleId]);
    await client.query('INSERT INTO driver_profiles(user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [req.userId]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'verification.submitted', 'vehicle', vehicleId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  res.status(202).json({ data: { vehicleId, status: 'pending' } });
}));

app.get('/api/v1/admin/verification', requireAuth, requireStaff, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id,r.user_id,r.vehicle_id,r.verification_type,r.status,r.created_at,
            u.display_name,v.make,v.model,v.model_year,v.seat_count
       FROM verification_records r JOIN users u ON u.id=r.user_id
       LEFT JOIN vehicles v ON v.id=r.vehicle_id
      WHERE r.status='pending' ORDER BY r.created_at,r.id LIMIT 100`,
  );
  res.json({ data: rows });
}));

app.get('/api/v1/admin/verification/:id/evidence', requireAuth, requireStaff, asyncHandler(async (req, res) => {
  const { rows } = await pool.query<{ user_id: string; evidence_ref: string | null }>(
    `SELECT user_id,evidence_ref FROM verification_records WHERE id=$1 AND status='pending'`, [req.params.id],
  );
  if (!rows[0]?.evidence_ref) throw new ApiError(404, 'pending verification evidence unavailable');
  if (rows[0].user_id === req.userId) throw new ApiError(403, 'Reviewers cannot access their own verification evidence');
  let url: string;
  try { url = await getVerificationEvidenceUrl(rows[0].evidence_ref); }
  catch (error) {
    if (error instanceof StoredEvidenceUnavailableError) throw new ApiError(404, 'Private verification evidence is unavailable', 'verification_evidence_unavailable');
    if (error instanceof ObjectStorageUnavailableError || (error instanceof Error && (error.name === 'CredentialsProviderError' || error.message.includes('ECONNREFUSED')))
        || (error as { code?: string })?.code === 'ECONNREFUSED' || (error as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED') {
      throw new ApiError(503, 'Private verification evidence storage is not configured', 'verification_storage_unavailable');
    }
    throw error;
  }
  await pool.query('UPDATE verification_records SET evidence_accessed_at=now() WHERE id=$1 AND status=\'pending\'', [req.params.id]);
  await pool.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'verification.evidence.accessed', 'verification', req.params.id]);
  res.json({ data: { url, expiresInSeconds: 180 } });
}));

app.post('/api/v1/admin/verification/:id/decision', requireAuth, requireStaff, asyncHandler(async (req, res) => {
  const decision = req.body?.decision;
  const note = req.body?.note;
  if ((decision !== 'approved' && decision !== 'rejected') ||
      (note !== undefined && (typeof note !== 'string' || note.trim().length > 1000)) ||
      (decision === 'rejected' && (typeof note !== 'string' || note.trim().length < 3))) {
    throw new ApiError(400, 'Decision must be approved or rejected; rejection requires a short reason');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const subject = await client.query<{ vehicle_id: string | null }>('SELECT vehicle_id FROM verification_records WHERE id=$1', [req.params.id]);
    if (!subject.rows[0]) throw new ApiError(404, 'verification record unavailable');
    if (subject.rows[0].vehicle_id) await client.query('SELECT id FROM vehicles WHERE id=$1 FOR UPDATE', [subject.rows[0].vehicle_id]);
    const found = await client.query<{
      id: string; user_id: string; vehicle_id: string | null; verification_type: string; status: string; evidence_accessed_at: Date | null;
    }>(`SELECT id,user_id,vehicle_id,verification_type,status,evidence_accessed_at
          FROM verification_records WHERE id=$1 FOR UPDATE`, [req.params.id]);
    const record = found.rows[0];
    if (!record) throw new ApiError(404, 'verification record unavailable');
    if (record.user_id === req.userId) throw new ApiError(403, 'Reviewers cannot review their own verification record');
    if (record.status !== 'pending') throw new ApiError(409, 'Verification was already reviewed', 'verification_already_reviewed');
    if (!record.evidence_accessed_at) throw new ApiError(409, 'Reviewer must open the private evidence before deciding', 'verification_evidence_not_reviewed');

    await client.query(
      `UPDATE verification_records SET status=$2,reviewer_id=$3,review_note=$4,reviewed_at=now() WHERE id=$1`,
      [record.id, decision, req.userId, typeof note === 'string' ? note.trim() || null : null],
    );
    if (decision === 'rejected' && record.vehicle_id) {
      const siblings = await client.query<{ id: string; verification_type: string }>(
        `UPDATE verification_records SET status='rejected',reviewer_id=$3,review_note=$4,reviewed_at=now()
          WHERE user_id=$1 AND vehicle_id=$2 AND status='pending' AND id<>$5
            AND verification_type IN ('vehicle','driver_license')
          RETURNING id,verification_type`,
        [record.user_id, record.vehicle_id, req.userId, typeof note === 'string' ? note.trim() : null, record.id],
      );
      for (const sibling of siblings.rows) {
        await client.query(
          `INSERT INTO audit_events(actor_id,action,entity_type,entity_id,details)
           VALUES ($1,'verification.rejected','verification',$2,jsonb_build_object('verificationType',$3::text,'reason','paired_document_rejected'))`,
          [req.userId, sibling.id, sibling.verification_type],
        );
      }
    }
    let vehicleStatus: string | null = null;
    if (record.vehicle_id) {
      const statuses = await client.query<{ vehicle_document: string | null; driver_license: string | null }>(
        `SELECT
          (SELECT status FROM verification_records WHERE user_id=$1 AND vehicle_id=$2 AND verification_type='vehicle' ORDER BY created_at DESC,id DESC LIMIT 1) AS vehicle_document,
          (SELECT status FROM verification_records WHERE user_id=$1 AND vehicle_id=$2 AND verification_type='driver_license' ORDER BY created_at DESC,id DESC LIMIT 1) AS driver_license`,
        [record.user_id, record.vehicle_id],
      );
      const { vehicle_document, driver_license } = statuses.rows[0];
      vehicleStatus = vehicle_document === 'approved' && driver_license === 'approved' ? 'verified'
        : vehicle_document === 'rejected' || driver_license === 'rejected' ? 'rejected' : 'pending';
      await client.query(`UPDATE vehicles SET verification_status=$2,trust_level=GREATEST(trust_level,CASE WHEN $3::text='approved' AND $4::text='approved' THEN 3 WHEN $3::text='approved' THEN 2 ELSE 0 END) WHERE id=$1`,
        [record.vehicle_id, vehicleStatus, vehicle_document, driver_license]);
      if (driver_license === 'approved') {
        await client.query(
          `INSERT INTO driver_profiles(user_id,verification_level,profile_status)
           VALUES ($1,'identity','active')
           ON CONFLICT (user_id) DO UPDATE SET verification_level='identity',profile_status='active',updated_at=now()`, [record.user_id],
        );
      }
    }
    await client.query(
      `INSERT INTO audit_events(actor_id,action,entity_type,entity_id,details)
       VALUES ($1,$2,'verification',$3,jsonb_build_object('decision',$4::text,'verificationType',$5::text))`,
      [req.userId, `verification.${decision}`, record.id, decision, record.verification_type],
    );
    await client.query('COMMIT');
    res.json({ data: { id: record.id, status: decision, vehicleStatus } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/v1/vehicles', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const { make, model, modelYear, seats } = req.body ?? {};
  const plate = normalizePlate(req.body?.plate);
  if (!plate) throw new ApiError(400, 'A valid licence plate is required (e.g. AA1234BB)', 'invalid_plate');
  if (typeof make !== 'string' || make.trim().length < 1 || make.length > 80 ||
      typeof model !== 'string' || model.trim().length < 1 || model.length > 100 ||
      !Number.isInteger(modelYear) || modelYear < 1950 || modelYear > new Date().getUTCFullYear() + 1 ||
      !Number.isInteger(seats) || seats < 1 || seats > 20) {
    throw new ApiError(400, 'invalid vehicle fields');
  }
  const client = await pool.connect();
  let rows;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [req.userId]);
    const active = await client.query('SELECT 1 FROM vehicles WHERE owner_id=$1 AND is_active AND archived_at IS NULL', [req.userId]);
    ({ rows } = await client.query(
      `INSERT INTO vehicles(owner_id,make,model,model_year,seat_count,is_active,plate)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id,make,model,model_year,seat_count,verification_status,plate,trust_level,is_active,created_at`,
      [req.userId, make.trim(), model.trim(), modelYear, seats, active.rowCount === 0, plate],
    ));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505') throw new ApiError(409, 'A vehicle with this plate is already registered', 'plate_exists');
    throw error;
  } finally {
    client.release();
  }
  await pool.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.created', 'vehicle', rows[0].id]);
  res.status(201).json({ data: rows[0] });
}));

app.patch('/api/v1/vehicles/:id', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const { make, model, modelYear, seats } = req.body ?? {};
  const plate = req.body?.plate === undefined ? undefined : normalizePlate(req.body.plate);
  if (plate === null) throw new ApiError(400, 'A valid licence plate is required (e.g. AA1234BB)', 'invalid_plate');
  if ((make !== undefined && (typeof make !== 'string' || make.trim().length < 1 || make.trim().length > 80)) ||
      (model !== undefined && (typeof model !== 'string' || model.trim().length < 1 || model.trim().length > 100)) ||
      (modelYear !== undefined && (!Number.isInteger(modelYear) || modelYear < 1950 || modelYear > new Date().getUTCFullYear() + 1)) ||
      (seats !== undefined && (!Number.isInteger(seats) || seats < 1 || seats > 20))) {
    throw new ApiError(400, 'invalid vehicle fields');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const owned = await client.query('SELECT id FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE', [req.params.id, req.userId]);
    if (!owned.rows[0]) throw new ApiError(404, 'vehicle unavailable');
    if (seats !== undefined) {
      const incompatible = await client.query(
        "SELECT 1 FROM offers WHERE vehicle_id=$1 AND departure_at>now() AND status='published' AND total_seats>$2 LIMIT 1", [req.params.id, seats],
      );
      if (incompatible.rows[0]) throw new ApiError(409, 'Vehicle capacity cannot be reduced below an upcoming published trip', 'vehicle_capacity_in_use');
    }
    const { rows } = await client.query(
      `UPDATE vehicles SET make=COALESCE($3,make),model=COALESCE($4,model),model_year=COALESCE($5,model_year),seat_count=COALESCE($6,seat_count),plate=COALESCE($7,plate),
        trust_level=CASE WHEN COALESCE($7,plate) IS NOT NULL AND trust_level<1 AND EXISTS (SELECT 1 FROM vehicle_photos p WHERE p.vehicle_id=vehicles.id) THEN 1 ELSE trust_level END
        WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL
        RETURNING id,make,model,model_year,seat_count,verification_status,plate,trust_level,is_active,created_at`,
      [req.params.id, req.userId, make?.trim() ?? null, model?.trim() ?? null, modelYear ?? null, seats ?? null, plate ?? null],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.updated', 'vehicle', req.params.id]);
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/v1/vehicles/:id/activate', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [req.userId]);
    const target = await client.query('SELECT id FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE', [req.params.id, req.userId]);
    if (!target.rows[0]) throw new ApiError(404, 'vehicle unavailable');
    await client.query('UPDATE vehicles SET is_active=false WHERE owner_id=$1 AND is_active', [req.userId]);
    const { rows } = await client.query(
      `UPDATE vehicles SET is_active=true WHERE id=$1 AND owner_id=$2
       RETURNING id,make,model,model_year,seat_count,verification_status,plate,trust_level,is_active,created_at`, [req.params.id, req.userId],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.activated', 'vehicle', req.params.id]);
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.delete('/api/v1/vehicles/:id', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vehicle = await client.query<{ id: string; is_active: boolean }>('SELECT id,is_active FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE', [req.params.id, req.userId]);
    if (!vehicle.rows[0]) throw new ApiError(404, 'vehicle unavailable');
    const activeTrips = await client.query(
      `SELECT 1 FROM offers o WHERE o.vehicle_id=$1 AND o.departure_at>now() AND o.status='published' LIMIT 1`, [req.params.id],
    );
    if (activeTrips.rows[0]) throw new ApiError(409, 'Vehicle has upcoming trips and cannot be archived', 'vehicle_has_upcoming_trips');
    // Archived, not erased: past trips and bookings keep pointing at the vehicle they were made with.
    await client.query('UPDATE vehicles SET is_active=false,archived_at=now() WHERE id=$1', [req.params.id]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.archived', 'vehicle', req.params.id]);
    // The active vehicle was removed: the most recently added remaining one takes over so the driver is never left without an active car.
    let activatedVehicleId: string | null = null;
    if (vehicle.rows[0].is_active) {
      const next = await client.query<{ id: string }>(
        `UPDATE vehicles SET is_active=true WHERE id=(SELECT id FROM vehicles WHERE owner_id=$1 AND archived_at IS NULL ORDER BY (trust_level>=1) DESC,created_at DESC LIMIT 1) RETURNING id`, [req.userId]);
      activatedVehicleId = next.rows[0]?.id ?? null;
      if (activatedVehicleId) await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.activated', 'vehicle', activatedVehicleId]);
    }
    await client.query('COMMIT');
    res.json({ data: { id: req.params.id, archived: true, activatedVehicleId } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

/** Photos per vehicle: one is required, up to this many are allowed. The limit lives in one place so it can be raised without changing the data model. */
const MAX_VEHICLE_PHOTOS = Math.max(1, Math.min(10, Number(process.env.MAX_VEHICLE_PHOTOS) || 3));

app.post('/api/v1/vehicles/:id/photos/upload-url', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const contentType = req.body?.contentType;
  if (!isAllowedPhotoType(contentType)) throw new ApiError(400, 'Only JPEG, PNG, and WebP vehicle photos are allowed');
  const { rows } = await pool.query('SELECT 1 FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL', [req.params.id, req.userId]);
  if (!rows[0]) throw new ApiError(404, 'vehicle unavailable');
  const stored = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM vehicle_photos WHERE vehicle_id=$1', [req.params.id]);
  if (stored.rows[0].count >= MAX_VEHICLE_PHOTOS) throw new ApiError(409, `A vehicle can have at most ${MAX_VEHICLE_PHOTOS} photos`, 'vehicle_photo_limit');
  const key = `vehicle-photos/${req.userId}/${req.params.id}/${crypto.randomUUID()}`;
  try {
    const upload = await createVehiclePhotoUpload(key, contentType);
    res.json({ data: { key, ...upload } });
  } catch (error) {
    if (error instanceof ObjectStorageUnavailableError || (error instanceof Error && error.name === 'CredentialsProviderError')) {
      throw new ApiError(503, 'Vehicle photo storage is not configured', 'object_storage_unavailable');
    }
    throw error;
  }
}));

const registerVehiclePhotoFn = async (req: AuthenticatedRequest, res: Response) => {
  const key = req.body?.key;
  const contentType = req.body?.contentType;
  const prefix = `vehicle-photos/${req.userId}/${req.params.id}/`;
  if (typeof key !== 'string' || !key.startsWith(prefix) || !/^[0-9a-f-]{36}$/i.test(key.slice(prefix.length)) || !isAllowedPhotoType(contentType)) {
    throw new ApiError(400, 'invalid vehicle photo reference');
  }
  const { rows: vehicle } = await pool.query('SELECT 1 FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL', [req.params.id, req.userId]);
  if (!vehicle[0]) throw new ApiError(404, 'vehicle unavailable');
  let valid: boolean;
  let photoUrl: string;
  try {
    valid = await verifyVehiclePhotoObject(key, contentType);
    if (!valid) {
      await deleteStoredVehiclePhoto(key).catch(() => undefined);
      throw new ApiError(400, 'Uploaded file does not match the required image type or size', 'invalid_vehicle_photo');
    }
    photoUrl = await getVehiclePhotoUrl(key);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof ObjectStorageUnavailableError || (error instanceof Error && error.name === 'CredentialsProviderError')) {
      throw new ApiError(503, 'Vehicle photo storage is not configured', 'object_storage_unavailable');
    }
    throw new ApiError(503, 'Uploaded photo could not be verified', 'vehicle_photo_verification_failed');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM vehicles WHERE id=$1 AND owner_id=$2 FOR UPDATE', [req.params.id, req.userId]);
    const existing = await client.query<{ count: number; next_sort_order: number }>(
      'SELECT count(*)::int AS count,(COALESCE(max(sort_order),-1)+1)::int AS next_sort_order FROM vehicle_photos WHERE vehicle_id=$1', [req.params.id]);
    if (existing.rows[0].count >= MAX_VEHICLE_PHOTOS) {
      await deleteStoredVehiclePhoto(key).catch(() => undefined);
      throw new ApiError(409, `A vehicle can have at most ${MAX_VEHICLE_PHOTOS} photos`, 'vehicle_photo_limit');
    }
    const { rows } = await client.query(
      'INSERT INTO vehicle_photos(vehicle_id,object_key,is_primary,sort_order) VALUES ($1,$2,$3,$4) RETURNING id,vehicle_id,is_primary,sort_order,created_at',
      [req.params.id, key, existing.rows[0].count === 0, existing.rows[0].next_sort_order],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.photo.added', 'vehicle', req.params.id]);
    // Level 1 is automatic: a valid plate plus a validated photo make the vehicle usable without an administrator.
    const promoted = await client.query("UPDATE vehicles SET trust_level=GREATEST(trust_level,1) WHERE id=$1 AND plate IS NOT NULL AND trust_level<1 RETURNING id", [req.params.id]);
    if (promoted.rowCount) await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.auto_verified', 'vehicle', req.params.id]);
    await client.query('COMMIT');
    res.status(201).json({ data: { ...rows[0], url: photoUrl, trust_level: Math.max(promoted.rowCount ? 1 : 0, 0) } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};
const registerVehiclePhoto = asyncHandler(registerVehiclePhotoFn);
app.post('/api/v1/vehicles/:id/photos', requireAuth, requireRole('driver'), registerVehiclePhoto);

app.post('/api/v1/vehicles/:id/photos/file', requireAuth, requireRole('driver'), photoBody, asyncHandler(async (req, res) => {
  const { rows } = await pool.query<{ photos: number }>('SELECT (SELECT count(*)::int FROM vehicle_photos WHERE vehicle_id=v.id) AS photos FROM vehicles v WHERE v.id=$1 AND v.owner_id=$2 AND v.archived_at IS NULL', [req.params.id, req.userId]);
  if (!rows[0]) throw new ApiError(404, 'vehicle unavailable');
  if (rows[0].photos >= MAX_VEHICLE_PHOTOS) throw new ApiError(409, `A vehicle can have at most ${MAX_VEHICLE_PHOTOS} photos`, 'vehicle_photo_limit');
  await storeUploaded(`vehicle-photos/${req.userId}/${req.params.id}/${crypto.randomUUID()}`, req);
  await registerVehiclePhotoFn(req, res);
}));

// Signed, short-lived, same-origin photo delivery.
app.get('/api/v1/media/photo/:key', asyncHandler(async (req, res) => {
  const key = verifyMediaRequest(req.params.key, req.query.e, req.query.s);
  if (!key) throw new ApiError(404, 'photo unavailable');
  try {
    const photo = await readPhotoObject(key);
    res.setHeader('content-type', photo.contentType);
    res.setHeader('cache-control', 'private, max-age=600');
    res.setHeader('x-content-type-options', 'nosniff');
    if (photo.contentLength) res.setHeader('content-length', String(photo.contentLength));
    (photo.body as NodeJS.ReadableStream).pipe(res);
  } catch (error) {
    if (storageError(error)) throw new ApiError(503, 'Photo storage is not configured', 'object_storage_unavailable');
    throw new ApiError(404, 'photo unavailable');
  }
}));

app.get('/api/v1/vehicles/:id/photos', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id,p.is_primary,p.sort_order,p.created_at,p.object_key FROM vehicle_photos p JOIN vehicles v ON v.id=p.vehicle_id
      WHERE p.vehicle_id=$1 AND v.owner_id=$2 AND v.archived_at IS NULL ORDER BY p.sort_order,p.is_primary DESC,p.created_at,p.id`, [req.params.id, req.userId],
  );
  if (!rows.length) {
    const owned = await pool.query('SELECT 1 FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL', [req.params.id, req.userId]);
    if (!owned.rows[0]) throw new ApiError(404, 'vehicle unavailable');
    res.json({ data: [] });
    return;
  }
  try {
    res.json({ data: await Promise.all(rows.map(async ({ object_key, ...photo }) => ({ ...photo, url: await getVehiclePhotoUrl(object_key) }))) });
  } catch (error) {
    if (error instanceof ObjectStorageUnavailableError || (error instanceof Error && error.name === 'CredentialsProviderError')) {
      throw new ApiError(503, 'Vehicle photo storage is not configured', 'object_storage_unavailable');
    }
    throw error;
  }
}));

app.put('/api/v1/vehicles/:id/photos/order', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const requested = req.body?.photoIds;
  if (!Array.isArray(requested) || requested.length > MAX_VEHICLE_PHOTOS) throw new ApiError(400, 'photoIds must list this vehicle\'s photos in display order', 'invalid_vehicle_photo_order');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vehicle = await client.query('SELECT id FROM vehicles WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE', [req.params.id, req.userId]);
    if (!vehicle.rows[0]) throw new ApiError(404, 'vehicle unavailable');
    const photos = await client.query<{ id: string }>('SELECT id FROM vehicle_photos WHERE vehicle_id=$1 FOR UPDATE', [req.params.id]);
    const existingIds = photos.rows.map((photo) => photo.id);
    if (!isExactVehiclePhotoOrder(requested, existingIds, MAX_VEHICLE_PHOTOS)) {
      throw new ApiError(409, 'photoIds must contain each owned vehicle photo exactly once', 'invalid_vehicle_photo_order');
    }
    await client.query(
      `WITH ordered AS (SELECT id,ordinality::int-1 AS sort_order FROM unnest($2::uuid[]) WITH ORDINALITY AS item(id,ordinality))
       UPDATE vehicle_photos AS photo SET sort_order=ordered.sort_order FROM ordered
       WHERE photo.vehicle_id=$1 AND photo.id=ordered.id`, [req.params.id, requested],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.photo.order_changed', 'vehicle', req.params.id]);
    await client.query('COMMIT');
    res.json({ data: { photoIds: requested } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.patch('/api/v1/vehicles/:id/photos/:photoId/primary', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const photo = await client.query(
      `SELECT p.id FROM vehicle_photos p JOIN vehicles v ON v.id=p.vehicle_id
        WHERE p.id=$1 AND p.vehicle_id=$2 AND v.owner_id=$3 AND v.archived_at IS NULL FOR UPDATE OF v,p`, [req.params.photoId, req.params.id, req.userId],
    );
    if (!photo.rows[0]) throw new ApiError(404, 'vehicle photo unavailable');
    await client.query('UPDATE vehicle_photos SET is_primary=false WHERE vehicle_id=$1', [req.params.id]);
    const { rows } = await client.query(
      'UPDATE vehicle_photos SET is_primary=true WHERE id=$1 RETURNING id,vehicle_id,is_primary,sort_order,created_at', [req.params.photoId],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.photo.primary_changed', 'vehicle', req.params.id]);
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.delete('/api/v1/vehicles/:id/photos/:photoId', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const found = await pool.query<{ object_key: string; is_primary: boolean }>(
    `SELECT p.object_key,p.is_primary FROM vehicle_photos p JOIN vehicles v ON v.id=p.vehicle_id
      WHERE p.id=$1 AND p.vehicle_id=$2 AND v.owner_id=$3 AND v.archived_at IS NULL`, [req.params.photoId, req.params.id, req.userId],
  );
  if (!found.rows[0]) throw new ApiError(404, 'vehicle photo unavailable');
  try { await deleteStoredVehiclePhoto(found.rows[0].object_key); }
  catch (error) {
    if (error instanceof ObjectStorageUnavailableError || (error instanceof Error && error.name === 'CredentialsProviderError')) {
      throw new ApiError(503, 'Vehicle photo storage is not configured', 'object_storage_unavailable');
    }
    throw new ApiError(503, 'Vehicle photo could not be deleted', 'vehicle_photo_delete_failed');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM vehicles WHERE id=$1 AND owner_id=$2 FOR UPDATE', [req.params.id, req.userId]);
    const removed = await client.query(
      'DELETE FROM vehicle_photos WHERE id=$1 AND vehicle_id=$2 RETURNING is_primary', [req.params.photoId, req.params.id],
    );
    if (!removed.rows[0]) throw new ApiError(404, 'vehicle photo unavailable');
    if (removed.rows[0].is_primary) {
      await client.query(
        'UPDATE vehicle_photos SET is_primary=true WHERE id=(SELECT id FROM vehicle_photos WHERE vehicle_id=$1 ORDER BY sort_order,created_at,id LIMIT 1)', [req.params.id],
      );
    }
    await client.query(
      `WITH ordered AS (SELECT id,row_number() OVER (ORDER BY sort_order,created_at,id)-1 AS position FROM vehicle_photos WHERE vehicle_id=$1)
       UPDATE vehicle_photos AS photo SET sort_order=ordered.position FROM ordered WHERE photo.id=ordered.id`, [req.params.id],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'vehicle.photo.deleted', 'vehicle', req.params.id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  res.json({ data: { id: req.params.photoId, deleted: true } });
}));

app.post('/api/v1/offers', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const body = req.body ?? {};
  const { vehicleId, originName, destinationName, origin, destination, departureAt, pricePerSeatMinor, seats, fareBasis } = body;
  const pointValid = (point: unknown) => Array.isArray(point) && point.length === 2 &&
    typeof point[0] === 'number' && typeof point[1] === 'number' &&
    Number.isFinite(point[0]) && Number.isFinite(point[1]) && Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90;
  const departure = new Date(departureAt);
  if (typeof vehicleId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(vehicleId) ||
      typeof originName !== 'string' || originName.trim().length < 1 || originName.length > MAX_PLACE_NAME_LENGTH ||
      typeof destinationName !== 'string' || destinationName.trim().length < 1 || destinationName.length > MAX_PLACE_NAME_LENGTH ||
      !pointValid(origin) || !pointValid(destination) || !Number.isFinite(departure.getTime()) || departure <= new Date() ||
      !Number.isInteger(pricePerSeatMinor) || pricePerSeatMinor < 1 || pricePerSeatMinor > 100_000_000 ||
      !Number.isInteger(seats) || seats < 1 || seats > 20 ||
      (fareBasis !== undefined && fareBasis !== 'PER_SEAT' && fareBasis !== 'TOTAL_ALL')) {
    throw new ApiError(400, 'invalid offer fields');
  }
  let roadRoute: Awaited<ReturnType<typeof getRoadRoute>> | undefined;
  if (process.env.NODE_ENV === 'production' || process.env.ROUTING_ENGINE_URL) {
    try { roadRoute = await getRoadRoute(origin as [number, number], destination as [number, number]); }
    catch (error) {
      if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, 'routing_unavailable');
      throw error;
    }
  }
  const arrivalAt = roadRoute ? new Date(departure.getTime() + roadRoute.durationSeconds * 1000) : null;
  const routeGeoJson = roadRoute ? JSON.stringify({ type: 'LineString', coordinates: roadRoute.geometry }) : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vehicle = await client.query<{ seat_count: number; has_photo: boolean }>(
      `SELECT v.seat_count,EXISTS(SELECT 1 FROM vehicle_photos p WHERE p.vehicle_id=v.id) AS has_photo
         FROM vehicles v WHERE v.id=$1 AND v.owner_id=$2 AND v.trust_level>=1 FOR SHARE`,
      [vehicleId, req.userId],
    );
    if (!vehicle.rows[0]) throw new ApiError(404, 'verified vehicle unavailable');
    if (!vehicle.rows[0].has_photo) throw new ApiError(409, 'A verified vehicle photo is required before publishing', 'vehicle_photo_required');
    if (seats > Number(vehicle.rows[0].seat_count)) throw new ApiError(400, 'offer exceeds vehicle capacity');
    const { rows } = await client.query(
      `INSERT INTO offers(driver_id,vehicle_id,origin_name,destination_name,origin,destination,route,departure_at,arrival_at,distance_m,duration_s,route_source,price_per_seat_minor,total_seats,available_seats,fare_basis)
       VALUES ($1,$2,$3,$4,ST_SetSRID(ST_MakePoint($5,$6),4326)::geography,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,
         CASE WHEN $9::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($9),4326) END,$10,$11,$12,$13,$14,$15,$16,$16,$17)
       RETURNING id,origin_name,destination_name,departure_at,arrival_at,distance_m,duration_s,route_source,price_per_seat_minor,currency,total_seats,available_seats,status,fare_basis`,
      [req.userId, vehicleId, originName.trim(), destinationName.trim(), origin[0], origin[1], destination[0], destination[1], routeGeoJson,
        departure.toISOString(), arrivalAt?.toISOString() ?? null, roadRoute ? Math.round(roadRoute.distanceMeters) : null,
        roadRoute ? Math.round(roadRoute.durationSeconds) : null, roadRoute ? 'osrm' : (process.env.NODE_ENV === 'production' ? null : 'development_unrouted'), pricePerSeatMinor, seats, fareBasis ?? 'PER_SEAT'],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'offer.created', 'offer', rows[0].id]);
    await client.query('COMMIT');
    res.status(201).json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/v1/bookings', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT b.id, b.offer_id, b.seat_count, b.total_price_minor, b.currency, b.fee_class, b.platform_fee_minor, b.fee_rule_version, b.status, b.created_at,
            b.completed_at, b.cancelled_at,
            o.origin_name, o.destination_name, o.departure_at, o.arrival_at, o.duration_s, u.display_name AS driver_name, p.display_name AS passenger_name,
            (o.driver_id=$1) AS current_user_is_driver,
            (SELECT count(*)::int FROM booking_completion_confirmations cc WHERE cc.booking_id=b.id) AS completion_confirmation_count,
            EXISTS(SELECT 1 FROM booking_completion_confirmations cc WHERE cc.booking_id=b.id AND cc.user_id=$1) AS current_user_confirmed_completion,
            EXISTS(SELECT 1 FROM reviews rv WHERE rv.booking_id=b.id AND rv.author_id=$1) AS current_user_has_review,
            (SELECT json_build_object('id',a.id,'summary',a.summary,'new_unit_price_minor',a.new_unit_price_minor,'created_at',a.created_at)
               FROM booking_change_approvals a WHERE a.booking_id=b.id AND a.status='pending' LIMIT 1) AS pending_change
       FROM bookings b JOIN offers o ON o.id = b.offer_id JOIN users u ON u.id = o.driver_id
       JOIN users p ON p.id=b.passenger_id
      WHERE b.passenger_id = $1 OR o.driver_id=$1 ORDER BY b.created_at DESC LIMIT 100`, [req.userId],
  );
  res.json({ data: rows });
}));

app.get('/api/v1/bookings/:id/events', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) throw new ApiError(400, 'invalid booking ID');
  const { rows } = await pool.query(
    `SELECT e.id,e.from_status,e.to_status,e.actor_id,e.reason,e.created_at
       FROM booking_events e JOIN bookings b ON b.id=e.booking_id JOIN offers o ON o.id=b.offer_id
      WHERE b.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) ORDER BY e.created_at,e.id`, [req.params.id, req.userId],
  );
  if (!rows.length) {
    const booking = await pool.query('SELECT 1 FROM bookings WHERE id=$1 AND passenger_id=$2', [req.params.id, req.userId]);
    if (!booking.rows[0]) throw new ApiError(404, 'booking unavailable');
  }
  res.json({ data: rows });
}));

app.post('/api/v1/bookings', requireAuth, asyncHandler(async (req, res) => {
  const userId = req.userId!;
  const offerId = req.body?.offerId;
  const seats = req.body?.seats;
  const journeyId = req.body?.journeyId;
  const journeyLegId = req.body?.journeyLegId;
  const hasJourneyReference = journeyId !== undefined || journeyLegId !== undefined;
  const key = req.get('idempotency-key');
  if (typeof offerId !== 'string' || !/^[0-9a-f-]{36}$/i.test(offerId)) throw new ApiError(400, 'valid offerId is required');
  if (!Number.isInteger(seats) || seats < 1 || seats > 20) throw new ApiError(400, 'seats must be an integer from 1 to 20');
  if (hasJourneyReference && (typeof journeyId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(journeyId)
      || typeof journeyLegId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(journeyLegId))) {
    throw new ApiError(400, 'journeyId and journeyLegId must be supplied together');
  }
  if (!key || key.length < 16 || key.length > 128) throw new ApiError(400, 'Idempotency-Key must be 16–128 characters');

  const rawBoarding = req.body?.boardingOrdinal;
  const rawAlighting = req.body?.alightingOrdinal;
  let boarding = WHOLE_ROUTE_BOARDING, alighting = WHOLE_ROUTE_ALIGHTING;
  if (rawBoarding !== undefined || rawAlighting !== undefined) {
    if (!Number.isInteger(rawBoarding) || !Number.isInteger(rawAlighting)
        || rawBoarding < 1 || rawAlighting <= rawBoarding || rawAlighting > MAX_PARTIAL_ALIGHTING) {
      throw new ApiError(400, 'boardingOrdinal and alightingOrdinal must be integers with 1 <= boarding < alighting <= 32766');
    }
    boarding = rawBoarding; alighting = rawAlighting;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const offer = await client.query<{ price_per_seat_minor: number; currency: string; available_seats: number; total_seats: number; fare_basis: string; driver_id: string; status: string; departure_at: Date; route_points: number | null }>(
      'SELECT price_per_seat_minor, currency, available_seats, total_seats, fare_basis, driver_id, status, departure_at, ST_NPoints(route) AS route_points FROM offers WHERE id = $1 FOR UPDATE', [offerId],
    );
    const currentOffer = offer.rows[0];
    if (!currentOffer || currentOffer.status !== 'published') throw new ApiError(404, 'offer unavailable');

    const prior = await client.query(
      'SELECT id, offer_id, seat_count, total_price_minor, currency, fee_class, platform_fee_minor, fee_rule_version, status, boarding_ordinal, alighting_ordinal FROM bookings WHERE passenger_id = $1 AND idempotency_key = $2',
      [userId, key],
    );
    if (prior.rows[0]) {
      // Legacy bookings have NULL ordinals and occupy the whole route.
      if (prior.rows[0].offer_id !== offerId || Number(prior.rows[0].seat_count) !== seats
        || Number(prior.rows[0].boarding_ordinal ?? WHOLE_ROUTE_BOARDING) !== boarding
        || Number(prior.rows[0].alighting_ordinal ?? WHOLE_ROUTE_ALIGHTING) !== alighting) throw new ApiError(409, 'idempotency key already used for another request');
      const priorJourney = await client.query<{ id: string }>(
        'SELECT id FROM journey_legs WHERE booking_id=$1 AND journey_id=$2 AND id=$3',
        [prior.rows[0].id, journeyId ?? null, journeyLegId ?? null],
      );
      const bookingHasJourney = await client.query<{ id: string }>('SELECT id FROM journey_legs WHERE booking_id=$1', [prior.rows[0].id]);
      if ((hasJourneyReference && !priorJourney.rows[0]) || (!hasJourneyReference && bookingHasJourney.rows[0])) {
        throw new ApiError(409, 'idempotency key already used with another Journey association');
      }
      await client.query('COMMIT');
      res.status(200).json({ data: prior.rows[0], replayed: true });
      return;
    }
    if (new Date(currentOffer.departure_at).getTime() <= Date.now()) {
      throw new ApiError(409, 'offer departure has passed', 'offer_expired');
    }
    if (currentOffer.driver_id === userId) throw new ApiError(400, 'drivers cannot book their own offer');
    if (rawBoarding !== undefined || rawAlighting !== undefined) {
      const violation = routeIntervalViolation(currentOffer.route_points === null ? null : Number(currentOffer.route_points), alighting);
      if (violation) throw new ApiError(400, violation.message, violation.code);
    }
    const intervalOccupancy = await maxOccupancyOverInterval(client, offerId, boarding, alighting);
    if (intervalOccupancy + seats > Number(currentOffer.total_seats)) throw new ApiError(409, 'not enough available seats', 'no_capacity');

    if (hasJourneyReference) {
      const selected = await client.query<{ passenger_count: number; journey_state: string; leg_state: string; leg_mode: string; offer_id: string; booking_id: string | null; leg_count: number; community_leg_count: number }>(
        `SELECT j.passenger_count,j.state AS journey_state,l.state AS leg_state,l.mode AS leg_mode,l.offer_id,l.booking_id,
                (SELECT count(*)::int FROM journey_legs all_legs WHERE all_legs.journey_id=j.id) AS leg_count,
                (SELECT count(*)::int FROM journey_legs community_legs WHERE community_legs.journey_id=j.id AND community_legs.mode='COMMUNITY') AS community_leg_count
           FROM journeys j JOIN journey_legs l ON l.journey_id=j.id
          WHERE j.id=$1 AND l.id=$2 AND j.user_id=$3 FOR UPDATE OF j,l`, [journeyId, journeyLegId, userId],
      );
      const journeySelection = selected.rows[0];
      const normalJourneyBooking = journeySelection?.leg_mode === 'COMMUNITY' && journeySelection.offer_id === offerId && journeySelection.leg_state === 'SELECTED'
        && !journeySelection.booking_id && journeySelection.journey_state === 'PLANNED' && journeySelection.community_leg_count === 1
        && Number(journeySelection.passenger_count) === seats;
      let rescueJourneyBooking = false;
      if (journeySelection?.journey_state === 'REPLANNING' && journeySelection.leg_state === 'CANCELLED'
          && journeySelection.booking_id && journeySelection.leg_count === 1
          && Number(journeySelection.passenger_count) === seats) {
        const rescue = await client.query<{ allowed: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM bookings cancelled
               JOIN offers original ON original.id=cancelled.offer_id
               JOIN offers replacement ON replacement.id=$2
              WHERE cancelled.id=$1 AND cancelled.passenger_id=$3 AND cancelled.status='cancelled'
                AND original.id<>replacement.id AND replacement.status='published'
                AND replacement.departure_at>now() AND replacement.available_seats >= $4
                AND replacement.departure_at BETWEEN GREATEST(now(),original.departure_at-interval '2 hours')
                                                  AND original.departure_at+interval '4 hours'
                AND ST_DWithin(replacement.destination,original.destination,20000)
                AND (
                  ST_DWithin(replacement.origin,original.origin,20000)
                  OR (original.route IS NOT NULL AND replacement.route IS NOT NULL
                    AND replacement.route_source IS NOT NULL AND replacement.route_source<>'development_unrouted'
                    AND ST_DWithin(replacement.origin,original.route::geography,20000)
                    AND ST_LineLocatePoint(original.route,replacement.origin::geometry)
                      < ST_LineLocatePoint(original.route,replacement.destination::geometry))
                )
                AND NOT EXISTS (
                  SELECT 1 FROM user_blocks blocked
                   WHERE (blocked.blocker_id=replacement.driver_id AND blocked.blocked_id=cancelled.passenger_id)
                      OR (blocked.blocker_id=cancelled.passenger_id AND blocked.blocked_id=replacement.driver_id)
                )
           ) AS allowed`, [journeySelection.booking_id, offerId, userId, seats],
        );
        rescueJourneyBooking = rescue.rows[0]?.allowed === true;
      }
      if (!normalJourneyBooking && !rescueJourneyBooking) {
        throw new ApiError(409, 'Journey leg is no longer bookable or does not match this offer and passenger count', 'journey_leg_unavailable');
      }
    }

    const total = currentOffer.fare_basis === 'TOTAL_ALL'
      ? Number(currentOffer.price_per_seat_minor)
      : Number(currentOffer.price_per_seat_minor) * seats;
    const fee = calculatePlatformFee(total, 'community');
    const booking = await client.query(
      `INSERT INTO bookings(offer_id, passenger_id, seat_count, unit_price_minor, total_price_minor, currency, fee_class, platform_fee_minor, fee_rule_version, idempotency_key, boarding_ordinal, alighting_ordinal, fare_basis)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id, offer_id, seat_count, unit_price_minor, total_price_minor, currency, fee_class, platform_fee_minor, fee_rule_version, status, created_at, boarding_ordinal, alighting_ordinal, fare_basis`,
      [offerId, userId, seats, currentOffer.price_per_seat_minor, total, currentOffer.currency, fee.feeClass, fee.platformFeeMinor, fee.ruleVersion, key, boarding, alighting, currentOffer.fare_basis],
    );
    await recordOccupancy(client, { offerId, bookingId: booking.rows[0].id, boarding, alighting, seats });
    const remainingSeats = await refreshAvailableSeats(client, offerId);
    await client.query('INSERT INTO conversations(booking_id) VALUES ($1)', [booking.rows[0].id]);
    await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id) VALUES ($1,NULL,'confirmed',$2)", [booking.rows[0].id, userId]);
    await client.query('INSERT INTO conversation_members(conversation_id,user_id) SELECT id,$2 FROM conversations WHERE booking_id=$1', [booking.rows[0].id, currentOffer.driver_id]);
    await client.query('INSERT INTO conversation_members(conversation_id,user_id) SELECT id,$2 FROM conversations WHERE booking_id=$1', [booking.rows[0].id, userId]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [userId, 'booking.created', 'booking', booking.rows[0].id]);
    await insertRealtimeOutbox(client, 'booking.confirmed', `booking.confirmed:${booking.rows[0].id}`,
      [userId, currentOffer.driver_id], {
        booking_id: booking.rows[0].id, offer_id: offerId, status: 'confirmed', seat_count: seats,
        available_seats: remainingSeats,
      });
    if (hasJourneyReference) {
      const selectedLeg = await client.query<{ state: string; ordinal: number }>(
        'SELECT state,ordinal FROM journey_legs WHERE id=$1 AND journey_id=$2', [journeyLegId, journeyId],
      );
      if (selectedLeg.rows[0]?.state === 'CANCELLED') {
        await client.query("UPDATE journey_legs SET state='REPLACED',updated_at=now() WHERE id=$1", [journeyLegId]);
        await client.query(
          `INSERT INTO journey_legs(
             journey_id,ordinal,mode,origin,origin_name,destination,destination_name,
             scheduled_departure_at,scheduled_arrival_at,duration_s,distance_m,
             price_minor,price_min_minor,price_max_minor,currency,price_status,availability_status,
             offer_id,booking_id,state,data_source,last_updated_at,metadata
           )
           SELECT $1,$2,'COMMUNITY',o.origin,o.origin_name,o.destination,o.destination_name,
                  o.departure_at,o.arrival_at,o.duration_s,o.distance_m,$3,$3,$3,o.currency,'LOCKED','AVAILABLE',
                  o.id,$4,'CONFIRMED','MARSHGO Community',now(),jsonb_build_object('rescue_from_leg_id',$6::text)
             FROM offers o WHERE o.id=$5`,
          [journeyId, selectedLeg.rows[0].ordinal + 1, total, booking.rows[0].id, offerId, journeyLegId],
        );
      } else {
        await client.query(
          `UPDATE journey_legs SET booking_id=$2,state='CONFIRMED',price_status='LOCKED',price_minor=$3,
             price_min_minor=$3,price_max_minor=$3,updated_at=now() WHERE id=$1`, [journeyLegId, booking.rows[0].id, total],
        );
      }
      const journeyLegCount = await client.query<{ leg_count: number }>(
        'SELECT count(*)::int AS leg_count FROM journey_legs WHERE journey_id=$1', [journeyId],
      );
      const compositeJourney = Number(journeyLegCount.rows[0]?.leg_count ?? 0) > 1;
      if (compositeJourney) {
        // The private-ride leg is now confirmed, while public-transit legs are
        // still suggestions. Do not present this single payment as the price
        // for the entire multimodal journey.
        await client.query(
          `UPDATE journeys SET confirmed_price_minor=NULL,state='PARTIALLY_RESERVED',updated_at=now() WHERE id=$1`, [journeyId],
        );
      } else {
        await client.query(
          `UPDATE journeys SET confirmed_price_minor=$2,total_price_minor=$2,estimated_price_min_minor=$2,
             estimated_price_max_minor=$2,state='READY',updated_at=now() WHERE id=$1`, [journeyId, total],
        );
      }
      await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [userId, 'journey.leg.booked', 'journey', journeyId]);
      await insertRealtimeOutbox(client, 'journey.updated', `journey.updated:booking:${booking.rows[0].id}`,
        [userId], { journey_id: journeyId, journey_leg_id: journeyLegId, booking_id: booking.rows[0].id,
          state: compositeJourney ? 'PARTIALLY_RESERVED' : 'READY' });
    }
    await client.query('COMMIT');
    res.status(201).json({ data: booking.rows[0], replayed: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/v1/bookings/:id/cancel', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) throw new ApiError(400, 'invalid booking ID');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query<{ id: string; offer_id: string; seat_count: number; status: string; driver_id: string; passenger_id: string }>(
      'SELECT b.id,b.offer_id,b.seat_count,b.status,o.driver_id,b.passenger_id FROM bookings b JOIN offers o ON o.id=b.offer_id WHERE b.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF b,o', [req.params.id, req.userId],
    );
    const booking = locked.rows[0];
    if (!booking) throw new ApiError(404, 'booking unavailable');
    if (booking.status === 'cancelled') {
      await client.query('COMMIT');
      res.json({ data: { id: booking.id, status: 'cancelled' }, replayed: true });
      return;
    }
    if (booking.status !== 'confirmed') throw new ApiError(409, 'booking cannot be cancelled');
    await client.query("UPDATE bookings SET status='cancelled', cancelled_at=now() WHERE id=$1", [booking.id]);
    await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id) VALUES ($1,'confirmed','cancelled',$2)", [booking.id, req.userId]);
    await releaseOccupancy(client, booking.id);
    const inventory = { rows: [{ available_seats: await refreshAvailableSeats(client, booking.offer_id) }] };
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'booking.cancelled', 'booking', booking.id]);
    await insertRealtimeOutbox(client, 'booking.cancelled', `booking.cancelled:${booking.id}`,
      [req.userId!, booking.driver_id], {
        booking_id: booking.id, offer_id: booking.offer_id, status: 'cancelled', seat_count: booking.seat_count,
        available_seats: inventory.rows[0]?.available_seats ?? null,
      });
    const closedRendezvous = await client.query<{ id: string }>(
      `UPDATE rendezvous_sessions SET state='CANCELLED',location_sharing_enabled=false,
          cancelled_at=COALESCE(cancelled_at,now()),updated_at=now()
        WHERE booking_id=$1 AND state NOT IN ('COMPLETED','CANCELLED','EXPIRED') RETURNING id`, [booking.id],
    );
    for (const session of closedRendezvous.rows) {
      await client.query('INSERT INTO rendezvous_events(rendezvous_id,actor_id,event_type) VALUES($1,$2,$3)',
        [session.id, req.userId, 'rendezvous.cancelled']);
      await insertRealtimeOutbox(client, 'rendezvous.cancelled', `rendezvous.cancelled:${session.id}`,
        [booking.passenger_id, booking.driver_id], { rendezvous_id: session.id, state: 'CANCELLED' });
    }
    const linkedLeg = await client.query<{ id: string; journey_id: string }>('SELECT id,journey_id FROM journey_legs WHERE booking_id=$1 FOR UPDATE', [booking.id]);
    if (linkedLeg.rows[0]) {
      await client.query("UPDATE journey_legs SET state='CANCELLED',updated_at=now() WHERE id=$1", [linkedLeg.rows[0].id]);
      await client.query("UPDATE journeys SET state='REPLANNING',total_price_minor=NULL,confirmed_price_minor=NULL,estimated_price_min_minor=NULL,estimated_price_max_minor=NULL,updated_at=now() WHERE id=$1", [linkedLeg.rows[0].journey_id]);
      await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'journey.replanning', 'journey', linkedLeg.rows[0].journey_id]);
      await insertRealtimeOutbox(client, 'journey.updated', `journey.updated:cancel:${booking.id}`,
        [booking.passenger_id], { journey_id: linkedLeg.rows[0].journey_id, journey_leg_id: linkedLeg.rows[0].id, booking_id: booking.id, state: 'REPLANNING' });
    }
    await client.query('COMMIT');
    res.json({ data: { id: booking.id, status: 'cancelled' }, replayed: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (realtimeRedis?.isReady) {
    const sessions = await pool.query<{ id: string }>('SELECT id FROM rendezvous_sessions WHERE booking_id=$1 AND state IN (\'CANCELLED\',\'COMPLETED\')', [req.params.id]);
    for (const session of sessions.rows) await realtimeRedis.del([rendezvousLocationKey(session.id, 'driver'), rendezvousLocationKey(session.id, 'passenger')]);
  }
}));

app.get('/api/v1/bookings/:id/rescue', requireAuth, asyncHandler(async (req, res) => {
  const { rows: bookings } = await pool.query<{
    id: string; passenger_id: string; status: string; seat_count: number; departure_at: Date;
    origin_name: string; destination_name: string; origin_lon: number; origin_lat: number;
    destination_lon: number; destination_lat: number; offer_id: string; route_geojson: string | null;
  }>(
    `SELECT b.id,b.passenger_id,b.status,b.seat_count,o.departure_at,o.origin_name,o.destination_name,
            ST_X(o.origin::geometry) AS origin_lon,ST_Y(o.origin::geometry) AS origin_lat,
            ST_X(o.destination::geometry) AS destination_lon,ST_Y(o.destination::geometry) AS destination_lat,
            o.id AS offer_id,ST_AsGeoJSON(o.route) AS route_geojson
       FROM bookings b JOIN offers o ON o.id=b.offer_id
      WHERE b.id=$1 AND b.passenger_id=$2`, [req.params.id, req.userId],
  );
  const booking = bookings[0];
  if (!booking) throw new ApiError(404, 'booking unavailable');
  if (booking.status !== 'cancelled') throw new ApiError(409, 'rescue search is available only after cancellation');
  const { rows } = await pool.query(
    `SELECT o.id,o.origin_name,o.destination_name,o.departure_at,o.arrival_at,o.distance_m,o.duration_s,o.route_source,
            o.price_per_seat_minor,o.fare_basis,o.currency,o.available_seats,o.total_seats,u.display_name AS driver_name,
            ratings.average_rating,ratings.review_count,photo.object_key AS vehicle_photo_key,
            round(ST_Distance(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography))::int AS origin_distance_m,
            round(ST_Distance(o.destination,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography))::int AS destination_distance_m,
            CASE WHEN ST_DWithin(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,20000)
                 THEN 'ENDPOINTS' ELSE 'ALONG_CANCELLED_ROUTE' END AS rescue_match,
            CASE WHEN route.route IS NULL THEN NULL
                 ELSE round(ST_Distance(o.origin,route.route::geography))::int END AS route_origin_distance_m,
            'MARSHGO Community'::text AS source
       FROM offers o JOIN users u ON u.id=o.driver_id
       CROSS JOIN (SELECT CASE WHEN $9::text IS NULL THEN NULL::geometry
                               ELSE ST_GeomFromGeoJSON($9::text) END AS route) route
       LEFT JOIN vehicle_photos photo ON photo.vehicle_id=o.vehicle_id AND photo.is_primary=true
       LEFT JOIN LATERAL (SELECT round(avg(r.rating)::numeric,2) AS average_rating,count(*)::int AS review_count
                            FROM reviews r WHERE r.target_id=o.driver_id) ratings ON true
      WHERE o.status='published' AND o.departure_at>now() AND o.id<>$5 AND o.driver_id<>$6
        AND o.available_seats >= $7
        AND o.departure_at >= GREATEST(now(),$8::timestamptz-interval '2 hours')
        AND o.departure_at <= $8::timestamptz+interval '4 hours'
        AND ST_DWithin(o.destination,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,20000)
        AND (
          ST_DWithin(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,20000)
          OR (
            route.route IS NOT NULL AND o.route IS NOT NULL
            AND o.route_source IS NOT NULL AND o.route_source<>'development_unrouted'
            AND ST_DWithin(o.origin,route.route::geography,20000)
            AND ST_LineLocatePoint(route.route,o.origin::geometry) < ST_LineLocatePoint(route.route,o.destination::geometry)
          )
        )
        AND NOT EXISTS(SELECT 1 FROM user_blocks ub WHERE (ub.blocker_id=o.driver_id AND ub.blocked_id=$6) OR (ub.blocker_id=$6 AND ub.blocked_id=o.driver_id))
      ORDER BY CASE WHEN ST_DWithin(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,20000) THEN 0 ELSE 1 END,
        ST_Distance(o.origin,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography)+ST_Distance(o.destination,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography),
        ABS(extract(epoch FROM (o.departure_at-$8::timestamptz)))
      LIMIT 20`, [booking.origin_lon, booking.origin_lat, booking.destination_lon, booking.destination_lat,
      booking.offer_id, req.userId, booking.seat_count, booking.departure_at, booking.route_geojson],
  );
  res.json({ data: {
    booking_id: booking.id,
    checked_at: new Date().toISOString(),
    radius_m: 20_000,
    alternatives: await Promise.all(rows.map(async ({ vehicle_photo_key, ...offer }) => ({
      ...offer,
      vehicle_photo_url: vehicle_photo_key ? await getVehiclePhotoUrl(vehicle_photo_key).catch(() => null) : null,
    }))),
  } });
}));

type RendezvousDbRow = {
  id: string; booking_id: string; journey_leg_id: string | null; driver_id: string; passenger_id: string;
  pickup_lon: number; pickup_lat: number; pickup_label: string; planned_pickup_at: Date; predicted_pickup_at: Date | null;
  state: RendezvousState; location_sharing_enabled: boolean; activation_at: Date; driver_arrived_at: Date | null;
  passenger_arrived_at: Date | null; boarding_started_at: Date | null; completed_at: Date | null; cancelled_at: Date | null;
  booking_status: string;
};

const rendezvousLocationKey = (id: string, participant: 'driver' | 'passenger') => `marshgo:rendezvous:${id}:${participant}`;
const rendezvousTtlSeconds = 300;

async function getOrCreateRendezvous(bookingId: string, userId: string): Promise<RendezvousDbRow> {
  const booking = await pool.query<{ id: string; driver_id: string; passenger_id: string; status: string }>(
    `SELECT b.id,o.driver_id,b.passenger_id,b.status FROM bookings b JOIN offers o ON o.id=b.offer_id
      WHERE b.id=$1 AND (o.driver_id=$2 OR b.passenger_id=$2)`, [bookingId, userId],
  );
  const bookingRow = booking.rows[0];
  if (!bookingRow) throw new ApiError(404, 'booking unavailable');
  if (!['confirmed', 'boarding', 'in_progress'].includes(bookingRow.status)) {
    const existing = await pool.query('SELECT 1 FROM rendezvous_sessions WHERE booking_id=$1', [bookingId]);
    if (!existing.rows[0]) throw new ApiError(409, 'rendezvous is only available for an active confirmed booking');
  }
  await pool.query(
    `INSERT INTO rendezvous_sessions(booking_id,journey_leg_id,pickup_point,pickup_label,planned_pickup_at,predicted_pickup_at,activation_at)
     SELECT b.id,l.id,o.origin,o.origin_name,o.departure_at,o.departure_at,o.departure_at-($2 * interval '1 minute')
       FROM bookings b JOIN offers o ON o.id=b.offer_id
       LEFT JOIN LATERAL (SELECT id FROM journey_legs WHERE booking_id=b.id ORDER BY ordinal LIMIT 1) l ON true
      WHERE b.id=$1 AND b.status IN ('confirmed','boarding','in_progress')
     ON CONFLICT(booking_id) DO NOTHING`, [bookingId, rendezvousSettings.leadMinutes],
  );
  const { rows } = await pool.query<RendezvousDbRow>(
    `SELECT r.id,r.booking_id,r.journey_leg_id,o.driver_id,b.passenger_id,
       ST_X(r.pickup_point::geometry) AS pickup_lon,ST_Y(r.pickup_point::geometry) AS pickup_lat,
       r.pickup_label,r.planned_pickup_at,r.predicted_pickup_at,r.state,r.location_sharing_enabled,r.activation_at,
       r.driver_arrived_at,r.passenger_arrived_at,r.boarding_started_at,r.completed_at,r.cancelled_at,b.status AS booking_status
      FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
     WHERE r.booking_id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2)`, [bookingId, userId],
  );
  if (!rows[0]) throw new ApiError(404, 'rendezvous unavailable');
  return rows[0];
}

async function rendezvousResponse(row: RendezvousDbRow, viewerId: string) {
  const viewerIsDriver = viewerId === row.driver_id;
  const consentResult = await pool.query<{ driver_location_consent_at: Date | null; passenger_location_consent_at: Date | null }>(
    `SELECT driver_location_consent_at, passenger_location_consent_at
       FROM rendezvous_sessions WHERE id=$1`, [row.id],
  );
  const driverConsentAt = consentResult.rows[0]?.driver_location_consent_at ?? null;
  const passengerConsentAt = consentResult.rows[0]?.passenger_location_consent_at ?? null;
  const driverConsented = driverConsentAt !== null;
  const passengerConsented = passengerConsentAt !== null;
  const sharingStartedAt = driverConsentAt && passengerConsentAt
    ? Math.max(driverConsentAt.getTime(), passengerConsentAt.getTime()) : Number.POSITIVE_INFINITY;
  let locations: Record<string, unknown> = { driver: null, passenger: null };
  if (row.location_sharing_enabled && realtimeRedis?.isReady) {
    const [driverValue, passengerValue] = await Promise.all([
      realtimeRedis.get(rendezvousLocationKey(row.id, 'driver')),
      realtimeRedis.get(rendezvousLocationKey(row.id, 'passenger')),
    ]);
    const now = Date.now();
    const parseLocation = (raw: string | null) => {
      if (!raw) return null;
      try {
        const value = JSON.parse(raw) as { coordinates: [number, number]; accuracyMeters: number; capturedAt: string };
        const captured = new Date(value.capturedAt).getTime();
        if (!Array.isArray(value.coordinates) || value.coordinates.length !== 2 || !Number.isFinite(captured) || captured < sharingStartedAt) return null;
        return { coordinates: value.coordinates, accuracyMeters: value.accuracyMeters, capturedAt: value.capturedAt,
          freshness: now - captured <= 90_000 ? 'LIVE' : 'STALE' };
      } catch { return null; }
    };
    locations = { driver: parseLocation(driverValue), passenger: parseLocation(passengerValue) };
  }
  return {
    id: row.id, bookingId: row.booking_id, journeyLegId: row.journey_leg_id, state: row.state,
    pickup: { label: row.pickup_label, coordinates: [row.pickup_lon, row.pickup_lat] },
    plannedPickupAt: row.planned_pickup_at, predictedPickupAt: row.predicted_pickup_at,
    activationAt: row.activation_at, locationSharingEnabled: row.location_sharing_enabled,
    driverArrivedAt: row.driver_arrived_at, passengerArrivedAt: row.passenger_arrived_at,
    boardingStartedAt: row.boarding_started_at, completedAt: row.completed_at, cancelledAt: row.cancelled_at,
    currentParticipant: viewerIsDriver ? 'driver' : 'passenger',
    currentParticipantConsent: viewerIsDriver ? driverConsented : passengerConsented,
    otherParticipantConsent: viewerIsDriver ? passengerConsented : driverConsented,
    locations,
  };
}

app.get('/api/v1/bookings/:bookingId/rendezvous', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.bookingId)) throw new ApiError(400, 'invalid booking ID');
  const rendezvous = await getOrCreateRendezvous(req.params.bookingId, req.userId!);
  res.json({ data: await rendezvousResponse(rendezvous, req.userId!) });
}));

app.get('/api/v1/rendezvous/:id/approaches', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new ApiError(400, 'invalid rendezvous ID');
  const { rows } = await pool.query<{
    id: string; booking_id: string; driver_id: string; passenger_id: string; pickup_lon: number; pickup_lat: number;
    pickup_label: string; state: RendezvousState; location_sharing_enabled: boolean; booking_status: string;
    driver_location_consent_at: Date | null; passenger_location_consent_at: Date | null;
  }>(
    `SELECT r.id,r.booking_id,o.driver_id,b.passenger_id,
       ST_X(r.pickup_point::geometry) AS pickup_lon,ST_Y(r.pickup_point::geometry) AS pickup_lat,
       r.pickup_label,r.state,r.location_sharing_enabled,b.status AS booking_status,
       r.driver_location_consent_at,r.passenger_location_consent_at
      FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
     WHERE r.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2)`, [req.params.id, req.userId],
  );
  const session = rows[0];
  if (!session) throw new ApiError(404, 'rendezvous unavailable');
  if (!session.location_sharing_enabled || !session.driver_location_consent_at || !session.passenger_location_consent_at
      || !['confirmed','boarding','in_progress'].includes(session.booking_status)
      || ['CANCELLED','EXPIRED','COMPLETED','BOARDING'].includes(session.state)) {
    throw new ApiError(409, 'both participants must consent to active rendezvous sharing', 'rendezvous_consent_required');
  }
  if (!realtimeRedis?.isReady) throw new ApiError(503, 'ephemeral location service is unavailable', 'location_service_unavailable');
  const [driverRaw, passengerRaw] = await Promise.all([
    realtimeRedis.get(rendezvousLocationKey(session.id, 'driver')),
    realtimeRedis.get(rendezvousLocationKey(session.id, 'passenger')),
  ]);
  const now = Date.now();
  const sharingStartedAt = Math.max(session.driver_location_consent_at.getTime(), session.passenger_location_consent_at.getTime());
  const parseFresh = (raw: string | null) => {
    if (!raw) return null;
    try {
      const sample = JSON.parse(raw) as { coordinates?: unknown; capturedAt?: unknown; accuracyMeters?: unknown };
      const capturedAt = typeof sample.capturedAt === 'string' ? Date.parse(sample.capturedAt) : NaN;
      if (!Array.isArray(sample.coordinates) || sample.coordinates.length !== 2
          || !sample.coordinates.every((n) => typeof n === 'number' && Number.isFinite(n))
          || Math.abs(sample.coordinates[0] as number) > 180 || Math.abs(sample.coordinates[1] as number) > 90
          || !Number.isFinite(capturedAt) || capturedAt < sharingStartedAt || now - capturedAt < -30_000 || now - capturedAt > 90_000
          || typeof sample.accuracyMeters !== 'number' || !Number.isFinite(sample.accuracyMeters)) return null;
      return { coordinates: sample.coordinates as [number, number], accuracyMeters: sample.accuracyMeters,
        capturedAt: new Date(capturedAt).toISOString(), freshness: 'LIVE' as const };
    } catch { return null; }
  };
  const driverLocation = parseFresh(driverRaw);
  const passengerLocation = parseFresh(passengerRaw);
  const pickup: [number, number] = [Number(session.pickup_lon), Number(session.pickup_lat)];
  const calculate = async (origin: [number, number] | null, mode: 'CAR' | 'FOOT') => {
    if (!origin) return { status: 'LOCATION_UNAVAILABLE' as const, geometry: null, distanceMeters: null, durationSeconds: null };
    try {
      const route = mode === 'CAR' ? await getRoadRoute(origin, pickup) : await getWalkingRoute(origin, pickup);
      return { status: 'ROUTED' as const, geometry: route.geometry, distanceMeters: route.distanceMeters,
        durationSeconds: route.durationSeconds, calculatedAt: new Date().toISOString() };
    } catch {
      return { status: 'ROUTING_UNAVAILABLE' as const, geometry: null, distanceMeters: null, durationSeconds: null };
    }
  };
  const [driverApproach, passengerApproach] = await Promise.all([
    calculate(driverLocation?.coordinates ?? null, 'CAR'),
    calculate(passengerLocation?.coordinates ?? null, 'FOOT'),
  ]);
  res.json({ data: {
    rendezvousId: session.id, pickup: { label: session.pickup_label, coordinates: pickup },
    driver: { location: driverLocation, approach: driverApproach },
    passenger: { location: passengerLocation, approach: passengerApproach },
    updatedAt: new Date().toISOString(),
  } });
}));

app.post('/api/v1/bookings/:bookingId/rendezvous/activate', requireAuth, asyncHandler(async (req, res) => {
  const rendezvous = await getOrCreateRendezvous(req.params.bookingId, req.userId!);
  if (rendezvous.state === 'CANCELLED' || rendezvous.state === 'EXPIRED' || rendezvous.state === 'COMPLETED') {
    throw new ApiError(409, 'rendezvous is already closed', 'rendezvous_closed');
  }
  if (new Date(rendezvous.activation_at).getTime() > Date.now()) {
    throw new ApiError(409, `location sharing activates ${rendezvousSettings.leadMinutes} minutes before pickup`, 'rendezvous_not_active');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<RendezvousDbRow>(
      `SELECT r.id,r.booking_id,r.journey_leg_id,o.driver_id,b.passenger_id,
         ST_X(r.pickup_point::geometry) AS pickup_lon,ST_Y(r.pickup_point::geometry) AS pickup_lat,
         r.pickup_label,r.planned_pickup_at,r.predicted_pickup_at,r.state,r.location_sharing_enabled,r.activation_at,
         r.driver_arrived_at,r.passenger_arrived_at,r.boarding_started_at,r.completed_at,r.cancelled_at,b.status AS booking_status
        FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
       WHERE r.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF r,b`, [rendezvous.id, req.userId],
    );
    const current = rows[0];
    if (!current) throw new ApiError(404, 'rendezvous unavailable');
    if (!['confirmed', 'boarding', 'in_progress'].includes(current.booking_status)) throw new ApiError(409, 'booking is no longer active');
    if (current.state === 'SCHEDULED' || current.state === 'ACTIVATING') {
      await client.query("UPDATE rendezvous_sessions SET state='ACTIVE',location_sharing_enabled=false,updated_at=now() WHERE id=$1", [current.id]);
      await client.query('INSERT INTO rendezvous_events(rendezvous_id,actor_id,event_type) VALUES($1,$2,$3)', [current.id, req.userId, 'rendezvous.activated']);
      await insertRealtimeOutbox(client, 'rendezvous.activated', `rendezvous.activated:${current.id}`,
        [current.driver_id, current.passenger_id], { rendezvous_id: current.id, state: 'ACTIVE', location_sharing_enabled: false });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  const updated = await getOrCreateRendezvous(req.params.bookingId, req.userId!);
  res.json({ data: await rendezvousResponse(updated, req.userId!) });
}));

app.post('/api/v1/rendezvous/:id/consent', requireAuth, asyncHandler(async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') throw new ApiError(400, 'enabled must be a boolean');
  const client = await pool.connect();
  let participantKeys: string[];
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<RendezvousDbRow>(
      `SELECT r.id,r.booking_id,r.journey_leg_id,o.driver_id,b.passenger_id,
         ST_X(r.pickup_point::geometry) AS pickup_lon,ST_Y(r.pickup_point::geometry) AS pickup_lat,
         r.pickup_label,r.planned_pickup_at,r.predicted_pickup_at,r.state,r.location_sharing_enabled,r.activation_at,
         r.driver_arrived_at,r.passenger_arrived_at,r.boarding_started_at,r.completed_at,r.cancelled_at,b.status AS booking_status
        FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
       WHERE r.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF r,b`, [req.params.id, req.userId],
    );
    const current = rows[0];
    if (!current) throw new ApiError(404, 'rendezvous unavailable');
    if (!['confirmed', 'boarding', 'in_progress'].includes(current.booking_status)) throw new ApiError(409, 'booking is no longer active');
    if (['CANCELLED', 'EXPIRED', 'COMPLETED', 'BOARDING'].includes(current.state)) throw new ApiError(409, 'rendezvous is already closed');
    if (new Date(current.activation_at).getTime() > Date.now()) throw new ApiError(409, 'rendezvous consent is not available yet', 'rendezvous_not_active');

    const actor = req.userId === current.driver_id ? 'driver' : 'passenger';
    const ownColumn = actor === 'driver' ? 'driver_location_consent_at' : 'passenger_location_consent_at';
    const otherColumn = actor === 'driver' ? 'passenger_location_consent_at' : 'driver_location_consent_at';
    const { rows: updatedRows } = await client.query<{ location_sharing_enabled: boolean }>(
      `UPDATE rendezvous_sessions
          SET state=CASE WHEN state IN ('SCHEDULED','ACTIVATING') THEN 'ACTIVE' ELSE state END,
              ${ownColumn}=CASE WHEN $2::boolean THEN now() ELSE NULL END,
              location_sharing_enabled=CASE WHEN $2::boolean THEN ${otherColumn} IS NOT NULL ELSE false END,
              updated_at=now()
        WHERE id=$1 RETURNING location_sharing_enabled`, [current.id, req.body.enabled],
    );
    const eventType = `rendezvous.${actor}.location-consent-${req.body.enabled ? 'granted' : 'revoked'}`;
    await client.query('INSERT INTO rendezvous_events(rendezvous_id,actor_id,event_type) VALUES($1,$2,$3)', [current.id, req.userId, eventType]);
    await insertRealtimeOutbox(client, eventType, `${eventType}:${current.id}:${req.userId}:${crypto.randomUUID()}`,
      [current.driver_id, current.passenger_id], { rendezvous_id: current.id, state: req.body.enabled ? 'ACTIVE' : current.state });
    if (!req.body.enabled || !updatedRows[0]?.location_sharing_enabled) {
      await client.query('UPDATE rendezvous_sessions SET location_sharing_enabled=false WHERE id=$1', [current.id]);
      participantKeys = [rendezvousLocationKey(current.id, 'driver'), rendezvousLocationKey(current.id, 'passenger')];
    } else {
      // Start a fresh consent epoch; points from a previous sharing period must not reappear.
      participantKeys = [rendezvousLocationKey(current.id, 'driver'), rendezvousLocationKey(current.id, 'passenger')];
      await insertRealtimeOutbox(client, 'rendezvous.location-sharing.enabled', `rendezvous.location-sharing.enabled:${current.id}:${crypto.randomUUID()}`,
        [current.driver_id, current.passenger_id], { rendezvous_id: current.id, state: current.state, location_sharing_enabled: true });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  if (participantKeys.length && realtimeRedis?.isReady) await realtimeRedis.del(participantKeys);
  const updated = await getOrCreateRendezvous((await pool.query<{ booking_id: string }>('SELECT booking_id FROM rendezvous_sessions WHERE id=$1', [req.params.id])).rows[0]?.booking_id ?? '', req.userId!);
  res.json({ data: await rendezvousResponse(updated, req.userId!) });
}));

app.post('/api/v1/rendezvous/:id/location', requireAuth, asyncHandler(async (req, res) => {
  const { longitude, latitude, accuracyMeters, capturedAt = new Date().toISOString() } = req.body ?? {};
  if (![longitude, latitude, accuracyMeters].every((value) => typeof value === 'number' && Number.isFinite(value))
    || Math.abs(longitude) > 180 || Math.abs(latitude) > 90 || accuracyMeters < 0 || accuracyMeters > 1000
    || typeof capturedAt !== 'string' || !Number.isFinite(new Date(capturedAt).getTime())
    || new Date(capturedAt).getTime() > Date.now() + 30_000 || Date.now() - new Date(capturedAt).getTime() > 120_000) {
    throw new ApiError(400, 'location requires valid coordinates, accuracy and a recent capture timestamp', 'invalid_location');
  }
  const { rows } = await pool.query<RendezvousDbRow>(
    `SELECT r.id,r.booking_id,r.journey_leg_id,o.driver_id,b.passenger_id,
       ST_X(r.pickup_point::geometry) AS pickup_lon,ST_Y(r.pickup_point::geometry) AS pickup_lat,
       r.pickup_label,r.planned_pickup_at,r.predicted_pickup_at,r.state,r.location_sharing_enabled,r.activation_at,
       r.driver_arrived_at,r.passenger_arrived_at,r.boarding_started_at,r.completed_at,r.cancelled_at,b.status AS booking_status
      FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
     WHERE r.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2)`, [req.params.id, req.userId],
  );
  const rendezvous = rows[0];
  if (!rendezvous) throw new ApiError(404, 'rendezvous unavailable');
  const participant = req.userId === rendezvous.driver_id ? 'driver' : 'passenger';
  const consentColumn = participant === 'driver' ? 'driver_location_consent_at' : 'passenger_location_consent_at';
  const { rows: consentRows } = await pool.query<{ consented_at: Date | null; driver_consent_at: Date | null; passenger_consent_at: Date | null }>(
    `SELECT ${consentColumn} AS consented_at,
            driver_location_consent_at AS driver_consent_at,
            passenger_location_consent_at AS passenger_consent_at
       FROM rendezvous_sessions WHERE id=$1`, [rendezvous.id],
  );
  if (!consentRows[0]?.consented_at) throw new ApiError(403, 'participant has not consented to GPS sharing', 'location_consent_required');
  const sharingStartedAt = consentRows[0].driver_consent_at && consentRows[0].passenger_consent_at
    ? Math.max(consentRows[0].driver_consent_at.getTime(), consentRows[0].passenger_consent_at.getTime()) : Number.POSITIVE_INFINITY;
  if (new Date(capturedAt).getTime() < sharingStartedAt) {
    throw new ApiError(409, 'location sample predates the current consent', 'location_before_consent');
  }
  if (!rendezvous.location_sharing_enabled || rendezvous.state === 'CANCELLED' || rendezvous.state === 'EXPIRED' || rendezvous.state === 'COMPLETED') {
    throw new ApiError(409, 'location sharing is not active for this rendezvous', 'location_sharing_inactive');
  }
  if (!realtimeRedis?.isReady) throw new ApiError(503, 'ephemeral location service is unavailable', 'location_service_unavailable');
  const recipientId = participant === 'driver' ? rendezvous.passenger_id : rendezvous.driver_id;
  const locationKey = rendezvousLocationKey(rendezvous.id, participant);
  const priorLocation = await realtimeRedis.get(locationKey);
  if (priorLocation) {
    try {
      const priorCapturedAt = new Date((JSON.parse(priorLocation) as { capturedAt?: string }).capturedAt ?? '').getTime();
      if (Number.isFinite(priorCapturedAt) && new Date(capturedAt).getTime() < priorCapturedAt) {
        throw new ApiError(409, 'older location samples cannot replace a newer participant location', 'location_out_of_order');
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
    }
  }
  const value = { coordinates: [longitude, latitude], accuracyMeters, capturedAt };
  await realtimeRedis.set(locationKey, JSON.stringify(value), { EX: rendezvousTtlSeconds });
  const { rows: distanceRows } = await pool.query<{ distance_m: number }>(
    `SELECT ST_Distance(pickup_point,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography) AS distance_m
       FROM rendezvous_sessions WHERE id=$1`, [rendezvous.id, longitude, latitude],
  );
  const nearPickup = isWithinPickupGeofence(Number(distanceRows[0]?.distance_m), accuracyMeters, rendezvousSettings.geofenceMeters);
  await broadcastRealtime([recipientId], 'rendezvous.location.updated', {
    rendezvous_id: rendezvous.id, participant, ...value, near_pickup: nearPickup,
  });
  res.json({ data: { rendezvousId: rendezvous.id, storedEphemerally: true, expiresInSeconds: rendezvousTtlSeconds,
    nearPickup, arrivalRequiresUserConfirmation: true } });
}));

app.post('/api/v1/rendezvous/:id/status', requireAuth, asyncHandler(async (req, res) => {
  const action = req.body?.action as RendezvousAction;
  if (!['approaching', 'arrived', 'delayed', 'will_arrive', 'cannot_make_it'].includes(action)) throw new ApiError(400, 'unsupported rendezvous action');
  const client = await pool.connect();
  let participantKeys: string[] = [];
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<RendezvousDbRow>(
      `SELECT r.id,r.booking_id,r.journey_leg_id,o.driver_id,b.passenger_id,
         ST_X(r.pickup_point::geometry) AS pickup_lon,ST_Y(r.pickup_point::geometry) AS pickup_lat,
         r.pickup_label,r.planned_pickup_at,r.predicted_pickup_at,r.state,r.location_sharing_enabled,r.activation_at,
         r.driver_arrived_at,r.passenger_arrived_at,r.boarding_started_at,r.completed_at,r.cancelled_at,b.status AS booking_status
        FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
       WHERE r.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF r,b`, [req.params.id, req.userId],
    );
    const current = rows[0];
    if (!current) throw new ApiError(404, 'rendezvous unavailable');
    const actor = req.userId === current.driver_id ? 'driver' : 'passenger';
    const transition = resolveRendezvousAction(actor, action, current.state);
    if (!current.location_sharing_enabled && action !== 'cannot_make_it') throw new ApiError(409, 'rendezvous is not active');
    if (action === 'arrived') {
      await client.query(`UPDATE rendezvous_sessions SET state=$2,${transition.arrivalField}=COALESCE(${transition.arrivalField},now()),updated_at=now() WHERE id=$1`, [current.id, transition.state]);
    } else if (transition.terminal) {
      await client.query("UPDATE rendezvous_sessions SET state='CANCELLED',location_sharing_enabled=false,cancelled_at=now(),updated_at=now() WHERE id=$1", [current.id]);
    } else {
      await client.query('UPDATE rendezvous_sessions SET state=$2,updated_at=now() WHERE id=$1', [current.id, transition.state]);
    }
    const eventType = transition.state === 'BOTH_NEARBY' ? 'rendezvous.both-nearby' : transition.eventType;
    const safeMetadata = action === 'will_arrive' && Number.isInteger(req.body?.minutes) && req.body.minutes >= 1 && req.body.minutes <= 120
      ? { estimated_minutes: req.body.minutes } : {};
    await client.query('INSERT INTO rendezvous_events(rendezvous_id,actor_id,event_type,metadata) VALUES($1,$2,$3,$4::jsonb)',
      [current.id, req.userId, eventType, JSON.stringify(safeMetadata)]);
    await insertRealtimeOutbox(client, eventType, `${eventType}:${current.id}:${req.userId}:${crypto.randomUUID()}`,
      [current.driver_id, current.passenger_id], { rendezvous_id: current.id, state: transition.terminal ? 'CANCELLED' : transition.state, action });
    if (transition.terminal) participantKeys = [rendezvousLocationKey(current.id, 'driver'), rendezvousLocationKey(current.id, 'passenger')];
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  if (participantKeys.length && realtimeRedis?.isReady) await realtimeRedis.del(participantKeys);
  const current = await pool.query<RendezvousDbRow>(
    `SELECT r.id,r.booking_id,r.journey_leg_id,o.driver_id,b.passenger_id,
       ST_X(r.pickup_point::geometry) AS pickup_lon,ST_Y(r.pickup_point::geometry) AS pickup_lat,
       r.pickup_label,r.planned_pickup_at,r.predicted_pickup_at,r.state,r.location_sharing_enabled,r.activation_at,
       r.driver_arrived_at,r.passenger_arrived_at,r.boarding_started_at,r.completed_at,r.cancelled_at,b.status AS booking_status
      FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id WHERE r.id=$1`, [req.params.id],
  );
  res.json({ data: await rendezvousResponse(current.rows[0], req.userId!) });
}));

app.post('/api/v1/rendezvous/:id/boarding', requireAuth, asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; driver_id: string; passenger_id: string; state: string; booking_status: string; location_sharing_enabled: boolean }>(
      `SELECT r.id,o.driver_id,b.passenger_id,r.state,b.status AS booking_status,r.location_sharing_enabled
         FROM rendezvous_sessions r JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
        WHERE r.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF r,b`, [req.params.id, req.userId],
    );
    const current = rows[0];
    if (!current) throw new ApiError(404, 'rendezvous unavailable');
    if (current.state !== 'BOTH_NEARBY' || !current.location_sharing_enabled || !['confirmed','boarding'].includes(current.booking_status)) {
      throw new ApiError(409, 'both participants must confirm arrival before rendezvous boarding', 'rendezvous_not_ready');
    }
    await client.query("UPDATE rendezvous_sessions SET state='BOARDING',boarding_started_at=COALESCE(boarding_started_at,now()),updated_at=now() WHERE id=$1", [current.id]);
    await client.query('INSERT INTO rendezvous_events(rendezvous_id,actor_id,event_type) VALUES($1,$2,$3)', [current.id, req.userId, 'rendezvous.boarding']);
    await insertRealtimeOutbox(client, 'rendezvous.boarding', `rendezvous.boarding:${current.id}`,
      [current.driver_id,current.passenger_id], { rendezvous_id: current.id, state: 'BOARDING' });
    await client.query('COMMIT');
    res.json({ data: { id: current.id, state: 'BOARDING', bookingLifecycleRemainsServerControlled: true } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/rendezvous/:id/end', requireAuth, asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; driver_id: string; passenger_id: string; state: RendezvousState }>(
      `SELECT r.id,o.driver_id,b.passenger_id,r.state FROM rendezvous_sessions r
         JOIN bookings b ON b.id=r.booking_id JOIN offers o ON o.id=b.offer_id
        WHERE r.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF r`, [req.params.id, req.userId],
    );
    const session = rows[0];
    if (!session) throw new ApiError(404, 'rendezvous unavailable');
    if (['COMPLETED','CANCELLED','EXPIRED'].includes(session.state)) throw new ApiError(409, 'rendezvous is already closed');
    await client.query("UPDATE rendezvous_sessions SET state='CANCELLED',location_sharing_enabled=false,cancelled_at=now(),updated_at=now() WHERE id=$1", [session.id]);
    await client.query('INSERT INTO rendezvous_events(rendezvous_id,actor_id,event_type) VALUES($1,$2,$3)', [session.id, req.userId, 'rendezvous.cancelled']);
    await insertRealtimeOutbox(client, 'rendezvous.cancelled', `rendezvous.cancelled:${session.id}`,
      [session.driver_id, session.passenger_id], { rendezvous_id: session.id, state: 'CANCELLED' });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  if (realtimeRedis?.isReady) await realtimeRedis.del([rendezvousLocationKey(req.params.id, 'driver'), rendezvousLocationKey(req.params.id, 'passenger')]);
  res.json({ data: { id: req.params.id, state: 'CANCELLED' } });
}));

app.get('/api/v1/bookings/:id/ticket', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) throw new ApiError(400, 'invalid booking ID');
  const { rows } = await pool.query<{ id: string; status: string; departure_at: Date }>(
    `SELECT b.id,b.status,o.departure_at FROM bookings b JOIN offers o ON o.id=b.offer_id
      WHERE b.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2)`, [req.params.id, req.userId],
  );
  const booking = rows[0];
  if (!booking) throw new ApiError(404, 'booking unavailable');
  if (!['confirmed','boarding'].includes(booking.status)) throw new ApiError(409, 'ticket is no longer valid');
  res.json({ data: { format: 'MARSHGO-HMAC-SHA256-V1', ...createBookingTicket(booking.id, new Date(booking.departure_at)) } });
}));

app.post('/api/v1/bookings/:id/boarding', requireAuth, asyncHandler(async (req, res) => {
  if (!validBookingTicket(req.body?.ticket, req.params.id)) throw new ApiError(400, 'booking ticket is invalid or expired', 'ticket_invalid');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; driver_id: string; passenger_id: string; status: string }>(
      `SELECT b.id,o.driver_id,b.passenger_id,b.status FROM bookings b JOIN offers o ON o.id=b.offer_id WHERE b.id=$1 FOR UPDATE OF b,o`, [req.params.id],
    );
    const booking = rows[0];
    if (!booking || booking.driver_id !== req.userId) throw new ApiError(404, 'booking unavailable');
    if (booking.status === 'boarding') {
      await client.query('COMMIT');
      res.json({ data: { id: booking.id, status: 'boarding' }, replayed: true });
      return;
    }
    if (booking.status !== 'confirmed') throw new ApiError(409, 'booking cannot enter boarding');
    await client.query("UPDATE bookings SET status='boarding' WHERE id=$1", [booking.id]);
    await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id) VALUES ($1,'confirmed','boarding',$2)", [booking.id, req.userId]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'booking.boarding', 'booking', booking.id]);
    await insertRealtimeOutbox(client, 'booking.changed', `booking.changed:${booking.id}:boarding`,
      [booking.driver_id, booking.passenger_id], { booking_id: booking.id, status: 'boarding' });
    await client.query('COMMIT');
    res.json({ data: { id: booking.id, status: 'boarding' }, replayed: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/bookings/:id/start', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) throw new ApiError(400, 'invalid booking ID');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; driver_id: string; passenger_id: string; status: string }>(
      'SELECT b.id,o.driver_id,b.passenger_id,b.status FROM bookings b JOIN offers o ON o.id=b.offer_id WHERE b.id=$1 FOR UPDATE OF b,o', [req.params.id],
    );
    const booking = rows[0];
    if (!booking || booking.driver_id !== req.userId) throw new ApiError(404, 'booking unavailable');
    if (booking.status !== 'boarding') throw new ApiError(409, 'booking must be boarding before trip start');
    await client.query("UPDATE bookings SET status='in_progress' WHERE id=$1", [booking.id]);
    await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id) VALUES ($1,'boarding','in_progress',$2)", [booking.id, req.userId]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'booking.started', 'booking', booking.id]);
    await insertRealtimeOutbox(client, 'booking.changed', `booking.changed:${booking.id}:in_progress`,
      [booking.driver_id, booking.passenger_id], { booking_id: booking.id, status: 'in_progress' });
    const linkedLeg = await client.query<{ id: string; journey_id: string }>(
      `SELECT l.id,l.journey_id FROM journey_legs l JOIN journeys j ON j.id=l.journey_id
       WHERE l.booking_id=$1 AND j.user_id=$2 FOR UPDATE OF j,l`, [booking.id, booking.passenger_id],
    );
    if (linkedLeg.rows[0]) {
      await client.query("UPDATE journey_legs SET state='ACTIVE',actual_departure_at=COALESCE(actual_departure_at,now()),updated_at=now() WHERE id=$1", [linkedLeg.rows[0].id]);
      await client.query("UPDATE journeys SET state='ACTIVE',started_at=COALESCE(started_at,now()),current_leg_id=$2,updated_at=now() WHERE id=$1", [linkedLeg.rows[0].journey_id, linkedLeg.rows[0].id]);
      await insertRealtimeOutbox(client, 'journey.started', `journey.started:${linkedLeg.rows[0].journey_id}`,
        [booking.passenger_id], { journey_id: linkedLeg.rows[0].journey_id, journey_leg_id: linkedLeg.rows[0].id, state: 'ACTIVE' });
      await insertRealtimeOutbox(client, 'journey.leg.started', `journey.leg.started:${linkedLeg.rows[0].id}`,
        [booking.passenger_id], { journey_id: linkedLeg.rows[0].journey_id, journey_leg_id: linkedLeg.rows[0].id, booking_id: booking.id, state: 'ACTIVE' });
      await insertRealtimeOutbox(client, 'journey.updated', `journey.updated:start:${linkedLeg.rows[0].id}`,
        [booking.passenger_id], { journey_id: linkedLeg.rows[0].journey_id, journey_leg_id: linkedLeg.rows[0].id, booking_id: booking.id, state: 'ACTIVE' });
    }
    await client.query('COMMIT');
    res.json({ data: { id: booking.id, status: 'in_progress' } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/bookings/:id/complete', requireAuth, asyncHandler(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) throw new ApiError(400, 'invalid booking ID');
  const client = await pool.connect();
  let completionFinalized = false;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; driver_id: string; passenger_id: string; status: string }>(
      `SELECT b.id,o.driver_id,b.passenger_id,b.status FROM bookings b JOIN offers o ON o.id=b.offer_id WHERE b.id=$1 FOR UPDATE OF b,o`, [req.params.id],
    );
    const booking = rows[0];
    if (!booking || (booking.driver_id !== req.userId && booking.passenger_id !== req.userId)) throw new ApiError(404, 'booking unavailable');
    if (booking.status === 'completed') {
      await client.query('COMMIT');
      completionFinalized = true;
      res.json({ data: { id: booking.id, status: 'completed', confirmations: 2 }, replayed: true });
      return;
    }
    if (booking.status !== 'in_progress') throw new ApiError(409, 'only an in-progress trip can be completed');
    await client.query('INSERT INTO booking_completion_confirmations(booking_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [booking.id, req.userId]);
    const confirmations = await client.query('SELECT count(*)::int AS count FROM booking_completion_confirmations WHERE booking_id=$1', [booking.id]);
    const count = Number(confirmations.rows[0].count);
    let status = 'in_progress';
    if (count >= 2) {
      status = 'completed';
      completionFinalized = true;
      await client.query("UPDATE bookings SET status='completed',completed_at=now() WHERE id=$1 AND status='in_progress'", [booking.id]);
      await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id) VALUES ($1,'in_progress','completed',$2)", [booking.id, req.userId]);
      await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'booking.completed', 'booking', booking.id]);
      await insertRealtimeOutbox(client, 'booking.changed', `booking.changed:${booking.id}:completed`,
        [booking.driver_id, booking.passenger_id], { booking_id: booking.id, status: 'completed' });
      const completedRendezvous = await client.query<{ id: string }>(
        `UPDATE rendezvous_sessions SET state='COMPLETED',location_sharing_enabled=false,
            completed_at=COALESCE(completed_at,now()),updated_at=now()
          WHERE booking_id=$1 AND state NOT IN ('COMPLETED','CANCELLED','EXPIRED') RETURNING id`, [booking.id],
      );
      for (const session of completedRendezvous.rows) {
        await client.query('INSERT INTO rendezvous_events(rendezvous_id,actor_id,event_type) VALUES($1,$2,$3)',
          [session.id, req.userId, 'rendezvous.completed']);
        await insertRealtimeOutbox(client, 'rendezvous.completed', `rendezvous.completed:${session.id}`,
          [booking.passenger_id, booking.driver_id], { rendezvous_id: session.id, state: 'COMPLETED' });
      }
      const linkedLeg = await client.query<{ id: string; journey_id: string; ordinal: number }>(
        `SELECT l.id,l.journey_id,l.ordinal FROM journey_legs l JOIN journeys j ON j.id=l.journey_id
         WHERE l.booking_id=$1 AND j.user_id=$2 FOR UPDATE OF j,l`, [booking.id, booking.passenger_id],
      );
      if (linkedLeg.rows[0]) {
        const currentLeg = linkedLeg.rows[0];
        await client.query("UPDATE journey_legs SET state='COMPLETED',actual_arrival_at=now(),updated_at=now() WHERE id=$1", [currentLeg.id]);
        const nextLeg = await client.query<{ id: string }>(
          `SELECT id FROM journey_legs WHERE journey_id=$1 AND ordinal>$2 AND state IN ('SELECTED','CONFIRMED','WAITING') ORDER BY ordinal LIMIT 1 FOR UPDATE`,
          [currentLeg.journey_id, currentLeg.ordinal],
        );
        if (nextLeg.rows[0]) {
          await client.query("UPDATE journey_legs SET state='WAITING',updated_at=now() WHERE id=$1", [nextLeg.rows[0].id]);
          await client.query("UPDATE journeys SET state='TRANSFER',current_leg_id=$2,updated_at=now() WHERE id=$1", [currentLeg.journey_id, nextLeg.rows[0].id]);
        } else {
          await client.query("UPDATE journeys SET state='COMPLETED',completed_at=now(),updated_at=now() WHERE id=$1", [currentLeg.journey_id]);
        }
        await insertRealtimeOutbox(client, 'journey.leg.completed', `journey.leg.completed:${currentLeg.id}`,
          [booking.passenger_id], { journey_id: currentLeg.journey_id, journey_leg_id: currentLeg.id, booking_id: booking.id, state: 'COMPLETED' });
        await insertRealtimeOutbox(client, nextLeg.rows[0] ? 'journey.updated' : 'journey.completed',
          nextLeg.rows[0] ? `journey.transfer:${currentLeg.journey_id}:${nextLeg.rows[0].id}` : `journey.completed:${currentLeg.journey_id}`,
          [booking.passenger_id], { journey_id: currentLeg.journey_id, journey_leg_id: nextLeg.rows[0]?.id ?? currentLeg.id,
            booking_id: booking.id, state: nextLeg.rows[0] ? 'TRANSFER' : 'COMPLETED' });
        if (!nextLeg.rows[0]) {
          await insertRealtimeOutbox(client, 'journey.updated', `journey.updated:completed:${currentLeg.journey_id}`,
            [booking.passenger_id], { journey_id: currentLeg.journey_id, journey_leg_id: currentLeg.id, booking_id: booking.id, state: 'COMPLETED' });
        }
      }
    } else {
      await insertRealtimeOutbox(client, 'booking.changed', `booking.changed:${booking.id}:completion-confirmed:${req.userId}`,
        [booking.driver_id, booking.passenger_id], { booking_id: booking.id, status: 'in_progress', completion_confirmation_count: count });
    }
    await client.query('COMMIT');
    res.json({ data: { id: booking.id, status, confirmations: count, requiredConfirmations: 2 } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  if (completionFinalized && realtimeRedis?.isReady) {
    const sessions = await pool.query<{ id: string }>('SELECT id FROM rendezvous_sessions WHERE booking_id=$1 AND state=\'COMPLETED\'', [req.params.id]);
    for (const session of sessions.rows) await realtimeRedis.del([rendezvousLocationKey(session.id, 'driver'), rendezvousLocationKey(session.id, 'passenger')]);
  }
}));

app.post('/api/v1/bookings/:id/reviews', requireAuth, asyncHandler(async (req, res) => {
  const rating = req.body?.rating;
  const comment = req.body?.comment;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || (comment !== undefined && comment !== null && (typeof comment !== 'string' || comment.trim().length > 1000))) {
    throw new ApiError(400, 'rating must be 1–5 and comment must be at most 1000 characters');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: bookings } = await client.query<{ status: string; passenger_id: string; driver_id: string }>(
      `SELECT b.status,b.passenger_id,o.driver_id FROM bookings b JOIN offers o ON o.id=b.offer_id WHERE b.id=$1 FOR SHARE OF b`, [req.params.id],
    );
    const booking = bookings[0];
    if (!booking || (booking.passenger_id !== req.userId && booking.driver_id !== req.userId)) throw new ApiError(404, 'booking unavailable');
    if (booking.status !== 'completed') throw new ApiError(409, 'reviews are available only after both users confirm trip completion');
    const targetId = booking.passenger_id === req.userId ? booking.driver_id : booking.passenger_id;
    const { rows } = await client.query(
      `INSERT INTO reviews(booking_id,author_id,target_id,rating,comment) VALUES ($1,$2,$3,$4,$5)
       RETURNING id,booking_id,author_id,target_id,rating,comment,created_at`,
      [req.params.id, req.userId, targetId, rating, typeof comment === 'string' ? comment.trim() || null : null],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'review.created', 'booking', req.params.id]);
    await client.query('COMMIT');
    res.status(201).json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') throw new ApiError(409, 'you already reviewed this trip', 'review_already_exists');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/demands', requireAuth, requireRole('passenger'), asyncHandler(async (req, res) => {
  const body = req.body ?? {};
  const { originName, destinationName, origin, destination, earliestDeparture, latestDeparture, passengers, budgetMinor, budgetType, notes, requirements } = body;
  const validPoint = (point: unknown) => Array.isArray(point) && point.length === 2 &&
    typeof point[0] === 'number' && typeof point[1] === 'number' && Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
    Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90;
  const earliest = new Date(earliestDeparture);
  const latest = new Date(latestDeparture);
  if (typeof originName !== 'string' || !originName.trim() || originName.length > MAX_PLACE_NAME_LENGTH ||
      typeof destinationName !== 'string' || !destinationName.trim() || destinationName.length > MAX_PLACE_NAME_LENGTH ||
      !validPoint(origin) || !validPoint(destination) || !Number.isFinite(earliest.getTime()) || !Number.isFinite(latest.getTime()) ||
      earliest <= new Date() || latest < earliest || latest.getTime() - earliest.getTime() > 7 * 86400_000 ||
      !Number.isInteger(passengers) || passengers < 1 || passengers > 20 ||
      (budgetMinor !== undefined && (!Number.isInteger(budgetMinor) || budgetMinor < 0 || budgetMinor > 100_000_000)) ||
      (budgetType !== undefined && budgetType !== 'total_all' && budgetType !== 'per_seat') ||
      (notes !== undefined && (typeof notes !== 'string' || notes.trim().length > 1000)) ||
      (requirements !== undefined && (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)))) {
    throw new ApiError(400, 'invalid passenger demand');
  }
  const { rows } = await pool.query(
    `INSERT INTO passenger_demands(passenger_id,origin_name,destination_name,origin,destination,earliest_departure,latest_departure,passenger_count,budget_minor,budget_type,notes,requirements)
     VALUES ($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,ST_SetSRID(ST_MakePoint($6,$7),4326)::geography,$8,$9,$10,$11,$12,$13,$14)
     RETURNING id,origin_name,destination_name,earliest_departure,latest_departure,passenger_count,budget_minor,budget_type,notes,requirements,status,created_at`,
    [req.userId, originName.trim(), destinationName.trim(), origin[0], origin[1], destination[0], destination[1], earliest.toISOString(), latest.toISOString(), passengers, budgetMinor ?? null, budgetType ?? 'total_all', notes?.trim() || null, JSON.stringify(requirements ?? {})],
  );
  await pool.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'demand.created', 'demand', rows[0].id]);
  res.status(201).json({ data: rows[0] });
}));

app.get('/api/v1/demands/mine', requireAuth, requireRole('passenger'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT d.id,d.origin_name,d.destination_name,d.earliest_departure,d.latest_departure,d.passenger_count,d.budget_minor,d.budget_type,d.notes,d.requirements,d.status,d.created_at,
            (SELECT count(*)::int FROM proposals p WHERE p.demand_id=d.id AND p.status='pending') AS proposal_count
       FROM passenger_demands d WHERE d.passenger_id=$1 ORDER BY d.created_at DESC LIMIT 100`, [req.userId],
  );
  res.json({ data: rows });
}));

app.get('/api/v1/demands/:id', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT d.id,d.origin_name,d.destination_name,d.earliest_departure,d.latest_departure,d.passenger_count,
            d.budget_minor,d.budget_type,d.notes,d.requirements,d.status,d.created_at,
            (SELECT count(*)::int FROM proposals p WHERE p.demand_id=d.id AND p.status='pending') AS proposal_count
       FROM passenger_demands d
      WHERE d.id=$1 AND d.passenger_id<>$2
        AND ((d.status='open' AND d.latest_departure>now()) OR EXISTS(
          SELECT 1 FROM proposals own_proposal WHERE own_proposal.demand_id=d.id AND own_proposal.driver_id=$2
        ))
        AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=$2) OR (b.blocker_id=$2 AND b.blocked_id=d.passenger_id))`,
    [req.params.id, req.userId],
  );
  if (!rows[0]) throw new ApiError(404, 'demand unavailable');
  res.json({ data: rows[0] });
}));

app.post('/api/v1/demands/:id/cancel', requireAuth, requireRole('passenger'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; status: string }>(
      'SELECT id,status FROM passenger_demands WHERE id=$1 AND passenger_id=$2 FOR UPDATE', [req.params.id, req.userId],
    );
    const demand = rows[0];
    if (!demand) throw new ApiError(404, 'demand unavailable');
    if (demand.status === 'cancelled') {
      await client.query('COMMIT');
      res.json({ data: demand, replayed: true });
      return;
    }
    if (demand.status !== 'open') throw new ApiError(409, 'only an open demand can be cancelled');
    await client.query("UPDATE passenger_demands SET status='cancelled' WHERE id=$1", [demand.id]);
    const closedProposals = await client.query<{ id: string; driver_id: string }>(
      "UPDATE proposals SET status='rejected' WHERE demand_id=$1 AND status='pending' RETURNING id,driver_id", [demand.id],
    );
    for (const proposal of closedProposals.rows) {
      await insertRealtimeOutbox(client, 'proposal.closed', `proposal.closed:${proposal.id}:demand_cancelled`,
        [req.userId!, proposal.driver_id], {
          proposal_id: proposal.id, demand_id: demand.id, status: 'rejected', reason: 'demand_cancelled',
        });
    }
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'demand.cancelled', 'demand', demand.id]);
    await client.query('COMMIT');
    res.json({ data: { id: demand.id, status: 'cancelled' }, replayed: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/api/v1/demands', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id,origin_name,destination_name,earliest_departure,latest_departure,passenger_count,budget_minor,budget_type,notes,requirements,created_at
       FROM passenger_demands d WHERE status='open' AND latest_departure>now() AND passenger_id<>$1
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=$1) OR (b.blocker_id=$1 AND b.blocked_id=d.passenger_id))
      ORDER BY earliest_departure LIMIT 100`, [req.userId],
  );
  res.json({ data: rows });
}));

app.get('/api/v1/demands/:id/proposals', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id,p.demand_id,p.driver_id,u.display_name AS driver_name,p.vehicle_id,p.navigation_candidate_id,v.make,v.model,v.model_year,
            p.price_minor,p.currency,p.departure_at,p.comment,p.status,p.expires_at,p.revision_number,
            latest.actor_role AS last_actor_role,latest.comment AS last_comment
       FROM passenger_demands d JOIN proposals p ON p.demand_id=d.id
       JOIN users u ON u.id=p.driver_id LEFT JOIN vehicles v ON v.id=p.vehicle_id
       LEFT JOIN LATERAL (SELECT actor_role,comment FROM proposal_revisions r WHERE r.proposal_id=p.id ORDER BY revision_number DESC LIMIT 1) latest ON true
      WHERE d.id=$1 AND (d.passenger_id=$2 OR p.driver_id=$2)
        AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=d.passenger_id AND b.blocked_id=p.driver_id) OR (b.blocker_id=p.driver_id AND b.blocked_id=d.passenger_id))
      ORDER BY p.created_at DESC`, [req.params.id, req.userId],
  );
  if (!rows.length) {
    const demand = await pool.query<{ passenger_id: string; status: string }>('SELECT passenger_id,status FROM passenger_demands WHERE id=$1', [req.params.id]);
    const driver = await pool.query<{ allowed: boolean }>('SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role=\'driver\') AS allowed', [req.userId]);
    if (!demand.rows[0] || (demand.rows[0].passenger_id !== req.userId && !(driver.rows[0]?.allowed && demand.rows[0].status === 'open'))) {
      throw new ApiError(404, 'demand unavailable');
    }
  }
  res.json({ data: rows });
}));

app.post('/api/v1/demands/:id/proposals', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const { vehicleId, priceMinor, departureAt, comment, navigationCandidateId } = req.body ?? {};
  const departure = new Date(departureAt);
  if (typeof vehicleId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(vehicleId) ||
      !Number.isInteger(priceMinor) || priceMinor < 1 || priceMinor > 100_000_000 || !Number.isFinite(departure.getTime()) ||
      (comment !== undefined && (typeof comment !== 'string' || comment.length > 1000)) ||
      (navigationCandidateId !== undefined && (typeof navigationCandidateId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(navigationCandidateId)))) throw new ApiError(400, 'invalid proposal');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: demands } = await client.query<{ passenger_id: string; earliest_departure: Date; latest_departure: Date; passenger_count: number; status: string }>(
      'SELECT passenger_id,earliest_departure,latest_departure,passenger_count,status FROM passenger_demands WHERE id=$1 FOR UPDATE', [req.params.id],
    );
    const demand = demands[0];
    if (!demand || demand.status !== 'open') throw new ApiError(404, 'demand unavailable');
    if (demand.passenger_id === req.userId) throw new ApiError(403, 'cannot propose to your own demand');
    if (await usersBlockEachOther(req.userId!, demand.passenger_id, client)) throw new ApiError(404, 'demand unavailable');
    if (departure < new Date(demand.earliest_departure) || departure > new Date(demand.latest_departure)) throw new ApiError(400, 'departure is outside the demand time window');
    if (navigationCandidateId) {
      const { rows: candidates } = await client.query<{ id: string; vehicle_id: string | null; vehicle_seat_count: number | null; seat_count: number; route_version: number; candidate_route_version: number }>(
        `SELECT c.id,s.vehicle_id,s.vehicle_seat_count,v.seat_count,s.route_version,c.route_version AS candidate_route_version
           FROM navigation_match_candidates c
           JOIN navigation_sessions s ON s.id=c.navigation_session_id
           LEFT JOIN vehicles v ON v.id=s.vehicle_id AND v.owner_id=s.driver_id AND v.trust_level>=1
          WHERE c.id=$1 AND c.demand_id=$2 AND s.driver_id=$3 AND s.state='paused' AND s.opt_in=true
            AND s.current_location_at>now()-interval '2 minutes' AND c.status='passenger_confirmed' AND c.expires_at>now()
          FOR UPDATE OF c,s`, [navigationCandidateId, req.params.id, req.userId],
      );
      const candidate = candidates[0];
      if (!candidate || candidate.vehicle_id !== vehicleId || Number(candidate.seat_count ?? 0) < Number(demand.passenger_count) ||
          Number(candidate.vehicle_seat_count ?? 0) < Number(demand.passenger_count) || Number(candidate.route_version) !== Number(candidate.candidate_route_version)) {
        throw new ApiError(409, 'navigation match is no longer current; refresh the route before proposing', 'navigation_candidate_unavailable');
      }
      const existing = await client.query('SELECT 1 FROM proposals WHERE navigation_candidate_id=$1', [navigationCandidateId]);
      if (existing.rowCount) throw new ApiError(409, 'a proposal already exists for this navigation match', 'navigation_proposal_exists');
    }
    const { rows: vehicles } = await client.query<{ seat_count: number }>(
      "SELECT seat_count FROM vehicles WHERE id=$1 AND owner_id=$2 AND trust_level>=1 FOR SHARE", [vehicleId, req.userId],
    );
    if (!vehicles[0]) throw new ApiError(404, 'verified vehicle unavailable');
    if (Number(vehicles[0].seat_count) < Number(demand.passenger_count)) throw new ApiError(400, 'vehicle has too few passenger seats');
    const { rows } = await client.query(
      `INSERT INTO proposals(demand_id,driver_id,vehicle_id,price_minor,departure_at,comment,expires_at,navigation_candidate_id)
       VALUES ($1,$2,$3,$4,$5,$6,LEAST(now()+interval '24 hours',$7::timestamptz),$8)
       RETURNING id,demand_id,driver_id,vehicle_id,price_minor,departure_at,status,expires_at,created_at,navigation_candidate_id`,
      [req.params.id, req.userId, vehicleId, priceMinor, departure.toISOString(), comment?.trim() || null, demand.latest_departure, navigationCandidateId ?? null],
    );
    await client.query(
      `INSERT INTO proposal_revisions(proposal_id,revision_number,actor_id,actor_role,price_minor,departure_at,comment)
       VALUES ($1,1,$2,'driver',$3,$4,$5)`, [rows[0].id, req.userId, priceMinor, departure.toISOString(), comment?.trim() || null],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'proposal.created', 'proposal', rows[0].id]);
    await insertRealtimeOutbox(client, 'proposal.created', `proposal.created:${rows[0].id}`,
      [req.userId!, demand.passenger_id], {
        proposal_id: rows[0].id, demand_id: req.params.id, status: 'pending', revision_number: 1,
        price_minor: priceMinor, departure_at: departure.toISOString(), navigation_candidate_id: navigationCandidateId ?? null,
      });
    await client.query('COMMIT');
    res.status(201).json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/v1/proposals/:id/counter', requireAuth, asyncHandler(async (req, res) => {
  const { priceMinor, departureAt, comment } = req.body ?? {};
  const departure = new Date(departureAt);
  if (!Number.isInteger(priceMinor) || priceMinor < 1 || priceMinor > 100_000_000 || !Number.isFinite(departure.getTime()) ||
      (comment !== undefined && (typeof comment !== 'string' || comment.length > 1000))) throw new ApiError(400, 'invalid counter-offer');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{
      id: string; demand_id: string; driver_id: string; passenger_id: string; price_minor: number; departure_at: Date;
      revision_number: number; expires_at: Date; demand_status: string; earliest_departure: Date; latest_departure: Date;
    }>(
      `SELECT p.id,p.demand_id,p.driver_id,d.passenger_id,p.price_minor,p.departure_at,p.revision_number,p.expires_at,
              d.status AS demand_status,d.earliest_departure,d.latest_departure
         FROM proposals p JOIN passenger_demands d ON d.id=p.demand_id
        WHERE p.id=$1 AND p.status='pending' FOR UPDATE OF p,d`, [req.params.id],
    );
    const proposal = rows[0];
    if (!proposal || proposal.demand_status !== 'open' || new Date(proposal.expires_at) <= new Date()) throw new ApiError(404, 'proposal unavailable');
    if (await usersBlockEachOther(proposal.passenger_id, proposal.driver_id, client)) throw new ApiError(404, 'proposal unavailable');
    const role = proposal.passenger_id === req.userId ? 'passenger' : proposal.driver_id === req.userId ? 'driver' : null;
    if (!role) throw new ApiError(403, 'not a negotiation participant');
    const { rows: latestRevision } = await client.query<{ actor_role: string }>(
      'SELECT actor_role FROM proposal_revisions WHERE proposal_id=$1 ORDER BY revision_number DESC LIMIT 1', [proposal.id],
    );
    if (latestRevision[0]?.actor_role === role) throw new ApiError(409, 'wait for the other participant to respond');
    if (departure < new Date(proposal.earliest_departure) || departure > new Date(proposal.latest_departure)) throw new ApiError(400, 'departure is outside the demand time window');
    if (Number(proposal.price_minor) === priceMinor && new Date(proposal.departure_at).getTime() === departure.getTime()) throw new ApiError(400, 'counter-offer must change price or time');
    const revision = Number(proposal.revision_number) + 1;
    await client.query('UPDATE proposals SET price_minor=$2,departure_at=$3,comment=$4,revision_number=$5 WHERE id=$1',
      [proposal.id, priceMinor, departure.toISOString(), comment?.trim() || null, revision]);
    await client.query(
      `INSERT INTO proposal_revisions(proposal_id,revision_number,actor_id,actor_role,price_minor,departure_at,comment)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [proposal.id, revision, req.userId, role, priceMinor, departure.toISOString(), comment?.trim() || null],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'proposal.countered', 'proposal', proposal.id]);
    await insertRealtimeOutbox(client, 'proposal.countered', `proposal.countered:${proposal.id}:${revision}`,
      [proposal.driver_id, proposal.passenger_id], {
        proposal_id: proposal.id, demand_id: proposal.demand_id, revision_number: revision,
        price_minor: priceMinor, departure_at: departure.toISOString(),
      });
    await client.query('COMMIT');
    res.json({ data: { id: proposal.id, price_minor: priceMinor, departure_at: departure.toISOString(), revision_number: revision } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/v1/proposals/:id/agree', requireAuth, requireRole('driver'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{
      id: string; demand_id: string; driver_id: string; passenger_id: string; price_minor: number; departure_at: Date;
      revision_number: number; expires_at: Date; demand_status: string;
    }>(
      `SELECT p.id,p.demand_id,p.driver_id,d.passenger_id,p.price_minor,p.departure_at,p.revision_number,p.expires_at,d.status AS demand_status
         FROM proposals p JOIN passenger_demands d ON d.id=p.demand_id
        WHERE p.id=$1 AND p.status='pending' FOR UPDATE OF p,d`, [req.params.id],
    );
    const proposal = rows[0];
    if (!proposal || proposal.demand_status !== 'open' || new Date(proposal.expires_at) <= new Date()) throw new ApiError(404, 'proposal unavailable');
    if (proposal.driver_id !== req.userId) throw new ApiError(403, 'only the proposing driver can agree');
    if (await usersBlockEachOther(proposal.passenger_id, proposal.driver_id, client)) throw new ApiError(404, 'proposal unavailable');
    const { rows: latest } = await client.query<{ actor_id: string; actor_role: string }>(
      'SELECT actor_id,actor_role FROM proposal_revisions WHERE proposal_id=$1 ORDER BY revision_number DESC LIMIT 1', [proposal.id],
    );
    if (!latest[0] || latest[0].actor_role !== 'passenger') throw new ApiError(409, 'there is no passenger counter-offer to accept');
    const revision = Number(proposal.revision_number) + 1;
    await client.query('UPDATE proposals SET revision_number=$2 WHERE id=$1', [proposal.id, revision]);
    await client.query(
      `INSERT INTO proposal_revisions(proposal_id,revision_number,actor_id,actor_role,price_minor,departure_at,comment)
       VALUES ($1,$2,$3,'driver',$4,$5,'Водій погодив умови')`,
      [proposal.id, revision, req.userId, proposal.price_minor, new Date(proposal.departure_at).toISOString()],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'proposal.agreed', 'proposal', proposal.id]);
    await insertRealtimeOutbox(client, 'proposal.updated', `proposal.updated:${proposal.id}:${revision}`,
      [proposal.passenger_id, proposal.driver_id], {
        proposal_id: proposal.id, demand_id: proposal.demand_id, status: 'awaiting_passenger_confirmation',
        revision_number: revision, price_minor: proposal.price_minor, departure_at: new Date(proposal.departure_at).toISOString(),
      });
    await client.query('COMMIT');
    res.json({ data: { id: proposal.id, price_minor: proposal.price_minor, departure_at: proposal.departure_at, revision_number: revision, status: 'awaiting_passenger_confirmation' } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/proposals/:id/accept', requireAuth, asyncHandler(async (req, res) => {
  const { expectedRevision } = req.body ?? {};
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ApiError(400, 'invalid proposal revision');
  let navigationPlan: {
    candidateId: string; sessionId: string; routeVersion: number; currentLocation: [number, number]; originalDestination: [number, number];
    origin: [number, number]; destination: [number, number]; originName: string; destinationName: string;
    navigationRoute: Awaited<ReturnType<typeof getRoadRouteThroughPoints>>; passengerRoute: Awaited<ReturnType<typeof getRoadRoute>>;
    stops: NavigationStop[]; waypointSnapshot: string;
  } | null = null;
  const proposalLink = await pool.query<{ navigation_candidate_id: string | null }>(
    'SELECT navigation_candidate_id FROM proposals WHERE id=$1', [req.params.id],
  );
  if (proposalLink.rows[0]?.navigation_candidate_id) {
    const { rows: plans } = await pool.query<{
      candidate_id: string; session_id: string; route_version: number; current_location: [number, number]; original_destination: [number, number];
      origin: [number, number]; destination: [number, number]; origin_name: string; destination_name: string;
      earliest_departure: Date; latest_departure: Date; passenger_count: number; vehicle_seat_count: number;
    }>(
      `SELECT c.id AS candidate_id,s.id AS session_id,s.route_version,
          ARRAY[ST_X(s.current_location::geometry),ST_Y(s.current_location::geometry)] AS current_location,
          ARRAY[ST_X(s.destination::geometry),ST_Y(s.destination::geometry)] AS original_destination,
          ARRAY[ST_X(d.origin::geometry),ST_Y(d.origin::geometry)] AS origin,
          ARRAY[ST_X(d.destination::geometry),ST_Y(d.destination::geometry)] AS destination,
          d.origin_name,d.destination_name,d.earliest_departure,d.latest_departure,d.passenger_count,s.vehicle_seat_count
       FROM proposals p JOIN navigation_match_candidates c ON c.id=p.navigation_candidate_id
       JOIN navigation_sessions s ON s.id=c.navigation_session_id
       JOIN passenger_demands d ON d.id=c.demand_id
       JOIN vehicles v ON v.id=s.vehicle_id AND v.owner_id=s.driver_id AND v.trust_level>=1
       WHERE p.id=$1 AND d.passenger_id=$2 AND p.vehicle_id=s.vehicle_id
         AND d.status='open' AND c.status='passenger_confirmed' AND c.expires_at>now()
         AND c.route_version=s.route_version AND s.state='paused' AND s.opt_in=true
         AND s.current_location_at>now()-interval '2 minutes'`,
      [req.params.id, req.userId],
    );
    const plan = plans[0];
    if (!plan) throw new ApiError(409, 'navigation match consent or route is no longer current', 'navigation_candidate_unavailable');
    try {
      const waypointRows = await pool.query<{
        id: string; booking_id: string; candidate_id: string; ordinal: number; kind: 'pickup' | 'dropoff'; place_name: string;
        longitude: number; latitude: number; seat_count: number; state: 'scheduled' | 'visited' | 'skipped';
      }>(`SELECT w.id,w.booking_id,w.candidate_id,w.ordinal,w.kind,w.place_name,
           ST_X(w.location::geometry) AS longitude,ST_Y(w.location::geometry) AS latitude,b.seat_count,w.state
         FROM navigation_waypoints w JOIN bookings b ON b.id=w.booking_id
         WHERE w.navigation_session_id=$1 AND b.status IN ('confirmed','boarding','in_progress') ORDER BY w.ordinal`, [plan.session_id]);
      const waypointSnapshot = JSON.stringify(waypointRows.rows.map(({id,booking_id,candidate_id,ordinal,kind,state}) => ({id,booking_id,candidate_id,ordinal,kind,state})));
      const numericPoint = (point: [number, number]): [number, number] => [Number(point[0]), Number(point[1])];
      const scheduledStops: NavigationStop[] = waypointRows.rows.filter((stop) => stop.state === 'scheduled').map((stop) => ({
        bookingId: stop.booking_id, candidateId: stop.candidate_id, kind: stop.kind, placeName: stop.place_name,
        coordinates: [Number(stop.longitude), Number(stop.latitude)], seats: Number(stop.seat_count),
      }));
      const onboardSeats = waypointRows.rows.reduce((sum, stop) => stop.kind === 'pickup' && stop.state === 'visited'
        && waypointRows.rows.some((next) => next.booking_id === stop.booking_id && next.kind === 'dropoff' && next.state === 'scheduled')
        ? sum + Number(stop.seat_count) : sum, 0);
      const onboardBookingIds = [...new Set(waypointRows.rows.filter((stop) => stop.kind === 'pickup' && stop.state === 'visited'
        && waypointRows.rows.some((next) => next.booking_id === stop.booking_id && next.kind === 'dropoff' && next.state === 'scheduled'))
        .map((stop) => stop.booking_id))];
      const candidateId = plan.candidate_id;
      const insertion = await optimizeStopInsertion({
        currentLocation: numericPoint(plan.current_location), destination: numericPoint(plan.original_destination), existingStops: scheduledStops,
        onboardSeats, onboardBookingIds, vehicleCapacity: Number(plan.vehicle_seat_count), now: new Date(),
        maxDetourMeters: Math.max(1_000, Math.min(100_000, Number(process.env.NAVIGATION_MATCH_MAX_DETOUR_METERS) || 25_000)),
        maxDetourSeconds: Math.max(300, Math.min(7_200, Number(process.env.NAVIGATION_MATCH_MAX_DETOUR_SECONDS) || 1_800)),
        candidate: {
          bookingId: `candidate:${plan.candidate_id}`, candidateId, seats: Number(plan.passenger_count),
          pickup: { placeName: plan.origin_name, coordinates: numericPoint(plan.origin) },
          dropoff: { placeName: plan.destination_name, coordinates: numericPoint(plan.destination) },
          earliestPickupAt: new Date(plan.earliest_departure), latestPickupAt: new Date(plan.latest_departure),
        },
      }, getRoadRouteThroughPoints);
      if (!insertion) throw new ApiError(409, 'Navigation route no longer has a feasible safe insertion for this passenger', 'navigation_candidate_unavailable');
      const passengerRoute = await getRoadRoute(numericPoint(plan.origin), numericPoint(plan.destination));
      navigationPlan = {
        candidateId: plan.candidate_id, sessionId: plan.session_id, routeVersion: Number(plan.route_version),
        currentLocation: numericPoint(plan.current_location), originalDestination: numericPoint(plan.original_destination), origin: numericPoint(plan.origin),
        destination: numericPoint(plan.destination), originName: plan.origin_name, destinationName: plan.destination_name,
        navigationRoute: insertion.route, passengerRoute,
        stops: insertion.stops, waypointSnapshot,
      };
    } catch (error) {
      if (error instanceof RoutingUnavailableError) throw new ApiError(503, error.message, 'routing_unavailable');
      throw error;
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: demandRows } = await client.query<{
      id: string; passenger_id: string; origin_name: string; destination_name: string; passenger_count: number;
      status: string; earliest_departure: Date; latest_departure: Date;
    }>(
      `SELECT d.id,d.passenger_id,d.origin_name,d.destination_name,d.passenger_count,d.status,d.earliest_departure,d.latest_departure
         FROM passenger_demands d JOIN proposals p ON p.demand_id=d.id WHERE p.id=$1 FOR UPDATE OF d`, [req.params.id],
    );
    const demand = demandRows[0];
    if (!demand || demand.passenger_id !== req.userId) throw new ApiError(404, 'demand unavailable');
    if (demand.status !== 'open') throw new ApiError(409, 'demand has already been resolved');
    const { rows: proposalRows } = await client.query<{
      id: string; driver_id: string; vehicle_id: string; price_minor: number; departure_at: Date; status: string; expires_at: Date; navigation_candidate_id: string | null; revision_number: number;
    }>('SELECT id,driver_id,vehicle_id,price_minor,departure_at,status,expires_at,navigation_candidate_id,revision_number FROM proposals WHERE id=$1 AND demand_id=$2 FOR UPDATE', [req.params.id, demand.id]);
    const proposal = proposalRows[0];
    if (!proposal || proposal.status !== 'pending' || new Date(proposal.expires_at) <= new Date()) throw new ApiError(409, 'proposal is no longer available');
    if (await usersBlockEachOther(proposal.driver_id, demand.passenger_id, client)) throw new ApiError(404, 'proposal unavailable');
    if (proposal.revision_number !== expectedRevision) throw new ApiError(409, 'Proposal changed; refresh its terms before confirming', 'proposal_revision_changed');
    if (proposal.navigation_candidate_id) {
      if (!navigationPlan || navigationPlan.candidateId !== proposal.navigation_candidate_id) {
        throw new ApiError(409, 'navigation route could not be prepared', 'navigation_candidate_unavailable');
      }
      const { rows: candidates } = await client.query<{ id: string; session_id: string; driver_id: string; vehicle_id: string | null; vehicle_seat_count: number | null; seat_count: number; route_version: number; candidate_route_version: number; movement_m: number }>(
        `SELECT c.id,s.id AS session_id,s.driver_id,s.vehicle_id,s.vehicle_seat_count,v.seat_count,s.route_version,c.route_version AS candidate_route_version,
                ST_Distance(s.current_location,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography) AS movement_m
           FROM navigation_match_candidates c
           JOIN navigation_sessions s ON s.id=c.navigation_session_id
           LEFT JOIN vehicles v ON v.id=s.vehicle_id AND v.owner_id=s.driver_id AND v.trust_level>=1
          WHERE c.id=$1 AND c.demand_id=$2 AND s.state='paused' AND s.opt_in=true
            AND s.current_location_at>now()-interval '2 minutes' AND c.status='passenger_confirmed' AND c.expires_at>now()
             AND s.route_version=$5
           FOR UPDATE OF c,s`, [proposal.navigation_candidate_id, demand.id, navigationPlan.currentLocation[0], navigationPlan.currentLocation[1], navigationPlan.routeVersion],
      );
      const candidate = candidates[0];
      if (!candidate || candidate.driver_id !== proposal.driver_id || candidate.vehicle_id !== proposal.vehicle_id ||
          Number(candidate.seat_count ?? 0) < Number(demand.passenger_count) || Number(candidate.vehicle_seat_count ?? 0) < Number(demand.passenger_count) ||
          Number(candidate.route_version) !== Number(candidate.candidate_route_version) || Number(candidate.movement_m) > 150) {
        throw new ApiError(409, 'navigation match consent or route is no longer current', 'navigation_candidate_unavailable');
      }
      const waypointRows = await client.query<{ id: string; booking_id: string; candidate_id: string; ordinal: number; kind: string; state: string }>(
        `SELECT w.id,w.booking_id,w.candidate_id,w.ordinal,w.kind,w.state FROM navigation_waypoints w
         JOIN bookings b ON b.id=w.booking_id WHERE w.navigation_session_id=$1
         AND b.status IN ('confirmed','boarding','in_progress') ORDER BY w.ordinal FOR UPDATE OF w`, [navigationPlan.sessionId],
      );
      const lockedSnapshot = JSON.stringify(waypointRows.rows.map(({id,booking_id,candidate_id,ordinal,kind,state}) => ({id,booking_id,candidate_id,ordinal,kind,state})));
      if (lockedSnapshot !== navigationPlan.waypointSnapshot) {
        throw new ApiError(409, 'Navigation stops changed during confirmation; refresh the route', 'navigation_stops_changed');
      }
    }
    const { rows: latestRevisions } = await client.query<{ actor_role: string }>(
      'SELECT actor_role FROM proposal_revisions WHERE proposal_id=$1 ORDER BY revision_number DESC LIMIT 1', [proposal.id],
    );
    if (latestRevisions[0]?.actor_role !== 'driver') throw new ApiError(409, 'driver must agree to the passenger counter-offer before final confirmation');
    const departure = new Date(proposal.departure_at);
    if (departure < new Date(demand.earliest_departure) || departure > new Date(demand.latest_departure)) throw new ApiError(409, 'proposal time is outside the demand window');
    const { rows: vehicles } = await client.query(
      "SELECT id FROM vehicles WHERE id=$1 AND owner_id=$2 AND trust_level>=1 FOR SHARE", [proposal.vehicle_id, proposal.driver_id],
    );
    if (!vehicles[0]) throw new ApiError(409, 'driver vehicle is no longer verified');
    const { rows: offers } = await client.query(
      `INSERT INTO offers(driver_id,vehicle_id,origin_name,destination_name,origin,destination,route,departure_at,arrival_at,distance_m,duration_s,route_source,price_per_seat_minor,total_seats,available_seats)
       SELECT $1,$2,d.origin_name,d.destination_name,d.origin,d.destination,
              CASE WHEN $6::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($6),4326) END,
              $3,CASE WHEN $7::timestamptz IS NULL THEN NULL ELSE $7::timestamptz END,$8,$9,CASE WHEN $6::text IS NULL THEN NULL ELSE 'osrm' END,
              $4,d.passenger_count,d.passenger_count
         FROM passenger_demands d WHERE d.id=$5 RETURNING id`,
      [proposal.driver_id, proposal.vehicle_id, departure.toISOString(), Math.floor(Number(proposal.price_minor) / Number(demand.passenger_count)), demand.id,
        navigationPlan ? JSON.stringify({ type: 'LineString', coordinates: navigationPlan.passengerRoute.geometry }) : null,
        navigationPlan ? new Date(departure.getTime() + navigationPlan.passengerRoute.durationSeconds * 1000).toISOString() : null,
        navigationPlan ? Math.round(navigationPlan.passengerRoute.distanceMeters) : null,
        navigationPlan ? Math.round(navigationPlan.passengerRoute.durationSeconds) : null],
    );
    const agreedTotal = Number(proposal.price_minor);
    const fee = calculatePlatformFee(agreedTotal, 'community');
    const { rows: bookings } = await client.query(
      `INSERT INTO bookings(offer_id,passenger_id,seat_count,unit_price_minor,total_price_minor,currency,fee_class,platform_fee_minor,fee_rule_version,idempotency_key,boarding_ordinal,alighting_ordinal,fare_basis)
       VALUES ($1,$2,$3,$4,$5,'UAH',$6,$7,$8,$9,$10,$11,'PER_SEAT')
       RETURNING id,offer_id,seat_count,unit_price_minor,total_price_minor,currency,fee_class,platform_fee_minor,fee_rule_version,status,created_at`,
      [offers[0].id, req.userId, demand.passenger_count, Math.floor(agreedTotal / Number(demand.passenger_count)), agreedTotal,
        fee.feeClass, fee.platformFeeMinor, fee.ruleVersion, `proposal-accept:${proposal.id}`, WHOLE_ROUTE_BOARDING, WHOLE_ROUTE_ALIGHTING],
    );
    await client.query("INSERT INTO booking_events(booking_id,from_status,to_status,actor_id) VALUES ($1,NULL,'confirmed',$2)", [bookings[0].id, req.userId]);
    await recordOccupancy(client, { offerId: offers[0].id, bookingId: bookings[0].id, boarding: WHOLE_ROUTE_BOARDING, alighting: WHOLE_ROUTE_ALIGHTING, seats: Number(demand.passenger_count) });
    const remainingInventory = { rows: [{ available_seats: await refreshAvailableSeats(client, offers[0].id) }] };
    await client.query("UPDATE proposals SET status='accepted' WHERE id=$1", [proposal.id]);
    const competing = await client.query<{ id: string; driver_id: string }>(
      "UPDATE proposals SET status='rejected' WHERE demand_id=$1 AND id<>$2 AND status='pending' RETURNING id,driver_id", [demand.id, proposal.id],
    );
    await client.query("UPDATE passenger_demands SET status='matched' WHERE id=$1 AND status='open'", [demand.id]);
    await client.query('INSERT INTO conversations(booking_id) VALUES ($1)', [bookings[0].id]);
    await client.query('INSERT INTO conversation_members(conversation_id,user_id) SELECT id,$2 FROM conversations WHERE booking_id=$1', [bookings[0].id, proposal.driver_id]);
    await client.query('INSERT INTO conversation_members(conversation_id,user_id) SELECT id,$2 FROM conversations WHERE booking_id=$1', [bookings[0].id, req.userId]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES ($1,$2,$3,$4)', [req.userId, 'proposal.accepted', 'proposal', proposal.id]);
    if (navigationPlan) {
      const updatedSession = await client.query<{ route_version: number }>(
        `UPDATE navigation_sessions SET route=ST_SetSRID(ST_GeomFromGeoJSON($3),4326),route_distance_m=$4,route_duration_s=$5,
            route_version=route_version+1,opt_in=false,last_activity_at=now(),maneuvers=$7::jsonb,
            progress_ordinal=NULL,progress_offset_m=NULL,progress_cumulative_m=NULL,progress_fraction=NULL,
            progress_status=NULL,progress_uncertainty_m=NULL,last_reliable_fix_at=NULL
          WHERE id=$1 AND driver_id=$2 AND state='paused' AND opt_in=true AND route_version=$6
          RETURNING route_version`,
        [navigationPlan.sessionId, proposal.driver_id,
          JSON.stringify({ type: 'LineString', coordinates: navigationPlan.navigationRoute.geometry }),
          Math.round(navigationPlan.navigationRoute.distanceMeters), Math.round(navigationPlan.navigationRoute.durationSeconds), navigationPlan.routeVersion,
          JSON.stringify(navigationPlan.navigationRoute.maneuvers ?? [])],
      );
      if (!updatedSession.rows[0]) throw new ApiError(409, 'navigation session changed before route update', 'navigation_session_changed');
      const oldWaypointRows = await client.query<{
        booking_id: string; candidate_id: string; ordinal: number; kind: 'pickup' | 'dropoff'; place_name: string;
        longitude: number; latitude: number; state: 'scheduled' | 'visited' | 'skipped';
      }>(`SELECT w.booking_id,w.candidate_id,w.ordinal,w.kind,w.place_name,
           ST_X(w.location::geometry) AS longitude,ST_Y(w.location::geometry) AS latitude,w.state
         FROM navigation_waypoints w JOIN bookings b ON b.id=w.booking_id
         WHERE w.navigation_session_id=$1 AND b.status IN ('confirmed','boarding','in_progress') ORDER BY w.ordinal`, [navigationPlan.sessionId]);
      await client.query('DELETE FROM navigation_waypoints WHERE navigation_session_id=$1', [navigationPlan.sessionId]);
      // History rows retain their original state; remaining scheduled stops are rebuilt
      // from the road-route optimizer so every passenger keeps pickup before dropoff.
      const history = oldWaypointRows.rows.filter((stop) => stop.state !== 'scheduled');
      const waypointInserts = [
        ...history.map((stop) => ({ bookingId: stop.booking_id, candidateId: stop.candidate_id, kind: stop.kind, name: stop.place_name,
          coordinates: [Number(stop.longitude), Number(stop.latitude)] as [number, number], state: stop.state })),
        ...navigationPlan.stops.map((stop) => ({ bookingId: stop.candidateId === navigationPlan!.candidateId ? bookings[0].id : stop.bookingId,
          candidateId: stop.candidateId, kind: stop.kind, name: stop.placeName, coordinates: stop.coordinates, state: 'scheduled' as const })),
      ];
      for (const [index, stop] of waypointInserts.entries()) {
        await client.query(
          `INSERT INTO navigation_waypoints(navigation_session_id,booking_id,candidate_id,ordinal,kind,place_name,location,state)
           VALUES($1,$2,$3,$4,$5,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9)`,
          [navigationPlan.sessionId, stop.bookingId, stop.candidateId, index + 1, stop.kind, stop.name, stop.coordinates[0], stop.coordinates[1], stop.state],
        );
      }
      await client.query(
        `UPDATE navigation_match_candidates SET status='expired'
          WHERE navigation_session_id=$1 AND status IN ('suggested','driver_interested','passenger_confirmed')`, [navigationPlan.sessionId],
      );
      await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)',
        [req.userId, 'navigation.route.waypoints_added', 'booking', bookings[0].id]);
      await insertRealtimeOutbox(client, 'navigation.route-updated', `navigation.route-updated:${bookings[0].id}`,
        [proposal.driver_id], { navigation_session_id: navigationPlan.sessionId, booking_id: bookings[0].id, route_version: updatedSession.rows[0].route_version });
    }
    await insertRealtimeOutbox(client, 'booking.confirmed', `booking.confirmed:${bookings[0].id}`,
      [req.userId!, proposal.driver_id], {
        booking_id: bookings[0].id, offer_id: offers[0].id, status: 'confirmed',
        seat_count: demand.passenger_count, available_seats: remainingInventory.rows[0]?.available_seats ?? null,
      });
    await insertRealtimeOutbox(client, 'proposal.accepted', `proposal.accepted:${proposal.id}`,
      [req.userId!, proposal.driver_id], {
        proposal_id: proposal.id, demand_id: demand.id, booking_id: bookings[0].id, status: 'accepted',
        price_minor: agreedTotal, departure_at: departure.toISOString(),
      });
    for (const closed of competing.rows) {
      await insertRealtimeOutbox(client, 'proposal.closed', `proposal.closed:${closed.id}:accepted:${proposal.id}`,
        [req.userId!, closed.driver_id], { proposal_id: closed.id, demand_id: demand.id, status: 'rejected', reason: 'another_proposal_accepted' });
    }
    await client.query('COMMIT');
    res.status(201).json({ data: bookings[0], proposalId: proposal.id, agreedTotalMinor: agreedTotal });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/v1/proposals/:id/revisions', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.revision_number,r.actor_id,r.actor_role,r.price_minor,r.departure_at,r.comment,r.created_at
       FROM proposal_revisions r JOIN proposals p ON p.id=r.proposal_id
       JOIN passenger_demands d ON d.id=p.demand_id
      WHERE p.id=$1 AND (p.driver_id=$2 OR d.passenger_id=$2) ORDER BY r.revision_number`, [req.params.id, req.userId],
  );
  if (!rows.length) throw new ApiError(404, 'proposal unavailable');
  res.json({ data: rows });
}));

app.get('/api/v1/bookings/:id/conversation', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id,c.booking_id,c.created_at FROM conversations c
      JOIN conversation_members cm ON cm.conversation_id=c.id
     WHERE c.booking_id=$1 AND cm.user_id=$2`, [req.params.id, req.userId],
  );
  if (!rows[0]) throw new ApiError(404, 'conversation unavailable');
  res.json({ data: rows[0] });
}));

app.get('/api/v1/conversations/:id', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id,c.booking_id,c.created_at FROM conversations c
      JOIN conversation_members cm ON cm.conversation_id=c.id
     WHERE c.id=$1 AND cm.user_id=$2
       AND NOT EXISTS (
         SELECT 1 FROM conversation_members peer JOIN user_blocks b
           ON (b.blocker_id=$2 AND b.blocked_id=peer.user_id) OR (b.blocker_id=peer.user_id AND b.blocked_id=$2)
          WHERE peer.conversation_id=c.id AND peer.user_id<>$2
       )`, [req.params.id, req.userId],
  );
  if (!rows[0]) throw new ApiError(404, 'conversation unavailable');
  res.json({ data: rows[0] });
}));

app.post('/api/v1/bookings/:id/block-other', requireAuth, asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ passenger_id: string; driver_id: string }>(
      `SELECT b.passenger_id,o.driver_id FROM bookings b JOIN offers o ON o.id=b.offer_id
        WHERE b.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF b`, [req.params.id, req.userId],
    );
    const booking = rows[0];
    if (!booking) throw new ApiError(404, 'booking unavailable');
    const otherUserId = booking.passenger_id === req.userId ? booking.driver_id : booking.passenger_id;
    await client.query('INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.userId, otherUserId]);
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)', [req.userId, 'user.blocked', 'user', otherUserId]);
    await client.query('COMMIT');
    res.status(204).end();
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/reports', requireAuth, asyncHandler(async (req, res) => {
  const { bookingId, category, details } = req.body ?? {};
  const categories = ['safety', 'harassment', 'fraud', 'service', 'other'];
  if (typeof bookingId !== 'string' || !/^[0-9a-f-]{36}$/i.test(bookingId) ||
      typeof category !== 'string' || !categories.includes(category) ||
      typeof details !== 'string' || details.trim().length < 10 || details.trim().length > 2000) {
    throw new ApiError(400, 'Booking, report category, and 10–2000 character details are required');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.userId]);
    const { rows } = await client.query<{ passenger_id: string; driver_id: string }>(
      `SELECT b.passenger_id,o.driver_id FROM bookings b JOIN offers o ON o.id=b.offer_id
        WHERE b.id=$1 AND (b.passenger_id=$2 OR o.driver_id=$2) FOR UPDATE OF b`, [bookingId, req.userId],
    );
    const booking = rows[0];
    if (!booking) throw new ApiError(404, 'booking unavailable');
    const reportedUserId = booking.passenger_id === req.userId ? booking.driver_id : booking.passenger_id;
    const limit = await client.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM moderation_cases WHERE reporter_id=$1 AND created_at>now()-interval \'24 hours\'', [req.userId],
    );
    if (Number(limit.rows[0]?.count ?? 0) >= 10) throw new ApiError(429, 'Daily report limit reached', 'report_rate_limit');
    const report = await client.query<{ id: string; status: string }>(
      `INSERT INTO moderation_cases(reporter_id,reported_user_id,booking_id,category,details)
       VALUES($1,$2,$3,$4,$5) RETURNING id,status`, [req.userId, reportedUserId, bookingId, category, details.trim()],
    );
    await client.query('INSERT INTO audit_events(actor_id,action,entity_type,entity_id) VALUES($1,\'moderation.report.created\',\'moderation_case\',$2)', [req.userId, report.rows[0].id]);
    await client.query('COMMIT');
    res.status(201).json({ data: report.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
      throw new ApiError(409, 'An open report already exists for this booking', 'report_already_open');
    }
    throw error;
  } finally { client.release(); }
}));

app.get('/api/v1/admin/moderation', requireAuth, requireStaff, asyncHandler(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : 'open';
  if (!['open', 'in_review', 'resolved', 'dismissed', 'all'].includes(status)) throw new ApiError(400, 'Invalid moderation queue status');
  const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));
  const { rows } = await pool.query(
    `SELECT c.id,c.booking_id,c.category,c.details,c.status,c.resolution_action,c.resolution_note,
            c.created_at,c.updated_at,c.resolved_at,reporter.display_name AS reporter_name,
            reported.display_name AS reported_user_name,o.origin_name,o.destination_name
       FROM moderation_cases c
       JOIN users reporter ON reporter.id=c.reporter_id
       JOIN users reported ON reported.id=c.reported_user_id
       LEFT JOIN bookings b ON b.id=c.booking_id
       LEFT JOIN offers o ON o.id=b.offer_id
      WHERE ($1='all' OR c.status=$1)
        AND c.reporter_id<>$2 AND c.reported_user_id<>$2
      ORDER BY CASE c.status WHEN 'open' THEN 0 WHEN 'in_review' THEN 1 ELSE 2 END,c.created_at,c.id
      LIMIT $3`, [status, req.userId, limit],
  );
  res.json({ data: rows });
}));

app.post('/api/v1/admin/moderation/:id/decision', requireAuth, requireStaff, asyncHandler(async (req, res) => {
  const nextStatus = req.body?.status;
  const action = req.body?.action;
  const note = req.body?.note;
  if (!['in_review', 'resolved', 'dismissed'].includes(nextStatus) ||
      (nextStatus === 'in_review' && (action !== undefined || note !== undefined)) ||
      (nextStatus !== 'in_review' && (!['no_action', 'suspend_account'].includes(action) || typeof note !== 'string' || note.trim().length < 3 || note.trim().length > 1000)) ||
      (nextStatus === 'dismissed' && action === 'suspend_account')) {
    throw new ApiError(400, 'Use in_review without a decision, or resolve/dismiss with an action and a 3–1000 character note');
  }
  const client = await pool.connect();
  let suspendedUserId: string | null = null;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{
      id: string; reporter_id: string; reported_user_id: string; status: string; reviewer_id: string | null;
    }>('SELECT id,reporter_id,reported_user_id,status,reviewer_id FROM moderation_cases WHERE id=$1 FOR UPDATE', [req.params.id]);
    const report = rows[0];
    if (!report) throw new ApiError(404, 'moderation case unavailable');
    if (report.reporter_id === req.userId || report.reported_user_id === req.userId) throw new ApiError(403, 'Conflicted staff cannot review this case');
    if (report.status === 'resolved' || report.status === 'dismissed') throw new ApiError(409, 'Moderation case is already closed', 'moderation_case_closed');
    if (nextStatus === 'in_review' && report.status !== 'open') throw new ApiError(409, 'Moderation case is already under review');
    const staffRole = await client.query<{ is_admin: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role='admin') AS is_admin`, [req.userId],
    );
    if (report.status === 'in_review' && report.reviewer_id !== req.userId && !staffRole.rows[0]?.is_admin) {
      throw new ApiError(403, 'Only the assigned reviewer or an administrator can update this case');
    }
    if (action === 'suspend_account' && !staffRole.rows[0]?.is_admin) throw new ApiError(403, 'Only administrators can suspend an account');
    if (action === 'suspend_account') {
      const target = await client.query<{ is_staff: boolean; account_status: string }>(
        `SELECT account_status,
                EXISTS(SELECT 1 FROM user_roles er WHERE er.user_id = users.id AND er.role IN ('admin','moderator')) AS is_staff
           FROM users WHERE id = $1 FOR UPDATE`, [report.reported_user_id]);
      if (target.rows[0]?.is_staff) throw new ApiError(403, 'Staff accounts cannot be suspended through user reports');
      await client.query(`UPDATE users SET account_status='suspended',updated_at=now() WHERE id=$1 AND account_status='active'`, [report.reported_user_id]);
      await client.query('UPDATE sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE user_id=$1', [report.reported_user_id]);
      suspendedUserId = report.reported_user_id;
    }
    const { rows: updated } = await client.query(
      `UPDATE moderation_cases SET status=$2,reviewer_id=$3,resolution_action=$4,resolution_note=$5,
         updated_at=now(),resolved_at=CASE WHEN $2 IN ('resolved','dismissed') THEN now() ELSE NULL END
        WHERE id=$1 RETURNING id,status,resolution_action,resolution_note,updated_at,resolved_at`,
      [report.id, nextStatus, req.userId, action ?? null, typeof note === 'string' ? note.trim() : null],
    );
    await client.query(
      `INSERT INTO audit_events(actor_id,action,entity_type,entity_id,details)
       VALUES($1,$2,'moderation_case',$3,jsonb_build_object('action',$4::text))`,
      [req.userId, `moderation.${nextStatus}`, report.id, action ?? 'review_started'],
    );
    await client.query('COMMIT');
    if (suspendedUserId) closeRealtimeConnections(suspendedUserId);
    res.json({ data: updated[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/realtime/ticket', requireAuth, asyncHandler(async (req, res) => {
  if (!req.sessionId || !req.userId) throw new ApiError(401, 'A server session is required for realtime chat', 'realtime_session_required');
  const now = Date.now();
  const value = token();
  const ticket = { userId: req.userId, sessionId: req.sessionId, expiresAt: now + 30_000 };
  if (process.env.REDIS_URL) {
    if (!realtimeRedis?.isReady) throw new ApiError(503, 'Realtime is temporarily unavailable', 'realtime_unavailable');
    const stored = await realtimeRedis.set(realtimeTicketKey(sha256(value)), JSON.stringify(ticket), { EX: 30, NX: true });
    if (stored !== 'OK') throw new ApiError(503, 'Realtime is at capacity; retry shortly', 'realtime_capacity');
  } else {
    for (const [hash, current] of realtimeTickets) if (current.expiresAt <= now) realtimeTickets.delete(hash);
    if (realtimeTickets.size >= 10_000) throw new ApiError(503, 'Realtime is at capacity; retry shortly', 'realtime_capacity');
    realtimeTickets.set(sha256(value), ticket);
  }
  res.status(201).json({ data: { ticket: value, expiresInSeconds: 30 } });
}));

app.get('/api/v1/conversations/:id/messages', requireAuth, asyncHandler(async (req, res) => {
  const paged = req.query.limit !== undefined || req.query.before !== undefined;
  const rawLimit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) throw new ApiError(400, 'limit must be an integer from 1 to 100');
  let cursor: { createdAt: string; id: string } | null = null;
  if (typeof req.query.before === 'string') {
    try {
      const decoded = Buffer.from(req.query.before, 'base64url').toString('utf8');
      const separator = decoded.lastIndexOf('|');
      const createdAt = decoded.slice(0, separator);
      const id = decoded.slice(separator + 1);
      if (separator < 1 || !Number.isFinite(new Date(createdAt).getTime())
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new Error('invalid cursor');
      cursor = { createdAt, id };
    } catch { throw new ApiError(400, 'before cursor is invalid'); }
  }
  const { rows } = await pool.query<{ id: string; sender_id: string; sender_name: string; body: string; created_at: Date }>(
    `SELECT m.id,m.sender_id,u.display_name AS sender_name,m.body,m.created_at
       FROM messages m JOIN users u ON u.id=m.sender_id
      WHERE m.conversation_id=$1 AND EXISTS (
        SELECT 1 FROM conversation_members cm WHERE cm.conversation_id=m.conversation_id AND cm.user_id=$2
      ) AND ($3::timestamptz IS NULL OR (m.created_at,m.id)<($3::timestamptz,$4::uuid))
      ORDER BY m.created_at DESC,m.id DESC LIMIT $5`,
    [req.params.id, req.userId, cursor?.createdAt ?? null, cursor?.id ?? null, rawLimit + 1],
  );
  const { rows: membership } = await pool.query(
    'SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [req.params.id, req.userId],
  );
  if (!membership[0]) throw new ApiError(404, 'conversation unavailable');
  const { rows: peers } = await pool.query<{ user_id: string }>(
    'SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id<>$2 LIMIT 1', [req.params.id, req.userId],
  );
  if (peers[0] && await usersBlockEachOther(req.userId!, peers[0].user_id)) throw new ApiError(404, 'conversation unavailable');
  const hasMore = rows.length > rawLimit;
  const messages = rows.slice(0, rawLimit);
  const oldest = messages.at(-1);
  const nextCursor = hasMore && oldest
    ? Buffer.from(`${new Date(oldest.created_at).toISOString()}|${oldest.id}`).toString('base64url')
    : null;
  if (!paged) {
    res.json({ data: messages.reverse() });
    return;
  }
  res.json({ data: { messages: messages.reverse(), pagination: { hasMore, nextCursor } } });
}));

app.get('/api/v1/conversation-unread-counts', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query<{ conversation_id: string; booking_id: string | null; unread_count: number }>(
    `SELECT c.id AS conversation_id,c.booking_id,count(m.id)::int AS unread_count
       FROM conversations c
       JOIN conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=$1
       LEFT JOIN messages cursor ON cursor.id=cm.last_read_message_id
       LEFT JOIN messages m ON m.conversation_id=c.id AND m.sender_id<>$1
         AND (cursor.id IS NULL OR (m.created_at,m.id)>(cursor.created_at,cursor.id))
      WHERE NOT EXISTS (
        SELECT 1 FROM conversation_members peer JOIN user_blocks b
          ON (b.blocker_id=$1 AND b.blocked_id=peer.user_id) OR (b.blocker_id=peer.user_id AND b.blocked_id=$1)
         WHERE peer.conversation_id=c.id AND peer.user_id<>$1
      )
      GROUP BY c.id,c.booking_id ORDER BY c.created_at DESC,c.id`, [req.userId],
  );
  res.json({ data: rows });
}));

app.post('/api/v1/conversations/:id/read', requireAuth, asyncHandler(async (req, res) => {
  if (typeof req.params.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(req.params.id)) {
    throw new ApiError(404, 'conversation unavailable');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: members } = await client.query<{ user_id: string }>(
      `SELECT cm.user_id FROM conversation_members cm
        WHERE cm.conversation_id=$1 AND cm.user_id=$2 FOR UPDATE`, [req.params.id, req.userId],
    );
    if (!members[0]) throw new ApiError(404, 'conversation unavailable');
    const { rows: peers } = await client.query<{ user_id: string }>(
      `SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id<>$2 LIMIT 1`, [req.params.id, req.userId],
    );
    if (peers[0] && await usersBlockEachOther(req.userId!, peers[0].user_id)) throw new ApiError(404, 'conversation unavailable');
    const { rows: latest } = await client.query<{ id: string | null }>(
      'SELECT id FROM messages WHERE conversation_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1', [req.params.id],
    );
    await client.query(
      'UPDATE conversation_members SET last_read_message_id=$3 WHERE conversation_id=$1 AND user_id=$2',
      [req.params.id, req.userId, latest[0]?.id ?? null],
    );
    const { rows: counts } = await client.query<{ unread_count: number }>(
      `SELECT count(m.id)::int AS unread_count FROM conversation_members cm
         LEFT JOIN messages cursor ON cursor.id=cm.last_read_message_id
         LEFT JOIN messages m ON m.conversation_id=cm.conversation_id AND m.sender_id<>cm.user_id
           AND (cursor.id IS NULL OR (m.created_at,m.id)>(cursor.created_at,cursor.id))
        WHERE cm.conversation_id=$1 AND cm.user_id=$2`, [req.params.id, req.userId],
    );
    await client.query('COMMIT');
    res.json({ data: { conversation_id: req.params.id, last_read_message_id: latest[0]?.id ?? null, unread_count: counts[0]?.unread_count ?? 0 } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/v1/conversations/:id/messages', requireAuth, asyncHandler(async (req, res) => {
  const body = req.body?.body;
  if (typeof body !== 'string' || body.trim().length < 1 || body.trim().length > 4000) throw new ApiError(400, 'message body must contain 1–4000 characters');
  const client = await pool.connect();
  let message: RealtimeMessage;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO messages(conversation_id,sender_id,body)
       SELECT $1,$2,$3 WHERE EXISTS (
         SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2
       ) AND NOT EXISTS (
         SELECT 1 FROM conversation_members peer JOIN user_blocks b
           ON (b.blocker_id=$2 AND b.blocked_id=peer.user_id) OR (b.blocker_id=peer.user_id AND b.blocked_id=$2)
          WHERE peer.conversation_id=$1 AND peer.user_id<>$2
       ) RETURNING id`, [req.params.id, req.userId, body.trim()],
    );
    if (!rows[0]) throw new ApiError(404, 'conversation unavailable');
    const { rows: messageRows } = await client.query<RealtimeMessage>(
      `SELECT m.id,m.conversation_id,m.sender_id,u.display_name AS sender_name,m.body,m.created_at
         FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.id=$1`, [rows[0].id],
    );
    message = messageRows[0];
    const { rows: members } = await client.query<{ user_id: string }>(
      'SELECT user_id FROM conversation_members WHERE conversation_id=$1', [message.conversation_id],
    );
    await insertRealtimeOutbox(client, 'conversation.message.created', `conversation.message.created:${message.id}`,
      members.map((member) => member.user_id), message);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  res.status(201).json({ data: message });
}));

app.use((req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Route not found', requestId: res.locals.requestId } }));
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof ApiError) return res.status(error.status).json({ error: { code: error.code, message: error.message, requestId: res.locals.requestId } });
  const message = error instanceof Error ? error.message : 'unknown_error';
  console.error(JSON.stringify({ level: 'error', requestId: res.locals.requestId, message }));
  return res.status(500).json({ error: { code: 'internal_error', message: 'An unexpected error occurred', requestId: res.locals.requestId } });
});

let server: ReturnType<typeof app.listen>;
function rejectRealtimeUpgrade(socket: Duplex, status: number, phrase: string) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
function attachRealtimeUpgradeHandler() {
  server.on('upgrade', (request, socket, head) => {
  const origin = request.headers.origin;
  if (origin && !allowedOrigins.has(origin)) { rejectRealtimeUpgrade(socket, 403, 'Forbidden'); return; }
  let url: URL;
  try { url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`); }
  catch { rejectRealtimeUpgrade(socket, 400, 'Bad Request'); return; }
  if (url.pathname !== '/api/v1/realtime') { rejectRealtimeUpgrade(socket, 404, 'Not Found'); return; }
  const ticketValue = url.searchParams.get('ticket');
  if (!ticketValue) { rejectRealtimeUpgrade(socket, 401, 'Unauthorized'); return; }
  const ticketHash = sha256(ticketValue);
  void (async () => {
    let ticket: RealtimeTicket | undefined;
    if (process.env.REDIS_URL) {
      if (!realtimeRedis?.isReady) { rejectRealtimeUpgrade(socket, 503, 'Service Unavailable'); return; }
      const stored = await realtimeRedis.getDel(realtimeTicketKey(ticketHash));
      if (stored) {
        try { ticket = JSON.parse(stored) as RealtimeTicket; }
        catch { ticket = undefined; }
      }
    } else {
      ticket = realtimeTickets.get(ticketHash);
      realtimeTickets.delete(ticketHash);
    }
    if (!ticket || ticket.expiresAt <= Date.now()) { rejectRealtimeUpgrade(socket, 401, 'Unauthorized'); return; }
    const { rows } = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>now()`,
    [ticket.sessionId, ticket.userId],
    );
    if (!rows[0] || socket.destroyed) { rejectRealtimeUpgrade(socket, 401, 'Unauthorized'); return; }
    realtimeServer.handleUpgrade(request, socket, head, (client) => {
      let userSockets = realtimeClients.get(ticket.userId);
      if (!userSockets) { userSockets = new Set(); realtimeClients.set(ticket.userId, userSockets); }
      if (userSockets.size >= 5) userSockets.values().next().value?.close(1013, 'connection limit');
      userSockets.add(client);
      realtimeSessionBySocket.set(client, ticket.sessionId);
      client.send(JSON.stringify({ type: 'connection.ready', data: { connectedAt: new Date().toISOString() } }));
      client.on('message', () => client.close(1008, 'server-to-client connection only'));
      client.on('close', () => {
        userSockets?.delete(client);
        if (!userSockets?.size && realtimeClients.get(ticket.userId) === userSockets) realtimeClients.delete(ticket.userId);
      });
      realtimeServer.emit('connection', client, request);
    });
  })().catch((error: unknown) => {
    console.error(JSON.stringify({ level: 'error', event: 'realtime.upgrade_failed', message: error instanceof Error ? error.message : 'unknown_error' }));
    rejectRealtimeUpgrade(socket, 503, 'Service Unavailable');
  });
  });
}
const realtimeHeartbeat = setInterval(() => {
  for (const client of realtimeServer.clients) {
    if (!aliveRealtimeSockets.has(client)) { client.terminate(); continue; }
    aliveRealtimeSockets.delete(client);
    client.ping();
  }
}, 30_000);
realtimeHeartbeat.unref();
realtimeServer.on('connection', (client) => {
  aliveRealtimeSockets.add(client);
  client.on('pong', () => { aliveRealtimeSockets.add(client); });
});
void expireStaleNavigationSessions().catch((error: unknown) => console.error(JSON.stringify({ level: 'error', event: 'navigation.expiry_failed', message: error instanceof Error ? error.message : 'unknown_error' })));
const navigationExpiryTimer = setInterval(() => {
  void expireStaleNavigationSessions().catch((error: unknown) => console.error(JSON.stringify({ level: 'error', event: 'navigation.expiry_failed', message: error instanceof Error ? error.message : 'unknown_error' })));
}, 15_000);
navigationExpiryTimer.unref();
void expireStaleProposals().catch((error: unknown) => console.error(JSON.stringify({ level: 'error', event: 'proposal.expiry_failed', message: error instanceof Error ? error.message : 'unknown_error' })));
// Keep connected transport sources honest: re-check their health in the background (status stays an admin decision).
const mobilityHealthIntervalMs = Math.max(5 * 60_000, Number(process.env.MOBILITY_HEALTH_INTERVAL_MS) || 30 * 60_000);
const runMobilityHealth = () => { if (process.env.MOBILITY_HEALTH_DISABLED === 'true') return; void refreshProviderHealth(pool, (entry) => console.log(JSON.stringify(entry))).catch(() => undefined); };
const mobilityHealthStart = setTimeout(runMobilityHealth, 60_000);
const mobilityHealthTimer = setInterval(runMobilityHealth, mobilityHealthIntervalMs);
mobilityHealthStart.unref(); mobilityHealthTimer.unref();
// Classifying a live vehicle needs the static feed's route index; building it on the request path downloads the provider's
// whole GTFS zip, which measured 5.3 s for a single Lviv viewport and froze the map. Keep it warm between polls instead.
const transportIndexIntervalMs = Math.max(60_000, Number(process.env.TRANSPORT_INDEX_REFRESH_MS) || 4 * 60_000);
let transportIndexRun: Promise<void> | undefined;
const runTransportIndexRefresh = (): Promise<void> => {
  if (process.env.TRANSPORT_INDEX_REFRESH_DISABLED === 'true') return Promise.resolve();
  if (transportIndexRun) return transportIndexRun;
  // One provider at a time: every step is a multi-megabyte fetch and this host has 8 GB shared with everything else.
  transportIndexRun = (async () => {
    const rows = await layerProviders(['gtfs'], ['public_transit']);
    let failed = 0;
    for (const row of rows) {
      try { await cachedGtfsRouteTypes(row.id, row.feed_url, row.source_version); }
      // A provider that will not load is reported per provider on the layer endpoints; a warm-up pass must not add noise.
      catch { failed += 1; }
    }
    console.log(JSON.stringify({ level: 'info', event: 'transport.route_index_warmed', providers: rows.length, failed }));
  })().finally(() => { transportIndexRun = undefined; });
  return transportIndexRun;
};
const transportIndexStart = setTimeout(() => { void runTransportIndexRefresh().catch(() => undefined); }, 20_000);
const transportIndexTimer = setInterval(() => { void runTransportIndexRefresh().catch(() => undefined); }, transportIndexIntervalMs);
transportIndexStart.unref(); transportIndexTimer.unref();
const proposalExpiryTimer = setInterval(() => {
  void expireStaleProposals().catch((error: unknown) => console.error(JSON.stringify({ level: 'error', event: 'proposal.expiry_failed', message: error instanceof Error ? error.message : 'unknown_error' })));
}, 30_000);
proposalExpiryTimer.unref();
async function startServer() {
  const cacheRedisConfigured = Boolean(process.env.REDIS_CACHE_URL);
  if (cacheRedisConfigured) {
    void smartCache.connect().then((connected) => {
      if (connected) console.log(JSON.stringify({ level: 'info', event: 'cache.redis_connected' }));
    });
  }
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl && process.env.NODE_ENV === 'production') throw new Error('REDIS_URL is required in production');
  if (redisUrl) {
    realtimeRedis = createClient({ url: redisUrl });
    realtimeRedis.on('error', (error) => console.error(JSON.stringify({ level: 'error', event: 'realtime.redis_error', message: error.message })));
    await realtimeRedis.connect();
    realtimeSubscriber = realtimeRedis.duplicate();
    realtimeSubscriber.on('error', (error) => console.error(JSON.stringify({ level: 'error', event: 'realtime.redis_subscriber_error', message: error.message })));
    await realtimeSubscriber.connect();
    await realtimeSubscriber.subscribe(realtimeChannel, (payload) => {
      try {
        const message = JSON.parse(payload) as { instanceId?: unknown; kind?: unknown; userIds?: unknown; event?: unknown; userId?: unknown; sessionId?: unknown };
        if (message.instanceId === realtimeInstanceId) return;
        if (message.kind === 'session.revoke' && typeof message.userId === 'string') {
          closeRealtimeConnectionsLocally(message.userId, typeof message.sessionId === 'string' ? message.sessionId : undefined);
          return;
        }
        if (message.kind !== 'event' || !Array.isArray(message.userIds) || typeof message.event !== 'string') return;
        deliverRealtime(message.userIds.filter((id): id is string => typeof id === 'string'), message.event);
      } catch (error) {
        console.error(JSON.stringify({ level: 'error', event: 'realtime.invalid_pubsub_message', message: error instanceof Error ? error.message : 'unknown_error' }));
      }
    });
  }
  server = app.listen(port, host, () => console.log(JSON.stringify({ level: 'info', event: 'api.started', host, port,
    realtime: realtimeRedis ? 'redis' : 'single_process_dev', cache: cacheRedisConfigured ? 'redis_l2_optional' : 'local_l1' })));
  attachRealtimeUpgradeHandler();
  const dispatch = () => {
    if (realtimeOutboxDispatch) return;
    realtimeOutboxDispatch = dispatchRealtimeOutbox()
      .catch((error: unknown) => console.error(JSON.stringify({ level: 'error', event: 'realtime.outbox_dispatch_failed', message: error instanceof Error ? error.message : 'unknown_error' })))
      .finally(() => { realtimeOutboxDispatch = undefined; });
  };
  dispatch();
  realtimeOutboxTimer = setInterval(dispatch, 500);
  realtimeOutboxTimer.unref();
}
void startServer().catch((error: unknown) => {
  console.error(JSON.stringify({ level: 'error', event: 'api.start_failed', message: error instanceof Error ? error.message : 'unknown_error' }));
  process.exitCode = 1;
  void closeResources();
});
async function closeResources() {
  const tasks: Promise<unknown>[] = [pool.end()];
  tasks.push(gtfsSearchWorker.close());
  tasks.push(smartCache.close());
  if (realtimeSubscriber) tasks.push(realtimeSubscriber.quit());
  if (realtimeRedis) tasks.push(realtimeRedis.quit());
  await Promise.allSettled(tasks);
}
async function shutdown() {
  clearInterval(navigationExpiryTimer);
  clearInterval(proposalExpiryTimer);
  clearInterval(realtimeHeartbeat);
  eventLoopDelay.disable();
  if (realtimeOutboxTimer) clearInterval(realtimeOutboxTimer);
  if (realtimeOutboxDispatch) await realtimeOutboxDispatch;
  realtimeServer.close();
  if (!server) { await closeResources(); process.exit(0); return; }
  server.close(() => {
    void closeResources().finally(() => process.exit(0));
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
