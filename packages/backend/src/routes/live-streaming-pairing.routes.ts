import { Router, json, type Request, type Response, type ErrorRequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { parseQueryResponse } from '@ts6/common';
import type { PrismaClient } from '../../generated/prisma/index.js';
import type { EventBridge } from '../bot-engine/event-bridge.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';
import { resolveMediaIdentity } from '../voice/media-listeners.js';
import { DevicePairing, type DeviceBinding } from '../live-streaming/device-pairing.js';
import { registerDevice, loadDevice, type RegisteredDevice } from '../live-streaming/device-store.js';
import { createHash, createPublicKey, randomBytes, verify, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP as firewallIsIP } from 'node:net';
import { readFileSync as firewallReadFile } from 'node:fs';
import { IngressBitrate, ingressLimitKbps } from '../live-streaming/ingress-bitrate.js';
import { writeFileSync, renameSync } from 'node:fs';
import { addressRateKey } from '../utils/client-address.js';
import { authenticateProxyIp } from '../live-streaming/proxy-auth.js';
import { BoundedRateLimitStore } from '../utils/rate-windows.js';

function configuredPublicOrigin(): string {
  const raw = process.env.TS6_LIVE_PUBLIC_URL?.trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (
      url.protocol !== 'https:' ||
      url.username || url.password ||
      url.search || url.hash ||
      url.pathname !== '/'
    ) return '';
    return url.origin;
  } catch {
    return '';
  }
}

function allowedGroupIds(): number[] {
  const raw = process.env.TS6_LIVE_ALLOWED_GROUP_IDS ?? '';
  if (!/^\d+(,\d+)*$/.test(raw)) return [];
  const ids = raw.split(',').map(Number);
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) return [];
  return [...new Set(ids)];
}

function hasAllowedGroup(groups: number[]): boolean {
  const allowed = allowedGroupIds();
  return allowed.length > 0 &&
    groups.some(id => allowed.includes(id));
}

const PUBLIC = configuredPublicOrigin();
const BASE = '/api/live-streaming';
const pairing = new DevicePairing();
const cooldowns = new Map<string, number>();
let globalWindow = 0;
let globalCount = 0;
export const ts6LivePairingRoutes: Router = Router();

function scope() {
  const configId = Number(process.env.TS6_LIVE_SERVER_CONFIG_ID);
  const sid = Number(process.env.TS6_LIVE_VIRTUAL_SERVER_ID);
  const raw = process.env.TS6_LIVE_ALLOWED_BOT_IDS ?? '';
  if (
    !Number.isSafeInteger(configId) || configId < 1 ||
    !Number.isSafeInteger(sid) || sid < 1 ||
    allowedGroupIds().length === 0 ||
    !PUBLIC || configuredPublicOrigin() !== PUBLIC ||
    !/^\d+(,\d+)*$/.test(raw)
  ) return null;
  const ids = [...new Set(raw.split(',').map(Number))];
  if (ids.some(id => !Number.isSafeInteger(id) || id <= 0)) return null;
  return { configId, sid, ids };
}

function liveEnabled(): boolean {
  const apiSecret = process.env.TS6_LIVE_INGEST_API_PASS ?? '';
  const callbackSecret = process.env.TS6_LIVE_INGEST_CALLBACK_SECRET ?? '';

  return process.env.TS6_LIVE_ENABLED === '1' &&
    scope() !== null &&
    /^[a-f0-9]{64}$/.test(apiSecret) &&
    /^[a-f0-9]{64}$/.test(callbackSecret) &&
    apiSecret !== callbackSecret;
}

function services(req: Request) {
  const cfg = scope();
  const bridge = req.app.locals.eventBridge as EventBridge | undefined;
  const manager = req.app.locals.voiceBotManager as VoiceBotManager | undefined;
  const prisma = req.app.locals.prisma as PrismaClient | undefined;
  if (!cfg || !bridge || !manager || !prisma) throw new Error('Unavailable');
  const query = (cmd: string) => bridge.executeLiveQuery(cfg.configId, cfg.sid, cmd);
  return { cfg, bridge, manager, prisma, query };
}
function entries(raw: string): Record<string,string>[] {
  return raw.split(/\r?\n/).flatMap(line => {
    if (line.startsWith('error ')) {
      if (!/^error id=0(?:\s|$)/.test(line)) throw new Error('Query failed');
      return [];
    }
    return line.trim() ? parseQueryResponse(line.trim()) : [];
  });
}
async function managedBots(s: ReturnType<typeof services>) {
  const rows = await s.prisma.musicBot.findMany({
    where: { serverConfigId: s.cfg.configId, virtualServerId: s.cfg.sid }, select: { id: true },
  });
  return rows.map(row => ({ id: row.id, bot: s.manager.getBot(row.id) }));
}
async function checkBinding(s: ReturnType<typeof services>, b: DeviceBinding) {
  if (b.serverConfigId !== s.cfg.configId || b.virtualServerId !== s.cfg.sid) return false;
  const bots = await managedBots(s);
  if (bots.some(x => x.bot?.ts3ClientId === b.clid)) return false;
  const identity = await resolveMediaIdentity(s.query, b.clid, b.uid);
  return !!identity && identity.channelId === b.channelId && hasAllowedGroup(identity.serverGroupIds);
}
function claimNotice(uid: string): boolean {
  const now = Date.now();
  for (const [k,v] of cooldowns) if (v <= now) cooldowns.delete(k);
  if (now >= globalWindow) { globalWindow = now + 60_000; globalCount = 0; }
  if (globalCount >= 20 || cooldowns.size >= 256 || cooldowns.has(uid)) return false;
  cooldowns.set(uid, now + 60_000); globalCount++; return true;
}
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const fail = (res: Response, reason='unspecified') => {
  const route=res.req.path;
  if (route==='/reservation/challenge' || route==='/reservation/execute') {
    // The fallback source location contains only a line/column number, never request data.
    const caller=(new Error().stack??'').split('\n').slice(2).find(line=>line.includes('live-streaming-pairing.routes'))??'';
    const location=caller.match(/:(\d+):(\d+)\)?$/);
    console.warn('[TS6Live] AUTH_V16F HTTP403 route='+route+' reason='+reason+' source='+(location?location[1]+':'+location[2]:'unknown'));
  }
  return res.status(403).json({ error: 'Pairing not available or denied' });
};
// TS6_LIVE_QUERY_RECOVERY_V17
class LiveQueryUnavailableError extends Error {
  constructor() {
    super('TeamSpeak query temporarily unavailable');
    this.name = 'LiveQueryUnavailableError';
  }
}

const endpoint = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) => { void fn(req,res).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof LiveQueryUnavailableError) {
      console.warn('[TS6Live] AUTH_V17 HTTP503 reason=query_unavailable');
      res.setHeader('Retry-After','2');
      res.status(503).json({error:'TeamSpeak query temporarily unavailable'});
      return;
    }
    fail(res,'endpoint_exception');
  }); };

ts6LivePairingRoutes.post('/ingest/:secret', json({limit:'8kb'}), (req,res) => {
  void ingestCallback(req,res).catch(() => { if (!res.headersSent) res.status(403).end(); });
});
ts6LivePairingRoutes.use((_req,res,next) => {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  if (!liveEnabled()) {
    res.status(404).json({error:'Not available'}); return;
  }

  if (!firewallClientIp(res)) {
    res.status(403).json({error:'Trusted HTTPS proxy required'}); return;
  }

  next();
});
// TS6_LIVE_SPLIT_RATE_LIMIT_V9

function liveClientRateKey(req: Request): string {
  const ip = req.res ? firewallClientIp(req.res) : null;
  return addressRateKey(ip ?? undefined) ?? 'unknown';
}

const pairingLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new BoundedRateLimitStore(),
  keyGenerator: req => liveClientRateKey(req),
  message: {error:'Pairing rate limit exceeded'}
});

const authenticationLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new BoundedRateLimitStore(),
  keyGenerator: req => liveClientRateKey(req),
  message: {error:'Authentication rate limit exceeded'}
});

const anonymousLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new BoundedRateLimitStore(),
  keyGenerator: req => liveClientRateKey(req),
  message: {error:'Anonymous rate limit exceeded'}
});

function rateLimitedDevice(req: Request): string | null {
  const k = readCredential(req);
  if (!k) return null;
  const entry = readSessions.get(k);
  if (!entry || !sessionStillValid(k,entry)) return null;
  return entry.deviceId;
}

const deviceLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  store: new BoundedRateLimitStore(),
  keyGenerator: req => rateLimitedDevice(req) ?? liveClientRateKey(req),
  message: {error:'Device rate limit exceeded'}
});

ts6LivePairingRoutes.use((req,res,next) => {
  const path = req.path.toLowerCase().replace(/[/]+$/, '');

  if (path.startsWith('/pair/')) {
    return pairingLimiter(req,res,next);
  }

  if (path === '/auth/challenge' || path === '/auth/verify') {
    return authenticationLimiter(req,res,next);
  }

  const sessionRoutes = [
    '/bots',
    '/auth/logout',
    '/reservation/challenge',
    '/reservation/execute'
  ];

  if (sessionRoutes.includes(path) && rateLimitedDevice(req)) {
    return deviceLimiter(req,res,next);
  }

  return anonymousLimiter(req,res,next);
});
ts6LivePairingRoutes.use(json({ limit:'4kb' }));

ts6LivePairingRoutes.post('/pair/start', endpoint(async (req,res) => {
  const body = z.object({publicKey:z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)}).strict().parse(req.body);
  res.json(pairing.begin(body.publicKey));
}));

ts6LivePairingRoutes.post('/pair/prove', endpoint(async (req,res) => {
  const body = z.object({requestId:token, signature:z.string().regex(/^[A-Za-z0-9_-]{86}$/), nickname:z.string().min(1).max(128)}).strict().parse(req.body);
  if (!pairing.prove(body.requestId,body.signature)) return fail(res);
  const s = services(req);
  const bots = await managedBots(s);
  const clients = entries(await s.query('clientlist -uid')).filter(e => e.client_type === '0' && e.client_nickname === body.nickname);
  if (clients.length === 1) {
    const clid = Number(clients[0].clid), uid = clients[0].client_unique_identifier;
    if (uid && Number.isSafeInteger(clid) && clid > 0 && !bots.some(x => x.bot?.ts3ClientId === clid)) {
      const identity = await resolveMediaIdentity(s.query,clid,uid);
      if (identity && hasAllowedGroup(identity.serverGroupIds)) {
        const sender = bots.find(x => s.cfg.ids.includes(x.id) && x.bot && ['connected','playing','paused'].includes(x.bot.status) && x.bot.getCurrentChannelId() === identity.channelId && !x.bot.floodHoldActive)?.bot;
        if (sender && claimNotice(uid)) {
          const binding = { uid, clid, serverConfigId:s.cfg.configId, virtualServerId:s.cfg.sid, channelId:identity.channelId };
          if (await checkBinding(s,binding) && sender.getCurrentChannelId() === binding.channelId && !sender.floodHoldActive) {
            const grant = pairing.bind(body.requestId,binding);
            await sender.sendTextMessage(clid, `Live Live: Nur bestaetigen, wenn du selbst gerade eine Geraetefreigabe gestartet hast. Vergleiche den Code ${grant.code} mit deiner Anwendung. ${PUBLIC}${BASE}/pair/approve#token=${grant.token}`);
          }
        }
      }
    }
  }
  // No roster, membership or delivery result is returned to the requester.
  res.json({ok:true});
}));

ts6LivePairingRoutes.get('/pair/approve', (_req,res) => {
  res.type('html').send(`<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live Live Gerätefreigabe</title><h1>Live Live Gerätefreigabe</h1><p>Nur bestätigen, wenn du selbst gerade Live Live geöffnet und eine Freigabe angefordert hast. Vergleiche den Code mit deiner Anwendung. Bestätige keine fremden Anfragen.</p><p id="status">Prüfe Anfrage …</p><button id="approve" disabled>Code stimmt überein – Gerät freigeben</button><script src="${BASE}/pair/approve.js" defer></script></html>`);
});
ts6LivePairingRoutes.get('/pair/approve.js', (_req,res) => {
  res.type('application/javascript').send(`
const token=new URLSearchParams(location.hash.slice(1)).get('token');
history.replaceState(null,'',location.pathname);
const status=document.getElementById('status'),button=document.getElementById('approve');
async function post(path){const r=await fetch('${BASE}/pair/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token}),credentials:'omit',cache:'no-store'});if(!r.ok)throw Error('Nicht verfügbar');return r.json();}
(async()=>{try{const p=await post('preview');status.textContent='Vergleichscode: '+p.code+' | Gerät: '+p.deviceId.slice(0,12);button.disabled=false;button.onclick=async()=>{button.disabled=true;try{await post('confirm');status.textContent='Gerät freigegeben. Du kannst diese Seite schließen.';}catch{status.textContent='Freigabe abgelaufen oder verweigert.';}};}catch{status.textContent='Anfrage ungültig oder abgelaufen.';}})();`);
});

