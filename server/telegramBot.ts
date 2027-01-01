import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createFaydaSession,
  fetchFaydaApiBalance,
  getFaydaConfigStatus,
  isForgotFanApiConfigured,
  redeemFaydaApiBalanceCode,
  requestForgotFanByPhone,
  validateEthiopianPhone,
  validateFanOrFin,
  verifyFaydaSessionAndDownloadPdf,
} from './faydaAdapter.ts';
import {
  PROOFS_DIR,
  addAllRegularUsersPoints,
  appendCreditLog,
  createPointRequest,
  exportStoreBackup,
  formatAddisDayLabel,
  formatAddisMonthLabel,
  getAdminChatIds,
  getOrCreateUser,
  getTelegramDownloadTotals,
  isAdminChatId,
  loadStore,
  maskFan,
  mergeRestoreStoreBackup,
  recordPdfDownload,
  registerUserByAdmin,
  removeUserByAdmin,
  saveStore,
  setAllRegularUsersPoints,
  toAddisDateKey,
  toAddisMonthKey,
  type BotLanguage,
  type BotUser,
  type PdfRecord,
} from './store.ts';

interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
}

interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
}

interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

let pollingActive = false;
let pollingTimer: ReturnType<typeof setTimeout> | null = null;
let lastUpdateOffset = 0;
let cachedBotInfo: { username: string; firstName: string } | null = null;
let cachedBotToken: string | null = null;
let lastPollingError: string | null = null;
const inFlightFanOtpChats = new Set<string>();
const inFlightApiByChat = new Set<string>();
const recentFanCooldown = new Map<string, number>();
const awaitingPhoneForForgotChats = new Set<string>();
const awaitingPaymentProofChats = new Set<string>();
type PendingAdminInput = {
  mode: 'add' | 'remove' | 'adduser' | 'news' | 'api_balance';
  targetChatId?: string;
};
const awaitingAdminInput = new Map<string, PendingAdminInput>();
const DUPLICATE_FAN_COOLDOWN_MS = 5000;

function getBotToken(): string {
  return process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
}

export function isTelegramConfigured(): boolean {
  const token = getBotToken();
  return /^\d+:[A-Za-z0-9_-]{20,}$/.test(token);
}

export function getTelegramRuntimeStatus(): {
  configured: boolean;
  pollingActive: boolean;
  botUsername: string | null;
  adminChatConfigured: boolean;
  webhookSecretConfigured: boolean;
  lastError: string | null;
} {
  return {
    configured: isTelegramConfigured(),
    pollingActive,
    botUsername: cachedBotInfo?.username || null,
    adminChatConfigured: getAdminChatIds().length > 0,
    webhookSecretConfigured: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET?.trim()),
    lastError: lastPollingError,
  };
}

async function telegramRequest<T>(method: string, payload?: Record<string, unknown>): Promise<T> {
  const token = getBotToken();
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram API error (${res.status})`);
  }
  return data.result as T;
}

export async function fetchBotIdentity(): Promise<{ username: string; firstName: string } | null> {
  if (!isTelegramConfigured()) {
    cachedBotInfo = null;
    cachedBotToken = null;
    return null;
  }
  const currentToken = getBotToken();
  if (cachedBotInfo && cachedBotToken === currentToken) {
    return cachedBotInfo;
  }
  try {
    const me = await telegramRequest<{ username: string; first_name: string }>('getMe');
    cachedBotInfo = { username: me.username, firstName: me.first_name };
    cachedBotToken = currentToken;
    return cachedBotInfo;
  } catch {
    return null;
  }
}

export async function sendTelegramMessage(
  chatId: string,
  text: string,
  replyMarkup?: Record<string, unknown>
): Promise<number | null> {
  const safeText = text.length > 3900 ? `${text.slice(0, 3900)}...` : text;
  try {
    const sent = await telegramRequest<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text: safeText,
      parse_mode: 'Markdown',
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    return typeof sent?.message_id === 'number' ? sent.message_id : null;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    if (/parse entities|can't parse/i.test(errMsg)) {
      const plainText = safeText.replace(/[`*]/g, '');
      const sent = await telegramRequest<{ message_id?: number }>('sendMessage', {
        chat_id: chatId,
        text: plainText,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
      return typeof sent?.message_id === 'number' ? sent.message_id : null;
    }
    throw err;
  }
}

