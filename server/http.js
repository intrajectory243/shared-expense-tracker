import { z } from 'zod';

export const role = z.enum(['admin', 'member']);
export const status = z.enum(['pending', 'approved', 'moved_out', 'removed', 'unclaimed']);
export const language = z.enum(['en', 'fa']);
export const currency = z.enum(['toman', 'rial', 'usd', 'eur', 'aed']);
export const password = z.string().min(8).refine(value => new TextEncoder().encode(value).length <= 72);
export const name = z.string().min(1).max(120);
export const email = z.email().max(255).transform(value => {
  const at = value.lastIndexOf('@');
  return value.slice(0, at + 1) + value.slice(at + 1).toLowerCase();
});
export const identifier = z.number().int().min(1).max(2147483647);
export const userId = z.uuid();
export const amount = z.number().positive();
export const recordDate = z.iso.date().nullish().refine(value => {
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  return value == null || value <= tomorrow;
}, 'date cannot be in the future');

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function check(condition, status, message) {
  if (!condition) throw new ApiError(status, message);
}

export async function body(c, schema) {
  let input;
  try {
    input = await c.req.json();
  } catch {
    throw new ApiError(422, 'A valid JSON request body is required');
  }
  return validate(schema, input);
}

export function validate(schema, input) {
  const parsed = schema.safeParse(input);
  check(parsed.success, 422, parsed.error?.issues.map(issue =>
    [issue.path.join('.'), issue.message].filter(Boolean).join(' — ')).join('; '));
  return parsed.data;
}

export function idParam(c, field = 'id') {
  return validate(identifier, Number(c.req.param(field)));
}

export function flag(c, field) {
  const value = c.req.query(field)?.toLowerCase();
  if (value === undefined || ['0', 'false', 'off', 'no', 'n', 'f'].includes(value)) return false;
  check(['1', 'true', 'on', 'yes', 'y', 't'].includes(value), 422, 'Invalid boolean parameter');
  return true;
}

export function userOut(user) {
  const { id, email, name, role, status, language, household_id, invite_token } = user;
  return { id, email, name, role, status, language, household_id, invited: invite_token !== null };
}

export function householdOut({ id, name, currency }) {
  return { id, name, currency };
}

export function dateOnly(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : value;
}

export function settlementOut({ id, from_user_id, to_user_id, amount, date, created_at, deleted_at, deleted_by_id }) {
  return { id, from_user_id, to_user_id, amount, date: dateOnly(date), created_at, deleted_at, deleted_by_id };
}
