import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { fetchFaydaApiBalance, getFaydaConfigStatus, redeemFaydaApiBalanceCode } from './server/faydaAdapter.ts';
import {
  PDF_DIR,
  PROOFS_DIR,
  addAllRegularUsersPoints,
  appendCreditLog,
  createPointRequest,
  exportStoreBackup,
  formatAddisDayLabel,
  formatAddisMonthLabel,
  getOrCreateUser,
  getTelegramDownloadTotals,
  hashSecret,
  hydrateStoreFromFirestore,
  isAdminChatId,
  loadStore,
  maskFan,
  mergeRestoreStoreBackup,
  registerUserByAdmin,
  removeUserByAdmin,
  saveStore,
  setAllRegularUsersPoints,
  toAddisDateKey,
  toAddisMonthKey,
  verifySecret,
} from './server/store.ts';
import {
  addOrRegisterUserAndNotify,
  broadcastNewsToUsers,
  configureTelegramWebhook,
  fetchBotIdentity,
  fetchTelegramFileBuffer,
  formatAccountSummary,
  formatPointsReceivedMessage,
  getTelegramRuntimeStatus,
  handleForgotFanByPhone,
  handleTelegramUpdate,
  initiateFanOtpFlow,
  isTelegramConfigured,
  sendTelegramMessage,
  startTelegramPolling,
  stopTelegramPolling,
  verifyOtpAndCreatePdf,
  type TelegramUpdate,
} from './server/telegramBot.ts';

dotenv.config();
dns.setDefaultResultOrder('ipv4first');

const PORT = Number(process.env.PORT) || 3000;
const SESSION_SIGNING_KEY = process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function signSessionToken(role: 'admin'): string {
  const payload = Buffer.from(
    JSON.stringify({
      role,
      exp: Date.now() + SESSION_TTL_MS,
      jti: crypto.randomUUID(),
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string | undefined): boolean {
  if (!token) {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return false;
  }
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as { exp?: number; role?: string };
    return decoded.role === 'admin' && typeof decoded.exp === 'number' && decoded.exp > Date.now();
  } catch {
    return false;
  }
}

function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return undefined;
  }
  return authHeader.slice(7).trim();
}

function isAdminAuthenticated(req: Request): boolean {
  return verifySessionToken(extractBearerToken(req));
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!isAdminAuthenticated(req)) {
    res.status(401).json({ error: 'Admin authentication required.' });
    return;
  }
  next();
}

function isAdminClaimRequired(): boolean {
  if (process.env.ADMIN_PASSCODE?.trim()) {
    return false;
  }
  const store = loadStore();
  return !store.adminPasswordHash;
}

