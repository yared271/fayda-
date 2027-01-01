import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDF_DIR } from './store.ts';
import { enhancePdfFanAndFinBold } from './pdfEnhancer.ts';

export interface FaydaConfigStatus {
  apiBaseUrlConfigured: boolean;
  apiBaseUrlHost: string | null;
  apiKeyConfigured: boolean;
  ready: boolean;
  configError: string | null;
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === 'ip6-localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map(Number);
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (ipVersion === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

function cleanEnvValue(raw: string, varName: string): string {
  let val = raw.trim();
  // Strip accidental "VAR_NAME=" prefix pasted into Render/Secrets value field
  const prefixRe = new RegExp(`^${varName}\\s*=\\s*`, 'i');
  val = val.replace(prefixRe, '').trim();
  // Strip accidental surrounding single or double quotes
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function cleanApiKey(raw: string): string {
  let key = cleanEnvValue(raw, 'FAYDA_API_KEY');
  key = key.replace(/^bearer\s+/i, '').trim();
  return key;
}

function parseAndValidateUrl(rawUrl: string): URL {
  let trimmed = cleanEnvValue(rawUrl, 'FAYDA_API_BASE_URL').replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('FAYDA_API_BASE_URL is empty. Set it to http://host:port in Environment Variables.');
  }
  // If user omitted http:// (e.g. "185.209.228.138:4000"), assume http://
  if (!/^https?:\/\//i.test(trimmed) && /^[a-z0-9.-]+(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      'FAYDA_API_BASE_URL is invalid. Use only the base URL (for example: http://185.209.228.138:4000) with no extra text or spaces.'
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('FAYDA_API_BASE_URL must use https:// or http://');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error(
      `FAYDA_API_BASE_URL host "${parsed.hostname}" is a local/private address and cannot be reached from this server. Use a publicly reachable URL.`
    );
  }
  // Normalize accidental trailing /api/v1 or /api/v1/otp paths down to base origin
  parsed.pathname = parsed.pathname.replace(/\/api\/v1(?:\/(?:otp|pdf|balance))?\/?$/i, '');
  parsed.search = '';
  parsed.hash = '';
  return parsed;
}

export function getFaydaConfigStatus(): FaydaConfigStatus {
  const rawBaseUrl = cleanEnvValue(process.env.FAYDA_API_BASE_URL || '', 'FAYDA_API_BASE_URL');
  const rawApiKey = cleanApiKey(process.env.FAYDA_API_KEY || '');

  let apiBaseUrlHost: string | null = null;
  let configError: string | null = null;

  if (rawBaseUrl) {
    try {
      const parsed = parseAndValidateUrl(rawBaseUrl);
      apiBaseUrlHost = parsed.origin;
    } catch (err) {
      configError = err instanceof Error ? err.message : 'Invalid FAYDA_API_BASE_URL';
    }
  }

  const apiBaseUrlConfigured = Boolean(rawBaseUrl && !configError);
  const apiKeyConfigured = Boolean(rawApiKey);

  return {
    apiBaseUrlConfigured,
    apiBaseUrlHost,
    apiKeyConfigured,
    ready: apiBaseUrlConfigured && apiKeyConfigured,
    configError,
  };
}

export function validateFanOrFin(raw: string): { valid: boolean; digits: string; kind: 'FAN' | null } {
  const digits = raw.replace(/[\s-]+/g, '');
  if (/^\d{16}$/.test(digits)) {
    return { valid: true, digits, kind: 'FAN' };
  }
  return { valid: false, digits, kind: null };
}

function requireConfiguredApi(): { baseUrl: URL; apiKey: string } {
  const rawBaseUrl = cleanEnvValue(process.env.FAYDA_API_BASE_URL || '', 'FAYDA_API_BASE_URL');
  const apiKey = cleanApiKey(process.env.FAYDA_API_KEY || '');
  if (!rawBaseUrl || !apiKey) {
    throw new Error(
      'FAYDA_API_BASE_URL and FAYDA_API_KEY must be configured in Settings -> Secrets.'
    );
  }
  const baseUrl = parseAndValidateUrl(rawBaseUrl);
  return { baseUrl, apiKey };
}

export function validateEthiopianPhone(raw: string): { valid: boolean; normalized: string } {
  const cleaned = raw.replace(/[\s()-]/g, '');
  let local = cleaned;
  if (local.startsWith('+251')) {
    local = `0${local.slice(4)}`;
  } else if (local.startsWith('251')) {
    local = `0${local.slice(3)}`;
  }
  if (/^0[79]\d{8}$/.test(local)) {
    return { valid: true, normalized: local };
  }
  return { valid: false, normalized: cleaned };
}

export function isForgotFanApiConfigured(): boolean {
  const raw = process.env.FAYDA_FORGOT_API_URL?.trim() || '';
  if (!raw) return false;
  try {
    parseAndValidateUrl(raw);
    return true;
  } catch {
    return false;
  }
}

export async function requestForgotFanByPhone(phone: string): Promise<{
  configured: boolean;
  ok: boolean;
  message: string;
}> {
  const rawUrl = process.env.FAYDA_FORGOT_API_URL?.trim() || '';
  if (!rawUrl) {
    return {
      configured: false,
      ok: false,
      message: 'FAYDA_FORGOT_API_URL is not configured on the current upstream API server.',
    };
  }
  const endpoint = parseAndValidateUrl(rawUrl).toString();
  const apiKey = process.env.FAYDA_API_KEY?.trim() || '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Connection: 'keep-alive',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ phone }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Forgot FAN request failed'));
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const msg =
    extractStringField(data, ['message', 'msg', 'status', 'detail']) ||
    `FAN recovery request sent to ${phone}.`;
  return { configured: true, ok: true, message: msg };
}

