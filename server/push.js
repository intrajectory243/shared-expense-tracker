import { createPrivateKey } from 'node:crypto';
import { Hono } from 'hono';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import { z } from 'zod';
import { requireUser } from './auth.js';
import { body, check } from './http.js';

const publicKeySetting = 'vapid_public_key';
const privateKeySetting = 'vapid_private_key';
const legacyPrivateKeySetting = 'vapid_private_key_pem';
const endpointSchema = z.string().max(500).url();
const subscription = z.object({
  endpoint: endpointSchema,
  keys: z.object({ p256dh: z.string().max(255), auth: z.string().max(255) }),
});

function validEndpoint(endpoint, otherHosts) {
  const url = new URL(endpoint);
  const host = url.hostname;
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && (
    ['fcm.googleapis.com', 'android.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'].includes(host)
    || host.endsWith('.push.apple.com') || host.endsWith('.notify.windows.com') || otherHosts.has(host)
  );
}

export function pushService(db, { contact, extraHosts }) {
  const otherHosts = new Set(extraHosts);
  let cached;
  async function getKeys() {
    if (cached) return cached;
    cached = db.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(831492061)`;
      const rows = await tx`SELECT key, value FROM app_settings WHERE key IN
        (${publicKeySetting}, ${privateKeySetting}, ${legacyPrivateKeySetting})`;
      const settings = new Map(rows.map(row => [row.key, row.value]));
      const publicKey = settings.get(publicKeySetting);
      const legacy = settings.get(legacyPrivateKeySetting);
      let privateKey = settings.get(privateKeySetting);
      if (!privateKey && legacy) privateKey = createPrivateKey(legacy).export({ format: 'jwk' }).d;
      if (publicKey && privateKey) return { subject: contact, publicKey, privateKey };

      const generated = generateVAPIDKeys();
      await tx`INSERT INTO app_settings (key, value)
        VALUES (${publicKeySetting}, ${generated.publicKey}), (${privateKeySetting}, ${generated.privateKey})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
      return { subject: contact, ...generated };
    }).catch(error => {
      cached = undefined;
      throw error;
    });
    return cached;
  }

  return {
    accepts: endpoint => validEndpoint(endpoint, otherHosts),
    getKeys,
    async notify(ids, title, message) {
      if (!ids.length) return;
      try {
        const subscriptions = await db`SELECT * FROM push_subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
        if (!subscriptions.length) return;
        const keys = await getKeys();
        const payload = JSON.stringify({ title, body: message, url: '/' });
        const send = async row => {
          if (!validEndpoint(row.endpoint, otherHosts)) return;
          try {
            await sendNotification({
              endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth },
            }, payload, { vapidDetails: keys, timeout: 5000 });
          } catch (error) {
            if ([404, 410].includes(error.statusCode)) {
              await db`DELETE FROM push_subscriptions WHERE id = ${row.id} AND user_id = ${row.user_id}
                AND p256dh = ${row.p256dh} AND auth = ${row.auth}`;
            } else {
              console.warn('Push delivery failed for subscription', row.id, error.statusCode ?? error.code);
            }
          }
        };
        for (let offset = 0; offset < subscriptions.length; offset += 10) {
          await Promise.all(subscriptions.slice(offset, offset + 10).map(send));
        }
      } catch (error) {
        console.warn('Could not dispatch push notifications', error.code ?? error.name);
      }
    },
  };
}

export function pushRoutes({ db, auth, push }) {
  const router = new Hono();
  const signedIn = requireUser(db, auth);
  router.get('/push/vapid-public-key', signedIn, async c => c.json({ public_key: (await push.getKeys()).publicKey }));
  router.post('/push/subscribe', signedIn, async c => {
    const input = await body(c, subscription);
    check(push.accepts(input.endpoint), 400, 'Unsupported push service');
    await db`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${c.get('user').id}, ${input.endpoint}, ${input.keys.p256dh}, ${input.keys.auth})
      ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`;
    return c.body(null, 204);
  });
  router.post('/push/unsubscribe', signedIn, async c => {
    const { endpoint } = await body(c, z.object({ endpoint: endpointSchema }));
    await db`DELETE FROM push_subscriptions WHERE endpoint = ${endpoint} AND user_id = ${c.get('user').id}`;
    return c.body(null, 204);
  });
  return router;
}
