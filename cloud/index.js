/**
 * cloud/index.js — CLOUD BACKEND (application layer)
 * --------------------------------------------------
 *  - Runs the cloud MQTT broker (aedes, port 1884). Only the gateway may
 *    connect (username/password) and it may only publish to farm/cloud/... .
 *  - Every message on farm/cloud/telemetry and farm/cloud/alerts is stored
 *    (cloud/ingest.js) with received_at = server time and de-duplicated.
 *  - Serves the dashboard + REST API (Express, port 3000).
 *  - Pushes live updates to logged-in browsers over WebSocket (/ws).
 */
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { Aedes } = require('aedes');
const { settings, ROOT } = require('../shared/config');
const clock = require('../shared/clock');
const { makeLogger } = require('../shared/log');
const { openCloudDb, seedReference } = require('./db');
const { Ingest } = require('./ingest');
const { makeAuth } = require('./auth');
const { makeApi } = require('./api');

const log = makeLogger('cloud');
const GW = settings.gatewayId;
const GW_PASSWORD = process.env.GATEWAY_MQTT_PASSWORD || 'gw01-demo-secret';
const GW_CLIENT_ID = `gateway-${GW}`;

fs.mkdirSync(settings.dataDir, { recursive: true });
const db = openCloudDb(path.join(settings.dataDir, 'cloud.db'));
seedReference(db); // no-op if start.js already seeded it
const ingest = new Ingest(db, clock.now);
const auth = makeAuth(db);

// ===========================================================================
// WebSocket push
// ===========================================================================
let wss;
function broadcast(obj) {
  if (!wss) return;
  const text = JSON.stringify(obj);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(text);
}

// ===========================================================================
// Gateway state as seen from the cloud
// ===========================================================================
const gwState = { online: false, since: null, buffered: null, internet_up: null, last_status: null };
function setGatewayOnline(online) {
  if (gwState.online === online) return;
  gwState.online = online;
  gwState.since = clock.isoSec(clock.now());
  log.info(`gateway ${GW} is ${online ? 'ONLINE' : 'OFFLINE'}`);
  broadcast({ type: 'gateway', ...gwState });
}

// Demo shortcut: ask the gateway's local console how many messages it is
// buffering (in reality the cloud cannot see this while the link is down).
const gatewayUrl = `http://127.0.0.1:${settings.gatewayHttpPort}`;
setInterval(async () => {
  try {
    const s = await (await fetch(`${gatewayUrl}/api/status`)).json();
    const changed = s.buffered !== gwState.buffered || s.internet_up !== gwState.internet_up;
    gwState.buffered = s.buffered;
    gwState.internet_up = s.internet_up;
    if (changed) broadcast({ type: 'gateway', ...gwState });
  } catch {
    gwState.buffered = null; // gateway process not running
  }
}, 1000);

let broker;
const gateway = {
  isOnline: () => gwState.online,
  status: () => ({ gateway_id: GW, ...gwState }),
  sendCommand(cmd) {
    broker.publish({ cmd: 'publish', topic: `farm/cloud/commands/${GW}`, payload: Buffer.from(JSON.stringify(cmd)), qos: 1, retain: false, dup: false }, () => {});
  },
  async setInternet(up) {
    const r = await fetch(`${gatewayUrl}/api/sim/internet`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(typeof up === 'boolean' ? { up } : {}),
    });
    const s = await r.json();
    gwState.internet_up = s.internet_up;
    gwState.buffered = s.buffered;
    broadcast({ type: 'gateway', ...gwState });
    return s;
  },
};