function extractSessionId(payload: Record<string, unknown>): string | null {
  const nested =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : null;

  const candidates = [
    payload.session_id,
    payload.sessionId,
    payload.id,
    nested?.session_id,
    nested?.sessionId,
    nested?.id,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate);
    }
  }
  return null;
}

function extractNumberField(payload: Record<string, unknown>, keys: string[]): number | null {
  const nested =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : null;

  for (const key of keys) {
    const top = payload[key];
    if (typeof top === 'number' && Number.isFinite(top)) {
      return top;
    }
    if (typeof top === 'string' && top.trim() !== '' && Number.isFinite(Number(top))) {
      return Number(top);
    }
    if (nested) {
      const inner = nested[key];
      if (typeof inner === 'number' && Number.isFinite(inner)) {
        return inner;
      }
      if (typeof inner === 'string' && inner.trim() !== '' && Number.isFinite(Number(inner))) {
        return Number(inner);
      }
    }
  }
  return null;
}

function extractStringField(payload: Record<string, unknown>, keys: string[]): string | null {
  const nested =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : null;

  for (const key of keys) {
    const top = payload[key];
    if (typeof top === 'string' && top.trim().length > 0) {
      return top.trim();
    }
    if (nested) {
      const inner = nested[key];
      if (typeof inner === 'string' && inner.trim().length > 0) {
        return inner.trim();
      }
    }
  }
  return null;
}

function formatUpstreamErrorText(rawMsg: string): string {
  // Strip huge URL query strings and #base64 hash payloads from upstream scraper errors
  const cleaned = rawMsg
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s)]*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (/could not find fan input/i.test(cleaned)) {
    return 'Provider API could not locate the FAN input field on auth.fayda.et (the upstream API server needs maintenance or is blocked by a login/captcha page).';
  }
  return cleaned.length > 260 ? `${cleaned.slice(0, 260)}...` : cleaned;
}

async function parseErrorMessage(res: Response, fallbackPrefix: string): Promise<string> {
  const raw = await res.text();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const msg = extractStringField(parsed, ['error', 'message', 'detail', 'msg']);
    if (msg) {
      return `${fallbackPrefix} (${res.status}): ${formatUpstreamErrorText(msg)}`;
    }
  } catch {
    // Plain text error body
  }
  const trimmed = formatUpstreamErrorText(raw);
  return trimmed ? `${fallbackPrefix} (${res.status}): ${trimmed}` : `${fallbackPrefix} (${res.status})`;
}

export async function createFaydaSession(fan: string): Promise<{
  sessionId: string;
  maskedMobile?: string;
  expiresInSeconds: number;
  message?: string;
}> {
  const { baseUrl, apiKey } = requireConfiguredApi();
  const endpoint = new URL('/api/v1/otp', baseUrl).toString();
  const controller = new AbortController();
  const timeoutMs = 30000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  console.log(`[fayda-otp] Calling POST ${endpoint}`);

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Connection: 'keep-alive',
      },
      body: JSON.stringify({ fan }),
      signal: controller.signal,
    });
    console.log(`[fayda-otp] Response HTTP ${res.status} in ${Date.now() - startedAt}ms`);
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const errName = err instanceof Error ? err.name : 'UnknownError';
    const errMsg = err instanceof Error ? err.message : String(err);
    console.log(`[fayda-otp] Error (${errName}) after ${durationMs}ms: ${errMsg}`);
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw new Error('Fayda OTP server timed out after 30 seconds. Please try again.');
    }
    throw new Error(`Fayda OTP network error (${errName}): ${errMsg}`);
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'OTP request failed'));
  }

  const data = (await res.json()) as Record<string, unknown>;
  const sessionId = extractSessionId(data);
  if (!sessionId) {
    throw new Error('Upstream /api/v1/otp response did not include session_id.');
  }

  const maskedMobile = extractStringField(data, ['masked_mobile', 'maskedMobile', 'mobile', 'phone']) || undefined;
  const rawExpires = extractNumberField(data, ['expires_in', 'expiresIn']);
  const expiresInSeconds = rawExpires && rawExpires > 10 && rawExpires <= 3600 ? Math.round(rawExpires) : 300;
  const message = extractStringField(data, ['message', 'msg', 'status']) || undefined;

  return { sessionId, maskedMobile, expiresInSeconds, message };
}

function parseFilenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const match = header.match(/filename\*?=(?:UTF-8''|")?([^";\r\n"]+)/i);
  if (!match?.[1]) return null;
  let decoded = match[1];
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw token
  }
  const sanitized = decoded.replace(/[^a-zA-Z0-9._-]/g, '_');
  return sanitized.endsWith('.pdf') ? sanitized : `${sanitized}.pdf`;
}

