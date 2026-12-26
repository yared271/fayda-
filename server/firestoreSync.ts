import fs from 'node:fs';
import path from 'node:path';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import type { BotUser, PdfRecord, StoreState } from './store.ts';

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

const CONFIG_PATH = path.resolve(process.cwd(), 'firebase-applet-config.json');

let cachedDb: Firestore | null = null;
let initAttempted = false;
let permissionWarned = false;
let firestoreAvailable: boolean | null = null;
let syncTimer: NodeJS.Timeout | null = null;
let pendingStateGetter: (() => StoreState) | null = null;
let syncing = false;

function readFirebaseConfig(): FirebaseAppletConfig | null {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      return null;
    }
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as FirebaseAppletConfig;
    const projectId = parsed.projectId?.trim();
    if (!projectId || projectId === 'remixed-project-id' || projectId === 'DEFAULT_GHP_PROJECT') {
      return null;
    }
    const dbId = parsed.firestoreDatabaseId?.trim();
    return {
      projectId,
      firestoreDatabaseId:
        dbId && dbId !== '(default)' && dbId !== 'remixed-firestore-database-id' ? dbId : undefined,
    };
  } catch {
    return null;
  }
}

let adcGuardInstalled = false;

function hasAdcEnvironment(): boolean {
  const gacPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (gacPath && fs.existsSync(gacPath)) {
    return true;
  }
  if (process.env.RENDER) {
    return false;
  }
  return Boolean(
    process.env.K_SERVICE ||
      process.env.CLOUD_RUN_JOB ||
      process.env.FUNCTION_TARGET ||
      process.env.GAE_ENV
  );
}

function getDb(): Firestore | null {
  if (initAttempted) {
    return cachedDb;
  }
  initAttempted = true;
  const config = readFirebaseConfig();
  if (!config?.projectId) {
    return null;
  }
  if (!hasAdcEnvironment()) {
    firestoreAvailable = false;
    if (!permissionWarned) {
      permissionWarned = true;
      console.info(
        '[firestore] No Google Cloud ADC in this environment (e.g. Render). Running cleanly with local store + /backup.'
      );
    }
    return null;
  }
  if (!adcGuardInstalled) {
    adcGuardInstalled = true;
    process.on('unhandledRejection', (reason) => {
      const msg = reason instanceof Error ? reason.message : String(reason);
      if (/Could not load the default credentials|NO_ADC_FOUND|MetadataLookupWarning/i.test(msg)) {
        firestoreAvailable = false;
        if (!permissionWarned) {
          permissionWarned = true;
          console.warn(
            '[firestore] Background ADC lookup failed; disabling Firestore sync for this process and continuing with local store.'
          );
        }
        return;
      }
      console.error('Unhandled promise rejection:', reason);
    });
  }
  try {
    const app: App = getApps().length
      ? getApp()
      : initializeApp({ projectId: config.projectId });
    cachedDb = config.firestoreDatabaseId
      ? getFirestore(app, config.firestoreDatabaseId)
      : getFirestore(app);
    cachedDb.settings({ ignoreUndefinedProperties: true });
    return cachedDb;
  } catch (err) {
    console.warn('[firestore] Admin SDK init skipped:', err instanceof Error ? err.message : String(err));
    cachedDb = null;
    return null;
  }
}

function handleFirestoreErr(err: unknown, context: string): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (/PERMISSION_DENIED|UNAUTHENTICATED|Could not load the default credentials|403/i.test(msg)) {
    firestoreAvailable = false;
    if (!permissionWarned) {
      permissionWarned = true;
      console.warn(
        `[firestore] ${context} unavailable (IAM/credentials not granted yet). Continuing with local store until roles/datastore.user is granted.`
      );
    }
    return;
  }
  console.warn(`[firestore] ${context} failed:`, msg);
}

export function isFirestoreConfigured(): boolean {
  return Boolean(readFirebaseConfig()?.projectId);
}

export function getFirestoreStatus(): { configured: boolean; connected: boolean | null } {
  return {
    configured: isFirestoreConfigured(),
    connected: firestoreAvailable,
  };
}

