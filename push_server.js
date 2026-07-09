// ═══════════════════════════════════════════════════════════════════════════════
//  Flowy Budget — APNs Push-to-Update Backend
// ═══════════════════════════════════════════════════════════════════════════════
//
//  Endpoints:
//    POST /register-token   — Store a push token linked to an activity ID
//    POST /update-activity  — Push a new ContentState to a Live Activity via APNs
//    GET  /health           — Health check
//
//  Environment variables:
//    PORT                  — Server port (default 3000)
//    PUSH_API_SECRET       — Shared secret for request validation
//    APNS_KEY_ID           — 10-char key ID from Apple Developer
//    APNS_TEAM_ID          — 10-char team ID from Apple Developer
//    APNS_KEY_PATH         — Path to .p8 file (default ./AuthKey.p8)
//    APNS_TOPIC_PREFIX     — Bundle ID (default com.cosa.CostGuard)
//    APNS_USE_SANDBOX      — Default APNs environment (default true; per-token
//                            isSandbox from the client overrides this)
//
//  APNs environment routing:
//    Each token stored by register-token includes an isSandbox flag sent by the
//    client. Sandbox tokens (DEBUG builds from Xcode) are routed to
//    api.sandbox.push.apple.com. Production tokens (Release/TestFlight builds)
//    are routed to api.push.apple.com.
//
// ═══════════════════════════════════════════════════════════════════════════════

const express = require('express');
const http2 = require('http2');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

// ── Configuration ─────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
const PUSH_API_SECRET = process.env.PUSH_API_SECRET;
const APNS_KEY_ID = process.env.APNS_KEY_ID;
const APNS_TEAM_ID = process.env.APNS_TEAM_ID;
const APNS_KEY_PATH = process.env.APNS_KEY_PATH || path.join(__dirname, 'AuthKey.p8');
const TOPIC = (process.env.APNS_TOPIC_PREFIX || 'com.cosa.CostGuard') + '.push-type.liveactivity';
const DEFAULT_SANDBOX = process.env.APNS_USE_SANDBOX !== 'false'; // default true

// ── Token Store ───────────────────────────────────────────────────────────────

// In-memory store. Replace with Redis / DB in production.
const tokenStore = new Map();

// ── Express App ───────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

// ── Logging helper ─────────────────────────────────────────────────────────────
// Writes to stderr so logs appear in cPanel's stderr.log.
function logAPNs(...args) {
  const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  const line = `[APNs ${new Date().toISOString()}] ${msg}`;
  console.log(line);    // stdout
  process.stderr.write(line + '\n'); // stderr for cPanel
}

// Safe JSON parse helper for APNs error body
function tryParseJSON(str) {
  try { return JSON.parse(str); } catch { return null; }
}

// Validate X-API-Key header on protected endpoints
function requireAuth(req, res, next) {
  const key = req.get('X-API-Key');
  if (!PUSH_API_SECRET || key === PUSH_API_SECRET) {
    return next();
  }
  return res.status(401).json({ error: 'unauthorized' });
}

// ── POST /register-token ──────────────────────────────────────────────────────
//
//  Body: { pushToken: string, activityId: string, isSandbox?: boolean }
//  Stores the push token associated with a Live Activity.
//  isSandbox is auto-detected from the client build config — when true, the
//  backend routes pushes to api.sandbox.push.apple.com instead of the
//  production endpoint.

app.post('/register-token', requireAuth, (req, res) => {
  const { pushToken, activityId, contentState, isSandbox } = req.body;

  if (!pushToken) {
    return res.status(400).json({ error: 'missing pushToken' });
  }

  // Store a placeholder contentState so the heartbeat can push even before
  // the first explicit update-activity call. Without this, tokens registered
  // here have no lastContentState and are skipped by the heartbeat entirely.
  const resolvedSandbox = isSandbox !== undefined ? isSandbox : DEFAULT_SANDBOX;
  tokenStore.set(pushToken, {
    activityId: activityId || 'unknown',
    registeredAt: Date.now(),
    lastSeen: Date.now(),
    isSandbox: resolvedSandbox,
    apnsTopic: req.body.apnsTopic || TOPIC,
    lastContentState: contentState || {
      dailyBudgetRemaining: 0,
      spentToday: 0,
      statusColor: 'green',
      currencyCode: 'USD',
      presetAmounts: [5, 10, 20, 50],
      isPremium: false,
      isGoalMode: false,
      goalTitle: '',
      goalSaved: 0,
      goalTarget: 0
    }
  });

  const env = resolvedSandbox ? 'sandbox' : 'production';
  logAPNs(`register-token: ${pushToken.substring(0, 16)}... (${env}, activity: ${activityId || 'unknown'})`);
  logAPNs(`register-token: Total stored tokens: ${tokenStore.size}`);

  res.json({ ok: true, stored: tokenStore.size });
});