// ===========================================================================
// Cloud MQTT broker
// ===========================================================================
async function startBroker() {
  broker = await Aedes.createBroker({ id: 'cloud' });

  // Security: only the registered gateway may connect.
  broker.authenticate = (client, username, password, done) => {
    const ok = username === GW && password && password.toString() === GW_PASSWORD;
    if (!ok) log.warn(`refused MQTT login from client ${client.id}`);
    done(null, ok);
  };
  // ... and may only publish into its own namespace.
  broker.authorizePublish = (client, packet, done) => {
    const allowed = ['farm/cloud/telemetry', 'farm/cloud/alerts', `farm/cloud/gateway/${GW}/status`];
    done(client && allowed.includes(packet.topic) ? null : new Error('publish not allowed'));
  };
  broker.authorizeSubscribe = (client, sub, done) => {
    done(null, sub.topic === `farm/cloud/commands/${GW}` ? sub : null);
  };

  broker.on('client', (c) => { if (c.id === GW_CLIENT_ID) setGatewayOnline(true); });
  broker.on('clientDisconnect', (c) => { if (c.id === GW_CLIENT_ID) setGatewayOnline(false); });

  broker.on('publish', (packet, client) => {
    if (!client) return;
    try {
      const msg = JSON.parse(packet.payload.toString());
      if (packet.topic === 'farm/cloud/telemetry') {
        const r = ingest.telemetry(msg);
        if (r.kind === 'duplicate') log.info(`duplicate dropped: ${msg.device_id} seq ${msg.seq}`);
        broadcast({ type: 'telemetry', kind: r.kind, cow_id: r.cow_id, shelter_id: r.shelter_id, buffered: !!msg.flags?.buffered });
      } else if (packet.topic === 'farm/cloud/alerts') {
        const r = ingest.alert(msg);
        if (r.kind === 'alert_new') {
          log.info(`alert stored: [${msg.severity}] ${msg.message}${msg.buffered ? ' (arrived from gateway buffer)' : ''}`);
          broadcast({ type: 'alert', alert: msg });
        } else if (r.kind === 'alert_clear') broadcast({ type: 'alert_clear', alert_id: msg.alert_id });
      } else if (packet.topic.endsWith('/status')) {
        gwState.last_status = msg;
        if (msg.online === false) setGatewayOnline(false); // Last Will delivered by the broker
      }
    } catch (e) {
      log.error('failed to ingest message', e.message);
    }
  });

  await new Promise((resolve, reject) => {
    const srv = net.createServer(broker.handle);
    srv.once('error', reject);
    srv.listen(settings.cloudMqttPort, '127.0.0.1', resolve);
  });
  log.info(`cloud MQTT broker listening on mqtt://localhost:${settings.cloudMqttPort}`);
}

// ===========================================================================
// HTTP: dashboard + API + WebSocket
// ===========================================================================
function startHttp() {
  const app = express();
  app.use(express.json());
  // Security headers: no framing, no MIME sniffing.
  app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use('/api', makeApi({ db, auth, now: clock.now, ingest, gateway }));
  // Libraries served from node_modules, so the dashboard works without a CDN.
  app.use('/vendor/leaflet', express.static(path.join(ROOT, 'node_modules/leaflet/dist')));
  app.use('/vendor/chartjs', express.static(path.join(ROOT, 'node_modules/chart.js/dist')));
  // Send people who are not logged in to the login page.
  app.get(['/', '/index.html'], (req, res, next) => (auth.userFromRequest(req) ? next() : res.redirect('/login.html')));
  app.use(express.static(path.join(__dirname, 'public')));

  const server = http.createServer(app);
  wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    // Only logged-in users get live updates.
    if (!req.url.startsWith('/ws') || !auth.userFromRequest(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'hello', sim_now: clock.now(), gateway: gwState }));
    });
  });
  server.on('error', (e) => {
    log.error(e.code === 'EADDRINUSE' ? `port ${settings.cloudHttpPort} is already in use` : e.message);
    process.exit(1);
  });
  server.listen(settings.cloudHttpPort, () => log.info(`dashboard on http://localhost:${settings.cloudHttpPort}`));
}

startBroker()
  .then(startHttp)
  .catch((e) => {
    log.error(e.code === 'EADDRINUSE' ? `port in use: ${e.message}` : e);
    process.exit(1);
  });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
