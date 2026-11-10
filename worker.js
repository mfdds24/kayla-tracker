const FIREBASE_DB_URL = "https://kayla-tracker-7b63f-default-rtdb.europe-west1.firebasedatabase.app/kayla_tracker";
const CORS_HEADERS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
    const url = new URL(request.url);
    if (url.pathname === "/generate-vapid") return Response.json(await generateVapidKeys(), { headers: CORS_HEADERS });
    if (url.pathname === "/test-push" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      ctx.waitUntil((async () => {
        await new Promise(r => setTimeout(r, 5000));
        await broadcastPushToAll(env, { title: body.title || "🍼 Kayla Alert", body: body.body || "Lockscreen Test", tag: "kayla-test" });
      })());
      return Response.json({ ok: true }, { headers: CORS_HEADERS });
    }
    if (url.pathname === "/notify-partner" && request.method === "POST") {
      const payload = await request.json().catch(() => ({}));
      ctx.waitUntil(broadcastPushToAll(env, { title: payload.title, body: payload.body, tag: payload.tag, excludeDeviceId: payload.senderDeviceId }));
      return Response.json({ ok: true }, { headers: CORS_HEADERS });
    }
    if (url.pathname === "/check-schedule") return Response.json(await checkFirebaseAndNotify(env), { headers: CORS_HEADERS });
    return new Response("Kayla Push Worker Active", { headers: CORS_HEADERS });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkFirebaseAndNotify(env));
  }
};

async function checkFirebaseAndNotify(env) {
  const res = await fetch(`${FIREBASE_DB_URL}.json`);
  if (!res.ok) return { error: "Failed to read Firebase" };
  const data = (await res.json()) || {};
  
  const babyName = data.baby_name || "Kayla";
  const intervalHrs = parseFloat(data.feed_interval || "2");
  const logs = Object.keys(data.logs || {}).map(id => ({ id, ...data.logs[id] })).sort((a, b) => b.timestamp - a.timestamp);
  const pushState = data.push_state || {};
  const now = Date.now();
  let triggered = [];

  // A. Feeding Reminder
  const lastFeed = logs.find(l => l.type === "feed" || l.type === "food");
  if (lastFeed) {
    if (now >= (lastFeed.timestamp + intervalHrs * 3600000) && pushState.last_feed_notified_ts !== lastFeed.timestamp) {
      await fetch(`${FIREBASE_DB_URL}/push_state/last_feed_notified_ts.json`, { method: "PUT", body: JSON.stringify(lastFeed.timestamp) });
      await broadcastPushToAll(env, { title: `🍼 ${babyName} — Feed Due Now (${intervalHrs}h)`, body: `It has been ${intervalHrs} hours since the last feed.`, tag: "kayla-feed-due" });
      triggered.push("feed_due");
    }
  }

  // B. Medication Reminder (NEW)
  if (pushState.med_reminder_ts && pushState.med_reminder_ts > 0 && now >= pushState.med_reminder_ts && pushState.last_med_notified_ts !== pushState.med_reminder_ts) {
    await fetch(`${FIREBASE_DB_URL}/push_state/last_med_notified_ts.json`, { method: "PUT", body: JSON.stringify(pushState.med_reminder_ts) });
    await broadcastPushToAll(env, { title: `💊 Medication Due!`, body: `It's time for ${babyName}'s next dose of ${pushState.med_name || 'medication'}.`, tag: "kayla-med-due" });
    triggered.push("med_due");
  }

  // C. Wake Window Reminder
  const sleepEvents = logs.filter(l => l.type === "sleep_start" || l.type === "sleep_end").sort((a, b) => a.timestamp - b.timestamp);
  const isSleeping = sleepEvents.length && sleepEvents[sleepEvents.length - 1].type === "sleep_start";
  if (!isSleeping) {
    const lastWake = logs.find(l => l.type === "sleep_end" || l.type === "feed");
    if (lastWake) {
      const awakeMins = Math.floor((now - lastWake.timestamp) / 60000);
      if (awakeMins >= 90 && awakeMins <= 150 && pushState.last_wake_notified_ts !== lastWake.timestamp) {
        await fetch(`${FIREBASE_DB_URL}/push_state/last_wake_notified_ts.json`, { method: "PUT", body: JSON.stringify(lastWake.timestamp) });
        await broadcastPushToAll(env, { title: `🌙 ${babyName} Awake ${awakeMins} mins`, body: `Approaching the 90–110m wake window limit. Time to wind down!`, tag: "kayla-wake-due" });
        triggered.push("wake_due");
      }
    }
  }
  return { checkedAt: new Date(now).toISOString(), triggered };
}

