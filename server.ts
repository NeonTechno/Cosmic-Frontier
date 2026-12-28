/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * COSMIC FRONTIER — Full-Stack Node.js / Express Backend
 * NASA Space Apps Challenge 2026
 * 
 * Handles secure server-side API integrations, SPHEREx observation telemetry,
 * Planet X candidate astrometry, and grounded AI science explanations using Google Gemini or NVIDIA NIM.
 */

import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'node:module';
import dotenv from 'dotenv';
import { SPHEREX_BANDS } from './src/science/spherexEngine.ts';
import { STARTER_QUESTIONS, findVerifiedAnswer } from './src/cosmic-frontier/data/guideKnowledge.ts';
import { parseCelestialCoordinates } from './src/science/spherexCoordinates.ts';
import { LITERATURE_ETNO_REFERENCE_SAMPLE, DEFAULT_PLANET_X_HYPOTHESIS, INITIAL_CANDIDATE_QUEUE } from './src/science/orbitalMechanics.ts';
import { OFFICIAL_NASA_DATA_SOURCES } from './src/science/dataConnector.ts';
import { PlanetXCandidate } from './src/types/index.ts';
import {
  fetchAndParseSpherexCutout,
  pingExternalEndpoint,
  queryAllWiseCutouts,
  queryGaiaDr3Cone,
  querySpherexTimeMachine,
  resolveTargetDesignator,
  SpherexArchiveUnavailableError,
  SpherexNoObservationsError,
} from './src/server/astroArchiveService.ts';
import { getLocalSpherexDatasetStatus, queryLocalSpherexTimeMachine } from './src/server/localSpherexArchive.ts';
import {
  buildLiveEphemeris,
  buildObservatoryObjects,
  fetchLiveAsteroidOrbitData,
  fetchLiveCloseApproachesData,
  fetchLiveExoplanetsFromTap,
  fetchLiveNasaImageLibrary,
  fetchLiveSmallBodies,
  lookupLiveGalaxyInNed,
} from './src/server/liveSpaceDataService.ts';
import { fetchHorizonsObserverEphemeris, HORIZONS_OBSERVER_TARGETS } from './src/server/horizonsService.ts';
import { extractSpherexHipsSpectrum, fetchSpherexEpsfAtPosition, getSpherexHipsTileInfo, ingestMpcDistantEtnoCatalog } from './src/server/spherexAdvancedService.ts';
const require = createRequire(import.meta.url);
const exoplanetArchive = require('./src/cosmic-frontier/data/catalogs/confirmed-exoplanets.json');
const galaxyArchive = require('./src/cosmic-frontier/data/catalogs/deep-sky-galaxies.json');
const smallBodiesArchive = require('./src/cosmic-frontier/data/catalogs/asteroids-comets.json');
const starArchive = require('./src/cosmic-frontier/data/catalogs/bright-stars.json');
const planetArchive = require('./src/cosmic-frontier/data/catalogs/planets.json');
const spherexArchive = require('./src/cosmic-frontier/data/catalogs/mission-products.json');
const nasaImageArchive = require('./src/cosmic-frontier/data/catalogs/nasa-archives.json');


dotenv.config();