async function editTelegramMessageText(
  chatId: string,
  messageId: number,
  text: string,
  inlineKeyboard?: Record<string, unknown>
): Promise<boolean> {
  const safeText = text.length > 3900 ? `${text.slice(0, 3900)}...` : text;
  try {
    await telegramRequest('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: safeText,
      parse_mode: 'Markdown',
      ...(inlineKeyboard ? { reply_markup: inlineKeyboard } : {}),
    });
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    if (/parse entities|can't parse/i.test(errMsg)) {
      try {
        await telegramRequest('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: safeText.replace(/[`*]/g, ''),
          ...(inlineKeyboard ? { reply_markup: inlineKeyboard } : {}),
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

function deleteTelegramMessageBackground(chatId: string, messageId: number | null): void {
  if (!messageId) return;
  void telegramRequest('deleteMessage', {
    chat_id: chatId,
    message_id: messageId,
  }).catch(() => {
    // Non-fatal cleanup
  });
}

function sendTelegramChatActionBackground(chatId: string, action: 'typing' | 'upload_document'): void {
  void telegramRequest('sendChatAction', {
    chat_id: chatId,
    action,
  }).catch(() => {
    // Non-fatal UX indicator
  });
}

export async function sendTelegramDocument(
  chatId: string,
  pdfBuffer: Buffer,
  fileName: string,
  caption: string,
  replyMarkup?: Record<string, unknown>
): Promise<void> {
  const token = getBotToken();
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }
  const sendWithParseMode = async (useMarkdown: boolean) => {
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('caption', useMarkdown ? caption : caption.replace(/[`*]/g, ''));
    if (useMarkdown) {
      form.append('parse_mode', 'Markdown');
    }
    if (replyMarkup) {
      form.append('reply_markup', JSON.stringify(replyMarkup));
    }
    form.append('document', new Blob([new Uint8Array(pdfBuffer)], { type: 'application/pdf' }), fileName);

    const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: 'POST',
      body: form,
    });
    return {
      ok: res.ok,
      status: res.status,
      data: (await res.json()) as { ok: boolean; description?: string },
    };
  };

  let attempt = await sendWithParseMode(true);
  if (!attempt.ok || !attempt.data.ok) {
    const desc = attempt.data.description || '';
    if (/parse entities|can't parse/i.test(desc)) {
      attempt = await sendWithParseMode(false);
    }
  }
  if (!attempt.ok || !attempt.data.ok) {
    throw new Error(attempt.data.description || `Telegram sendDocument failed (${attempt.status})`);
  }
}

async function sendTelegramJsonDocument(
  chatId: string,
  jsonText: string,
  fileName: string,
  caption: string
): Promise<void> {
  const token = getBotToken();
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }
  const form = new FormData();
  form.append('chat_id', chatId);
  form.append('caption', caption);
  form.append(
    'document',
    new Blob([Buffer.from(jsonText, 'utf-8')], { type: 'application/json' }),
    fileName
  );
  const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: 'POST',
    body: form,
  });
  const data = (await res.json()) as { ok: boolean; description?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram backup upload failed (${res.status})`);
  }
}

async function sendTelegramPhotoByFileId(
  chatId: string,
  fileId: string,
  caption?: string,
  replyMarkup?: Record<string, unknown>
): Promise<void> {
  const safeCaption = caption && caption.length > 1000 ? `${caption.slice(0, 1000)}...` : caption;
  try {
    await telegramRequest('sendPhoto', {
      chat_id: chatId,
      photo: fileId,
      ...(safeCaption ? { caption: safeCaption, parse_mode: 'Markdown' } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    if (safeCaption && /parse entities|can't parse/i.test(errMsg)) {
      await telegramRequest('sendPhoto', {
        chat_id: chatId,
        photo: fileId,
        caption: safeCaption.replace(/[`*]/g, ''),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
      return;
    }
    throw err;
  }
}

async function editTelegramMessageCaption(
  chatId: string,
  messageId: number,
  caption: string,
  inlineKeyboard?: Record<string, unknown>
): Promise<boolean> {
  const safeCaption = caption.length > 1000 ? `${caption.slice(0, 1000)}...` : caption;
  try {
    await telegramRequest('editMessageCaption', {
      chat_id: chatId,
      message_id: messageId,
      caption: safeCaption,
      parse_mode: 'Markdown',
      ...(inlineKeyboard ? { reply_markup: inlineKeyboard } : {}),
    });
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    if (/parse entities|can't parse/i.test(errMsg)) {
      try {
        await telegramRequest('editMessageCaption', {
          chat_id: chatId,
          message_id: messageId,
          caption: safeCaption.replace(/[`*]/g, ''),
          ...(inlineKeyboard ? { reply_markup: inlineKeyboard } : {}),
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export async function fetchTelegramFileBuffer(
  fileId: string
): Promise<{ buffer: Buffer; mimeType: string; ext: string } | null> {
  const token = getBotToken();
  if (!token || !fileId) return null;
  try {
    const info = await telegramRequest<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!info?.file_path) return null;
    const downloadUrl = `https://api.telegram.org/file/bot${token}/${info.file_path}`;
    const res = await fetch(downloadUrl);
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    const rawExt = path.extname(info.file_path).toLowerCase();
    const ext = ['.jpg', '.jpeg', '.png', '.webp'].includes(rawExt) ? rawExt : '.jpg';
    const mimeType =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return { buffer: Buffer.from(arr), mimeType, ext };
  } catch {
    return null;
  }
}

function saveProofBufferLocally(
  requestId: string,
  buffer: Buffer,
  ext: string
): string | null {
  try {
    if (!fs.existsSync(PROOFS_DIR)) {
      fs.mkdirSync(PROOFS_DIR, { recursive: true });
    }
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
    const fileName = `${requestId}${safeExt}`;
    const destPath = path.resolve(PROOFS_DIR, fileName);
    if (!destPath.startsWith(PROOFS_DIR + path.sep)) return null;
    fs.writeFileSync(destPath, buffer);
    return fileName;
  } catch {
    return null;
  }
}

async function sendTelegramDocumentByFileId(
  chatId: string,
  fileId: string,
  caption?: string,
  replyMarkup?: Record<string, unknown>
): Promise<void> {
  const safeCaption = caption && caption.length > 1000 ? `${caption.slice(0, 1000)}...` : caption;
  try {
    await telegramRequest('sendDocument', {
      chat_id: chatId,
      document: fileId,
      ...(safeCaption ? { caption: safeCaption, parse_mode: 'Markdown' } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    if (safeCaption && /parse entities|can't parse/i.test(errMsg)) {
      await telegramRequest('sendDocument', {
        chat_id: chatId,
        document: fileId,
        caption: safeCaption.replace(/[`*]/g, ''),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
      return;
    }
    throw err;
  }
}

function isAdminTelegramChat(chatId: string): boolean {
  return isAdminChatId(chatId);
}

function safeMdText(value: string): string {
  return value.replace(/[`*_[\]]/g, '').trim() || 'User';
}

function getMainReplyKeyboard(lang: BotLanguage, chatId?: string): Record<string, unknown> {
  const isAdmin = chatId ? isAdminTelegramChat(chatId) : false;
  const rows: Array<Array<{ text: string }>> =
    lang === 'am'
      ? [
          [{ text: '🪪 Fayda PDF አውርድ' }],
          [{ text: '🔎 FAN ረሳሁ' }, { text: '⭐ ፖይንቴ' }],
          [{ text: '💰 ፖይንት ይግዙ' }, { text: '✅ የተወረዱ IDs' }],
          [{ text: '🌐 ቋንቋ' }, { text: '❓ እገዛ' }],
        ]
      : lang === 'om'
        ? [
            [{ text: '🪪 Fayda PDF Buufadhu' }],
            [{ text: '🔎 FAN Dagadhe' }, { text: '⭐ Pooyintii Koo' }],
            [{ text: '💰 Pooyintii Biti' }, { text: '✅ ID Buufaman' }],
            [{ text: '🌐 Afaan' }, { text: '❓ Gargaarsa' }],
          ]
        : [
            [{ text: '🪪 Get Fayda PDF' }],
            [{ text: '🔎 Forgot FAN' }, { text: '⭐ My Points' }],
            [{ text: '💰 Buy Points' }, { text: '✅ Downloaded IDs' }],
            [{ text: '🌐 Language' }, { text: '❓ Help' }],
          ];
  if (isAdmin) {
    rows.push([
      {
        text:
          lang === 'am'
            ? '🛠 አድሚን ዳሽቦርድ'
            : lang === 'om'
              ? '🛠 Daashboordii Admin'
              : '🛠 Admin Panel',
      },
    ]);
  }
  return {
    keyboard: rows,
    resize_keyboard: true,
    is_persistent: true,
  };
}

function getLanguageReplyKeyboard(): Record<string, unknown> {
  return {
    keyboard: [
      [{ text: '🇬🇧 English' }, { text: '🇪🇹 አማርኛ (Amharic)' }],
      [{ text: '🇪🇹 Afaan Oromoo (Oromic)' }],
      [{ text: '🔙 Back' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function buildSelectLanguageText(lang: BotLanguage): string {
  if (lang === 'am') {
    return '🌐 *ቋንቋ ይምረጡ / Select Language*\n\nየሚፈልጉትን ቋንቋ ይምረጡ:';
  }
  if (lang === 'om') {
    return '🌐 *Afaan Filadhu / Select Language*\n\nAfaan barbaaddan filadhaa:';
  }
  return '🌐 *Select Language*\n\nChoose your preferred language:';
}

function buildHelpText(lang: BotLanguage): string {
  const contact = loadStore().settings.adminContact.trim();
  const supportLine = contact ? contact : '';

  if (lang === 'am') {
    return [
      '❓ *አጠቃቀም (How to use)*',
      '',
      'ይህ ቦት የእርስዎን ኦፊሴላዊ የFayda ብሔራዊ መታወቂያ ካርድ በPDF እንዲያወርዱ ይረዳዎታል።',
      '',
      '━━━━━━━━━━━━━━━',
      '📋 *የደረጃ በደረጃ መመሪያ*',
      '',
      '*ደረጃ 1 — ቋንቋ ይምረጡ*',
      'ቦቱን ሲከፍቱ የሚመርጡትን ቋንቋ ይምረጡ (English፣ አማርኛ፣ ወይም Afaan Oromoo)።',
      '',
      '*ደረጃ 2 — FAN ቁጥርዎን ይላኩ*',
      '🪪 Fayda PDF አውርድ ይጫኑ ወይም ባለ 16-አሃዝ *FAN* ቁጥርዎን በቀጥታ ይላኩ።',
      '',
      '*ደረጃ 3 — OTP ያስገቡ*',
      'OTP (የአንድ ጊዜ የይለፍ ቃል) ወደ ተመዘገበው ስልክ ቁጥርዎ ይላካል። ባለ 6-አሃዝ ኮዱን በ5 ደቂቃ ውስጥ ያስገቡ።',
      '',
      '*ደረጃ 4 — PDFዎን ይቀበሉ*',
      'የFayda መታወቂያ ካርድ PDFዎ በራስ-ሰር ይላክልዎታል።',
      '',
      '━━━━━━━━━━━━━━━',
      '💡 *ጠቃሚ ምክሮች*',
      '• OTP ካልደረሰዎት 🔄 Resend OTP ይጫኑ',
      '• ጊዜው ካለፈ FAN ቁጥርዎን እንደገና ይላኩ',
      '• አንድ ጊዜ ያወረዱትን PDF በፈለጉት ጊዜ በነፃ ድጋሚ ማውረድ ይችላሉ',
      '• የFAN ቁጥርዎ ባለ 16 አሃዝ ሲሆን በFayda መታወቂያዎ ላይ ታትሟል',
      '',
      '━━━━━━━━━━━━━━━',
      `📞 *እገዛ (Support):* ${supportLine}`.trimEnd(),
    ].join('\n');
  }

  if (lang === 'om') {
    return [
      '❓ *Akkaataa Itti Fayyadaman*',
      '',
      'Botiin kun kaardii eenyummaa biyyaalessaa Fayda keessan PDFtiin akka buufattan isin gargaara.',
      '',
      '━━━━━━━━━━━━━━━',
      '📋 *Qajeelfama Tarkaanfii-Tarkaanfiin*',
      '',
      '*Tarkaanfii 1 — Afaan keessan filadhaa*',
      'Yeroo jalqaba botii bantu afaan barbaaddan filadhaa (English, Amharic, ykn Oromic).',
      '',
      '*Tarkaanfii 2 — Lakkoofsa FAN keessan ergaa*',
      '🪪 Fayda PDF Buufadhu cuqaasaa ykn lakkoofsa *FAN* dijiitii 16 barreessaa ergaa.',
      '',
      '*Tarkaanfii 3 — OTP galchaa*',
      'OTP (koodiin yeroo tokkoo) lakkoofsa bilbilaa galmaaʼetti ergama. Koodii dijiitii 6 daqiiqaa 5 keessatti galchaa.',
      '',
      '*Tarkaanfii 4 — PDF keessan fudhadhaa*',
      'PDF kaardii eenyummaa Fayda keessan ofumaan isiniif ergama.',
      '',
      '━━━━━━━━━━━━━━━',
      '💡 *Gorsaawwan*',
      '• OTP yoo isin hin geenye 🔄 Resend OTP cuqaasaa',
      '• Yeroon yoo darbe lakkoofsa FAN keessan irra deebiʼaa ergaa',
      '• PDF yeroo tokko buufattan yeroo barbaaddan bilisaan irra deebiʼaa buufachuu dandeessu',
      '• Lakkoofsi FAN dijiitii 16 qaba — kaardii Fayda keessan irratti maxxanfameera',
      '',
      '━━━━━━━━━━━━━━━',
      `📞 *Deeggarsa (Support):* ${supportLine}`.trimEnd(),
    ].join('\n');
  }

  return [
    '❓ *How to use*',
    '',
    'This bot lets you download your official Fayda National ID card as a PDF.',
    '',
    '━━━━━━━━━━━━━━━',
    '📋 *Step-by-step guide*',
    '',
    '*Step 1 — Choose your language*',
    'When you first open the bot, select your preferred language (English, Amharic, or Oromic).',
    '',
    '*Step 2 — Send your FAN number*',
    'Tap 🪪 Get Fayda PDF or just type your 16-digit *FAN* number and send it.',
    '',
    '*Step 3 — Enter the OTP*',
    'An OTP (one-time password) will be sent to your registered phone number. Enter the 6-digit code within 5 minutes.',
    '',
    '*Step 4 — Receive your PDF*',
    'Your Fayda ID card PDF will be sent to you automatically.',
    '',
    '━━━━━━━━━━━━━━━',
    '💡 *Tips*',
    '• If you did not receive the OTP, tap 🔄 Resend OTP',
    '• If your session expires, just send your FAN number again',
    '• You can re-download an already verified PDF as many times as you need (free)',
    '• Your FAN number is 16 digits — it is printed on your Fayda ID card',
    '',
    '━━━━━━━━━━━━━━━',
    `📞 *Support:* ${supportLine}`.trimEnd(),
  ].join('\n');
}

function formatShortDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm} UTC`;
}

function getAllTelegramUsers(): BotUser[] {
  const store = loadStore();
  return Object.values(store.users).filter((u) => u.chatId !== 'web-console');
}

function getPeriodPdfStats() {
  const totals = getTelegramDownloadTotals();
  return {
    todayKey: totals.todayKey,
    currentMonthKey: totals.currentMonthKey,
    weekStartKey: totals.weekStartKey,
    pdfsToday: totals.pdfsToday,
    pdfsWeek: totals.pdfsWeek,
    pdfsMonth: totals.pdfsMonth,
    totalAllTimePdfs: totals.totalAllTimePdfs,
    todayByChat: totals.todayByChat,
  };
}

function buildAdminHomePayload(lang: BotLanguage): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const tgUsers = getAllTelegramUsers();
  const nonAdminUsers = tgUsers.filter((u) => !isAdminChatId(u.chatId));
  const outOfPoints = nonAdminUsers.filter((u) => u.points <= 0).length;
  const activeWithPoints = nonAdminUsers.filter((u) => u.points > 0).length;
  const totalPoints = nonAdminUsers.reduce((sum, u) => sum + u.points, 0);
  const totalPointsUsed = tgUsers.reduce((sum, u) => sum + u.verifiedFans.length, 0);
  const pendingRequests = store.pointRequests.filter((r) => r.status === 'pending').length;
  const { pdfsToday, pdfsWeek, pdfsMonth, totalAllTimePdfs, todayByChat } = getPeriodPdfStats();

  // Merge active Telegram users with any historical top downloaders so removed users never disappear from history
  const rankedUsers = [...tgUsers].sort((a, b) => {
    if (b.downloadsUsed !== a.downloadsUsed) return b.downloadsUsed - a.downloadsUsed;
    const aAdm = isAdminChatId(a.chatId) ? 1 : 0;
    const bAdm = isAdminChatId(b.chatId) ? 1 : 0;
    if (aAdm !== bAdm) return bAdm - aAdm;
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });

  const sortedUsers = [...tgUsers].sort((a, b) => {
    const aAdm = isAdminChatId(a.chatId) ? 1 : 0;
    const bAdm = isAdminChatId(b.chatId) ? 1 : 0;
    if (aAdm !== bAdm) return bAdm - aAdm;
    if (b.downloadsUsed !== a.downloadsUsed) return b.downloadsUsed - a.downloadsUsed;
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });

  const topDownloaders = rankedUsers.filter((u) => u.downloadsUsed > 0).slice(0, 5);
  const topDownloaderLines = topDownloaders.map((u, idx) => {
    const todayPdfs = todayByChat.get(u.chatId) || 0;
    const cleanName = safeMdText(u.displayName || `User ${u.chatId}`);
    const todaySuffix =
      todayPdfs > 0
        ? lang === 'am'
          ? ` (ዛሬ: *+${todayPdfs}*)`
          : ` (Today: *+${todayPdfs}*)`
        : '';
    return `${idx + 1}. *${cleanName}* (\`${u.chatId}\`) — *${u.downloadsUsed}* PDF${todaySuffix}`;
  });

  const maxListed = 20;
  const listedUsers = sortedUsers.slice(0, maxListed);
  const hiddenCount = Math.max(0, sortedUsers.length - listedUsers.length);

  const userLines: string[] = listedUsers.map((u, idx) => {
    const isAdm = isAdminChatId(u.chatId);
    const todayPdfs = todayByChat.get(u.chatId) || 0;
    const cleanName = safeMdText(u.displayName || `User ${u.chatId}`);
    const uname =
      u.username && u.username !== 'no_username' && u.username !== 'telegram_user'
        ? ` (@${safeMdText(u.username)})`
        : '';
    const badge = isAdm ? '👑' : `${idx + 1}.`;
    const pdfLabel =
      lang === 'am'
        ? todayPdfs > 0
          ? `*${u.downloadsUsed}* PDF (ዛሬ: *${todayPdfs}*)`
          : `*${u.downloadsUsed}* PDF`
        : todayPdfs > 0
          ? `*${u.downloadsUsed}* PDFs (Today: *${todayPdfs}*)`
          : `*${u.downloadsUsed}* PDFs`;
    const balLabel = isAdm ? '♾️ Unlimited' : `*${u.points} pts* (${u.balanceEtb ?? u.points * 15} birr)`;
    return [
      `${badge} *${cleanName}*${uname}`,
      `   🆔 \`${u.chatId}\` · 📄 ${pdfLabel}`,
      `   ⭐ ${lang === 'am' ? 'ቀሪ' : 'Left'}: ${balLabel}`,
    ].join('\n');
  });

  if (listedUsers.length === 0) {
    userLines.push(lang === 'am' ? '_ገና ተጠቃሚ የለም።_' : '_No users yet._');
  } else if (hiddenCount > 0) {
    userLines.push(
      lang === 'am'
        ? `\n_...እና ሌሎች ${hiddenCount} ተጠቃሚዎች (👥 ሁሉም ተጠቃሚዎች የሚለውን ይጫኑ)_`
        : `\n_...and ${hiddenCount} more users (tap 👥 All Users)_`
    );
  }

  const divider = '━━━━━━━━━━━━━━━━';
  const topSection =
    topDownloaderLines.length > 0
      ? [
          divider,
          lang === 'am' ? '💎 *Recent Top Users (ጠቅላላ + ዛሬ)*' : '💎 *Recent Top Users (All-Time + Today)*',
          ...topDownloaderLines,
        ].join('\n')
      : '';

  const text =
    lang === 'am'
      ? [
          '🛠 *የአድሚን ዳሽቦርድ (Admin)*',
          divider,
          `📅 *ዛሬ:* *${pdfsToday}* PDF  ·  📆 *7 ቀን:* *${pdfsWeek}*`,
          `🗓 *ወር:* *${pdfsMonth}* PDF  ·  📄 *ጠቅላላ (All-Time):* *${totalAllTimePdfs}*`,
          '',
          `👥 ተጠቃሚዎች: *${nonAdminUsers.length}*  (✅ *${activeWithPoints}* · 🚫 *${outOfPoints}*)`,
          `⭐ ቀሪ ፖይንት: *${totalPoints} pts*  ·  📊 ጥቅም ላይ የዋለ: *${totalPointsUsed} pts*`,
          `📩 የፖይንት ጥያቄ: *${pendingRequests}*  ·  🎁 ቦነስ: *${store.settings.starterPoints} pts*`,
          ...(topSection ? [topSection] : []),
          divider,
          `📋 *የተጠቃሚዎች ዝርዝር (${sortedUsers.length})*`,
          '',
          userLines.join('\n\n'),
          divider,
          '• `/report` — ዕለታዊ / ሳምንታዊ / ወርሃዊ',
          '• `/backup` — የሁሉም ዳታ ባካፕ (Export JSON)',
          '• `/addallpoints 2` · `/setallpoints 2` — ለሁሉም ፖይንት መጨመር',
          '• `/addbalance CODE` — የAPI ባላንስ መሙላት',
          '• `/news መልእክት` — ለሁሉም መልእክት መላክ',
          '• `/setstarter 1` · `/setcontact @admin`',
        ].join('\n')
      : [
          '🛠 *Admin Dashboard (Owner Only)*',
          divider,
          `📅 *Today:* *${pdfsToday}* PDF  ·  📆 *7 Days:* *${pdfsWeek}*`,
          `🗓 *Month:* *${pdfsMonth}* PDF  ·  📄 *All-Time:* *${totalAllTimePdfs}*`,
          '',
          `👥 Users: *${nonAdminUsers.length}*  (✅ *${activeWithPoints}* · 🚫 *${outOfPoints}*)`,
          `⭐ Points Left: *${totalPoints} pts*  ·  📊 Used: *${totalPointsUsed} pts*`,
          `📩 Pending Requests: *${pendingRequests}*  ·  🎁 Starter: *${store.settings.starterPoints} pts*`,
          ...(topSection ? [topSection] : []),
          divider,
          `📋 *Users & Downloads (${sortedUsers.length})*`,
          '',
          userLines.join('\n\n'),
          divider,
          '• `/report` — Daily / Weekly / Monthly',
          '• `/backup` — Export full backup JSON',
          '• `/addallpoints 2` · `/setallpoints 2` — Bulk user points',
          '• `/addbalance CODE` — Top up Fayda API balance',
          '• `/news Message` — Broadcast to all users',
          '• `/setstarter 1` · `/setcontact @admin`',
        ].join('\n');

  const botLink = cachedBotInfo?.username ? `https://t.me/${cachedBotInfo.username}` : '';
  const botLinkLine = botLink
    ? lang === 'am'
      ? `• 🔗 ቦት ሊንክ: \`${botLink}\``
      : `• 🔗 Bot Link: \`${botLink}\``
    : '';
  const finalText = botLinkLine ? `${text}\n${botLinkLine}` : text;

  const candidateUrls = [
    process.env.PUBLIC_APP_URL,
    process.env.RENDER_EXTERNAL_URL,
    process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL' ? process.env.APP_URL : '',
  ];
  const cleanAppUrl =
    candidateUrls
      .map((v) => (v || '').trim().replace(/\/+$/, ''))
      .find((u) => u.startsWith('https://') && !/^https:\/\/ais-(?:dev|pre)-/i.test(u)) || '';
  const webAppRow = cleanAppUrl
    ? [
        [
          {
            text: lang === 'am' ? '📱 አድሚን ፓናል ክፈት (Admin App)' : '📱 Open FAYDA ADMIN App',
            web_app: { url: `${cleanAppUrl}/?tgAdmin=1` },
          },
        ],
      ]
    : [];

  const replyMarkup = {
    inline_keyboard: [
      ...webAppRow,
      [
        {
          text:
            lang === 'am'
              ? `📊 ዕለታዊ / ሳምንታዊ / ወርሃዊ ሪፖርት (ዛሬ: ${pdfsToday})`
              : `📊 Daily / Weekly / Monthly Report (Today: ${pdfsToday})`,
          callback_data: 'adm_rep:daily:0',
        },
      ],
      [
        { text: lang === 'am' ? '➕ ፖይንት ጨምር' : '➕ Add Points', callback_data: 'adm_padd:0' },
        { text: lang === 'am' ? '➖ ፖይንት ቀንስ' : '➖ Remove Points', callback_data: 'adm_prem:0' },
      ],
      [
        { text: lang === 'am' ? '📢 ኒውስ ላክ (News)' : '📢 Send News', callback_data: 'adm_news' },
        {
          text:
            lang === 'am'
              ? `📩 የፖይንት ጥያቄዎች (${pendingRequests})`
              : `📩 Point Requests (${pendingRequests})`,
          callback_data: 'admin_requests:0',
        },
      ],
      [
        { text: lang === 'am' ? `👥 ሁሉም ተጠቃሚዎች (${tgUsers.length})` : `👥 All Users (${tgUsers.length})`, callback_data: 'adm_users:0' },
        { text: lang === 'am' ? `🚫 0 ፖይንት (${outOfPoints})` : `🚫 0 Points (${outOfPoints})`, callback_data: 'adm_zero:0' },
      ],
      [
        { text: lang === 'am' ? '➕ በID ጨምር' : '➕ Add User (ID)', callback_data: 'adm_adduser' },
        { text: lang === 'am' ? '💰 API ሂሳብ' : '💰 API Balance', callback_data: 'admin_balance' },
      ],
      [
        { text: lang === 'am' ? '➕ API ባላንስ ሙላ (Add Balance)' : '➕ Add API Balance', callback_data: 'admin_add_api_balance' },
      ],
      [
        { text: lang === 'am' ? '💾 ባካፕ (Backup)' : '💾 Backup', callback_data: 'adm_backup' },
        { text: lang === 'am' ? '🔄 አድስ (Refresh)' : '🔄 Refresh', callback_data: 'adm_home' },
      ],
    ],
  };

  return { text: finalText, replyMarkup };
}

type AdminReportPeriod = 'daily' | 'weekly' | 'monthly';

function formatUserRemainingShort(chatId: string): string {
  const store = loadStore();
  const u = store.users[chatId];
  if (isAdminChatId(chatId)) {
    return '♾️ Unlimited';
  }
  const pts = u?.points ?? 0;
  const birr = u?.balanceEtb ?? pts * 15;
  return `${pts} pts (${birr} birr)`;
}

function buildAdminActivityReportPayload(
  lang: BotLanguage,
  period: AdminReportPeriod,
  offset = 0
): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const todayKey = toAddisDateKey();
  const currentMonthKey = toAddisMonthKey();
  const weekStartKey = toAddisDateKey(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000));

  const tabsRow = [
    { text: period === 'daily' ? '• 📅 Daily •' : '📅 Daily', callback_data: 'adm_rep:daily:0' },
    { text: period === 'weekly' ? '• 📆 Weekly •' : '📆 Weekly', callback_data: 'adm_rep:weekly:0' },
    { text: period === 'monthly' ? '• 🗓 Monthly •' : '🗓 Monthly', callback_data: 'adm_rep:monthly:0' },
  ];

  const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [tabsRow];
  const lines: string[] = [];

  if (period === 'daily') {
    const daySet = new Set<string>([todayKey]);
    for (const rec of store.pdfRecords) {
      const k = toAddisDateKey(rec.createdAt);
      if (k) daySet.add(k);
    }
    const dayKeys = Array.from(daySet).sort((a, b) => b.localeCompare(a));
    const idx = Math.max(0, Math.min(offset, dayKeys.length - 1));
    const selectedKey = dayKeys[idx];
    const dayLabel = formatAddisDayLabel(selectedKey);
    const isToday = selectedKey === todayKey;

    const recordsForDay = store.pdfRecords.filter((r) => toAddisDateKey(r.createdAt) === selectedKey);
    const byUser = new Map<string, number>();
    for (const rec of recordsForDay) {
      byUser.set(rec.chatId, (byUser.get(rec.chatId) || 0) + 1);
    }
    const sortedUsers = Array.from(byUser.entries()).sort((a, b) => b[1] - a[1]);

    lines.push(
      lang === 'am'
        ? `📅 *ዕለታዊ የPDF ሪፖርት — ${dayLabel}${isToday ? ' (ዛሬ)' : ''}*`
        : `📅 *Daily PDF Report — ${dayLabel}${isToday ? ' (Today)' : ''}*`,
      '',
      lang === 'am'
        ? `📄 *በዚህ ቀን የወረዱ ጠቅላላ PDFs:* *${recordsForDay.length}*`
        : `📄 *Total PDFs on this day:* *${recordsForDay.length}*`,
      ''
    );

    if (sortedUsers.length === 0) {
      lines.push(lang === 'am' ? 'በዚህ ቀን ምንም PDF አልወረደም።' : 'No PDFs downloaded on this day.');
    } else {
      lines.push(
        lang === 'am'
          ? '*በተጠቃሚ (የወረደ PDF እና ቀሪ Balance):*'
          : '*Per User (Downloaded & Remaining Balance):*'
      );
      sortedUsers.slice(0, 20).forEach(([cid, count], i) => {
        const u = store.users[cid];
        const name = safeMdText(u?.displayName || `User ${cid}`);
        const leftStr = formatUserRemainingShort(cid);
        lines.push(`${i + 1}. *${name}* — *${count} PDF${count === 1 ? '' : 's'}* · ቀሪ / Left: *${leftStr}*`);
      });

      const recentLogs = recordsForDay.slice(0, 8);
      if (recentLogs.length > 0) {
        lines.push('', lang === 'am' ? '*የቅርብ ጊዜ ውርዶች:*' : '*Recent Downloads:*');
        recentLogs.forEach((rec) => {
          const u = store.users[rec.chatId];
          const who = safeMdText(u?.displayName || rec.chatId);
          const tm = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Africa/Addis_Ababa',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(new Date(rec.createdAt));
          lines.push(`• ${tm} — *${who}* → ${safeMdText(rec.fullName)}`);
        });
      }
    }

    // Show active balances summary for all users at bottom if helpful
    const nonAdminBalances = getAllTelegramUsers()
      .filter((u) => !isAdminChatId(u.chatId) && !byUser.has(u.chatId))
      .slice(0, 6);
    if (nonAdminBalances.length > 0) {
      lines.push('', lang === 'am' ? '*ሌሎች ተጠቃሚዎች (ቀሪ Balance):*' : '*Other Users (Remaining Balance):*');
      nonAdminBalances.forEach((u) => {
        lines.push(`• ${safeMdText(u.displayName)}: *${u.points} pts* (${u.balanceEtb} birr)`);
      });
    }

    const navRow: Array<{ text: string; callback_data: string }> = [];
    if (idx < dayKeys.length - 1) {
      navRow.push({
        text: `◀ ${formatAddisDayLabel(dayKeys[idx + 1])}`,
        callback_data: `adm_rep:daily:${idx + 1}`,
      });
    }
    if (idx > 0) {
      navRow.push({
        text: `${idx === 1 ? 'Today' : formatAddisDayLabel(dayKeys[idx - 1])} ▶`,
        callback_data: `adm_rep:daily:${idx - 1}`,
      });
    }
    if (navRow.length > 0) inlineKeyboard.push(navRow);
  } else if (period === 'weekly') {
    const recordsWeek = store.pdfRecords.filter((r) => {
      const k = toAddisDateKey(r.createdAt);
      return Boolean(k && k >= weekStartKey && k <= todayKey);
    });
    const byDay = new Map<string, { total: number; users: Map<string, number> }>();
    const byUser = new Map<string, number>();

    for (const rec of recordsWeek) {
      const k = toAddisDateKey(rec.createdAt);
      if (!k) continue;
      let d = byDay.get(k);
      if (!d) {
        d = { total: 0, users: new Map() };
        byDay.set(k, d);
      }
      d.total += 1;
      d.users.set(rec.chatId, (d.users.get(rec.chatId) || 0) + 1);
      byUser.set(rec.chatId, (byUser.get(rec.chatId) || 0) + 1);
    }

    lines.push(
      lang === 'am'
        ? `📆 *ሳምንታዊ የPDF ሪፖርት (${formatAddisDayLabel(weekStartKey)} – ዛሬ)*`
        : `📆 *Weekly PDF Report (${formatAddisDayLabel(weekStartKey)} – Today)*`,
      '',
      lang === 'am'
        ? `📄 *የ7 ቀን ጠቅላላ PDFs:* *${recordsWeek.length}*`
        : `📄 *Total 7-Day PDFs:* *${recordsWeek.length}*`,
      ''
    );

    const sortedDays = Array.from(byDay.entries()).sort((a, b) => b[0].localeCompare(a[0]));
    if (sortedDays.length === 0) {
      lines.push(lang === 'am' ? 'በዚህ ሳምንት ምንም PDF አልወረደም።' : 'No PDFs downloaded in the last 7 days.');
    } else {
      lines.push(lang === 'am' ? '*በየቀኑ (Day-by-Day):*' : '*Day-by-Day Breakdown:*');
      sortedDays.forEach(([dKey, info]) => {
        const userSummary = Array.from(info.users.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([cid, cnt]) => `${safeMdText(store.users[cid]?.displayName || cid)} (${cnt})`)
          .join(', ');
        lines.push(`• *${formatAddisDayLabel(dKey)}*: *${info.total} PDF* — ${userSummary}`);
      });

      lines.push(
        '',
        lang === 'am' ? '*የሳምንቱ ተጠቃሚዎች እና ቀሪ Balance:*' : '*Weekly User Totals & Remaining Balance:*'
      );
      Array.from(byUser.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .forEach(([cid, cnt], i) => {
          const name = safeMdText(store.users[cid]?.displayName || `User ${cid}`);
          lines.push(`${i + 1}. *${name}* — *${cnt} PDF* · ቀሪ / Left: *${formatUserRemainingShort(cid)}*`);
        });
    }
  } else {
    const monthSet = new Set<string>([currentMonthKey]);
    for (const rec of store.pdfRecords) {
      const m = toAddisMonthKey(rec.createdAt);
      if (m) monthSet.add(m);
    }
    const monthKeys = Array.from(monthSet).sort((a, b) => b.localeCompare(a));
    const idx = Math.max(0, Math.min(offset, monthKeys.length - 1));
    const selectedMonth = monthKeys[idx];
    const monthLabel = formatAddisMonthLabel(selectedMonth);

    const recordsMonth = store.pdfRecords.filter((r) => toAddisMonthKey(r.createdAt) === selectedMonth);
    const byDay = new Map<string, { total: number; users: Map<string, number> }>();
    const byUser = new Map<string, number>();

    for (const rec of recordsMonth) {
      const dKey = toAddisDateKey(rec.createdAt);
      if (!dKey) continue;
      let d = byDay.get(dKey);
      if (!d) {
        d = { total: 0, users: new Map() };
        byDay.set(dKey, d);
      }
      d.total += 1;
      d.users.set(rec.chatId, (d.users.get(rec.chatId) || 0) + 1);
      byUser.set(rec.chatId, (byUser.get(rec.chatId) || 0) + 1);
    }

    lines.push(
      lang === 'am' ? `🗓 *ወርሃዊ የPDF ሪፖርት — ${monthLabel}*` : `🗓 *Monthly PDF Report — ${monthLabel}*`,
      '',
      lang === 'am'
        ? `📄 *የወሩ ጠቅላላ PDFs:* *${recordsMonth.length}*`
        : `📄 *Total PDFs in ${monthLabel}:* *${recordsMonth.length}*`,
      ''
    );

    const sortedDays = Array.from(byDay.entries()).sort((a, b) => b[0].localeCompare(a[0]));
    if (sortedDays.length === 0) {
      lines.push(lang === 'am' ? 'በዚህ ወር ምንም PDF አልወረደም።' : 'No PDFs downloaded in this month.');
    } else {
      lines.push(lang === 'am' ? '*በቀናት (Daily Totals):*' : '*Daily Totals in Month:*');
      sortedDays.slice(0, 15).forEach(([dKey, info]) => {
        const parts = Array.from(info.users.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([cid, cnt]) => `${safeMdText(store.users[cid]?.displayName || cid)} (${cnt})`)
          .join(', ');
        lines.push(`• *${formatAddisDayLabel(dKey)}*: *${info.total}* — ${parts}`);
      });

      lines.push(
        '',
        lang === 'am' ? '*የወሩ ተጠቃሚዎች እና ቀሪ Balance:*' : '*Monthly User Totals & Remaining Balance:*'
      );
      Array.from(byUser.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .forEach(([cid, cnt], i) => {
          const name = safeMdText(store.users[cid]?.displayName || `User ${cid}`);
          lines.push(`${i + 1}. *${name}* — *${cnt} PDF* · ቀሪ / Left: *${formatUserRemainingShort(cid)}*`);
        });
    }

    const navRow: Array<{ text: string; callback_data: string }> = [];
    if (idx < monthKeys.length - 1) {
      navRow.push({
        text: `◀ ${formatAddisMonthLabel(monthKeys[idx + 1])}`,
        callback_data: `adm_rep:monthly:${idx + 1}`,
      });
    }
    if (idx > 0) {
      navRow.push({
        text: `${formatAddisMonthLabel(monthKeys[idx - 1])} ▶`,
        callback_data: `adm_rep:monthly:${idx - 1}`,
      });
    }
    if (navRow.length > 0) inlineKeyboard.push(navRow);
  }

  inlineKeyboard.push([
    { text: lang === 'am' ? '🔄 አድስ' : '🔄 Refresh', callback_data: `adm_rep:${period}:${offset}` },
    { text: lang === 'am' ? '⬅️ ወደ አድሚን' : '⬅️ Back to Admin', callback_data: 'adm_home' },
  ]);

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: inlineKeyboard } };
}

type AdminListMode = 'all' | 'zero' | 'padd' | 'prem';

function buildAdminUsersPayload(
  lang: BotLanguage,
  mode: AdminListMode,
  page: number
): { text: string; replyMarkup: Record<string, unknown> } {
  const pageSize = 5;
  const allTgUsers = getAllTelegramUsers()
    .filter((u) => (mode === 'zero' ? !isAdminChatId(u.chatId) && u.points <= 0 : true))
    .sort((a, b) => {
      if (mode === 'prem') {
        if (b.points !== a.points) return b.points - a.points;
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  const totalPages = Math.max(1, Math.ceil(allTgUsers.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = allTgUsers.slice(safePage * pageSize, safePage * pageSize + pageSize);

  const title =
    mode === 'padd'
      ? lang === 'am'
        ? `➕ *ፖይንት ለመጨመር ተጠቃሚ ይምረጡ* (${allTgUsers.length})`
        : `➕ *Select a User to Add Points* (${allTgUsers.length})`
      : mode === 'prem'
        ? lang === 'am'
          ? `➖ *ፖይንት ለመቀነስ ተጠቃሚ ይምረጡ* (${allTgUsers.length})`
          : `➖ *Select a User to Remove Points* (${allTgUsers.length})`
        : mode === 'zero'
          ? lang === 'am'
            ? `🚫 *ፖይንት ያለቀባቸው ተጠቃሚዎች* (${allTgUsers.length})`
            : `🚫 *Out of Points Users* (${allTgUsers.length})`
          : lang === 'am'
            ? `👥 *ሁሉም ተጠቃሚዎች (ዝርዝር)* (${allTgUsers.length})`
            : `👥 *All Telegram Users (Detailed)* (${allTgUsers.length})`;

  const lines = [title, ''];
  const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [];

  if (mode === 'padd') {
    inlineKeyboard.push([
      {
        text: lang === 'am' ? '⌨️ በChat ID እና ቁጥር ጨምር' : '⌨️ Enter Chat ID + Amount',
        callback_data: 'adm_ma',
      },
    ]);
  } else if (mode === 'prem') {
    inlineKeyboard.push([
      {
        text: lang === 'am' ? '⌨️ በChat ID እና ቁጥር ቀንስ' : '⌨️ Enter Chat ID + Amount',
        callback_data: 'adm_mr',
      },
    ]);
  }

  if (slice.length === 0) {
    lines.push(lang === 'am' ? 'ምንም ተጠቃሚ አልተገኘም።' : 'No matching users found.');
  } else {
    slice.forEach((u, idx) => {
      const n = safePage * pageSize + idx + 1;
      const usedPts = u.verifiedFans.length;
      const isRowAdmin = isAdminChatId(u.chatId);
      const ptsDisplay = isRowAdmin ? '♾️ Unlimited (Admin)' : String(u.points);
      const btnPtsLabel = isRowAdmin ? '♾️' : String(u.points);
      lines.push(
        lang === 'am'
          ? `${n}. *${safeMdText(u.displayName)}* (@${safeMdText(u.username)})\n   🆔 Chat ID: \`${u.chatId}\`\n   ⭐ ቀሪ: *${ptsDisplay}* · 📊 የተጠቀሙ: *${usedPts}* ፖይንት (${u.downloadsUsed} PDF)`
          : `${n}. *${safeMdText(u.displayName)}* (@${safeMdText(u.username)})\n   🆔 Chat ID: \`${u.chatId}\`\n   ⭐ Left: *${ptsDisplay}* · 📊 Used: *${usedPts}* pts (${u.downloadsUsed} PDF)`
      );
      const shortName = safeMdText(u.displayName).slice(0, 14);
      if (mode === 'padd') {
        inlineKeyboard.push([
          { text: `➕ ${shortName} (${btnPtsLabel})`, callback_data: `adm_ua:${u.chatId}` },
        ]);
      } else if (mode === 'prem') {
        inlineKeyboard.push([
          { text: `➖ ${shortName} (${btnPtsLabel})`, callback_data: `adm_ur:${u.chatId}` },
        ]);
      } else {
        inlineKeyboard.push([
          { text: `👤 ${shortName} (${btnPtsLabel})`, callback_data: `adm_u:${u.chatId}` },
          { text: '➕ Add', callback_data: `adm_ua:${u.chatId}` },
          { text: '➖ Rem', callback_data: `adm_ur:${u.chatId}` },
        ]);
      }
    });
    lines.push('', `Page ${safePage + 1}/${totalPages}`);
  }

  const navRow: Array<{ text: string; callback_data: string }> = [];
  const prefix =
    mode === 'zero'
      ? 'adm_zero'
      : mode === 'padd'
        ? 'adm_padd'
        : mode === 'prem'
          ? 'adm_prem'
          : 'adm_users';
  if (safePage > 0) {
    navRow.push({ text: '◀ Prev', callback_data: `${prefix}:${safePage - 1}` });
  }
  if (safePage < totalPages - 1) {
    navRow.push({ text: 'Next ▶', callback_data: `${prefix}:${safePage + 1}` });
  }
  if (navRow.length > 0) {
    inlineKeyboard.push(navRow);
  }
  inlineKeyboard.push([{ text: lang === 'am' ? '⬅️ ወደ አድሚን' : '⬅️ Back to Admin', callback_data: 'adm_home' }]);

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: inlineKeyboard } };
}

function buildAdminUserDetailPayload(
  lang: BotLanguage,
  targetChatId: string,
  note?: string
): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const target = store.users[targetChatId];
  if (!target) {
    return {
      text: lang === 'am' ? `❌ ተጠቃሚ \`${targetChatId}\` አልተገኘም።` : `❌ User \`${targetChatId}\` not found.`,
      replyMarkup: {
        inline_keyboard: [[{ text: lang === 'am' ? '⬅️ ወደ አድሚን' : '⬅️ Back to Admin', callback_data: 'adm_home' }]],
      },
    };
  }
  const usedPts = target.verifiedFans.length;
  const starterClaimed = Boolean(store.claimedStarterBonusIds[targetChatId]);
  const ptsDisplay = isAdminChatId(target.chatId) ? '♾️ Unlimited (Admin)' : String(target.points);
  const lines = [
    ...(note ? [note, ''] : []),
    lang === 'am' ? '👤 *የተጠቃሚ ዝርዝር*' : '👤 *User Account Details*',
    '',
    `• ስም / Name: *${safeMdText(target.displayName)}*`,
    `• Username: @${safeMdText(target.username)}`,
    `• Chat ID: \`${target.chatId}\``,
    '',
    lang === 'am' ? `⭐ ቀሪ ፖይንት: *${ptsDisplay}*` : `⭐ Points Remaining: *${ptsDisplay}*`,
    lang === 'am' ? `📊 የተጠቀሙት ፖይንት (Paid IDs): *${usedPts}*` : `📊 Points Used (Paid IDs): *${usedPts}*`,
    lang === 'am' ? `📄 ጠቅላላ PDF ውርዶች: *${target.downloadsUsed}*` : `📄 Total PDF Downloads: *${target.downloadsUsed}*`,
    lang === 'am'
      ? `🎁 የመጀመሪያ ቦነስ: *${starterClaimed ? 'ተወስዷል (Once)' : 'አልተወሰደም'}*`
      : `🎁 Starter Bonus: *${starterClaimed ? 'Claimed (1x)' : 'Not claimed'}*`,
    lang === 'am'
      ? `🕒 የመጨረሻ እንቅስቃሴ: ${formatShortDateTime(target.updatedAt)}`
      : `🕒 Last Active: ${formatShortDateTime(target.updatedAt)}`,
  ];

  const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: lang === 'am' ? '➕ ፖይንት ጨምር' : '➕ Add Points', callback_data: `adm_ua:${target.chatId}` },
      { text: lang === 'am' ? '➖ ፖይንት ቀንስ' : '➖ Remove Points', callback_data: `adm_ur:${target.chatId}` },
    ],
    [
      { text: '+1', callback_data: `adm_do:${target.chatId}:1:u` },
      { text: '+2', callback_data: `adm_do:${target.chatId}:2:u` },
      { text: '+5', callback_data: `adm_do:${target.chatId}:5:u` },
      { text: '+10', callback_data: `adm_do:${target.chatId}:10:u` },
    ],
    [
      { text: '-1', callback_data: `adm_do:${target.chatId}:-1:u` },
      { text: '-2', callback_data: `adm_do:${target.chatId}:-2:u` },
      { text: '-5', callback_data: `adm_do:${target.chatId}:-5:u` },
      { text: '0️⃣ Set 0', callback_data: `adm_z:${target.chatId}:u` },
    ],
  ];
  if (!isAdminChatId(target.chatId)) {
    inlineKeyboard.push([
      { text: lang === 'am' ? '🗑 ተጠቃሚውን አጥፋ' : '🗑 Remove User', callback_data: `adm_del:${target.chatId}` },
    ]);
  }
  inlineKeyboard.push([
    { text: lang === 'am' ? '👥 ሁሉም ተጠቃሚዎች' : '👥 All Users', callback_data: 'adm_users:0' },
    { text: lang === 'am' ? '⬅️ አድሚን' : '⬅️ Admin', callback_data: 'adm_home' },
  ]);

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: inlineKeyboard } };
}

function buildAdminAdjustUserPayload(
  lang: BotLanguage,
  targetChatId: string,
  action: 'add' | 'remove',
  note?: string
): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const target = store.users[targetChatId];
  if (!target) {
    return buildAdminUserDetailPayload(lang, targetChatId, note);
  }
  const usedPts = target.verifiedFans.length;
  const ptsDisplay = isAdminChatId(target.chatId) ? '♾️ Unlimited (Admin)' : String(target.points);
  const header =
    action === 'add'
      ? lang === 'am'
        ? '➕ *ፖይንት መጨመሪያ*'
        : '➕ *Add Points to User*'
      : lang === 'am'
        ? '➖ *ፖይንት መቀነሻ*'
        : '➖ *Remove Points from User*';

  const lines = [
    ...(note ? [note, ''] : []),
    header,
    '',
    `👤 *${safeMdText(target.displayName)}* (@${safeMdText(target.username)})`,
    `🆔 Chat ID: \`${target.chatId}\``,
    lang === 'am'
      ? `⭐ ቀሪ ፖይንት: *${ptsDisplay}* · 📊 የተጠቀሙ: *${usedPts}* (${target.downloadsUsed} PDF)`
      : `⭐ Left: *${ptsDisplay}* · 📊 Used: *${usedPts}* pts (${target.downloadsUsed} PDF)`,
    '',
    action === 'add'
      ? lang === 'am'
        ? 'ለመጨመር ከታች ያሉትን ቁልፎች ይጫኑ:'
        : 'Choose how many points to add:'
      : lang === 'am'
        ? 'ለመቀነስ ከታች ያሉትን ቁልፎች ይጫኑ:'
        : 'Choose how many points to remove:',
  ];

  const inlineKeyboard =
    action === 'add'
      ? [
          [
            { text: '+1', callback_data: `adm_do:${target.chatId}:1:a` },
            { text: '+2', callback_data: `adm_do:${target.chatId}:2:a` },
            { text: '+5', callback_data: `adm_do:${target.chatId}:5:a` },
          ],
          [
            { text: '+10', callback_data: `adm_do:${target.chatId}:10:a` },
            { text: '+20', callback_data: `adm_do:${target.chatId}:20:a` },
            { text: '+50', callback_data: `adm_do:${target.chatId}:50:a` },
          ],
          [
            { text: lang === 'am' ? '⌨️ ሌላ ቁጥር አስገባ' : '⌨️ Custom Amount', callback_data: `adm_ca:${target.chatId}` },
          ],
          [
            { text: lang === 'am' ? '➖ ፖይንት ቀንስ' : '➖ Switch to Remove', callback_data: `adm_ur:${target.chatId}` },
            { text: lang === 'am' ? '👤 ዝርዝር' : '👤 Details', callback_data: `adm_u:${target.chatId}` },
          ],
          [
            { text: lang === 'am' ? '⬅️ ሌላ ተጠቃሚ' : '⬅️ Pick Another', callback_data: 'adm_padd:0' },
            { text: lang === 'am' ? '🛠 አድሚን' : '🛠 Admin', callback_data: 'adm_home' },
          ],
        ]
      : [
          [
            { text: '-1', callback_data: `adm_do:${target.chatId}:-1:r` },
            { text: '-2', callback_data: `adm_do:${target.chatId}:-2:r` },
            { text: '-5', callback_data: `adm_do:${target.chatId}:-5:r` },
          ],
          [
            { text: '-10', callback_data: `adm_do:${target.chatId}:-10:r` },
            { text: '-20', callback_data: `adm_do:${target.chatId}:-20:r` },
            { text: '0️⃣ Set to 0', callback_data: `adm_z:${target.chatId}:r` },
          ],
          [
            { text: lang === 'am' ? '⌨️ ሌላ ቁጥር አስገባ' : '⌨️ Custom Amount', callback_data: `adm_cr:${target.chatId}` },
          ],
          [
            { text: lang === 'am' ? '➕ ፖይንት ጨምር' : '➕ Switch to Add', callback_data: `adm_ua:${target.chatId}` },
            { text: lang === 'am' ? '👤 ዝርዝር' : '👤 Details', callback_data: `adm_u:${target.chatId}` },
          ],
          [
            { text: lang === 'am' ? '⬅️ ሌላ ተጠቃሚ' : '⬅️ Pick Another', callback_data: 'adm_prem:0' },
            { text: lang === 'am' ? '🛠 አድሚን' : '🛠 Admin', callback_data: 'adm_home' },
          ],
        ];

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: inlineKeyboard } };
}

async function fetchTelegramUserMeta(
  targetChatId: string
): Promise<{ username?: string; displayName?: string } | undefined> {
  if (!/^-?\d{5,20}$/.test(targetChatId) || !isTelegramConfigured()) {
    return undefined;
  }
  try {
    const chat = await telegramRequest<{
      username?: string;
      first_name?: string;
      last_name?: string;
      title?: string;
    }>('getChat', { chat_id: targetChatId });
    const displayName =
      [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim() || chat.title?.trim() || undefined;
    return {
      username: chat.username,
      displayName,
    };
  } catch {
    return undefined;
  }
}

export async function addOrRegisterUserAndNotify(
  targetChatId: string,
  initialPoints = 0,
  meta?: { username?: string; displayName?: string }
): Promise<{ user: BotUser; created: boolean; notified: boolean }> {
  const resolvedMeta = meta?.displayName || meta?.username ? meta : await fetchTelegramUserMeta(targetChatId);
  const { user, created } = registerUserByAdmin(targetChatId, initialPoints, resolvedMeta);
  if (!created && initialPoints > 0) {
    const changed = await applyAdminPointsChange(targetChatId, { deltaPoints: initialPoints });
    return { user: changed.user, created: false, notified: changed.notified };
  }

  let notified = false;
  if (created && /^-?\d{5,20}$/.test(targetChatId) && isTelegramConfigured()) {
    try {
      await sendTelegramMessage(
        targetChatId,
        user.language === 'am'
          ? `✅ *መለያዎ በአድሚኑ ተመዝግቧል!*\n• ቀሪ ፖይንት: *${user.points}*\n• Chat ID: \`${targetChatId}\`\n\nለመጀመር 16-አሃዝ *FAN* ቁጥርዎን ይላኩ።`
          : `✅ *Your account has been registered by the admin!*\n• Available points: *${user.points}*\n• Chat ID: \`${targetChatId}\`\n\nSend your 16-digit *FAN* number to begin.`,
        getMainReplyKeyboard(user.language, targetChatId)
      );
      notified = true;
    } catch {
      notified = false;
    }
  }
  return { user, created, notified };
}

export async function broadcastNewsToUsers(options: {
  text?: string;
  photoFileId?: string;
  caption?: string;
  includeAdmin?: boolean;
}): Promise<{ totalTargets: number; sentCount: number; failedCount: number }> {
  const targets = getAllTelegramUsers().filter(
    (u) => /^-?\d{5,20}$/.test(u.chatId) && (options.includeAdmin || !isAdminChatId(u.chatId))
  );
  let sentCount = 0;
  let failedCount = 0;

  for (const target of targets) {
    try {
      if (options.photoFileId) {
        const cap = options.caption?.trim() ? `📢 *ማስታወቂያ / News*\n\n${options.caption.trim()}` : '📢 *ማስታወቂያ / News*';
        await sendTelegramPhotoByFileId(
          target.chatId,
          options.photoFileId,
          cap,
          getMainReplyKeyboard(target.language, target.chatId)
        );
      } else if (options.text?.trim()) {
        const body = `📢 *ማስታወቂያ / News*\n\n${options.text.trim()}`;
        await sendTelegramMessage(target.chatId, body, getMainReplyKeyboard(target.language, target.chatId));
      }
      sentCount += 1;
    } catch {
      failedCount += 1;
    }
    if (targets.length > 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  return {
    totalTargets: targets.length,
    sentCount,
    failedCount,
  };
}

export function formatPointsReceivedMessage(
  language: BotLanguage,
  addedPoints: number,
  newBalancePoints: number
): string {
  if (language === 'am') {
    return [
      '🎉 *ፖይንት ደርሶዎታል!*',
      '',
      `➕ ከአድሚን *${addedPoints}* ፖይንት አግኝተዋል።`,
      `💰 አዲሱ ቀሪ ሂሳብዎ: *${newBalancePoints}* ፖይንት`,
      '',
      'አገልግሎታችንን ስለተጠቀሙ እናመሰግናለን!',
    ].join('\n');
  }
  if (language === 'om') {
    return [
      '🎉 *Pooyintiin Isiniif Ergameera!*',
      '',
      `➕ Admin irraa pooyintii *${addedPoints}* argattaniittu.`,
      `💰 Baalaansiin haaraan keessan: pooyintii *${newBalancePoints}*`,
      '',
      'Tajaajila keenya waan fayyadamtanif galatoomaa!',
    ].join('\n');
  }
  const addedUnit = addedPoints === 1 ? 'point' : 'points';
  const balUnit = newBalancePoints === 1 ? 'point' : 'points';
  return [
    '🎉 *Points Received!*',
    '',
    `➕ You received *${addedPoints}* ${addedUnit} from an admin.`,
    `💰 Your new balance: *${newBalancePoints}* ${balUnit}`,
    '',
    'Thank you for using our service!',
  ].join('\n');
}

async function applyAdminPointsChange(
  targetChatId: string,
  options: { deltaPoints?: number; setPoints?: number }
): Promise<{ user: BotUser; previousPoints: number; delta: number; notified: boolean }> {
  const store = loadStore();
  let targetUser = store.users[targetChatId];
  if (!targetUser) {
    const resolvedMeta = await fetchTelegramUserMeta(targetChatId);
    targetUser = registerUserByAdmin(targetChatId, 0, resolvedMeta).user;
  }
  const previousPoints = targetUser.points;
  const nextPoints =
    typeof options.setPoints === 'number'
      ? Math.max(0, Math.min(10000, Math.floor(options.setPoints)))
      : Math.max(0, Math.min(10000, previousPoints + Math.floor(options.deltaPoints || 0)));

  const delta = nextPoints - previousPoints;
  targetUser.points = nextPoints;
  targetUser.balanceEtb = targetUser.points * targetUser.pdfPriceEtb;
  targetUser.updatedAt = new Date().toISOString();
  if (delta !== 0) {
    appendCreditLog(store, targetChatId, delta, delta > 0 ? 'topup' : 'adjustment');
  }
  saveStore(store);

  let notified = false;
  if (delta > 0 && /^-?\d{5,20}$/.test(targetChatId) && isTelegramConfigured()) {
    try {
      await sendTelegramMessage(
        targetChatId,
        formatPointsReceivedMessage(targetUser.language, delta, targetUser.points),
        getMainReplyKeyboard(targetUser.language, targetChatId)
      );
      notified = true;
    } catch {
      notified = false;
    }
  }
  return { user: targetUser, previousPoints, delta, notified };
}

async function grantPointsAndNotify(
  targetChatId: string,
  addPoints: number
): Promise<{ user: BotUser; notified: boolean }> {
  const res = await applyAdminPointsChange(targetChatId, { deltaPoints: addPoints });
  return { user: res.user, notified: res.notified };
}

function buildAdminRequestsPayload(
  lang: BotLanguage
): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const pending = store.pointRequests.filter((r) => r.status === 'pending').slice(0, 6);
  const lines = [
    lang === 'am'
      ? `📩 *የፖይንት ግዢ / መጨመሪያ ጥያቄዎች* (${pending.length})`
      : `📩 *Pending Point Requests* (${pending.length})`,
    '',
  ];
  const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [];

  if (pending.length === 0) {
    lines.push(lang === 'am' ? 'ምንም የሚጠብቅ የፖይንት ጥያቄ የለም።' : 'No pending point requests.');
  } else {
    pending.forEach((req, idx) => {
      const currentPts = store.users[req.chatId]?.points ?? 0;
      const proofTag = req.proofImageName || req.proofFileId ? ' · 🖼 Proof attached' : ' · ⏳ Waiting screenshot';
      lines.push(
        `${idx + 1}. *${safeMdText(req.displayName)}* (@${safeMdText(req.username)})\n   🆔 Chat ID: \`${req.chatId}\` · ቀሪ: *${currentPts}*${proofTag}`
      );
      const shortName = safeMdText(req.displayName).slice(0, 12);
      inlineKeyboard.push([
        { text: `✅ +2 (${shortName})`, callback_data: `admin_req:${req.id}:2` },
        { text: `+5`, callback_data: `admin_req:${req.id}:5` },
        { text: `+10`, callback_data: `admin_req:${req.id}:10` },
        { text: `❌`, callback_data: `admin_req_dismiss:${req.id}` },
      ]);
    });
  }

  inlineKeyboard.push([{ text: lang === 'am' ? '⬅️ ወደ አድሚን' : '⬅️ Back to Admin', callback_data: 'adm_home' }]);
  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: inlineKeyboard } };
}

function getAdminContactLine(lang: BotLanguage): string {
  const contact = loadStore().settings.adminContact.trim();
  if (lang === 'om') {
    return contact
      ? `Pooyintii bitachuuf *💰 Pooyintii Biti* cuqaasaa ykn *${contact}* qunnamaa.`
      : 'Pooyintii bitachuuf *💰 Pooyintii Biti* cuqaasaa ykn User ID keessan adminiif ergaa.';
  }
  if (!contact) {
    return lang === 'am'
      ? 'ፖይንት ለመግዛት *💰 ፖይንት ይግዙ* የሚለውን ይጫኑ ወይም User IDዎን ለአድሚኑ ይላኩ።'
      : 'Tap *💰 Buy Points* or send your User ID to the admin to top up.';
  }
  return lang === 'am'
    ? `ፖይንት ለመግዛት *💰 ፖይንት ይግዙ* ይጫኑ ወይም *${contact}* ላይ ያነጋግሩ።`
    : `Tap *💰 Buy Points* or contact the admin (*${contact}*) to top up.`;
}

async function handlePointsRequest(chatId: string, user: BotUser): Promise<void> {
  if (isAdminChatId(chatId)) {
    await sendTelegramMessage(
      chatId,
      user.language === 'am'
        ? '👑 *አድሚን ነዎት!* — ፖይንትዎ *♾️ Unlimited* ስለሆነ መግዛት አያስፈልግዎትም።'
        : user.language === 'om'
          ? '👑 *Adminii dha!* — Pooyintiin keessan *♾️ Unlimited* dha.'
          : '👑 *Owner Account* — Your points are *♾️ Unlimited*.',
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  awaitingPhoneForForgotChats.delete(chatId);
  awaitingPaymentProofChats.add(chatId);
  const priceEtb = user.pdfPriceEtb || 15;
  const creditEtb = user.balanceEtb ?? user.points * priceEtb;
  const neededEtb = Math.max(0, priceEtb - creditEtb);
  const creditLine =
    neededEtb > 0
      ? `💰 Your credit: *${creditEtb} ETB* — send *${neededEtb} ETB* more for your next PDF.`
      : `💰 Your credit: *${creditEtb} ETB* (*${user.points}* PDF${user.points === 1 ? '' : 's'} ready).`;

  const textMsg = [
    '🚀 *Download your Fayda ID PDF — instantly!*',
    '',
    `💵 Only *${priceEtb} ETB* per PDF — pay once, get it in seconds.`,
    '⚡️ Points are added automatically the moment your payment is confirmed.',
    '🎁 Pay more, get bonus FREE PDFs — see the deals below! 👇',
    creditLine,
    '',
    '📱 *Telebirr:* `0920251795`',
    '👤 *Account:* Melese mamo',
    '',
    '🏦 *CBE:* `1000085167646`',
    '👤 *Account:* kaleb zewedu woldesenbet',
    '',
    '💳 *Pay with Telebirr or CBE, then:*',
    '• Send the official 127 SMS text or receipt link (⚡️ Recommended for instant auto-approval!), or',
    '• 📸 Send a screenshot of the receipt',
    '',
    "✅ That's it — your downloads land in your account right away.",
  ].join('\n');

  await sendTelegramMessage(chatId, textMsg, {
    inline_keyboard: [
      [
        {
          text:
            user.language === 'am'
              ? '❌ ሰርዝ (Cancel)'
              : user.language === 'om'
                ? '❌ Haqi (Cancel)'
                : '❌ Cancel',
          callback_data: 'cancel_proof',
        },
      ],
    ],
  });
}

async function handlePaymentProofSubmission(
  chatId: string,
  user: BotUser,
  fileId: string,
  kind: 'photo' | 'document',
  userCaption?: string
): Promise<void> {
  awaitingPaymentProofChats.delete(chatId);
  const { request } = createPointRequest(user);
  const store = loadStore();
  const liveReq = store.pointRequests.find((r) => r.id === request.id);

  let savedFileName: string | undefined;
  let savedMime: string | undefined;
  const downloaded = await fetchTelegramFileBuffer(fileId);
  if (downloaded) {
    const fileName = saveProofBufferLocally(request.id, downloaded.buffer, downloaded.ext);
    if (fileName) {
      savedFileName = fileName;
      savedMime = downloaded.mimeType;
    }
  }

  if (liveReq) {
    liveReq.proofFileId = fileId;
    if (savedFileName) liveReq.proofImageName = savedFileName;
    if (savedMime) liveReq.proofMimeType = savedMime;
    if (userCaption) liveReq.proofCaption = userCaption.slice(0, 300);
    liveReq.proofSubmittedAt = new Date().toISOString();
    liveReq.createdAt = liveReq.proofSubmittedAt;
    saveStore(store);
  }

  await sendTelegramMessage(
    chatId,
    user.language === 'am'
      ? [
          '✅ *የክፍያ Screenshot ደርሶናል!*',
          '',
          `• Chat ID: \`${chatId}\``,
          `• ቀሪ ፖይንት: *${user.points}*`,
          '',
          'ለአድሚኑ ተልኳል። አድሚኑ እንዳረጋገጠው ፖይንትዎ ተጨምሮ በዚሁ ቦት ይነገርዎታል።',
        ].join('\n')
      : user.language === 'om'
        ? [
            '✅ *Screenshot kaffaltii nu gaheera!*',
            '',
            `• Chat ID: \`${chatId}\``,
            `• Pooyintii ammaa: *${user.points}*`,
            '',
            'Adminiif ergameera. Erga mirkaneessee booda pooyintiin isiniif dabala.',
          ].join('\n')
        : [
            '✅ *Payment screenshot received!*',
            '',
            `• Your Chat ID: \`${chatId}\``,
            `• Current balance: *${user.points} pt${user.points === 1 ? '' : 's'}*`,
            '',
            'Sent to the admin for verification. You will be notified automatically once your points are added.',
          ].join('\n'),
    getMainReplyKeyboard(user.language, chatId)
  );

  const adminTargets = getAdminChatIds().filter((id) => id !== chatId);
  if (adminTargets.length > 0 && isTelegramConfigured()) {
    const uname =
      user.username && user.username !== 'no_username' && user.username !== 'telegram_user'
        ? ` (@${safeMdText(user.username)})`
        : '';
    const noteLine = userCaption ? `\n📝 Note: ${safeMdText(userCaption.slice(0, 200))}` : '';
    const adminCaption = [
      '📸 *Transfer Screenshot*',
      '',
      `👤 *${safeMdText(user.displayName)}*${uname}`,
      `🆔 Chat ID: \`${chatId}\`${noteLine}`,
    ].join('\n');
    await Promise.all(
      adminTargets.map(async (targetAdminId) => {
        try {
          if (kind === 'photo') {
            await sendTelegramPhotoByFileId(targetAdminId, fileId, adminCaption);
          } else {
            await sendTelegramDocumentByFileId(targetAdminId, fileId, adminCaption);
          }
        } catch {
          void sendTelegramMessage(targetAdminId, adminCaption).catch(() => {});
        }
      })
    );
  }
}

async function handlePaymentTextProofSubmission(
  chatId: string,
  user: BotUser,
  receiptText: string
): Promise<void> {
  awaitingPaymentProofChats.delete(chatId);
  const { request } = createPointRequest(user);
  const store = loadStore();
  const liveReq = store.pointRequests.find((r) => r.id === request.id);
  if (liveReq) {
    liveReq.proofCaption = receiptText.slice(0, 600);
    liveReq.proofSubmittedAt = new Date().toISOString();
    liveReq.createdAt = liveReq.proofSubmittedAt;
    saveStore(store);
  }

  await sendTelegramMessage(
    chatId,
    user.language === 'am'
      ? [
          '✅ *የክፍያ መረጃዎ (SMS / Receipt) ደርሶናል!*',
          '',
          `• Chat ID: \`${chatId}\``,
          `• ቀሪ ፖይንት: *${user.points}*`,
          '',
          'ለአድሚኑ ተልኳል። አድሚኑ እንዳረጋገጠው ፖይንትዎ ተጨምሮ በዚሁ ቦት ይነገርዎታል።',
        ].join('\n')
      : [
          '✅ *Payment receipt received!*',
          '',
          `• Your Chat ID: \`${chatId}\``,
          `• Current balance: *${user.points} pt${user.points === 1 ? '' : 's'}*`,
          '',
          'Sent to the admin for verification. You will be notified once your points are added.',
        ].join('\n'),
    getMainReplyKeyboard(user.language, chatId)
  );

  const adminTargets = getAdminChatIds().filter((id) => id !== chatId);
  if (adminTargets.length > 0 && isTelegramConfigured()) {
    const uname =
      user.username && user.username !== 'no_username' && user.username !== 'telegram_user'
        ? ` (@${safeMdText(user.username)})`
        : '';
    const adminMsg = [
      '🧾 *Telebirr SMS / Receipt Proof*',
      '',
      `👤 *${safeMdText(user.displayName)}*${uname}`,
      `🆔 Chat ID: \`${chatId}\``,
      '',
      safeMdText(receiptText.slice(0, 900)),
    ].join('\n');
    await Promise.all(
      adminTargets.map((targetAdminId) =>
        sendTelegramMessage(targetAdminId, adminMsg).catch(() => {})
      )
    );
  }
}

export function formatWelcomeSummary(user: BotUser): string {
  const isAdmin = isAdminChatId(user.chatId);
  if (user.language === 'am') {
    const ptsLine = isAdmin
      ? '👑 *አድሚን መለያ — ♾️ Unlimited ፖይንት*'
      : `⭐ ቀሪ ፖይንት: *${user.points}* (1 ፖይንት = 1 አዲስ PDF · ድጋሚ ውርድ ነፃ)`;
    return [
      '👋 *እንኳን ወደ Fayda ID PDF ቦት በደህና መጡ!*',
      '',
      'የFayda መታወቂያ PDFዎን ለማውረድ ባለ *16-አሃዝ FAN* ቁጥርዎን ብቻ ይላኩ።',
      '',
      ptsLine,
    ].join('\n');
  }
  const ptsLine = isAdmin
    ? '👑 *Owner Account — ♾️ Unlimited Points*'
    : `⭐ Balance: *${user.points} point${user.points === 1 ? '' : 's'}* (1 pt = 1 new PDF · Re-downloads free)`;
  return [
    '👋 *Welcome to Fayda ID PDF Bot!*',
    '',
    'Send your *16-digit FAN* number to download your Fayda ID card PDF.',
    '',
    ptsLine,
  ].join('\n');
}

function getUserDashboardInlineKeyboard(lang: BotLanguage): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        { text: lang === 'am' ? '🔄 አድስ (Refresh)' : '🔄 Refresh', callback_data: 'user_dash' },
        { text: lang === 'am' ? '💰 ፖይንት ይግዙ' : '💰 Buy Points', callback_data: 'request_points' },
      ],
      [
        { text: lang === 'am' ? '📜 ወርሃዊ መግለጫ' : '📜 Monthly statement', callback_data: 'user_stmt' },
        { text: lang === 'am' ? '🧾 ግብይቶች (History)' : '🧾 Transactions', callback_data: 'user_tx:0' },
      ],
    ],
  };
}

export function formatAccountSummary(user: BotUser): string {
  const store = loadStore();
  const isAdmin = isAdminChatId(user.chatId);
  const memberSince = toAddisDateKey(user.createdAt || user.updatedAt) || '—';
  const todayKey = toAddisDateKey();
  const currentMonthKey = toAddisMonthKey();

  const userPdfs = store.pdfRecords.filter((r) => r.chatId === user.chatId);
  const todayCount = userPdfs.filter((r) => toAddisDateKey(r.createdAt) === todayKey).length;
  const monthPdfs = userPdfs.filter((r) => toAddisMonthKey(r.createdAt) === currentMonthKey);
  const monthUsedPts = monthPdfs.reduce((s, r) => s + (r.pointsDeducted || 0), 0);
  const monthUsedBirr = monthUsedPts * user.pdfPriceEtb;

  const monthCredits = store.creditLogs.filter(
    (c) => c.chatId === user.chatId && c.deltaPoints > 0 && toAddisMonthKey(c.createdAt) === currentMonthKey
  );
  const monthAddedBirr = monthCredits.reduce((s, c) => s + c.amountEtb, 0);

  if (isAdmin) {
    if (user.language === 'am') {
      return [
        '📊 *ዳሽቦርድ (አድሚን)*',
        '──────────────',
        '👑 *User (Admin)*',
        `🆔 ID: \`${user.chatId}\``,
        `📅 Member since ${memberSince}`,
        '',
        '💰 Balance: *♾️ Unlimited (Admin)*',
        `📄 የተወረዱ PDF: *${user.downloadsUsed}* (ዛሬ: *${todayCount}* · ወር: *${monthPdfs.length}*)`,
        '',
        '✅ *አድሚን ስለሆኑ ያለ ገደብ PDF ማውረድ ይችላሉ*',
      ].join('\n');
    }
    return [
      '📊 *Dashboard (Admin)*',
      '──────────────',
      '👑 *User (Owner)*',
      `🆔 ID: \`${user.chatId}\``,
      `📅 Member since ${memberSince}`,
      '',
      '💰 Balance: *♾️ Unlimited (Admin)*',
      `📄 PDFs downloaded: *${user.downloadsUsed}* (Today: *${todayCount}* · This month: *${monthPdfs.length}*)`,
      '',
      '✅ *Ready — unlimited PDFs with 0 deduction.*',
    ].join('\n');
  }

  const readyLine =
    user.points > 0
      ? user.language === 'am'
        ? `✅ ዝግጁ — *${user.points}* ተጨማሪ PDFs ማውረድ ይችላሉ።`
        : `✅ Ready — you can download *${user.points}* more PDF${user.points === 1 ? '' : 's'}.`
      : user.language === 'am'
        ? '⚠️ *0 ፖይንት ቀሪ* — ለመቀጠል 💰 *ፖይንት ይግዙ* ይጫኑ።'
        : '⚠️ *Out of points* — tap 💰 *Buy Points* to top up.';

  if (user.language === 'am') {
    return [
      '📊 *የእኔ ዳሽቦርድ / ፖይንት*',
      '──────────────',
      '👤 *User*',
      `🆔 ID: \`${user.chatId}\``,
      `📅 Member since ${memberSince}`,
      '',
      `💰 ቀሪ Balance: *${user.balanceEtb} birr* (*${user.points} ፖይንት*)`,
      `🏷 ዋጋ: *1 ፖይንት (${user.pdfPriceEtb} birr) / አዲስ PDF*`,
      '',
      `📊 የተወረዱ PDFs: *${user.downloadsUsed}* (ዛሬ: *${todayCount}*)`,
      '──────────────',
      '📅 *በዚህ ወር (This month):*',
      `   ➕ የተጨመረ: *${monthAddedBirr.toLocaleString()} birr*`,
      `   ➖ የተጠቀሙት: *${monthUsedBirr.toLocaleString()} birr* (${monthPdfs.length} PDFs)`,
      '──────────────',
      readyLine,
    ].join('\n');
  }

  return [
    '📊 *Dashboard*',
    '──────────────',
    '👤 *User*',
    `🆔 ID: \`${user.chatId}\``,
    `📅 Member since ${memberSince}`,
    '',
    `💰 Balance: *${user.balanceEtb} birr* (*${user.points} pt${user.points === 1 ? '' : 's'} left*)`,
    `🏷 Price: *1 point (${user.pdfPriceEtb} birr) / PDF*`,
    '',
    `📊 PDFs downloaded: *${user.downloadsUsed}* (Today: *${todayCount}*)`,
    '──────────────',
    '📅 *This month:*',
    `   ➕ Added: *${monthAddedBirr.toLocaleString()} birr*`,
    `   ➖ Used: *${monthUsedBirr.toLocaleString()} birr* (${monthPdfs.length} PDFs)`,
    '──────────────',
    readyLine,
  ].join('\n');
}

function buildUserStatementPayload(user: BotUser): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const pdfs = store.pdfRecords.filter((r) => r.chatId === user.chatId);
  const credits = store.creditLogs.filter((c) => c.chatId === user.chatId);

  const monthSet = new Set<string>();
  const currentMonth = toAddisMonthKey();
  if (currentMonth) monthSet.add(currentMonth);
  pdfs.forEach((p) => {
    const m = toAddisMonthKey(p.createdAt);
    if (m) monthSet.add(m);
  });
  credits.forEach((c) => {
    const m = toAddisMonthKey(c.createdAt);
    if (m) monthSet.add(m);
  });

  const months = Array.from(monthSet).sort((a, b) => b.localeCompare(a)).slice(0, 6);
  const lines = [
    user.language === 'am' ? '📜 *ወርሃዊ መግለጫ (Your statement)*' : '📜 *Your statement*',
    '──────────────',
  ];

  let allAddedBirr = 0;
  let allBonusBirr = 0;
  let allUsedBirr = 0;
  let allPdfCount = 0;

  for (const mKey of months) {
    const mPdfs = pdfs.filter((p) => toAddisMonthKey(p.createdAt) === mKey);
    const mCredits = credits.filter((c) => toAddisMonthKey(c.createdAt) === mKey);

    const addedBirr = mCredits
      .filter((c) => c.kind === 'topup' && c.deltaPoints > 0)
      .reduce((s, c) => s + c.amountEtb, 0);
    const bonusBirr = mCredits
      .filter((c) => c.kind === 'starter' && c.deltaPoints > 0)
      .reduce((s, c) => s + c.amountEtb, 0);
    const adjBirr = mCredits
      .filter((c) => c.kind === 'adjustment')
      .reduce((s, c) => s + c.amountEtb, 0);
    const usedBirr = mPdfs.reduce((s, p) => s + (p.pointsDeducted || 0) * user.pdfPriceEtb, 0);

    lines.push(`📅 *${formatAddisMonthLabel(mKey)}*`);
    lines.push(`   ➕ Added: *${addedBirr.toLocaleString()} birr*`);
    if (bonusBirr > 0) {
      lines.push(`   🎁 Bonus: *${bonusBirr.toLocaleString()} birr*`);
    }
    lines.push(`   ➖ Used: *${usedBirr.toLocaleString()} birr* (${mPdfs.length} PDF${mPdfs.length === 1 ? '' : 's'})`);
    if (adjBirr !== 0) {
      lines.push(`   ⚖️ Adjustment: *${adjBirr >= 0 ? '+' : ''}${adjBirr.toLocaleString()} birr*`);
    }
    lines.push('──────────────');
  }

  allAddedBirr = credits
    .filter((c) => c.kind === 'topup' && c.deltaPoints > 0)
    .reduce((s, c) => s + c.amountEtb, 0);
  allBonusBirr = credits
    .filter((c) => c.kind === 'starter' && c.deltaPoints > 0)
    .reduce((s, c) => s + c.amountEtb, 0);
  allUsedBirr = pdfs.reduce((s, p) => s + (p.pointsDeducted || 0) * user.pdfPriceEtb, 0);
  allPdfCount = pdfs.length;

  lines.push(
    user.language === 'am' ? '📌 *ጠቅላላ (All time)*' : '📌 *All time*',
    `   ➕ Added: *${allAddedBirr.toLocaleString()} birr*`,
    ...(allBonusBirr > 0 ? [`   🎁 Bonus: *${allBonusBirr.toLocaleString()} birr*`] : []),
    `   ➖ Used: *${allUsedBirr.toLocaleString()} birr* (${allPdfCount} PDF${allPdfCount === 1 ? '' : 's'})`,
    `   💰 Current Balance: *${user.balanceEtb.toLocaleString()} birr* (${user.points} pts)`
  );

  return {
    text: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: user.language === 'am' ? '🧾 ግብይቶች' : '🧾 Transactions', callback_data: 'user_tx:0' },
          { text: user.language === 'am' ? '📊 ዳሽቦርድ' : '📊 Dashboard', callback_data: 'user_dash' },
        ],
      ],
    },
  };
}

function buildUserTransactionsPayload(
  user: BotUser,
  page = 0
): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  type TxEntry = {
    createdAt: string;
    line: string;
  };

  const fmtTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Addis_Ababa',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  };

  const entries: TxEntry[] = [];
  for (const p of store.pdfRecords) {
    if (p.chatId !== user.chatId) continue;
    const costBirr = (p.pointsDeducted || 0) * user.pdfPriceEtb;
    const costText = p.pointsDeducted > 0 ? `*−${costBirr} birr* (−1 pt)` : '*0 birr* (Free re-download)';
    entries.push({
      createdAt: p.createdAt,
      line: `${fmtTime(p.createdAt)}\n📄 PDF downloaded — ${safeMdText(p.fullName)}\n${costText}`,
    });
  }

  for (const c of store.creditLogs) {
    if (c.chatId !== user.chatId) continue;
    const sign = c.deltaPoints >= 0 ? '+' : '−';
    const absBirr = Math.abs(c.amountEtb);
    const absPts = Math.abs(c.deltaPoints);
    const label = c.kind === 'starter' ? '🎁 Starter bonus' : c.deltaPoints >= 0 ? '💰 Points added' : '⚖️ Adjustment';
    entries.push({
      createdAt: c.createdAt,
      line: `${fmtTime(c.createdAt)}\n${label}\n*${sign}${absBirr} birr* (${sign}${absPts} pt${absPts === 1 ? '' : 's'})`,
    });
  }

  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const pageSize = 8;
  const totalPages = Math.max(1, Math.ceil(entries.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = entries.slice(safePage * pageSize, safePage * pageSize + pageSize);

  const lines = [
    user.language === 'am' ? '🧾 *የእርስዎ ግብይቶች (Your transactions)*' : '🧾 *Your transactions*',
    '──────────────',
  ];
  if (slice.length === 0) {
    lines.push(user.language === 'am' ? 'እስካሁን ምንም ግብይት የለም።' : 'No transactions yet.');
  } else {
    slice.forEach((e) => {
      lines.push(e.line, '');
    });
    if (totalPages > 1) {
      lines.push(`Page ${safePage + 1}/${totalPages}`);
    }
  }

  const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (safePage > 0) {
    navRow.push({ text: '◀ Newer', callback_data: `user_tx:${safePage - 1}` });
  }
  if (safePage < totalPages - 1) {
    navRow.push({ text: 'Older ▶', callback_data: `user_tx:${safePage + 1}` });
  }
  if (navRow.length > 0) inlineKeyboard.push(navRow);
  inlineKeyboard.push([
    { text: user.language === 'am' ? '📜 ወርሃዊ መግለጫ' : '📜 Monthly statement', callback_data: 'user_stmt' },
    { text: user.language === 'am' ? '📊 ዳሽቦርድ' : '📊 Dashboard', callback_data: 'user_dash' },
  ]);

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: inlineKeyboard } };
}

export async function handleForgotFanByPhone(
  chatId: string,
  phoneInput: string,
  meta?: { username?: string; displayName?: string }
): Promise<{ ok: boolean; configured: boolean; message: string }> {
  const user = getOrCreateUser(chatId, meta);
  const phoneCheck = validateEthiopianPhone(phoneInput);
  if (!phoneCheck.valid) {
    return {
      ok: false,
      configured: isForgotFanApiConfigured(),
      message:
        user.language === 'am'
          ? '❌ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ለምሳሌ፡ `0911223344` ወይም `0711223344`)።'
          : '❌ Please enter a valid Ethiopian phone number (for example: `0911223344` or `0711223344`).',
    };
  }

  if (!isForgotFanApiConfigured()) {
    return {
      ok: false,
      configured: false,
      message:
        user.language === 'am'
          ? [
              `🔎 *FAN መልሶ ማግኛ* (\`${phoneCheck.normalized}\`)`,
              '',
              'አሁን የተገናኘው API ሰርቨር በስልክ ቁጥር ብቻ FAN የመላክ endpoint (`FAYDA_FORGOT_API_URL`) ስለሌለው ቦቱ በቀጥታ SMS መላክ አልቻለም።',
              '',
              '✅ *በኦፊሴላዊው Fayda መንገድ ለማግኘት:*',
              '1. `https://resident.fayda.et/` ይክፈቱ',
              '2. ወይም ወደ **9779** (Fayda Call Center) ይደውሉ',
              '3. 16-አሃዝ FAN ቁጥርዎን እንዳገኙ እዚህ ይላኩት እና PDFዎን ያውርዱ።',
            ].join('\n')
          : [
              `🔎 *Forgot FAN* (\`${phoneCheck.normalized}\`)`,
              '',
              'The currently connected API server does not expose a phone-only Forgot FAN endpoint yet (`FAYDA_FORGOT_API_URL` is not configured), so the bot cannot send a recovery SMS directly.',
              '',
              '✅ *Official Fayda recovery options:*',
              '1. Visit `https://resident.fayda.et/`',
              '2. Or call **9779** (Fayda Call Center)',
              '3. Once you have your 16-digit FAN, send it here to download your PDF.',
            ].join('\n'),
    };
  }

  try {
    const res = await requestForgotFanByPhone(phoneCheck.normalized);
    return {
      ok: res.ok,
      configured: true,
      message:
        user.language === 'am'
          ? `✅ ${res.message}`
          : `✅ ${res.message}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to send FAN recovery request.';
    return {
      ok: false,
      configured: true,
      message: `❌ ${msg}`,
    };
  }
}

const INVALID_FAN_OTP_ERROR_TEXT =
  '❌ Failed to send OTP: This ID number was not accepted. Please check the 16-digit FAN.\nPlease try again, or send /start to restart.';

function isRejectedFanError(rawMessage: string): boolean {
  if (
    /could not find fan input|timeout|timed out|401|403|unauthorized|forbidden|api[_\s-]?key|econnrefused|enotfound|bad gateway|\(50[0234]\)/i.test(
      rawMessage
    )
  ) {
    return false;
  }
  return (
    /\((400|404|422)\)/.test(rawMessage) ||
    /(invalid|not accepted|not found|does not exist|no record|rejected|incorrect|wrong|unregistered|unknown)\b/i.test(
      rawMessage
    )
  );
}

export async function initiateFanOtpFlow(
  chatId: string,
  fanInput: string,
  meta?: { username?: string; displayName?: string },
  bypassCooldown = false
): Promise<{
  ok: boolean;
  messages: string[];
  hasPendingOtp: boolean;
  outOfPoints?: boolean;
  sessionId?: string;
  maskedMobile?: string;
}> {
  const user = getOrCreateUser(chatId, meta);
  console.log(`[otp] OTP request arrived from chatId=${chatId} fan=${maskFan(fanInput)}`);
  const validation = validateFanOrFin(fanInput);
  if (!validation.valid) {
    return {
      ok: false,
      hasPendingOtp: false,
      messages: [INVALID_FAN_OTP_ERROR_TEXT],
    };
  }

  const fan = validation.digits;
  const isAdmin = isAdminChatId(chatId);
  const isRedownload = user.verifiedFans.includes(fan);
  if (!isAdmin && !isRedownload && user.points <= 0) {
    const contact = loadStore().settings.adminContact.trim();
    const extraContact = contact
      ? user.language === 'am'
        ? `\n📞 አድሚን: *${contact}*`
        : `\n📞 Admin: *${contact}*`
      : '';
    return {
      ok: false,
      hasPendingOtp: false,
      outOfPoints: true,
      messages: [
        user.language === 'am'
          ? `❌ በቂ ፖይንት የለዎትም — ይህ PDF *1 ፖይንት* (${user.pdfPriceEtb} ETB) ያስከፍላል፣ ቀሪ ፖይንትዎ *${user.points}* ነው።\nለመሙላት 💰 *ፖይንት ይግዙ* (Buy Points) ይጫኑ።${extraContact}`
          : `❌ Not enough points — this PDF costs *1 point* (${user.pdfPriceEtb} ETB), you have *${user.points}*.\nTap 💰 *Buy Points* to top up.${extraContact}`,
      ],
    };
  }

  const config = getFaydaConfigStatus();
  if (!config.ready) {
    return {
      ok: false,
      hasPendingOtp: false,
      messages: [
        config.configError ||
          '⚠️ FAYDA_API_BASE_URL and FAYDA_API_KEY are not configured in server Secrets.',
      ],
    };
  }

  const lockKey = `${chatId}:${fan}`;
  const now = Date.now();
  const lastAt = recentFanCooldown.get(lockKey) || 0;
  if (inFlightApiByChat.has(chatId) || (!bypassCooldown && now - lastAt < DUPLICATE_FAN_COOLDOWN_MS)) {
    return {
      ok: false,
      hasPendingOtp: false,
      messages: [
        user.language === 'am'
          ? '⏳ ጥያቄዎ አስቀድሞ በመሰራት ላይ ነው — እባክዎ ድጋሚ አይላኩ፣ ትንሽ ይጠብቁ።'
          : '⏳ Your request is already being processed — please wait a few seconds instead of sending again.',
      ],
    };
  }

  inFlightApiByChat.add(chatId);
  recentFanCooldown.set(lockKey, now);
  try {
    const sessionRes = await createFaydaSession(fan);
    const store = loadStore();
    const now = Date.now();
    const expiresAt = now + sessionRes.expiresInSeconds * 1000;
    const expiryMinutes = Math.max(1, Math.round(sessionRes.expiresInSeconds / 60));

    store.otpSessions[chatId] = {
      chatId,
      fan,
      sessionId: sessionRes.sessionId,
      maskedMobile: sessionRes.maskedMobile,
      expiresAt,
      createdAt: now,
    };
    user.lastFan = fan;
    user.updatedAt = new Date().toISOString();
    saveStore(store);

    const mobileLine = sessionRes.maskedMobile
      ? user.language === 'am'
        ? ` (${sessionRes.maskedMobile})`
        : ` (${sessionRes.maskedMobile})`
      : '';

    const promptMsg =
      user.language === 'am'
        ? `📩 OTP ወደ ተመዘገበው ስልክ ቁጥርዎ${mobileLine} ተልኳል።\n\nባለ 6-አሃዝ ኮዱን ያስገቡ። ⏱ ለ${expiryMinutes} ደቂቃ ያገለግላል።`
        : `📩 OTP sent to your registered number${mobileLine}.\n\nEnter the 6-digit code. ⏱ Valid for ${expiryMinutes} minute${expiryMinutes === 1 ? '' : 's'}.`;

    return {
      ok: true,
      hasPendingOtp: true,
      sessionId: sessionRes.sessionId,
      maskedMobile: sessionRes.maskedMobile,
      messages: [promptMsg],
    };
  } catch (err) {
    recentFanCooldown.delete(lockKey);
    const errName = err instanceof Error ? err.name : 'UnknownError';
    const msg = err instanceof Error ? err.message : 'Failed to request OTP from Fayda API.';
    console.log(`[otp] Failed for chatId=${chatId} (${errName}): ${msg}`);
    return {
      ok: false,
      hasPendingOtp: false,
      messages: [isRejectedFanError(msg) ? INVALID_FAN_OTP_ERROR_TEXT : `❌ ${msg}`],
    };
  } finally {
    inFlightApiByChat.delete(chatId);
  }
}

function formatRemainingOtpTime(expiresAt: number, lang: BotLanguage): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  if (remainingSec < 60) {
    return lang === 'am' ? `${remainingSec} ሰከንድ` : `${remainingSec}s`;
  }
  const mins = Math.ceil(remainingSec / 60);
  return lang === 'am' ? `${mins} ደቂቃ` : `${mins} min`;
}

function isDeadOtpSessionError(message: string): boolean {
  return /(session\s+(expired|not\s+found|invalid|closed|ended|timed\s+out)|no\s+active\s+session|otp\s+(has\s+)?expired|expired\s+otp|too\s+many\s+attempts|max(imum)?\s+attempts)/i.test(
    message
  );
}

export async function verifyOtpAndCreatePdf(
  chatId: string,
  otpInput: string
): Promise<{
  ok: boolean;
  messages: string[];
  record?: PdfRecord;
  pdfBuffer?: Buffer;
  canRetryOtp?: boolean;
}> {
  const store = loadStore();
  const user = getOrCreateUser(chatId);
  const session = store.otpSessions[chatId];

  if (!session) {
    return {
      ok: false,
      canRetryOtp: false,
      messages: [
        user.language === 'am'
          ? '⚠️ የነቃ የOTP ክፍለ ጊዜ የለም። በመጀመሪያ 16-አሃዝ FAN ቁጥርዎን ይላኩ።'
          : '⚠️ No active OTP session. Please send your 16-digit FAN number first.',
      ],
    };
  }

  if (Date.now() > session.expiresAt) {
    delete store.otpSessions[chatId];
    saveStore(store);
    return {
      ok: false,
      canRetryOtp: false,
      messages: [
        user.language === 'am'
          ? '⏱ OTP ኮዱ ጊዜው አልፎበታል። እባክዎ Resend OTP ይጫኑ ወይም FAN እንደገና ይላኩ።'
          : '⏱ OTP expired. Please tap Resend OTP or send your FAN again to get a new code.',
      ],
    };
  }

  const otpDigits = otpInput.replace(/\s+/g, '');
  if (!/^\d{4,8}$/.test(otpDigits)) {
    const left = formatRemainingOtpTime(session.expiresAt, user.language);
    return {
      ok: false,
      canRetryOtp: true,
      messages: [
        user.language === 'am'
          ? `❌ እባክዎ ትክክለኛ ባለ 6-አሃዝ OTP ቁጥር ያስገቡ።\n🔁 ድጋሚ ይሞክሩ (FAN እንደገና መላክ አያስፈልግም) · ቀሪ ጊዜ: *${left}*`
          : `❌ Please enter a valid 6-digit OTP code.\n🔁 Try again (no need to re-send your FAN) · Time left: *${left}*`,
      ],
    };
  }

  try {
    const recordId = crypto.randomUUID();
    const { buffer, fileName, fullName, fin } = await verifyFaydaSessionAndDownloadPdf(
      recordId,
      session.sessionId,
      otpDigits,
      session.fan
    );

    delete store.otpSessions[chatId];

    const isAdmin = isAdminChatId(chatId);
    const isRedownload = user.verifiedFans.includes(session.fan);
    const pointsDeducted = isAdmin || isRedownload ? 0 : 1;
    if (!isRedownload) {
      if (!isAdmin) {
        user.points = Math.max(0, user.points - 1);
        user.balanceEtb = user.points * user.pdfPriceEtb;
      }
      user.verifiedFans.push(session.fan);
    }
    const nowIso = new Date().toISOString();
    const record: PdfRecord = {
      id: recordId,
      chatId,
      fanMasked: maskFan(session.fan),
      fullName,
      fileName,
      fileSizeBytes: buffer.length,
      pointsDeducted,
      createdAt: nowIso,
    };
    recordPdfDownload(store, record);

    const lowBalanceNote =
      !isAdmin && !isRedownload && user.points === 0
        ? `\n${getAdminContactLine(user.language)}`
        : '';

    const formattedFan = session.fan.replace(/\D/g, '').replace(/(\d{4})(?=\d)/g, '$1 ');
    const idLines = [`*FAN:* \`${formattedFan}\``];
    if (fin) {
      idLines.push(`*FIN:* \`${fin}\``);
    }
    const idBlock = `\n${idLines.join('\n')}`;

    const doneMsg = isAdmin
      ? user.language === 'am'
        ? `✅ PDF ተልኳል! (አድሚን — ♾️ Unlimited ፖይንት · አልተቀነሰም)${idBlock}`
        : `✅ PDF sent! (Admin — ♾️ Unlimited points · 0 deducted)${idBlock}`
      : isRedownload
        ? user.language === 'am'
          ? `✅ PDF ተልኳል! (ድጋሚ ውርድ — ፖይንት አልተቀነሰም)\nቀሪ ፖይንት: *${user.points}*${idBlock}`
          : `✅ PDF sent! (Re-download — no points deducted)\nPoints left: *${user.points}*${idBlock}`
        : user.language === 'am'
          ? `✅ PDF ተልኳል! (1 ፖይንት ተቀንሷል · ቀሪ: *${user.points}*)${idBlock}${lowBalanceNote}`
          : `✅ PDF sent! (1 point deducted · *${user.points}* left)${idBlock}${lowBalanceNote}`;

    return {
      ok: true,
      messages: [doneMsg],
      record,
      pdfBuffer: buffer,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OTP verification failed.';
    if (isDeadOtpSessionError(msg)) {
      delete store.otpSessions[chatId];
      saveStore(store);
      return {
        ok: false,
        canRetryOtp: false,
        messages: [
          user.language === 'am'
            ? `⏱ ${msg}\n\nአዲስ OTP ለማግኘት *Resend OTP* ይጫኑ ወይም FAN ቁጥርዎን እንደገና ይላኩ።`
            : `⏱ ${msg}\n\nTap *Resend OTP* or send your FAN again to get a new code.`,
        ],
      };
    }

    const left = formatRemainingOtpTime(session.expiresAt, user.language);
    return {
      ok: false,
      canRetryOtp: true,
      messages: [
        user.language === 'am'
          ? `❌ ${msg}\n\n🔁 *ድጋሚ ይሞክሩ!* ትክክለኛውን ባለ 6-አሃዝ OTP አሁኑኑ ይላኩ (FAN እንደገና መላክ አያስፈልግም)።\n⏱ የቀረ ጊዜ: *${left}*`
          : `❌ ${msg}\n\n🔁 *Try again!* Enter the correct 6-digit OTP code now (no need to re-send your FAN).\n⏱ Time left: *${left}*`,
      ],
    };
  }
}

async function runFanOtpRequest(
  chatId: string,
  fan: string,
  lang: BotLanguage,
  userMeta?: { username?: string; displayName?: string },
  bypassCooldown = false
): Promise<void> {
  const lockKey = `${chatId}:${fan}`;
  if (inFlightFanOtpChats.has(chatId) || inFlightApiByChat.has(chatId)) {
    await sendTelegramMessage(
      chatId,
      lang === 'am'
        ? '⏳ ቀደም ያለው ጥያቄ በመሰራት ላይ ነው — እባክዎ ትንሽ ይጠብቁ።'
        : '⏳ Previous OTP request is still running — please wait a moment.'
    ).catch(() => {});
    return;
  }
  const lastAt = recentFanCooldown.get(lockKey) || 0;
  if (!bypassCooldown && Date.now() - lastAt < DUPLICATE_FAN_COOLDOWN_MS) {
    await sendTelegramMessage(
      chatId,
      lang === 'am'
        ? '⏳ ተመሳሳይ FAN ቁጥር አሁኑኑ ተልኳል — እባክዎ 5 ሰከንድ ይጠብቁ።'
        : '⏳ Duplicate FAN tap ignored — please wait 5 seconds before trying again.'
    ).catch(() => {});
    return;
  }
  inFlightFanOtpChats.add(chatId);

  let finished = false;
  let statusMsgId: number | null = null;

  sendTelegramChatActionBackground(chatId, 'typing');
  const typingInterval = setInterval(() => {
    if (!finished) {
      sendTelegramChatActionBackground(chatId, 'typing');
    }
  }, 4500);

  const statusPromise = sendTelegramMessage(
    chatId,
    lang === 'am' ? '⏳ OTP በመላክ ላይ...' : '⏳ Sending OTP...'
  )
    .then((id) => {
      statusMsgId = id;
      return id;
    })
    .catch(() => null);

  try {
    const [, result] = await Promise.all([
      statusPromise,
      initiateFanOtpFlow(chatId, fan, userMeta, bypassCooldown),
    ]);
    finished = true;
    clearInterval(typingInterval);

    const inlineKeyboard = result.hasPendingOtp
      ? {
          inline_keyboard: [
            [
              { text: '🔄 Resend OTP', callback_data: 'resend_otp' },
              { text: '❌ Cancel', callback_data: 'cancel_otp' },
            ],
          ],
        }
      : result.outOfPoints
        ? {
            inline_keyboard: [
              [
                {
                  text: lang === 'am' ? '💰 ፖይንት ይግዙ / Buy Points' : '💰 Buy Points',
                  callback_data: 'request_points',
                },
              ],
            ],
          }
        : undefined;

    if (statusMsgId && (await editTelegramMessageText(chatId, statusMsgId, result.messages[0], inlineKeyboard))) {
      return;
    }
    await sendTelegramMessage(chatId, result.messages[0], inlineKeyboard || getMainReplyKeyboard(lang, chatId));
  } catch (err) {
    finished = true;
    clearInterval(typingInterval);
    const errName = err instanceof Error ? err.name : 'UnknownError';
    const errMsg = err instanceof Error ? err.message : String(err);
    console.log(`[otp] Dispatch error for chatId=${chatId} (${errName}): ${errMsg}`);
    const fallbackText =
      lang === 'am'
        ? `❌ OTP መላክ አልተቻለም (${errName}): እባክዎ ትንሽ ቆይተው እንደገና ይሞክሩ።`
        : `❌ Failed to send OTP (${errName}): Please try again in a moment.`;
    if (statusMsgId) {
      await editTelegramMessageText(chatId, statusMsgId, fallbackText).catch(() =>
        sendTelegramMessage(chatId, fallbackText, getMainReplyKeyboard(lang, chatId)).catch(() => {})
      );
    } else {
      await sendTelegramMessage(chatId, fallbackText, getMainReplyKeyboard(lang, chatId)).catch(() => {});
    }
  } finally {
    finished = true;
    clearInterval(typingInterval);
    inFlightFanOtpChats.delete(chatId);
  }
}

export async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = String(cb.message?.chat.id || cb.from.id);
    const cbData = cb.data || '';
    const cbMsgId = cb.message?.message_id;
    const user = getOrCreateUser(chatId, {
      username: cb.from.username,
      displayName: [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || undefined,
    });
    const store = loadStore();

    // Strict owner-only admin callbacks
    if (cbData.startsWith('admin_') || cbData.startsWith('adm_')) {
      if (!isAdminTelegramChat(chatId)) {
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Admin only.',
          show_alert: true,
        }).catch(() => {});
        return;
      }

      if (cbData === 'admin_home' || cbData === 'adm_home') {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const view = buildAdminHomePayload(user.language);
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      if (cbData.startsWith('adm_rep:')) {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const [, rawPeriod, rawOffset] = cbData.split(':');
        const period: AdminReportPeriod =
          rawPeriod === 'weekly' ? 'weekly' : rawPeriod === 'monthly' ? 'monthly' : 'daily';
        const offset = Math.max(0, Math.floor(Number(rawOffset) || 0));
        const view = buildAdminActivityReportPayload(user.language, period, offset);
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      if (cbData.startsWith('adm_padd:') || cbData.startsWith('adm_prem:')) {
        const isAdd = cbData.startsWith('adm_padd:');
        awaitingAdminInput.set(chatId, { mode: isAdd ? 'add' : 'remove' });
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const promptText =
          user.language === 'am'
            ? isAdd
              ? '➕ *ፖይንት መጨመሪያ*\n\nየተጠቃሚውን Chat ID ያስገቡ (ለምሳሌ `123456789`)።'
              : '➖ *ፖይንት መቀነሻ*\n\nየተጠቃሚውን Chat ID ያስገቡ (ለምሳሌ `123456789`)።'
            : isAdd
              ? '➕ *Add Points*\n\nEnter the user\'s Chat ID (e.g. `123456789`).'
              : '➖ *Remove Points*\n\nEnter the user\'s Chat ID (e.g. `123456789`).';
        const cancelMarkup = {
          inline_keyboard: [[{ text: user.language === 'am' ? '❌ ሰርዝ' : '❌ Cancel', callback_data: 'adm_home' }]],
        };
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, promptText, cancelMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, promptText, cancelMarkup);
        return;
      }

      if (
        cbData.startsWith('admin_users:') ||
        cbData.startsWith('admin_zero:') ||
        cbData.startsWith('adm_users:') ||
        cbData.startsWith('adm_zero:')
      ) {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const mode: AdminListMode =
          cbData.startsWith('admin_zero:') || cbData.startsWith('adm_zero:') ? 'zero' : 'all';
        const page = Number(cbData.split(':')[1] || 0) || 0;
        const view = buildAdminUsersPayload(user.language, mode, page);
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      if (cbData.startsWith('adm_u:')) {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const targetChatId = cbData.slice('adm_u:'.length);
        const view = buildAdminUserDetailPayload(user.language, targetChatId);
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      if (cbData.startsWith('adm_ua:') || cbData.startsWith('adm_ur:')) {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const action: 'add' | 'remove' = cbData.startsWith('adm_ua:') ? 'add' : 'remove';
        const targetChatId = cbData.slice(7);
        const view = buildAdminAdjustUserPayload(user.language, targetChatId, action);
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      if (cbData.startsWith('adm_do:')) {
        const [, targetChatId, rawDelta, retView] = cbData.split(':');
        const deltaPoints = Math.floor(Number(rawDelta));
        if (!targetChatId || !Number.isFinite(deltaPoints) || deltaPoints === 0 || Math.abs(deltaPoints) > 10000) {
          await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Invalid amount' }).catch(() => {});
          return;
        }
        const { user: updated, delta, notified } = await applyAdminPointsChange(targetChatId, { deltaPoints });
        const toast =
          delta > 0
            ? `+${delta} pts → ${updated.points} left${notified ? ' · Notified' : ''}`
            : delta < 0
              ? `${delta} pts → ${updated.points} left`
              : `No change (${updated.points} left)`;
        await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: toast }).catch(() => {});
        const note =
          delta > 0
            ? `✅ *Added +${delta} pt${delta === 1 ? '' : 's'}* (now *${updated.points}* left${notified ? ' · user notified' : ''})`
            : delta < 0
              ? `✅ *Removed ${Math.abs(delta)} pt${Math.abs(delta) === 1 ? '' : 's'}* (now *${updated.points}* left)`
              : `ℹ️ Balance is already *${updated.points}* pts.`;
        const view =
          retView === 'a'
            ? buildAdminAdjustUserPayload(user.language, targetChatId, 'add', note)
            : retView === 'r'
              ? buildAdminAdjustUserPayload(user.language, targetChatId, 'remove', note)
              : buildAdminUserDetailPayload(user.language, targetChatId, note);
        if (cbMsgId) {
          await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup);
        }
        return;
      }

      if (cbData.startsWith('adm_z:')) {
        const [, targetChatId, retView] = cbData.split(':');
        if (!targetChatId) {
          await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Invalid user' }).catch(() => {});
          return;
        }
        const { user: updated } = await applyAdminPointsChange(targetChatId, { setPoints: 0 });
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: `${updated.displayName} set to 0 pts`,
        }).catch(() => {});
        const note = `✅ *Balance reset to 0 pts* for *${safeMdText(updated.displayName)}*.`;
        const view =
          retView === 'r'
            ? buildAdminAdjustUserPayload(user.language, targetChatId, 'remove', note)
            : buildAdminUserDetailPayload(user.language, targetChatId, note);
        if (cbMsgId) {
          await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup);
        }
        return;
      }

      if (cbData.startsWith('adm_ca:') || cbData.startsWith('adm_cr:')) {
        const mode: 'add' | 'remove' = cbData.startsWith('adm_ca:') ? 'add' : 'remove';
        const targetChatId = cbData.slice(7);
        awaitingAdminInput.set(chatId, { mode, targetChatId });
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const target = store.users[targetChatId];
        await sendTelegramMessage(
          chatId,
          mode === 'add'
            ? user.language === 'am'
              ? `➕ ለ *${safeMdText(target?.displayName || targetChatId)}* (\`${targetChatId}\`) ምን ያህል ፖይንት መጨመር ይፈልጋሉ?\nቁጥሩን ብቻ ይላኩ (ለምሳሌ \`15\`)። ለመሰረዝ \`/cancel\` ይላኩ።`
              : `➕ How many points to *add* to *${safeMdText(target?.displayName || targetChatId)}* (\`${targetChatId}\`)?\nSend a number only (e.g. \`15\`). Send \`/cancel\` to cancel.`
            : user.language === 'am'
              ? `➖ ከ *${safeMdText(target?.displayName || targetChatId)}* (\`${targetChatId}\`) ምን ያህል ፖይንት መቀነስ ይፈልጋሉ?\nቁጥሩን ብቻ ይላኩ (ለምሳሌ \`3\`)። ለመሰረዝ \`/cancel\` ይላኩ።`
              : `➖ How many points to *remove* from *${safeMdText(target?.displayName || targetChatId)}* (\`${targetChatId}\`)?\nSend a number only (e.g. \`3\`). Send \`/cancel\` to cancel.`,
          getMainReplyKeyboard(user.language, chatId)
        );
        return;
      }

      if (cbData === 'adm_ma' || cbData === 'adm_mr') {
        const mode: 'add' | 'remove' = cbData === 'adm_ma' ? 'add' : 'remove';
        awaitingAdminInput.set(chatId, { mode });
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        await sendTelegramMessage(
          chatId,
          mode === 'add'
            ? user.language === 'am'
              ? '➕ የChat ID እና የሚጨመረውን ፖይንት በስፔስ ለይተው ይላኩ።\nምሳሌ: `123456789 5`\nለመሰረዝ `/cancel` ይላኩ።'
              : '➕ Send `CHAT_ID AMOUNT` to *add* points.\nExample: `123456789 5`\nSend `/cancel` to cancel.'
            : user.language === 'am'
              ? '➖ የChat ID እና የሚቀነሰውን ፖይንት በስፔስ ለይተው ይላኩ።\nምሳሌ: `123456789 2`\nለመሰረዝ `/cancel` ይላኩ።'
              : '➖ Send `CHAT_ID AMOUNT` to *remove* points.\nExample: `123456789 2`\nSend `/cancel` to cancel.',
          getMainReplyKeyboard(user.language, chatId)
        );
        return;
      }

      if (cbData === 'adm_adduser') {
        awaitingAdminInput.set(chatId, { mode: 'adduser' });
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        await sendTelegramMessage(
          chatId,
          user.language === 'am'
            ? '➕ *አዲስ ተጠቃሚ በUser ID መመዝገቢያ*\n\nየተጠቃሚውን Chat ID እና (በምርጫ) የሚሰጠውን ፖይንት ይላኩ።\nምሳሌ፡ `123456789 5` ወይም `123456789`\nለመሰረዝ `/cancel` ይላኩ።'
            : '➕ *Register User by ID*\n\nSend the user\'s `CHAT_ID` and optional starting points.\nExample: `123456789 5` or `123456789`\nSend `/cancel` to cancel.',
          getMainReplyKeyboard(user.language, chatId)
        );
        return;
      }

      if (cbData === 'adm_news') {
        awaitingAdminInput.set(chatId, { mode: 'news' });
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const targetCount = getAllTelegramUsers().filter((u) => !isAdminChatId(u.chatId)).length;
        await sendTelegramMessage(
          chatId,
          user.language === 'am'
            ? `📢 *ለሁሉም ተጠቃሚዎች ኒውስ (News) መላኪያ*\n\nለሁሉም (${targetCount}) የተመዘገቡ ተጠቃሚዎችዎ የሚላከውን መልእክት (ወይም ፎቶ ከጽሁፍ ጋር) አሁን ይላኩ።\nለመሰረዝ \`/cancel\` ይላኩ።`
            : `📢 *Broadcast News to All Users*\n\nSend the announcement message (text or photo with caption) to deliver to all (${targetCount}) registered users.\nSend \`/cancel\` to cancel.`,
          getMainReplyKeyboard(user.language, chatId)
        );
        return;
      }

      if (cbData === 'adm_backup') {
        void telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: user.language === 'am' ? 'ባካፕ በመላክ ላይ...' : 'Sending backup...',
        }).catch(() => {});
        try {
          const backup = exportStoreBackup();
          const totals = getTelegramDownloadTotals();
          const stamp = toAddisDateKey() || new Date().toISOString().slice(0, 10);
          const fileName = `fayda-backup-${stamp}.json`;
          const caption =
            user.language === 'am'
              ? `💾 Fayda Bot ባካፕ (${stamp})\nጠቅላላ PDF: ${totals.totalAllTimePdfs} | ዛሬ: ${totals.pdfsToday}\nይህን ፋይል መልሰው ሲልኩ ዳታው አይጠፋም።`
              : `💾 Fayda Bot Backup (${stamp})\nAll-Time PDFs: ${totals.totalAllTimePdfs} | Today: ${totals.pdfsToday}\nSend this file back to the bot anytime to merge-restore.`;
          await sendTelegramJsonDocument(chatId, JSON.stringify(backup, null, 2), fileName, caption);
        } catch (err) {
          await sendTelegramMessage(
            chatId,
            `❌ Backup export failed: ${err instanceof Error ? err.message : 'Unexpected error.'}`
          );
        }
        return;
      }

      if (cbData.startsWith('adm_del:')) {
        const targetChatId = cbData.slice('adm_del:'.length);
        const target = store.users[targetChatId];
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        if (!target || isAdminChatId(targetChatId)) {
          return;
        }
        const confirmText =
          user.language === 'am'
            ? `⚠️ *ተጠቃሚን ማጥፋት ያረጋግጡ*\n\n*${safeMdText(target.displayName)}* (\`${targetChatId}\`) ከተመዘገቡ ተጠቃሚዎች ዝርዝር ይጥፋ?`
            : `⚠️ *Confirm User Removal*\n\nRemove *${safeMdText(target.displayName)}* (\`${targetChatId}\`) from registered users?`;
        const confirmKeyboard = {
          inline_keyboard: [
            [
              { text: user.language === 'am' ? '✅ አዎ፣ አጥፋው' : '✅ Yes, Remove', callback_data: `adm_del_ok:${targetChatId}` },
              { text: user.language === 'am' ? '❌ ተመለስ' : '❌ Cancel', callback_data: `adm_u:${targetChatId}` },
            ],
          ],
        };
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, confirmText, confirmKeyboard))) {
          return;
        }
        await sendTelegramMessage(chatId, confirmText, confirmKeyboard);
        return;
      }

      if (cbData.startsWith('adm_del_ok:')) {
        const targetChatId = cbData.slice('adm_del_ok:'.length);
        const removed = removeUserByAdmin(targetChatId);
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: removed ? 'User removed' : 'Could not remove',
        }).catch(() => {});
        const view = buildAdminUsersPayload(user.language, 'all', 0);
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      if (cbData === 'admin_balance') {
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Checking...' }).catch(() => {});
        try {
          const bal = await fetchFaydaApiBalance();
          await sendTelegramMessage(
            chatId,
            `💰 *Fayda API Balance*\n• \`${bal.summary}\``,
            {
              inline_keyboard: [
                [
                  {
                    text: user.language === 'am' ? '➕ API ባላንስ ሙላ (Add Balance)' : '➕ Add API Balance',
                    callback_data: 'admin_add_api_balance',
                  },
                ],
                [{ text: '⬅️ Back to Admin', callback_data: 'adm_home' }],
              ],
            }
          );
        } catch (err) {
          const msgText = err instanceof Error ? err.message : 'Unable to fetch balance.';
          await sendTelegramMessage(chatId, `❌ ${msgText}`, {
            inline_keyboard: [
              [
                {
                  text: user.language === 'am' ? '➕ API ባላንስ ሙላ (Add Balance)' : '➕ Add API Balance',
                  callback_data: 'admin_add_api_balance',
                },
              ],
              [{ text: '⬅️ Back to Admin', callback_data: 'adm_home' }],
            ],
          });
        }
        return;
      }

      if (cbData === 'admin_add_api_balance') {
        awaitingAdminInput.set(chatId, { mode: 'api_balance' });
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        await sendTelegramMessage(
          chatId,
          user.language === 'am'
            ? '💰 *Add API Balance*\n\nከFayda API አቅራቢው የተላከልዎትን **ኮድ ወይም ሊንክ** ይላኩ።\nለመሰረዝ `/cancel` ይጫኑ።'
            : '💰 *Add API Balance*\n\nSend the **code or link** from your Fayda API provider.\nSend `/cancel` to abort.',
          {
            inline_keyboard: [
              [{ text: user.language === 'am' ? '❌ ሰርዝ' : '❌ Cancel', callback_data: 'adm_home' }],
            ],
          }
        );
        return;
      }

      if (cbData === 'admin_requests' || cbData.startsWith('admin_requests:')) {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const view = buildAdminRequestsPayload(user.language);
        if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
          return;
        }
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      if (cbData.startsWith('admin_req:')) {
        const [, requestId, rawAmt] = cbData.split(':');
        const addAmt = Math.floor(Number(rawAmt));
        const liveStore = loadStore();
        const reqItem = liveStore.pointRequests.find((r) => r.id === requestId);
        if (!reqItem || !Number.isFinite(addAmt) || addAmt < 1 || addAmt > 1000) {
          await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Request not found' }).catch(() => {});
          return;
        }
        if (reqItem.status !== 'pending') {
          await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: `Already ${reqItem.status}` }).catch(() => {});
          return;
        }
        reqItem.status = 'approved';
        reqItem.pointsAdded = addAmt;
        reqItem.resolvedAt = new Date().toISOString();
        saveStore(liveStore);

        const { user: updated, notified } = await grantPointsAndNotify(reqItem.chatId, addAmt);
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: `+${addAmt} pts approved → ${updated.displayName} (${updated.points} left)`,
        }).catch(() => {});

        if (cbMsgId) {
          const updatedMsg = `✅ *Approved +${addAmt} pt${addAmt === 1 ? '' : 's'}* for *${safeMdText(updated.displayName)}* (\`${updated.chatId}\`) · New balance: *${updated.points}*${notified ? ' · User notified' : ''}`;
          const kb = {
            inline_keyboard: [
              [
                { text: user.language === 'am' ? '📩 ሌሎች ጥያቄዎች' : '📩 All Requests', callback_data: 'admin_requests:0' },
                { text: user.language === 'am' ? '🛠 አድሚን' : '🛠 Admin', callback_data: 'adm_home' },
              ],
            ],
          };
          const editedText = await editTelegramMessageText(chatId, cbMsgId, updatedMsg, kb);
          if (!editedText) {
            await editTelegramMessageCaption(chatId, cbMsgId, updatedMsg, kb);
          }
        }
        return;
      }

      if (cbData.startsWith('admin_req_dismiss:')) {
        const requestId = cbData.slice('admin_req_dismiss:'.length);
        const liveStore = loadStore();
        const reqItem = liveStore.pointRequests.find((r) => r.id === requestId);
        if (!reqItem) {
          await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Request not found' }).catch(() => {});
          return;
        }
        if (reqItem.status === 'pending') {
          reqItem.status = 'dismissed';
          reqItem.resolvedAt = new Date().toISOString();
          saveStore(liveStore);
        }
        await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Request dismissed' }).catch(() => {});
        if (cbMsgId) {
          const isMediaMsg = Boolean(cb.message?.photo?.length || cb.message?.document);
          if (isMediaMsg) {
            const dismissedCap = `❌ *Dismissed request* from *${safeMdText(reqItem.displayName)}* (\`${reqItem.chatId}\`).`;
            await editTelegramMessageCaption(chatId, cbMsgId, dismissedCap, {
              inline_keyboard: [
                [
                  { text: user.language === 'am' ? '📩 ሌሎች ጥያቄዎች' : '📩 All Requests', callback_data: 'admin_requests:0' },
                  { text: user.language === 'am' ? '🛠 አድሚን' : '🛠 Admin', callback_data: 'adm_home' },
                ],
              ],
            });
          } else {
            const view = buildAdminRequestsPayload(user.language);
            await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup);
          }
        }
        return;
      }

      if (cbData.startsWith('admin_add:')) {
        const [, targetChatId, rawAmt, rawMode, rawPage] = cbData.split(':');
        const addAmt = Math.floor(Number(rawAmt));
        if (!targetChatId || !Number.isFinite(addAmt) || addAmt < 1 || addAmt > 1000) {
          await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Invalid amount' }).catch(() => {});
          return;
        }
        const { user: updated, notified } = await grantPointsAndNotify(targetChatId, addAmt);
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: `+${addAmt} pts → ${updated.displayName} (${updated.points} total)${notified ? ' · Notified' : ''}`,
        }).catch(() => {});
        const mode: AdminListMode = rawMode === 'zero' ? 'zero' : 'all';
        const page = Number(rawPage || 0) || 0;
        const view = buildAdminUsersPayload(user.language, mode, page);
        if (cbMsgId) {
          await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup);
        }
        return;
      }
      return;
    }

    if (cbData === 'user_dash') {
      void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      const textDash = formatAccountSummary(user);
      const kb = getUserDashboardInlineKeyboard(user.language);
      if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, textDash, kb))) {
        return;
      }
      await sendTelegramMessage(chatId, textDash, kb);
      return;
    }

    if (cbData === 'user_stmt') {
      void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      const view = buildUserStatementPayload(user);
      if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
        return;
      }
      await sendTelegramMessage(chatId, view.text, view.replyMarkup);
      return;
    }

    if (cbData.startsWith('user_tx:')) {
      void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      const page = Math.max(0, Math.floor(Number(cbData.split(':')[1]) || 0));
      const view = buildUserTransactionsPayload(user, page);
      if (cbMsgId && (await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup))) {
        return;
      }
      await sendTelegramMessage(chatId, view.text, view.replyMarkup);
      return;
    }

    if (cbData === 'request_points') {
      await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      await handlePointsRequest(chatId, user);
      return;
    }

    if (cbData === 'cancel_proof') {
      awaitingPaymentProofChats.delete(chatId);
      await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Cancelled' }).catch(() => {});
      await sendTelegramMessage(
        chatId,
        user.language === 'am'
          ? '❌ የክፍያ ማረጋገጫ መላኪያው ተሰርዟል።'
          : user.language === 'om'
            ? '❌ Ergiinsi screenshot kaffaltii haqameera.'
            : '❌ Payment proof upload cancelled.',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }

    if (cbData === 'cancel_otp') {
      delete store.otpSessions[chatId];
      saveStore(store);
      await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Cancelled' });
      await sendTelegramMessage(
        chatId,
        user.language === 'am' ? '❌ የOTP ሂደቱ ተሰርዟል።' : '❌ OTP session cancelled.',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }

    if (cbData === 'resend_otp') {
      const targetFan = store.otpSessions[chatId]?.fan || user.lastFan;
      void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id, text: 'Resending OTP...' }).catch(() => {});
      if (!targetFan) {
        await sendTelegramMessage(chatId, 'Please send your 16-digit FAN number first.');
        return;
      }
      await runFanOtpRequest(chatId, targetFan, user.language, undefined, true);
      return;
    }

    await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id });
    return;
  }

  const msg = update.message;
  if (!msg) {
    return;
  }

  const chatId = String(msg.chat.id);
  const text = (msg.text || '').trim();
  const caption = (msg.caption || '').trim();
  const largestPhoto = msg.photo && msg.photo.length > 0 ? msg.photo[msg.photo.length - 1] : null;
  const imageDocument =
    msg.document && msg.document.mime_type?.startsWith('image/') ? msg.document : null;
  const userMeta = {
    username: msg.from?.username,
    displayName: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || undefined,
  };
  const isAdmin = isAdminTelegramChat(chatId);
  const user = getOrCreateUser(chatId, userMeta);

  // Handle photo+caption broadcast when Admin is in News mode
  if (isAdmin && awaitingAdminInput.get(chatId)?.mode === 'news' && largestPhoto && text !== '/cancel') {
    awaitingAdminInput.delete(chatId);
    const result = await broadcastNewsToUsers({
      photoFileId: largestPhoto.file_id,
      caption,
    });
    const summary =
      result.totalTargets === 0
        ? user.language === 'am'
          ? '⚠️ ገና የተመዘገቡ ተጠቃሚዎች የሉም። በመጀመሪያ ተጠቃሚ በUser ID ይጨምሩ።'
          : '⚠️ No registered users to broadcast to yet. Add users by ID first.'
        : user.language === 'am'
          ? `✅ *ኒውስ ተልኳል!*\n• የተላከላቸው: *${result.sentCount}/${result.totalTargets}* ተጠቃሚዎች${result.failedCount ? `\n• ያልተሳካ: *${result.failedCount}*` : ''}`
          : `✅ *News Broadcast Sent!*\n• Delivered: *${result.sentCount}/${result.totalTargets}* users${result.failedCount ? `\n• Failed: *${result.failedCount}*` : ''}`;
    const home = buildAdminHomePayload(user.language);
    await sendTelegramMessage(chatId, summary, home.replyMarkup);
    return;
  }

  // Handle admin uploading a JSON backup document to merge-restore users and PDF totals
  if (
    isAdmin &&
    msg.document &&
    (msg.document.mime_type === 'application/json' ||
      (msg.document.file_name && msg.document.file_name.toLowerCase().endsWith('.json')))
  ) {
    try {
      const fetched = await fetchTelegramFileBuffer(msg.document.file_id);
      if (!fetched || !fetched.buffer) {
        await sendTelegramMessage(chatId, '❌ Could not download the backup file from Telegram.');
        return;
      }
      const parsed = JSON.parse(fetched.buffer.toString('utf-8')) as unknown;
      const result = mergeRestoreStoreBackup(parsed);
      const home = buildAdminHomePayload(user.language);
      const summary =
        user.language === 'am'
          ? `✅ *ባካፕ በተሳካ ሁኔታ ተጨምሯል (Merged)*\n• ተጠቃሚዎች: *${result.usersMerged}*\n• አዲስ PDF መዝገቦች: *${result.pdfsMerged}*\n• ጠቅላላ PDF (All-Time): *${result.totalAllTimePdfs}* (ዛሬ: *${result.pdfsToday}*)`
          : `✅ *Backup Merged Successfully*\n• Users merged: *${result.usersMerged}*\n• New PDF records: *${result.pdfsMerged}*\n• All-Time PDFs: *${result.totalAllTimePdfs}* (Today: *${result.pdfsToday}*)`;
      await sendTelegramMessage(chatId, summary, home.replyMarkup);
    } catch (err) {
      await sendTelegramMessage(
        chatId,
        `❌ Backup restore failed: ${err instanceof Error ? err.message : 'Invalid JSON file.'}`
      );
    }
    return;
  }

  // Handle payment transfer screenshot upload (photo or image document) for non-admin users
  if (!isAdmin && (largestPhoto || imageDocument)) {
    const fileId = largestPhoto ? largestPhoto.file_id : imageDocument!.file_id;
    const kind = largestPhoto ? 'photo' : 'document';
    await handlePaymentProofSubmission(chatId, user, fileId, kind, caption || undefined);
    return;
  }

  if (!text) {
    return;
  }

  if (text === '/cancel' && isAdmin && awaitingAdminInput.has(chatId)) {
    awaitingAdminInput.delete(chatId);
    const view = buildAdminHomePayload(user.language);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (
    text === '/start' ||
    text.startsWith('/start ') ||
    text.startsWith('/start@') ||
    text === '/menu' ||
    text.startsWith('/menu@') ||
    text === '🔙 Back'
  ) {
    awaitingAdminInput.delete(chatId);
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    await sendTelegramMessage(chatId, formatWelcomeSummary(user), getMainReplyKeyboard(user.language, chatId));
    return;
  }

  if (isAdmin && (text === '/admin' || text.includes('Admin Panel') || text.includes('አድሚን ዳሽቦርድ') || text.includes('Daashboordii Admin'))) {
    awaitingAdminInput.delete(chatId);
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    const view = buildAdminHomePayload(user.language);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && (text === '/report' || text === '/daily' || text === '/stats')) {
    awaitingAdminInput.delete(chatId);
    awaitingPhoneForForgotChats.delete(chatId);
    const view = buildAdminActivityReportPayload(user.language, 'daily', 0);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && text === '/backup') {
    awaitingAdminInput.delete(chatId);
    try {
      const backup = exportStoreBackup();
      const totals = getTelegramDownloadTotals();
      const stamp = toAddisDateKey() || new Date().toISOString().slice(0, 10);
      const fileName = `fayda-backup-${stamp}.json`;
      const caption =
        user.language === 'am'
          ? `💾 Fayda Bot ባካፕ (${stamp})\nጠቅላላ PDF: ${totals.totalAllTimePdfs} | ዛሬ: ${totals.pdfsToday}\nይህን ፋይል መልሰው ሲልኩ ዳታው አይጠፋም።`
          : `💾 Fayda Bot Backup (${stamp})\nAll-Time PDFs: ${totals.totalAllTimePdfs} | Today: ${totals.pdfsToday}\nSend this file back to the bot anytime to merge-restore.`;
      await sendTelegramJsonDocument(chatId, JSON.stringify(backup, null, 2), fileName, caption);
    } catch (err) {
      await sendTelegramMessage(
        chatId,
        `❌ Backup export failed: ${err instanceof Error ? err.message : 'Unexpected error.'}`
      );
    }
    return;
  }

  if (isAdmin && text === '/users') {
    awaitingAdminInput.delete(chatId);
    const view = buildAdminUsersPayload(user.language, 'all', 0);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && (text === '/news' || text.startsWith('/news '))) {
    const body = text.slice(5).trim();
    if (!body) {
      awaitingAdminInput.set(chatId, { mode: 'news' });
      const targetCount = getAllTelegramUsers().filter((u) => !isAdminChatId(u.chatId)).length;
      await sendTelegramMessage(
        chatId,
        user.language === 'am'
          ? `📢 *ለሁሉም ተጠቃሚዎች ኒውስ (News) መላኪያ*\n\nለሁሉም (${targetCount}) ተጠቃሚዎችዎ የሚላከውን መልእክት አሁን ይላኩ ወይም \`/cancel\` ይላኩ።`
          : `📢 *Broadcast News*\n\nSend your announcement message for all (${targetCount}) registered users, or \`/cancel\`.`,
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    awaitingAdminInput.delete(chatId);
    const result = await broadcastNewsToUsers({ text: body });
    const summary =
      result.totalTargets === 0
        ? user.language === 'am'
          ? '⚠️ ገና የተመዘገቡ ተጠቃሚዎች የሉም።'
          : '⚠️ No registered users to broadcast to yet.'
        : user.language === 'am'
          ? `✅ *ኒውስ ተልኳል!*\n• የተላከላቸው: *${result.sentCount}/${result.totalTargets}* ተጠቃሚዎች${result.failedCount ? `\n• ያልተሳካ: *${result.failedCount}*` : ''}`
          : `✅ *News Broadcast Sent!*\n• Delivered: *${result.sentCount}/${result.totalTargets}* users${result.failedCount ? `\n• Failed: *${result.failedCount}*` : ''}`;
    await sendTelegramMessage(chatId, summary, getMainReplyKeyboard(user.language, chatId));
    return;
  }

  if (isAdmin && text.startsWith('/adduser ')) {
    awaitingAdminInput.delete(chatId);
    const parts = text.split(/\s+/);
    const targetChatId = parts[1] || '';
    const amount = parts[2] !== undefined ? Math.floor(Number(parts[2])) : 0;
    if (!/^-?\d{5,20}$/.test(targetChatId) || !Number.isFinite(amount) || amount < 0 || amount > 10000) {
      await sendTelegramMessage(
        chatId,
        'Usage: `/adduser CHAT_ID [POINTS]` (e.g. `/adduser 123456789 5`)',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    const { user: added, created, notified } = await addOrRegisterUserAndNotify(targetChatId, amount);
    const note = created
      ? `✅ Registered *${safeMdText(added.displayName)}* (\`${targetChatId}\`) with *${added.points} pts*${notified ? ' · User notified' : ''}`
      : amount > 0
        ? `✅ User already registered — added *+${amount} pts* (now *${added.points}* left)${notified ? ' · User notified' : ''}`
        : `ℹ️ *${safeMdText(added.displayName)}* (\`${targetChatId}\`) is already registered (*${added.points}* pts).`;
    const view = buildAdminUserDetailPayload(user.language, targetChatId, note);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && text.startsWith('/removeuser ')) {
    awaitingAdminInput.delete(chatId);
    const targetChatId = text.split(/\s+/)[1] || '';
    const removed = removeUserByAdmin(targetChatId);
    const view = buildAdminUsersPayload(user.language, 'all', 0);
    await sendTelegramMessage(
      chatId,
      removed ? `✅ Removed user \`${targetChatId}\`.\n\n${view.text}` : `❌ Could not remove \`${targetChatId}\`.`,
      view.replyMarkup
    );
    return;
  }

  if (isAdmin && text.startsWith('/user ')) {
    awaitingAdminInput.delete(chatId);
    const targetChatId = text.split(/\s+/)[1] || '';
    const view = buildAdminUserDetailPayload(user.language, targetChatId);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && text.startsWith('/addpoints ')) {
    awaitingAdminInput.delete(chatId);
    const parts = text.split(/\s+/);
    const targetChatId = parts[1] || '';
    const amount = Math.floor(Number(parts[2]));
    if (!/^-?\d{5,20}$/.test(targetChatId) || !Number.isFinite(amount) || amount < 1 || amount > 10000) {
      await sendTelegramMessage(
        chatId,
        'Usage: `/addpoints CHAT_ID AMOUNT` (e.g. `/addpoints 123456789 5`)',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    const { user: updated, notified } = await grantPointsAndNotify(targetChatId, amount);
    const view = buildAdminAdjustUserPayload(
      user.language,
      targetChatId,
      'add',
      `✅ Added *+${amount} pts* to *${safeMdText(updated.displayName)}*${notified ? ' · User notified' : ''}`
    );
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && text.startsWith('/removepoints ')) {
    awaitingAdminInput.delete(chatId);
    const parts = text.split(/\s+/);
    const targetChatId = parts[1] || '';
    const amount = Math.floor(Number(parts[2]));
    if (!/^-?\d{5,20}$/.test(targetChatId) || !Number.isFinite(amount) || amount < 1 || amount > 10000) {
      await sendTelegramMessage(
        chatId,
        'Usage: `/removepoints CHAT_ID AMOUNT` (e.g. `/removepoints 123456789 2`)',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    const { user: updated, delta } = await applyAdminPointsChange(targetChatId, { deltaPoints: -amount });
    const view = buildAdminAdjustUserPayload(
      user.language,
      targetChatId,
      'remove',
      `✅ Removed *${Math.abs(delta)} pt${Math.abs(delta) === 1 ? '' : 's'}* from *${safeMdText(updated.displayName)}* (now *${updated.points}* left)`
    );
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && text.startsWith('/setpoints ')) {
    awaitingAdminInput.delete(chatId);
    const parts = text.split(/\s+/);
    const targetChatId = parts[1] || '';
    const amount = Math.floor(Number(parts[2]));
    if (!/^-?\d{5,20}$/.test(targetChatId) || !Number.isFinite(amount) || amount < 0 || amount > 10000) {
      await sendTelegramMessage(
        chatId,
        'Usage: `/setpoints CHAT_ID AMOUNT` (e.g. `/setpoints 123456789 0`)',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    const { user: updated } = await applyAdminPointsChange(targetChatId, { setPoints: amount });
    const view = buildAdminUserDetailPayload(
      user.language,
      targetChatId,
      `✅ Balance set to *${updated.points} pts* for *${safeMdText(updated.displayName)}*`
    );
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && (text === '/addallpoints' || text.startsWith('/addallpoints '))) {
    const rawArg = text.split(/\s+/)[1];
    const amount = rawArg !== undefined ? Math.floor(Number(rawArg)) : NaN;
    if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
      await sendTelegramMessage(
        chatId,
        user.language === 'am'
          ? 'አጠቃቀም: `/addallpoints 2` (ለሁሉም ነባር ተጠቃሚዎች +2 ፖይንት ለመጨመር)።'
          : 'Usage: `/addallpoints 2` (add +2 points to every existing user).',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    const result = addAllRegularUsersPoints(amount);
    const home = buildAdminHomePayload(user.language);
    const msg =
      user.language === 'am'
        ? `✅ ለሁሉም (*${result.updatedCount}* ተጠቃሚዎች) *+${result.addedPoints} ፖይንት* ተጨምሯል።\n\n${home.text}`
        : `✅ Added *+${result.addedPoints} pts* to *${result.updatedCount}* existing users.\n\n${home.text}`;
    await sendTelegramMessage(chatId, msg, home.replyMarkup);
    return;
  }

  if (isAdmin && (text === '/setallpoints' || text.startsWith('/setallpoints '))) {
    const rawArg = text.split(/\s+/)[1];
    const amount = rawArg !== undefined ? Math.floor(Number(rawArg)) : NaN;
    if (!Number.isFinite(amount) || amount < 0 || amount > 10000) {
      await sendTelegramMessage(
        chatId,
        user.language === 'am'
          ? 'አጠቃቀም: `/setallpoints 2` (የሁሉንም 2 ፖይንት ለማድረግ) ወይም `/setallpoints 0` (ሁሉንም 0 ለማድረግ)።'
          : 'Usage: `/setallpoints 2` (set all users to 2 pts) or `/setallpoints 0` (reset all to 0).',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    const result = setAllRegularUsersPoints(amount);
    const home = buildAdminHomePayload(user.language);
    const msg =
      user.language === 'am'
        ? `✅ የሁሉም ተጠቃሚዎች (*${result.totalUsers}* ተጠቃሚዎች፣ የተቀየሩት *${result.updatedCount}*) ፖይንት ወደ *${result.setPoints} pts* ተስተካክሏል።\n\n${home.text}`
        : `✅ Updated *${result.updatedCount}* of *${result.totalUsers}* users to *${result.setPoints} pts*.\n\n${home.text}`;
    await sendTelegramMessage(chatId, msg, home.replyMarkup);
    return;
  }

  if (isAdmin && text.startsWith('/setstarter ')) {
    const val = Math.floor(Number(text.split(/\s+/)[1]));
    if (!Number.isFinite(val) || val < 0 || val > 1000) {
      await sendTelegramMessage(chatId, 'Usage: `/setstarter 1` (0 to 1000)', getMainReplyKeyboard(user.language, chatId));
      return;
    }
    const store = loadStore();
    store.settings.starterPoints = val;
    saveStore(store);
    await sendTelegramMessage(
      chatId,
      `✅ New users will now start with *${val} point${val === 1 ? '' : 's'}*.`,
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (isAdmin && text.startsWith('/setcontact ')) {
    const contact = text.slice('/setcontact '.length).trim().slice(0, 120);
    const store = loadStore();
    store.settings.adminContact = contact;
    saveStore(store);
    await sendTelegramMessage(
      chatId,
      `✅ Admin contact updated to: *${safeMdText(contact || 'Not set')}*`,
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (isAdmin && (text === '/addbalance' || text.startsWith('/addbalance '))) {
    const code = text.slice('/addbalance'.length).trim();
    if (!code) {
      awaitingAdminInput.set(chatId, { mode: 'api_balance' });
      await sendTelegramMessage(
        chatId,
        user.language === 'am'
          ? '💰 ከFayda API አቅራቢው የተላከልዎትን **ኮድ ወይም ሊንክ** ይላኩ። ለመሰረዝ `/cancel` ይጫኑ።'
          : '💰 Send the **code or link** from your Fayda API provider. Send `/cancel` to abort.',
        { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'adm_home' }]] }
      );
      return;
    }
    try {
      const result = await redeemFaydaApiBalanceCode(code);
      const reply = [
        `✅ *${safeMdText(result.message)}*`,
        ...(result.balanceSummary ? [`💰 *API Balance:* \`${result.balanceSummary}\``] : []),
      ].join('\n');
      await sendTelegramMessage(chatId, reply, {
        inline_keyboard: [[{ text: '⬅️ Back to Admin', callback_data: 'adm_home' }]],
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Could not add API balance.';
      await sendTelegramMessage(chatId, `❌ ${safeMdText(errMsg)}`, {
        inline_keyboard: [[{ text: '⬅️ Back to Admin', callback_data: 'adm_home' }]],
      });
    }
    return;
  }

  // Sending a valid 16-digit FAN ALWAYS takes priority and triggers OTP immediately regardless of active menu/mode
  const directFanCheck = validateFanOrFin(text);
  if (directFanCheck.valid) {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    awaitingAdminInput.delete(chatId);
    await runFanOtpRequest(chatId, directFanCheck.digits, user.language, userMeta);
    return;
  }

  // Handle interactive Admin Add / Remove / AddUser / News broadcast inputs
  if (isAdmin && awaitingAdminInput.has(chatId)) {
    const isMenuTap =
      text.includes('My Points') ||
      text.includes('ፖይንቴ') ||
      text.includes('Buy Points') ||
      text.includes('ፖይንት ይግዙ') ||
      text.includes('Forgot FAN') ||
      text.includes('ረሳሁ') ||
      text.includes('Language') ||
      text.includes('ቋንቋ') ||
      text.includes('Help') ||
      text.includes('እገዛ') ||
      text.includes('My ID') ||
      text.includes('የእኔ ID') ||
      text.includes('Get Fayda PDF') ||
      text.includes('Fayda PDF አውርድ') ||
      text.includes('Downloaded IDs') ||
      text.includes('የተወረዱ IDs') ||
      text.startsWith('/');
    if (!isMenuTap) {
      const pending = awaitingAdminInput.get(chatId)!;
      if (pending.mode === 'news') {
        awaitingAdminInput.delete(chatId);
        const result = await broadcastNewsToUsers({ text });
        const summary =
          result.totalTargets === 0
            ? user.language === 'am'
              ? '⚠️ ገና የተመዘገቡ ተጠቃሚዎች የሉም። በመጀመሪያ ተጠቃሚ በUser ID ይጨምሩ።'
              : '⚠️ No registered users to broadcast to yet. Add users by ID first.'
            : user.language === 'am'
              ? `✅ *ኒውስ ተልኳል!*\n• የተላከላቸው: *${result.sentCount}/${result.totalTargets}* ተጠቃሚዎች${result.failedCount ? `\n• ያልተሳካ: *${result.failedCount}*` : ''}`
              : `✅ *News Broadcast Sent!*\n• Delivered: *${result.sentCount}/${result.totalTargets}* users${result.failedCount ? `\n• Failed: *${result.failedCount}*` : ''}`;
        const home = buildAdminHomePayload(user.language);
        await sendTelegramMessage(chatId, summary, home.replyMarkup);
        return;
      }

      if (pending.mode === 'api_balance') {
        awaitingAdminInput.delete(chatId);
        try {
          const result = await redeemFaydaApiBalanceCode(text);
          const reply = [
            `✅ *${safeMdText(result.message)}*`,
            ...(result.balanceSummary ? [`💰 *API Balance:* \`${result.balanceSummary}\``] : []),
          ].join('\n');
          await sendTelegramMessage(chatId, reply, {
            inline_keyboard: [[{ text: '⬅️ Back to Admin', callback_data: 'adm_home' }]],
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Could not add API balance.';
          await sendTelegramMessage(chatId, `❌ ${safeMdText(errMsg)}`, {
            inline_keyboard: [
              [{ text: '🔁 Try Again', callback_data: 'admin_add_api_balance' }],
              [{ text: '⬅️ Back to Admin', callback_data: 'adm_home' }],
            ],
          });
        }
        return;
      }

      if (pending.mode === 'adduser') {
        const parts = text.split(/\s+/);
        const targetChatId = parts[0] || '';
        const amount = parts[1] !== undefined ? Math.floor(Number(parts[1])) : 0;
        if (!/^-?\d{5,20}$/.test(targetChatId) || !Number.isFinite(amount) || amount < 0 || amount > 10000) {
          await sendTelegramMessage(
            chatId,
            user.language === 'am'
              ? '❌ ፎርማት: `CHAT_ID` ወይም `CHAT_ID ፖይንት` (ለምሳሌ `123456789 5`)። ለመሰረዝ `/cancel` ይላኩ።'
              : '❌ Format: `CHAT_ID` or `CHAT_ID POINTS` (e.g. `123456789 5`), or send `/cancel`.',
            getMainReplyKeyboard(user.language, chatId)
          );
          return;
        }
        awaitingAdminInput.delete(chatId);
        const { user: added, created, notified } = await addOrRegisterUserAndNotify(targetChatId, amount);
        const note = created
          ? `✅ *Registered* *${safeMdText(added.displayName)}* (\`${targetChatId}\`) with *${added.points} pts*${notified ? ' · User notified' : ''}`
          : amount > 0
            ? `✅ *Added +${amount} pts* to *${safeMdText(added.displayName)}* (now *${added.points}* left)${notified ? ' · User notified' : ''}`
            : `ℹ️ *${safeMdText(added.displayName)}* (\`${targetChatId}\`) is already registered (*${added.points}* pts).`;
        const view = buildAdminUserDetailPayload(user.language, targetChatId, note);
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      const cancelMarkup = {
        inline_keyboard: [[{ text: user.language === 'am' ? '❌ ሰርዝ' : '❌ Cancel', callback_data: 'adm_home' }]],
      };
      const backToAdminMarkup = {
        inline_keyboard: [[{ text: user.language === 'am' ? '⬅️ ወደ አድሚን ዳሽቦርድ' : '⬅️ Back to Admin', callback_data: 'adm_home' }]],
      };

      if (pending.targetChatId) {
        const amount = Math.floor(Number(text));
        if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
          await sendTelegramMessage(
            chatId,
            user.language === 'am'
              ? '❌ ትክክለኛ ቁጥር ያስገቡ (1–10000)።'
              : '❌ Enter a valid number (1–10000).',
            cancelMarkup
          );
          return;
        }
        awaitingAdminInput.delete(chatId);
        const signed = pending.mode === 'add' ? amount : -amount;
        const { user: updated, delta, notified } = await applyAdminPointsChange(pending.targetChatId, {
          deltaPoints: signed,
        });
        const confirmText =
          pending.mode === 'add'
            ? user.language === 'am'
              ? `✅ *+${delta} ፖይንት ተጨምሯል*\n\n👤 *${safeMdText(updated.displayName)}* (\`${pending.targetChatId}\`)\n⭐ አዲስ ቀሪ: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)${notified ? '\n📩 ለተጠቃሚው ተልኳል' : ''}`
              : `✅ *Added +${delta} pt${delta === 1 ? '' : 's'}*\n\n👤 *${safeMdText(updated.displayName)}* (\`${pending.targetChatId}\`)\n⭐ New Balance: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)${notified ? '\n📩 User notified' : ''}`
            : user.language === 'am'
              ? `✅ *${Math.abs(delta)} ፖይንት ተቀንሷል*\n\n👤 *${safeMdText(updated.displayName)}* (\`${pending.targetChatId}\`)\n⭐ አዲስ ቀሪ: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)`
              : `✅ *Removed ${Math.abs(delta)} pt${Math.abs(delta) === 1 ? '' : 's'}*\n\n👤 *${safeMdText(updated.displayName)}* (\`${pending.targetChatId}\`)\n⭐ New Balance: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)`;
        await sendTelegramMessage(chatId, confirmText, backToAdminMarkup);
        return;
      }

      const parts = text.split(/\s+/);
      const targetChatId = parts[0] || '';
      if (!/^-?\d{5,20}$/.test(targetChatId)) {
        await sendTelegramMessage(
          chatId,
          user.language === 'am'
            ? '❌ ትክክለኛ Chat ID ያስገቡ (ለምሳሌ `123456789`)።'
            : '❌ Enter a valid Chat ID (e.g. `123456789`).',
          cancelMarkup
        );
        return;
      }

      // Single Chat ID entered -> immediately ask for the number of points
      if (parts.length === 1) {
        const existing = loadStore().users[targetChatId];
        awaitingAdminInput.set(chatId, { mode: pending.mode, targetChatId });
        const targetLabel = existing
          ? `*${safeMdText(existing.displayName)}* (\`${targetChatId}\` · ${existing.points} pts)`
          : `\`${targetChatId}\``;
        const askAmount =
          pending.mode === 'add'
            ? user.language === 'am'
              ? `➕ ${targetLabel}\n\nስንት ፖይንት ይጨመር? (ለምሳሌ \`5\`)`
              : `➕ ${targetLabel}\n\nHow many points to add? (e.g. \`5\`)`
            : user.language === 'am'
              ? `➖ ${targetLabel}\n\nስንት ፖይንት ይቀነስ? (ለምሳሌ \`2\`)`
              : `➖ ${targetLabel}\n\nHow many points to remove? (e.g. \`2\`)`;
        await sendTelegramMessage(chatId, askAmount, cancelMarkup);
        return;
      }

      // Two tokens: CHAT_ID AMOUNT -> apply immediately
      const amount = Math.floor(Number(parts[1]));
      if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
        await sendTelegramMessage(
          chatId,
          user.language === 'am'
            ? '❌ ትክክለኛ ቁጥር ያስገቡ (1–10000) ወይም Chat ID ብቻ ይላኩ።'
            : '❌ Enter a valid amount (1–10000) or send just the Chat ID.',
          cancelMarkup
        );
        return;
      }
      awaitingAdminInput.delete(chatId);
      const signed = pending.mode === 'add' ? amount : -amount;
      const { user: updated, delta, notified } = await applyAdminPointsChange(targetChatId, {
        deltaPoints: signed,
      });
      const confirmText =
        pending.mode === 'add'
          ? user.language === 'am'
            ? `✅ *+${delta} ፖይንት ተጨምሯል*\n\n👤 *${safeMdText(updated.displayName)}* (\`${targetChatId}\`)\n⭐ አዲስ ቀሪ: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)${notified ? '\n📩 ለተጠቃሚው ተልኳል' : ''}`
            : `✅ *Added +${delta} pt${delta === 1 ? '' : 's'}*\n\n👤 *${safeMdText(updated.displayName)}* (\`${targetChatId}\`)\n⭐ New Balance: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)${notified ? '\n📩 User notified' : ''}`
          : user.language === 'am'
            ? `✅ *${Math.abs(delta)} ፖይንት ተቀንሷል*\n\n👤 *${safeMdText(updated.displayName)}* (\`${targetChatId}\`)\n⭐ አዲስ ቀሪ: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)`
            : `✅ *Removed ${Math.abs(delta)} pt${Math.abs(delta) === 1 ? '' : 's'}*\n\n👤 *${safeMdText(updated.displayName)}* (\`${targetChatId}\`)\n⭐ New Balance: *${updated.points} pts* (${updated.balanceEtb ?? updated.points * 15} birr)`;
      await sendTelegramMessage(chatId, confirmText, backToAdminMarkup);
      return;
    }
    awaitingAdminInput.delete(chatId);
  }

  if (text === '/id' || text.includes('My ID') || text.includes('የእኔ ID') || text.includes('መለያዬ')) {
    await sendTelegramMessage(
      chatId,
      user.language === 'am'
        ? `🆔 የእርስዎ User ID:\n\`${chatId}\``
        : `🆔 Your User ID is:\n\`${chatId}\``,
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (
    text.includes('My Points') ||
    text.includes('ፖይንቴ') ||
    text.includes('Pooyintii Koo') ||
    text.includes('Dashboard') ||
    text.includes('ዳሽቦርድ')
  ) {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    if (isAdmin && text.includes('አድሚን')) {
      const view = buildAdminHomePayload(user.language);
      await sendTelegramMessage(chatId, view.text, view.replyMarkup);
      return;
    }
    await sendTelegramMessage(chatId, formatAccountSummary(user), getUserDashboardInlineKeyboard(user.language));
    return;
  }

  if (text === '/balance') {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    if (!isAdmin) {
      await sendTelegramMessage(chatId, formatAccountSummary(user), getUserDashboardInlineKeyboard(user.language));
      return;
    }
    try {
      const bal = await fetchFaydaApiBalance();
      await sendTelegramMessage(
        chatId,
        `💰 *Fayda API Balance*\n• \`${bal.summary}\``,
        getMainReplyKeyboard(user.language, chatId)
      );
    } catch (err) {
      const msgText = err instanceof Error ? err.message : 'Unable to fetch API balance.';
      await sendTelegramMessage(chatId, `❌ ${msgText}`, getMainReplyKeyboard(user.language, chatId));
    }
    return;
  }

  if (text.includes('Forgot FAN') || text.includes('ረሳሁ') || text.includes('FAN Dagadhe') || text === '/forgot') {
    awaitingPhoneForForgotChats.add(chatId);
    awaitingPaymentProofChats.delete(chatId);
    await sendTelegramMessage(
      chatId,
      user.language === 'am'
        ? '🔎 *FAN ረሳሁ*\n\nየተመዘገቡበትን ስልክ ቁጥር ብቻ ይላኩ (ለምሳሌ፡ `0911223344` ወይም `0711223344`)።\nወይም 16-አሃዝ *FAN* ቁጥርዎን ካለዎት በቀጥታ ይላኩ።'
        : user.language === 'om'
          ? '🔎 *FAN Dagadhe*\n\nLakkoofsa bilbilaa galmaaʼe ergaa (fakkeenyaaf: `0911223344` ykn `0711223344`), ykn *FAN* dijiitii 16 kallattiin ergaa.'
          : '🔎 *Forgot FAN*\n\nSend your registered Ethiopian phone number (e.g. `0911223344` or `0711223344`), or send your 16-digit *FAN* directly anytime.',
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (
    text === '🇬🇧 English' ||
    text === '🇪🇹 አማርኛ (Amharic)' ||
    text === '🇪🇹 Afaan Oromoo (Oromic)'
  ) {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    const store = loadStore();
    const targetUser = getOrCreateUser(chatId);
    const nextLang: BotLanguage =
      text.includes('አማርኛ') || text.includes('Amharic')
        ? 'am'
        : text.includes('Oromoo') || text.includes('Oromic')
          ? 'om'
          : 'en';
    targetUser.language = nextLang;
    targetUser.updatedAt = new Date().toISOString();
    store.users[chatId] = targetUser;
    saveStore(store);

    const confirmMsg =
      nextLang === 'am'
        ? '🌐 ቋንቋ ወደ *አማርኛ* ተቀይሯል።'
        : nextLang === 'om'
          ? '🌐 Afaan gara *Afaan Oromootti* jijjiirameera.'
          : '🌐 Language switched to *English*.';
    await sendTelegramMessage(chatId, confirmMsg, getMainReplyKeyboard(nextLang, chatId));
    return;
  }

  if (text.includes('Language') || text.includes('ቋንቋ') || text.includes('Afaan') || text === '/language') {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    await sendTelegramMessage(chatId, buildSelectLanguageText(user.language), getLanguageReplyKeyboard());
    return;
  }

  if (
    text === '/buy' ||
    text.includes('Buy Points') ||
    text.includes('ፖይንት ይግዙ') ||
    text.includes('Pooyintii Biti') ||
    text.includes('Request Points') ||
    text.includes('ፖይንት ጠይቅ')
  ) {
    awaitingPhoneForForgotChats.delete(chatId);
    await handlePointsRequest(chatId, user);
    return;
  }

  if (text.includes('Help') || text.includes('እገዛ') || text.includes('Gargaarsa') || text === '/help') {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    await sendTelegramMessage(chatId, buildHelpText(user.language), getMainReplyKeyboard(user.language, chatId));
    return;
  }

  if (
    text.includes('Get Fayda PDF') ||
    text.includes('Fayda PDF አውርድ') ||
    text.includes('Fayda PDF Buufadhu') ||
    text.includes('Send FAN') ||
    text.includes('PDF 1')
  ) {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    await sendTelegramMessage(
      chatId,
      user.language === 'am'
        ? '🪪 እባክዎ ባለ *16-አሃዝ FAN* ቁጥርዎን ይላኩ።'
        : user.language === 'om'
          ? '🪪 Maaloo lakkoofsa *FAN* dijiitii 16 keessan ergaa.'
          : '🪪 Please send your *16-digit FAN* number.',
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (
    text.includes('Downloaded IDs') ||
    text.includes('የተወረዱ IDs') ||
    text.includes('ID Buufaman') ||
    text.includes('Scan Verified') ||
    text.includes('የተረጋገጠ')
  ) {
    awaitingPhoneForForgotChats.delete(chatId);
    awaitingPaymentProofChats.delete(chatId);
    await sendTelegramMessage(
      chatId,
      user.verifiedFans.length > 0
        ? user.language === 'am'
          ? `✅ ቀድሞ ያወረዷቸው IDs (ድጋሚ ውርድ ነፃ):\n${user.verifiedFans.map(maskFan).join('\n')}`
          : user.language === 'om'
            ? `✅ ID dursee buufaman (irra deebiʼanii buusuun bilisa):\n${user.verifiedFans.map(maskFan).join('\n')}`
            : `✅ Verified IDs in your account (free re-download):\n${user.verifiedFans.map(maskFan).join('\n')}`
        : user.language === 'am'
          ? 'ℹ️ እስካሁን የተወረደ ID የለም። ለመጀመር 16-አሃዝ FAN ይላኩ።'
          : user.language === 'om'
            ? 'ℹ️ Hanga ammaatti ID buufame hin jiru. Jalqabuuf FAN dijiitii 16 ergaa.'
            : 'ℹ️ No verified FAN records yet. Send a 16-digit FAN to begin.',
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  // Handle phone number for Forgot FAN / FIN recovery flow
  if (awaitingPhoneForForgotChats.has(chatId) || /^(\+?251|0)[79]\d{8}$/.test(text.replace(/[\s()-]/g, ''))) {
    const phoneCheck = validateEthiopianPhone(text);
    if (phoneCheck.valid) {
      awaitingPhoneForForgotChats.delete(chatId);
      const res = await handleForgotFanByPhone(chatId, text, userMeta);
      await sendTelegramMessage(chatId, res.message, getMainReplyKeyboard(user.language, chatId));
      return;
    }
    if (awaitingPhoneForForgotChats.has(chatId) && !validateFanOrFin(text).valid) {
      await sendTelegramMessage(
        chatId,
        user.language === 'am'
          ? '❌ ትክክለኛ የስልክ ቁጥር ያስገቡ (ለምሳሌ `0911223344`) ወይም `/menu` ይጫኑ።'
          : '❌ Enter a valid phone number (e.g. `0911223344`) or send `/menu` to cancel.',
        getMainReplyKeyboard(user.language, chatId)
      );
      return;
    }
    awaitingPhoneForForgotChats.delete(chatId);
  }

  // Forward Telebirr 127 SMS text or receipt link when user is in Buy Points mode
  if (!isAdmin && awaitingPaymentProofChats.has(chatId) && !/^\d{4,30}$/.test(text.replace(/[\s-]+/g, ''))) {
    await handlePaymentTextProofSubmission(chatId, user, text);
    return;
  }

  // Check if text is a numeric OTP (4-8 digits, allowing pasted spaces like "123 456") — verify first, allow retries
  const compactOtp = text.replace(/\s+/g, '');
  if (/^\d{4,8}$/.test(compactOtp)) {
    if (inFlightFanOtpChats.has(chatId)) {
      return;
    }
    inFlightFanOtpChats.add(chatId);
    try {
      sendTelegramChatActionBackground(chatId, 'typing');
      const [statusMsgId, res] = await Promise.all([
        sendTelegramMessage(
          chatId,
          user.language === 'am' ? '⏳ OTP በማረጋገጥ ላይ...' : '⏳ Verifying OTP...'
        ).catch(() => null),
        verifyOtpAndCreatePdf(chatId, compactOtp),
      ]);

      if (!res.ok || !res.record || !res.pdfBuffer) {
        const retryKeyboard =
          res.canRetryOtp || user.lastFan
            ? {
                inline_keyboard: [
                  [
                    { text: '🔄 Resend OTP', callback_data: 'resend_otp' },
                    { text: '❌ Cancel', callback_data: 'cancel_otp' },
                  ],
                ],
              }
            : undefined;
        if (
          statusMsgId &&
          (await editTelegramMessageText(chatId, statusMsgId, res.messages[0], retryKeyboard))
        ) {
          return;
        }
        await sendTelegramMessage(
          chatId,
          res.messages[0],
          retryKeyboard || getMainReplyKeyboard(user.language, chatId)
        );
        return;
      }

      // Send PDF immediately without extra intermediate message round-trip delays
      sendTelegramChatActionBackground(chatId, 'upload_document');
      deleteTelegramMessageBackground(chatId, statusMsgId);

      await sendTelegramDocument(
        chatId,
        res.pdfBuffer,
        res.record.fileName,
        res.messages[0],
        getMainReplyKeyboard(user.language, chatId)
      );
    } finally {
      inFlightFanOtpChats.delete(chatId);
    }
    return;
  }

  // Fallback check if text is a 16-digit FAN — fire OTP API immediately
  const fanCheck = validateFanOrFin(text);
  if (fanCheck.valid) {
    await runFanOtpRequest(chatId, fanCheck.digits, user.language, userMeta);
    return;
  }

  // Wrong-length or mistyped FAN number — respond instantly without calling upstream API
  const compactDigits = text.replace(/[\s-]+/g, '');
  if (/^\d{9,30}$/.test(compactDigits)) {
    await sendTelegramMessage(
      chatId,
      INVALID_FAN_OTP_ERROR_TEXT,
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  await sendTelegramMessage(
    chatId,
    user.language === 'am'
      ? '🪪 ለመጀመር 16-አሃዝ *FAN* ቁጥርዎን ይላኩ ወይም `/menu` ይጫኑ።'
      : '🪪 Send your 16-digit *FAN* number to request an OTP, or tap /menu.',
    getMainReplyKeyboard(user.language, chatId)
  );
}

async function pollLoop(): Promise<void> {
  if (!pollingActive || !isTelegramConfigured()) {
    return;
  }
  try {
    const updates = await telegramRequest<TelegramUpdate[]>('getUpdates', {
      offset: lastUpdateOffset,
      timeout: 20,
      allowed_updates: ['message', 'callback_query'],
    });
    for (const upd of updates) {
      lastUpdateOffset = Math.max(lastUpdateOffset, upd.update_id + 1);
      // Dispatch updates concurrently so a slow upstream call never blocks other chats
      void handleTelegramUpdate(upd)
        .then(() => {
          lastPollingError = null;
        })
        .catch((err) => {
          lastPollingError = err instanceof Error ? err.message : 'Update processing error';
        });
    }
  } catch (err) {
    lastPollingError = err instanceof Error ? err.message : 'Polling connection error';
    await new Promise((r) => setTimeout(r, 2000));
  }

  if (pollingActive) {
    pollingTimer = setTimeout(() => {
      void pollLoop();
    }, 0);
  }
}

export async function configureTelegramWebhook(
  webhookUrl: string,
  secretToken?: string
): Promise<{ ok: boolean; error?: string }> {
  if (!isTelegramConfigured()) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured.' };
  }
  stopTelegramPolling();
  await fetchBotIdentity();
  try {
    const payload: Record<string, unknown> = {
      url: webhookUrl,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false,
    };
    if (secretToken && secretToken.trim()) {
      payload.secret_token = secretToken.trim();
    }
    await telegramRequest('setWebhook', payload);
    lastPollingError = null;
    console.info(`[telegram] Webhook configured: ${webhookUrl}`);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'setWebhook failed';
    lastPollingError = msg;
    console.warn(`[telegram] Failed to set webhook (${webhookUrl}):`, msg);
    return { ok: false, error: msg };
  }
}

export async function startTelegramPolling(): Promise<{ started: boolean; error?: string }> {
  if (!isTelegramConfigured()) {
    return { started: false, error: 'TELEGRAM_BOT_TOKEN is not configured in server Secrets.' };
  }
  if (pollingActive) {
    return { started: true };
  }
  await fetchBotIdentity();
  try {
    await telegramRequest('deleteWebhook', { drop_pending_updates: false });
  } catch {
    // Continue polling attempt even if webhook deletion is unnecessary
  }
  pollingActive = true;
  lastPollingError = null;
  void pollLoop();
  return { started: true };
}

export function stopTelegramPolling(): void {
  pollingActive = false;
  if (pollingTimer) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }
}
