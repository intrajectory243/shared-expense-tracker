import { compare, hash } from 'bcryptjs';
import { jwtVerify, SignJWT } from 'jose';
import { v5 as uuid5 } from 'uuid';
import { ApiError, check } from './http.js';

export function userUuid(address) {
  return uuid5(address.trim().toLowerCase(), '1f2f6a3e-6b0a-4b8a-9b0a-2f6a3e6b0a4b');
}

export function authService({ secret, tokenMinutes, algorithm }) {
  const key = new TextEncoder().encode(secret);
  return {
    hash: value => hash(value, 12),
    verify: compare,
    token: (subject, passwordVersion) => new SignJWT({ pv: passwordVersion }).setProtectedHeader({ alg: algorithm, typ: 'JWT' })
      .setSubject(subject).setExpirationTime(Math.floor(Date.now() / 1000) + tokenMinutes * 60).sign(key),
    async claims(token) {
      try {
        return (await jwtVerify(token, key, { algorithms: [algorithm], requiredClaims: ['sub', 'exp'] })).payload;
      } catch {
        throw new ApiError(401, 'Could not validate credentials');
      }
    },
  };
}

export function requireUser(db, auth, tier = 'user') {
  return async (c, next) => {
    const token = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    check(token, 401, 'Not authenticated');
    const { sub, pv } = await auth.claims(token);
    const [user] = await db`SELECT * FROM users WHERE email = ${sub}`;
    check(user && user.password_version === (pv ?? 0), 401, 'Could not validate credentials');
    authorize(user, tier);
    c.set('user', user);
    await next();
  };
}

export function authorize(user, tier) {
  check(user.status !== 'removed', 401, 'This account no longer has access to this household');
  if (tier === 'user') return;
  check(['approved', 'moved_out'].includes(user.status), 403, 'Account is pending admin approval');
  check(user.household_id !== null, 400, 'You are not part of a household yet');
  if (tier === 'household') return;
  check(user.status === 'approved', 403, "You've moved out of this household and can't log new expenses");
  if (tier === 'admin') check(user.role === 'admin', 403, 'Admin access required');
}

export function householdTransaction(db, user, tier, action) {
  return db.begin(async tx => {
    const [household] = await tx`SELECT * FROM households WHERE id = ${user.household_id} FOR UPDATE`;
    const [current] = await tx`SELECT * FROM users WHERE id = ${user.id} AND household_id = ${user.household_id}`;
    check(household && current, 403, 'Not your household');
    check(current.password_version === user.password_version, 401, 'Could not validate credentials');
    authorize(current, tier);
    return action(tx, current, household);
  });
}