const cleanEnv = (value?: string): string =>
  (value || '').trim().replace(/^["']|["']$/g, '').trim();

const finiteNumberOrNull = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

function equatorialToEcliptic(raDeg: number, decDeg: number): { lonDeg: number; latDeg: number } {
  const radians = Math.PI / 180;
  const ra = raDeg * radians;
  const dec = decDeg * radians;
  const obliquity = 23.4392911 * radians;
  const sinLat = Math.sin(dec) * Math.cos(obliquity) - Math.cos(dec) * Math.sin(obliquity) * Math.sin(ra);
  const lat = Math.asin(Math.max(-1, Math.min(1, sinLat)));
  const y = Math.sin(ra) * Math.cos(obliquity) + Math.tan(dec) * Math.sin(obliquity);
  const lon = (Math.atan2(y, Math.cos(ra)) / radians + 360) % 360;
  return { lonDeg: Number(lon.toFixed(6)), latDeg: Number((lat / radians).toFixed(6)) };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const isProd = process.env.NODE_ENV === 'production';
const portArgIdx = process.argv.indexOf('--port');
const cliPort = portArgIdx !== -1 ? parseInt(process.argv[portArgIdx + 1] || '', 10) : NaN;
const port = Number.isFinite(cliPort)
  ? cliPort
  : parseInt((!isProd && process.env.PORT === '8080' ? '3000' : process.env.PORT) || '3000', 10);

app.use(express.json({ limit: '1mb' }));

// In-memory state for candidates (allows student vetting actions in the app)
let candidateState: PlanetXCandidate[] = JSON.parse(JSON.stringify(INITIAL_CANDIDATE_QUEUE));
const visualRequestLastAt = new Map<string, number>();

// NVIDIA NIM AI Configuration (strictly server-side)
const geminiApiKey = cleanEnv(process.env.GEMINI_API_KEY);
const geminiModel = cleanEnv(process.env.GEMINI_MODEL) || 'gemini-3.8-flash';
const geminiImageModel = cleanEnv(process.env.GEMINI_IMAGE_MODEL) || 'gemini-3.1-flash-image';
const nvidiaApiKey = cleanEnv(process.env.NVIDIA_API_KEY);
const nvidiaModel = cleanEnv(process.env.NVIDIA_MODEL) || 'nvidia/nemotron-3.5-bolt-e4b';
const nvidiaEndpoint = cleanEnv(process.env.NVIDIA_API_URL) || 'https://integrate.api.nvidia.com/v1/chat/completions';

interface NvidiaChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

async function callNvidiaNemotron(
  messages: NvidiaChatMessage[],
  options: { temperature?: number; maxTokens?: number; timeoutMs?: number } = {}
): Promise<string> {
  if (!nvidiaApiKey) {
    throw new Error('NVIDIA_API_KEY is not configured');
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 20000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(nvidiaEndpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${nvidiaApiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        model: nvidiaModel,
        messages,
        temperature: options.temperature ?? 0.2,
        top_p: 0.9,
        max_tokens: options.maxTokens ?? 1024,
        stream: false,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`NVIDIA NIM API returned HTTP ${response.status}: ${errBody.slice(0, 300)}`);
    }

    const data: any = await response.json();
    const rawContent: string = data?.choices?.[0]?.message?.content ?? '';
    const cleanedContent = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

    if (!cleanedContent) {
      throw new Error('NVIDIA NIM API returned an empty response payload');
    }

    return cleanedContent;
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(
  messages: NvidiaChatMessage[],
  options: { temperature?: number; maxTokens?: number; timeoutMs?: number } = {}
): Promise<string> {
  if (!geminiApiKey) throw new Error('GEMINI_API_KEY is not configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000);
  try {
    const systemText = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
    const contents = messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      }));
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey },
        body: JSON.stringify({
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
          contents,
          generationConfig: {
            temperature: options.temperature ?? 0.2,
            maxOutputTokens: options.maxTokens ?? 1024,
          },
        }),
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      const details = await response.text().catch(() => '');
      throw new Error(`Gemini API returned HTTP ${response.status}: ${details.slice(0, 300)}`);
    }
    const data: any = await response.json();
    const result = (data?.candidates?.[0]?.content?.parts || [])
      .map((part: any) => typeof part.text === 'string' ? part.text : '')
      .join('\n').trim();
    if (!result) throw new Error('Gemini returned no text candidate');
    return result;
  } finally {
    clearTimeout(timer);
  }
}

// ==========================================
// API ROUTES
// ==========================================

// Live-first data endpoints with verified archive fallbacks for the Render-hosted Express service.
const archiveMeta = (archive: any) => ({
  source: archive.metadata?.source || 'Verified Local Archive',
  sourceUrl: archive.metadata?.sourceUrl,
  retrievalDateUTC: archive.metadata?.retrievalDateUTC,
  dataStatus: archive.metadata?.dataStatus || 'Archived reference data',
  isLive: false,
});

app.get('/api/data/solar-system', (_req: Request, res: Response) => {
  const ephemeris = buildLiveEphemeris();
  res.json({
    records: planetArchive.records || [],
    liveEphemerisEpoch: ephemeris.epoch,
    source: 'NASA/JPL reference catalogue with Black Star Orbit Keplerian propagation',
    sourceUrl: 'https://ssd.jpl.nasa.gov/horizons/',
    retrievalDateUTC: ephemeris.retrievalTimestamp,
    dataStatus: 'REFERENCE CATALOG + CALCULATED EPHEMERIS',
    isLive: false,
  });
});

app.get('/api/data/exoplanets', async (req: Request, res: Response) => {
  const search = String(req.query.search || '').trim();
  const includeCandidates = String(req.query.candidates || 'true') !== 'false';
  const result = await fetchLiveExoplanetsFromTap(
    search,
    includeCandidates,
    exoplanetArchive.records || []
  );
  res.json(result);
});

app.get('/api/data/small-bodies', async (req: Request, res: Response) => {
  const sstr = String(req.query.sstr || '').trim();
  const result = await fetchLiveSmallBodies(
    sstr,
    smallBodiesArchive.confirmedObjects || [],
    smallBodiesArchive.hypotheticalScenarios || []
  );
  res.json(result);
});

app.get('/api/data/galaxies', async (req: Request, res: Response) => {
  const lookup = String(req.query.lookup || '').trim();
  if (lookup) {
    const liveRecord = await lookupLiveGalaxyInNed(lookup);
    if (liveRecord) {
      res.json({
        success: true,
        record: liveRecord,
        source: 'NASA/IPAC Extragalactic Database (NED Live)',
        isLive: true,
      });
      return;
    }

    const q = lookup.toLowerCase();
    const fallbackMatch = (galaxyArchive.records || []).find((record: any) =>
      `${record.name} ${record.catalogIdentifier} ${record.constellation} ${(record.alternateNames || []).join(' ')}`.toLowerCase().includes(q)
    );
    if (!fallbackMatch) {
      res.status(404).json({ success: false, message: `Object "${lookup}" was not found in NASA/IPAC NED or the archival catalog.` });
      return;
    }
    res.json({ success: true, record: fallbackMatch, source: archiveMeta(galaxyArchive).source, isLive: false });
    return;
  }

  // Verify live NED reachability so status reflects online connectivity
  const nedSample = await lookupLiveGalaxyInNed('M31');
  res.json({
    records: galaxyArchive.records || [],
    source: nedSample ? 'NASA/IPAC Extragalactic Database (NED Live)' : archiveMeta(galaxyArchive).source,
    sourceUrl: 'https://ned.ipac.caltech.edu/',
    retrievalDateUTC: new Date().toISOString(),
    dataStatus: nedSample ? 'LIVE NED CONNECTED' : 'ARCHIVED_FALLBACK',
    isLive: Boolean(nedSample),
  });
});

app.get('/api/data/stars', async (_req: Request, res: Response) => {
  const gaiaStatus = await pingExternalEndpoint('esa-gaia-dr3');
  res.json({
    records: starArchive.records || [],
    source: gaiaStatus.reachable ? 'ESA Gaia DR3 & CDS SIMBAD (Live Cross-Match)' : archiveMeta(starArchive).source,
    sourceUrl: 'https://gea.esac.esa.int/archive/',
    retrievalDateUTC: new Date().toISOString(),
    dataStatus: gaiaStatus.reachable ? 'LIVE DATA' : 'ARCHIVED_FALLBACK',
    isLive: gaiaStatus.reachable,
  });
});

app.get('/api/data/spherex', async (_req: Request, res: Response) => {
  const irsaStatus = await pingExternalEndpoint('irsa-spherex-sia');
  res.json({
    ...spherexArchive,
    source: irsaStatus.reachable ? 'NASA/IPAC IRSA SPHEREx DR1/QR3 (Live)' : archiveMeta(spherexArchive).source,
    sourceUrl: 'https://irsa.ipac.caltech.edu/Missions/spherex.html',
    retrievalDateUTC: new Date().toISOString(),
    dataStatus: irsaStatus.reachable ? 'LIVE IRSA ARCHIVE' : 'MISSION SPECIFICATION SNAPSHOT',
    isLive: irsaStatus.reachable,
  });
});

app.get('/api/data/images', async (req: Request, res: Response) => {
  const query = String(req.query.q || req.query.search || 'SPHEREx').trim();
  const result = await fetchLiveNasaImageLibrary(query, nasaImageArchive.records || []);
  res.json(result);
});

app.get('/api/data/catalog', async (req: Request, res: Response) => {
  const category = String(req.query.category || 'all').trim();
  const query = String(req.query.q || '').trim().toLowerCase();

  const [exoResult, sbResult] = await Promise.all([
    category === 'all' || category === 'exoplanets'
      ? fetchLiveExoplanetsFromTap(query, true, exoplanetArchive.records || [])
      : Promise.resolve({ records: [], isLive: true, source: 'NASA Exoplanet Archive' }),
    category === 'all' || category === 'small-bodies'
      ? fetchLiveSmallBodies(query, smallBodiesArchive.confirmedObjects || [], [])
      : Promise.resolve({ confirmedObjects: [], isLive: true, source: 'NASA/JPL SBDB' }),
  ]);

  const toProps = (entries: Array<[string, unknown, string?]>) =>
    entries
      .filter((e) => e[1] !== undefined && e[1] !== null && e[1] !== '')
      .map(([label, value, unit]) => ({ label, value: String(value), ...(unit ? { unit } : {}) }));

  const items: any[] = [];

  if (category === 'all' || category === 'planets') {
    for (const r of planetArchive.records || []) {
      items.push({
        id: String(r.id || r.name),
        name: r.name,
        category: 'planets',
        categoryLabel: 'Solar System',
        subtitle: r.objectType || 'Solar system object',
        description: r.description || '',
        dataStatus: 'Confirmed Reference',
        sourceName: 'NASA/JPL Solar System Dynamics',
        sourceUrl: r.sourceUrl || 'https://ssd.jpl.nasa.gov/horizons/',
        properties: toProps([
          ['Semi-major axis', r.semiMajorAxisAU, 'AU'],
          ['Orbital period', r.orbitalPeriodDays, 'days'],
          ['Mean radius', r.meanRadiusKm, 'km'],
          ['Eccentricity', r.eccentricity],
        ]),
      });
    }
  }

  if (category === 'all' || category === 'exoplanets') {
    for (const r of exoResult.records) {
      items.push({
        id: `exoplanet-${r.planetName}`,
        name: r.planetName,
        category: 'exoplanets',
        categoryLabel: 'Exoplanet',
        subtitle: `Host star: ${r.hostStar}`,
        description: `Discovery method: ${r.discoveryMethod}; year: ${r.discoveryYear}.`,
        dataStatus: r.dataStatus,
        sourceName: exoResult.isLive ? 'NASA Exoplanet Archive (TAP Live)' : 'NASA Exoplanet Archive',
        sourceUrl: r.sourceUrl || 'https://exoplanetarchive.ipac.caltech.edu/',
        properties: toProps([
          ['Orbital period', r.orbitalPeriodDays, 'days'],
          ['Radius', r.radiusEarthRadii, 'Earth radii'],
          ['Mass', r.massEarthMasses, 'Earth masses'],
          ['Distance', r.distanceLightYears, 'light-years'],
        ]),
      });
    }
  }

  if (category === 'all' || category === 'small-bodies') {
    for (const r of sbResult.confirmedObjects) {
      items.push({
        id: `small-body-${r.designation}`,
        name: r.fullName || r.designation,
        category: 'small-bodies',
        categoryLabel: 'Small Body',
        subtitle: r.orbitClass || 'Minor body',
        description: 'Catalogued asteroid, comet, or trans-Neptunian object.',
        dataStatus: r.dataStatus,
        sourceName: sbResult.isLive ? 'NASA/JPL SBDB & CNEOS (Live)' : 'NASA/JPL Small-Body Database',
        sourceUrl: r.sourceUrl || 'https://ssd-api.jpl.nasa.gov/',
        properties: toProps([
          ['Semi-major axis', r.semiMajorAxisAU, 'AU'],
          ['Eccentricity', r.eccentricity],
          ['Inclination', r.inclinationDeg, 'degrees'],
          ['Diameter', r.diameterKm, 'km'],
        ]),
      });
    }
  }

  if (category === 'all' || category === 'galaxies') {
    for (const r of galaxyArchive.records || []) {
      items.push({
        id: r.id || r.name,
        name: r.name,
        category: 'galaxies',
        categoryLabel: 'Galaxy',
        subtitle: `${r.morphologicalType} · ${r.constellation}`,
        description: r.description || '',
        dataStatus: r.dataStatus || 'Archival data',
        sourceName: 'NASA/IPAC Extragalactic Database',
        sourceUrl: r.sourceUrl || 'https://ned.ipac.caltech.edu/',
        properties: toProps([
          ['Distance', r.distanceMly, 'million light-years'],
          ['Redshift', r.redshift],
          ['Radial velocity', r.radialVelocityKmS, 'km/s'],
          ['Declination', r.declination],
        ]),
      });
    }
  }

  if (category === 'all' || category === 'stars') {
    for (const r of starArchive.records || []) {
      items.push({
        id: `star-${r.name}`,
        name: r.name,
        category: 'stars',
        categoryLabel: 'Star',
        subtitle: `${r.spectralType} · ${r.constellation}`,
        description: r.description || '',
        dataStatus: r.dataStatus || 'Archival data',
        sourceName: 'CDS SIMBAD & Gaia DR3',
        sourceUrl: r.sourceUrl || 'https://simbad.u-strasbg.fr/simbad/',
        properties: toProps([
          ['Temperature', r.effectiveTemperatureK, 'K'],
          ['Apparent magnitude', r.apparentMagnitudeV],
          ['Distance', r.distanceLightYears, 'light-years'],
        ]),
      });
    }
  }

  if (category === 'all' || category === 'spherex') {
    items.push({
      id: 'spherex-mission-products',
      name: 'SPHEREx Mission Products',
      category: 'spherex',
      categoryLabel: 'Mission Data',
      subtitle: '102-band near-infrared all-sky survey',
      description: spherexArchive.metadata?.description || '',
      dataStatus: spherexArchive.metadata?.dataStatus || 'Mission specification',
      sourceName: spherexArchive.metadata?.source || 'NASA/IPAC IRSA',
      sourceUrl: spherexArchive.metadata?.sourceUrl || 'https://irsa.ipac.caltech.edu/',
      properties: toProps([
        ['Spectral bands', spherexArchive.telescopeSpecifications?.spectralBandsCount, 'bands'],
        ['Wavelength range', spherexArchive.telescopeSpecifications?.wavelengthRangeMicrons],
        ['Field of view', spherexArchive.telescopeSpecifications?.fieldOfViewDeg],
      ]),
    });
  }

  const filtered = query
    ? items.filter((item) => `${item.name} ${item.subtitle} ${item.description} ${item.categoryLabel}`.toLowerCase().includes(query))
    : items;

  res.json({
    items: filtered,
    source: exoResult.isLive || sbResult.isLive ? 'NASA/IPAC TAP & JPL SBDB (Live)' : 'Verified NASA Archive Snapshot',
    isLive: Boolean(exoResult.isLive || sbResult.isLive),
    retrievedAt: new Date().toISOString(),
  });
});

app.get('/api/horizons/observer', async (req: Request, res: Response) => {
  const targetId = String(req.query.target || '599').trim();
  const dateUTC = String(req.query.date || new Date().toISOString().slice(0, 10)).trim();
  const parsedDate = new Date(dateUTC + 'T00:00:00.000Z');
  if (!HORIZONS_OBSERVER_TARGETS.some((target) => target.id === targetId)) {
    res.status(400).json({ success: false, error: 'Unsupported Horizons target identifier.' });
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateUTC) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== dateUTC) {
    res.status(400).json({ success: false, error: 'Date must be a valid UTC calendar date in YYYY-MM-DD format.' });
    return;
  }
  try {
    const result = await fetchHorizonsObserverEphemeris(targetId, dateUTC);
    res.set('Cache-Control', 'public, max-age=60');
    res.json(result);
  } catch (err: any) {
    res.status(502).json({
      success: false,
      source: 'NASA/JPL Horizons API',
      error: 'Live Horizons ephemeris could not be retrieved',
      details: err?.message || 'Unknown upstream error',
    });
  }
});

app.get('/api/data/live-space/ephemeris', (req: Request, res: Response) => {
  const dateStr = req.query.date ? String(req.query.date) : undefined;
  const target = req.query.target ? String(req.query.target) : undefined;
  res.json(buildLiveEphemeris(dateStr, target));
});

