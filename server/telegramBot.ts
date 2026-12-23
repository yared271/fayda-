import crypto from 'node:crypto';
import {
  createFaydaSession,
  fetchFaydaApiBalance,
  getFaydaConfigStatus,
  isForgotFanApiConfigured,
  requestForgotFanByPhone,
  validateEthiopianPhone,
  validateFanOrFin,
  verifyFaydaSessionAndDownloadPdf,
} from './faydaAdapter.ts';
import {
  createPointRequest,
  getOrCreateUser,
  isAdminChatId,
  loadStore,
  maskFan,
  saveStore,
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

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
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
type PendingAdminInput = {
  mode: 'add' | 'remove';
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
    adminChatConfigured: Boolean(process.env.TELEGRAM_ADMIN_CHAT_ID?.trim()),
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

function isAdminTelegramChat(chatId: string): boolean {
  return isAdminChatId(chatId);
}

function safeMdText(value: string): string {
  return value.replace(/[`*_[\]]/g, '').trim() || 'User';
}

function getMainReplyKeyboard(lang: BotLanguage, chatId?: string): Record<string, unknown> {
  const isAdmin = chatId ? isAdminTelegramChat(chatId) : false;
  const rows: Array<Array<{ text: string }>> = [
    [{ text: lang === 'am' ? '🪪 Fayda PDF አውርድ' : '🪪 Get Fayda PDF' }],
    [
      { text: lang === 'am' ? '🔎 FAN / FIN ረሳሁ' : '🔎 Forgot FAN / FIN' },
      { text: lang === 'am' ? '⭐ ፖይንቴ' : '⭐ My Points' },
    ],
    [
      { text: lang === 'am' ? '➕ ፖይንት ጠይቅ' : '➕ Request Points' },
      { text: lang === 'am' ? '✅ የተወረዱ IDs' : '✅ Downloaded IDs' },
    ],
    [
      { text: lang === 'am' ? '🌐 ቋንቋ' : '🌐 Language' },
      { text: lang === 'am' ? '❓ እገዛ' : '❓ Help' },
    ],
  ];
  if (isAdmin) {
    rows.push([{ text: lang === 'am' ? '🛠 አድሚን ዳሽቦርድ' : '🛠 Admin Panel' }]);
  }
  return {
    keyboard: rows,
    resize_keyboard: true,
    is_persistent: true,
  };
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

function buildAdminHomePayload(lang: BotLanguage): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const tgUsers = getAllTelegramUsers();
  const outOfPoints = tgUsers.filter((u) => !isAdminChatId(u.chatId) && u.points <= 0).length;
  const activeWithPoints = tgUsers.filter((u) => isAdminChatId(u.chatId) || u.points > 0).length;
  const pendingCount = store.pointRequests.filter((r) => r.status === 'pending').length;
  const totalPoints = tgUsers.reduce((sum, u) => sum + (isAdminChatId(u.chatId) ? 0 : u.points), 0);
  const totalPointsUsed = tgUsers.reduce((sum, u) => sum + u.verifiedFans.length, 0);
  const contact = store.settings.adminContact.trim() || (lang === 'am' ? 'አልተሞላም' : 'Not set');

  const text =
    lang === 'am'
      ? [
          '🛠 *የአድሚን ዳሽቦርድ (ለእርስዎ ብቻ)*',
          '',
          `👥 ጠቅላላ ተጠቃሚዎች: *${tgUsers.length}*`,
          `✅ ፖይንት ያላቸው: *${activeWithPoints}*`,
          `🚫 ፖይንት ያለቀባቸው (0): *${outOfPoints}*`,
          `📩 በመጠባበቅ ላይ ያሉ ጥያቄዎች: *${pendingCount}*`,
          `⭐ በተጠቃሚዎች እጅ ያለ (ቀሪ): *${totalPoints} ፖይንት*`,
          `📊 የተጠቀሙት (Paid IDs): *${totalPointsUsed} ፖይንት*`,
          `📄 ጠቅላላ የተላኩ PDFs: *${store.pdfRecords.length}*`,
          '',
          `🎁 አዲስ ተጠቃሚ ቦነስ: *${store.settings.starterPoints} ፖይንት*`,
          `📞 የአድሚን መገናኛ: *${safeMdText(contact)}*`,
          '',
          '*ፈጣን ትዕዛዞች:*',
          '• `/addpoints CHAT_ID 5` — ፖይንት ለመጨመር',
          '• `/removepoints CHAT_ID 2` — ፖይንት ለመቀነስ',
          '• `/setpoints CHAT_ID 0` — ትክክለኛ ፖይንት ለመስጠት',
          '• `/user CHAT_ID` — የአንድ ተጠቃሚ ዝርዝር',
          '• `/setstarter 2` · `/setcontact @username`',
        ].join('\n')
      : [
          '🛠 *Admin Dashboard (Owner Only)*',
          '',
          `👥 Total Telegram Users: *${tgUsers.length}*`,
          `✅ With Points: *${activeWithPoints}*`,
          `🚫 Out of Points (0): *${outOfPoints}*`,
          `📩 Pending Requests: *${pendingCount}*`,
          `⭐ Total Points Left: *${totalPoints} pts*`,
          `📊 Total Points Used: *${totalPointsUsed} pts*`,
          `📄 PDFs Delivered: *${store.pdfRecords.length}*`,
          '',
          `🎁 New User Starter: *${store.settings.starterPoints} pts*`,
          `📞 Admin Contact: *${safeMdText(contact)}*`,
          '',
          '*Quick Commands:*',
          '• `/addpoints CHAT_ID 5` — add points',
          '• `/removepoints CHAT_ID 2` — remove points',
          '• `/setpoints CHAT_ID 0` — set exact points',
          '• `/user CHAT_ID` — inspect user card',
          '• `/setstarter 2` · `/setcontact @username`',
        ].join('\n');

  const replyMarkup = {
    inline_keyboard: [
      [
        { text: lang === 'am' ? '➕ ፖይንት ጨምር' : '➕ Add Points', callback_data: 'adm_padd:0' },
        { text: lang === 'am' ? '➖ ፖይንት ቀንስ' : '➖ Remove Points', callback_data: 'adm_prem:0' },
      ],
      [
        { text: lang === 'am' ? `👥 ሁሉም ተጠቃሚዎች (${tgUsers.length})` : `👥 All Users (${tgUsers.length})`, callback_data: 'adm_users:0' },
        { text: lang === 'am' ? `🚫 0 ፖይንት (${outOfPoints})` : `🚫 0 Points (${outOfPoints})`, callback_data: 'adm_zero:0' },
      ],
      [
        { text: lang === 'am' ? `📩 ጥያቄዎች (${pendingCount})` : `📩 Requests (${pendingCount})`, callback_data: 'admin_requests' },
        { text: lang === 'am' ? '💰 API ሂሳብ' : '💰 API Balance', callback_data: 'admin_balance' },
      ],
      [{ text: lang === 'am' ? '🔄 አድስ (Refresh)' : '🔄 Refresh', callback_data: 'adm_home' }],
    ],
  };

  return { text, replyMarkup };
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

  const replyMarkup = {
    inline_keyboard: [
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
      [
        { text: lang === 'am' ? '👥 ሁሉም ተጠቃሚዎች' : '👥 All Users', callback_data: 'adm_users:0' },
        { text: lang === 'am' ? '⬅️ አድሚን' : '⬅️ Admin', callback_data: 'adm_home' },
      ],
    ],
  };

  return { text: lines.join('\n'), replyMarkup };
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

function buildAdminRequestsPayload(lang: BotLanguage): { text: string; replyMarkup: Record<string, unknown> } {
  const store = loadStore();
  const pending = store.pointRequests.filter((r) => r.status === 'pending').slice(0, 6);
  const lines = [
    lang === 'am'
      ? `📩 *በመጠባበቅ ላይ ያሉ የፖይንት ጥያቄዎች* (${pending.length})`
      : `📩 *Pending Point Requests* (${pending.length})`,
    '',
  ];
  const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [];

  if (pending.length === 0) {
    lines.push(lang === 'am' ? 'በአሁኑ ጊዜ ምንም አዲስ ጥያቄ የለም።' : 'No pending point requests right now.');
  } else {
    pending.forEach((r, idx) => {
      const currentPts = store.users[r.chatId]?.points ?? 0;
      lines.push(
        `${idx + 1}. *${safeMdText(r.displayName)}* (@${safeMdText(r.username)})\n   ID: \`${r.chatId}\` · ቀሪ: *${currentPts}*`
      );
      inlineKeyboard.push([
        { text: `${safeMdText(r.displayName).slice(0, 10)} +2`, callback_data: `admin_req:${r.id}:2` },
        { text: '+5', callback_data: `admin_req:${r.id}:5` },
        { text: '+10', callback_data: `admin_req:${r.id}:10` },
        { text: '✖', callback_data: `admin_req_dismiss:${r.id}` },
      ]);
    });
  }

  inlineKeyboard.push([{ text: lang === 'am' ? '⬅️ ወደ አድሚን' : '⬅️ Back to Admin', callback_data: 'adm_home' }]);
  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: inlineKeyboard } };
}

