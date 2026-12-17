export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const fail = (status, message) => {
  throw new HttpError(status, message);
};

export function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function cookie(name, value, { maxAge, secure } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict`;
  if (maxAge !== undefined) c += `; Max-Age=${maxAge}`;
  if (secure) c += '; Secure';
  return c;
}

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req, limit = 2 * 1024 * 1024) {
  const type = req.headers['content-type'] || '';
  // Requiring a JSON content type means a cross-site HTML form cannot reach the API.
  if (!type.startsWith('application/json')) fail(415, 'Expected application/json');
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    fail(400, 'Invalid JSON');
  }
}

// --- small validation helpers ---
export function str(value, field, { min = 0, max = 10000, optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return undefined;
    fail(400, `${field} is required`);
  }
  if (typeof value !== 'string') fail(400, `${field} must be text`);
  const v = value.trim();
  if (v.length < min) fail(400, min === 1 ? `${field} is required` : `${field} must be at least ${min} characters`);
  if (v.length > max) fail(400, `${field} must be at most ${max} characters`);
  return v;
}

export function int(value, field, { min = -Infinity, max = Infinity, optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    fail(400, `${field} is required`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail(400, `${field} must be a whole number between ${min} and ${max}`);
  return n;
}

export function num(value, field, { min = -Infinity, max = Infinity, optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    fail(400, `${field} is required`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) fail(400, `${field} must be a number between ${min} and ${max}`);
  return n;
}

export function oneOf(value, field, options) {
  if (!options.includes(value)) fail(400, `${field} must be one of: ${options.join(', ')}`);
  return value;
}