export async function loadSnapshotFromFirestore(): Promise<Partial<StoreState> | null> {
  const db = getDb();
  if (!db) {
    return null;
  }
  try {
    const metaSnap = await db.collection('fayda_state').doc('meta').get();
    const usersSnap = await db.collection('fayda_users').get();
    const pdfsSnap = await db.collection('fayda_pdfs').orderBy('createdAt', 'desc').limit(5000).get();
    const reqsSnap = await db.collection('fayda_point_requests').orderBy('createdAt', 'desc').limit(200).get();

    const metaData = metaSnap.exists ? (metaSnap.data() as Partial<StoreState>) : {};
    const users: Record<string, BotUser> = {};
    usersSnap.forEach((doc) => {
      const data = doc.data() as BotUser;
      if (data && typeof data === 'object') {
        users[doc.id] = { ...data, chatId: data.chatId || doc.id };
      }
    });
    const pdfRecords: PdfRecord[] = [];
    pdfsSnap.forEach((doc) => {
      const data = doc.data() as PdfRecord;
      if (data && typeof data === 'object') {
        pdfRecords.push({ ...data, id: data.id || doc.id });
      }
    });
    const pointRequests = reqsSnap.docs
      .map((doc) => doc.data() as StoreState['pointRequests'][number])
      .filter((r) => r && typeof r === 'object');

    firestoreAvailable = true;
    return {
      settings: metaData.settings,
      adminPasswordHash: metaData.adminPasswordHash,
      historicalStats: metaData.historicalStats,
      claimedStarterBonusIds: metaData.claimedStarterBonusIds,
      users,
      pdfRecords,
      pointRequests,
    };
  } catch (err) {
    handleFirestoreErr(err, 'hydrate');
    return null;
  }
}

async function flushSnapshotToFirestore(state: StoreState): Promise<void> {
  const db = getDb();
  if (!db || firestoreAvailable === false || syncing) {
    return;
  }
  syncing = true;
  try {
    const ops: Array<(batch: FirebaseFirestore.WriteBatch) => void> = [];
    ops.push((batch) => {
      batch.set(
        db.collection('fayda_state').doc('meta'),
        {
          settings: state.settings,
          adminPasswordHash: state.adminPasswordHash,
          historicalStats: state.historicalStats,
          claimedStarterBonusIds: state.claimedStarterBonusIds,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
    });

    for (const [chatId, user] of Object.entries(state.users)) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(chatId)) continue;
      ops.push((batch) => {
        batch.set(db.collection('fayda_users').doc(chatId), user, { merge: true });
      });
    }

    for (const rec of state.pdfRecords.slice(0, 200)) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(rec.id)) continue;
      ops.push((batch) => {
        batch.set(db.collection('fayda_pdfs').doc(rec.id), rec, { merge: true });
      });
    }

    for (const req of state.pointRequests.slice(0, 100)) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(req.id)) continue;
      ops.push((batch) => {
        batch.set(db.collection('fayda_point_requests').doc(req.id), req, { merge: true });
      });
    }

    const chunkSize = 400;
    for (let i = 0; i < ops.length; i += chunkSize) {
      const batch = db.batch();
      for (const apply of ops.slice(i, i + chunkSize)) {
        apply(batch);
      }
      await batch.commit();
    }
    firestoreAvailable = true;
  } catch (err) {
    handleFirestoreErr(err, 'sync');
  } finally {
    syncing = false;
  }
}

export function scheduleFirestoreSync(getState: () => StoreState): void {
  if (!isFirestoreConfigured() || firestoreAvailable === false) {
    return;
  }
  pendingStateGetter = getState;
  if (syncTimer) {
    return;
  }
  syncTimer = setTimeout(() => {
    syncTimer = null;
    const getter = pendingStateGetter;
    pendingStateGetter = null;
    if (getter) {
      void flushSnapshotToFirestore(getter());
    }
  }, 1500);
  syncTimer.unref?.();
}

export async function pushSinglePdfToFirestore(record: PdfRecord, user?: BotUser, historicalStats?: StoreState['historicalStats']): Promise<void> {
  const db = getDb();
  if (!db || firestoreAvailable === false) {
    return;
  }
  try {
    const batch = db.batch();
    if (/^[a-zA-Z0-9_-]{1,128}$/.test(record.id)) {
      batch.set(db.collection('fayda_pdfs').doc(record.id), record, { merge: true });
    }
    if (user && /^[a-zA-Z0-9_-]{1,64}$/.test(user.chatId)) {
      batch.set(db.collection('fayda_users').doc(user.chatId), user, { merge: true });
    }
    if (historicalStats) {
      batch.set(
        db.collection('fayda_state').doc('meta'),
        { historicalStats, updatedAt: new Date().toISOString() },
        { merge: true }
      );
    }
    await batch.commit();
    firestoreAvailable = true;
  } catch (err) {
    handleFirestoreErr(err, 'pdf-write');
  }
}
