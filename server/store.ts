import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  loadSnapshotFromFirestore,
  pushSinglePdfToFirestore,
  scheduleFirestoreSync,
} from './firestoreSync.ts';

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

export interface HistoricalUserDownloads {
  displayName: string;
  username: string;
  downloads: number;
  updatedAt: string;
}

export interface HistoricalDownloadStats {
  totalDownloads: number;
  byUser: Record<string, HistoricalUserDownloads>;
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
  historicalStats: HistoricalDownloadStats;
}

const CUSTOM_DATA_DIR = process.env.DATA_DIR?.trim();
export const DATA_DIR = CUSTOM_DATA_DIR ? path.resolve(CUSTOM_DATA_DIR) : path.resolve(process.cwd(), 'data');
export const PDF_DIR = path.resolve(DATA_DIR, 'pdfs');
export const PROOFS_DIR = path.resolve(DATA_DIR, 'proofs');
const STORE_PATH = path.resolve(DATA_DIR, 'bot-store.json');
const BONUS_LEDGER_PATH = path.resolve(DATA_DIR, 'claimed-bonus-ids.json');
const DOWNLOAD_TOTALS_PATH = path.resolve(DATA_DIR, 'download-totals.json');
const DEFAULT_PDF_PRICE_ETB = 15;
const ENV_STARTER_POINTS = Number(process.env.STARTER_POINTS);
const DEFAULT_STARTER_POINTS =
  Number.isFinite(ENV_STARTER_POINTS) && ENV_STARTER_POINTS >= 0
    ? Math.min(1000, Math.floor(ENV_STARTER_POINTS))
    : 1;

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

