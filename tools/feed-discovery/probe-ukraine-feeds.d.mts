import type { CatalogEntry } from '../../server/mobility/ukraineCatalog.ts';

export type GtfsProbeCandidate = Pick<CatalogEntry, 'name' | 'city' | 'feedUrl' | 'license' | 'access' | 'sourceRef'>;
export interface GtfsProbeResult {
  name: string;
  city: string;
  feedUrl: string;
  license?: string;
  access: CatalogEntry['access'];
  sourceRef: string;
  checkedAt: string;
  status: string;
  verdict: string;
  commercialUseApproved: false;
  datedServiceEvaluated: false;
  reasons: string[];
  httpStatus?: number;
  bytes?: number;
  sha256?: string;
  files?: number;
  missingFiles?: string[];
  stops?: number;
  routes?: number;
  trips?: number;
  stopTimeRows?: number;
  routeTypes?: string[];
  serviceWindow?: { firstStart: string; lastEnd: string; windows: number } | null;
  calendarWindowCoversProbeDate?: boolean;
  calendarWindowCoversNextSevenDays?: boolean;
  feedPublisher?: string | null;
}
export function catalogGtfsCandidates(): GtfsProbeCandidate[];
export function probeGtfsCandidate(candidate: GtfsProbeCandidate, options?: {
  probeDate?: string;
  fetchImpl?: typeof fetch;
}): Promise<GtfsProbeResult>;