ts6LivePairingRoutes.post('/pair/preview', endpoint(async (req,res) => {
  if (req.get('origin') !== PUBLIC) return fail(res);
  const body = z.object({token}).strict().parse(req.body);
  const p = pairing.preview(body.token);
  if (!p) return fail(res);
  res.json(p);
}));
ts6LivePairingRoutes.post('/pair/confirm', endpoint(async (req,res) => {
  if (req.get('origin') !== PUBLIC) return fail(res);
  const body = z.object({token}).strict().parse(req.body);
  const p = pairing.consume(body.token);
  if (!p) return fail(res);
  const s = services(req);
  if (!await checkBinding(s,p.binding) || p.expiresAt <= Date.now()) return fail(res);
  await registerDevice(s.prisma,{deviceId:p.deviceId, publicKey:p.publicKey, binding:p.binding, createdAt:Date.now(),revoked:false});
  console.log('[TS6Live] Device registered: '+p.deviceId.slice(0,12));
  res.json({ok:true});
}));
// TS6_LIVE_AUTOAUTH_V1
const deviceIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
const challenges = new Map<string, { deviceId: string; message: string; expiresAt: number }>();
function pruneChallenges() {
  for (const [nonce, c] of challenges) if (c.expiresAt <= Date.now()) challenges.delete(nonce);
}
function registeredKey(device: RegisteredDevice) {
  const key = createPublicKey({ key: Buffer.from(device.publicKey, 'base64url'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Invalid device key');
  if (createHash('sha256').update(key.export({format:'der',type:'spki'})).digest('hex') !== device.deviceId) throw new Error('Invalid device fingerprint');
  return key;
}
// TS6_LIVE_IDENTITY_SNAPSHOT_V16J: one fresh authoritative query per check.
// TS6_OWNER_EVENTS_V222

type OwnerEventServicesV222 = ReturnType<typeof services>;

type OwnerEventStateV222 = {
  revision: number;
};

const ownerEventObserversV222 =
  new WeakMap<OwnerEventServicesV222['bridge'], OwnerEventStateV222>();

function invalidateOwnersV222(
  bridge: OwnerEventServicesV222['bridge'],
  configId: number,
  sid: number,
  clid: number | null,
  reason: string
) {
  for (const [k, entry] of readSessions) {
    if (
      entry.ownerBridge !== bridge ||
      entry.ownerConfigId !== configId ||
      entry.ownerSid !== sid ||
      (clid !== null && entry.owner.clid !== clid)
    ) continue;

    readSessions.delete(k);

    console.warn(
      '[TS6Live] AUTH_V222 owner_invalidated reason=' + reason
    );

    const t = internalStream;

    if (t && t.k === k && t.entry === entry) {
      endInternal(t, reason);
    }
  }
}

function ensureOwnerEventsV222(
  s: OwnerEventServicesV222
): OwnerEventStateV222 {
  const bridge = s.bridge;
  const existing = ownerEventObserversV222.get(bridge);

  if (existing) return existing;

  const state: OwnerEventStateV222 = {revision: 0};

  ownerEventObserversV222.set(bridge, state);

  bridge.on('tsEvent', (configId, sid, eventName, data) => {
    // Auxiliary channel listeners do not own lifecycle events.
    if (data.__cmd_listener_channel_id !== undefined) return;

    if (
      eventName !== 'notifyclientleftview' &&
      eventName !== 'notifyclientmoved' &&
      eventName !== 'notifycliententerview'
    ) return;

    const clid = Number(data.clid);

    if (!Number.isSafeInteger(clid) || clid <= 0) return;

    state.revision++;

    const reason =
      eventName === 'notifyclientleftview' ? 'owner_left_view' :
      eventName === 'notifyclientmoved' ? 'owner_moved' :
      'owner_entered_view_again';

    invalidateOwnersV222(
      bridge, configId, sid, clid, reason
    );
  });

  bridge.on('sshDisconnected', (configId, sid) => {
    state.revision++;

    invalidateOwnersV222(
      bridge, configId, sid, null,
      'owner_event_transport_disconnected'
    );
  });

  bridge.on('sshConnected', (configId, sid) => {
    state.revision++;

    invalidateOwnersV222(
      bridge, configId, sid, null,
      'owner_event_generation_changed'
    );
  });

  return state;
}

// TS6_LIVE_OWNER_BINDING_V22

type OwnerIdentityV22 = {
  uid: string;
  clid: number;
  channelId: number;
  serverGroupIds: number[];
  startedMin: number;
  startedMax: number;
};

function sameOwnerV22(
  a: OwnerIdentityV22,
  b: OwnerIdentityV22
): boolean {
  return a.uid === b.uid &&
    a.clid === b.clid &&
    a.startedMin <= b.startedMax &&
    b.startedMin <= a.startedMax;
}

async function currentDeviceIdentity(
  s: ReturnType<typeof services>,
  device: RegisteredDevice,
  owner?: OwnerIdentityV22
): Promise<OwnerIdentityV22 | null> {

  const b = device.binding;

  if (
    b.serverConfigId !== s.cfg.configId ||
    b.virtualServerId !== s.cfg.sid
  ) return null;

  const deny = (reason: string) => {
    console.warn('[TS6Live] AUTH_V22 reason=' + reason);
    return null;
  };

  const bots = await managedBots(s);

  let clid: number;

  if (owner) {
    if (owner.uid !== b.uid) {
      return deny('owner_uid_mismatch');
    }

    // Never switch an authenticated session to another client.
    clid = owner.clid;

  } else {
    let rows: Record<string, string>[];

    try {
      rows = entries(await s.query('clientlist -uid -groups'));
    } catch {
      throw new LiveQueryUnavailableError();
    }

    if (rows.some(e =>
      !['0', '1'].includes(e.client_type) ||
      (e.client_type === '0' && !e.client_unique_identifier)
    )) return deny('malformed_clientlist');

    const clients = rows.filter(e =>
      e.client_type === '0' &&
      e.client_unique_identifier === b.uid
    );

    if (clients.length === 0) {
      return deny('uid_not_online');
    }

    // TS6_WINDOWS_OWNER_PRIORITY_V224
    // Select Windows only during initial authentication.
    // Never switch an already authenticated owner.

    if (clients.length > 10) {
      return deny('too_many_initial_connections');
    }

    const windowsClients: number[] = [];
    const seen = new Set<number>();

    for (const candidate of clients) {
      const candidateClid = Number(candidate.clid);

      if (
        !Number.isSafeInteger(candidateClid) ||
        candidateClid <= 0 ||
        seen.has(candidateClid) ||
        bots.some(x => x.bot?.ts3ClientId === candidateClid)
      ) return deny('invalid_candidate_clid');

      seen.add(candidateClid);

      let info: Record<string, string>[];

      try {
        info = entries(
          await s.query('clientinfo clid=' + candidateClid)
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('TS error 512:')
        ) return deny('candidate_disconnected');

        throw new LiveQueryUnavailableError();
      }

      if (info.length !== 1) {
        return deny('candidate_identity_missing');
      }

      const row = info[0];

      if (
        row.client_type !== '0' ||
        row.client_unique_identifier !== b.uid ||
        (row.clid && Number(row.clid) !== candidateClid)
      ) return deny('candidate_identity_mismatch');

      const platform = row.client_platform?.trim().toLowerCase();

      if (!platform) {
        return deny('candidate_platform_missing');
      }

      if (platform === 'windows') {
        windowsClients.push(candidateClid);
      }
    }

    if (windowsClients.length === 0) {
      return deny('windows_owner_missing');
    }

    if (windowsClients.length !== 1) {
      return deny('ambiguous_windows_owner');
    }

    clid = windowsClients[0];

    console.log(
      '[TS6Live] AUTH_V224 windows_owner_selected'
    );
  }

  if (
    !Number.isSafeInteger(clid) ||
    clid <= 0 ||
    bots.some(x => x.bot?.ts3ClientId === clid)
  ) return deny('invalid_owner_clid');

  const before = performance.now();

  let raw: string;

  try {
    raw = await s.query('clientinfo clid=' + clid);
  } catch (error) {
    // TS6_OWNER_QUERY_ERRORS_V223
    if (
      error instanceof Error &&
      /^TS error 512:/.test(error.message)
    ) {
      return deny('owner_disconnected');
    }

    throw new LiveQueryUnavailableError();
  }

  const after = performance.now();

  if (/(?:^|\n)error id=512(?:\s|$)/.test(raw)) {
    return deny('owner_disconnected');
  }

  let rows: Record<string, string>[];

  try {
    rows = entries(raw);
  } catch {
    throw new LiveQueryUnavailableError();
  }

  if (rows.length !== 1) {
    return deny('owner_identity_missing');
  }

  const e = rows[0];

  if (
    e.client_type !== '0' ||
    e.client_unique_identifier !== b.uid ||
    (e.clid && Number(e.clid) !== clid)
  ) return deny('owner_identity_mismatch');

  // Revalidate the selected Windows platform on every owner check.
  if (e.client_platform?.trim().toLowerCase() !== 'windows') {
    return deny('owner_platform_mismatch');
  }

  const channelId = Number(e.cid);
  const groups = e.client_servergroups;

  if (
    !Number.isSafeInteger(channelId) ||
    channelId <= 0 ||
    !groups ||
    !/^\d+(?:,\d+)*$/.test(groups)
  ) return deny('malformed_owner_identity');

  const serverGroupIds = groups.split(',').map(Number);

  if (serverGroupIds.some(id =>
    !Number.isSafeInteger(id) || id <= 0
  )) return deny('malformed_owner_groups');

  if (!hasAllowedGroup(serverGroupIds)) {
    return deny('owner_group6_missing');
  }

  const duration = Number(e.connection_connected_time);

  if (
    !e.connection_connected_time ||
    !Number.isSafeInteger(duration) ||
    duration < 0
  ) return deny('owner_connection_time_missing');

  // Bound the estimated connection start using the actual
  // request interval, not a single response timestamp.
  const identity: OwnerIdentityV22 = {
    uid: b.uid,
    clid,
    channelId,
    serverGroupIds,
    startedMin: before - duration - 100,
    startedMax: after - duration + 100
  };

  if (owner && !sameOwnerV22(owner, identity)) {
    return deny('owner_connection_changed');
  }

  return identity;
}

ts6LivePairingRoutes.post('/auth/challenge', endpoint(async (req,res) => {
  const {deviceId} = z.object({deviceId:deviceIdSchema}).strict().parse(req.body);
  const s = services(req);
  const device = await loadDevice(s.prisma, deviceId);
  if (!device) return fail(res);
  registeredKey(device);
  pruneChallenges();
  if (challenges.size >= 256) return res.status(429).json({error:'Authentication busy'});
  // Keep at most one outstanding challenge per device.
  for (const [nonce,c] of challenges) if (c.deviceId === deviceId) challenges.delete(nonce);
  const nonce = randomBytes(32).toString('base64url');
  const message = `ts6-live/auth/v1:${deviceId}:${nonce}`;
  challenges.set(nonce,{deviceId,message,expiresAt:Date.now()+30_000});
  return res.json({nonce,message});
}));
ts6LivePairingRoutes.post('/auth/verify', endpoint(async (req,res) => {
  const b = z.object({deviceId:deviceIdSchema,nonce:token,signature:z.string().regex(/^[A-Za-z0-9_-]{86}$/)}).strict().parse(req.body);
  pruneChallenges();
  const c = challenges.get(b.nonce);
  if (!c || c.deviceId !== b.deviceId) {
    console.warn('[TS6_AUTH_DEBUG] Challenge missing, expired or mismatched');
    return fail(res);
  }
  challenges.delete(b.nonce); // consume synchronously before any await
  const s = services(req);
  const device = await loadDevice(s.prisma,b.deviceId);
  if (!device) {
    console.warn('[TS6_AUTH_DEBUG] Registered device not found or revoked');
    return fail(res);
  }
  if (!verify('sha256',Buffer.from(c.message,'utf8'),{key:registeredKey(device),dsaEncoding:'ieee-p1363'},Buffer.from(b.signature,'base64url'))) {
    console.warn('[TS6_AUTH_DEBUG] Invalid device signature');
    return fail(res);
  }
  console.log('[TS6_AUTH_DEBUG] Device signature verified');

  const ownerEventsV222 = ensureOwnerEventsV222(s);

  if (!s.bridge.isLiveOwnerEventReady(s.cfg.configId,s.cfg.sid)) {
    throw new LiveQueryUnavailableError();
  }

  const ownerRevisionV222 = ownerEventsV222.revision;

  const identity = await currentDeviceIdentity(s,device);
  if (!identity || c.expiresAt <= Date.now()) {
    console.warn('[TS6_AUTH_DEBUG] Identity valid:', Boolean(identity),
      'Challenge expired:', c.expiresAt <= Date.now());
    return fail(res);
  }
  const rows = await s.prisma.musicBot.findMany({where:{serverConfigId:s.cfg.configId,virtualServerId:s.cfg.sid},select:{id:true,name:true}});
  const bots = rows.filter(row => s.cfg.ids.includes(row.id)).map(row => {
    const bot = s.manager.getBot(row.id);
    let available = false;
    let reason = 'unknown';

    if (!bot) {
      reason = 'bot_not_found';
    } else if (bot.status !== 'connected') {
      reason = 'not_connected';
    } else if (bot.getCurrentChannelId() !== identity.channelId) {
      reason = 'different_channel';
    } else if (bot.videoSessionInfo()) {
      reason = 'video_active';
    } else if (bot.musicSessionInfo()) {
      reason = 'music_active';
    } else {
      try {
        s.manager.assertVideoCanStart(bot,[]);
        available = !reservedForLive();
        reason = available ? 'available' : 'live_reservation_active';
      } catch {
        reason = 'shared_sidecar_blocked';
      }
    }

    console.log('[TS6_AVAILABILITY_DEBUG]', JSON.stringify({
      botId: row.id,
      name: row.name,
      status: bot?.status,
      botChannel: bot?.getCurrentChannelId(),
      userChannel: identity.channelId,
      botChannelType: typeof bot?.getCurrentChannelId(),
      userChannelType: typeof identity.channelId,
      videoLease: videoLease !== null,
      internalStream: internalStream !== null,
      publisherGrant: publisherGrant !== null,
      available,
      reason
    }));

    return {id:row.id,name:row.name,status:bot?.status ?? 'offline',available,reason};
  });
  // Recheck stored revocation and live membership before returning a snapshot.
  const current = await loadDevice(s.prisma,b.deviceId);
  if (!current || current.publicKey !== device.publicKey || current.binding.uid !== device.binding.uid) return fail(res);
  const finalIdentity = await currentDeviceIdentity(s,current,identity);
  if (!finalIdentity || finalIdentity.channelId !== identity.channelId || c.expiresAt <= Date.now()) return fail(res);
  if (
    ownerEventsV222.revision !== ownerRevisionV222 ||
    !s.bridge.isLiveOwnerEventReady(s.cfg.configId,s.cfg.sid)
  ) {
    console.warn('[TS6Live] AUTH_V222 initial_event_race');
    throw new LiveQueryUnavailableError();
  }

  const session = issueReadSession(current,{
    ...finalIdentity,
    startedMin:Math.max(identity.startedMin,finalIdentity.startedMin),
    startedMax:Math.min(identity.startedMax,finalIdentity.startedMax)
  },s);
  if (!session) return res.status(429).json({error:'Authentication busy'});
  console.log('[TS6Live] Device authenticated: '+b.deviceId.slice(0,12));
  return res.json({authenticated:true,bots,...session});
}));

// TS6_LIVE_READ_SESSION_V1
// Read-only sessions. Never use these as manager/admin access tokens.
const READ_SESSION_TTL = 5 * 60_000;
const MAX_READ_SESSIONS = 1024;
type ReadSession = {deviceId:string; uid:string; publicKey:string; expiresAt:number; hardExpiresAt:number; owner:OwnerIdentityV22;
  ownerBridge:OwnerEventServicesV222['bridge'];
  ownerConfigId:number;
  ownerSid:number;
};
const readSessions = new Map<string,ReadSession>();
const sessionHash = (raw:string) => createHash('sha256').update(raw).digest('hex');
function pruneReadSessions() {
  for (const [k,v] of readSessions) if (v.expiresAt <= Date.now()) readSessions.delete(k);
}
function issueReadSession(
  device:RegisteredDevice,
  owner:OwnerIdentityV22,
  s:OwnerEventServicesV222
) {
  if (!s.bridge.isLiveOwnerEventReady(s.cfg.configId,s.cfg.sid)) return null;
  pruneReadSessions();
  for (const [k,v] of readSessions) if (v.deviceId === device.deviceId) readSessions.delete(k);
  if (readSessions.size >= MAX_READ_SESSIONS) return null;
  const sessionToken = randomBytes(32).toString('base64url');
  const expiresAt = Date.now()+READ_SESSION_TTL;
  readSessions.set(sessionHash(sessionToken),{deviceId:device.deviceId,uid:device.binding.uid,publicKey:device.publicKey,owner:Object.freeze({...owner}),
    ownerBridge:s.bridge,
    ownerConfigId:s.cfg.configId,
    ownerSid:s.cfg.sid,
    expiresAt,hardExpiresAt:Date.now()+12*60*60_000});
  return {sessionToken,expiresAt};
}
function readCredential(req:Request) {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '');
  return m ? sessionHash(m[1]) : null;
}
function sessionStillValid(k:string, entry:ReadSession) {
  return readSessions.get(k) === entry &&
    entry.expiresAt > Date.now() &&
    entry.ownerBridge.isLiveOwnerEventReady(
      entry.ownerConfigId, entry.ownerSid
    );
}
// TS6_LIVE_AUTH_RECHECK_V16F: fresh, bounded second check; never reuse cached identity.
// TS6_LIVE_HEARTBEAT_V16K: no completed identity cache.
const activeIdentityChecksV16k = new WeakMap<InternalStream, Promise<Awaited<ReturnType<typeof readSessionIdentityRetryV16f>>>>();
function activeIdentityStreamV16k(s:ReturnType<typeof services>, k:string, entry:ReadSession) {
  const t=internalStream;
  if (!t || t.k!==k || t.entry!==entry || t.starting || t.stopping ||
      t.s.bridge!==s.bridge || t.s.prisma!==s.prisma || t.s.manager!==s.manager ||
      t.s.cfg.configId!==s.cfg.configId || t.s.cfg.sid!==s.cfg.sid ||
      !sessionStillValid(k,entry) || Date.now()>=Math.min(t.expiresAt,t.authDeadline) ||
      t.bot.getCurrentChannelId()!==t.channelId || s.manager.getBot(t.botId)!==t.bot) return null;
  return t;
}
async function readSessionIdentity(s:ReturnType<typeof services>, k:string, entry:ReadSession) {
  const t=activeIdentityStreamV16k(s,k,entry);
  if (!t) return readSessionIdentityRetryV16f(s,k,entry);
  const pending=activeIdentityChecksV16k.get(t);
  if (pending) {
    console.log('[TS6Live] AUTH_V16K shared_inflight bot='+t.botId);
    const result=await pending;
    return activeIdentityStreamV16k(s,k,entry)===t ? result : null;
  }
  const check=readSessionIdentityRetryV16f(s,k,entry);
  activeIdentityChecksV16k.set(t,check);
  try {
    const result=await check;
    return activeIdentityStreamV16k(s,k,entry)===t ? result : null;
  } finally {
    if (activeIdentityChecksV16k.get(t)===check) activeIdentityChecksV16k.delete(t);
  }
}
async function readSessionIdentityRetryV16f(s:ReturnType<typeof services>, k:string, entry:ReadSession) {
  const t=internalStream;
  const retryAllowed=()=>!!t && internalStream===t && t.k===k && t.entry===entry && !t.starting && !t.stopping && sessionStillValid(k,entry) && Date.now()<Math.min(t.expiresAt,t.authDeadline) && t.bot.getCurrentChannelId()===t.channelId;
  let first;
  try { first=await readSessionIdentityOnceV16f(s,k,entry); }
  catch (error) {
    if (!retryAllowed()) throw error;
    console.warn('[TS6Live] AUTH_V16F identity_first_attempt=exception bot='+t?.botId);
    await new Promise<void>(resolve=>setTimeout(resolve,250));
    if (!retryAllowed()) throw error;
    const result=await readSessionIdentityOnceV16f(s,k,entry);
    console.warn('[TS6Live] AUTH_V16F identity_recheck='+(result?'verified':'denied')+' bot='+t?.botId);
    return result;
  }
  if (first || !retryAllowed()) return first;
  console.warn('[TS6Live] AUTH_V16F identity_first_attempt=empty bot='+t?.botId);
  await new Promise<void>(resolve=>setTimeout(resolve,250));
  if (!retryAllowed()) return null;
  const result=await readSessionIdentityOnceV16f(s,k,entry);
  console.warn('[TS6Live] AUTH_V16F identity_recheck='+(result?'verified':'denied')+' bot='+t?.botId);
  return result;
}
async function readSessionIdentityOnceV16f(s:ReturnType<typeof services>, k:string, entry:ReadSession) {
  if (!sessionStillValid(k,entry)) return null;
  const device = await loadDevice(s.prisma,entry.deviceId);
  if (!device || device.binding.uid !== entry.uid || device.publicKey !== entry.publicKey) return null;
  const identity = await currentDeviceIdentity(s,device,entry.owner);
  return identity && sessionStillValid(k,entry) ? identity : null;
}
ts6LivePairingRoutes.get('/bots', endpoint(async (req,res) => {
  pruneReadSessions();
  const k = readCredential(req);
  const entry = k ? readSessions.get(k) : undefined;
  if (!k || !entry) return res.status(401).json({error:'Invalid session'});
  const s = services(req);
  const identity = await readSessionIdentity(s,k,entry);
  if (!identity) { readSessions.delete(k); return fail(res); }
  const rows = await s.prisma.musicBot.findMany({where:{serverConfigId:s.cfg.configId,virtualServerId:s.cfg.sid},select:{id:true,name:true}});
  const finalIdentity = await readSessionIdentity(s,k,entry);
  if (!finalIdentity || finalIdentity.channelId !== identity.channelId) { readSessions.delete(k); return fail(res); }
  const bots = rows.filter(row => s.cfg.ids.includes(row.id)).map(row => {
    const bot = s.manager.getBot(row.id);
    let available = false;
    let reason = 'unknown';

    if (!bot) {
      reason = 'bot_not_found';
    } else if (bot.status !== 'connected') {
      reason = 'not_connected';
    } else if (bot.getCurrentChannelId() !== finalIdentity.channelId) {
      reason = 'different_channel';
    } else if (bot.videoSessionInfo()) {
      reason = 'video_active';
    } else if (bot.musicSessionInfo()) {
      reason = 'music_active';
    } else {
      try {
        s.manager.assertVideoCanStart(bot,[]);
        available = !reservedForLive();
        reason = available ? 'available' : 'live_reservation_active';
      } catch {
        reason = 'shared_sidecar_blocked';
      }
    }

    console.log('[TS6_AVAILABILITY_DEBUG]', JSON.stringify({
      botId: row.id,
      name: row.name,
      status: bot?.status,
      botChannel: bot?.getCurrentChannelId(),
      userChannel: finalIdentity.channelId,
      botChannelType: typeof bot?.getCurrentChannelId(),
      userChannelType: typeof finalIdentity.channelId,
      videoLease: videoLease !== null,
      internalStream: internalStream !== null,
      publisherGrant: publisherGrant !== null,
      available,
      reason
    }));

    return {id:row.id,name:row.name,status:bot?.status ?? 'offline',available,reason};
  });
  return res.json({bots,expiresAt:entry.expiresAt});
}));
ts6LivePairingRoutes.post('/auth/logout', (req,res) => {
  const k = readCredential(req);
  if (k) readSessions.delete(k);
  res.status(204).end();
});

// TS6_LIVE_RESERVATION_V1
// Preflight leases only. No media starts, publisher grants or replacement rights.
const LEASE_TTL = 45_000;
const ACTION_TTL = 30_000;
// TS6_LIVE_QUALITY_V11_QHD
// TS6_LIVE_QUALITY_V10: signed, immutable quality selection for a reservation.
const liveQualitySchema=z.object({preset:z.enum(['480p','720p','1080p','1440p']),framerate:z.union([z.literal(30),z.literal(60)]),bitrateKbps:z.number().int().min(500).max(8000).multipleOf(500)}).strict();
type LiveQuality=z.infer<typeof liveQualitySchema>;
const defaultLiveQuality:LiveQuality={preset:'1080p',framerate:60,bitrateKbps:4500};
const actionInput = z.object({action:z.enum(['reserve','release','start','heartbeat','stop','publish']),botId:z.number().int().positive().max(2147483647),leaseId:token.optional(),quality:liveQualitySchema.optional()}).strict();
type LeaseAction = z.infer<typeof actionInput>;
type ActionProof = {sessionKey:string; input:LeaseAction; message:string; expiresAt:number};
type VideoLease = {id:string; sessionKey:string; botId:number; channelId:number; expiresAt:number; quality:LiveQuality};
const actionProofs = new Map<string,ActionProof>();
let videoLease: VideoLease | null = null;
function pruneLeases() {
  const now=Date.now();
  for (const [k,v] of actionProofs) {
    const entry=readSessions.get(v.sessionKey);
    if (v.expiresAt<=now || !entry || !sessionStillValid(v.sessionKey,entry)) actionProofs.delete(k);
  }
  if (videoLease) {
    const entry=readSessions.get(videoLease.sessionKey);
    if (videoLease.expiresAt<=now || !entry || !sessionStillValid(videoLease.sessionKey,entry)) videoLease=null;
  }
}
function reservedForLive() { pruneLeases(); return videoLease!==null || internalStream!==null || publisherGrant!==null; }
function reservationEnabled() { return liveEnabled(); }
function validAction(input:LeaseAction) {
  return input.action==='reserve' ? input.leaseId===undefined : input.leaseId!==undefined && input.quality===undefined;
}
function actionMessage(k:string,input:LeaseAction,nonce:string) {
  if (input.quality) {
    const q=input.quality;
    return `ts6-live/lease/v2:${k}:${input.action}:${input.botId}:${input.leaseId??'-'}:${q.preset}:${q.framerate}:${q.bitrateKbps}:${nonce}`;
  }
  return `ts6-live/lease/v1:${k}:${input.action}:${input.botId}:${input.leaseId??'-'}:${nonce}`;
}
ts6LivePairingRoutes.post('/reservation/challenge', endpoint(async (req,res) => {
  if (!reservationEnabled()) return res.status(404).json({error:'Not available'});
  const input=actionInput.parse(req.body);
  if (!validAction(input)) return fail(res);
  if (isInternalAction(input.action) && !internalEnabled()) return res.status(404).json({error:'Not available'});
  pruneLeases();
  const k=readCredential(req), entry=k?readSessions.get(k):undefined;
  if (!k || !entry) return res.status(401).json({error:'Invalid session'});
  const s=services(req);
  if (!s.cfg.ids.includes(input.botId)) return fail(res);
  // A heartbeat nonce does not authorize or renew anything. Execute still verifies
  // the fresh device record, signature, identity, bot, publisher and IP.
  if (input.action==='heartbeat') {
    const t=activeIdentityStreamV16k(s,k,entry);
    if (!t || !ownInternal(t,k,input) || !t.sessionId || !t.bot.ownsLiveInternalVideo(t.sessionId)) return fail(res,'heartbeat_challenge_inactive');
  } else {
    const identity=await readSessionIdentity(s,k,entry);
    if (!identity || !sessionStillValid(k,entry)) return fail(res,!identity?'challenge_identity_missing':'challenge_session_invalid');
  }
  pruneLeases();
  if (actionProofs.size>=256) return res.status(429).json({error:'Busy'});
  // Bound memory and prevent a single session monopolising challenges.
  if ([...actionProofs.values()].filter(p=>p.sessionKey===k).length>=4) return res.status(429).json({error:'Busy'});
  const nonce=randomBytes(32).toString('base64url');
  const message=actionMessage(k,input,nonce);
  actionProofs.set(nonce,{sessionKey:k,input,message,expiresAt:Date.now()+ACTION_TTL});
  return res.json({nonce,message});
}));
ts6LivePairingRoutes.post('/reservation/execute', endpoint(async (req,res) => {
  if (!reservationEnabled()) return res.status(404).json({error:'Not available'});
  const b=z.object({nonce:token,signature:z.string().regex(/^[A-Za-z0-9_-]{86}$/)}).strict().parse(req.body);
  pruneLeases();
  const k=readCredential(req), entry=k?readSessions.get(k):undefined;
  if (!k || !entry) return res.status(401).json({error:'Invalid session'});
  const proof=actionProofs.get(b.nonce);
  if (!proof || proof.sessionKey!==k) return fail(res,'proof_missing_or_mismatch');
  actionProofs.delete(b.nonce);
  const s=services(req);
  const device=await loadDevice(s.prisma,entry.deviceId);
  if (!device || device.publicKey!==entry.publicKey || device.binding.uid!==entry.uid) return fail(res,'execute_device_invalid');
  if (!verify('sha256',Buffer.from(proof.message,'utf8'),{key:registeredKey(device),dsaEncoding:'ieee-p1363'},Buffer.from(b.signature,'base64url'))) return fail(res,'signature_invalid');
  const input=proof.input;
  if (isInternalAction(input.action) && !internalEnabled()) return res.status(404).json({error:'Not available'});
  if (!s.cfg.ids.includes(input.botId)) return fail(res);
  const row=await s.prisma.musicBot.findUnique({where:{id:input.botId},select:{serverConfigId:true,virtualServerId:true}});
  if (!row || row.serverConfigId!==s.cfg.configId || row.virtualServerId!==s.cfg.sid) return fail(res);
  const identity=await readSessionIdentity(s,k,entry);
  if (!identity || proof.expiresAt<=Date.now() || !sessionStillValid(k,entry)) return fail(res,!identity?'execute_identity_missing':proof.expiresAt<=Date.now()?'proof_expired':'execute_session_invalid');
  // No await before the internal handler synchronously claims its own state.
  pruneLeases();
  if (isInternalAction(input.action)) return internalAction(s,k,entry,input,identity.channelId,proof.expiresAt,res);
  if (input.action==='release') {
    if (internalStream) return res.status(409).json({error:'Stop active stream first'});
    if (!videoLease || videoLease.id!==input.leaseId || videoLease.sessionKey!==k || videoLease.botId!==input.botId) return fail(res);
    videoLease=null;
    return res.status(204).end();
  }
  if (videoLease || internalStream || publisherGrant) return res.status(409).json({error:'Live reservation busy'});
  const bot=s.manager.getBot(input.botId);
  if (!bot || bot.status!=='connected' || bot.getCurrentChannelId()!==identity.channelId || bot.videoSessionInfo() || bot.musicSessionInfo()) return res.status(409).json({error:'Bot unavailable'});
  try { s.manager.assertVideoCanStart(bot,[]); } catch { return res.status(409).json({error:'Video busy'}); }
  const expiresAt=Math.min(Date.now()+LEASE_TTL,entry.expiresAt);
  const id=randomBytes(32).toString('base64url');
  videoLease={id,sessionKey:k,botId:input.botId,channelId:identity.channelId,expiresAt,quality:input.quality??{...defaultLiveQuality}};
  return res.json({leaseId:id,botId:input.botId,expiresAt,quality:videoLease.quality});
}));

// Live streaming requires an authenticated publisher grant.
const internalEnabled = () => liveEnabled();
const isInternalAction = (action: string) => ['start','heartbeat','stop','publish'].includes(action);
type InternalServices = ReturnType<typeof services>;
type InternalBot = NonNullable<ReturnType<VoiceBotManager['getBot']>>;
type InternalStream = {
  s: InternalServices; k: string; entry: ReadSession; bot: InternalBot;
  botId: number; leaseId: string; channelId: number;
  sessionId: string | null; starting: boolean; stopping: boolean;
  expiresAt: number; authDeadline: number; lastCheck: number;
  checking: boolean; stopTask?: Promise<void>;
};
let internalStream: InternalStream | null = null;
function ownInternal(t: InternalStream, k: string, input: LeaseAction) {
  return t.k===k && t.botId===input.botId && t.leaseId===input.leaseId;
}
function finishInternal(t: InternalStream) {
  if (internalStream===t && !t.starting && !t.stopTask && (!t.sessionId || !t.bot.ownsLiveInternalVideo(t.sessionId))) {
    internalStream=null;
    console.log('[TS6Live] Internal stream lease released');
  }
}
// TS6_LIVE_STOP_REASON_V16E: diagnose first stop request without changing authorization.
function endInternal(t: InternalStream, reason='other') {
  if (!t.stopping) console.warn('[TS6Live] STOP_V16E bot='+t.botId+' reason='+reason+' heartbeatRemainingMs='+(t.expiresAt-Date.now())+' authRemainingMs='+(t.authDeadline-Date.now())+' sessionValid='+sessionStillValid(t.k,t.entry));
  t.stopping=true;
  if (!t.sessionId || !t.bot.ownsLiveInternalVideo(t.sessionId)) { finishInternal(t); return; }
  if (t.stopTask) return;
  const id=t.sessionId;
  t.stopTask=t.bot.stopLiveInternalVideo(id).catch(() => {
    console.warn('[TS6Live] Owned stream stop failed; retrying');
  }).finally(() => { t.stopTask=undefined; finishInternal(t); });
}
// Timer independently enforces expiry, even if a Query check is stuck.
const internalTimer=setInterval(() => {
  const t=internalStream;
  if (!t) return;
  const now=Date.now();
  if (t.stopping || !internalEnabled() || !reservationEnabled() || !sessionStillValid(t.k,t.entry) || now>=t.expiresAt || now>=t.authDeadline || t.bot.getCurrentChannelId()!==t.channelId || t.s.manager.getBot(t.botId)!==t.bot) {
    const reason=t.stopping?'already_stopping':!internalEnabled()?'internal_disabled':!reservationEnabled()?'reservation_disabled':!sessionStillValid(t.k,t.entry)?'session_invalid':now>=t.expiresAt?'heartbeat_expired':now>=t.authDeadline?'auth_expired':t.bot.getCurrentChannelId()!==t.channelId?'bot_channel_changed':'bot_replaced';
    endInternal(t,reason); return;
  }
  if (!t.starting && (!t.sessionId || !t.bot.ownsLiveInternalVideo(t.sessionId))) { console.warn('[TS6Live] STOP_V16E bot='+t.botId+' reason=owned_video_missing'); finishInternal(t); return; }
  if (t.checking || now-t.lastCheck<10_000) return;
  t.checking=true; t.lastCheck=now;
  void readSessionIdentity(t.s,t.k,t.entry).then(identity => {
    if (internalStream!==t || t.stopping) return;
    if (!identity || identity.channelId!==t.channelId || !sessionStillValid(t.k,t.entry) || Date.now()>=t.authDeadline) { endInternal(t,!identity?'query_identity_missing':identity.channelId!==t.channelId?'user_channel_changed':!sessionStillValid(t.k,t.entry)?'query_session_invalid':'query_auth_expired'); return; }
    t.authDeadline=Date.now()+25_000;
  }).catch((error: unknown) => {
    if (internalStream!==t || t.stopping) return;

    const now=Date.now();

    if (!(error instanceof LiveQueryUnavailableError)) {
      endInternal(t,'unexpected_identity_error');
      return;
    }

    if (!internalEnabled() ||
        !reservationEnabled() ||
        !sessionStillValid(t.k,t.entry) ||
        now>=Math.min(t.expiresAt,t.authDeadline) ||
        t.bot.getCurrentChannelId()!==t.channelId ||
        t.s.manager.getBot(t.botId)!==t.bot) {
      endInternal(t,'query_recovery_invalid');
      return;
    }

    // Retry on the next watchdog tick.
    // Never renew authorization on a failed query.
    t.lastCheck=now-10_000;

    console.warn(
      '[TS6Live] AUTH_V17 query_retry authRemainingMs='+
      (t.authDeadline-now)
    );
  }).finally(() => { t.checking=false; });
},2000);
internalTimer.unref();

async function internalAction(s: InternalServices,k:string,entry:ReadSession,input:LeaseAction,channelId:number,proofExpiry:number,res:Response) {
  if (input.action==='publish') return issuePublisher(s,k,entry,input,channelId,proofExpiry,res);
  if (input.action==='start' || input.action==='heartbeat') {
    const g=publisherGrant;
    if (!g || g.k!==k || g.leaseId!==input.leaseId || g.botId!==input.botId || firewallClientIp(res)!==g.firewallIp) { console.warn('[TS6Live] STOP_V16E action='+input.action+' reason=publisher_or_ip_mismatch'); return fail(res,'publisher_or_ip_mismatch'); }
  }
  if (input.action==='start') {
    if (!await securePublisherReady(k,input)) return res.status(409).json({error:'Authenticated RTMPS publisher not ready'});
    if (internalStream || !videoLease || videoLease.id!==input.leaseId || videoLease.sessionKey!==k || videoLease.botId!==input.botId || videoLease.channelId!==channelId) return res.status(409).json({error:'Reservation unavailable'});
    const bot=s.manager.getBot(input.botId);
    if (!bot || bot.status!=='connected' || bot.mediaSession || bot.getCurrentChannelId()!==channelId) return res.status(409).json({error:'Bot unavailable'});
    const lease=videoLease;
    const now=Date.now();
    if (!sessionStillValid(k,entry) || now>=Math.min(lease.expiresAt,proofExpiry)) return fail(res);
    const t:InternalStream={s,k,entry,bot,botId:input.botId,leaseId:lease.id,channelId,sessionId:null,starting:true,stopping:false,expiresAt:Math.min(now+45_000,entry.expiresAt),authDeadline:now+25_000,lastCheck:now,checking:false};
    internalStream=t; videoLease=null;
    try {
      const claim=await s.manager.claimLiveInternalVideo(bot,lease.quality,() => internalStream===t && !t.stopping && internalEnabled() && reservationEnabled() && sessionStillValid(k,entry) && Date.now()<Math.min(t.expiresAt,t.authDeadline,proofExpiry,lease.expiresAt) && bot.getCurrentChannelId()===channelId && (!!publisherGrant && grantAlive(publisherGrant)));
      t.sessionId=claim.sessionId;
      if (t.stopping) endInternal(t);
      const result=await claim.completion;
      if (result.alreadyRunning || !bot.ownsLiveInternalVideo(claim.sessionId) || t.stopping || !sessionStillValid(k,entry) || Date.now()>=Math.min(t.expiresAt,t.authDeadline)) { endInternal(t); return res.status(409).json({error:'Start no longer valid'}); }
      t.expiresAt=Math.min(Date.now()+30_000,entry.expiresAt);
      console.log('[TS6Live] Internal owned stream started on bot '+input.botId);
      return res.json({started:true,botId:t.botId,expiresAt:t.expiresAt});
    } catch { endInternal(t); return res.status(409).json({error:'Internal stream start failed'}); }
    finally { t.starting=false; if (t.stopping) endInternal(t); }
  }
  const t=internalStream;
  if (!t || !ownInternal(t,k,input)) return fail(res);
  if (input.action==='stop') { endInternal(t,'signed_client_stop'); return res.status(202).json({stopping:true}); }
  if (input.action!=='heartbeat' || t.stopping || t.starting || !t.sessionId || !t.bot.ownsLiveInternalVideo(t.sessionId) || channelId!==t.channelId || t.bot.getCurrentChannelId()!==channelId || Date.now()>=Math.min(t.expiresAt,t.authDeadline)) { endInternal(t,'signed_heartbeat_rejected'); return fail(res,'signed_heartbeat_rejected'); }
  // TS6_LIVE_WATCHDOG_V8: only a valid signed, owned streaming heartbeat renews the session.
  const now=Date.now();
  entry.expiresAt=Math.min(now+READ_SESSION_TTL,entry.hardExpiresAt);
  t.expiresAt=Math.min(now+30_000,entry.expiresAt);
  t.authDeadline=now+25_000;
  return res.json({active:true,botId:t.botId,expiresAt:t.expiresAt,sessionExpiresAt:entry.expiresAt});
}

// Secure ingest authorization and publisher lifecycle.
const secureIngestEnabled = () => liveEnabled();
const secretValue = (name:string) => process.env[name] ?? '';
const digest = (x:string) => createHash('sha256').update(x).digest();
const safeEqual = (x:unknown,y:string) => typeof x==='string' && y.length===64 && timingSafeEqual(digest(x),digest(y));
const normalizedIp=(ip:string)=>ip.replace(/^::ffff:/,'');
async function matchesHost(ip:unknown,host:string) {
  if (typeof ip!=='string' || !ip) return false;
  try { return (await lookup(host,{all:true})).some(a=>normalizedIp(a.address)===normalizedIp(ip)); }
  catch { return false; }
}
type PublisherGrant = { s:InternalServices; k:string; entry:ReadSession; botId:number; leaseId:string; channelId:number; hash:Buffer; deadline:number; publisherId:string|null; cancelled:boolean; bitrate:IngressBitrate; bitrateRejected:boolean; firewallIp:string };
let publisherGrant:PublisherGrant|null=null;
function grantAlive(g:PublisherGrant) {
  if (publisherGrant!==g || g.cancelled || !secureIngestEnabled() || !reservationEnabled() || !sessionStillValid(g.k,g.entry)) return false;
  const bot=g.s.manager.getBot(g.botId);
  if (!bot || bot.getCurrentChannelId()!==g.channelId) return false;
  const t=internalStream;
  if (t && t.k===g.k && t.leaseId===g.leaseId && t.botId===g.botId) return !t.stopping && Date.now()<Math.min(t.expiresAt,t.authDeadline) && t.bot===bot;
  return !!videoLease && videoLease.id===g.leaseId && videoLease.sessionKey===g.k && Date.now()<videoLease.expiresAt && (g.publisherId!==null || Date.now()<g.deadline);
}
const apiKinds=['rtmp','rtmps'] as const;
type ApiKind=typeof apiKinds[number];
async function ingestApi(path:string,method='GET') {
  const pass=secretValue('TS6_LIVE_INGEST_API_PASS');
  if (!/^[a-f0-9]{64}$/.test(pass)) throw new Error('Control API not configured');
  const r=await fetch('http://ts6-live-ingest:9997/v3/'+path,{method,headers:{Authorization:'Basic '+Buffer.from('ts6-live:'+pass).toString('base64')},signal:AbortSignal.timeout(3000),redirect:'error'});
  if (!r.ok) throw new Error('Control API unavailable');
  return r;
}
async function publishers(kind:ApiKind) {
  const r=await ingestApi(kind+'/conns/list');
  const data=await r.json() as {items?:{id:string;state:string;inboundBytes?:number;bytesReceived?:number}[]|null;pageCount?:number};
  if ((data.pageCount??1)>1 || (data.items!==null && !Array.isArray(data.items))) throw new Error('Invalid connection list');
  return (data.items??[]).filter(x=>x.state==='publish');
}
// TS6_LIVE_FIREWALL_V16C: authenticated proxy IP and expiring grant snapshot.
// This stage does not activate the host firewall or accept client-supplied forwarding headers.
function firewallClientIp(res:Response):string|null {
  try {
    const secret=firewallReadFile('/run/ts6-live-proxy-secret','utf8').trim();
    return authenticateProxyIp(
      secret,
      res.req.get('X-TS6-Live-Proxy-Secret'),
      res.req.get('X-TS6-Live-Client-IP'),
    );
  } catch { return null; }
}
function writeFirewallSnapshot() {
  const g=publisherGrant;
  let data:{ip:string;expiresAt:number}|null=null;
  if (g && grantAlive(g)) {
    const now=Date.now();
    const t=internalStream;
    const expiry=t && t.k===g.k && t.leaseId===g.leaseId && t.botId===g.botId
      ? Math.min(t.expiresAt,t.authDeadline,g.entry.expiresAt,now+30_000)
      : Math.min(g.deadline,videoLease?.expiresAt??0,g.entry.expiresAt,now+30_000);
    if (expiry>now) data={ip:g.firewallIp,expiresAt:expiry};
  }
  writeFileSync('/run/ts6-live-firewall/grant.json.tmp',JSON.stringify(data),{mode:0o600});
  renameSync('/run/ts6-live-firewall/grant.json.tmp','/run/ts6-live-firewall/grant.json');
}
async function issuePublisher(s:InternalServices,k:string,entry:ReadSession,input:LeaseAction,channelId:number,proofExpiry:number,res:Response) {
  const firewallIp=firewallClientIp(res);
  if (!firewallIp) return res.status(403).json({error:'Trusted HTTPS proxy required'});
  if (!secureIngestEnabled()) return res.status(404).json({error:'Not available'});
  const lease=videoLease;
  if (!lease || lease.id!==input.leaseId || lease.sessionKey!==k || lease.botId!==input.botId || lease.channelId!==channelId || publisherGrant || internalStream) return res.status(409).json({error:'Reservation unavailable'});
  try {
    const connections=await Promise.all(apiKinds.map(publishers));
    if (connections.some(x=>x.length)) return res.status(409).json({error:'Publisher busy'});
  } catch { return res.status(503).json({error:'Ingest unavailable'}); }
  const bot=s.manager.getBot(input.botId);
  if (videoLease!==lease || publisherGrant || internalStream || !secureIngestEnabled() || !sessionStillValid(k,entry) || Date.now()>=Math.min(lease.expiresAt,proofExpiry) || !bot || bot.status!=='connected' || bot.mediaSession || bot.automation?.active || bot.getCurrentChannelId()!==channelId) return fail(res);
  try { s.manager.assertVideoCanStart(bot,[]); } catch { return res.status(409).json({error:'Video busy'}); }
  const raw=randomBytes(32).toString('hex');
  const deadline=Math.min(Date.now()+30_000,lease.expiresAt,entry.expiresAt);
  publisherGrant={s,k,entry,botId:input.botId,leaseId:lease.id,channelId,hash:digest(raw),deadline,publisherId:null,cancelled:false,bitrate:new IngressBitrate(ingressLimitKbps(lease.quality.bitrateKbps)),bitrateRejected:false,firewallIp};
  console.log('[TS6Live] Publisher grant issued for bot '+input.botId+'; ingress limit '+publisherGrant.bitrate.limitKbps+' kbit/s; FIREWALL_V16C IPv'+firewallIsIP(firewallIp));
  return res.json({publishToken:raw,path:'test',expiresAt:deadline});
}
async function ingestCallback(req:Request,res:Response) {
  const deny=()=>res.status(403).end();
  const secret=secretValue('TS6_LIVE_INGEST_CALLBACK_SECRET');
  if (!safeEqual(req.params.secret,secret) || !await matchesHost(req.socket.remoteAddress,'ts6-live-ingest')) return deny();
  const b=req.body;
  if (!b || typeof b!=='object') return deny();
  // Keep the control API usable for cleanup even when new grants are disabled.
  if (b.action==='api') return b.user==='ts6-live' && safeEqual(b.password,secretValue('TS6_LIVE_INGEST_API_PASS')) ? res.status(200).end() : deny();
  if (!secureIngestEnabled() || b.path!=='test') return deny();
  if (b.action==='read') {
    if (b.protocol!=='rtmp' && b.protocol!=='hls') return deny();
    if (await matchesHost(b.ip,'sidecar') || await matchesHost(b.ip,'backend')) return res.status(200).end();
    return deny();
  }
  if (b.action!=='publish' || b.protocol!=='rtmp' || typeof b.id!=='string' || !/^[a-f0-9-]{36}$/i.test(b.id)) return deny();
  const g=publisherGrant;
  const raw=typeof b.token==='string' && b.token ? b.token : new URLSearchParams(typeof b.query==='string'?b.query:'').get('token');
  if (!g || g.publisherId || !grantAlive(g) || Date.now()>=g.deadline || typeof raw!=='string' || !/^[a-f0-9]{64}$/.test(raw) || !timingSafeEqual(digest(raw),g.hash)) return deny();
  const identity=await readSessionIdentity(g.s,g.k,g.entry);
  if (!identity || identity.channelId!==g.channelId || !grantAlive(g) || g.publisherId || Date.now()>=g.deadline) return deny();
  // No await: a token is consumed exactly once, even with concurrent requests.
  g.publisherId=b.id;
  console.log('[TS6Live] One-time publisher accepted');
  return res.status(200).end();
}
async function securePublisherReady(k:string,input:LeaseAction) {
  const g=publisherGrant;
  if (!g || !g.publisherId || g.k!==k || g.botId!==input.botId || g.leaseId!==input.leaseId || !grantAlive(g)) return false;
  try {
    const [plain,tls]=await Promise.all([publishers('rtmp'),publishers('rtmps')]);
    return grantAlive(g) && plain.length===0 && tls.length===1 && tls[0].id===g.publisherId;
  } catch { return false; }
}
let ingestChecking=false;
const ingestTimer=setInterval(()=>{
  if ((!liveEnabled() && !publisherGrant && !internalStream) || ingestChecking) return;
  ingestChecking=true;
  void (async()=>{
    const g=publisherGrant;
    const observedStream=internalStream;
    if (g && !grantAlive(g)) {
      if (!g.cancelled) console.warn('[TS6Live] STOP_V16E bot='+g.botId+' reason=grant_invalid sessionValid='+sessionStillValid(g.k,g.entry)+' streamPresent='+Boolean(internalStream)+' streamStopping='+Boolean(internalStream?.stopping)+' botChannelMatches='+(g.s.manager.getBot(g.botId)?.getCurrentChannelId()===g.channelId));
      g.cancelled=true;
    }
    const all=await Promise.all(apiKinds.map(async kind=>({kind,items:await publishers(kind)})));
    // Any plaintext publisher or publisher without a matching live grant is disconnected.
    for (const {kind,items} of all) for (const item of items) {
      const current=publisherGrant;
      // TS6_LIVE_BITRATE_V14: enforce the signed grant's total ingress rate.
      if (kind==='rtmps' && current && grantAlive(current) && current.publisherId===item.id) {
        const result=current.bitrate.observe(item.inboundBytes ?? item.bytesReceived,performance.now());
        if (result.ok) continue;
        current.bitrateRejected=true;
        current.cancelled=true;
        console.warn('[TS6Live] BITRATE_V14 publisher rejected: '+result.reason+'; measured='+String(result.kbps??'unknown')+' kbit/s; limit='+current.bitrate.limitKbps+' kbit/s; bot='+current.botId);
        // Fall through into the existing authorized control API kick path.
      }
      if (!/^[a-f0-9-]{36}$/i.test(item.id)) throw new Error('Invalid publisher id');
      await ingestApi(kind+'/conns/kick/'+encodeURIComponent(item.id),'POST');
      console.log('[TS6Live] Unauthorized or expired publisher disconnected');
    }
    const current=publisherGrant;
    if (current && !grantAlive(current)) {
      current.cancelled=true;
      const remaining=await Promise.all(apiKinds.map(publishers));
      if (publisherGrant===current && remaining.every(items=>items.length===0)) {
        if (current.bitrateRejected && videoLease && videoLease.id===current.leaseId && videoLease.sessionKey===current.k) videoLease=null;
        publisherGrant=null;
        console.log('[TS6Live] Publisher grant released');
      }
    }
    const t=internalStream;
    if (t && t===observedStream && secureIngestEnabled() && (!publisherGrant || !grantAlive(publisherGrant) || !all.find(x=>x.kind==='rtmps')?.items.some(x=>x.id===publisherGrant?.publisherId))) endInternal(t,!publisherGrant?'publisher_missing':!grantAlive(publisherGrant)?'publisher_invalid':'publisher_connection_missing');
    writeFirewallSnapshot();
    // Fresh only after a successful Control API sweep, including required kicks.
    writeFileSync('/tmp/ts6-live-watchdog.tmp', String(Date.now()), {mode:0o600});
    renameSync('/tmp/ts6-live-watchdog.tmp','/tmp/ts6-live-watchdog');
  })().catch(()=>{
    console.warn('[TS6Live] STOP_V16E reason=ingest_sweep_exception');
    if (publisherGrant) publisherGrant.cancelled=true;
    if (internalStream) endInternal(internalStream,'ingest_sweep_exception');
    try { writeFirewallSnapshot(); } catch { /* host must treat stale or missing snapshot as closed */ }
    // Fail closed; do not allow a new grant before Control API cleanup succeeds.
  }).finally(()=>{ingestChecking=false;});
},2000);
ingestTimer.unref();

const parseError: ErrorRequestHandler = (_err,_req,res,_next) => { res.status(400).json({error:'Invalid request'}); };
ts6LivePairingRoutes.use(parseError);
ts6LivePairingRoutes.use((_req,res) => { res.status(404).json({error:'Not available'}); });