function toEfaydaSlugFilename(rawName: string): string | null {
  const cleaned = rawName
    .replace(/\.pdf$/i, '')
    .replace(/^(?:e?fayda)[_\s-]+/i, '')
    .replace(/[^a-zA-Z\s_-]/g, ' ')
    .replace(/[_\s-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();

  const words = cleaned.split('_').filter((w) => w.length >= 2);
  if (words.length < 2) return null;

  const banned = new Set([
    'fayda',
    'efayda',
    'national',
    'ethiopia',
    'ethiopian',
    'digital',
    'identity',
    'card',
    'document',
    'print',
    'printable',
    'credential',
    'unknown',
    'resident',
    'copy',
    'download',
  ]);
  if (words.every((w) => banned.has(w))) return null;

  return `efayda_${words.slice(0, 5).join('_')}.pdf`;
}

function formatReadableName(rawName: string): string {
  return rawName
    .replace(/\.pdf$/i, '')
    .replace(/^(?:e?fayda)[_\s-]+/i, '')
    .replace(/[_\s-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 5)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(' ');
}

function hasUsableNameInFilename(fileName: string): boolean {
  return toEfaydaSlugFilename(fileName) !== null;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length < 4 || clean.length % 2 !== 0) return '';
  if (clean.toLowerCase().startsWith('feff') && clean.length % 4 === 0) {
    let out = '';
    for (let i = 4; i < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (code >= 32 && code <= 126) out += String.fromCharCode(code);
    }
    return out;
  }
  const buf = Buffer.from(clean, 'hex');
  return buf.toString('latin1').replace(/[^\x20-\x7E]/g, ' ');
}

interface ParsedPdfCMap {
  map: Map<string, string>;
  codeLen: number;
}

interface ParsedPdfObject {
  dict: string;
  raw: Buffer | null;
}

const PDF_NAME_BLOCKED_RE =
  /\b(fayda|efayda|national|ethiopia|ethiopian|digital|identity|credential|full|name|date|birth|nationality|address|region|zone|subcity|sub|city|administration|woreda|kebele|phone|number|expiry|issue|sex|male|female|signature|disclaimer|ministry|program|center|serial|demographic|data|surname|middle|first|proclamation|card|printed|accessed|print|directly|system|valid|forms|legal|residents|services|providers|scan|code|below|verify|protect|themselves|fraudulent|actors|activities|oromia|amhara|tigray|somali|afar|sidama|harari|gambela|benishangul|gumuz|addis|ababa|dire|dawa|central|south|north|east|west|town|kebele|house|page|document|unknown|copy|download)\b/i;

function isCleanEnglishFullName(candidate: string): boolean {
  const trimmed = candidate.trim().replace(/\s+/g, ' ');
  if (!/^[A-Za-z]{2,24}(?:\s+[A-Za-z]{2,24}){1,4}$/.test(trimmed)) return false;
  if (trimmed.length < 5 || trimmed.length > 72) return false;
  if (PDF_NAME_BLOCKED_RE.test(trimmed)) return false;
  return true;
}

function hasEthiopicWords(text: string): boolean {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((w) => /[\u1200-\u137F]{2,}/.test(w));
  return words.length >= 2;
}

function parsePdfCMap(cmapText: string): ParsedPdfCMap {
  const map = new Map<string, string>();
  let codeLen = 2;

  const hexToUnicode = (hex: string): string => {
    const clean = hex.replace(/\s+/g, '');
    let out = '';
    for (let i = 0; i + 4 <= clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (!Number.isNaN(code)) {
        out += String.fromCharCode(code);
      }
    }
    return out;
  };

  for (const bm of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const row of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const src = row[1].toUpperCase();
      codeLen = Math.max(1, src.length / 2);
      map.set(src, hexToUnicode(row[2]));
    }
  }

  for (const bm of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    // Array syntax: <start> <end> [<dst1> <dst2> ...]
    for (const row of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
      const startCode = parseInt(row[1], 16);
      const endCode = parseInt(row[2], 16);
      const hexLen = row[1].length;
      codeLen = Math.max(1, hexLen / 2);
      const targets = [...row[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map((m) => m[1]);
      for (let i = 0; i < targets.length && startCode + i <= endCode; i++) {
        map.set((startCode + i).toString(16).toUpperCase().padStart(hexLen, '0'), hexToUnicode(targets[i]));
      }
    }
    // Range syntax: <start> <end> <dstStart>
    for (const row of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const startCode = parseInt(row[1], 16);
      const endCode = parseInt(row[2], 16);
      let dstCode = parseInt(row[3], 16);
      const hexLen = row[1].length;
      codeLen = Math.max(1, hexLen / 2);
      const limit = Math.min(endCode, startCode + 4096);
      for (let c = startCode; c <= limit; c++, dstCode++) {
        map.set(c.toString(16).toUpperCase().padStart(hexLen, '0'), String.fromCharCode(dstCode));
      }
    }
  }

  return { map, codeLen };
}

function decodeHexWithCMap(hex: string, cmap: ParsedPdfCMap | null): string {
  const clean = hex.replace(/\s+/g, '').toUpperCase();
  if (clean.length < 2) return '';
  if (cmap && cmap.map.size > 0) {
    const step = Math.max(2, Math.round(cmap.codeLen * 2));
    let out = '';
    for (let i = 0; i + step <= clean.length; i += step) {
      out += cmap.map.get(clean.slice(i, i + step)) ?? '';
    }
    return out;
  }
  return decodePdfHexString(clean);
}

function decodeAscii85Bytes(input: Buffer): Buffer {
  const out: number[] = [];
  let tuple: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 0) continue;
    if (ch === 126) break;
    if (ch === 122) {
      if (tuple.length !== 0) throw new Error('Invalid ASCII85 z marker.');
      out.push(0, 0, 0, 0);
      continue;
    }
    if (ch < 33 || ch > 117) throw new Error(`Invalid ASCII85 byte: ${ch}`);
    tuple.push(ch - 33);
    if (tuple.length === 5) {
      const val = (((tuple[0] * 85 + tuple[1]) * 85 + tuple[2]) * 85 + tuple[3]) * 85 + tuple[4];
      if (val > 0xffffffff) throw new Error('ASCII85 tuple overflow.');
      out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
      tuple = [];
    }
  }
  if (tuple.length === 1) throw new Error('Invalid trailing ASCII85 byte.');
  if (tuple.length > 1) {
    const padCount = 5 - tuple.length;
    for (let p = 0; p < padCount; p++) tuple.push(84);
    const val = (((tuple[0] * 85 + tuple[1]) * 85 + tuple[2]) * 85 + tuple[3]) * 85 + tuple[4];
    for (let b = 0; b < 4 - padCount; b++) out.push((val >>> (24 - b * 8)) & 0xff);
  }
  return Buffer.from(out);
}

function inflatePdfStream(obj: ParsedPdfObject | undefined): string | null {
  if (!obj || !obj.raw) return null;
  if (obj.raw.length > 2_500_000) return null;
  if (
    obj.dict.includes('/Subtype /Image') ||
    obj.dict.includes('/Subtype/Image') ||
    obj.dict.includes('/Length1') ||
    obj.dict.includes('/Subtype /Type1C') ||
    obj.dict.includes('/Subtype/Type1C') ||
    obj.dict.includes('/Subtype /CIDFontType0C') ||
    obj.dict.includes('/Subtype/CIDFontType0C') ||
    obj.dict.includes('/Metadata')
  ) {
    return null;
  }
  const hasA85 = /\/(?:ASCII85Decode|A85)\b/.test(obj.dict);
  const hasFlate = /\/(?:FlateDecode|Fl)\b/.test(obj.dict);
  if (!hasA85 && !hasFlate) {
    return obj.raw.toString('latin1');
  }
  try {
    let data: Buffer = obj.raw;
    const filterOrder = [...obj.dict.matchAll(/\/(ASCII85Decode|A85|FlateDecode|Fl)\b/g)].map((m) => m[1]);
    for (const f of filterOrder) {
      if (f === 'ASCII85Decode' || f === 'A85') {
        data = decodeAscii85Bytes(data);
      } else if (f === 'FlateDecode' || f === 'Fl') {
        data = zlib.inflateSync(data);
      }
    }
    return data.toString('latin1');
  } catch {
    return null;
  }
}

function parsePdfObjects(buf: Buffer, latin: string): Map<number, ParsedPdfObject> {
  const objects = new Map<number, ParsedPdfObject>();
  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = objRe.exec(latin)) !== null) {
    const objNum = Number(m[1]);
    const start = m.index + m[0].length;
    const endObj = latin.indexOf('endobj', start);
    if (endObj === -1) continue;
    const body = latin.slice(start, endObj);
    const streamIdx = body.indexOf('stream');
    if (streamIdx !== -1) {
      const after = body.slice(streamIdx + 6, streamIdx + 8);
      const sStartRel =
        after === '\r\n'
          ? streamIdx + 8
          : body[streamIdx + 6] === '\n' || body[streamIdx + 6] === '\r'
            ? streamIdx + 7
            : -1;
      if (sStartRel !== -1) {
        const sEndRel = body.indexOf('endstream', sStartRel);
        if (sEndRel !== -1) {
          const dict = body.slice(0, streamIdx);
          const absStart = start + sStartRel;
          const absEnd = start + sEndRel;
          objects.set(objNum, { dict, raw: buf.subarray(absStart, absEnd) });
          continue;
        }
      }
    }
    objects.set(objNum, { dict: body, raw: null });
  }
  return objects;
}