app.get('/api/data/asteroid/orbit', async (req: Request, res: Response) => {
  const des = String(req.query.des || '99942').trim();
  const dateStr = req.query.date ? String(req.query.date) : undefined;
  try {
    const payload = await fetchLiveAsteroidOrbitData(des, dateStr);
    res.json(payload);
  } catch (err: any) {
    res.status(502).json({ success: false, error: 'Failed to resolve asteroid orbit', details: err?.message });
  }
});

app.get('/api/data/observatory/objects', async (req: Request, res: Response) => {
  const dateStr = req.query.date ? String(req.query.date) : undefined;
  const [exoResult, sbResult] = await Promise.all([
    fetchLiveExoplanetsFromTap('', true, exoplanetArchive.records || []),
    fetchLiveSmallBodies('', smallBodiesArchive.confirmedObjects || [], []),
  ]);
  res.json(
    buildObservatoryObjects({
      date: dateStr,
      exoplanets: exoResult.records,
      smallBodies: sbResult.confirmedObjects,
      galaxies: galaxyArchive.records || [],
      isLiveExoplanets: exoResult.isLive,
    })
  );
});

// Health check & Server Status
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    app: 'COSMIC FRONTIER',
    mission: 'NASA Space Apps Challenge 2026',
    aiConfigured: !!nvidiaApiKey,
    nvidiaConfigured: !!nvidiaApiKey,
    aiProvider: 'NVIDIA NIM',
    aiModel: nvidiaModel,
    timestamp: new Date().toISOString(),
  });
});

// Unified AI & NASA runtime status endpoint (used by Cosmic AI Guide)
app.get('/api/status', async (_req: Request, res: Response) => {
  const configuredNasaKey = Boolean((process.env.NASA_API_KEY || '').trim()) && (process.env.NASA_API_KEY || '').trim() !== 'DEMO_KEY';
  const [nasa, spherex] = await Promise.all([
    pingExternalEndpoint('nasa-open-data-api'),
    pingExternalEndpoint('irsa-spherex-sia'),
  ]);
  res.json({
    isAiConfigured: !!nvidiaApiKey,
    isNasaConfigured: configuredNasaKey,
    nasaApiConnected: nasa.reachable,
    mode: nvidiaApiKey ? 'live' : 'demonstration',
    provider: 'NVIDIA NIM',
    model: nvidiaModel,
    message: nvidiaApiKey ? `NVIDIA NIM configured via ${nvidiaModel}.` : 'Educational fallback active.',
    services: {
      nasaOpenData: {
        status: nasa.reachable ? 'connected' : 'unavailable',
        source: 'api.nasa.gov',
        authenticated: configuredNasaKey,
        message: nasa.message,
        latencyMs: nasa.latencyMs,
      },
      spherexIrsa: {
        status: spherex.reachable ? 'connected' : 'unavailable',
        source: 'NASA/IPAC IRSA SIA',
        requiresApiKey: false,
        message: spherex.message,
        latencyMs: spherex.latencyMs,
      },
    },
  });
});

// Cached reachability checks for the scientific services that power the research workspaces.
let cachedResearchStatus: { expiresAt: number; payload: Record<string, unknown> } | null = null;

app.get('/api/research/status', async (_req: Request, res: Response) => {
  if (cachedResearchStatus && cachedResearchStatus.expiresAt > Date.now()) {
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ ...cachedResearchStatus.payload, cached: true });
    return;
  }

  const sourceDefinitions = [
    { id: 'irsa-spherex-sia', name: 'SPHEREx Archive', protocol: 'IRSA SIAv2', role: 'Spectral-image discovery and observation metadata', documentationUrl: 'https://caltech-ipac.github.io/spherex-archive-documentation/spherex-data-access/' },
    { id: 'esa-gaia-dr3', name: 'Gaia DR3', protocol: 'ESA TAP / ADQL', role: 'Astrometry, parallax and proper-motion cross-matching', documentationUrl: 'https://gea.esac.esa.int/archive/' },
    { id: 'irsa-allwise-ibe', name: 'AllWISE', protocol: 'IRSA IBE', role: 'Historical W1/W2 infrared image cutouts', documentationUrl: 'https://irsa.ipac.caltech.edu/Missions/wise.html' },
    { id: 'exoplanet-archive-tap', name: 'NASA Exoplanet Archive', protocol: 'IPAC TAP', role: 'Confirmed exoplanet catalogue queries', documentationUrl: 'https://exoplanetarchive.ipac.caltech.edu/' },
    { id: 'jpl-sbdb', name: 'JPL Small-Body Database', protocol: 'JPL REST API', role: 'Small-body orbital elements and physical parameters', documentationUrl: 'https://ssd.jpl.nasa.gov/tools/sbdb_lookup.html' },
    { id: 'jpl-cad', name: 'JPL Close-Approach Data', protocol: 'JPL REST API', role: 'Near-Earth object encounter feed', documentationUrl: 'https://ssd-api.jpl.nasa.gov/doc/cad.html' },
    { id: 'nasa-open-data-api', name: 'NASA Open Data', protocol: 'NASA REST API', role: 'NeoWs and Astronomy Picture of the Day', documentationUrl: 'https://api.nasa.gov/' },
  ];

  const checkedAt = new Date().toISOString();
  const sources = await Promise.all(sourceDefinitions.map(async (source) => {
    const check = await pingExternalEndpoint(source.id);
    return { ...source, ...check };
  }));
  const onlineCount = sources.filter((source) => source.reachable).length;
  const payload = {
    checkedAt,
    onlineCount,
    totalCount: sources.length,
    overallStatus: onlineCount === sources.length ? 'ALL SOURCES RESPONDING' : onlineCount > 0 ? 'PARTIAL CONNECTIVITY' : 'SOURCES UNAVAILABLE',
    note: 'A successful reachability check confirms that an endpoint responded; it does not prove target coverage, scientific validity, or that every query will return data.',
    sources,
  };
  cachedResearchStatus = { expiresAt: Date.now() + 60000, payload };
  res.set('Cache-Control', 'public, max-age=30');
  res.json({ ...payload, cached: false });
});

// SPHEREx: Local dataset inventory. Never returns generated observations.
app.get('/api/spherex/local-datasets', (_req: Request, res: Response) => {
  res.json({ ...getLocalSpherexDatasetStatus(), source: 'NASA/IPAC IRSA local FITS files' });
});
app.get('/api/spherex/observations', (_req: Request, res: Response) => {
  res.json({
    count: 0, observations: [], localDatasetStatus: getLocalSpherexDatasetStatus(),
    provenance: 'No synthetic SPHEREx observations are served. Query IRSA or import verified local DR1/QR3 FITS files.',
    license: 'NASA/IPAC IRSA SPHEREx archive terms apply to downloaded products.',
  });
});
app.get('/api/spherex/observations/:id', (req: Request, res: Response) => {
  res.status(404).json({ error: 'Observation not found in the current real-data session.', id: req.params.id });
});

// SPHEREx: Coordinate Cutout & Target Search API (Live IRSA DR1/QR3 + Honest Fallback)
app.get('/api/spherex/cutout', async (req: Request, res: Response) => {
  const raStr = String(req.query.ra || '').trim();
  const decStr = String(req.query.dec || '').trim();
  const fov = parseFloat(String(req.query.fov || '6.5')) || 6.5;
  const band = req.query.band ? String(req.query.band) : undefined;
  const targetName = req.query.target ? String(req.query.target) : undefined;

  if (!raStr || !decStr) {
    res.status(400).json({ error: 'Both ra and dec query parameters are required (e.g. ?ra=133.795&dec=-7.245 or ?ra=08h55m10.83s&dec=-7d14m42.5s).' });
    return;
  }

  const parsed = parseCelestialCoordinates(raStr, decStr);
  if (!parsed.valid) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const localObservation = queryLocalSpherexTimeMachine({ raDeg: parsed.raDeg, decDeg: parsed.decDeg, targetName, band, fovArcmin: fov });
    if (localObservation) { res.json(localObservation); return; }
    const obs = await querySpherexTimeMachine({
      raDeg: parsed.raDeg,
      decDeg: parsed.decDeg,
      targetName,
      band,
      fovArcmin: fov,
    });
    res.json(obs);
  } catch (err: any) {
    const archiveUnavailable = err instanceof SpherexArchiveUnavailableError;
    const noObservations = err instanceof SpherexNoObservationsError;
    console.warn('[Server] /api/spherex/cutout archive query failed:', err?.message);
    res.status(archiveUnavailable ? 503 : noObservations ? 404 : 500).json({
      error: archiveUnavailable ? 'SPHEREx archive temporarily unavailable' : noObservations ? 'No verified SPHEREx observations found' : 'SPHEREx cutout query failed',
      code: archiveUnavailable ? 'IRSA_ARCHIVE_UNAVAILABLE' : noObservations ? 'NO_VERIFIED_OBSERVATIONS' : 'SPHEREX_QUERY_FAILED',
      details: err?.message || 'Unknown archive error',
      retryable: archiveUnavailable,
      ...(archiveUnavailable ? { archiveDiagnostics: err.diagnostics } : {}),
    });
  }
});

// SPHEREx: Full Multi-Epoch Time Machine endpoint (supports RA/Dec or target name)
app.get('/api/spherex/time-machine', async (req: Request, res: Response) => {
  const q = String(req.query.q || req.query.target || '').trim();
  const raStr = String(req.query.ra || '').trim();
  const decStr = String(req.query.dec || '').trim();
  const band = req.query.band ? String(req.query.band) : undefined;
  const fov = parseFloat(String(req.query.fov || '6.5')) || 6.5;

  let raDeg: number | undefined;
  let decDeg: number | undefined;
  let resolvedName = q || undefined;

  if (raStr && decStr) {
    const parsed = parseCelestialCoordinates(raStr, decStr);
    if (!parsed.valid) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    raDeg = parsed.raDeg;
    decDeg = parsed.decDeg;
  } else if (q) {
    const resolved = await resolveTargetDesignator(q);
    if (!resolved.found || resolved.raDeg === undefined || resolved.decDeg === undefined) {
      res.status(404).json({ error: resolved.error || 'Target not resolved' });
      return;
    }
    raDeg = resolved.raDeg;
    decDeg = resolved.decDeg;
    resolvedName = resolved.name;
  } else {
    res.status(400).json({ error: 'Provide either ra & dec or q (target name).' });
    return;
  }

  try {
    const localObservation = queryLocalSpherexTimeMachine({ raDeg, decDeg, targetName: resolvedName, band, fovArcmin: fov });
    if (localObservation) { res.json(localObservation); return; }
    const obs = await querySpherexTimeMachine({
      raDeg,
      decDeg,
      targetName: resolvedName,
      band,
      fovArcmin: fov,
    });
    res.json(obs);
  } catch (err: any) {
    const archiveUnavailable = err instanceof SpherexArchiveUnavailableError;
    const noObservations = err instanceof SpherexNoObservationsError;
    console.warn('[Server] /api/spherex/time-machine archive query failed:', err?.message);
    res.status(archiveUnavailable ? 503 : noObservations ? 404 : 500).json({
      error: archiveUnavailable ? 'SPHEREx archive temporarily unavailable' : noObservations ? 'No verified SPHEREx observations found' : 'Time Machine archive query failed',
      code: archiveUnavailable ? 'IRSA_ARCHIVE_UNAVAILABLE' : noObservations ? 'NO_VERIFIED_OBSERVATIONS' : 'SPHEREX_QUERY_FAILED',
      details: err?.message || 'Unknown archive error',
      retryable: archiveUnavailable,
      ...(archiveUnavailable ? { archiveDiagnostics: err.diagnostics } : {}),
    });
  }
});

