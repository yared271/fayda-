import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type BotLanguage = 'en' | 'am' | 'om';

export interface BotUser {
  chatId: string;
  username: string;
  displayName: string;
  language: BotLanguage;
  points: number;
  balanceEtb: number;
  downloadsUsed: number;
  pdfPriceEtb: number;
  lastFan: string | null;
  verifiedFans: string[];
  starterBonusClaimed?: boolean;
  createdAt?: string;
  updatedAt: string;
}

export interface StarterBonusClaim {
  claimedAt: string;
  pointsGranted: number;
}

export interface StoreSettings {
  starterPoints: number;
  adminContact: string;
}

export interface PointRequest {
  id: string;
  chatId: string;
  username: string;
  displayName: string;
  status: 'pending' | 'approved' | 'dismissed';
  pointsAdded?: number;
  proofFileId?: string;
  proofImageName?: string;
  proofMimeType?: string;
  proofCaption?: string;
  proofSubmittedAt?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface OtpSession {
  chatId: string;
  fan: string;
  sessionId: string;
  maskedMobile?: string;
  expiresAt: number;
  createdAt: number;
}

export interface PdfRecord {
  id: string;
  chatId: string;
  fanMasked: string;
  fullName: string;
  fileName: string;
  fileSizeBytes: number;
  pointsDeducted: number;
  createdAt: string;
}

export interface CreditLog {
  id: string;
  chatId: string;
  deltaPoints: number;
  amountEtb: number;
  kind: 'starter' | 'topup' | 'adjustment';
  createdAt: string;
}

export interface StoreState {
  adminPasswordHash: string | null;
  settings: StoreSettings;
  users: Record<string, BotUser>;
  otpSessions: Record<string, OtpSession>;
  pdfRecords: PdfRecord[];
  pointRequests: PointRequest[];
  creditLogs: CreditLog[];
  claimedStarterBonusIds: Record<string, StarterBonusClaim>;
}

export const DATA_DIR = path.resolve(process.cwd(), 'data');
export const PDF_DIR = path.resolve(DATA_DIR, 'pdfs');
export const PROOFS_DIR = path.resolve(DATA_DIR, 'proofs');
const STORE_PATH = path.resolve(DATA_DIR, 'bot-store.json');
const BONUS_LEDGER_PATH = path.resolve(DATA_DIR, 'claimed-bonus-ids.json');
const DEFAULT_PDF_PRICE_ETB = 15;
const DEFAULT_STARTER_POINTS = 2;

function ensureDirs(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(PDF_DIR)) {
    fs.mkdirSync(PDF_DIR, { recursive: true });
  }
  if (!fs.existsSync(PROOFS_DIR)) {
    fs.mkdirSync(PROOFS_DIR, { recursive: true });
  }
}

function readBonusLedgerFile(): Record<string, StarterBonusClaim> {
  try {
    if (!fs.existsSync(BONUS_LEDGER_PATH)) {
      return {};
    }
    const raw = fs.readFileSync(BONUS_LEDGER_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, StarterBonusClaim>) : {};
  } catch {
    return {};
  }
}