function extractTokensFromContentStream(
  decoded: string,
  aliasToCMap: Map<string, ParsedPdfCMap>
): string[] {
  const tokens: string[] = [];
  let currentCMap: ParsedPdfCMap | null = null;
  const tokenRe =
    /\/([A-Za-z0-9_.-]+)\s+[\d.]+\s+Tf|<([0-9A-Fa-f]+)>\s*Tj|\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(decoded)) !== null) {
    if (tm[1]) {
      currentCMap = aliasToCMap.get(tm[1]) || null;
    } else if (tm[2]) {
      const s = decodeHexWithCMap(tm[2], currentCMap).replace(/\s+/g, ' ').trim();
      if (s) tokens.push(s);
    } else if (tm[3]) {
      const s = tm[3].replace(/\\([()\\])/g, '$1').replace(/\s+/g, ' ').trim();
      if (s) tokens.push(s);
    } else if (tm[4]) {
      let combined = '';
      for (const p of tm[4].matchAll(/<([0-9A-Fa-f]+)>|\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)) {
        if (p[1]) combined += decodeHexWithCMap(p[1], currentCMap);
        else if (p[2]) combined += p[2].replace(/\\([()\\])/g, '$1');
      }
      const s = combined.replace(/\s+/g, ' ').trim();
      if (s) tokens.push(s);
    }
  }
  return tokens;
}

function pickBestEfaydaNameFromTokens(tokens: string[]): string | null {
  if (tokens.length === 0) return null;

  // Priority 1: Exact eFayda layout — English full name immediately after Ethiopic full name (optionally near 16-digit FCN)
  for (let i = 1; i < tokens.length; i++) {
    const candidate = tokens[i];
    if (!isCleanEnglishFullName(candidate)) continue;
    const prev = tokens[i - 1];
    if (hasEthiopicWords(prev)) {
      const prev2 = i >= 2 ? tokens[i - 2] : '';
      const words = candidate.split(/\s+/);
      if (words.length >= 2 && (/\d{4}\s+\d{4}\s+\d{4}\s+\d{4}/.test(prev2) || words.length >= 3)) {
        return formatReadableName(candidate);
      }
    }
  }

  // Priority 2: Labeled "Full Name" / "First, Middle, Surname" / "English Name"
  for (let i = 0; i < tokens.length - 1; i++) {
    if (/(?:full\s*name|english\s*name|first,\s*middle,\s*surname)/i.test(tokens[i])) {
      for (let j = i + 1; j <= Math.min(i + 4, tokens.length - 1); j++) {
        if (isCleanEnglishFullName(tokens[j])) {
          return formatReadableName(tokens[j]);
        }
      }
    }
  }

  // Priority 3: Inside a compact resident-data stream (e.g. has 16-digit FCN or Male/Female/Ethiopian), scan from END for 3-word English name
  const hasResidentSignals = tokens.some((t) =>
    /(?:\d{4}\s+\d{4}\s+\d{4}\s+\d{4}|^ethiopian$|^male$|^female$)/i.test(t.trim())
  );
  if (hasResidentSignals) {
    for (let i = tokens.length - 1; i >= 0; i--) {
      const candidate = tokens[i];
      if (isCleanEnglishFullName(candidate) && candidate.split(/\s+/).length >= 3) {
        return formatReadableName(candidate);
      }
    }
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (isCleanEnglishFullName(tokens[i])) {
        return formatReadableName(tokens[i]);
      }
    }
  }

  return null;
}