async function broadcastPushToAll(env, message) {
  const subsObj = (await (await fetch(`${FIREBASE_DB_URL}/push_subscriptions.json`)).json()) || {};
  const payloadStr = JSON.stringify({ title: message.title, body: message.body, tag: message.tag || "kayla-alert", timestamp: Date.now() });
  await Promise.allSettled(Object.entries(subsObj).map(async ([deviceId, item]) => {
    if (message.excludeDeviceId && deviceId === message.excludeDeviceId) return;
    if (!item || !item.subscription || !item.subscription.endpoint) return;
    const status = await sendWebPush(item.subscription, payloadStr, env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT || "mailto:parent@kaylatracker.app");
    if (status === 404 || status === 410) await fetch(`${FIREBASE_DB_URL}/push_subscriptions/${deviceId}.json`, { method: "DELETE" });
  }));
}

async function sendWebPush(subscription, plaintextString, vapidPubB64, vapidPrivB64, subject) {
  const endpointUrl = new URL(subscription.endpoint);
  const vapidJwt = await createVapidJwt(`${endpointUrl.protocol}//${endpointUrl.host}`, subject, vapidPubB64, vapidPrivB64);
  const encryptedBody = await encryptAes128Gcm(new TextEncoder().encode(plaintextString), subscription.keys.p256dh, subscription.keys.auth);
  return (await fetch(subscription.endpoint, { method: "POST", headers: { "Authorization": `vapid t=${vapidJwt}, k=${vapidPubB64}`, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", "TTL": "86400", "Urgency": "high" }, body: encryptedBody })).status;
}

async function createVapidJwt(audience, subject, pubB64, privB64) {
  const pubBytes = base64UrlDecode(pubB64);
  const cryptoKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: base64UrlEncode(pubBytes.slice(1, 33)), y: base64UrlEncode(pubBytes.slice(33, 65)), d: privB64, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 43200, sub: subject })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cryptoKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function encryptAes128Gcm(plaintext, p256dhB64, authB64) {
  const uaPublic = base64UrlDecode(p256dhB64), authSecret = base64UrlDecode(authB64);
  const asKeyPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []) }, asKeyPair.privateKey, 256));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const prk = await hmacSha256(salt, await hmacSha256(prkKey, concatBytes(new TextEncoder().encode("WebPush: info\x00"), uaPublic, asPublic, new Uint8Array([1]))));
  const cekBytes = (await hmacSha256(prk, concatBytes(new TextEncoder().encode("Content-Encoding: aes128gcm\x00"), new Uint8Array([1])))).slice(0, 16);
  const nonceBytes = (await hmacSha256(prk, concatBytes(new TextEncoder().encode("Content-Encoding: nonce\x00"), new Uint8Array([1])))).slice(0, 12);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonceBytes, tagLength: 128 }, await crypto.subtle.importKey("raw", cekBytes, { name: "AES-GCM" }, false, ["encrypt"]), concatBytes(plaintext, new Uint8Array([2]))));
  return concatBytes(salt, new Uint8Array([0x00, 0x00, 0x10, 0x00]), new Uint8Array([asPublic.length]), asPublic, ciphertext);
}
async function hmacSha256(keyBytes, dataBytes) { return new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), dataBytes)); }
async function generateVapidKeys() {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return { VAPID_PUBLIC_KEY: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))), VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey("jwk", kp.privateKey)).d };
}
function concatBytes(...arrays) {
  const out = new Uint8Array(arrays.reduce((a, b) => a + b.length, 0));
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}
function base64UrlEncode(bytes) { return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function base64UrlDecode(str) { return new Uint8Array(atob((str + "=".repeat((4 - (str.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/")).split("").map(c => c.charCodeAt(0))); }