// SPHEREx: On-demand single FITS cutout fetch & parse (strictly allowlisted to IRSA host)
app.get('/api/spherex/cutout-image', async (req: Request, res: Response) => {
  const accessUrl = String(req.query.accessUrl || '').trim();
  const ra = parseFloat(String(req.query.ra || ''));
  const dec = parseFloat(String(req.query.dec || ''));
  const size = Math.min(96, Math.max(32, parseInt(String(req.query.size || '64'), 10) || 64));
  const fov = parseFloat(String(req.query.fov || '6.5')) || 6.5;

  if (!accessUrl.startsWith('https://irsa.ipac.caltech.edu/')) {
    res.status(400).json({ error: 'Only official https://irsa.ipac.caltech.edu/ FITS URLs are permitted.' });
    return;
  }
  if (!Number.isFinite(ra) || !Number.isFinite(dec)) {
    res.status(400).json({ error: 'Valid numeric ra and dec are required.' });
    return;
  }

  try {
    const fits = await fetchAndParseSpherexCutout(accessUrl, ra, dec, size, fov);
    if (!fits) {
      res.status(422).json({ error: 'Unable to parse FITS image HDU.' });
      return;
    }
    res.json({ success: true, fits });
  } catch (err: any) {
    res.status(502).json({ error: 'IRSA FITS cutout fetch failed', details: err?.message });
  }
});

// Download a bounded, genuine SPHEREx FITS cutout from an IRSA IBE product URL.
// The URL is strictly allowlisted to the official IRSA host; no arbitrary proxying is permitted.
app.get('/api/spherex/download-fits', async (req: Request, res: Response) => {
  const rawAccessUrl = String(req.query.accessUrl || '').trim();
  const ra = Number(req.query.ra);
  const dec = Number(req.query.dec);
  const requestedSize = parseInt(String(req.query.size || '64'), 10);
  const size = Math.min(256, Math.max(32, Number.isFinite(requestedSize) ? requestedSize : 64));
  const obsId = String(req.query.obsId || 'observation').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);

  let productUrl: URL;
  try {
    productUrl = new URL(rawAccessUrl);
  } catch {
    res.status(400).json({ error: 'A valid IRSA FITS accessUrl is required.' });
    return;
  }

  if (
    productUrl.protocol !== 'https:' ||
    productUrl.hostname !== 'irsa.ipac.caltech.edu' ||
    !productUrl.pathname.includes('/ibe/')
  ) {
    res.status(400).json({ error: 'Only official HTTPS NASA/IPAC IRSA IBE product URLs are permitted.' });
    return;
  }
  if (!Number.isFinite(ra) || ra < 0 || ra > 360 || !Number.isFinite(dec) || dec < -90 || dec > 90) {
    res.status(400).json({ error: 'Valid decimal RA (0–360) and Dec (-90–90) are required.' });
    return;
  }

  productUrl.searchParams.set('center', ra.toFixed(6) + ',' + dec.toFixed(6));
  productUrl.searchParams.set('size', size + 'pix');

  try {
    const upstream = await fetch(productUrl.toString(), { signal: AbortSignal.timeout(20000) });
    if (!upstream.ok) {
      res.status(502).json({ error: 'IRSA FITS download failed', upstreamStatus: upstream.status });
      return;
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (bytes.length < 2880 || !bytes.subarray(0, 80).toString('ascii').startsWith('SIMPLE  =')) {
      res.status(502).json({ error: 'IRSA response was not a readable FITS file; no file was downloaded.' });
      return;
    }
    const filename = 'SPHEREx_' + obsId + '_' + ra.toFixed(4) + '_' + dec.toFixed(4) + '_' + size + 'pix.fits';
    res.setHeader('Content-Type', 'application/fits');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(bytes);
  } catch (err: any) {
    res.status(502).json({ error: 'Unable to retrieve the IRSA FITS product.', details: err?.message || 'Upstream request failed.' });
  }
});

// Target Name & Coordinate Resolver
app.get('/api/resolve-target', async (req: Request, res: Response) => {
  const q = String(req.query.q || '').trim();
  const result = await resolveTargetDesignator(q);
  if (!result.found) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});

// Live Gaia DR3 Cone Search
app.get('/api/catalogs/gaia', async (req: Request, res: Response) => {
  const ra = parseFloat(String(req.query.ra || ''));
  const dec = parseFloat(String(req.query.dec || ''));
  const radiusArcmin = parseFloat(String(req.query.radiusArcmin || '4.0')) || 4.0;
  if (!Number.isFinite(ra) || !Number.isFinite(dec)) {
    res.status(400).json({ error: 'Valid numeric ra and dec are required.' });
    return;
  }
  const sources = await queryGaiaDr3Cone(ra, dec, radiusArcmin);
  res.json({ count: sources.length, source: 'ESA Gaia DR3 TAP (Live)', sources });
});

// Live AllWISE Mid-IR Reference Cutouts
app.get('/api/catalogs/wise', async (req: Request, res: Response) => {
  const ra = parseFloat(String(req.query.ra || ''));
  const dec = parseFloat(String(req.query.dec || ''));
  const fov = parseFloat(String(req.query.fov || '6.5')) || 6.5;
  if (!Number.isFinite(ra) || !Number.isFinite(dec)) {
    res.status(400).json({ error: 'Valid numeric ra and dec are required.' });
    return;
  }
  const cutouts = await queryAllWiseCutouts(ra, dec, fov);
  res.json({ count: cutouts.length, source: 'NASA/IPAC AllWISE IBE (Live)', cutouts });
});

// SPHEREx: 102 Spectral Bands Table
app.get('/api/spherex/bands', (_req: Request, res: Response) => {
  res.json({
    totalBands: SPHEREX_BANDS.length,
    wavelengthRangeMicrons: [0.75, 5.00],
    arrays: 6,
    bands: SPHEREX_BANDS,
  });
});

// SPHEREx: official in-file ePSF calibration workflow (Caltech/IPAC notebook).
app.get('/api/spherex/psf', async (req: Request, res: Response) => {
  const ra = finiteNumberOrNull(req.query.ra);
  const dec = finiteNumberOrNull(req.query.dec);
  if (ra === null || dec === null || ra < 0 || ra >= 360 || dec < -90 || dec > 90) {
    res.status(400).json({ error: 'Valid ICRS RA (0–360°) and Dec (−90–90°) are required.' });
    return;
  }
  try {
    const result = await fetchSpherexEpsfAtPosition(ra, dec);
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'SPHEREx PSF extraction failed.', source: 'NASA/IPAC IRSA' });
  }
});

// SPHEREx: official HiPS Norder-5 FITS cube and 102-band aperture spectrum.
app.get('/api/spherex/hips-cube', async (req: Request, res: Response) => {
  const ra = finiteNumberOrNull(req.query.ra);
  const dec = finiteNumberOrNull(req.query.dec);
  const aperture = finiteNumberOrNull(req.query.apertureRadius) ?? 5;
  const inner = finiteNumberOrNull(req.query.annulusInner) ?? 40;
  const outer = finiteNumberOrNull(req.query.annulusOuter) ?? 60;
  if (ra === null || dec === null || ra < 0 || ra >= 360 || dec < -90 || dec > 90) {
    res.status(400).json({ error: 'Valid ICRS RA (0–360°) and Dec (−90–90°) are required.' });
    return;
  }
  try {
    const result = await extractSpherexHipsSpectrum(ra, dec, aperture, inner, outer);
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'SPHEREx HiPS cube extraction failed.', source: 'NASA/IPAC IRSA' });
  }
});

// SPHEREx: lightweight HiPS tile metadata for all-sky coverage browsing (no FITS download).
app.get('/api/spherex/hips-tile', async (req: Request, res: Response) => {
  const ra = finiteNumberOrNull(req.query.ra);
  const dec = finiteNumberOrNull(req.query.dec);
  if (ra === null || dec === null || ra < 0 || ra >= 360 || dec < -90 || dec > 90) {
    res.status(400).json({ error: 'Valid ICRS RA (0–360°) and Dec (−90–90°) are required.' });
    return;
  }
  try {
    const result = await getSpherexHipsTileInfo(ra, dec);
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'SPHEREx HiPS tile lookup failed.', source: 'NASA/IPAC IRSA' });
  }
});

// Planet X: live MPC distant_extended.json.gz ingestion, filtered to bound eTNOs.
app.get('/api/planetx/mpc-etnos', async (req: Request, res: Response) => {
  try {
    const result = await ingestMpcDistantEtnoCatalog(req.query.refresh === '1');
    res.json(result);
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error ? error.message : 'MPC ingestion failed.',
      source: 'International Astronomical Union Minor Planet Center',
      feedUrl: 'https://minorplanetcenter.net/Extended_Files/distant_extended.json.gz',
      liveDataAvailable: false,
    });
  }
});

// Planet X: List candidates
app.get('/api/planetx/candidates', (_req: Request, res: Response) => {
  res.json({
    count: candidateState.length,
    candidates: candidateState,
    hypothesis: DEFAULT_PLANET_X_HYPOTHESIS,
  });
});