// ── POST /update-activity ─────────────────────────────────────────────────────
//
//  Body: { pushToken: string, contentState: object, event?: string, isSandbox?: boolean }
//  Builds the APNs payload and pushes it to Apple's servers.
//  event: "update" (default) or "end"
//  isSandbox: APNs environment override — only used when creating a new entry
//  (existing tokens keep their registered isSandbox value)

app.post('/update-activity', requireAuth, async (req, res) => {
  const { pushToken, contentState, event = 'update', isSandbox } = req.body;

  if (!pushToken) {
    return res.status(400).json({ error: 'missing pushToken' });
  }
  if (!contentState || typeof contentState !== 'object') {
    return res.status(400).json({ error: 'missing or invalid contentState' });
  }

  // Update last-seen timestamp and persist content state for heartbeat
  if (tokenStore.has(pushToken)) {
    const entry = tokenStore.get(pushToken);
    entry.lastSeen = Date.now();
    entry.lastContentState = contentState;
    // Don't override isSandbox — preserve the original from register-token
  } else {
    tokenStore.set(pushToken, {
      activityId: 'unknown',
      registeredAt: Date.now(),
      lastSeen: Date.now(),
      isSandbox: isSandbox !== undefined ? isSandbox : DEFAULT_SANDBOX,
      apnsTopic: req.body.apnsTopic || TOPIC,
      lastContentState: contentState
    });
  }

  try {
    await sendAPNsPush(pushToken, contentState, event);
    logAPNs(`Push sent — token: ${pushToken.substring(0, 16)}..., event: ${event}`);
    res.json({ ok: true });
  } catch (err) {
    logAPNs(`Push FAILED — token: ${pushToken.substring(0, 16)}..., error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /unregister-token ────────────────────────────────────────────────────
//
//  Body: { pushToken: string }
//  Removes a push token from the store so heartbeats stop immediately.
//  Called when the client explicitly ends its Live Activity.

app.post('/unregister-token', requireAuth, (req, res) => {
  const { pushToken } = req.body;

  if (!pushToken) {
    return res.status(400).json({ error: 'missing pushToken' });
  }

  const existed = tokenStore.delete(pushToken);
  logAPNs(`unregister-token: ${pushToken.substring(0, 16)}... ${existed ? 'deleted' : 'not found'}`);
  logAPNs(`unregister-token: Total stored tokens: ${tokenStore.size}`);

  res.json({ ok: true, removed: existed });
});

// ── GET /health ───────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  const sandboxCount = Array.from(tokenStore.values()).filter(e => e.isSandbox).length;
  const prodCount = tokenStore.size - sandboxCount;
  res.json({
    ok: true,
    tokensStored: tokenStore.size,
    sandboxTokens: sandboxCount,
    productionTokens: prodCount,
    sandboxEndpoint: APNS_SANDBOX_HOST,
    productionEndpoint: APNS_PRODUCTION_HOST,
    topic: TOPIC,
    defaultSandbox: DEFAULT_SANDBOX
  });
});

// ── Heartbeat ───────────────────────────────────────────────────────────────────
//
// Periodically sends silent APNs updates to all registered tokens to reset the
// ActivityKit expiration timer and keep the Dynamic Island alive.

const HEARTBEAT_INTERVAL_MS = 1000 * 60 * 30; // 30 min — 3 attempts within the 1h stale window to survive 1-2 missed pushes

/**
 * Iterates through the token store and sends a silent APNs "update" push
 * for every token that has a saved contentState.
 */
async function sendHeartbeats() {
  const tokens = Array.from(tokenStore.entries());
  if (tokens.length === 0) {
    logAPNs(`Heartbeat: No tokens to refresh`);
    return;
  }

  logAPNs(`Heartbeat: Starting refresh for ${tokens.length} token(s)`);
  let sent = 0;
  let failed = 0;

  for (const [pushToken, entry] of tokens) {
    if (!entry.lastContentState) {
      logAPNs(`Heartbeat: Skipping token ${pushToken.substring(0, 16)}... — no contentState saved`);
      continue;
    }

    try {
      await sendAPNsPush(pushToken, entry.lastContentState, 'update');
      logAPNs(`Heartbeat sent to token: ${pushToken.substring(0, 16)}...`);
      sent++;
    } catch (err) {
      logAPNs(`Heartbeat FAILED for token ${pushToken.substring(0, 16)}...: ${err.message}`);
      failed++;
    }
  }

  logAPNs(`Heartbeat: Complete — ${sent} sent, ${failed} failed, ${tokens.length} total`);
}

// ── Server ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n  🚀 Flowy Budget Push API running on port ${PORT}`);
  console.log(`  📡 APNs targets:`);
  console.log(`       sandbox:    ${APNS_SANDBOX_HOST}`);
  console.log(`       production: ${APNS_PRODUCTION_HOST}`);
  console.log(`  📡 Topic:         ${TOPIC}`);
  console.log(`  🔑 Default env:   ${DEFAULT_SANDBOX ? 'sandbox' : 'production'} (per-token overrides via isSandbox flag)`);
  console.log(`  🗄️  Token store:   in-memory (${tokenStore.size} tokens)`);
  console.log(`  💓 Heartbeat:     every ${HEARTBEAT_INTERVAL_MS / 3600000}h (next run in ${HEARTBEAT_INTERVAL_MS / 3600000}h)\n`);
});

// ── Schedule Heartbeat ────────────────────────────────────────────────────────
//
// Using native setInterval — no external cron dependencies.

// Fire immediately on startup to refresh any stale activities
setTimeout(async () => {
  logAPNs('Heartbeat: Running initial refresh on startup...');
  try {
    await sendHeartbeats();
  } catch (err) {
    logAPNs('Heartbeat: Initial refresh failed —', err.message);
  }
}, 5000); // 5s delay to ensure the server is settled

// Schedule recurring heartbeat every 4 hours
setInterval(sendHeartbeats, HEARTBEAT_INTERVAL_MS);

// ── APNs HTTP/2 Connection Pool ───────────────────────────────────────────────
//
// Maintains separate connections for sandbox and production APNs endpoints.
// Reconnects automatically on error/close.
// The iOS client tells us which environment its token belongs to via the
// register-token isSandbox flag.
//
// IMPORTANT: When a stream times out the entire session is destroyed so that
// subsequent requests don't pile up on a broken connection.

const APNS_SANDBOX_HOST = 'api.sandbox.push.apple.com';
const APNS_PRODUCTION_HOST = 'api.push.apple.com';

const apnsClients = {};
const pushQueues = {};    // one serial queue per host

/**
 * Returns an HTTP/2 session for the given APNs environment.
 * If the current session is closed or errored, a new one is created.
 */
function getAPNsClient(sandbox) {
  const host = sandbox ? APNS_SANDBOX_HOST : APNS_PRODUCTION_HOST;
  const client = apnsClients[host];
  if (client && !client.closed) return client;
  apnsClients[host] = http2.connect(`https://${host}:443`);
  apnsClients[host].on('error', (err) => {
    logAPNs(`HTTP/2 session error (${host}): ${err.message}`);
    delete apnsClients[host];
  });
  apnsClients[host].on('close', () => {
    delete apnsClients[host];
  });
  return apnsClients[host];
}

/**
 * Destroys the current HTTP/2 session for the given environment so the next
 * call to getAPNsClient() creates a fresh connection. Used after timeouts or
 * connection errors to prevent cascading failures.
 */
function destroyAPNsClient(sandbox) {
  const host = sandbox ? APNS_SANDBOX_HOST : APNS_PRODUCTION_HOST;
  const client = apnsClients[host];
  if (client) {
    delete apnsClients[host];
    try { client.destroy(); } catch (_) {}
    logAPNs(`HTTP/2 session destroyed (${host})`);
  }
}

// ── Token Cleanup Helper ───────────────────────────────────────────────────────

/**
 * Returns true if the APNs error is transient and should be retried.
 */
function isTransientAPNsError(err) {
  const msg = err.message || '';
  // 5xx server errors, timeouts, and connection issues are transient
  return msg.includes('503') || msg.includes('500') ||
         msg.includes('timed out') || msg.includes('connection');
}

// ═══════════════════════════════════════════════════════════════════════════════
//  APNs Push Implementation
// ═══════════════════════════════════════════════════════════════════════════════

// ── Provider Token Cache ──────────────────────────────────────────────────────
//
// Apple enforces a limit on how often the provider token can be updated
// ("TooManyProviderTokenUpdates"). Reuse the same token for up to 30 minutes
// instead of generating a new one for every push.

let cachedProviderToken = null;
let cachedProviderTokenExpiry = 0;

/**
 * Generates a JSON Web Token (ES256) for APNs provider authentication.
 * The token is valid for 1 hour. Apple recommends reusing it within that window.
 * Caches the token and reuses it for 30 min to avoid TooManyProviderTokenUpdates.
 */
function generateProviderToken() {
  const now = Math.floor(Date.now() / 1000);

  // Reuse cached token if it's less than 30 minutes old
  if (cachedProviderToken && now < cachedProviderTokenExpiry) {
    return cachedProviderToken;
  }
  if (!APNS_KEY_ID || !APNS_TEAM_ID) {
    throw new Error('APNS_KEY_ID and APNS_TEAM_ID environment variables are required');
  }

  // Read the .p8 private key file
  let privateKey;
  try {
    privateKey = fs.readFileSync(APNS_KEY_PATH, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read APNs private key at ${APNS_KEY_PATH}: ${err.message}`);
  }

  const token = jwt.sign(
    {
      iss: APNS_TEAM_ID,
      iat: now
    },
    privateKey,
    {
      algorithm: 'ES256',
      header: {
        alg: 'ES256',
        kid: APNS_KEY_ID
      }
    }
  );

  // Cache for 30 minutes to avoid TooManyProviderTokenUpdates
  cachedProviderToken = token;
  cachedProviderTokenExpiry = now + 1800; // 30 min from now

  return token;
}

/**
 * Enqueues a push on the per-host serial queue to prevent overwhelming the
 * HTTP/2 connection with concurrent streams.
 *
 * @param {boolean} sandbox - Which APNs host to target
 * @param {Function} fn - Async function performing the actual push
 * @returns {Promise<void>}
 */
function enqueuePush(sandbox, fn) {
  const host = sandbox ? APNS_SANDBOX_HOST : APNS_PRODUCTION_HOST;
  if (!pushQueues[host]) {
    pushQueues[host] = Promise.resolve();
  }
  return pushQueues[host] = pushQueues[host].then(fn, fn);
}

/**
 * Performs a single HTTP/2 request to APNs (no retry).
 * Runs on the per-host serial queue to avoid overwhelming the connection.
 *
 * @param {string} pushToken
 * @param {string} payload - Serialized JSON payload
 * @param {string} providerToken - JWT provider authentication token
 * @param {boolean} sandbox - Use sandbox APNs endpoint when true
 * @returns {Promise<void>}
 */
function doAPNsPush(pushToken, payload, providerToken, sandbox, resolvedTopic) {
  return enqueuePush(sandbox, () => doAPNsPushInternal(pushToken, payload, providerToken, sandbox, resolvedTopic));
}

/**
 * Internal implementation of a single APNs HTTP/2 push.
 * When a stream times out the entire session is destroyed so subsequent
 * requests don't pile up on a broken connection.
 */
function doAPNsPushInternal(pushToken, payload, providerToken, sandbox, resolvedTopic) {
  const env = sandbox ? 'sandbox' : 'production';
  const client = getAPNsClient(sandbox);

  return new Promise((resolve, reject) => {
    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${pushToken}`,
      'authorization': `bearer ${providerToken}`,
      'apns-push-type': 'liveactivity',
      'apns-topic': resolvedTopic,
      'apns-priority': '5',      // Required for Live Activities
      'content-length': Buffer.byteLength(payload).toString()
    });

    let responseBody = '';
    let settled = false;

    let finish = (err, result) => {
      if (settled) return;
      settled = true;
      req.destroy();
      if (err) reject(err);
      else resolve(result);
    };

    req.on('response', (headers) => {
      const status = headers[':status'];

      req.on('data', (chunk) => {
        responseBody += chunk;
      });

      req.on('end', () => {
        if (status === 200) {
          finish(null);
        } else {
          const reason = responseBody || `HTTP ${status}`;
          const err = new Error(`APNs error: ${reason}`);

          // ── Token cleanup on permanent APNs errors ──────────────────────
          // 410 Gone: Apple will never accept pushes for this token again.
          // 400 BadDeviceToken: the token is permanently invalid.
          if (status === 410) {
            logAPNs(`Token ${pushToken.substring(0, 16)}... returned 410 Gone (${env}) — deleting from store`);
            tokenStore.delete(pushToken);
            logAPNs(`Token deleted. Store size: ${tokenStore.size}`);
          } else if (status === 400) {
            const body = tryParseJSON(responseBody);
            if (body && body.reason === 'BadDeviceToken') {
              logAPNs(`Token ${pushToken.substring(0, 16)}... is BadDeviceToken (${env}) — deleting from store`);
              tokenStore.delete(pushToken);
              logAPNs(`Token deleted. Store size: ${tokenStore.size}`);
            }
          }
          // ───────────────────────────────────────────────────────────────

          finish(err);
        }
      });
    });

    req.on('error', (err) => {
      finish(new Error(`HTTP/2 connection error: ${err.message}`));
    });

    req.end(payload);

    // Timeout after 10 seconds
    const timer = setTimeout(() => {
      // Destroy the entire session so the next push starts fresh
      destroyAPNsClient(sandbox);
      finish(new Error('APNs request timed out after 10s'));
    }, 10000);

    // Clear timer on settle
    const origFinish = finish;
    finish = (err, result) => {
      clearTimeout(timer);
      origFinish(err, result);
    };
  });
}