function readDownloadTotalsFile(): HistoricalDownloadStats {
  try {
    if (!fs.existsSync(DOWNLOAD_TOTALS_PATH)) {
      return { totalDownloads: 0, byUser: {} };
    }
    const raw = fs.readFileSync(DOWNLOAD_TOTALS_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<HistoricalDownloadStats>;
    const byUser: Record<string, HistoricalUserDownloads> = {};
    if (parsed.byUser && typeof parsed.byUser === 'object') {
      for (const [id, entry] of Object.entries(parsed.byUser)) {
        if (entry && typeof entry === 'object' && typeof entry.downloads === 'number' && Number.isFinite(entry.downloads)) {
          byUser[id] = {
            displayName: typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : `User ${id}`,
            username: typeof entry.username === 'string' && entry.username ? entry.username : `user_${id}`,
            downloads: Math.max(0, Math.floor(entry.downloads)),
            updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
          };
        }
      }
    }
    const sumUsers = Object.values(byUser).reduce((s, u) => s + u.downloads, 0);
    const totalDownloads = Math.max(
      sumUsers,
      typeof parsed.totalDownloads === 'number' && Number.isFinite(parsed.totalDownloads)
        ? Math.max(0, Math.floor(parsed.totalDownloads))
        : 0
    );
    return { totalDownloads, byUser };
  } catch {
    return { totalDownloads: 0, byUser: {} };
  }
}

function writeDownloadTotalsFile(stats: HistoricalDownloadStats): void {
  ensureDirs();
  const tmpPath = `${DOWNLOAD_TOTALS_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(stats, null, 2), 'utf-8');
  fs.renameSync(tmpPath, DOWNLOAD_TOTALS_PATH);
}

function mergeHistoricalStats(
  a?: Partial<HistoricalDownloadStats>,
  b?: Partial<HistoricalDownloadStats>
): HistoricalDownloadStats {
  const byUser: Record<string, HistoricalUserDownloads> = {};
  const apply = (src?: Partial<HistoricalDownloadStats>) => {
    if (!src?.byUser || typeof src.byUser !== 'object') return;
    for (const [id, entry] of Object.entries(src.byUser)) {
      if (!entry || typeof entry !== 'object') continue;
      const dl = typeof entry.downloads === 'number' && Number.isFinite(entry.downloads)
        ? Math.max(0, Math.floor(entry.downloads))
        : 0;
      const existing = byUser[id];
      const nextUpdated = typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString();
      if (!existing) {
        byUser[id] = {
          displayName: typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : `User ${id}`,
          username: typeof entry.username === 'string' && entry.username ? entry.username : `user_${id}`,
          downloads: dl,
          updatedAt: nextUpdated,
        };
      } else {
        existing.downloads = Math.max(existing.downloads, dl);
        if (nextUpdated >= existing.updatedAt) {
          if (entry.displayName) existing.displayName = entry.displayName;
          if (entry.username) existing.username = entry.username;
          existing.updatedAt = nextUpdated;
        }
      }
    }
  };
  apply(a);
  apply(b);
  const sumUsers = Object.values(byUser).reduce((s, u) => s + u.downloads, 0);
  const maxRawTotal = Math.max(
    typeof a?.totalDownloads === 'number' && Number.isFinite(a.totalDownloads) ? Math.floor(a.totalDownloads) : 0,
    typeof b?.totalDownloads === 'number' && Number.isFinite(b.totalDownloads) ? Math.floor(b.totalDownloads) : 0
  );
  return { totalDownloads: Math.max(sumUsers, maxRawTotal), byUser };
}

function createInitialState(): StoreState {
  const now = new Date().toISOString();
  const existingLedger = readBonusLedgerFile();
  const existingTotals = readDownloadTotalsFile();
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
        downloadsUsed: existingTotals.byUser['web-console']?.downloads || 0,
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
    historicalStats: existingTotals,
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

function reconcileDownloadTotals(state: StoreState): boolean {
  let changed = false;
  const pdfCountByChat = new Map<string, number>();
  let telegramPdfRecordsCount = 0;

  for (const rec of state.pdfRecords) {
    pdfCountByChat.set(rec.chatId, (pdfCountByChat.get(rec.chatId) || 0) + 1);
    if (rec.chatId !== 'web-console') {
      telegramPdfRecordsCount += 1;
    }
  }

  const nextStats = mergeHistoricalStats(state.historicalStats, undefined);

  // Sync from users -> historicalStats and historicalStats/pdfRecords -> users (monotonic, never decreases)
  for (const [chatId, u] of Object.entries(state.users)) {
    const recCount = pdfCountByChat.get(chatId) || 0;
    const histCount = nextStats.byUser[chatId]?.downloads || 0;
    const best = Math.max(u.downloadsUsed, recCount, histCount);
    if (u.downloadsUsed !== best) {
      u.downloadsUsed = best;
      changed = true;
    }
    const existing = nextStats.byUser[chatId];
    if (
      !existing ||
      existing.downloads !== best ||
      (u.displayName && existing.displayName !== u.displayName) ||
      (u.username && existing.username !== u.username)
    ) {
      nextStats.byUser[chatId] = {
        displayName: u.displayName || existing?.displayName || `User ${chatId}`,
        username: u.username || existing?.username || `user_${chatId}`,
        downloads: best,
        updatedAt: u.updatedAt || existing?.updatedAt || new Date().toISOString(),
      };
      changed = true;
    }
  }

  // Keep counts from pdfRecords even if a user row was deleted
  for (const [chatId, recCount] of pdfCountByChat.entries()) {
    const existing = nextStats.byUser[chatId];
    if (!existing || recCount > existing.downloads) {
      nextStats.byUser[chatId] = {
        displayName: existing?.displayName || state.users[chatId]?.displayName || `User ${chatId}`,
        username: existing?.username || state.users[chatId]?.username || `user_${chatId}`,
        downloads: Math.max(existing?.downloads || 0, recCount),
        updatedAt: existing?.updatedAt || new Date().toISOString(),
      };
      changed = true;
    }
  }

  const sumUsers = Object.entries(nextStats.byUser)
    .filter(([id]) => id !== 'web-console')
    .reduce((s, [, entry]) => s + entry.downloads, 0);
  const nextTotal = Math.max(nextStats.totalDownloads, sumUsers, telegramPdfRecordsCount);
  if (nextStats.totalDownloads !== nextTotal) {
    nextStats.totalDownloads = nextTotal;
    changed = true;
  }

  state.historicalStats = nextStats;
  return changed;
}

export function loadStore(): StoreState {
  if (cachedState) {
    return cachedState;
  }
  ensureDirs();
  if (!fs.existsSync(STORE_PATH)) {
    cachedState = createInitialState();
    reconcileDownloadTotals(cachedState);
    saveStore(cachedState, true);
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

    const mergedHistorical = mergeHistoricalStats(readDownloadTotalsFile(), parsed.historicalStats);

    cachedState = {
      adminPasswordHash: typeof parsed.adminPasswordHash === 'string' ? parsed.adminPasswordHash : null,
      settings: { starterPoints, adminContact },
      users: normalizedUsers,
      otpSessions: parsed.otpSessions && typeof parsed.otpSessions === 'object' ? parsed.otpSessions : {},
      pdfRecords: Array.isArray(parsed.pdfRecords) ? parsed.pdfRecords : [],
      pointRequests: Array.isArray(parsed.pointRequests) ? parsed.pointRequests : [],
      creditLogs: Array.isArray(parsed.creditLogs) ? parsed.creditLogs : [],
      claimedStarterBonusIds: mergedLedger,
      historicalStats: mergedHistorical,
    };
    const totalsChanged = reconcileDownloadTotals(cachedState);
    if (ledgerChanged || !fs.existsSync(BONUS_LEDGER_PATH)) {
      writeBonusLedgerFile(mergedLedger);
    }
    if (totalsChanged || !fs.existsSync(DOWNLOAD_TOTALS_PATH)) {
      writeDownloadTotalsFile(cachedState.historicalStats);
    }
    return cachedState;
  } catch {
    cachedState = createInitialState();
    reconcileDownloadTotals(cachedState);
    saveStore(cachedState, true);
    return cachedState;
  }
}

export function saveStore(state: StoreState, syncBonusLedger = false, syncDownloadTotals = false): void {
  ensureDirs();
  const totalsChanged = reconcileDownloadTotals(state);
  cachedState = state;
  const tmpPath = `${STORE_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
  fs.renameSync(tmpPath, STORE_PATH);
  if (syncBonusLedger) {
    writeBonusLedgerFile(state.claimedStarterBonusIds);
  }
  if (syncDownloadTotals || totalsChanged || !fs.existsSync(DOWNLOAD_TOTALS_PATH)) {
    writeDownloadTotalsFile(state.historicalStats);
  }
  scheduleFirestoreSync(() => cachedState || state);
}

export async function hydrateStoreFromFirestore(): Promise<void> {
  const snapshot = await loadSnapshotFromFirestore();
  if (!snapshot) {
    return;
  }
  const hasRemoteData =
    Boolean(snapshot.users && Object.keys(snapshot.users).length > 0) ||
    Boolean(snapshot.pdfRecords && snapshot.pdfRecords.length > 0) ||
    Boolean(snapshot.historicalStats && snapshot.historicalStats.totalDownloads > 0);
  if (hasRemoteData) {
    mergeRestoreStoreBackup(snapshot);
  } else {
    scheduleFirestoreSync(() => loadStore());
  }
}

export function recordPdfDownload(state: StoreState, record: PdfRecord): void {
  const user = state.users[record.chatId];
  if (user) {
    user.downloadsUsed = Math.max(0, Math.floor(user.downloadsUsed || 0)) + 1;
    user.updatedAt = record.createdAt;
  }
  state.pdfRecords.unshift(record);
  if (state.pdfRecords.length > 5000) {
    state.pdfRecords.length = 5000;
  }
  // Ensure historical total increments even when records exceed 5000
  const existing = state.historicalStats.byUser[record.chatId];
  state.historicalStats.byUser[record.chatId] = {
    displayName: user?.displayName || existing?.displayName || `User ${record.chatId}`,
    username: user?.username || existing?.username || `user_${record.chatId}`,
    downloads: Math.max(user?.downloadsUsed || 0, (existing?.downloads || 0) + 1),
    updatedAt: record.createdAt,
  };
  if (record.chatId !== 'web-console') {
    const sumUsers = Object.entries(state.historicalStats.byUser)
      .filter(([id]) => id !== 'web-console')
      .reduce((s, [, e]) => s + e.downloads, 0);
    state.historicalStats.totalDownloads = Math.max(state.historicalStats.totalDownloads + 1, sumUsers);
  }
  saveStore(state, false, true);
  void pushSinglePdfToFirestore(record, user, state.historicalStats);
}

export function getTelegramDownloadTotals(state?: StoreState) {
  const s = state || loadStore();
  const todayKey = toAddisDateKey();
  const currentMonthKey = toAddisMonthKey();
  const weekStartKey = toAddisDateKey(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000));
  let pdfsToday = 0;
  let pdfsWeek = 0;
  let pdfsMonth = 0;
  let telegramRecordsCount = 0;
  const todayByChat = new Map<string, number>();

  for (const rec of s.pdfRecords) {
    const dKey = toAddisDateKey(rec.createdAt);
    const mKey = toAddisMonthKey(rec.createdAt);
    if (!dKey || !mKey) continue;
    if (rec.chatId !== 'web-console') {
      telegramRecordsCount += 1;
    }
    if (dKey === todayKey) {
      pdfsToday += 1;
      todayByChat.set(rec.chatId, (todayByChat.get(rec.chatId) || 0) + 1);
    }
    if (dKey >= weekStartKey && dKey <= todayKey) {
      pdfsWeek += 1;
    }
    if (mKey === currentMonthKey) {
      pdfsMonth += 1;
    }
  }

  const tgUsersDownloadsSum = Object.values(s.users)
    .filter((u) => u.chatId !== 'web-console')
    .reduce((sum, u) => sum + Math.max(0, u.downloadsUsed || 0), 0);
  const historicalSum = Object.entries(s.historicalStats?.byUser || {})
    .filter(([id]) => id !== 'web-console')
    .reduce((sum, [, e]) => sum + Math.max(0, e.downloads || 0), 0);

  const totalAllTimePdfs = Math.max(
    s.historicalStats?.totalDownloads || 0,
    historicalSum,
    tgUsersDownloadsSum,
    telegramRecordsCount
  );

  return {
    todayKey,
    currentMonthKey,
    weekStartKey,
    pdfsToday,
    pdfsWeek,
    pdfsMonth,
    totalAllTimePdfs,
    todayByChat,
  };
}

export interface StoreBackupPayload {
  version: 1;
  exportedAt: string;
  settings: StoreSettings;
  users: Record<string, BotUser>;
  pdfRecords: PdfRecord[];
  pointRequests: PointRequest[];
  creditLogs: CreditLog[];
  claimedStarterBonusIds: Record<string, StarterBonusClaim>;
  historicalStats: HistoricalDownloadStats;
}

export function exportStoreBackup(): StoreBackupPayload {
  const store = loadStore();
  return JSON.parse(
    JSON.stringify({
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: store.settings,
      users: store.users,
      pdfRecords: store.pdfRecords,
      pointRequests: store.pointRequests,
      creditLogs: store.creditLogs,
      claimedStarterBonusIds: store.claimedStarterBonusIds,
      historicalStats: store.historicalStats,
    })
  ) as StoreBackupPayload;
}

export function mergeRestoreStoreBackup(rawPayload: unknown): {
  usersMerged: number;
  pdfsMerged: number;
  totalAllTimePdfs: number;
  pdfsToday: number;
} {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error('Invalid backup JSON file.');
  }
  const payload = rawPayload as Partial<StoreBackupPayload>;
  if (!payload.users && !payload.pdfRecords && !payload.historicalStats) {
    throw new Error('Backup file does not contain users or PDF download history.');
  }

  const store = loadStore();
  let usersMerged = 0;

  if (payload.users && typeof payload.users === 'object') {
    for (const [id, rawU] of Object.entries(payload.users)) {
      if (!rawU || typeof rawU !== 'object') continue;
      const incoming = normalizeUserPoints({ ...rawU, chatId: rawU.chatId || id });
      const existing = store.users[incoming.chatId];
      if (!existing) {
        store.users[incoming.chatId] = incoming;
      } else {
        // Keep highest cumulative download count and preserve newer profile/balance data.
        // If existing was auto-created after a restart with no downloads/verified FANs,
        // always prefer the restored backup balance so a restart never wipes real balances.
        const existingIsEmptyPlaceholder =
          existing.downloadsUsed === 0 && existing.verifiedFans.length === 0;
        const incomingNewer = (incoming.updatedAt || '') > (existing.updatedAt || '');
        existing.downloadsUsed = Math.max(existing.downloadsUsed, incoming.downloadsUsed);
        existing.verifiedFans = Array.from(new Set([...existing.verifiedFans, ...incoming.verifiedFans]));
        if (incomingNewer || existingIsEmptyPlaceholder) {
          existing.displayName = incoming.displayName || existing.displayName;
          existing.username = incoming.username || existing.username;
          existing.language = incoming.language || existing.language;
          existing.points = incoming.points;
          existing.balanceEtb = incoming.balanceEtb;
          existing.lastFan = incoming.lastFan ?? existing.lastFan;
          if (incomingNewer) {
            existing.updatedAt = incoming.updatedAt;
          }
        }
        if (incoming.createdAt && (!existing.createdAt || incoming.createdAt < existing.createdAt)) {
          existing.createdAt = incoming.createdAt;
        }
      }
      if (!store.claimedStarterBonusIds[incoming.chatId]) {
        store.claimedStarterBonusIds[incoming.chatId] = {
          claimedAt: incoming.createdAt || incoming.updatedAt || new Date().toISOString(),
          pointsGranted: incoming.points,
        };
      }
      usersMerged += 1;
    }
  }

  const seenPdfIds = new Set(store.pdfRecords.map((r) => r.id));
  let pdfsMerged = 0;
  if (Array.isArray(payload.pdfRecords)) {
    for (const rec of payload.pdfRecords) {
      if (!rec || typeof rec !== 'object' || typeof rec.id !== 'string' || typeof rec.chatId !== 'string') continue;
      if (!seenPdfIds.has(rec.id)) {
        seenPdfIds.add(rec.id);
        store.pdfRecords.push({
          id: rec.id,
          chatId: rec.chatId,
          fanMasked: typeof rec.fanMasked === 'string' ? rec.fanMasked : '',
          fullName: typeof rec.fullName === 'string' ? rec.fullName : 'Unknown',
          fileName: typeof rec.fileName === 'string' ? rec.fileName : `${rec.id}.pdf`,
          fileSizeBytes: typeof rec.fileSizeBytes === 'number' ? rec.fileSizeBytes : 0,
          pointsDeducted: typeof rec.pointsDeducted === 'number' ? rec.pointsDeducted : 0,
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
        });
        pdfsMerged += 1;
      }
    }
    store.pdfRecords.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    if (store.pdfRecords.length > 5000) {
      store.pdfRecords.length = 5000;
    }
  }

  if (payload.claimedStarterBonusIds && typeof payload.claimedStarterBonusIds === 'object') {
    store.claimedStarterBonusIds = {
      ...payload.claimedStarterBonusIds,
      ...store.claimedStarterBonusIds,
    };
  }

  if (Array.isArray(payload.pointRequests)) {
    const seenReq = new Set(store.pointRequests.map((r) => r.id));
    for (const req of payload.pointRequests) {
      if (req && typeof req.id === 'string' && !seenReq.has(req.id)) {
        seenReq.add(req.id);
        store.pointRequests.push(req);
      }
    }
    store.pointRequests.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    if (store.pointRequests.length > 200) store.pointRequests.length = 200;
  }

  if (Array.isArray(payload.creditLogs)) {
    const seenLog = new Set(store.creditLogs.map((l) => l.id));
    for (const log of payload.creditLogs) {
      if (log && typeof log.id === 'string' && !seenLog.has(log.id)) {
        seenLog.add(log.id);
        store.creditLogs.push(log);
      }
    }
    store.creditLogs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    if (store.creditLogs.length > 5000) store.creditLogs.length = 5000;
  }

  if (payload.settings && typeof payload.settings === 'object') {
    if (!store.settings.adminContact && typeof payload.settings.adminContact === 'string') {
      store.settings.adminContact = payload.settings.adminContact.trim().slice(0, 120);
    }
    if (
      typeof payload.settings.starterPoints === 'number' &&
      Number.isFinite(payload.settings.starterPoints) &&
      payload.settings.starterPoints > 0 &&
      store.settings.starterPoints === 0
    ) {
      store.settings.starterPoints = Math.min(1000, Math.floor(payload.settings.starterPoints));
    }
  }

  store.historicalStats = mergeHistoricalStats(store.historicalStats, payload.historicalStats);
  saveStore(store, true, true);

  const totals = getTelegramDownloadTotals(store);
  return {
    usersMerged,
    pdfsMerged,
    totalAllTimePdfs: totals.totalAllTimePdfs,
    pdfsToday: totals.pdfsToday,
  };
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

export function setAllRegularUsersPoints(
  targetPoints: number,
  kind: CreditLog['kind'] = 'adjustment'
): {
  updatedCount: number;
  totalUsers: number;
  setPoints: number;
  changedChatIds: Array<{ chatId: string; delta: number; language: BotLanguage; points: number }>;
} {
  const safeTarget = Math.max(0, Math.min(10000, Math.floor(targetPoints)));
  const store = loadStore();
  const now = new Date().toISOString();
  let updatedCount = 0;
  let totalUsers = 0;
  const changedChatIds: Array<{ chatId: string; delta: number; language: BotLanguage; points: number }> = [];

  for (const user of Object.values(store.users)) {
    if (user.chatId === 'web-console' || isAdminChatId(user.chatId)) {
      continue;
    }
    totalUsers += 1;
    const delta = safeTarget - user.points;
    user.points = safeTarget;
    user.balanceEtb = safeTarget * (user.pdfPriceEtb || DEFAULT_PDF_PRICE_ETB);
    if (delta !== 0) {
      user.updatedAt = now;
      appendCreditLog(store, user.chatId, delta, delta > 0 && kind === 'adjustment' ? 'topup' : kind);
      updatedCount += 1;
      changedChatIds.push({
        chatId: user.chatId,
        delta,
        language: user.language,
        points: safeTarget,
      });
    }
    if (!store.claimedStarterBonusIds[user.chatId]) {
      store.claimedStarterBonusIds[user.chatId] = {
        claimedAt: now,
        pointsGranted: safeTarget,
      };
    }
  }

  saveStore(store, true);
  return { updatedCount, totalUsers, setPoints: safeTarget, changedChatIds };
}

export function addAllRegularUsersPoints(
  deltaPoints: number,
  kind: CreditLog['kind'] = 'topup'
): {
  updatedCount: number;
  totalUsers: number;
  addedPoints: number;
  changedChatIds: Array<{ chatId: string; delta: number; language: BotLanguage; points: number }>;
} {
  const safeDelta = Math.max(1, Math.min(10000, Math.floor(deltaPoints)));
  const store = loadStore();
  const now = new Date().toISOString();
  let updatedCount = 0;
  let totalUsers = 0;
  const changedChatIds: Array<{ chatId: string; delta: number; language: BotLanguage; points: number }> = [];

  for (const user of Object.values(store.users)) {
    if (user.chatId === 'web-console' || isAdminChatId(user.chatId)) {
      continue;
    }
    totalUsers += 1;
    user.points = Math.min(100000, user.points + safeDelta);
    user.balanceEtb = user.points * (user.pdfPriceEtb || DEFAULT_PDF_PRICE_ETB);
    user.updatedAt = now;
    appendCreditLog(store, user.chatId, safeDelta, kind);
    updatedCount += 1;
    changedChatIds.push({
      chatId: user.chatId,
      delta: safeDelta,
      language: user.language,
      points: user.points,
    });
    if (!store.claimedStarterBonusIds[user.chatId]) {
      store.claimedStarterBonusIds[user.chatId] = {
        claimedAt: now,
        pointsGranted: safeDelta,
      };
    }
  }

  saveStore(store, true);
  return { updatedCount, totalUsers, addedPoints: safeDelta, changedChatIds };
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