function pickEnglishNameFromText(text: string): string | null {
  const normalized = text.replace(/\s+/g, ' ');
  const labeled = normalized.match(
    /(?:full\s*name|english\s*name|first,\s*middle,\s*surname)\s*[:\-/]?\s*([A-Za-z]{2,24}(?:\s+[A-Za-z]{2,24}){1,3})/i
  );
  if (labeled?.[1] && isCleanEnglishFullName(labeled[1])) {
    return formatReadableName(labeled[1]);
  }

  const threeWord = normalized.match(/\b([A-Z][A-Za-z]{2,22}\s+[A-Z][A-Za-z]{2,22}\s+[A-Z][A-Za-z]{2,22})\b/g);
  if (threeWord) {
    for (const candidate of threeWord) {
      if (isCleanEnglishFullName(candidate)) {
        return formatReadableName(candidate);
      }
    }
  }
  return null;
}

function normalizeFinDigits(raw: string, fan: string): string | null {
  const digits = raw.replace(/[\s-]+/g, '');
  if (!/^\d{12}$/.test(digits)) return null;
  // Never confuse FIN (12 digits) with the 16-digit FAN or a slice of it
  const cleanFan = fan.replace(/\D/g, '');
  if (cleanFan && (digits === cleanFan || cleanFan.includes(digits))) return null;
  // Reject Ethiopian mobile numbers just in case (10 digits wouldn't pass anyway, but guard 251...)
  if (/^251[79]\d{8}$/.test(digits)) return null;
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

function extractFinFromTokenLists(
  allTokenLists: string[][],
  fan: string
): { fin: string | null; source: 'pdf_label' | 'pdf_text' | null } {
  const cleanFan = fan.replace(/\D/g, '');
  const isPartOfFan = (rawMatch: string): boolean => {
    const d = rawMatch.replace(/\D/g, '');
    return Boolean(cleanFan && (d === cleanFan || cleanFan.includes(d)));
  };

  // Priority 1: Token immediately following a "FIN" label inside the same stream
  for (const tokens of allTokenLists) {
    for (let i = 0; i < tokens.length; i++) {
      if (/\bFIN\b/i.test(tokens[i])) {
        const inlineMatch = tokens[i].match(/\bFIN\b[\s:|\-/]{0,12}(\d{4}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/i);
        if (inlineMatch?.[1] && !isPartOfFan(inlineMatch[1])) {
          const normalized = normalizeFinDigits(inlineMatch[1], fan);
          if (normalized) return { fin: normalized, source: 'pdf_label' };
        }
        for (let j = i + 1; j <= Math.min(i + 4, tokens.length - 1); j++) {
          const candidateMatch = tokens[j].match(/(?<!\d)(\d{4}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/);
          if (candidateMatch?.[1] && !isPartOfFan(candidateMatch[1])) {
            const normalized = normalizeFinDigits(candidateMatch[1], fan);
            if (normalized) return { fin: normalized, source: 'pdf_label' };
          }
        }
      }
    }
  }

  // Priority 2: Cross-stream label + standalone 4-4-4 FIN format (strictly excluding 16-digit FAN)
  const combined = allTokenLists.flat();
  const joined = combined.join(' ');
  const labeledMatch = joined.match(/\bFIN\b[\s:|\-/]{0,16}(\d{4}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/i);
  if (labeledMatch?.[1] && !isPartOfFan(labeledMatch[1])) {
    const normalized = normalizeFinDigits(labeledMatch[1], fan);
    if (normalized) return { fin: normalized, source: 'pdf_label' };
  }

  // Strip 16-digit FAN patterns before scanning for standalone 4-4-4 FIN groups
  const scrubbed = joined.replace(/(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g, ' ');
  for (const m of scrubbed.matchAll(/(?<!\d)(\d{4}[\s-]\d{4}[\s-]\d{4})(?!\d)/g)) {
    if (m[1] && !isPartOfFan(m[1])) {
      const normalized = normalizeFinDigits(m[1], fan);
      if (normalized) return { fin: normalized, source: 'pdf_text' };
    }
  }

  return { fin: null, source: null };
}

function extractPdfTextTokenLists(buf: Buffer): { latin: string; allTokenLists: string[][] } {
  const latin = buf.toString('latin1');
  const objects = parsePdfObjects(buf, latin);
  const fontCMaps = new Map<number, ParsedPdfCMap>();
  for (const [objNum, obj] of objects) {
    const tu = obj.dict.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
    if (!tu) continue;
    const cmapText = inflatePdfStream(objects.get(Number(tu[1])));
    if (cmapText && (cmapText.includes('beginbfchar') || cmapText.includes('beginbfrange'))) {
      fontCMaps.set(objNum, parsePdfCMap(cmapText));
    }
  }

  const globalAliasToCMap = new Map<string, ParsedPdfCMap>();
  for (const [, obj] of objects) {
    const fontDict = obj.dict.match(/\/Font\s*<<([\s\S]*?)>>/);
    if (!fontDict) continue;
    for (const fm of fontDict[1].matchAll(/\/([A-Za-z0-9_.-]+)\s+(\d+)\s+\d+\s+R/g)) {
      const cmap = fontCMaps.get(Number(fm[2]));
      if (cmap) {
        globalAliasToCMap.set(fm[1], cmap);
      }
    }
  }

  const allTokenLists: string[][] = [];
  for (const [, obj] of objects) {
    const decoded = inflatePdfStream(obj);
    if (!decoded) continue;
    if (!decoded.includes('Tj') && !decoded.includes('TJ')) continue;
    if (!decoded.includes('BT') && !decoded.includes('Tf')) continue;

    let localAliasToCMap = globalAliasToCMap;
    const localFontDict = obj.dict.match(/\/Font\s*<<([\s\S]*?)>>/);
    if (localFontDict) {
      localAliasToCMap = new Map(globalAliasToCMap);
      for (const fm of localFontDict[1].matchAll(/\/([A-Za-z0-9_.-]+)\s+(\d+)\s+\d+\s+R/g)) {
        const cmap = fontCMaps.get(Number(fm[2]));
        if (cmap) localAliasToCMap.set(fm[1], cmap);
      }
    }

    const tokens = extractTokensFromContentStream(decoded, localAliasToCMap);
    if (tokens.length > 0) {
      allTokenLists.push(tokens);
    }
  }

  return { latin, allTokenLists };
}

function extractNameFromParsedPdf(latin: string, allTokenLists: string[][]): string | null {
  for (const tokens of allTokenLists) {
    const best = pickBestEfaydaNameFromTokens(tokens);
    if (best && toEfaydaSlugFilename(best)) {
      return best;
    }
  }

  if (allTokenLists.length > 0) {
    const combined = allTokenLists.flat();
    const crossBest = pickBestEfaydaNameFromTokens(combined);
    if (crossBest && toEfaydaSlugFilename(crossBest)) {
      return crossBest;
    }
  }

  for (const key of ['Title', 'Subject', 'Author']) {
    const match = latin.match(new RegExp(`\\/${key}\\s*\\(([^()]{3,100})\\)`));
    if (match?.[1]) {
      const candidate = match[1].replace(/\\[()\\]/g, '').trim();
      if (isCleanEnglishFullName(candidate) && toEfaydaSlugFilename(candidate)) {
        return formatReadableName(candidate);
      }
    }
  }

  for (const tokens of allTokenLists) {
    const picked = pickEnglishNameFromText(tokens.join(' '));
    if (picked && toEfaydaSlugFilename(picked)) {
      return picked;
    }
  }

  return null;
}

function maskFinForLog(fin: string): string {
  const digits = fin.replace(/\D/g, '');
  if (digits.length !== 12) return 'invalid';
  return `${digits.slice(0, 4)} •••• ${digits.slice(-4)}`;
}

function looksLikePdf(buf: Buffer): boolean {
  return buf.length > 4 && buf.subarray(0, 4).toString('ascii') === '%PDF';
}

export async function verifyFaydaSessionAndDownloadPdf(
  recordId: string,
  sessionId: string,
  otp: string,
  fan: string
): Promise<{
  buffer: Buffer;
  fileName: string;
  fullName: string;
  fin: string | null;
}> {
  const { baseUrl, apiKey } = requireConfiguredApi();
  const endpoint = new URL('/api/v1/pdf', baseUrl).toString();

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/pdf, application/json, */*',
      Connection: 'keep-alive',
    },
    body: JSON.stringify({ session_id: sessionId, otp }),
    signal: AbortSignal.timeout(45000),
  });

  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'PDF download failed'));
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const dispositionName = parseFilenameFromDisposition(res.headers.get('content-disposition'));
  const headerName =
    res.headers.get('x-full-name') ||
    res.headers.get('x-resident-name') ||
    res.headers.get('x-name') ||
    '';
  const headerFin =
    res.headers.get('x-fin') ||
    res.headers.get('x-fin-number') ||
    res.headers.get('x-fayda-fin') ||
    '';

  let pdfBuffer: Buffer | null = null;
  let extractedName: string | null = headerName.trim() || null;
  let extractedFin: string | null = headerFin ? normalizeFinDigits(headerFin, fan) : null;
  let finSource: string | null = extractedFin ? 'header' : null;
  let fileName = dispositionName || `efayda_${fan}.pdf`;
  let fullName = extractedName ? formatReadableName(extractedName) : `Fayda ID (${fan.slice(-4)})`;

  if (contentType.includes('application/pdf') || contentType.includes('application/octet-stream')) {
    const rawBuf = Buffer.from(await res.arrayBuffer());
    if (!looksLikePdf(rawBuf) && !contentType.includes('application/pdf')) {
      throw new Error('Upstream endpoint returned binary data that is not a valid PDF.');
    }
    pdfBuffer = rawBuf;
  } else {
    const rawBytes = Buffer.from(await res.arrayBuffer());
    if (looksLikePdf(rawBytes)) {
      pdfBuffer = rawBytes;
    } else {
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(rawBytes.toString('utf-8')) as Record<string, unknown>;
      } catch {
        throw new Error('Upstream /api/v1/pdf response was neither a PDF nor valid JSON.');
      }

      const returnedName = extractStringField(json, [
        'fullName',
        'full_name',
        'name',
        'name_en',
        'englishName',
        'english_name',
        'resident_name',
      ]);
      if (returnedName) {
        extractedName = returnedName;
        fullName = formatReadableName(returnedName);
      }
      const returnedFin = extractStringField(json, [
        'fin',
        'fin_number',
        'finNumber',
        'fayda_fin',
        'faydaFin',
        'fin_code',
      ]);
      if (returnedFin && !extractedFin) {
        const normalizedFin = normalizeFinDigits(returnedFin, fan);
        if (normalizedFin) {
          extractedFin = normalizedFin;
          finSource = 'api_json';
        }
      }
      const returnedFileName = extractStringField(json, ['fileName', 'file_name', 'filename']);
      if (returnedFileName) {
        const clean = returnedFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        fileName = clean.endsWith('.pdf') ? clean : `${clean}.pdf`;
      }

      const base64Candidate = extractStringField(json, [
        'pdf',
        'pdfBase64',
        'pdf_base64',
        'base64',
        'file',
        'document',
        'content',
      ]);

      if (base64Candidate) {
        const stripped = base64Candidate.replace(/^data:application\/pdf;base64,/i, '').trim();
        const decoded = Buffer.from(stripped, 'base64');
        if (!looksLikePdf(decoded)) {
          throw new Error('Decoded base64 payload from upstream API is not a valid PDF.');
        }
        pdfBuffer = decoded;
      } else {
        const pdfUrlCandidate = extractStringField(json, [
          'url',
          'pdfUrl',
          'pdf_url',
          'downloadUrl',
          'download_url',
        ]);
        if (!pdfUrlCandidate) {
          throw new Error('Upstream /api/v1/pdf JSON did not contain PDF bytes, base64 data, or a PDF URL.');
        }
        const resolvedUrl = new URL(pdfUrlCandidate, baseUrl);
        if (resolvedUrl.protocol !== 'https:' && resolvedUrl.protocol !== 'http:') {
          throw new Error('Invalid PDF download URL scheme returned by upstream API.');
        }
        if (isBlockedHost(resolvedUrl.hostname)) {
          throw new Error('Upstream PDF download URL points to a blocked local/private host.');
        }
        const dlHeaders: Record<string, string> = { Accept: 'application/pdf, */*' };
        if (resolvedUrl.origin === baseUrl.origin) {
          dlHeaders.Authorization = `Bearer ${apiKey}`;
        }
        const dlRes = await fetch(resolvedUrl.toString(), {
          headers: dlHeaders,
          signal: AbortSignal.timeout(45000),
        });
        if (!dlRes.ok) {
          throw new Error(`Failed to download PDF from upstream URL (${dlRes.status}).`);
        }
        const downloaded = Buffer.from(await dlRes.arrayBuffer());
        if (!looksLikePdf(downloaded)) {
          throw new Error('Downloaded file from upstream PDF URL is not a valid PDF.');
        }
        pdfBuffer = downloaded;
      }
    }
  }

  if (!pdfBuffer || pdfBuffer.length === 0) {
    throw new Error('Empty PDF returned from Fayda API.');
  }

  // Parse PDF text streams once for both resident name and 12-digit FIN diagnostics
  const { latin: pdfLatin, allTokenLists } = extractPdfTextTokenLists(pdfBuffer);

  // Ensure filename matches efayda_<full_name>.pdf whenever the resident's name is available
  let resolvedSlug: string | null = null;
  if (extractedName) {
    const slug = toEfaydaSlugFilename(extractedName);
    if (slug) {
      resolvedSlug = slug;
      fullName = formatReadableName(extractedName);
    }
  }
  if (!resolvedSlug && hasUsableNameInFilename(fileName)) {
    const slug = toEfaydaSlugFilename(fileName);
    if (slug) {
      resolvedSlug = slug;
      fullName = formatReadableName(slug);
    }
  }
  if (!resolvedSlug) {
    const pdfName = extractNameFromParsedPdf(pdfLatin, allTokenLists);
    if (pdfName) {
      const slug = toEfaydaSlugFilename(pdfName);
      if (slug) {
        resolvedSlug = slug;
        fullName = pdfName;
      }
    }
  }
  if (resolvedSlug) {
    fileName = resolvedSlug;
  }

  // Extract 12-digit FIN from PDF text streams if not already provided by API headers/JSON
  if (!extractedFin) {
    const fromPdf = extractFinFromTokenLists(allTokenLists, fan);
    if (fromPdf.fin) {
      extractedFin = fromPdf.fin;
      finSource = fromPdf.source;
    }
  }

  // Enhance the actual PDF content streams so FAN & FIN digits and labels render ultra-bold jet-black
  const enhanced = await enhancePdfFanAndFinBold(pdfBuffer, fan, extractedFin);
  if (enhanced.enhanced) {
    pdfBuffer = enhanced.buffer;
  }
  if (!extractedFin && enhanced.extractedFin) {
    extractedFin = enhanced.extractedFin;
    finSource = enhanced.finSource;
  }

  if (extractedFin) {
    console.log(
      `[fayda-pdf] Extracted FIN (${maskFinForLog(extractedFin)}) from ${finSource || 'unknown'} for FAN ****${fan.slice(-4)}`
    );
  } else {
    console.log(
      `[fayda-pdf] WARNING: FIN field is missing or empty during extraction for FAN ****${fan.slice(-4)}`
    );
  }
  console.log(
    `[fayda-pdf] Bold enhancement: enhanced=${enhanced.enhanced} ops=${enhanced.boldedCount} FAN=${enhanced.fanBolded} FIN=${enhanced.finBolded}`
  );

  const safeId = recordId.replace(/[^a-zA-Z0-9_-]/g, '');
  const filePath = path.resolve(PDF_DIR, `${safeId}.pdf`);
  if (!filePath.startsWith(PDF_DIR + path.sep)) {
    throw new Error('Invalid PDF storage path.');
  }
  void fs.promises.writeFile(filePath, pdfBuffer).catch(() => {
    // Non-fatal archive write failure; caller still receives in-memory PDF buffer
  });

  return {
    buffer: pdfBuffer,
    fileName,
    fullName,
    fin: extractedFin,
  };
}

export async function fetchFaydaApiBalance(): Promise<{
  summary: string;
  data: Record<string, unknown>;
}> {
  const { baseUrl, apiKey } = requireConfiguredApi();
  const endpoint = new URL('/api/v1/balance', baseUrl).toString();

  const res = await fetch(endpoint, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Balance check failed'));
  }

  const raw = await res.text();
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    data = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    return {
      summary: raw.trim().slice(0, 120) || 'Balance retrieved',
      data: { raw: raw.trim().slice(0, 500) },
    };
  }

  const numericBalance = extractNumberField(data, ['balance', 'credits', 'remaining', 'amount', 'wallet']);
  const currency = extractStringField(data, ['currency', 'unit']);
  const summary =
    numericBalance !== null
      ? `${numericBalance}${currency ? ` ${currency}` : ''}`
      : JSON.stringify(data).slice(0, 120);

  return { summary, data };
}

export async function redeemFaydaApiBalanceCode(rawCodeOrLink: string): Promise<{
  message: string;
  balanceSummary: string | null;
  endpointUsed: string;
}> {
  const { baseUrl, apiKey } = requireConfiguredApi();
  const trimmed = rawCodeOrLink.trim();
  if (!trimmed) {
    throw new Error('Please enter the API balance code or link.');
  }
  if (trimmed.length > 500) {
    throw new Error('API balance code or link is too long.');
  }

  let extractedCode = trimmed;
  let sameOriginUrl: string | null = null;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Invalid API balance URL.');
    }
    if (isBlockedHost(parsed.hostname)) {
      throw new Error('Blocked local or private host URL.');
    }
    if (parsed.origin === baseUrl.origin) {
      sameOriginUrl = parsed.toString();
    }
    const queryCode =
      parsed.searchParams.get('code') ||
      parsed.searchParams.get('token') ||
      parsed.searchParams.get('voucher') ||
      parsed.searchParams.get('key');
    const pathMatch = parsed.pathname.match(/\/(?:redeem|topup|top-up|voucher|recharge)\/([^/]+)$/i);
    if (queryCode?.trim()) {
      extractedCode = queryCode.trim();
    } else if (pathMatch?.[1]?.trim()) {
      extractedCode = decodeURIComponent(pathMatch[1].trim());
    }
  }

  const configuredRedeemUrl = cleanEnvValue(
    process.env.FAYDA_REDEEM_API_URL || process.env.FAYDA_TOPUP_API_URL || '',
    'FAYDA_REDEEM_API_URL'
  );

  const candidates: Array<{ url: string; method: 'POST' | 'GET'; body?: Record<string, string> }> = [];
  if (configuredRedeemUrl) {
    const parsedRedeem = new URL(configuredRedeemUrl);
    if (parsedRedeem.protocol !== 'https:' && parsedRedeem.protocol !== 'http:') {
      throw new Error('FAYDA_REDEEM_API_URL must use http:// or https://');
    }
    if (isBlockedHost(parsedRedeem.hostname)) {
      throw new Error('FAYDA_REDEEM_API_URL points to a blocked local/private host.');
    }
    candidates.push({ url: parsedRedeem.toString(), method: 'POST', body: { code: extractedCode } });
  } else {
    if (sameOriginUrl) {
      candidates.push({ url: sameOriginUrl, method: 'POST', body: { code: extractedCode } });
      candidates.push({ url: sameOriginUrl, method: 'GET' });
    }
    for (const p of ['/api/v1/balance/redeem', '/api/v1/balance/topup', '/api/v1/redeem', '/api/v1/topup']) {
      candidates.push({
        url: new URL(p, baseUrl).toString(),
        method: 'POST',
        body: { code: extractedCode },
      });
    }
  }

  let sawNotFoundCount = 0;
  for (const candidate of candidates) {
    const res = await fetch(candidate.url, {
      method: candidate.method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(candidate.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(candidate.method === 'POST' ? { body: JSON.stringify(candidate.body || { code: extractedCode }) } : {}),
      signal: AbortSignal.timeout(20000),
    });

    if (res.status === 404 || res.status === 405) {
      sawNotFoundCount += 1;
      continue;
    }

    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, `Add API balance failed (${res.status})`));
    }

    const raw = await res.text();
    let msg = 'API balance code applied.';
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        msg =
          extractStringField(parsed, ['message', 'detail', 'status', 'msg', 'info']) ||
          'API balance code applied.';
      } catch {
        msg = raw.trim().slice(0, 200);
      }
    }

    let balanceSummary: string | null = null;
    try {
      const bal = await fetchFaydaApiBalance();
      balanceSummary = bal.summary;
    } catch {
      balanceSummary = null;
    }

    return {
      message: msg,
      balanceSummary,
      endpointUsed: new URL(candidate.url).pathname,
    };
  }

  if (sawNotFoundCount > 0) {
    throw new Error(
      'Your API provider does not expose a standard /api/v1/balance/redeem endpoint. Ask them for the top-up endpoint URL and set it as FAYDA_REDEEM_API_URL in Render Environment Variables.'
    );
  }
  throw new Error('Could not apply the API balance code.');
}