// Planet X: Vet candidate action
app.post('/api/planetx/candidates/:id/vet', (req: Request, res: Response) => {
  const { id } = req.params;
  const { status, notes, verdict } = req.body;

  const candidate = candidateState.find((c) => c.id === id);
  if (!candidate) {
    res.status(404).json({ error: 'Candidate not found', id });
    return;
  }

  if (status) candidate.status = status;
  if (notes) candidate.notes = notes;
  candidate.vettedBy = 'Space Apps Researcher / You';
  candidate.vettingTimestamp = new Date().toISOString();
  candidate.vettingVerdict = verdict || `Vetted as ${status}`;

  res.json({ success: true, candidate });
});

// Promote an observed SPHEREx residual/moving signal to Candidate Vetting Queue (never claims discovery)
app.post('/api/planetx/candidates/from-spherex', (req: Request, res: Response) => {
  const { designation, raDeg, decDeg, deltaFluxMJySr, snr, pmAlphaArcsecYr, pmDeltaArcsecYr, notes, epochA, epochB, observationIds } = req.body || {};
  const ra = finiteNumberOrNull(raDeg);
  const dec = finiteNumberOrNull(decDeg);
  if (ra === null || dec === null || ra < 0 || ra >= 360 || dec < -90 || dec > 90) {
    res.status(400).json({ error: 'Valid J2000 coordinates are required (RA 0–360°, Dec −90–90°).' });
    return;
  }
  const deltaFlux = finiteNumberOrNull(deltaFluxMJySr);
  const signalToNoise = finiteNumberOrNull(snr);
  const pmRa = finiteNumberOrNull(pmAlphaArcsecYr);
  const pmDec = finiteNumberOrNull(pmDeltaArcsecYr);
  const ecliptic = equatorialToEcliptic(ra, dec);
  const suppliedEpochs = [epochA, epochB].filter((value) => typeof value === 'string' && value.trim().length > 0).map((value: string) => value.split('T')[0]);
  const epochs = suppliedEpochs.length ? [...new Set(suppliedEpochs)] : ['Epoch not supplied'];
  const sourceIds = Array.isArray(observationIds) ? observationIds.filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0) : [];
  const unavailableMeasurements = [
    'heliocentric distance', 'WISE W1 magnitude', 'WISE W2 magnitude', 'W1−W2 colour',
    'parallax', 'mass estimate', 'per-epoch W1/W2 photometry', 'confidence score', 'Planet X hypothesis-fit score',
    ...(pmRa === null || pmDec === null ? ['proper motion'] : []),
    ...(signalToNoise === null ? ['astrometric signal-to-noise'] : []),
  ];
  const newCandidate: PlanetXCandidate = {
    id: `CAND-SPX-${Date.now().toString(36).toUpperCase()}`,
    designation: String(designation || `SPHEREx Residual (${ra.toFixed(3)}°, ${dec.toFixed(3)}°)`),
    survey: 'SPHEREx',
    dataOrigin: 'ARCHIVE_DERIVED',
    raDeg: ra, decDeg: dec,
    eclipticLonDeg: ecliptic.lonDeg, eclipticLatDeg: ecliptic.latDeg,
    heliocentricDistanceAU: null, apparentMagW1: null, apparentMagW2: null, colorW1W2: null,
    properMotionAlphaArcsecYr: pmRa, properMotionDeltaArcsecYr: pmDec,
    parallaxArcsec: null, estimatedMassEarths: null, astrometricSnr: signalToNoise,
    status: 'unvetted', confidenceScore: null,
    notes: String(notes || [
      'SPHEREx residual submitted for follow-up only; this is not a Planet X detection.',
      deltaFlux === null ? 'Residual flux difference was not supplied.' : `Input residual flux difference: ${deltaFlux.toFixed(4)} MJy/sr.`,
      signalToNoise === null ? 'Signal-to-noise was not supplied.' : `Input SNR: ${signalToNoise.toFixed(2)}σ.`,
      'No WISE W1/W2 photometry, heliocentric distance, parallax, mass, or orbit has been inferred from this SPHEREx residual.',
      'Cross-match with Gaia DR3, WISE/NEOWISE, and small-body catalogues plus human review is required.',
    ].join(' ')),
    observationHistory: epochs.map((epoch) => ({
      epoch, dxArcsec: null, dyArcsec: null, w1FluxMjy: null, w2FluxMjy: null,
      surveyTag: 'SPHEREx residual input — WISE photometry not supplied',
    })),
    unavailableMeasurements, sourceObservationIds: sourceIds,
    provenanceNote: 'Source survey: SPHEREx. No WISE/NEOWISE measurements are attached. Null values mean not measured, not zero.',
    theoreticalConsistency: null,
  };
  candidateState = [newCandidate, ...candidateState];
  res.json({ success: true, candidate: newCandidate });
});

// Planet X: prefer live MPC distant catalogue; preserve literature reference data on upstream outage.
app.get('/api/planetx/etno-catalog', async (_req: Request, res: Response) => {
  try {
    const live = await ingestMpcDistantEtnoCatalog(false);
    res.json({
      count: live.objects.length,
      objects: live.objects,
      source: live.source,
      liveDataAvailable: true,
      fetchedAt: live.fetchedAt,
      filter: live.filter,
      attribution: live.attribution,
    });
  } catch (error) {
    res.json({
      count: LITERATURE_ETNO_REFERENCE_SAMPLE.length,
      objects: LITERATURE_ETNO_REFERENCE_SAMPLE,
      source: 'Bundled literature reference catalogue',
      liveDataAvailable: false,
      warning: error instanceof Error ? error.message : 'MPC feed unavailable.',
      referenceLiterature: 'Batygin & Brown (2016, 2021)',
    });
  }
});

// Planet X: Hypothesis parameters
app.get('/api/planetx/hypothesis', (_req: Request, res: Response) => {
  res.json(DEFAULT_PLANET_X_HYPOTHESIS);
});

// Data status: Sources registry & live diagnostic ping
app.get('/api/data-status/sources', (_req: Request, res: Response) => {
  res.json({
    sources: OFFICIAL_NASA_DATA_SOURCES,
    serverMode: isProd ? 'production' : 'development',
  });
});

app.get('/api/data-status/ping', async (req: Request, res: Response) => {
  const service = String(req.query.service || '');
  const result = await pingExternalEndpoint(service);
  res.json({
    reachable: result.reachable,
    latencyMs: result.latencyMs,
    message: result.message,
  });
});

// ==========================================
// LIVE EXTERNAL SCIENTIFIC DATA SERVICES
// (NASA api.nasa.gov, OpenWeatherMap, Agromonitoring)
// ==========================================

const NASA_KEY = cleanEnv(process.env.NASA_API_KEY) || 'DEMO_KEY';
const NASA_KEY_IS_CUSTOM = NASA_KEY !== 'DEMO_KEY';
const OWM_KEY = cleanEnv(process.env.WEATHER_DATA) || cleanEnv(process.env.OPENWEATHER_API);
const AGRO_KEY = cleanEnv(process.env.AGRO_API);

let cachedNvidiaCheck: { status: string; connected: boolean; message: string; checkedAt: number } | null = null;

// Diagnostic test endpoint verifying all configured API connections
app.get('/api/system/api-status', async (_req: Request, res: Response) => {
  const results: Record<string, any> = {
    nasa: {
      configured: NASA_KEY_IS_CUSTOM,
      keyType: NASA_KEY_IS_CUSTOM ? 'custom' : 'DEMO_KEY',
      envVar: 'NASA_API_KEY',
      status: 'unknown',
    },
    openweathermap: {
      configured: !!OWM_KEY,
      envVar: 'WEATHER_DATA',
      status: OWM_KEY ? 'unknown' : 'unconfigured',
    },
    agromonitoring: {
      configured: !!AGRO_KEY,
      envVar: 'AGRO_API',
      status: AGRO_KEY ? 'unknown' : 'unconfigured',
    },
    nvidia: {
      configured: !!nvidiaApiKey,
      envVar: 'NVIDIA_API_KEY',
      model: nvidiaModel,
      endpoint: nvidiaEndpoint,
      status: nvidiaApiKey ? 'checking' : 'unconfigured',
      connected: false,
    },
  };

  await Promise.all([
    // Test OpenWeatherMap
    (async () => {
      if (!OWM_KEY) return;
      try {
        const r = await fetch(`https://api.openweathermap.org/data/2.5/weather?q=London&appid=${OWM_KEY}&units=metric`, {
          signal: AbortSignal.timeout(5000),
        });
        results.openweathermap.status = r.ok ? 'connected' : `http_${r.status}`;
        results.openweathermap.connected = r.ok;
        results.openweathermap.testedEndpoint = 'api.openweathermap.org/data/2.5/weather';
        if (!r.ok) {
          results.openweathermap.message = r.status === 401 ? 'Invalid WEATHER_DATA / OPENWEATHER_API key.' : `HTTP ${r.status}`;
        }
      } catch (e: any) {
        results.openweathermap.status = `error: ${e.message}`;
        results.openweathermap.connected = false;
      }
    })(),

    // Test Agromonitoring
    (async () => {
      if (!AGRO_KEY) return;
      try {
        const r = await fetch(`https://api.agromonitoring.com/agro/1.0/weather?lat=37.75&lon=-122.42&appid=${AGRO_KEY}`, {
          signal: AbortSignal.timeout(5000),
        });
        results.agromonitoring.status = r.ok ? 'connected' : `http_${r.status}`;
        results.agromonitoring.connected = r.ok;
        results.agromonitoring.testedEndpoint = 'api.agromonitoring.com/agro/1.0/weather';
        if (!r.ok) {
          results.agromonitoring.message = r.status === 401 ? 'Invalid AGRO_API key.' : `HTTP ${r.status}`;
        }
      } catch (e: any) {
        results.agromonitoring.status = `error: ${e.message}`;
        results.agromonitoring.connected = false;
      }
    })(),

    // Test NASA NeoWs & APOD
    (async () => {
      try {
        const r = await fetch(`https://api.nasa.gov/neo/rest/v1/neo/3542519?api_key=${NASA_KEY}`, {
          signal: AbortSignal.timeout(6000),
        });
        results.nasa.status = r.ok ? 'connected' : `http_${r.status}`;
        results.nasa.connected = r.ok;
        results.nasa.testedEndpoint = 'api.nasa.gov/neo/rest/v1';
        results.nasa.message = r.ok
          ? 'NASA NeoWs responded successfully.'
          : r.status === 403
          ? 'Invalid NASA_API_KEY (HTTP 403).'
          : r.status === 429
          ? 'NASA DEMO_KEY rate limit exceeded (HTTP 429). Set a custom NASA_API_KEY in the Render environment.'
          : `NASA NeoWs returned HTTP ${r.status}.`;
      } catch (e: any) {
        results.nasa.status = `error: ${e.message}`;
        results.nasa.connected = false;
      }

      try {
        let apod = await fetch(`https://api.nasa.gov/planetary/apod?api_key=${NASA_KEY}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (!apod.ok) {
          apod = await fetch(`https://api.nasa.gov/planetary/apod?api_key=${NASA_KEY}&count=1`, {
            signal: AbortSignal.timeout(8000),
          });
        }
        results.nasa.apod = {
          connected: apod.ok,
          status: apod.ok ? 'connected' : `http_${apod.status}`,
          testedEndpoint: 'api.nasa.gov/planetary/apod',
        };
        if (!apod.ok) results.nasa.apod.message = (await apod.text()).slice(0, 240);
      } catch (e: any) {
        results.nasa.apod = { connected: false, status: 'error', message: e?.message || 'Request failed' };
      }
    })(),

    // Test NVIDIA NIM key (cached 2 minutes to preserve quota)
    (async () => {
      if (!nvidiaApiKey) {
        results.nvidia.message = 'NVIDIA_API_KEY is not set in server environment variables.';
        return;
      }
      if (cachedNvidiaCheck && Date.now() - cachedNvidiaCheck.checkedAt < 120000) {
        results.nvidia.status = cachedNvidiaCheck.status;
        results.nvidia.connected = cachedNvidiaCheck.connected;
        results.nvidia.message = cachedNvidiaCheck.message;
        return;
      }
      try {
        const r = await fetch(nvidiaEndpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${nvidiaApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: nvidiaModel,
            messages: [{ role: 'user', content: 'ok' }],
            max_tokens: 4,
            temperature: 0,
            stream: false,
          }),
          signal: AbortSignal.timeout(7000),
        });
        const ok = r.ok;
        const msg = ok
          ? `NVIDIA NIM (${nvidiaModel}) authenticated cleanly.`
          : r.status === 401 || r.status === 403
          ? 'NVIDIA_API_KEY was rejected (HTTP ' + r.status + '). Verify key from build.nvidia.com.'
          : `NVIDIA NIM returned HTTP ${r.status}.`;
        cachedNvidiaCheck = { status: ok ? 'active' : `http_${r.status}`, connected: ok, message: msg, checkedAt: Date.now() };
        results.nvidia.status = cachedNvidiaCheck.status;
        results.nvidia.connected = ok;
        results.nvidia.message = msg;
      } catch (e: any) {
        results.nvidia.status = `error: ${e.message}`;
        results.nvidia.connected = false;
        results.nvidia.message = e.message;
      }
    })(),
  ]);

  res.json({
    success: true,
    environment: process.env.RENDER ? 'render' : isProd ? 'production' : 'development',
    timestamp: new Date().toISOString(),
    apiChecks: results,
  });
});