/**
 * Sends an APNs push notification using HTTP/2 with retry logic.
 * Routes to sandbox or production APNs based on the token's stored isSandbox flag.
 *
 * @param {string} pushToken - The device-specific push token (hex string)
 * @param {object} contentState - ContentState properties matching CostGuardActivityAttributes.ContentState
 * @param {string} event - "update" or "end"
 * @param {number} retries - Max retries for transient errors (default 3)
 */
async function sendAPNsPush(pushToken, contentState, event, retries = 3) {
  // 1. Determine the APNs environment and topic from the token store
  const entry = tokenStore.get(pushToken);
  const sandbox = entry ? entry.isSandbox : DEFAULT_SANDBOX;
  const env = sandbox ? 'sandbox' : 'production';
  const resolvedTopic = entry?.apnsTopic || TOPIC;

  logAPNs(`Sending push to ${sandbox ? APNS_SANDBOX_HOST : APNS_PRODUCTION_HOST} for token ${pushToken.substring(0, 16)}... (${env})`);

  // 2. Generate JWT provider token (refreshed per attempt to avoid expiry)
  const providerToken = generateProviderToken();

  // 3. Construct the APNs payload
  //    CRITICAL: No alert, sound, or badge keys — this must be a silent update.
  const payload = JSON.stringify({
    aps: {
      timestamp: Math.floor(Date.now() / 1000),
      event: event,
      'content-state': contentState
      // NO alert, sound, or badge — silent Live Activity update only
    }
  });

  // 4. Attempt with exponential backoff
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await doAPNsPush(pushToken, payload, providerToken, sandbox, resolvedTopic);
      return; // Success
    } catch (err) {
      // Don't retry permanent errors (410, BadDeviceToken)
      if (err.message.includes('410') || err.message.includes('BadDeviceToken')) {
        throw err;
      }

      if (attempt < retries && isTransientAPNsError(err)) {
        const delay = Math.pow(2, attempt) * 1000; // 2s, 4s, 8s
        logAPNs(`Retry ${attempt}/${retries} for token ${pushToken.substring(0, 16)}... in ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }

      throw err;
    }
  }
}

// ── Export for testing ────────────────────────────────────────────────────────

module.exports = { app, sendAPNsPush, generateProviderToken };