function verifyAdminPasscode(passcode: string): boolean {
  const envPasscode = process.env.ADMIN_PASSCODE?.trim();
  if (envPasscode) {
    const a = Buffer.from(passcode);
    const b = Buffer.from(envPasscode);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const store = loadStore();
  if (!store.adminPasswordHash) {
    return false;
  }
  return verifySecret(passcode, store.adminPasswordHash);
}

async function createApp(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  const defaultJsonParser = express.json({ limit: '1mb' });
  app.use((req, res, next) => {
    if (req.path === '/api/admin/restore') {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  void hydrateStoreFromFirestore();

  if (isTelegramConfigured()) {
    await fetchBotIdentity();
    const publicBaseUrl = [
      process.env.PUBLIC_APP_URL,
      process.env.RENDER_EXTERNAL_URL,
    ]
      .map((v) => (v || '').trim().replace(/\/+$/, ''))
      .find((u) => u.startsWith('https://') && !/^https:\/\/ais-(?:dev|pre)-/i.test(u));

    const isAiStudioPreview =
      Boolean(process.env.K_SERVICE) ||
      /^https:\/\/ais-(?:dev|pre)-/i.test((process.env.APP_URL || '').trim());

    if (publicBaseUrl && process.env.TELEGRAM_FORCE_POLLING !== 'true') {
      const hookResult = await configureTelegramWebhook(
        `${publicBaseUrl}/api/telegram/webhook`,
        process.env.TELEGRAM_WEBHOOK_SECRET
      );
      if (!hookResult.ok) {
        void startTelegramPolling();
      }
    } else if (isAiStudioPreview && process.env.ENABLE_DEV_POLLING !== 'true') {
      console.info(
        '[telegram] AI Studio preview detected: skipping auto-polling so your live Render bot is not interrupted.'
      );
    } else {
      void startTelegramPolling();
    }
  }

  // Public status (booleans & safe origin only, never exposes API keys or tokens)
  app.get('/api/status', async (req, res) => {
    if (isTelegramConfigured()) {
      await fetchBotIdentity();
    }
    const fayda = getFaydaConfigStatus();
    const telegram = getTelegramRuntimeStatus();
    const rawAppUrl =
      process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
        ? process.env.APP_URL
        : process.env.RENDER_EXTERNAL_URL || '';
    const appUrl = rawAppUrl.trim().replace(/\/+$/, '');

    res.json({
      fayda,
      telegram,
      webhookUrl: appUrl ? `${appUrl}/api/telegram/webhook` : '/api/telegram/webhook',
      adminClaimRequired: isAdminClaimRequired(),
      adminAuthenticated: isAdminAuthenticated(req),
    });
  });

  // Admin auth
  app.post('/api/auth/setup', (req, res) => {
    if (!isAdminClaimRequired()) {
      res.status(409).json({ error: 'Admin access has already been configured.' });
      return;
    }
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (passcode.length < 8) {
      res.status(400).json({ error: 'Passcode must be at least 8 characters.' });
      return;
    }
    const store = loadStore();
    store.adminPasswordHash = hashSecret(passcode);
    saveStore(store);
    const token = signSessionToken('admin');
    res.json({ token, authenticated: true });
  });

  app.post('/api/auth/login', (req, res) => {
    if (isAdminClaimRequired()) {
      res.status(400).json({ error: 'First-run admin passcode setup is required.' });
      return;
    }
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (!verifyAdminPasscode(passcode)) {
      res.status(401).json({ error: 'Invalid passcode.' });
      return;
    }
    const token = signSessionToken('admin');
    res.json({ token, authenticated: true });
  });

  app.post('/api/auth/telegram-webapp', (req, res) => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
    const initData = typeof req.body?.initData === 'string' ? req.body.initData : '';
    if (!botToken || !initData) {
      res.status(401).json({ error: 'Telegram Mini App authentication unavailable.' });
      return;
    }
    try {
      const params = new URLSearchParams(initData);
      const hash = params.get('hash');
      if (!hash) {
        res.status(401).json({ error: 'Missing Telegram signature hash.' });
        return;
      }
      const pairs: string[] = [];
      for (const [key, value] of params.entries()) {
        if (key !== 'hash') {
          pairs.push(`${key}=${value}`);
        }
      }
      pairs.sort();
      const dataCheckString = pairs.join('\n');
      const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
      const computedHex = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
      const a = Buffer.from(hash, 'utf-8');
      const b = Buffer.from(computedHex, 'utf-8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.status(401).json({ error: 'Invalid Telegram signature.' });
        return;
      }
      const authDate = Number(params.get('auth_date') || 0);
      if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) {
        res.status(401).json({ error: 'Telegram session expired. Please reopen from the bot.' });
        return;
      }
      const rawUser = params.get('user');
      if (!rawUser) {
        res.status(401).json({ error: 'Missing Telegram user profile.' });
        return;
      }
      const parsedUser = JSON.parse(rawUser) as { id?: number | string; username?: string; first_name?: string };
      const tgChatId = String(parsedUser.id || '').trim();
      if (!tgChatId || !isAdminChatId(tgChatId)) {
        res.status(403).json({ error: 'Access denied. Admin accounts only.' });
        return;
      }
      const token = signSessionToken('admin');
      res.json({
        token,
        authenticated: true,
        adminUser: {
          chatId: tgChatId,
          username: parsedUser.username || '',
          displayName: parsedUser.first_name || 'Admin',
        },
      });
    } catch {
      res.status(401).json({ error: 'Invalid Telegram initData.' });
    }
  });

  // Web Console interactive flow (uses the same real Fayda REST API endpoints)
  app.get('/api/simulator/state', (req, res) => {
    const chatId =
      typeof req.query.chatId === 'string' && /^[a-zA-Z0-9_-]{3,40}$/.test(req.query.chatId)
        ? req.query.chatId
        : 'web-console';
    const store = loadStore();
    const user = getOrCreateUser(chatId, {
      username: 'web_operator',
      displayName: 'Web Console Session',
    });
    const pdfs = store.pdfRecords.filter((p) => p.chatId === chatId).slice(0, 12);
    const pendingSession = store.otpSessions[chatId]
      ? {
          fanMasked: maskFan(store.otpSessions[chatId].fan),
          sessionId: store.otpSessions[chatId].sessionId,
          maskedMobile: store.otpSessions[chatId].maskedMobile || null,
          expiresAt: store.otpSessions[chatId].expiresAt,
        }
      : null;

    res.json({
      user,
      accountSummary: formatAccountSummary(user),
      pdfs,
      pendingSession,
    });
  });

  app.post('/api/simulator/fan', async (req, res) => {
    try {
      const chatId =
        typeof req.body?.chatId === 'string' && /^[a-zA-Z0-9_-]{3,40}$/.test(req.body.chatId)
          ? req.body.chatId
          : 'web-console';
      const fan = typeof req.body?.fan === 'string' ? req.body.fan : '';
      const result = await initiateFanOtpFlow(chatId, fan, {
        username: 'web_operator',
        displayName: 'Web Console Session',
      });
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to initiate OTP.' });
    }
  });

  app.post('/api/simulator/forgot-fan', async (req, res) => {
    try {
      const chatId =
        typeof req.body?.chatId === 'string' && /^[a-zA-Z0-9_-]{3,40}$/.test(req.body.chatId)
          ? req.body.chatId
          : 'web-console';
      const phone = typeof req.body?.phone === 'string' ? req.body.phone : '';
      const result = await handleForgotFanByPhone(chatId, phone, {
        username: 'web_operator',
        displayName: 'Web Console Session',
      });
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Forgot FAN request failed.' });
    }
  });

  app.post('/api/simulator/verify-otp', async (req, res) => {
    try {
      const chatId =
        typeof req.body?.chatId === 'string' && /^[a-zA-Z0-9_-]{3,40}$/.test(req.body.chatId)
          ? req.body.chatId
          : 'web-console';
      const otp = typeof req.body?.otp === 'string' ? req.body.otp : '';
      const result = await verifyOtpAndCreatePdf(chatId, otp);
      if (!result.ok || !result.record) {
        res.status(400).json({ ok: false, messages: result.messages, hasPendingOtp: Boolean(result.canRetryOtp) });
        return;
      }
      res.json({
        ok: true,
        messages: result.messages,
        record: result.record,
        downloadUrl: `/api/pdfs/${result.record.id}`,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'OTP verification failed.' });
    }
  });

  app.post('/api/simulator/action', async (req, res) => {
    const chatId =
      typeof req.body?.chatId === 'string' && /^[a-zA-Z0-9_-]{3,40}$/.test(req.body.chatId)
        ? req.body.chatId
        : 'web-console';
    const action = typeof req.body?.action === 'string' ? req.body.action : '';
    const store = loadStore();
    const user = getOrCreateUser(chatId);

    switch (action) {
      case 'dashboard': {
        res.json({ ok: true, messages: [formatAccountSummary(user)] });
        return;
      }
      case 'language': {
        user.language = user.language === 'en' ? 'am' : 'en';
        user.updatedAt = new Date().toISOString();
        saveStore(store);
        res.json({
          ok: true,
          language: user.language,
          messages: [
            user.language === 'am' ? '🌐 ቋንቋ ወደ *አማርኛ* ተቀይሯል።' : '🌐 Language switched to *English*.',
          ],
        });
        return;
      }
      case 'help': {
        res.json({
          ok: true,
          messages: [
            user.language === 'am'
              ? '📖 *አጠቃቀም*\n1. 16-አሃዝ FAN ቁጥርዎን ይላኩ\n2. በስልክዎ የደረሰውን 6-አሃዝ OTP ያስገቡ\n3. የeFayda PDF ፋይልዎን ያውርዱ።'
              : '📖 *How to use*\n1. Send a 16-digit FAN number\n2. Enter the 6-digit OTP received on your phone\n3. Download or preview your eFayda PDF.',
          ],
        });
        return;
      }
      case 'forgot_fan': {
        res.json({
          ok: true,
          messages: [
            user.language === 'am'
              ? '🔎 *FAN ረሳሁ*\n\nየተመዘገቡበትን ስልክ ቁጥር ብቻ ያስገቡ (ለምሳሌ፡ `0911223344` ወይም `0711223344`)።'
              : '🔎 *Forgot FAN*\n\nEnter your registered Ethiopian phone number only (for example: `0911223344` or `0711223344`).',
          ],
        });
        return;
      }
      case 'my_id': {
        res.json({ ok: true, messages: [`🆔 Your User ID is \`${chatId}\``] });
        return;
      }
      case 'buy_points': {
        if (isAdminChatId(chatId)) {
          res.json({
            ok: true,
            messages: [
              user.language === 'am'
                ? '👑 *አድሚን ነዎት!* — ፖይንትዎ *♾️ Unlimited* ስለሆነ መግዛት አያስፈልግዎትም።'
                : '👑 *Admin Account* — Your points are *♾️ Unlimited*.',
            ],
          });
          return;
        }
        const { request } = createPointRequest(user);
        const contact = store.settings.adminContact.trim();
        const contactLine = contact
          ? user.language === 'am'
            ? `\n📞 የአድሚን አድራሻ: *${contact}*`
            : `\n📞 Admin contact: *${contact}*`
          : '';
        res.json({
          ok: true,
          request,
          messages: [
            user.language === 'am'
              ? `💳 *ፖይንት ለመግዛት / ለመጠየቅ*\n\n• የእርስዎ Chat ID: \`${chatId}\`\n• ቀሪ ፖይንት: *${user.points}*${contactLine}\n\n✅ ጥያቄዎ ወደ አድሚን ዳሽቦርድ ተልኳል — አድሚኑ ሲያጸድቀው ፖይንትዎ ይጨምራል።`
              : `💳 *Buy / Request Points*\n\n• Your Chat ID: \`${chatId}\`\n• Current Balance: *${user.points} pt${user.points === 1 ? '' : 's'}*${contactLine}\n\n✅ Your top-up request was queued in the Admin Dashboard.`,
          ],
        });
        return;
      }
      case 'cancel_otp': {
        delete store.otpSessions[chatId];
        saveStore(store);
        res.json({
          ok: true,
          messages: [user.language === 'am' ? '❌ የOTP ሂደቱ ተሰርዟል።' : '❌ OTP session cancelled.'],
        });
        return;
      }
      case 'resend_otp': {
        const targetFan = store.otpSessions[chatId]?.fan || user.lastFan;
        if (!targetFan) {
          res.status(400).json({ ok: false, messages: ['Send a 16-digit FAN number first.'] });
          return;
        }
        const result = await initiateFanOtpFlow(chatId, targetFan);
        res.status(result.ok ? 200 : 400).json(result);
        return;
      }
      default:
        res.status(400).json({ error: 'Unsupported action.' });
    }
  });

  // Secure PDF stream with strict UUID format & path confinement check
  app.get('/api/pdfs/:id', (req, res) => {
    const id = req.params.id;
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(id)) {
      res.status(400).json({ error: 'Invalid PDF identifier.' });
      return;
    }
    const store = loadStore();
    const record = store.pdfRecords.find((r) => r.id === id);
    if (!record) {
      res.status(404).json({ error: 'PDF record not found.' });
      return;
    }
    const resolvedPath = path.resolve(PDF_DIR, `${id}.pdf`);
    if (!resolvedPath.startsWith(PDF_DIR + path.sep) || !fs.existsSync(resolvedPath)) {
      res.status(404).json({ error: 'PDF file unavailable.' });
      return;
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${record.fileName}"`);
    fs.createReadStream(resolvedPath).pipe(res);
  });

  // Telegram Webhook endpoint
  app.post('/api/telegram/webhook', async (req, res) => {
    const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (expectedSecret) {
      const provided = req.headers['x-telegram-bot-api-secret-token'];
      const providedStr = typeof provided === 'string' ? provided : '';
      const a = Buffer.from(providedStr);
      const b = Buffer.from(expectedSecret);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.status(403).json({ error: 'Invalid webhook secret token.' });
        return;
      }
    }
    // Acknowledge immediately so slow Fayda API calls never trigger Telegram duplicate retries
    const update = req.body as TelegramUpdate;
    const incomingChatId =
      update?.message?.chat?.id ??
      update?.callback_query?.message?.chat?.id ??
      update?.callback_query?.from?.id ??
      'unknown';
    const updateKind = update?.callback_query ? 'callback_query' : update?.message ? 'message' : 'other';
    console.log(`[telegram] Webhook received: kind=${updateKind} chatId=${String(incomingChatId)}`);
    res.json({ ok: true });
    void handleTelegramUpdate(update).catch((err) => {
      console.warn('[telegram] Webhook update error:', err instanceof Error ? err.message : String(err));
    });
  });

  // Admin-protected management endpoints
  app.get('/api/admin/overview', requireAdmin, (_req, res) => {
    const store = loadStore();
    const todayDateKey = toAddisDateKey();
    const currentMonthKey = toAddisMonthKey();
    const weekAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    const weekStartDateKey = toAddisDateKey(weekAgo);

    const todayByChat = new Map<string, number>();
    const weekByChat = new Map<string, number>();
    const monthByChat = new Map<string, number>();
    const dayMap = new Map<string, { total: number; byUser: Map<string, number> }>();
    const monthMap = new Map<string, { total: number; byUser: Map<string, number> }>();

    let pdfsToday = 0;
    let pdfsWeek = 0;
    let pdfsMonth = 0;

    for (const rec of store.pdfRecords) {
      const dateKey = toAddisDateKey(rec.createdAt);
      const monthKey = toAddisMonthKey(rec.createdAt);
      if (!dateKey || !monthKey) continue;

      if (dateKey === todayDateKey) {
        pdfsToday += 1;
        todayByChat.set(rec.chatId, (todayByChat.get(rec.chatId) || 0) + 1);
      }
      if (dateKey >= weekStartDateKey && dateKey <= todayDateKey) {
        pdfsWeek += 1;
        weekByChat.set(rec.chatId, (weekByChat.get(rec.chatId) || 0) + 1);
      }
      if (monthKey === currentMonthKey) {
        pdfsMonth += 1;
        monthByChat.set(rec.chatId, (monthByChat.get(rec.chatId) || 0) + 1);
      }

      let dayBucket = dayMap.get(dateKey);
      if (!dayBucket) {
        dayBucket = { total: 0, byUser: new Map() };
        dayMap.set(dateKey, dayBucket);
      }
      dayBucket.total += 1;
      dayBucket.byUser.set(rec.chatId, (dayBucket.byUser.get(rec.chatId) || 0) + 1);

      let monthBucket = monthMap.get(monthKey);
      if (!monthBucket) {
        monthBucket = { total: 0, byUser: new Map() };
        monthMap.set(monthKey, monthBucket);
      }
      monthBucket.total += 1;
      monthBucket.byUser.set(rec.chatId, (monthBucket.byUser.get(rec.chatId) || 0) + 1);
    }

    if (!dayMap.has(todayDateKey)) {
      dayMap.set(todayDateKey, { total: 0, byUser: new Map() });
    }
    if (!monthMap.has(currentMonthKey)) {
      monthMap.set(currentMonthKey, { total: 0, byUser: new Map() });
    }

    const toUserCounts = (byUser: Map<string, number>) =>
      Array.from(byUser.entries())
        .map(([chatId, count]) => {
          const u = store.users[chatId];
          const isAdm = isAdminChatId(chatId);
          return {
            chatId,
            displayName: u?.displayName || `User ${chatId}`,
            username: u?.username || `user_${chatId}`,
            count,
            remainingPoints: u?.points ?? 0,
            remainingBirr: u?.balanceEtb ?? 0,
            isAdmin: isAdm,
          };
        })
        .sort((a, b) => b.count - a.count || a.displayName.localeCompare(b.displayName));

    const dailySummaries = Array.from(dayMap.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, 90)
      .map(([dateKey, bucket]) => ({
        dateKey,
        label: formatAddisDayLabel(dateKey),
        totalPdfs: bucket.total,
        users: toUserCounts(bucket.byUser),
      }));

    const monthlySummaries = Array.from(monthMap.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, 24)
      .map(([monthKey, bucket]) => ({
        monthKey,
        label: formatAddisMonthLabel(monthKey),
        totalPdfs: bucket.total,
        users: toUserCounts(bucket.byUser),
      }));

    const users = Object.values(store.users)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((u) => ({
        ...u,
        isAdmin: isAdminChatId(u.chatId),
        todayPdfs: todayByChat.get(u.chatId) || 0,
        weeklyPdfs: weekByChat.get(u.chatId) || 0,
        monthlyPdfs: monthByChat.get(u.chatId) || 0,
      }));
    const telegramUsers = users.filter((u) => u.chatId !== 'web-console');
    const pdfs = store.pdfRecords.slice(0, 200);
    const pointRequests = store.pointRequests.slice(0, 100).map((r) => ({
      id: r.id,
      chatId: r.chatId,
      username: r.username,
      displayName: r.displayName,
      status: r.status,
      pointsAdded: r.pointsAdded,
      hasProof: Boolean(r.proofImageName || r.proofFileId),
      proofCaption: r.proofCaption,
      proofSubmittedAt: r.proofSubmittedAt,
      createdAt: r.createdAt,
      resolvedAt: r.resolvedAt,
    }));
    const todayNewUsers = telegramUsers.filter(
      (u) => !u.isAdmin && u.createdAt && toAddisDateKey(u.createdAt) === todayDateKey
    ).length;
    const totalBalanceEtb = telegramUsers.reduce(
      (sum, u) => sum + (u.isAdmin ? 0 : (u.balanceEtb ?? u.points * (u.pdfPriceEtb || 15))),
      0
    );
    const totals = getTelegramDownloadTotals(store);
    const stats = {
      totalUsers: telegramUsers.length,
      allUsersIncludingSimulator: users.length,
      outOfPointsUsers: telegramUsers.filter((u) => !u.isAdmin && u.points <= 0).length,
      activeUsersWithPoints: telegramUsers.filter((u) => u.isAdmin || u.points > 0).length,
      pendingRequests: store.pointRequests.filter((r) => r.status === 'pending').length,
      totalPointsInCirculation: telegramUsers.reduce((sum, u) => sum + (u.isAdmin ? 0 : u.points), 0),
      totalPdfsDelivered: Math.max(store.pdfRecords.filter((r) => r.chatId !== 'web-console').length, totals.totalAllTimePdfs),
      totalDownloadsUsed: totals.totalAllTimePdfs,
      pdfsToday,
      pdfsWeek,
      pdfsMonth,
      todayNewUsers,
      totalBalanceEtb,
      todayDateKey,
      currentMonthKey,
    };
    res.json({
      users,
      pdfs,
      pointRequests,
      settings: store.settings,
      stats,
      dailySummaries,
      monthlySummaries,
    });
  });

  app.get('/api/admin/backup', requireAdmin, (_req, res) => {
    const backup = exportStoreBackup();
    const stamp = toAddisDateKey() || new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="fayda-backup-${stamp}.json"`);
    res.send(JSON.stringify(backup, null, 2));
  });

  app.post('/api/admin/restore', express.json({ limit: '10mb' }), requireAdmin, (req, res) => {
    try {
      const result = mergeRestoreStoreBackup(req.body);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid backup payload.' });
    }
  });

  app.post('/api/admin/settings', requireAdmin, (req, res) => {
    const rawStarter = Number(req.body?.starterPoints);
    if (!Number.isFinite(rawStarter) || rawStarter < 0 || rawStarter > 1000) {
      res.status(400).json({ error: 'starterPoints must be between 0 and 1000.' });
      return;
    }
    const adminContact =
      typeof req.body?.adminContact === 'string' ? req.body.adminContact.trim().slice(0, 120) : '';
    const store = loadStore();
    store.settings = {
      starterPoints: Math.floor(rawStarter),
      adminContact,
    };
    saveStore(store);
    res.json({ settings: store.settings });
  });

  app.get('/api/admin/fayda/balance', requireAdmin, async (_req, res) => {
    try {
      const balance = await fetchFaydaApiBalance();
      res.json(balance);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Balance check failed.' });
    }
  });

  app.post('/api/admin/fayda/balance/redeem', requireAdmin, async (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code) {
      res.status(400).json({ error: 'Enter the API balance code or link.' });
      return;
    }
    try {
      const result = await redeemFaydaApiBalanceCode(code);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not add API balance.' });
    }
  });

  app.post('/api/admin/users', requireAdmin, async (req, res) => {
    const rawChatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '';
    if (!/^-?\d{5,20}$/.test(rawChatId)) {
      res.status(400).json({ error: 'Provide a valid numeric Telegram User ID (e.g. 123456789).' });
      return;
    }
    const rawPoints = req.body?.points !== undefined ? Math.floor(Number(req.body.points)) : 0;
    if (!Number.isFinite(rawPoints) || rawPoints < 0 || rawPoints > 10000) {
      res.status(400).json({ error: 'Starting points must be between 0 and 10000.' });
      return;
    }
    const displayName =
      typeof req.body?.displayName === 'string' && req.body.displayName.trim()
        ? req.body.displayName.trim().slice(0, 64)
        : undefined;
    const result = await addOrRegisterUserAndNotify(
      rawChatId,
      rawPoints,
      displayName ? { displayName } : undefined
    );
    res.json(result);
  });

  app.delete('/api/admin/users/:chatId', requireAdmin, (req, res) => {
    const chatId = req.params.chatId;
    if (!/^[a-zA-Z0-9_-]{3,40}$/.test(chatId)) {
      res.status(400).json({ error: 'Invalid chatId.' });
      return;
    }
    const removed = removeUserByAdmin(chatId);
    if (!removed) {
      res.status(404).json({ error: 'User not found or cannot be deleted.' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/admin/broadcast', requireAdmin, async (req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 3500) {
      res.status(400).json({ error: 'Provide a news message between 1 and 3500 characters.' });
      return;
    }
    if (!isTelegramConfigured()) {
      res.status(400).json({ error: 'Telegram bot token is not configured.' });
      return;
    }
    const result = await broadcastNewsToUsers({ text: message });
    res.json(result);
  });

  app.post('/api/admin/users/bulk-points', requireAdmin, async (req, res) => {
    const mode = req.body?.mode === 'add' ? 'add' : 'set';
    const rawAmount =
      mode === 'add'
        ? Number(req.body?.addPoints ?? req.body?.points)
        : Number(req.body?.setPoints ?? req.body?.points);
    const minVal = mode === 'add' ? 1 : 0;
    if (!Number.isFinite(rawAmount) || rawAmount < minVal || rawAmount > 10000) {
      res.status(400).json({ error: `Points must be between ${minVal} and 10000.` });
      return;
    }
    const cleanAmount = Math.floor(rawAmount);
    const notifyUsers = Boolean(req.body?.notifyUsers);
    let notifiedCount = 0;

    if (mode === 'add') {
      const result = addAllRegularUsersPoints(cleanAmount);
      if (notifyUsers && isTelegramConfigured() && result.changedChatIds.length > 0) {
        for (const entry of result.changedChatIds) {
          if (entry.delta > 0 && /^-?\d{5,20}$/.test(entry.chatId)) {
            try {
              await sendTelegramMessage(
                entry.chatId,
                formatPointsReceivedMessage(entry.language, entry.delta, entry.points)
              );
              notifiedCount += 1;
            } catch {
              // Ignore unreachable Telegram users
            }
          }
        }
      }
      res.json({
        ok: true,
        mode: 'add',
        updatedCount: result.updatedCount,
        totalUsers: result.totalUsers,
        addedPoints: result.addedPoints,
        notifiedCount,
      });
      return;
    }

    const result = setAllRegularUsersPoints(cleanAmount);
    if (notifyUsers && isTelegramConfigured() && result.changedChatIds.length > 0) {
      for (const entry of result.changedChatIds) {
        if (entry.delta > 0 && /^-?\d{5,20}$/.test(entry.chatId)) {
          try {
            await sendTelegramMessage(
              entry.chatId,
              formatPointsReceivedMessage(entry.language, entry.delta, entry.points)
            );
            notifiedCount += 1;
          } catch {
            // Ignore unreachable Telegram users
          }
        }
      }
    }

    res.json({
      ok: true,
      mode: 'set',
      updatedCount: result.updatedCount,
      totalUsers: result.totalUsers,
      setPoints: result.setPoints,
      notifiedCount,
    });
  });

  app.post('/api/admin/users/:chatId/points', requireAdmin, async (req, res) => {
    const chatId = req.params.chatId;
    if (!/^[a-zA-Z0-9_-]{3,40}$/.test(chatId)) {
      res.status(400).json({ error: 'Invalid chatId.' });
      return;
    }
    const hasSet = req.body?.setPoints !== undefined && req.body?.setPoints !== null;
    const hasDelta = req.body?.deltaPoints !== undefined && req.body?.deltaPoints !== null;
    if (!hasSet && !hasDelta) {
      res.status(400).json({ error: 'Provide deltaPoints or setPoints.' });
      return;
    }

    const store = loadStore();
    const user = store.users[chatId] || registerUserByAdmin(chatId, 0).user;
    let addedAmount = 0;

    if (hasSet) {
      const target = Number(req.body.setPoints);
      if (!Number.isFinite(target) || target < 0 || target > 10000) {
        res.status(400).json({ error: 'setPoints must be between 0 and 10000.' });
        return;
      }
      const nextPoints = Math.floor(target);
      addedAmount = nextPoints - user.points;
      user.points = nextPoints;
    } else {
      const delta = Number(req.body.deltaPoints);
      if (!Number.isFinite(delta) || delta < -1000 || delta > 10000) {
        res.status(400).json({ error: 'deltaPoints must be between -1000 and 10000.' });
        return;
      }
      const nextPoints = Math.max(0, user.points + Math.round(delta));
      addedAmount = nextPoints - user.points;
      user.points = nextPoints;
    }

    user.balanceEtb = user.points * user.pdfPriceEtb;
    user.updatedAt = new Date().toISOString();
    if (addedAmount !== 0) {
      appendCreditLog(store, chatId, addedAmount, addedAmount > 0 ? 'topup' : 'adjustment');
    }
    saveStore(store);

    const notifyUser = Boolean(req.body?.notifyUser);
    let notified = false;
    if (notifyUser && addedAmount > 0 && /^-?\d{5,20}$/.test(chatId) && isTelegramConfigured()) {
      try {
        await sendTelegramMessage(
          chatId,
          formatPointsReceivedMessage(user.language, addedAmount, user.points)
        );
        notified = true;
      } catch {
        notified = false;
      }
    }

    res.json({ user, addedAmount, notified });
  });

  app.get('/api/admin/point-requests/:id/proof', requireAdmin, async (req, res) => {
    const reqId = req.params.id;
    const store = loadStore();
    const request = store.pointRequests.find((r) => r.id === reqId);
    if (!request || (!request.proofImageName && !request.proofFileId)) {
      res.status(404).json({ error: 'Payment proof screenshot not found.' });
      return;
    }

    if (request.proofImageName) {
      const safeName = path.basename(request.proofImageName);
      const resolvedPath = path.resolve(PROOFS_DIR, safeName);
      if (resolvedPath.startsWith(PROOFS_DIR + path.sep) && fs.existsSync(resolvedPath)) {
        res.setHeader('Content-Type', request.proofMimeType || 'image/jpeg');
        res.setHeader('Cache-Control', 'private, max-age=300');
        fs.createReadStream(resolvedPath).pipe(res);
        return;
      }
    }

    if (request.proofFileId && isTelegramConfigured()) {
      const fetched = await fetchTelegramFileBuffer(request.proofFileId);
      if (fetched) {
        res.setHeader('Content-Type', fetched.mimeType);
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.send(fetched.buffer);
        return;
      }
    }

    res.status(404).json({ error: 'Screenshot file is no longer available.' });
  });

  app.post('/api/admin/point-requests/:id/resolve', requireAdmin, async (req, res) => {
    const reqId = req.params.id;
    const action = req.body?.action === 'approve' ? 'approve' : req.body?.action === 'dismiss' ? 'dismiss' : null;
    if (!action) {
      res.status(400).json({ error: 'action must be "approve" or "dismiss".' });
      return;
    }
    const store = loadStore();
    const request = store.pointRequests.find((r) => r.id === reqId);
    if (!request) {
      res.status(404).json({ error: 'Point request not found.' });
      return;
    }
    if (request.status !== 'pending') {
      res.status(409).json({ error: 'Point request has already been resolved.' });
      return;
    }

    let notified = false;
    let user = store.users[request.chatId] || null;

    if (action === 'approve') {
      const addPoints = Math.floor(Number(req.body?.pointsToAdd));
      if (!Number.isFinite(addPoints) || addPoints < 1 || addPoints > 1000) {
        res.status(400).json({ error: 'pointsToAdd must be between 1 and 1000.' });
        return;
      }
      user = getOrCreateUser(request.chatId, {
        username: request.username,
        displayName: request.displayName,
      });
      user.points += addPoints;
      user.balanceEtb = user.points * user.pdfPriceEtb;
      user.updatedAt = new Date().toISOString();
      appendCreditLog(store, request.chatId, addPoints, 'topup');

      request.status = 'approved';
      request.pointsAdded = addPoints;
      request.resolvedAt = new Date().toISOString();
      saveStore(store);

      if (/^-?\d{5,20}$/.test(request.chatId) && isTelegramConfigured()) {
        try {
          await sendTelegramMessage(
            request.chatId,
            formatPointsReceivedMessage(user.language, addPoints, user.points)
          );
          notified = true;
        } catch {
          notified = false;
        }
      }
    } else {
      request.status = 'dismissed';
      request.resolvedAt = new Date().toISOString();
      saveStore(store);
    }

    res.json({ request, user, notified });
  });

  app.post('/api/admin/users/:chatId/credits', requireAdmin, (req, res) => {
    const chatId = req.params.chatId;
    if (!/^[a-zA-Z0-9_-]{3,40}$/.test(chatId)) {
      res.status(400).json({ error: 'Invalid chatId.' });
      return;
    }
    const deltaEtb = Number(req.body?.deltaEtb);
    if (!Number.isFinite(deltaEtb) || deltaEtb < -10000 || deltaEtb > 50000) {
      res.status(400).json({ error: 'Invalid credit adjustment amount.' });
      return;
    }
    const store = loadStore();
    const user = getOrCreateUser(chatId);
    const deltaPoints = Math.round(deltaEtb / (user.pdfPriceEtb || 15));
    user.points = Math.max(0, user.points + deltaPoints);
    user.balanceEtb = user.points * user.pdfPriceEtb;
    user.updatedAt = new Date().toISOString();
    saveStore(store);
    res.json({ user });
  });

  app.post('/api/admin/bot/polling', requireAdmin, async (req, res) => {
    const enable = Boolean(req.body?.enable);
    if (enable) {
      const result = await startTelegramPolling();
      res.status(result.started ? 200 : 400).json({
        ok: result.started,
        error: result.error,
        telegram: getTelegramRuntimeStatus(),
      });
      return;
    }
    stopTelegramPolling();
    res.json({ ok: true, telegram: getTelegramRuntimeStatus() });
  });

  app.post('/api/admin/bot/test-message', requireAdmin, async (req, res) => {
    const targetChatId =
      typeof req.body?.chatId === 'string' && req.body.chatId.trim()
        ? req.body.chatId.trim()
        : process.env.TELEGRAM_ADMIN_CHAT_ID?.trim() || '';
    if (!/^-?\d{5,20}$/.test(targetChatId)) {
      res.status(400).json({ error: 'Provide a valid numeric Telegram Chat ID or configure TELEGRAM_ADMIN_CHAT_ID.' });
      return;
    }
    try {
      await sendTelegramMessage(
        targetChatId,
        '✅ *Fayda Bot Connection Verified*\nYour server successfully dispatched this test message.'
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to send Telegram message.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Fayda Bot Console listening on http://0.0.0.0:${PORT}`);
  });
}

void createApp();