async function applyAdminPointsChange(
  targetChatId: string,
  options: { deltaPoints?: number; setPoints?: number }
): Promise<{ user: BotUser; previousPoints: number; delta: number; notified: boolean }> {
  const store = loadStore();
  const targetUser = getOrCreateUser(targetChatId);
  const previousPoints = targetUser.points;
  const nextPoints =
    typeof options.setPoints === 'number'
      ? Math.max(0, Math.min(10000, Math.floor(options.setPoints)))
      : Math.max(0, Math.min(10000, previousPoints + Math.floor(options.deltaPoints || 0)));

  const delta = nextPoints - previousPoints;
  targetUser.points = nextPoints;
  targetUser.balanceEtb = targetUser.points * targetUser.pdfPriceEtb;
  targetUser.updatedAt = new Date().toISOString();
  saveStore(store);

  let notified = false;
  if (delta > 0 && /^-?\d{5,20}$/.test(targetChatId)) {
    try {
      await sendTelegramMessage(
        targetChatId,
        targetUser.language === 'am'
          ? `🎉 *+${delta} ፖይንት ተጨምሮልዎታል!*\nቀሪ ፖይንት: *${targetUser.points}*\n\nለመቀጠል 16-አሃዝ FAN ወይም 12-አሃዝ FIN ቁጥርዎን ይላኩ።`
          : `🎉 *+${delta} point${delta === 1 ? '' : 's'} added to your account!*\nBalance: *${targetUser.points} point${targetUser.points === 1 ? '' : 's'}*\n\nSend your 16-digit FAN or 12-digit FIN to continue.`,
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

function getAdminContactLine(lang: BotLanguage): string {
  const contact = loadStore().settings.adminContact.trim();
  if (!contact) {
    return lang === 'am'
      ? 'ፖይንት ለመጨመር እባክዎ ከታች ያለውን **ፖይንት ጠይቅ** ቁልፍ ይጫኑና አድሚኑን ያግኙ።'
      : 'Tap **Request Points** below to contact the admin and add more points.';
  }
  return lang === 'am'
    ? `ፖይንት ለመጨመር አድሚኑን ያግኙ: *${contact}*`
    : `Contact the admin to add points: *${contact}*`;
}

export function formatAccountSummary(user: BotUser): string {
  const isAdmin = isAdminChatId(user.chatId);
  if (isAdmin) {
    if (user.language === 'am') {
      return [
        '👑 *የአድሚን መለያ እና ፖይንት*',
        '',
        '• ቀሪ ፖይንት: *♾️ Unlimited (Admin)*',
        `• የተወረዱ PDF: *${user.downloadsUsed}*`,
        `• Chat ID: \`${user.chatId}\``,
        '',
        '📌 *አድሚን ስለሆኑ ያለ ገደብ (Unlimited) PDF ማውረድ ይችላሉ*',
        '🪪 ለመጀመር 16-አሃዝ *FAN* ወይም 12-አሃዝ *FIN* ቁጥርዎን ይላኩ።',
      ].join('\n');
    }
    return [
      '👑 *Admin Account & Points*',
      '',
      '• Available points: *♾️ Unlimited (Admin)*',
      `• PDFs downloaded: *${user.downloadsUsed}*`,
      `• Chat ID: \`${user.chatId}\``,
      '',
      '📌 *Owner account — unlimited PDFs with 0 point deduction*',
      '🪪 Send your 16-digit *FAN* or 12-digit *FIN* number to receive an OTP.',
    ].join('\n');
  }

  const contactHint = user.points <= 0 ? `\n\n${getAdminContactLine(user.language)}` : '';
  if (user.language === 'am') {
    return [
      '⭐ *የእኔ መለያ እና ፖይንት*',
      '',
      `• ቀሪ ፖይንት: *${user.points}*`,
      `• የተወረዱ PDF: *${user.downloadsUsed}*`,
      `• Chat ID: \`${user.chatId}\``,
      '',
      '📌 *1 ፖይንት = 1 አዲስ PDF* (ድጋሚ ውርድ ነፃ ነው)',
      '🪪 ለመቀጠል 16-አሃዝ *FAN* ወይም 12-አሃዝ *FIN* ቁጥርዎን ይላኩ።',
    ].join('\n') + contactHint;
  }
  return [
    '⭐ *My Account & Points*',
    '',
    `• Available points: *${user.points}*`,
    `• PDFs downloaded: *${user.downloadsUsed}*`,
    `• Chat ID: \`${user.chatId}\``,
    '',
    '📌 *1 Point = 1 new PDF* (Re-downloads are free)',
    '🪪 Send your 16-digit *FAN* or 12-digit *FIN* number to receive an OTP.',
  ].join('\n') + contactHint;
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
              `🔎 *FAN / FIN መልሶ ማግኛ* (\`${phoneCheck.normalized}\`)`,
              '',
              'አሁን የተገናኘው API ሰርቨር በስልክ ቁጥር ብቻ FAN/FIN የመላክ endpoint (`FAYDA_FORGOT_API_URL`) ስለሌለው ቦቱ በቀጥታ SMS መላክ አልቻለም።',
              '',
              '✅ *በኦፊሴላዊው Fayda መንገድ ለማግኘት:*',
              '1. `https://resident.fayda.et/` ይክፈቱ',
              '2. ወይም ወደ **9779** (Fayda Call Center) ይደውሉ',
              '3. የFAN/FIN ቁጥርዎን እንዳገኙ እዚህ ይላኩት እና PDFዎን ያውርዱ።',
            ].join('\n')
          : [
              `🔎 *Forgot FAN / FIN* (\`${phoneCheck.normalized}\`)`,
              '',
              'The currently connected API server does not expose a phone-only Forgot FAN/FIN endpoint yet (`FAYDA_FORGOT_API_URL` is not configured), so the bot cannot send a recovery SMS directly.',
              '',
              '✅ *Official Fayda recovery options:*',
              '1. Visit `https://resident.fayda.et/`',
              '2. Or call **9779** (Fayda Call Center)',
              '3. Once you have your FAN/FIN, send it here to download your PDF.',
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
    const msg = err instanceof Error ? err.message : 'Unable to send FAN/FIN recovery request.';
    return {
      ok: false,
      configured: true,
      message: `❌ ${msg}`,
    };
  }
}

export async function initiateFanOtpFlow(
  chatId: string,
  fanInput: string,
  meta?: { username?: string; displayName?: string }
): Promise<{
  ok: boolean;
  messages: string[];
  hasPendingOtp: boolean;
  outOfPoints?: boolean;
  sessionId?: string;
  maskedMobile?: string;
}> {
  const user = getOrCreateUser(chatId, meta);
  const validation = validateFanOrFin(fanInput);
  if (!validation.valid) {
    return {
      ok: false,
      hasPendingOtp: false,
      messages: [
        user.language === 'am'
          ? '❌ ትክክለኛ 16-አሃዝ FAN ወይም 12-አሃዝ FIN ቁጥር ያስገቡ (ለምሳሌ፡ 5237984754953425)።'
          : '❌ Please enter a valid 16-digit FAN or 12-digit FIN number (for example: 5237984754953425).',
      ],
    };
  }

  const fan = validation.digits;
  const isAdmin = isAdminChatId(chatId);
  const isRedownload = user.verifiedFans.includes(fan);
  if (!isAdmin && !isRedownload && user.points <= 0) {
    const contactLine = getAdminContactLine(user.language);
    return {
      ok: false,
      hasPendingOtp: false,
      outOfPoints: true,
      messages: [
        user.language === 'am'
          ? `⚠️ *ፖይንትዎ አልቋል (0 ፖይንት)*\n\nአዲስ PDF ለማውረድ ቢያንስ 1 ፖይንት ያስፈልጋል።\n${contactLine}\n\nየእርስዎ Chat ID: \`${chatId}\``
          : `⚠️ *You are out of points (0 points left)*\n\nEach new PDF requires 1 point.\n${contactLine}\n\nYour Chat ID: \`${chatId}\``,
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
  if (inFlightApiByChat.has(chatId) || now - lastAt < DUPLICATE_FAN_COOLDOWN_MS) {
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
    const msg = err instanceof Error ? err.message : 'Failed to request OTP from Fayda API.';
    return {
      ok: false,
      hasPendingOtp: false,
      messages: [`❌ ${msg}`],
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
          ? '⚠️ የነቃ የOTP ክፍለ ጊዜ የለም። በመጀመሪያ 16-አሃዝ FAN ወይም 12-አሃዝ FIN ይላኩ።'
          : '⚠️ No active OTP session. Please send your 16-digit FAN or 12-digit FIN first.',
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
    const { buffer, fileName, fullName } = await verifyFaydaSessionAndDownloadPdf(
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
    user.downloadsUsed += 1;
    user.updatedAt = new Date().toISOString();

    const record: PdfRecord = {
      id: recordId,
      chatId,
      fanMasked: maskFan(session.fan),
      fullName,
      fileName,
      fileSizeBytes: buffer.length,
      pointsDeducted,
      createdAt: new Date().toISOString(),
    };
    store.pdfRecords.unshift(record);
    if (store.pdfRecords.length > 100) {
      store.pdfRecords.length = 100;
    }
    saveStore(store);

    const lowBalanceNote =
      !isAdmin && !isRedownload && user.points === 0
        ? `\n${getAdminContactLine(user.language)}`
        : '';

    const doneMsg = isAdmin
      ? user.language === 'am'
        ? '✅ PDF ተልኳል! (አድሚን — ♾️ Unlimited ፖይንት · አልተቀነሰም)'
        : '✅ PDF sent! (Admin — ♾️ Unlimited points · 0 deducted)'
      : isRedownload
        ? user.language === 'am'
          ? `✅ PDF ተልኳል! (ድጋሚ ውርድ — ፖይንት አልተቀነሰም)\nቀሪ ፖይንት: *${user.points}*`
          : `✅ PDF sent! (Re-download — no points deducted)\nPoints left: *${user.points}*`
        : user.language === 'am'
          ? `✅ PDF ተልኳል! (1 ፖይንት ተቀንሷል · ቀሪ: *${user.points}*)${lowBalanceNote}`
          : `✅ PDF sent! (1 point deducted · *${user.points}* left)${lowBalanceNote}`;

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
  userMeta?: { username?: string; displayName?: string }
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
  if (Date.now() - lastAt < DUPLICATE_FAN_COOLDOWN_MS) {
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
      initiateFanOtpFlow(chatId, fan, userMeta),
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
                  text: lang === 'am' ? '📩 አድሚኑን አግኝ / ፖይንት ጠይቅ' : '📩 Contact Admin / Request Points',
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
  } finally {
    finished = true;
    clearInterval(typingInterval);
    inFlightFanOtpChats.delete(chatId);
  }
}

async function handlePointsRequest(chatId: string, user: BotUser): Promise<void> {
  const { request, isNew } = createPointRequest(user);
  const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim();
  if (adminChatId && adminChatId !== chatId && isNew) {
    try {
      await sendTelegramMessage(
        adminChatId,
        `📩 *New Points Request*\nUser: ${safeMdText(user.displayName)} (@${safeMdText(user.username)})\nChat ID: \`${chatId}\`\nCurrent points: *${user.points}*`,
        {
          inline_keyboard: [
            [
              { text: '+2 pts', callback_data: `admin_req:${request.id}:2` },
              { text: '+5 pts', callback_data: `admin_req:${request.id}:5` },
              { text: '+10 pts', callback_data: `admin_req:${request.id}:10` },
            ],
            [
              { text: '✖ Dismiss', callback_data: `admin_req_dismiss:${request.id}` },
              { text: '🛠 Admin Panel', callback_data: 'admin_home' },
            ],
          ],
        }
      );
    } catch {
      // Non-fatal if admin chat hasn't started the bot
    }
  }
  const contactLine = getAdminContactLine(user.language);
  await sendTelegramMessage(
    chatId,
    user.language === 'am'
      ? `📩 *የፖይንት ጥያቄዎ ለአድሚኑ ተልኳል!*\n• ቀሪ ፖይንት: *${user.points}*\n• Chat ID: \`${chatId}\`\n\n${contactLine}`
      : `📩 *Your points request has been sent to the admin!*\n• Current points: *${user.points}*\n• Chat ID: \`${chatId}\`\n\n${contactLine}`,
    getMainReplyKeyboard(user.language, chatId)
  );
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

      if (
        cbData.startsWith('admin_users:') ||
        cbData.startsWith('admin_zero:') ||
        cbData.startsWith('adm_users:') ||
        cbData.startsWith('adm_zero:') ||
        cbData.startsWith('adm_padd:') ||
        cbData.startsWith('adm_prem:')
      ) {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const mode: AdminListMode =
          cbData.startsWith('admin_zero:') || cbData.startsWith('adm_zero:')
            ? 'zero'
            : cbData.startsWith('adm_padd:')
              ? 'padd'
              : cbData.startsWith('adm_prem:')
                ? 'prem'
                : 'all';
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

      if (cbData === 'admin_requests') {
        awaitingAdminInput.delete(chatId);
        void telegramRequest('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
        const view = buildAdminRequestsPayload(user.language);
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
            { inline_keyboard: [[{ text: '⬅️ Back to Admin', callback_data: 'adm_home' }]] }
          );
        } catch (err) {
          const msgText = err instanceof Error ? err.message : 'Unable to fetch balance.';
          await sendTelegramMessage(chatId, `❌ ${msgText}`, getMainReplyKeyboard(user.language, chatId));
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

      if (cbData.startsWith('admin_req:')) {
        const [, reqId, rawAmt] = cbData.split(':');
        const addAmt = Math.floor(Number(rawAmt));
        const request = store.pointRequests.find((r) => r.id === reqId);
        if (!request || request.status !== 'pending' || !Number.isFinite(addAmt) || addAmt < 1 || addAmt > 1000) {
          await telegramRequest('answerCallbackQuery', {
            callback_query_id: cb.id,
            text: 'Already resolved',
          }).catch(() => {});
          return;
        }
        request.status = 'approved';
        request.pointsAdded = addAmt;
        request.resolvedAt = new Date().toISOString();
        saveStore(store);

        const { user: updated, notified } = await grantPointsAndNotify(request.chatId, addAmt);
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: `Approved +${addAmt} pts${notified ? ' · Notified' : ''}`,
        }).catch(() => {});
        const doneText = `✅ *Approved +${addAmt} pts* for *${safeMdText(updated.displayName)}* (\`${updated.chatId}\`)\nNew balance: *${updated.points} pts*`;
        if (cbMsgId) {
          await editTelegramMessageText(chatId, cbMsgId, doneText, {
            inline_keyboard: [
              [
                { text: '📩 Pending Requests', callback_data: 'admin_requests' },
                { text: '🛠 Admin Panel', callback_data: 'adm_home' },
              ],
            ],
          });
        }
        return;
      }

      if (cbData.startsWith('admin_req_dismiss:')) {
        const reqId = cbData.slice('admin_req_dismiss:'.length);
        const request = store.pointRequests.find((r) => r.id === reqId);
        if (request && request.status === 'pending') {
          request.status = 'dismissed';
          request.resolvedAt = new Date().toISOString();
          saveStore(store);
        }
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Dismissed',
        }).catch(() => {});
        const view = buildAdminRequestsPayload(user.language);
        if (cbMsgId) {
          await editTelegramMessageText(chatId, cbMsgId, view.text, view.replyMarkup);
        }
        return;
      }
      return;
    }

    if (cbData === 'request_points') {
      void telegramRequest('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: user.language === 'am' ? 'ጥያቄ ተልኳል' : 'Request sent',
      }).catch(() => {});
      await handlePointsRequest(chatId, user);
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
      await runFanOtpRequest(chatId, targetFan, user.language);
      return;
    }

    await telegramRequest('answerCallbackQuery', { callback_query_id: cb.id });
    return;
  }

  const msg = update.message;
  if (!msg || !msg.text) {
    return;
  }

  const chatId = String(msg.chat.id);
  const text = msg.text.trim();
  const userMeta = {
    username: msg.from?.username,
    displayName: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || undefined,
  };
  const user = getOrCreateUser(chatId, userMeta);
  const isAdmin = isAdminTelegramChat(chatId);

  if (text === '/cancel' && isAdmin && awaitingAdminInput.has(chatId)) {
    awaitingAdminInput.delete(chatId);
    const view = buildAdminHomePayload(user.language);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (text === '/start' || text === '/menu') {
    awaitingAdminInput.delete(chatId);
    await sendTelegramMessage(chatId, formatAccountSummary(user), getMainReplyKeyboard(user.language, chatId));
    return;
  }

  if (isAdmin && (text === '/admin' || text.includes('Admin Panel') || text.includes('አድሚን ዳሽቦርድ'))) {
    awaitingAdminInput.delete(chatId);
    const view = buildAdminHomePayload(user.language);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && text === '/users') {
    awaitingAdminInput.delete(chatId);
    const view = buildAdminUsersPayload(user.language, 'all', 0);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
    return;
  }

  if (isAdmin && text === '/requests') {
    awaitingAdminInput.delete(chatId);
    const view = buildAdminRequestsPayload(user.language);
    await sendTelegramMessage(chatId, view.text, view.replyMarkup);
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

  if (isAdmin && text.startsWith('/setstarter ')) {
    const val = Math.floor(Number(text.split(/\s+/)[1]));
    if (!Number.isFinite(val) || val < 0 || val > 1000) {
      await sendTelegramMessage(chatId, 'Usage: `/setstarter 2` (0 to 1000)', getMainReplyKeyboard(user.language, chatId));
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

  // Handle interactive Admin Add / Remove custom amount or manual CHAT_ID entry
  if (isAdmin && awaitingAdminInput.has(chatId)) {
    const isMenuTap =
      text.includes('My Points') ||
      text.includes('ፖይንቴ') ||
      text.includes('Forgot FAN') ||
      text.includes('ረሳሁ') ||
      text.includes('Language') ||
      text.includes('ቋንቋ') ||
      text.includes('Help') ||
      text.includes('እገዛ') ||
      text.includes('Request Points') ||
      text.includes('ፖይንት ጠይቅ') ||
      text.includes('Get Fayda PDF') ||
      text.includes('Fayda PDF አውርድ') ||
      text.includes('Downloaded IDs') ||
      text.includes('የተወረዱ IDs') ||
      text.startsWith('/');
    if (!isMenuTap) {
      const pending = awaitingAdminInput.get(chatId)!;
      if (pending.targetChatId) {
        const amount = Math.floor(Number(text));
        if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
          await sendTelegramMessage(
            chatId,
            user.language === 'am'
              ? '❌ ትክክለኛ ቁጥር ያስገቡ (1–10000) ወይም `/cancel` ይላኩ።'
              : '❌ Enter a valid number (1–10000) or send `/cancel`.',
            getMainReplyKeyboard(user.language, chatId)
          );
          return;
        }
        awaitingAdminInput.delete(chatId);
        const signed = pending.mode === 'add' ? amount : -amount;
        const { user: updated, delta, notified } = await applyAdminPointsChange(pending.targetChatId, {
          deltaPoints: signed,
        });
        const note =
          pending.mode === 'add'
            ? `✅ *Added +${delta} pt${delta === 1 ? '' : 's'}* to *${safeMdText(updated.displayName)}*${notified ? ' · notified' : ''}`
            : `✅ *Removed ${Math.abs(delta)} pt${Math.abs(delta) === 1 ? '' : 's'}* from *${safeMdText(updated.displayName)}*`;
        const view = buildAdminAdjustUserPayload(user.language, pending.targetChatId, pending.mode, note);
        await sendTelegramMessage(chatId, view.text, view.replyMarkup);
        return;
      }

      const parts = text.split(/\s+/);
      const targetChatId = parts[0] || '';
      const amount = Math.floor(Number(parts[1]));
      if (!/^-?\d{5,20}$/.test(targetChatId) || !Number.isFinite(amount) || amount < 1 || amount > 10000) {
        await sendTelegramMessage(
          chatId,
          user.language === 'am'
            ? '❌ ፎርማት: `CHAT_ID ቁጥር` (ለምሳሌ `123456789 5`) ወይም `/cancel` ይላኩ።'
            : '❌ Format: `CHAT_ID AMOUNT` (e.g. `123456789 5`) or send `/cancel`.',
          getMainReplyKeyboard(user.language, chatId)
        );
        return;
      }
      awaitingAdminInput.delete(chatId);
      const signed = pending.mode === 'add' ? amount : -amount;
      const { user: updated, delta, notified } = await applyAdminPointsChange(targetChatId, {
        deltaPoints: signed,
      });
      const note =
        pending.mode === 'add'
          ? `✅ *Added +${delta} pt${delta === 1 ? '' : 's'}* to *${safeMdText(updated.displayName)}* (\`${targetChatId}\`)${notified ? ' · notified' : ''}`
          : `✅ *Removed ${Math.abs(delta)} pt${Math.abs(delta) === 1 ? '' : 's'}* from *${safeMdText(updated.displayName)}* (\`${targetChatId}\`)`;
      const view = buildAdminAdjustUserPayload(user.language, targetChatId, pending.mode, note);
      await sendTelegramMessage(chatId, view.text, view.replyMarkup);
      return;
    }
    awaitingAdminInput.delete(chatId);
  }

  if (text === '/id' || text.includes('My ID') || text.includes('መለያዬ')) {
    await sendTelegramMessage(
      chatId,
      `🆔 Your Telegram Chat ID is:\n\`${chatId}\``,
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (text.includes('My Points') || text.includes('ፖይንቴ') || text.includes('Dashboard') || text.includes('ዳሽቦርድ')) {
    if (isAdmin && text.includes('አድሚን')) {
      const view = buildAdminHomePayload(user.language);
      await sendTelegramMessage(chatId, view.text, view.replyMarkup);
      return;
    }
    await sendTelegramMessage(chatId, formatAccountSummary(user), getMainReplyKeyboard(user.language, chatId));
    return;
  }

  if (text === '/balance') {
    if (!isAdmin) {
      await sendTelegramMessage(chatId, formatAccountSummary(user), getMainReplyKeyboard(user.language, chatId));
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

  if (text.includes('Forgot FAN') || text.includes('ረሳሁ') || text === '/forgot') {
    awaitingPhoneForForgotChats.add(chatId);
    await sendTelegramMessage(
      chatId,
      user.language === 'am'
        ? '🔎 *FAN / FIN ረሳሁ*\n\nየተመዘገቡበትን ስልክ ቁጥር ብቻ ይላኩ (ለምሳሌ፡ `0911223344` ወይም `0711223344`)።\nለመሰረዝ `/menu` ይጫኑ።'
        : '🔎 *Forgot FAN / FIN*\n\nSend your registered Ethiopian phone number only (for example: `0911223344` or `0711223344`).\nSend `/menu` to cancel.',
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (text.includes('Language') || text.includes('ቋንቋ')) {
    awaitingPhoneForForgotChats.delete(chatId);
    const store = loadStore();
    const targetUser = getOrCreateUser(chatId);
    targetUser.language = targetUser.language === 'en' ? 'am' : 'en';
    targetUser.updatedAt = new Date().toISOString();
    store.users[chatId] = targetUser;
    saveStore(store);

    await sendTelegramMessage(
      chatId,
      targetUser.language === 'am' ? '🌐 ቋንቋ ወደ *አማርኛ* ተቀይሯል።' : '🌐 Language switched to *English*.',
      getMainReplyKeyboard(targetUser.language, chatId)
    );
    return;
  }

  if (text.includes('Help') || text.includes('እገዛ')) {
    awaitingPhoneForForgotChats.delete(chatId);
    await sendTelegramMessage(
      chatId,
      user.language === 'am'
        ? [
            '📖 *የቦቱ ቁልፎች እና አጠቃቀም*',
            '• *🪪 Fayda PDF አውርድ* — 16-አሃዝ FAN ወይም 12-አሃዝ FIN ልከው PDF ያውርዱ',
            '• *🔎 FAN / FIN ረሳሁ* — በስልክ ቁጥር FAN/FIN ለማግኘት',
            '• *⭐ ፖይንቴ* — ቀሪ ፖይንት እና Chat ID ለማየት',
            '• *➕ ፖይንት ጠይቅ* — ፖይንት ሲያልቅ አድሚኑን ለማነጋገር',
            '• *✅ የተወረዱ IDs* — ቀድሞ ያወረዷቸውን IDs ለማየት',
            '• *🌐 ቋንቋ* — በአማርኛ እና በእንግሊዝኛ ለመቀየር',
          ].join('\n')
        : [
            '📖 *Bot Controls Guide*',
            '• *🪪 Get Fayda PDF* — send your 16-digit FAN or 12-digit FIN to get your PDF',
            '• *🔎 Forgot FAN / FIN* — recover FAN/FIN using your phone number',
            '• *⭐ My Points* — check remaining points, downloads, and Chat ID',
            '• *➕ Request Points* — contact the admin when you hit 0 points',
            '• *✅ Downloaded IDs* — view already-verified IDs (free re-download)',
            '• *🌐 Language* — switch between English and Amharic',
          ].join('\n'),
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (text.includes('Request Points') || text.includes('ፖይንት ጠይቅ') || text.includes('Buy Points') || text.includes('ነጥብ ይግዙ')) {
    awaitingPhoneForForgotChats.delete(chatId);
    await handlePointsRequest(chatId, user);
    return;
  }

  if (text.includes('Get Fayda PDF') || text.includes('Fayda PDF አውርድ') || text.includes('Send FAN') || text.includes('FAN እና FIN') || text.includes('PDF 1')) {
    awaitingPhoneForForgotChats.delete(chatId);
    await sendTelegramMessage(
      chatId,
      user.language === 'am'
        ? '🪪 እባክዎ 16-አሃዝ *FAN* ወይም 12-አሃዝ *FIN* ቁጥርዎን ይላኩ።'
        : '🪪 Please send your 16-digit *FAN* or 12-digit *FIN* number.',
      getMainReplyKeyboard(user.language, chatId)
    );
    return;
  }

  if (text.includes('Downloaded IDs') || text.includes('የተወረዱ IDs') || text.includes('Scan Verified') || text.includes('የተረጋገጠ')) {
    awaitingPhoneForForgotChats.delete(chatId);
    await sendTelegramMessage(
      chatId,
      user.verifiedFans.length > 0
        ? user.language === 'am'
          ? `✅ ቀድሞ ያወረዷቸው IDs (ድጋሚ ውርድ ነፃ):\n${user.verifiedFans.map(maskFan).join('\n')}`
          : `✅ Verified IDs in your account (free re-download):\n${user.verifiedFans.map(maskFan).join('\n')}`
        : user.language === 'am'
          ? 'ℹ️ እስካሁን የተወረደ ID የለም። ለመጀመር 16-አሃዝ FAN ይላኩ።'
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

      // Now that OTP is actually verified and the PDF buffer is ready, update status and upload PDF
      sendTelegramChatActionBackground(chatId, 'upload_document');
      if (statusMsgId) {
        void editTelegramMessageText(
          chatId,
          statusMsgId,
          user.language === 'am' ? '✅ OTP ተረጋግጧል! PDF በመላክ ላይ...' : '✅ OTP verified! Generating your PDF...'
        ).catch(() => false);
      }

      await sendTelegramDocument(
        chatId,
        res.pdfBuffer,
        res.record.fileName,
        res.messages[0],
        getMainReplyKeyboard(user.language, chatId)
      );
      deleteTelegramMessageBackground(chatId, statusMsgId);
    } finally {
      inFlightFanOtpChats.delete(chatId);
    }
    return;
  }

  // Check if text is a 12-digit FIN or 16-digit FAN — fire OTP API immediately in parallel with status message
  const fanCheck = validateFanOrFin(text);
  if (fanCheck.valid) {
    await runFanOtpRequest(chatId, fanCheck.digits, user.language, userMeta);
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
