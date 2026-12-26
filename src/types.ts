export type BotLanguage = 'en' | 'am' | 'om';

export interface FaydaConfigStatus {
  apiBaseUrlConfigured: boolean;
  apiBaseUrlHost: string | null;
  apiKeyConfigured: boolean;
  ready: boolean;
  configError: string | null;
}

export interface TelegramRuntimeStatus {
  configured: boolean;
  pollingActive: boolean;
  botUsername: string | null;
  adminChatConfigured: boolean;
  webhookSecretConfigured: boolean;
  lastError: string | null;
}

export interface AppStatusResponse {
  fayda: FaydaConfigStatus;
  telegram: TelegramRuntimeStatus;
  webhookUrl: string;
  adminClaimRequired: boolean;
  adminAuthenticated: boolean;
}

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
  isAdmin?: boolean;
  createdAt?: string;
  todayPdfs?: number;
  weeklyPdfs?: number;
  monthlyPdfs?: number;
  updatedAt: string;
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
  hasProof?: boolean;
  proofCaption?: string;
  proofSubmittedAt?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface AdminStats {
  totalUsers: number;
  allUsersIncludingSimulator: number;
  outOfPointsUsers: number;
  activeUsersWithPoints: number;
  pendingRequests: number;
  totalPointsInCirculation: number;
  totalPdfsDelivered: number;
  totalDownloadsUsed: number;
  pdfsToday: number;
  pdfsWeek: number;
  pdfsMonth: number;
  todayNewUsers?: number;
  totalBalanceEtb?: number;
  todayDateKey: string;
  currentMonthKey: string;
}

export interface DailyUserCount {
  chatId: string;
  displayName: string;
  username: string;
  count: number;
  remainingPoints: number;
  remainingBirr: number;
  isAdmin: boolean;
}

export interface ActivityDaySummary {
  dateKey: string;
  label: string;
  totalPdfs: number;
  users: DailyUserCount[];
}

export interface ActivityMonthSummary {
  monthKey: string;
  label: string;
  totalPdfs: number;
  users: DailyUserCount[];
}

export interface AdminOverviewResponse {
  users: BotUser[];
  pdfs: PdfRecord[];
  pointRequests: PointRequest[];
  settings: StoreSettings;
  stats: AdminStats;
  dailySummaries: ActivityDaySummary[];
  monthlySummaries: ActivityMonthSummary[];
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

export interface SimulatorStateResponse {
  user: BotUser;
  accountSummary: string;
  pdfs: PdfRecord[];
  pendingSession: {
    fanMasked: string;
    sessionId: string;
    maskedMobile: string | null;
    expiresAt: number;
  } | null;
}

export interface ChatBubble {
  id: string;
  sender: 'bot' | 'user';
  text: string;
  timestamp: string;
  inlineButtons?: Array<{ label: string; action: 'resend_otp' | 'cancel_otp' }>;
  pdfAttachment?: {
    id: string;
    fileName: string;
    fileSizeBytes: number;
  };
}