function writeBonusLedgerFile(ledger: Record<string, StarterBonusClaim>): void {
  ensureDirs();
  const tmpPath = `${BONUS_LEDGER_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(ledger, null, 2), 'utf-8');
  fs.renameSync(tmpPath, BONUS_LEDGER_PATH);
}

function createInitialState(): StoreState {
  const now = new Date().toISOString();
  const existingLedger = readBonusLedgerFile();
  return {
    adminPasswordHash: null,
    settings: {
      starterPoints: DEFAULT_STARTER_POINTS,
      adminContact: '',
    },
    users: {
      'web-console': {
        chatId: 'web-console',
        username: 'web_operator',
        displayName: 'Web Console Session',
        language: 'en',
        points: existingLedger['web-console'] ? 0 : DEFAULT_STARTER_POINTS,
        balanceEtb: existingLedger['web-console'] ? 0 : DEFAULT_STARTER_POINTS * DEFAULT_PDF_PRICE_ETB,
        downloadsUsed: 0,
        pdfPriceEtb: DEFAULT_PDF_PRICE_ETB,
        lastFan: null,
        verifiedFans: [],
        starterBonusClaimed: true,
        createdAt: now,
        updatedAt: now,
      },
    },
    otpSessions: {},
    pdfRecords: [],
    pointRequests: [],
    creditLogs: [],
    claimedStarterBonusIds: {
      ...existingLedger,
      'web-console': existingLedger['web-console'] || {
        claimedAt: now,
        pointsGranted: DEFAULT_STARTER_POINTS,
      },
    },
  };
}

let cachedState: StoreState | null = null;

function normalizeUserPoints(user: Partial<BotUser> & Pick<BotUser, 'chatId'>): BotUser {
  const pdfPriceEtb =
    typeof user.pdfPriceEtb === 'number' && Number.isFinite(user.pdfPriceEtb) && user.pdfPriceEtb > 0
      ? user.pdfPriceEtb
      : DEFAULT_PDF_PRICE_ETB;
  const points =
    typeof user.points === 'number' && Number.isFinite(user.points)
      ? Math.max(0, Math.floor(user.points))
      : Math.max(0, Math.floor((typeof user.balanceEtb === 'number' ? user.balanceEtb : 0) / pdfPriceEtb));
  const fallbackNow = new Date().toISOString();

  return {
    chatId: user.chatId,
    username: user.username || `user_${user.chatId}`,
    displayName: user.displayName || `Chat ${user.chatId}`,
    language: user.language === 'am' ? 'am' : user.language === 'om' ? 'om' : 'en',
    points,
    balanceEtb: points * pdfPriceEtb,
    downloadsUsed: typeof user.downloadsUsed === 'number' && Number.isFinite(user.downloadsUsed) ? user.downloadsUsed : 0,
    pdfPriceEtb,
    lastFan: typeof user.lastFan === 'string' ? user.lastFan : null,
    verifiedFans: Array.isArray(user.verifiedFans) ? user.verifiedFans : [],
    createdAt: typeof user.createdAt === 'string' ? user.createdAt : user.updatedAt || fallbackNow,
    updatedAt: user.updatedAt || fallbackNow,
  };
}

export function loadStore(): StoreState {
  if (cachedState) {
    return cachedState;
  }
  ensureDirs();
  if (!fs.existsSync(STORE_PATH)) {
    cachedState = createInitialState();
    saveStore(cachedState);
    return cachedState;
  }
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoreState>;
    const fallback = createInitialState();
    const rawUsers = parsed.users && typeof parsed.users === 'object' ? parsed.users : fallback.users;
    const normalizedUsers: Record<string, BotUser> = {};
    for (const [id, u] of Object.entries(rawUsers)) {
      if (u && typeof u === 'object') {
        normalizedUsers[id] = normalizeUserPoints({ ...u, chatId: u.chatId || id });
      }
    }
    const rawSettings = parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : undefined;
    const starterPoints =
      typeof rawSettings?.starterPoints === 'number' && Number.isFinite(rawSettings.starterPoints)
        ? Math.max(0, Math.min(1000, Math.floor(rawSettings.starterPoints)))
        : DEFAULT_STARTER_POINTS;
    const adminContact =
      typeof rawSettings?.adminContact === 'string' ? rawSettings.adminContact.trim().slice(0, 120) : '';

    const mergedLedger: Record<string, StarterBonusClaim> = {
      ...readBonusLedgerFile(),
      ...(parsed.claimedStarterBonusIds && typeof parsed.claimedStarterBonusIds === 'object'
        ? parsed.claimedStarterBonusIds
        : {}),
    };
    let ledgerChanged = false;
    for (const [id, u] of Object.entries(normalizedUsers)) {
      if (!mergedLedger[id]) {
        mergedLedger[id] = {
          claimedAt: u.updatedAt || new Date().toISOString(),
          pointsGranted: Math.max(u.points, DEFAULT_STARTER_POINTS),
        };
        ledgerChanged = true;
      }
      u.starterBonusClaimed = true;
    }

    cachedState = {
      adminPasswordHash: typeof parsed.adminPasswordHash === 'string' ? parsed.adminPasswordHash : null,
      settings: { starterPoints, adminContact },
      users: normalizedUsers,
      otpSessions: parsed.otpSessions && typeof parsed.otpSessions === 'object' ? parsed.otpSessions : {},
      pdfRecords: Array.isArray(parsed.pdfRecords) ? parsed.pdfRecords : [],
      pointRequests: Array.isArray(parsed.pointRequests) ? parsed.pointRequests : [],
      creditLogs: Array.isArray(parsed.creditLogs) ? parsed.creditLogs : [],
      claimedStarterBonusIds: mergedLedger,
    };
    if (ledgerChanged || !fs.existsSync(BONUS_LEDGER_PATH)) {
      writeBonusLedgerFile(mergedLedger);
    }
    return cachedState;
  } catch {
    cachedState = createInitialState();
    saveStore(cachedState);
    return cachedState;
  }
}

export function saveStore(state: StoreState, syncBonusLedger = false): void {
  ensureDirs();
  cachedState = state;
  const tmpPath = `${STORE_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
  fs.renameSync(tmpPath, STORE_PATH);
  if (syncBonusLedger) {
    writeBonusLedgerFile(state.claimedStarterBonusIds);
  }
}

export function getRegisteredUser(
  chatId: string,
  meta?: { username?: string; displayName?: string }
): BotUser | null {
  const store = loadStore();
  const existing = store.users[chatId];
  if (existing) {
    let changed = false;
    if (meta?.username && existing.username !== meta.username) {
      existing.username = meta.username;
      changed = true;
    }
    if (meta?.displayName && existing.displayName !== meta.displayName) {
      existing.displayName = meta.displayName;
      changed = true;
    }
    if (changed) {
      existing.updatedAt = new Date().toISOString();
      saveStore(store);
    }
    return existing;
  }
  if (isAdminChatId(chatId) || chatId === 'web-console') {
    return getOrCreateUser(chatId, meta);
  }
  return null;
}

export function registerUserByAdmin(
  chatId: string,
  initialPoints = 0,
  meta?: { username?: string; displayName?: string }
): { user: BotUser; created: boolean } {
  const store = loadStore();
  const existing = store.users[chatId];
  const now = new Date().toISOString();
  if (existing) {
    let changed = false;
    if (meta?.username && existing.username !== meta.username) {
      existing.username = meta.username;
      changed = true;
    }
    if (meta?.displayName && existing.displayName !== meta.displayName) {
      existing.displayName = meta.displayName;
      changed = true;
    }
    if (changed) {
      existing.updatedAt = now;
      saveStore(store);
    }
    return { user: existing, created: false };
  }

  const safePoints = Math.max(0, Math.min(10000, Math.floor(initialPoints)));
  const user: BotUser = {
    chatId,
    username: meta?.username || `user_${chatId}`,
    displayName: meta?.displayName || `User ${chatId}`,
    language: 'en',
    points: safePoints,
    balanceEtb: safePoints * DEFAULT_PDF_PRICE_ETB,
    downloadsUsed: 0,
    pdfPriceEtb: DEFAULT_PDF_PRICE_ETB,
    lastFan: null,
    verifiedFans: [],
    starterBonusClaimed: true,
    createdAt: now,
    updatedAt: now,
  };
  store.users[chatId] = user;
  store.claimedStarterBonusIds[chatId] = store.claimedStarterBonusIds[chatId] || {
    claimedAt: now,
    pointsGranted: safePoints,
  };
  if (safePoints > 0) {
    appendCreditLog(store, chatId, safePoints, 'topup');
  }
  saveStore(store, true);
  return { user, created: true };
}

export function removeUserByAdmin(chatId: string): boolean {
  if (chatId === 'web-console' || isAdminChatId(chatId)) {
    return false;
  }
  const store = loadStore();
  if (!store.users[chatId]) {
    return false;
  }
  delete store.users[chatId];
  delete store.otpSessions[chatId];
  saveStore(store);
  return true;
}

export function getOrCreateUser(
  chatId: string,
  meta?: { username?: string; displayName?: string }
): BotUser {
  const store = loadStore();
  const existing = store.users[chatId];
  if (existing) {
    let changed = false;
    if (meta?.username && existing.username !== meta.username) {
      existing.username = meta.username;
      changed = true;
    }
    if (meta?.displayName && existing.displayName !== meta.displayName) {
      existing.displayName = meta.displayName;
      changed = true;
    }
    if (changed) {
      existing.updatedAt = new Date().toISOString();
      saveStore(store);
    }
    return existing;
  }

  // Strictly grant starter bonus ONCE per Telegram chatId — even if chat is cleared or user row is deleted
  const alreadyClaimed = Boolean(store.claimedStarterBonusIds[chatId]);
  const initialPoints = alreadyClaimed ? 0 : store.settings.starterPoints;
  const now = new Date().toISOString();

  if (!alreadyClaimed) {
    store.claimedStarterBonusIds[chatId] = {
      claimedAt: now,
      pointsGranted: initialPoints,
    };
  }

  const user: BotUser = {
    chatId,
    username: meta?.username || `user_${chatId}`,
    displayName: meta?.displayName || `Chat ${chatId}`,
    language: 'en',
    points: initialPoints,
    balanceEtb: initialPoints * DEFAULT_PDF_PRICE_ETB,
    downloadsUsed: 0,
    pdfPriceEtb: DEFAULT_PDF_PRICE_ETB,
    lastFan: null,
    verifiedFans: [],
    starterBonusClaimed: true,
    createdAt: now,
    updatedAt: now,
  };
  store.users[chatId] = user;
  if (initialPoints > 0) {
    appendCreditLog(store, chatId, initialPoints, 'starter');
  }
  saveStore(store, !alreadyClaimed);
  return user;
}

export function createPointRequest(user: BotUser): { request: PointRequest; isNew: boolean } {
  const store = loadStore();
  const existing = store.pointRequests.find((r) => r.chatId === user.chatId && r.status === 'pending');
  if (existing) {
    existing.username = user.username;
    existing.displayName = user.displayName;
    existing.createdAt = new Date().toISOString();
    saveStore(store);
    return { request: existing, isNew: false };
  }
  const request: PointRequest = {
    id: crypto.randomUUID(),
    chatId: user.chatId,
    username: user.username,
    displayName: user.displayName,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  store.pointRequests.unshift(request);
  if (store.pointRequests.length > 200) {
    store.pointRequests.length = 200;
  }
  saveStore(store);
  return { request, isNew: true };
}

export function hashSecret(secret: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(secret, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifySecret(secret: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) {
    return false;
  }
  const [salt, hexHash] = parts;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = crypto.scryptSync(secret, salt, 64);
  if (expected.length !== actual.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, actual);
}

export function maskFan(fan: string): string {
  const digits = fan.replace(/\D/g, '');
  if (digits.length <= 8) {
    return digits;
  }
  return `${digits.slice(0, 4)}••••${digits.slice(-4)}`;
}

const CO_ADMIN_CHAT_IDS = [
  '7180955075', // @nationaldagi
  '7186675284', // @NUMBGGG
];

export function getAdminChatIds(): string[] {
  const ids = new Set<string>();
  const primary = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim();
  if (primary) {
    for (const part of primary.split(',')) {
      const clean = part.trim();
      if (clean) ids.add(clean);
    }
  }
  const extras = process.env.TELEGRAM_ADMIN_CHAT_IDS?.trim();
  if (extras) {
    for (const part of extras.split(',')) {
      const clean = part.trim();
      if (clean) ids.add(clean);
    }
  }
  for (const coId of CO_ADMIN_CHAT_IDS) {
    ids.add(coId);
  }
  return Array.from(ids);
}

export function isAdminChatId(chatId: string): boolean {
  if (!chatId) return false;
  return getAdminChatIds().includes(chatId);
}

export function appendCreditLog(
  store: StoreState,
  chatId: string,
  deltaPoints: number,
  kind: CreditLog['kind']
): void {
  if (!deltaPoints) return;
  const priceEtb = store.users[chatId]?.pdfPriceEtb || DEFAULT_PDF_PRICE_ETB;
  store.creditLogs.unshift({
    id: crypto.randomUUID(),
    chatId,
    deltaPoints,
    amountEtb: deltaPoints * priceEtb,
    kind,
    createdAt: new Date().toISOString(),
  });
  if (store.creditLogs.length > 5000) {
    store.creditLogs.length = 5000;
  }
}

const ADDIS_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Addis_Ababa',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ADDIS_DISPLAY_DATE_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Addis_Ababa',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

const ADDIS_MONTH_LABEL_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Addis_Ababa',
  month: 'long',
  year: 'numeric',
});

export function toAddisDateKey(input: string | Date = new Date()): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  return ADDIS_DATE_FMT.format(d);
}

export function toAddisMonthKey(input: string | Date = new Date()): string {
  const key = toAddisDateKey(input);
  return key ? key.slice(0, 7) : '';
}

export function formatAddisDayLabel(dateKey: string): string {
  const d = new Date(`${dateKey}T12:00:00+03:00`);
  if (Number.isNaN(d.getTime())) return dateKey;
  return ADDIS_DISPLAY_DATE_FMT.format(d);
}

export function formatAddisMonthLabel(monthKey: string): string {
  const d = new Date(`${monthKey}-15T12:00:00+03:00`);
  if (Number.isNaN(d.getTime())) return monthKey;
  return ADDIS_MONTH_LABEL_FMT.format(d);
}