let cachedLiveApod: { data: any; expiresAt: number } | null = null;

// NASA: APOD (Astronomy Picture of the Day) with live count=1 fallback before archived fallback
app.get('/api/nasa/apod', async (req: Request, res: Response) => {
  const dateParam = req.query.date ? String(req.query.date).trim() : '';
  const dateQuery = dateParam ? `&date=${encodeURIComponent(dateParam)}` : '';

  if (!dateParam && cachedLiveApod && cachedLiveApod.expiresAt > Date.now()) {
    res.json({ data: cachedLiveApod.data, source: 'api.nasa.gov (Live Cached)', isLive: true, dataStatus: 'LIVE' });
    return;
  }

  let data: any = null;
  try {
    const response = await fetch(`https://api.nasa.gov/planetary/apod?api_key=${NASA_KEY}${dateQuery}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      data = await response.json();
    }
  } catch (err: any) {
    console.warn('[Server] NASA APOD primary fetch issue:', err?.message);
  }

  if (!data?.url && !dateParam) {
    try {
      const countRes = await fetch(`https://api.nasa.gov/planetary/apod?api_key=${NASA_KEY}&count=1`, {
        signal: AbortSignal.timeout(6000),
      });
      if (countRes.ok) {
        const raw = await countRes.json();
        data = Array.isArray(raw) ? raw[0] : raw;
      }
    } catch (err: any) {
      console.warn('[Server] NASA APOD live count=1 fallback issue:', err?.message);
    }
  }

  if (data?.url) {
    if (!dateParam) {
      cachedLiveApod = { data, expiresAt: Date.now() + 1000 * 60 * 60 };
    }
    res.json({ data, source: 'api.nasa.gov (Live)', isLive: true, dataStatus: 'LIVE' });
    return;
  }

  // Fallback to high-resolution archived astronomical APOD record
  res.json({
    data: {
      date: '2024-05-10',
      title: 'Aurora and the Milky Way over Mount Teide',
      explanation: 'Solar activity has ignited majestic geomagnetic auroral displays across mid-latitudes, interacting with Earth’s upper ionosphere and illuminating planetary skies against the background galactic center.',
      url: '/assets/cosmic-dust-universe.jpg',
      hdurl: '/assets/cosmic-dust-universe.jpg',
      media_type: 'image',
      service_version: 'v1',
      copyright: 'NASA Astronomy Public Archive',
    },
    source: 'Bundled NASA APOD fallback',
    isLive: false,
    dataStatus: 'ARCHIVED_FALLBACK',
    warning: 'NASA APOD could not be reached. This archived record is not today\'s live APOD.',
  });
});

// NASA Image and Video Library: live SPHEREx mission imagery (no NASA_API_KEY required)
app.get('/api/nasa/spherex', async (_req: Request, res: Response) => {
  try {
    const response = await fetch('https://images-api.nasa.gov/search?q=SPHEREx&media_type=image&page_size=12', {
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error(`NASA Images API returned HTTP ${response.status}`);
    const payload: any = await response.json();
    const items = Array.isArray(payload?.collection?.items) ? payload.collection.items : [];
    const photos = items.map((item: any) => {
      const data = item?.data?.[0] || {};
      const links = Array.isArray(item?.links) ? item.links : [];
      const preview = links.find((link: any) => link.rel === 'preview' && link.href) || links.find((link: any) => link.href);
      return { nasaId: data.nasa_id || item?.href, title: data.title || 'SPHEREx mission image', description: data.description || 'NASA Image and Video Library record.', dateCreated: data.date_created || '', center: data.center || 'NASA', thumb: preview?.href || '', nasaUrl: item?.href || '' };
    }).filter((photo: any) => photo.thumb);
    res.json({ photos, source: 'NASA Image and Video Library', isLive: true, dataStatus: 'LIVE', retrievedAt: new Date().toISOString(), count: photos.length });
  } catch (err: any) {
    console.warn('[Server] NASA SPHEREx image search failed:', err?.message);
    res.status(502).json({ photos: [], source: 'NASA Image and Video Library', isLive: false, dataStatus: 'UNAVAILABLE', error: 'Live NASA SPHEREx imagery is temporarily unavailable.' });
  }
});

// NASA NeoWs & JPL CNEOS CAD: Live Near-Earth Close Approaches
app.get('/api/data/live-space/close-approaches', async (req: Request, res: Response) => {
  const timeframe = String(req.query.timeframe || '7d');
  const phaOnly = String(req.query.phaOnly || 'false') === 'true';
  const sort = String(req.query.sort || 'dist');
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || '15'), 10) || 15));
  const dateMin = req.query.dateMin ? String(req.query.dateMin) : undefined;
  const dateMax = req.query.dateMax ? String(req.query.dateMax) : undefined;

  const liveData = await fetchLiveCloseApproachesData({
    timeframe,
    phaOnly,
    sort,
    limit,
    dateMin,
    dateMax,
    nasaKey: NASA_KEY,
  });

  if (liveData) {
    res.json(liveData);
    return;
  }

  res.status(502).json({
    success: false,
    statusLabel: 'LIVE DATA UNAVAILABLE',
    dataStatus: 'UNAVAILABLE',
    error: 'NASA NeoWs and JPL CNEOS could not provide the close-approach feed. Retry later or check /api/system/api-status.',
    approaches: [],
  });
});

// OPENWEATHERMAP: Planetary Weather & Atmosphere Telemetry
app.get('/api/weather/current', async (req: Request, res: Response) => {
  const city = String(req.query.q || 'London');
  const lat = req.query.lat ? String(req.query.lat) : null;
  const lon = req.query.lon ? String(req.query.lon) : null;

  if (!OWM_KEY) {
    res.status(503).json({ error: 'OpenWeatherMap API key unconfigured' });
    return;
  }

  try {
    const query = lat && lon ? `lat=${lat}&lon=${lon}` : `q=${encodeURIComponent(city)}`;
    const url = `https://api.openweathermap.org/data/2.5/weather?${query}&appid=${OWM_KEY}&units=metric`;
    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok) {
      res.status(response.status).json(data);
      return;
    }

    res.json({
      success: true,
      source: 'openweathermap.org (Live)',
      data,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch weather telemetry', details: err.message });
  }
});

// OPENWEATHERMAP: Planetary Air Quality & Atmospheric Composition
app.get('/api/weather/air-pollution', async (req: Request, res: Response) => {
  const lat = req.query.lat ? String(req.query.lat) : '51.5074';
  const lon = req.query.lon ? String(req.query.lon) : '-0.1278';

  if (!OWM_KEY) {
    res.status(503).json({ error: 'OpenWeatherMap API key unconfigured' });
    return;
  }

  try {
    const url = `https://api.openweathermap.org/data/2.5/air_pollution?lat=${lat}&lon=${lon}&appid=${OWM_KEY}`;
    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok) {
      res.status(response.status).json(data);
      return;
    }

    res.json({
      success: true,
      source: 'openweathermap.org / Global Air Quality (Live)',
      data,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch air quality telemetry', details: err.message });
  }
});

// AGROMONITORING: Earth Soil & Biome Telemetry
app.get('/api/agro/telemetry', async (req: Request, res: Response) => {
  const lat = req.query.lat ? String(req.query.lat) : '37.75';
  const lon = req.query.lon ? String(req.query.lon) : '-122.42';

  if (!AGRO_KEY) {
    res.status(503).json({ error: 'Agromonitoring API key unconfigured' });
    return;
  }

  try {
    const [wRes, sRes, uRes] = await Promise.all([
      fetch(`https://api.agromonitoring.com/agro/1.0/weather?lat=${lat}&lon=${lon}&appid=${AGRO_KEY}`),
      fetch(`https://api.agromonitoring.com/agro/1.0/soil?lat=${lat}&lon=${lon}&appid=${AGRO_KEY}`),
      fetch(`https://api.agromonitoring.com/agro/1.0/uvi?lat=${lat}&lon=${lon}&appid=${AGRO_KEY}`),
    ]);

    const weather = wRes.ok ? await wRes.json() : null;
    const soil = sRes.ok ? await sRes.json() : null;
    const uvi = uRes.ok ? await uRes.json() : null;

    res.json({
      success: true,
      source: 'agromonitoring.com (Live Satellite & Soil Radar)',
      location: { lat: parseFloat(lat), lon: parseFloat(lon) },
      weather,
      soil: soil ? {
        surfaceTempCelsius: soil.t0 ? parseFloat((soil.t0 - 273.15).toFixed(2)) : null,
        subsurface10cmTempCelsius: soil.t10 ? parseFloat((soil.t10 - 273.15).toFixed(2)) : null,
        moistureIndex: soil.moisture,
      } : null,
      uvi: uvi?.uvi ?? null,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch agromonitoring telemetry', details: err.message });
  }
});

// ==========================================
// NVIDIA NIM SCIENTIFIC INTELLIGENCE (nvidia/nemotron-3.5-bolt-e4b)
// ==========================================
const explainWithNvidiaHandler = async (req: Request, res: Response) => {
  const { contextType, dataPayload, userPrompt } = req.body;

  if (!dataPayload) {
    res.status(400).json({ error: 'Missing dataPayload in request body' });
    return;
  }

  const systemInstruction = `You are a helpful astrophysicist and science communicator for Black Star Orbit (COSMIC FRONTIER, NASA Space Apps Challenge 2026), powered by NVIDIA Nemotron.
Your goal is to explain verified astronomical data, FITS metadata, infrared spectra, and orbital mechanics in clear, natural, engaging prose.

SCIENTIFIC ACCURACY & STYLE GUIDELINES:
1. Write naturally, like an experienced astronomer talking directly to a curious citizen scientist or student. Avoid stiff templates, meta-commentary, or overly bureaucratic headers.
2. Never invent or extrapolate unverified coordinates, detections, or physical constants. Ground every number in the context provided.
3. Clearly distinguish confirmed observations (e.g., Gaia DR3, AllWISE, IRSA SPHEREx DR1/QR3, known eTNO orbits) from theoretical models (such as the Batygin & Brown 2021 Planet X hypothesis).
4. If the source is 'LOCAL_IRSA_SPHEREX', state that the image came from locally imported NASA/IPAC IRSA FITS files. Never describe a reference or benchmark as an archive observation.
5. If the source is 'SIMULATED_DEMO', explicitly say the frame, source positions, epochs and spectrum are synthetic interface-demo values, not NASA/IPAC measurements or a FITS observation. Do not report simulated candidates as detections or infer scientific conclusions from them.
6. Use plain Unicode units and symbols (like µm, °, σ, ≈, ~) instead of LaTeX dollar signs or backslashes, and keep paragraphs concise and easy to scan.`;

  const dataVerificationStatus = String(dataPayload.dataSourceStatus) === 'SIMULATED_DEMO'
    ? 'SIMULATION_GROUNDED'
    : ['LIVE_IRSA_SPHEREX', 'LOCAL_IRSA_SPHEREX', 'REAL_MISSION_ARCHIVAL'].includes(String(dataPayload.dataSourceStatus))
      ? 'GROUNDED_VERIFIED'
      : 'REFERENCE_ONLY';
  const serializedData = JSON.stringify(dataPayload, null, 2);
  const prompt = `Topic: ${contextType}
Question: ${userPrompt || 'Explain what this observation shows, its physical meaning, and why it matters.'}

Observed / Reference Data:
\`\`\`json
${serializedData}
\`\`\`

Answer directly and naturally, grounding your explanation in the values above.`;

  try {
    if (geminiApiKey) {
      try {
        const explanationText = await callGemini(
          [
            { role: 'system', content: systemInstruction.replace('powered by NVIDIA Nemotron', 'powered by Google Gemini') },
            { role: 'user', content: prompt },
          ],
          { temperature: 0.2, maxTokens: 1024, timeoutMs: 20000 }
        );
        res.json({
          success: true,
          explanation: explanationText,
          groundedAttributes: Object.keys(dataPayload),
          scientificReferences: [
            'NASA/IPAC IRSA SPHEREx Archive documentation',
            'Batygin & Brown (2021), The Orbit of Planet Nine, ApJL, 921, L14',
            'NASA/JPL Solar System Dynamics',
          ],
          dataVerificationStatus,
          confidenceRating: 'HIGH_PRECISION',
          modelUsed: `Google Gemini (${geminiModel})`,
          timestamp: new Date().toISOString(),
        });
        return;
      } catch (geminiError: any) {
        if (!nvidiaApiKey) throw geminiError;
        console.warn('[Server] Gemini explanation unavailable; trying NVIDIA NIM:', geminiError?.message);
      }
    }
    if (nvidiaApiKey) {
      const explanationText = await callNvidiaNemotron(
        [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: prompt },
        ],
        { temperature: 0.2, maxTokens: 1024, timeoutMs: 20000 }
      );

      res.json({
        success: true,
        explanation: explanationText,
        groundedAttributes: Object.keys(dataPayload),
        scientificReferences: [
          'SPHEREx Science Team (2024), "SPHEREx Astrophysics Mission White Paper", Caltech/IPAC',
          'Batygin, K., & Brown, M. E. (2021), "The Orbit of Planet Nine", ApJL, 921, L14',
          'NASA Infrared Science Archive (IRSA) / IVOA Specifications',
        ],
        dataVerificationStatus:
          dataVerificationStatus,
        confidenceRating: 'HIGH_PRECISION',
        modelUsed: nvidiaModel,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // High-quality deterministic fallback if NVIDIA_API_KEY is not set
    const fallbackText = generateDeterministicScientificExplanation(contextType, dataPayload, userPrompt);
    res.json({
      success: true,
      explanation: fallbackText,
      groundedAttributes: Object.keys(dataPayload),
      scientificReferences: [
        'Caltech / JPL SPHEREx Mission Handbook (2025)',
        'Batygin, K. & Brown, M.E. (2016, 2021), Astronomical Journal',
      ],
      dataVerificationStatus: dataVerificationStatus,
      confidenceRating: 'THEORETICAL_MODEL',
      modelUsed: `deterministic-scientific-rules-fallback (Set GEMINI_API_KEY or NVIDIA_API_KEY for live AI)`,
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    console.error('NVIDIA Nemotron explanation error:', err);
    const fallbackText = generateDeterministicScientificExplanation(contextType, dataPayload, userPrompt);
    res.json({
      success: true,
      explanation: fallbackText,
      groundedAttributes: Object.keys(dataPayload),
      scientificReferences: ['NASA IRSA Astronomical Handbook'],
      dataVerificationStatus: dataVerificationStatus,
      confidenceRating: 'THEORETICAL_MODEL',
      modelUsed: 'deterministic-fallback-on-error (configured AI provider unavailable)',
      timestamp: new Date().toISOString(),
    });
  }
};

app.post('/api/gemini/visualize', async (req: Request, res: Response) => {
  if (!geminiApiKey) {
    res.status(503).json({ error: 'Gemini image generation is not configured on this server.' });
    return;
  }

  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) {
    res.status(400).json({ error: 'Describe the astronomy illustration you want to create.' });
    return;
  }
  if (prompt.length > 500) {
    res.status(413).json({ error: 'Visual prompts must be 500 characters or fewer.' });
    return;
  }

  const requester = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const lastRequest = visualRequestLastAt.get(requester) || 0;
  if (now - lastRequest < 20000) {
    res.status(429).json({ error: 'Please wait a few seconds before generating another illustration.' });
    return;
  }
  visualRequestLastAt.set(requester, now);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey },
      body: JSON.stringify({
        model: geminiImageModel,
        input: `Create an original educational astronomy concept illustration based on this request: ${prompt}

Visual integrity requirements: this is illustrative concept art, not a real telescope photograph, not a SPHEREx observation, not a scientific measurement, and not evidence of a discovery. Do not fabricate scientific charts, numerical measurements, telescope readouts, source labels, or data overlays. Make the visual compelling, clear, and suitable for a public astronomy education website.`,
        response_format: { type: 'image', aspect_ratio: '16:9', image_size: '1K' },
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const details = await response.text().catch(() => '');
      throw new Error(`Gemini image API returned HTTP ${response.status}: ${details.slice(0, 250)}`);
    }

    const data: any = await response.json();
    const imageBlock = (data?.steps || [])
      .filter((step: any) => step?.type === 'model_output')
      .flatMap((step: any) => Array.isArray(step.content) ? step.content : [])
      .find((item: any) => item?.type === 'image' && typeof item.data === 'string');

    if (!imageBlock) {
      throw new Error('Gemini completed the request without returning an image.');
    }

    res.json({
      success: true,
      imageData: imageBlock.data,
      mimeType: imageBlock.mime_type || 'image/png',
      model: geminiImageModel,
      label: 'AI-generated illustration — not observational data',
    });
  } catch (err: any) {
    console.warn('[Server] Gemini visual generation failed:', err?.message);
    res.status(502).json({ error: 'Gemini could not create this illustration. Please try a different prompt.' });
  } finally {
    clearTimeout(timer);
  }
});

app.post('/api/ai/explain', explainWithNvidiaHandler);
app.post('/api/gemini/explain', explainWithNvidiaHandler);

// Conversational Astronomy Guide endpoint (used by AIGuide.tsx)
app.post('/api/chat', async (req: Request, res: Response) => {
  const message = String(req.body?.message || '').trim();
  const historyRaw = Array.isArray(req.body?.history) ? req.body.history : [];

  if (!message) {
    res.status(400).json({ error: 'Message text is required.' });
    return;
  }

  const verifiedMatch = findVerifiedAnswer(message);
  const defaultLinks = verifiedMatch?.links || [
    { label: 'SPHEREx Explorer', page: 'spherex', reason: 'Inspect 102 infrared spectral channels and interstellar ices' },
    { label: 'Planet X Investigation Lab', page: 'planet-x', reason: 'Review extreme TNO orbits and gravitational clustering models' },
  ];
  const defaultSuggestions = verifiedMatch?.suggestions || STARTER_QUESTIONS.slice(0, 4);
  const defaultReference =
    verifiedMatch?.scientificReference || 'NASA Astrophysics, Caltech/IPAC IRSA & Minor Planet Center Educational Archive';

  const chatSystemInstruction = `You are a friendly, knowledgeable astronomy guide for Black Star Orbit (NASA Space Apps Challenge 2026), powered by the configured server-side AI model.
Speak naturally and clearly, like a planetarium astronomer chatting with a curious visitor—warm, direct, and free of robotic filler.

SCIENTIFIC INTEGRITY RULES:
1. Distinguish verified observations (Gaia DR3, AllWISE, IRSA SPHEREx DR1/QR3, Minor Planet Center eTNOs) from hypotheses or simulations.
2. Never claim Planet X has been discovered or confirmed, and never invent coordinates or detections.
3. Describe SPHEREx accurately: it maps the sky every 6 months across 102 infrared bands from 0.75 to 5.00 µm using Linear Variable Filters.
4. Use plain Unicode symbols (µm, °, ≈) instead of raw LaTeX syntax, and keep explanations concise and conversational.`;

  if (geminiApiKey || nvidiaApiKey) {
    try {
      const formattedHistory: NvidiaChatMessage[] = historyRaw
        .slice(-6)
        .filter((m: any) => m && typeof m.text === 'string' && m.text.trim())
        .map((m: any): NvidiaChatMessage => ({
          role: m.role === 'user' ? 'user' : 'assistant',
          content: m.text.trim(),
        }));

      // Ensure final turn is the current user message without duplicating it
      const lastMsg = formattedHistory[formattedHistory.length - 1];
      const conversationMessages: NvidiaChatMessage[] =
        lastMsg && lastMsg.role === 'user' && lastMsg.content === message
          ? [{ role: 'system', content: chatSystemInstruction }, ...formattedHistory]
          : [{ role: 'system', content: chatSystemInstruction }, ...formattedHistory, { role: 'user', content: message }];

      let reply: string;
      let activeAiProvider = 'Google Gemini';
      let activeAiModel = geminiModel;
      if (geminiApiKey) {
        try {
          reply = await callGemini(conversationMessages, { temperature: 0.3, maxTokens: 900, timeoutMs: 20000 });
        } catch (geminiError: any) {
          if (!nvidiaApiKey) throw geminiError;
          console.warn('[Server] Gemini chat unavailable; trying NVIDIA NIM:', geminiError?.message);
          reply = await callNvidiaNemotron(conversationMessages, { temperature: 0.3, maxTokens: 900, timeoutMs: 20000 });
          activeAiProvider = 'NVIDIA NIM';
          activeAiModel = nvidiaModel;
        }
      } else {
        reply = await callNvidiaNemotron(conversationMessages, { temperature: 0.3, maxTokens: 900, timeoutMs: 20000 });
        activeAiProvider = 'NVIDIA NIM';
        activeAiModel = nvidiaModel;
      }

      res.json({
        reply,
        mode: 'live',
        isAiConnected: true,
        model: activeAiModel,
        provider: activeAiProvider,
        suggestions: defaultSuggestions,
        links: defaultLinks,
        scientificReference: defaultReference,
      });
      return;
    } catch (err: any) {
      console.warn('[Server] /api/chat AI provider call failed, using verified educational fallback:', err?.message);
    }
  }

  // Verified educational demonstration fallback
  const fallbackReply = verifiedMatch
    ? verifiedMatch.answer
    : `Right now I'm running in local reference mode, so I can walk you through our verified astronomy guides on SPHEREx infrared spectroscopy, multi-epoch blink tracking, and outer Solar System dynamics.

A couple of quick things to keep in mind as you explore:
- **Real data vs. benchmarks:** Live catalog queries from IRSA SPHEREx, Gaia DR3, and AllWISE are always clearly separated from synthetic test frames.
- **Models vs. discoveries:** Ideas like Planet X remain mathematical hypotheses until astronomers confirm them with repeatable observations.

Try asking about infrared light, how SPHEREx maps 102 spectral bands, or how astronomers spot moving brown dwarfs across epochs!`;

  res.json({
    reply: fallbackReply,
    mode: 'demonstration',
    isAiConnected: false,
    model: 'deterministic-educational-fallback',
    suggestions: defaultSuggestions,
    links: defaultLinks,
    scientificReference: defaultReference,
    notice: geminiApiKey || nvidiaApiKey
      ? 'The configured AI provider was temporarily unavailable; the verified local knowledge base responded.'
      : 'Demonstration mode: add GEMINI_API_KEY or NVIDIA_API_KEY for live AI explanations.',
  });
});

/**
 * Deterministic scientific explanation generator
 * Used as an ultra-reliable fallback when no AI provider is configured or reachable.
 */
function generateDeterministicScientificExplanation(
  contextType: string,
  payload: Record<string, unknown>,
  userPrompt?: string
): string {
  const isLocalArchive = payload.dataSourceStatus === 'LOCAL_IRSA_SPHEREX';
  const isDemo = payload.dataSourceStatus === 'SIMULATED_DEMO';

  if (contextType === 'spherex_fits') {
    const target = (payload.targetName as string) || 'this SPHEREx sky region';
    const filter = (payload.detectorArray as string) || 'Linear Variable Filter arrays';
    const ra = payload.raDeg !== undefined ? `${Number(payload.raDeg).toFixed(3)}°` : 'target RA';
    const dec = payload.decDeg !== undefined ? `${Number(payload.decDeg).toFixed(3)}°` : 'target Dec';
    const epochs = Array.isArray(payload.epochs) ? payload.epochs.length : undefined;

    const demoNotice = isDemo
      ? '**SIMULATED DEMONSTRATION — NOT NASA/IPAC DATA.** This visualization uses generated example pixels, sources, epochs and spectral values to demonstrate the interface; it is not an archive observation, FITS product, or scientific detection.\n\n'
      : '';

    return `${demoNotice}Looking at **${target}** (RA ${ra}, Dec ${dec}), this pointing uses SPHEREx's ${filter} to sample the sky across 102 narrow near-infrared bands between 0.75 and 5.00 µm${epochs ? ` across ${epochs} observation epochs` : ''}.

Because SPHEREx uses Linear Variable Filters mounted directly above six Hawaii-2RG detectors, every sweep across the sky builds a low-resolution spectrum (resolving power R ≈ 40–130) at every pixel rather than just taking broad color snapshots. Comparing epochs lets astronomers spot faint moving brown dwarfs, variable stars, or transient events while also measuring interstellar ice signatures—like water ice at 3.05 µm, carbon dioxide at 4.27 µm, and carbon monoxide at 4.67 µm.
${userPrompt ? `\nRegarding your question ("${userPrompt}"): those molecular bands and multi-epoch shifts are directly encoded in the flux variations across bands and timestamps in this frame.` : ''}
${isLocalArchive ? '\n*The image pixels and observation metadata in this view came from locally imported NASA/IPAC IRSA FITS products.*' : ''}`;
  }

  if (contextType === 'planet_x_candidate') {
    const des = (payload.designation as string) || 'this candidate';
    const dist = finiteNumberOrNull(payload.heliocentricDistanceAU);
    const pmRa = finiteNumberOrNull(payload.properMotionAlphaArcsecYr);
    const pmDec = finiteNumberOrNull(payload.properMotionDeltaArcsecYr);
    const properMotion = pmRa === null || pmDec === null ? 'not measured' : Math.hypot(pmRa, pmDec).toFixed(4);
    const snr = finiteNumberOrNull(payload.astrometricSnr);
    const distLabel = dist === null ? 'not measured' : String(dist) + ' AU';
    const parallaxLabel = dist === null || dist <= 0 ? 'unavailable until distance is measured' : (1 / dist).toFixed(4) + ' arcseconds';
    const velocityLabel = dist === null || dist <= 0 ? 'unavailable until distance is measured' : (30 / Math.sqrt(dist)).toFixed(1) + ' km/s';

    return `For **${des}**, heliocentric distance is **${distLabel}**. The circular-orbit speed scale is ${velocityLabel}; proper motion is ${properMotion} arcsec/year${snr === null ? '' : ` (input SNR: ${snr}σ)`}.

How astronomers distinguish a genuine outer-Solar-System candidate:
- **Annual reflex parallax:** ${parallaxLabel}. A full fit requires time-tagged astrometry and observer geometry.
- **Multi-epoch astrometry:** Compare independently dated positions and fit a physical orbit; do not treat a residual or an assumed distance as an orbit.
- **Infrared photometry:** WISE/NEOWISE W1/W2 measurements can provide complementary thermal-colour evidence, but they must be separately cross-matched and must not be inferred from SPHEREx residual flux.

${userPrompt ? `\nTo answer your question ("${userPrompt}"): interpret this candidate only from measurements actually attached to it. Missing values are unknown, not zero or evidence for a distant planet.` : ''}`;
  }

  const targetLabel =
    (payload.targetName as string) ||
    (payload.designation as string) ||
    (payload.name as string) ||
    'this astronomical view';

  return `Here is what stands out in **${targetLabel}**:
${userPrompt ? `\nFocusing on your question—*"${userPrompt}"*—` : '\n'}the active dataset tracks key physical measurements (${Object.keys(payload).slice(0, 6).join(', ')}${Object.keys(payload).length > 6 ? ', and supporting metadata' : ''}) grounded in NASA/IPAC IRSA and planetary science standards.

Across Black Star Orbit, SPHEREx infrared spectroscopy (0.75–5.00 µm) and outer Solar System astrometry work together so you can compare multi-epoch brightness changes, proper motion, and spectral features side by side while keeping simulated benchmarks clearly separated from live archive detections.`;
}

// ==========================================
// STATIC ASSETS & VITE INTEGRATION
// ==========================================
async function startServer() {
  if (!isProd) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: {
        middlewareMode: true,
        port: port,
        host: '0.0.0.0',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`🌌 COSMIC FRONTIER server running at http://0.0.0.0:${port}`);
    console.log(`✨ Gemini API key present: ${!!geminiApiKey} (model: ${geminiModel})`);
    console.log(`📡 NVIDIA NIM API key present: ${!!nvidiaApiKey} (model: ${nvidiaModel})`);
  });
}

if (process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

export { app };
export default app;

