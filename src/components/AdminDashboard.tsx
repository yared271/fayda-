import { useEffect, useState } from 'react';
import {
  Calendar,
  Check,
  CreditCard,
  Download,
  FileText,
  Gem,
  Home,
  Image as ImageIcon,
  Info,
  Lock,
  Megaphone,
  Minus,
  Newspaper,
  Plus,
  RefreshCw,
  Save,
  Scale,
  Search,
  Shield,
  Star,
  Trash2,
  Trophy,
  Upload,
  User,
  UserPlus,
  Users,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import type {
  ActivityDaySummary,
  ActivityMonthSummary,
  AdminStats,
  BotUser,
  PdfRecord,
  PointRequest,
  StoreSettings,
} from '../types';

interface AdminDashboardProps {
  users: BotUser[];
  pdfs: PdfRecord[];
  pointRequests: PointRequest[];
  settings: StoreSettings | null;
  stats: AdminStats | null;
  dailySummaries: ActivityDaySummary[];
  monthlySummaries: ActivityMonthSummary[];
  loading: boolean;
  adminAuthenticated: boolean;
  claimRequired: boolean;
  isMiniApp?: boolean;
  onRequireAuth: () => void;
  onRefresh: () => Promise<void>;
  onAdjustPoints: (
    chatId: string,
    options: { deltaPoints?: number; setPoints?: number; notifyUser?: boolean }
  ) => Promise<{ ok: boolean; error?: string; notified?: boolean }>;
  onAddUser: (payload: {
    chatId: string;
    points: number;
    displayName?: string;
  }) => Promise<{ ok: boolean; error?: string; created?: boolean; notified?: boolean }>;
  onRemoveUser: (chatId: string) => Promise<{ ok: boolean; error?: string }>;
  onBroadcastNews: (
    message: string
  ) => Promise<{ ok: boolean; error?: string; sentCount?: number; totalTargets?: number; failedCount?: number }>;
  onResolveRequest: (
    requestId: string,
    action: 'approve' | 'dismiss',
    pointsToAdd?: number
  ) => Promise<{ ok: boolean; error?: string; notified?: boolean }>;
  onSaveSettings: (
    settings: StoreSettings
  ) => Promise<{ ok: boolean; error?: string }>;
  onFetchProof: (requestId: string) => Promise<string | null>;
  onExportBackup?: () => Promise<{ ok: boolean; error?: string }>;
  onRestoreBackup?: (
    file: File
  ) => Promise<{ ok: boolean; error?: string; usersMerged?: number; pdfsMerged?: number; totalAllTimePdfs?: number }>;
  onBulkSetPoints?: (options: {
    mode: 'add' | 'set';
    points: number;
    notifyUsers?: boolean;
  }) => Promise<{
    ok: boolean;
    error?: string;
    mode?: 'add' | 'set';
    updatedCount?: number;
    totalUsers?: number;
    setPoints?: number;
    addedPoints?: number;
    notifiedCount?: number;
  }>;
}

type AdminTab = 'home' | 'users' | 'news';
type UserFilter = 'all' | 'zero' | 'active' | 'requested';
type ReportTab = 'daily' | 'weekly' | 'monthly';

const ADDIS_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Addis_Ababa',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ADDIS_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Addis_Ababa',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function toAddisDateKeyClient(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return ADDIS_DATE_FMT.format(d);
}

function formatAddisTimeClient(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return ADDIS_TIME_FMT.format(d);
}

function formatRelativeTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diffMin = Math.floor((Date.now() - date.getTime()) / 60000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export default function AdminDashboard({
  users,
  pdfs,
  pointRequests,
  settings,
  stats,
  dailySummaries,
  monthlySummaries,
  loading,
  adminAuthenticated,
  claimRequired,
  isMiniApp = false,
  onRequireAuth,
  onRefresh,
  onAdjustPoints,
  onAddUser,
  onRemoveUser,
  onBroadcastNews,
  onResolveRequest,
  onSaveSettings,
  onFetchProof,
  onExportBackup,
  onRestoreBackup,
  onBulkSetPoints,
}: AdminDashboardProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>('home');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<UserFilter>('all');
  const [reportTab, setReportTab] = useState<ReportTab>('daily');
  const [selectedDateKey, setSelectedDateKey] = useState('');
  const [selectedMonthKey, setSelectedMonthKey] = useState('');
  const [notifyOnAdd, setNotifyOnAdd] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [starterInput, setStarterInput] = useState(String(settings?.starterPoints ?? 2));
  const [contactInput, setContactInput] = useState(settings?.adminContact ?? '');

  const [addUserOpen, setAddUserOpen] = useState(false);
  const [newUserId, setNewUserId] = useState('');
  const [newUserName, setNewUserName] = useState('');
  const [newUserPoints, setNewUserPoints] = useState('2');

  const [bulkPointsOpen, setBulkPointsOpen] = useState(false);
  const [bulkMode, setBulkMode] = useState<'add' | 'set'>('add');
  const [bulkPointsInput, setBulkPointsInput] = useState('2');
  const [bulkNotifyUsers, setBulkNotifyUsers] = useState(true);

  const [newsText, setNewsText] = useState('');

  const [detailUser, setDetailUser] = useState<BotUser | null>(null);
  const [pointsUser, setPointsUser] = useState<BotUser | null>(null);
  const [customPointsInput, setCustomPointsInput] = useState('');
  const [confirmDeleteUser, setConfirmDeleteUser] = useState<BotUser | null>(null);

  const [proofModal, setProofModal] = useState<{
    req: PointRequest;
    imageUrl: string | null;
    loading: boolean;
    error?: string;
  } | null>(null);

  const closeProofModal = () => {
    if (proofModal?.imageUrl) {
      URL.revokeObjectURL(proofModal.imageUrl);
    }
    setProofModal(null);
  };

  const openProofModal = async (req: PointRequest) => {
    if (proofModal?.imageUrl) {
      URL.revokeObjectURL(proofModal.imageUrl);
    }
    setProofModal({ req, imageUrl: null, loading: true });
    const url = await onFetchProof(req.id);
    if (!url) {
      setProofModal({
        req,
        imageUrl: null,
        loading: false,
        error: 'Screenshot could not be loaded (file may have expired or been removed).',
      });
      return;
    }
    setProofModal({ req, imageUrl: url, loading: false });
  };

  useEffect(() => {
    if (settings) {
      setStarterInput(String(settings.starterPoints));
      setContactInput(settings.adminContact);
    }
  }, [settings]);

  useEffect(() => {
    if (dailySummaries.length > 0 && !dailySummaries.some((d) => d.dateKey === selectedDateKey)) {
      setSelectedDateKey(stats?.todayDateKey || dailySummaries[0].dateKey);
    }
  }, [dailySummaries, selectedDateKey, stats?.todayDateKey]);

  useEffect(() => {
    if (monthlySummaries.length > 0 && !monthlySummaries.some((m) => m.monthKey === selectedMonthKey)) {
      setSelectedMonthKey(stats?.currentMonthKey || monthlySummaries[0].monthKey);
    }
  }, [monthlySummaries, selectedMonthKey, stats?.currentMonthKey]);

  // Keep open modals synced after data refresh
  useEffect(() => {
    if (detailUser) {
      const fresh = users.find((u) => u.chatId === detailUser.chatId);
      if (fresh) setDetailUser(fresh);
    }
    if (pointsUser) {
      const fresh = users.find((u) => u.chatId === pointsUser.chatId);
      if (fresh) setPointsUser(fresh);
    }
  }, [users, detailUser, pointsUser]);

  if (!adminAuthenticated) {
    return (
      <section className="bg-white rounded-2xl shadow-sm p-8 sm:p-12 text-center max-w-lg mx-auto my-8">
        <div className="w-14 h-14 rounded-2xl bg-sky-50 text-sky-600 flex items-center justify-center mx-auto mb-5">
          <Lock className="w-6 h-6" />
        </div>
        <h2 className="text-xl font-bold text-slate-900">FAYDA ADMIN</h2>
        <p className="text-sm text-slate-500 mt-2 leading-relaxed">
          Sign in to manage Telegram users, PDF activity, point balances, and news broadcasts.
        </p>
        <div className="mt-6 grid grid-cols-3 gap-4 border-t border-slate-100 pt-6 text-center">
          <div>
            <p className="text-[11px] font-medium text-slate-400">Starter Bonus</p>
            <p className="text-sm font-bold text-slate-900 mt-0.5 tabular-nums">2 pts</p>
          </div>
          <div>
            <p className="text-[11px] font-medium text-slate-400">Admins</p>
            <p className="text-sm font-bold text-sky-600 mt-0.5">Unlimited</p>
          </div>
          <div>
            <p className="text-[11px] font-medium text-slate-400">Re-downloads</p>
            <p className="text-sm font-bold text-slate-900 mt-0.5">Free</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRequireAuth}
          className="mt-7 w-full sm:w-auto px-7 py-3 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl transition-colors cursor-pointer whitespace-nowrap"
        >
          {claimRequired ? 'Set Admin Passcode' : 'Sign In as Admin'}
        </button>
      </section>
    );
  }

  const tgUsers = users.filter((u) => u.chatId !== 'web-console');
  const adminUsers = tgUsers
    .filter((u) => u.isAdmin)
    .sort((a, b) => b.downloadsUsed - a.downloadsUsed || a.displayName.localeCompare(b.displayName));
  const regularUsers = tgUsers.filter((u) => !u.isAdmin);
  const topUsers = [...regularUsers].sort(
    (a, b) => b.downloadsUsed - a.downloadsUsed || (b.updatedAt || '').localeCompare(a.updatedAt || '')
  );

  const pendingRequests = pointRequests.filter((r) => r.status === 'pending');
  const pendingChatIds = new Set(pendingRequests.map((r) => r.chatId));

  const totalPdfs = stats?.totalDownloadsUsed ?? tgUsers.reduce((sum, u) => sum + u.downloadsUsed, 0);
  const totalBalanceEtb =
    stats?.totalBalanceEtb ??
    regularUsers.reduce((sum, u) => sum + (u.balanceEtb ?? u.points * (u.pdfPriceEtb || 15)), 0);
  const todayNewUsers =
    stats?.todayNewUsers ??
    regularUsers.filter(
      (u) => u.createdAt && stats?.todayDateKey && toAddisDateKeyClient(u.createdAt) === stats.todayDateKey
    ).length;

  const filteredUsers = tgUsers
    .filter((u) => {
      if (filter === 'zero' && (u.isAdmin || u.points > 0)) return false;
      if (filter === 'active' && !u.isAdmin && u.points <= 0) return false;
      if (filter === 'requested' && !pendingChatIds.has(u.chatId)) return false;
      const q = query.trim().toLowerCase();
      if (!q) return true;
      return (
        u.chatId.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        u.displayName.toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      if (Boolean(a.isAdmin) !== Boolean(b.isAdmin)) return a.isAdmin ? -1 : 1;
      if (b.downloadsUsed !== a.downloadsUsed) return b.downloadsUsed - a.downloadsUsed;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedStarter = Number(starterInput);
    if (!Number.isFinite(parsedStarter) || parsedStarter < 0 || parsedStarter > 1000) {
      setFeedback({ kind: 'err', text: 'Starter bonus must be between 0 and 1000 points.' });
      return;
    }
    setBusyKey('settings');
    setFeedback(null);
    try {
      const res = await onSaveSettings({
        starterPoints: Math.floor(parsedStarter),
        adminContact: contactInput.trim(),
      });
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text: `Saved: new users receive ${Math.floor(parsedStarter)} starter point(s) once.`,
        });
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not save settings.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleResolve = async (req: PointRequest, action: 'approve' | 'dismiss', pointsToAdd?: number) => {
    setBusyKey(`req-${req.id}`);
    setFeedback(null);
    try {
      const res = await onResolveRequest(req.id, action, pointsToAdd);
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text:
            action === 'approve'
              ? `Added +${pointsToAdd} point${pointsToAdd === 1 ? '' : 's'} for ${req.displayName}${res.notified ? ' (notified)' : ''}.`
              : `Dismissed request from ${req.displayName}.`,
        });
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not resolve request.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleRegisterUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedId = newUserId.trim();
    if (!/^-?\d{5,20}$/.test(trimmedId)) {
      setFeedback({ kind: 'err', text: 'Enter a valid numeric Telegram Chat ID (e.g. 123456789).' });
      return;
    }
    const parsedPoints = newUserPoints.trim() === '' ? 0 : Math.floor(Number(newUserPoints));
    if (!Number.isFinite(parsedPoints) || parsedPoints < 0 || parsedPoints > 10000) {
      setFeedback({ kind: 'err', text: 'Starting points must be between 0 and 10000.' });
      return;
    }
    setBusyKey('add-user');
    setFeedback(null);
    try {
      const res = await onAddUser({
        chatId: trimmedId,
        points: parsedPoints,
        displayName: newUserName.trim() || undefined,
      });
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text: res.created
            ? `Added user ${trimmedId} with ${parsedPoints} point${parsedPoints === 1 ? '' : 's'}${res.notified ? ' (notified)' : ''}.`
            : `Updated user ${trimmedId}${parsedPoints > 0 ? ` (+${parsedPoints} pts)` : ''}.`,
        });
        setNewUserId('');
        setNewUserName('');
        setNewUserPoints('2');
        setAddUserOpen(false);
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not add user.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleSendBroadcast = async (e: React.FormEvent) => {
    e.preventDefault();
    const msg = newsText.trim();
    if (!msg) {
      setFeedback({ kind: 'err', text: 'Write a news or announcement message first.' });
      return;
    }
    setBusyKey('broadcast');
    setFeedback(null);
    try {
      const res = await onBroadcastNews(msg);
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text:
            (res.totalTargets ?? 0) === 0
              ? 'No Telegram users registered yet.'
              : `News sent to ${res.sentCount ?? 0} / ${res.totalTargets ?? 0} user${(res.totalTargets ?? 0) === 1 ? '' : 's'}${res.failedCount ? ` (${res.failedCount} failed)` : ''}.`,
        });
        if ((res.sentCount ?? 0) > 0) setNewsText('');
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Broadcast failed.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleQuickAdjust = async (user: BotUser, deltaPoints: number) => {
    setBusyKey(`user-${user.chatId}`);
    setFeedback(null);
    try {
      const res = await onAdjustPoints(user.chatId, {
        deltaPoints,
        notifyUser: notifyOnAdd && deltaPoints > 0,
      });
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text:
            deltaPoints > 0
              ? `Added +${deltaPoints} pt${deltaPoints === 1 ? '' : 's'} to ${user.displayName}${res.notified ? ' (notified)' : ''}.`
              : `Removed ${Math.abs(deltaPoints)} pt${Math.abs(deltaPoints) === 1 ? '' : 's'} from ${user.displayName}.`,
        });
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not update points.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleSetExactPoints = async (user: BotUser) => {
    const val = Math.floor(Number(customPointsInput));
    if (!Number.isFinite(val) || val < 0 || val > 10000) {
      setFeedback({ kind: 'err', text: 'Enter a point balance between 0 and 10000.' });
      return;
    }
    setBusyKey(`user-${user.chatId}`);
    setFeedback(null);
    try {
      const res = await onAdjustPoints(user.chatId, {
        setPoints: val,
        notifyUser: notifyOnAdd && val > user.points,
      });
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text: `Set ${user.displayName} balance to ${val} point${val === 1 ? '' : 's'}.`,
        });
        setCustomPointsInput('');
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not set points.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteUser = async (user: BotUser) => {
    setBusyKey(`user-${user.chatId}`);
    setFeedback(null);
    try {
      const res = await onRemoveUser(user.chatId);
      if (res.ok) {
        setConfirmDeleteUser(null);
        setDetailUser(null);
        setFeedback({ kind: 'ok', text: `Removed ${user.displayName} (${user.chatId}).` });
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not remove user.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const activeDay =
    dailySummaries.find((d) => d.dateKey === selectedDateKey) || dailySummaries[0] || null;
  const activeMonth =
    monthlySummaries.find((m) => m.monthKey === selectedMonthKey) || monthlySummaries[0] || null;
  const weekStartKey = toAddisDateKeyClient(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString());
  const weekDays = dailySummaries.filter(
    (d) => (!weekStartKey || d.dateKey >= weekStartKey) && (!stats?.todayDateKey || d.dateKey <= stats.todayDateKey)
  );
  const weekUserMap = new Map<
    string,
    { chatId: string; displayName: string; username: string; count: number; remainingPoints: number; remainingBirr: number; isAdmin: boolean }
  >();
  for (const day of weekDays) {
    for (const u of day.users) {
      const existing = weekUserMap.get(u.chatId);
      if (existing) existing.count += u.count;
      else weekUserMap.set(u.chatId, { ...u });
    }
  }
  const weekUsers = Array.from(weekUserMap.values()).sort(
    (a, b) => b.count - a.count || a.displayName.localeCompare(b.displayName)
  );
  const monthDays = activeMonth
    ? dailySummaries.filter((d) => d.dateKey.startsWith(activeMonth.monthKey))
    : [];
  const dayPdfs = activeDay
    ? pdfs.filter((p) => toAddisDateKeyClient(p.createdAt) === activeDay.dateKey)
    : [];
  const userById = new Map(users.map((u) => [u.chatId, u]));

  const TAB_ITEMS: Array<{ key: AdminTab; label: string; icon: typeof Home }> = [
    { key: 'home', label: 'HOME', icon: Home },
    { key: 'users', label: 'USERS', icon: Users },
    { key: 'news', label: 'NEWS', icon: Newspaper },
  ];

  return (
    <div className={`${isMiniApp ? 'min-h-screen bg-[#f4f7fa]' : ''} pb-24 lg:pb-8`}>
      {/* FAYDA ADMIN Header Bar */}
      <div
        className={`${
          isMiniApp
            ? 'sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-slate-100 px-4 py-3'
            : 'bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] px-5 py-3.5 mb-5'
        } flex items-center justify-between gap-4`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center shrink-0">
            <Shield className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-[15px] font-bold tracking-tight text-slate-900 leading-tight truncate">
              FAYDA ADMIN
            </h2>
            <p className="text-[11px] font-semibold tracking-wider text-sky-600 uppercase leading-tight mt-0.5">
              ADMIN
            </p>
          </div>
        </div>

        {/* Desktop Inline Tab Bar */}
        {!isMiniApp && (
          <div className="hidden lg:flex items-center gap-1 p-1 bg-slate-100 rounded-xl">
            {TAB_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setActiveTab(item.key)}
                  className={`px-4 py-2 text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap ${
                    isActive
                      ? 'bg-white text-sky-600 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span>{item.label}</span>
                  {item.key === 'users' && pendingRequests.length > 0 && (
                    <span className="text-[10px] font-bold text-amber-600 tabular-nums">
                      ({pendingRequests.length})
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <button
          type="button"
          disabled={loading}
          onClick={() => void onRefresh()}
          aria-label="Refresh dashboard"
          className="min-h-[44px] min-w-[44px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center transition-colors cursor-pointer shrink-0 disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Main Content Container */}
      <div className={`${isMiniApp ? 'px-4 pt-5 max-w-2xl mx-auto' : ''} space-y-5`}>
        {feedback && (
          <div
            className={`px-4 py-3 rounded-2xl text-sm flex items-center justify-between gap-3 shadow-sm ${
              feedback.kind === 'ok'
                ? 'bg-emerald-50 text-emerald-900'
                : 'bg-rose-50 text-rose-800'
            }`}
          >
            <span>{feedback.text}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="p-1 opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              aria-label="Dismiss"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* HOME TAB */}
        {activeTab === 'home' && (
          <div className="space-y-5">
            <h3 className="text-2xl font-bold tracking-tight text-slate-900">
              Dashboard Overview
            </h3>

            {/* 2-col Mobile / 3-col Desktop Metric Grid */}
            <div className="grid grid-cols-2 lg:grid-cols-3 gap-3.5">
              <button
                type="button"
                onClick={() => {
                  setFilter('all');
                  setActiveTab('users');
                }}
                className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 text-left transition-transform active:scale-[0.98] cursor-pointer"
              >
                <div className="w-11 h-11 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center mb-3.5">
                  <Users className="w-5 h-5" />
                </div>
                <p className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                  Total Users
                </p>
                <p className="text-3xl font-bold text-slate-900 tabular-nums mt-1">
                  {stats?.totalUsers ?? tgUsers.length}
                </p>
              </button>

              <div className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 text-left">
                <div className="w-11 h-11 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center mb-3.5">
                  <FileText className="w-5 h-5" />
                </div>
                <p className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                  Total PDFs
                </p>
                <p className="text-3xl font-bold text-slate-900 tabular-nums mt-1">
                  {totalPdfs}
                </p>
              </div>

              <div className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 text-left">
                <div className="w-11 h-11 rounded-xl bg-amber-50 text-amber-500 flex items-center justify-center mb-3.5">
                  <Zap className="w-5 h-5" />
                </div>
                <p className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                  Today Downloads
                </p>
                <p className="text-3xl font-bold text-slate-900 tabular-nums mt-1">
                  {stats?.pdfsToday ?? 0}
                </p>
              </div>

              <div className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 text-left">
                <div className="w-11 h-11 rounded-xl bg-yellow-50 text-yellow-500 flex items-center justify-center mb-3.5">
                  <Star className="w-5 h-5" />
                </div>
                <p className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                  Today New Users
                </p>
                <p className="text-3xl font-bold text-slate-900 tabular-nums mt-1">
                  {todayNewUsers}
                </p>
              </div>

              <div className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 text-left">
                <div className="w-11 h-11 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center mb-3.5">
                  <Wallet className="w-5 h-5" />
                </div>
                <p className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                  Total Balance
                </p>
                <p className="text-2xl sm:text-3xl font-bold text-slate-900 tabular-nums mt-1">
                  {totalBalanceEtb.toFixed(2)}
                </p>
              </div>

              <button
                type="button"
                onClick={() => {
                  setFilter('requested');
                  setActiveTab('users');
                }}
                className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 text-left transition-transform active:scale-[0.98] cursor-pointer"
              >
                <div className="w-11 h-11 rounded-xl bg-orange-50 text-orange-500 flex items-center justify-center mb-3.5">
                  <CreditCard className="w-5 h-5" />
                </div>
                <p className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                  Pending Requests
                </p>
                <p
                  className={`text-3xl font-bold tabular-nums mt-1 ${
                    pendingRequests.length > 0 ? 'text-amber-600' : 'text-slate-900'
                  }`}
                >
                  {pendingRequests.length}
                </p>
              </button>
            </div>

            {/* Top Admins + Recent Top Users */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Top Admins Card */}
              <section className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5">
                <div className="flex items-center gap-2.5 mb-4">
                  <Trophy className="w-5 h-5 text-amber-500" />
                  <h4 className="text-lg font-bold text-slate-900">Top Admins</h4>
                </div>
                {adminUsers.length === 0 ? (
                  <p className="text-sm text-slate-500 py-3">
                    Admins will appear here after sending /start to the bot.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {adminUsers.map((adm, idx) => (
                      <div key={adm.chatId} className="py-3 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-10 h-10 rounded-full bg-slate-100 text-slate-700 font-bold text-sm flex items-center justify-center shrink-0 tabular-nums">
                            {idx + 1}
                          </div>
                          <div className="min-w-0">
                            <p className="text-[15px] font-bold text-slate-900 truncate">
                              {adm.displayName}
                            </p>
                            <p className="text-[11px] font-medium text-slate-500 uppercase tracking-wide truncate">
                              {regularUsers.length} User{regularUsers.length === 1 ? '' : 's'}
                              {adm.username && adm.username !== 'no_username' ? ` · @${adm.username}` : ''}
                            </p>
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="text-lg font-bold text-sky-600 tabular-nums leading-tight">
                            {totalPdfs}
                          </p>
                          <p className="text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
                            PDFs
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Recent Top Users Card */}
              <section className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5">
                <div className="flex items-center justify-between gap-2 mb-4">
                  <div className="flex items-center gap-2.5">
                    <Gem className="w-5 h-5 text-sky-500" />
                    <h4 className="text-lg font-bold text-slate-900">Recent Top Users</h4>
                  </div>
                  {topUsers.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setFilter('all');
                        setActiveTab('users');
                      }}
                      className="text-xs font-semibold text-sky-600 hover:text-sky-700 cursor-pointer whitespace-nowrap"
                    >
                      View all
                    </button>
                  )}
                </div>
                {topUsers.length === 0 ? (
                  <p className="text-sm text-slate-500 py-3">No registered users yet.</p>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {topUsers.slice(0, 8).map((u) => (
                      <button
                        key={u.chatId}
                        type="button"
                        onClick={() => setDetailUser(u)}
                        className="w-full py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50/70 rounded-xl px-1.5 -mx-1.5 transition-colors cursor-pointer"
                      >
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-10 h-10 rounded-full bg-sky-50 text-sky-600 flex items-center justify-center shrink-0">
                            <User className="w-5 h-5" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-[15px] font-bold text-slate-900 truncate">
                              {u.displayName}
                            </p>
                            <p className="text-xs text-slate-500 font-mono truncate">
                              ID: {u.chatId} · {u.points} pts
                              {(u.todayPdfs ?? 0) > 0 ? ` · Today: +${u.todayPdfs}` : ''}
                            </p>
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="text-lg font-bold text-slate-900 tabular-nums leading-tight">
                            {u.downloadsUsed}
                          </p>
                          <p className="text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
                            PDFs
                          </p>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {/* Pending Transfer Screenshots / Point Requests */}
            {pendingRequests.length > 0 && (
              <section className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
                  <div>
                    <h4 className="text-base font-bold text-slate-900">
                      Pending Payment Proofs ({pendingRequests.length})
                    </h4>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Review submitted screenshots or receipts and credit points.
                    </p>
                  </div>
                </div>
                <div className="divide-y divide-slate-100">
                  {pendingRequests.map((req) => {
                    const reqUser = users.find((u) => u.chatId === req.chatId);
                    const isBusy = busyKey === `req-${req.id}`;
                    return (
                      <div key={req.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-slate-900">{req.displayName}</span>
                            <span className="text-xs font-mono text-slate-500">ID: {req.chatId}</span>
                            {req.hasProof && (
                              <button
                                type="button"
                                onClick={() => void openProofModal(req)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 rounded-lg transition-colors cursor-pointer"
                              >
                                <ImageIcon className="w-3.5 h-3.5" />
                                View Screenshot
                              </button>
                            )}
                          </div>
                          <p className="text-xs text-slate-500 mt-1 tabular-nums">
                            Balance: <span className="font-semibold text-slate-800">{reqUser?.points ?? 0} pts</span>
                            <span className="mx-1.5">·</span>
                            {formatRelativeTime(req.proofSubmittedAt || req.createdAt)}
                          </p>
                          {req.proofCaption && (
                            <p className="text-xs text-slate-700 mt-1 bg-slate-50 rounded-lg px-2.5 py-1.5 break-words">
                              {req.proofCaption}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          {[1, 2, 5, 10].map((amt) => (
                            <button
                              key={amt}
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleResolve(req, 'approve', amt)}
                              className="px-3 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-lg transition-colors inline-flex items-center gap-1 cursor-pointer tabular-nums"
                            >
                              <Check className="w-3 h-3" />+{amt}
                            </button>
                          ))}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleResolve(req, 'dismiss')}
                            className="px-3 py-1.5 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Daily, Weekly & Monthly Activity Report */}
            <section className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
              <div className="p-5 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-sky-600" />
                  <h4 className="text-base font-bold text-slate-900">PDF Activity Report</h4>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-xl">
                    {[
                      { key: 'daily' as ReportTab, label: `Daily (${stats?.pdfsToday ?? 0})` },
                      { key: 'weekly' as ReportTab, label: `Weekly (${stats?.pdfsWeek ?? 0})` },
                      { key: 'monthly' as ReportTab, label: `Monthly (${stats?.pdfsMonth ?? 0})` },
                    ].map((tab) => (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setReportTab(tab.key)}
                        className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                          reportTab === tab.key
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  {reportTab === 'daily' && dailySummaries.length > 0 && (
                    <select
                      value={activeDay?.dateKey || ''}
                      onChange={(e) => setSelectedDateKey(e.target.value)}
                      aria-label="Select day"
                      className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500"
                    >
                      {dailySummaries.map((d) => (
                        <option key={d.dateKey} value={d.dateKey}>
                          {d.dateKey === stats?.todayDateKey ? `${d.label} (Today)` : d.label} — {d.totalPdfs}
                        </option>
                      ))}
                    </select>
                  )}
                  {reportTab === 'monthly' && monthlySummaries.length > 0 && (
                    <select
                      value={activeMonth?.monthKey || ''}
                      onChange={(e) => setSelectedMonthKey(e.target.value)}
                      aria-label="Select month"
                      className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500"
                    >
                      {monthlySummaries.map((m) => (
                        <option key={m.monthKey} value={m.monthKey}>
                          {m.label} — {m.totalPdfs}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              {reportTab === 'daily' && (
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between bg-slate-50 rounded-xl px-4 py-3">
                    <div>
                      <p className="text-xs text-slate-500">Selected Date</p>
                      <p className="text-sm font-bold text-slate-900">
                        {activeDay?.label || 'Today'}
                        {activeDay?.dateKey === stats?.todayDateKey ? ' (Today)' : ''}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-slate-500">Total PDFs</p>
                      <p className="text-2xl font-bold text-sky-600 tabular-nums">
                        {activeDay?.totalPdfs ?? 0}
                      </p>
                    </div>
                  </div>
                  {!activeDay || activeDay.users.length === 0 ? (
                    <p className="text-sm text-slate-500 text-center py-3">
                      No PDFs downloaded on {activeDay?.label || 'this day'}.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {activeDay.users.map((u) => (
                        <div key={u.chatId} className="py-2.5 flex items-center justify-between gap-3 text-sm">
                          <div className="min-w-0">
                            <p className="font-semibold text-slate-900 truncate">{u.displayName}</p>
                            <p className="text-xs text-slate-500 font-mono">
                              ID: {u.chatId} · {u.isAdmin ? 'Unlimited' : `${u.remainingPoints} pts (${u.remainingBirr} ETB)`}
                            </p>
                          </div>
                          <span className="font-bold text-sky-600 tabular-nums shrink-0">
                            {u.count} PDF{u.count === 1 ? '' : 's'}
                          </span>
                        </div>
                      ))}
                      {dayPdfs.length > 0 && (
                        <div className="pt-3 mt-2 space-y-1.5">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                            Recent Deliveries ({dayPdfs.length})
                          </p>
                          {dayPdfs.slice(0, 12).map((rec) => (
                            <div key={rec.id} className="flex items-center justify-between text-xs text-slate-600 py-1">
                              <span className="truncate">
                                {userById.get(rec.chatId)?.displayName || rec.chatId} → {rec.fullName}
                              </span>
                              <span className="font-mono tabular-nums shrink-0 ml-2">
                                {formatAddisTimeClient(rec.createdAt)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {reportTab === 'weekly' && (
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between bg-slate-50 rounded-xl px-4 py-3">
                    <div>
                      <p className="text-xs text-slate-500">Last 7 Days</p>
                      <p className="text-sm font-bold text-slate-900">Ethiopia GMT+3</p>
                    </div>
                    <p className="text-2xl font-bold text-sky-600 tabular-nums">{stats?.pdfsWeek ?? 0}</p>
                  </div>
                  {weekUsers.length === 0 ? (
                    <p className="text-sm text-slate-500 text-center py-3">
                      No PDFs downloaded in the last 7 days.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {weekUsers.map((u) => (
                        <div key={u.chatId} className="py-2.5 flex items-center justify-between gap-3 text-sm">
                          <div className="min-w-0">
                            <p className="font-semibold text-slate-900 truncate">{u.displayName}</p>
                            <p className="text-xs text-slate-500 font-mono">
                              ID: {u.chatId} · {u.isAdmin ? 'Unlimited' : `${u.remainingPoints} pts (${u.remainingBirr} ETB)`}
                            </p>
                          </div>
                          <span className="font-bold text-sky-600 tabular-nums shrink-0">
                            {u.count} PDF{u.count === 1 ? '' : 's'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {reportTab === 'monthly' && (
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between bg-slate-50 rounded-xl px-4 py-3">
                    <div>
                      <p className="text-xs text-slate-500">Selected Month</p>
                      <p className="text-sm font-bold text-slate-900">{activeMonth?.label || 'This Month'}</p>
                    </div>
                    <p className="text-2xl font-bold text-sky-600 tabular-nums">
                      {activeMonth?.totalPdfs ?? 0}
                    </p>
                  </div>
                  {!activeMonth || activeMonth.users.length === 0 ? (
                    <p className="text-sm text-slate-500 text-center py-3">
                      No PDFs downloaded in {activeMonth?.label || 'this month'}.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {activeMonth.users.map((u) => (
                        <div key={u.chatId} className="py-2.5 flex items-center justify-between gap-3 text-sm">
                          <div className="min-w-0">
                            <p className="font-semibold text-slate-900 truncate">{u.displayName}</p>
                            <p className="text-xs text-slate-500 font-mono">
                              ID: {u.chatId} · {u.isAdmin ? 'Unlimited' : `${u.remainingPoints} pts (${u.remainingBirr} ETB)`}
                            </p>
                          </div>
                          <span className="font-bold text-sky-600 tabular-nums shrink-0">
                            {u.count} PDF{u.count === 1 ? '' : 's'}
                          </span>
                        </div>
                      ))}
                      {monthDays.filter((d) => d.totalPdfs > 0).length > 0 && (
                        <div className="pt-3 mt-2 space-y-1">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                            Active Days
                          </p>
                          {monthDays
                            .filter((d) => d.totalPdfs > 0)
                            .map((d) => (
                              <div key={d.dateKey} className="flex items-center justify-between text-xs text-slate-600 py-0.5">
                                <span>{d.label}</span>
                                <span className="font-semibold text-slate-800 tabular-nums">
                                  {d.totalPdfs} PDF{d.totalPdfs === 1 ? '' : 's'}
                                </span>
                              </div>
                            ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}

        {/* USERS TAB */}
        {activeTab === 'users' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-2xl font-bold tracking-tight text-slate-900">Users</h3>
              <div className="flex items-center gap-2">
                {onBulkSetPoints && (
                  <button
                    type="button"
                    onClick={() => {
                      setBulkMode('add');
                      setBulkPointsInput('2');
                      setBulkNotifyUsers(true);
                      setBulkPointsOpen(true);
                    }}
                    className="px-3.5 py-2.5 text-sm font-semibold text-slate-700 bg-white hover:bg-slate-100 rounded-xl shadow-sm border border-slate-200 transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap min-h-[44px]"
                  >
                    <Scale className="w-4 h-4 text-sky-600" />
                    All Users Points
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setAddUserOpen(true)}
                  className="px-4 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl shadow-sm transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap min-h-[44px]"
                >
                  <Plus className="w-4 h-4" />
                  Add User
                </button>
              </div>
            </div>

            {/* Search Input */}
            <div className="flex items-center gap-2.5">
              <div className="relative flex-1">
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search by ID or username..."
                  className="w-full h-12 px-4 text-sm bg-white rounded-xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <button
                type="button"
                onClick={() => setQuery(query.trim())}
                aria-label="Search users"
                className="h-12 w-12 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center shrink-0 cursor-pointer"
              >
                <Search className="w-4 h-4" />
              </button>
            </div>

            {/* Compact Filter Tabs */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {[
                { key: 'all' as UserFilter, label: `All (${tgUsers.length})` },
                { key: 'active' as UserFilter, label: `Active (${tgUsers.filter((u) => u.isAdmin || u.points > 0).length})` },
                { key: 'zero' as UserFilter, label: `0 Points (${regularUsers.filter((u) => u.points <= 0).length})` },
                { key: 'requested' as UserFilter, label: `Requests (${pendingRequests.length})` },
              ].map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setFilter(item.key)}
                  className={`px-3.5 py-2 text-xs font-semibold rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
                    filter === item.key
                      ? 'bg-sky-600 text-white'
                      : 'bg-white text-slate-600 hover:text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {/* User Cards */}
            {filteredUsers.length === 0 ? (
              <div className="bg-white rounded-2xl shadow-sm p-8 text-center text-sm text-slate-500">
                No matching users found.
              </div>
            ) : (
              <div className="space-y-3">
                {filteredUsers.map((u) => (
                  <div
                    key={u.chatId}
                    className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-4 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-[16px] font-bold text-slate-900 truncate">
                        {u.displayName}
                      </p>
                      <p className="text-xs text-slate-500 font-mono mt-0.5 truncate">
                        ID: {u.chatId}
                      </p>
                      <p className="text-xs text-slate-600 mt-0.5 tabular-nums">
                        {u.isAdmin ? (
                          <span className="font-semibold text-sky-600">
                            Admin · Unlimited · {u.downloadsUsed} PDFs
                          </span>
                        ) : (
                          <>
                            Points: <span className="font-semibold text-slate-900">{u.points}</span>
                            <span className="mx-1.5 text-slate-300">·</span>
                            PDFs: <span className="font-semibold text-slate-900">{u.downloadsUsed}</span>
                          </>
                        )}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setDetailUser(u)}
                        className="px-3 py-2 min-h-[44px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Info className="w-4 h-4 text-sky-600" />
                        <span>Detail</span>
                      </button>

                      {!u.isAdmin && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setPointsUser(u);
                              setCustomPointsInput(String(u.points));
                            }}
                            className="px-3 py-2 min-h-[44px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer whitespace-nowrap"
                          >
                            <Scale className="w-4 h-4 text-slate-700" />
                            <span>Limit</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setConfirmDeleteUser(u)}
                            className="px-3.5 py-2 min-h-[44px] rounded-xl bg-rose-500 hover:bg-rose-600 text-white text-xs font-semibold flex items-center justify-center transition-colors cursor-pointer whitespace-nowrap"
                          >
                            Remove
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* NEWS TAB */}
        {activeTab === 'news' && (
          <div className="space-y-5">
            <h3 className="text-2xl font-bold tracking-tight text-slate-900">News &amp; Settings</h3>

            {(onExportBackup || onRestoreBackup) && (
              <section className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 space-y-4">
                <div>
                  <h4 className="text-base font-bold text-slate-900">Data Backup &amp; Restore</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Save all users, balances, today&apos;s downloads, and all-time PDF counts before deploying updates. Restoring merges counts without resetting newer downloads. You can also tap <span className="font-semibold text-slate-700">💾 Backup</span> or send <span className="font-mono font-semibold text-slate-700">/backup</span> on Telegram.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  {onExportBackup && (
                    <button
                      type="button"
                      disabled={busyKey === 'backup-export'}
                      onClick={async () => {
                        setBusyKey('backup-export');
                        setFeedback(null);
                        try {
                          const res = await onExportBackup();
                          setFeedback(
                            res.ok
                              ? { kind: 'ok', text: 'Backup file downloaded.' }
                              : { kind: 'err', text: res.error || 'Export failed.' }
                          );
                        } finally {
                          setBusyKey(null);
                        }
                      }}
                      className="px-4 py-2.5 min-h-[44px] text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
                    >
                      <Download className="w-4 h-4" />
                      {busyKey === 'backup-export' ? 'Exporting...' : 'Download Backup'}
                    </button>
                  )}
                  {onRestoreBackup && (
                    <label className="px-4 py-2.5 min-h-[44px] text-sm font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap">
                      <Upload className="w-4 h-4" />
                      {busyKey === 'backup-restore' ? 'Restoring...' : 'Restore / Merge Backup'}
                      <input
                        type="file"
                        accept="application/json,.json"
                        className="sr-only"
                        disabled={busyKey === 'backup-restore'}
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          setBusyKey('backup-restore');
                          setFeedback(null);
                          try {
                            const res = await onRestoreBackup(file);
                            setFeedback(
                              res.ok
                                ? {
                                    kind: 'ok',
                                    text: `Merged ${res.usersMerged ?? 0} users and ${res.pdfsMerged ?? 0} PDF records. All-Time total: ${res.totalAllTimePdfs ?? 0}.`,
                                  }
                                : { kind: 'err', text: res.error || 'Restore failed.' }
                            );
                          } finally {
                            setBusyKey(null);
                          }
                        }}
                      />
                    </label>
                  )}
                </div>
              </section>
            )}

            <section className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 space-y-4">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center shrink-0">
                  <Megaphone className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-base font-bold text-slate-900">Broadcast News</h4>
                  <p className="text-xs text-slate-500 tabular-nums">
                    Deliver announcement to {regularUsers.length} registered Telegram user{regularUsers.length === 1 ? '' : 's'}.
                  </p>
                </div>
              </div>

              <form onSubmit={(e) => void handleSendBroadcast(e)} className="space-y-3">
                <textarea
                  rows={5}
                  maxLength={3500}
                  value={newsText}
                  onChange={(e) => setNewsText(e.target.value)}
                  placeholder="Write news or announcement for all bot users..."
                  className="w-full px-4 py-3 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500 resize-none"
                />
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-slate-400 tabular-nums">{newsText.length}/3500</span>
                  <button
                    type="submit"
                    disabled={busyKey === 'broadcast' || !newsText.trim()}
                    className="px-5 py-2.5 min-h-[44px] text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
                  >
                    <Megaphone className="w-4 h-4" />
                    {busyKey === 'broadcast' ? 'Sending...' : 'Send News'}
                  </button>
                </div>
              </form>
            </section>

            <section className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.06)] p-5 space-y-4">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                  <Save className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-base font-bold text-slate-900">Bot Settings</h4>
                  <p className="text-xs text-slate-500">
                    One-time welcome bonus and support contact username.
                  </p>
                </div>
              </div>

              <form onSubmit={(e) => void handleSavePolicy(e)} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                    Starter Bonus Points (once per user)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    value={starterInput}
                    onChange={(e) => setStarterInput(e.target.value)}
                    className="w-full h-11 px-3.5 text-sm bg-slate-50 border border-slate-200 rounded-xl tabular-nums focus:outline-none focus:ring-2 focus:ring-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                    Admin Contact (@username)
                  </label>
                  <input
                    type="text"
                    value={contactInput}
                    onChange={(e) => setContactInput(e.target.value)}
                    placeholder="@admin"
                    className="w-full h-11 px-3.5 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500"
                  />
                </div>
                <div className="sm:col-span-2 flex justify-end">
                  <button
                    type="submit"
                    disabled={busyKey === 'settings'}
                    className="px-5 py-2.5 min-h-[44px] text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
                  >
                    <Save className="w-4 h-4" />
                    {busyKey === 'settings' ? 'Saving...' : 'Save Settings'}
                  </button>
                </div>
              </form>
            </section>
          </div>
        )}
      </div>

      {/* Bottom Tab Bar (Mobile & Telegram Mini App) */}
      <nav
        aria-label="Admin navigation"
        className={`fixed bottom-0 left-0 right-0 z-40 h-16 bg-white/95 backdrop-blur-md border-t border-slate-200 grid grid-cols-3 items-center ${
          isMiniApp ? '' : 'lg:hidden'
        }`}
      >
        {TAB_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setActiveTab(item.key)}
              className={`h-full flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                isActive ? 'text-sky-600' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[10px] font-bold tracking-wider">{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Add User Modal */}
      {addUserOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setAddUserOpen(false)}
        >
          <div
            className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <UserPlus className="w-5 h-5 text-sky-600" />
                <h4 className="text-lg font-bold text-slate-900">Add User</h4>
              </div>
              <button
                type="button"
                onClick={() => setAddUserOpen(false)}
                className="p-2 rounded-xl hover:bg-slate-100 text-slate-500 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={(e) => void handleRegisterUser(e)} className="space-y-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Telegram Chat ID
                </label>
                <input
                  type="text"
                  required
                  value={newUserId}
                  onChange={(e) => setNewUserId(e.target.value)}
                  placeholder="123456789"
                  className="w-full h-11 px-3.5 text-sm font-mono bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Display Name (optional)
                </label>
                <input
                  type="text"
                  value={newUserName}
                  onChange={(e) => setNewUserName(e.target.value)}
                  placeholder="Abebe Kebede"
                  className="w-full h-11 px-3.5 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Points
                </label>
                <input
                  type="number"
                  min={0}
                  max={10000}
                  value={newUserPoints}
                  onChange={(e) => setNewUserPoints(e.target.value)}
                  className="w-full h-11 px-3.5 text-sm tabular-nums bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <button
                type="submit"
                disabled={busyKey === 'add-user'}
                className="w-full h-12 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-xl transition-colors cursor-pointer"
              >
                {busyKey === 'add-user' ? 'Saving...' : 'Save User'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* User Detail Modal */}
      {detailUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setDetailUser(null)}
        >
          <div
            className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h4 className="text-lg font-bold text-slate-900">{detailUser.displayName}</h4>
                <p className="text-xs font-mono text-slate-500 mt-0.5">
                  @{detailUser.username || 'no_username'} · ID: {detailUser.chatId}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailUser(null)}
                className="p-2 rounded-xl hover:bg-slate-100 text-slate-500 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-slate-50 rounded-xl p-3.5">
                <p className="text-[11px] font-semibold text-slate-400 uppercase">Balance</p>
                <p className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                  {detailUser.isAdmin ? 'Unlimited' : `${detailUser.points} pts`}
                </p>
                {!detailUser.isAdmin && (
                  <p className="text-xs text-slate-500 tabular-nums">
                    {detailUser.balanceEtb ?? detailUser.points * 15} ETB
                  </p>
                )}
              </div>
              <div className="bg-slate-50 rounded-xl p-3.5">
                <p className="text-[11px] font-semibold text-slate-400 uppercase">Total PDFs</p>
                <p className="text-lg font-bold text-sky-600 tabular-nums mt-0.5">
                  {detailUser.downloadsUsed}
                </p>
                <p className="text-xs text-slate-500 tabular-nums">
                  Today: {detailUser.todayPdfs ?? 0} · 7d: {detailUser.weeklyPdfs ?? 0}
                </p>
              </div>
            </div>
            <div className="text-xs text-slate-600 space-y-1 border-t border-slate-100 pt-3 tabular-nums">
              <p>Language: <span className="font-semibold uppercase">{detailUser.language}</span></p>
              <p>Unique IDs verified: <span className="font-semibold">{detailUser.verifiedFans.length}</span></p>
              <p>Last active: <span className="font-semibold">{formatRelativeTime(detailUser.updatedAt)}</span></p>
            </div>
            {!detailUser.isAdmin && (
              <div className="flex items-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    const u = detailUser;
                    setDetailUser(null);
                    setPointsUser(u);
                    setCustomPointsInput(String(u.points));
                  }}
                  className="flex-1 h-11 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl cursor-pointer"
                >
                  Adjust Points
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteUser(detailUser)}
                  className="h-11 px-4 text-sm font-semibold text-white bg-rose-500 hover:bg-rose-600 rounded-xl cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Adjust Points / Limit Modal */}
      {pointsUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setPointsUser(null)}
        >
          <div
            className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h4 className="text-lg font-bold text-slate-900">{pointsUser.displayName}</h4>
                <p className="text-xs font-mono text-slate-500 mt-0.5">
                  ID: {pointsUser.chatId} · Current: {pointsUser.points} pts
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPointsUser(null)}
                className="p-2 rounded-xl hover:bg-slate-100 text-slate-500 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-semibold text-slate-500 uppercase">Quick Adjust</p>
              <div className="grid grid-cols-4 gap-2">
                {[1, 2, 5, 10].map((amt) => (
                  <button
                    key={`add-${amt}`}
                    type="button"
                    disabled={busyKey === `user-${pointsUser.chatId}`}
                    onClick={() => void handleQuickAdjust(pointsUser, amt)}
                    className="h-11 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white text-sm font-bold tabular-nums inline-flex items-center justify-center gap-0.5 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {amt}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-3 gap-2">
                {[-1, -2, -5].map((amt) => (
                  <button
                    key={`rem-${amt}`}
                    type="button"
                    disabled={busyKey === `user-${pointsUser.chatId}`}
                    onClick={() => void handleQuickAdjust(pointsUser, amt)}
                    className="h-11 rounded-xl bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-800 text-sm font-bold tabular-nums inline-flex items-center justify-center gap-0.5 cursor-pointer"
                  >
                    <Minus className="w-3.5 h-3.5" />
                    {Math.abs(amt)}
                  </button>
                ))}
              </div>
            </div>

            <div className="border-t border-slate-100 pt-4 space-y-2.5">
              <label className="block text-xs font-semibold text-slate-500 uppercase">
                Set Exact Balance
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={10000}
                  value={customPointsInput}
                  onChange={(e) => setCustomPointsInput(e.target.value)}
                  className="flex-1 h-11 px-3.5 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <button
                  type="button"
                  disabled={busyKey === `user-${pointsUser.chatId}`}
                  onClick={() => void handleSetExactPoints(pointsUser)}
                  className="h-11 px-5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-xl cursor-pointer whitespace-nowrap"
                >
                  Save
                </button>
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-600 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={notifyOnAdd}
                  onChange={(e) => setNotifyOnAdd(e.target.checked)}
                  className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                />
                Notify user on Telegram when points are added
              </label>
            </div>
          </div>
        </div>
      )}

      {/* Remove User Confirm Modal */}
      {confirmDeleteUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setConfirmDeleteUser(null)}
        >
          <div
            className="bg-white w-full max-w-sm rounded-2xl p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h4 className="text-lg font-bold text-slate-900">Remove User?</h4>
            <p className="text-sm text-slate-600">
              Remove <span className="font-semibold text-slate-900">{confirmDeleteUser.displayName}</span> (
              <span className="font-mono">{confirmDeleteUser.chatId}</span>) from the bot list?
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteUser(null)}
                className="px-4 h-10 text-sm font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyKey === `user-${confirmDeleteUser.chatId}`}
                onClick={() => void handleDeleteUser(confirmDeleteUser)}
                className="px-4 h-10 text-sm font-semibold text-white bg-rose-500 hover:bg-rose-600 disabled:opacity-50 rounded-xl cursor-pointer"
              >
                {busyKey === `user-${confirmDeleteUser.chatId}` ? 'Removing...' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Proof Screenshot Lightbox Modal */}
      {proofModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/75 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={closeProofModal}
        >
          <div
            className="bg-white rounded-2xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h4 className="text-sm font-bold text-slate-900 truncate">
                  Transfer Screenshot — {proofModal.req.displayName}
                </h4>
                <p className="text-xs font-mono text-slate-500">ID: {proofModal.req.chatId}</p>
              </div>
              <button
                type="button"
                onClick={closeProofModal}
                className="p-2 rounded-xl hover:bg-slate-100 text-slate-500 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 overflow-auto flex items-center justify-center bg-slate-50 min-h-[240px]">
              {proofModal.loading ? (
                <p className="text-sm text-slate-500">Loading screenshot...</p>
              ) : proofModal.error ? (
                <p className="text-sm text-rose-700 text-center">{proofModal.error}</p>
              ) : proofModal.imageUrl ? (
                <img
                  src={proofModal.imageUrl}
                  alt={`Payment proof from ${proofModal.req.displayName}`}
                  referrerPolicy="no-referrer"
                  className="max-h-[65vh] w-auto rounded-xl object-contain"
                />
              ) : null}
            </div>
          </div>
        </div>
      )}
      {/* Bulk Add / Set All Users Points Modal */}
      {bulkPointsOpen && onBulkSetPoints && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setBulkPointsOpen(false)}
        >
          <div
            className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Scale className="w-5 h-5 text-sky-600" />
                <h4 className="text-lg font-bold text-slate-900">All Users Points</h4>
              </div>
              <button
                type="button"
                onClick={() => setBulkPointsOpen(false)}
                className="p-2 rounded-xl hover:bg-slate-100 text-slate-500 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
              <button
                type="button"
                onClick={() => {
                  setBulkMode('add');
                  if (bulkPointsInput === '0') setBulkPointsInput('2');
                }}
                className={`py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  bulkMode === 'add' ? 'bg-white text-sky-600 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                + Add to All Balances
              </button>
              <button
                type="button"
                onClick={() => setBulkMode('set')}
                className={`py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  bulkMode === 'set' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Set Exact for All
              </button>
            </div>

            <p className="text-xs text-slate-500 leading-relaxed">
              {bulkMode === 'add'
                ? `Adds points on top of existing balances for all ${regularUsers.length} regular user${regularUsers.length === 1 ? '' : 's'} (admins keep Unlimited).`
                : `Sets every regular user's balance (${regularUsers.length} user${regularUsers.length === 1 ? '' : 's'}) to the exact number below.`}
            </p>

            <div className="grid grid-cols-4 gap-2">
              {(bulkMode === 'add' ? [1, 2, 5, 10] : [0, 1, 2, 5]).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setBulkPointsInput(String(preset))}
                  className={`h-11 rounded-xl text-sm font-bold tabular-nums cursor-pointer transition-colors ${
                    bulkPointsInput === String(preset)
                      ? 'bg-sky-600 text-white'
                      : 'bg-slate-100 hover:bg-slate-200 text-slate-800'
                  }`}
                >
                  {bulkMode === 'add' ? `+${preset}` : preset === 0 ? '0 (Clear)' : `${preset} pts`}
                </button>
              ))}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                {bulkMode === 'add' ? 'Points to Add (1 – 10000)' : 'Exact Points per User (0 – 10000)'}
              </label>
              <input
                type="number"
                min={bulkMode === 'add' ? 1 : 0}
                max={10000}
                value={bulkPointsInput}
                onChange={(e) => setBulkPointsInput(e.target.value)}
                className="w-full h-11 px-3.5 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={bulkNotifyUsers}
                onChange={(e) => setBulkNotifyUsers(e.target.checked)}
                className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
              />
              Notify users on Telegram when points increase
            </label>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setBulkPointsOpen(false)}
                className="flex-1 h-11 text-sm font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyKey === 'bulk-points'}
                onClick={async () => {
                  const target = Math.floor(Number(bulkPointsInput));
                  const minVal = bulkMode === 'add' ? 1 : 0;
                  if (!Number.isFinite(target) || target < minVal || target > 10000) {
                    setFeedback({ kind: 'err', text: `Enter a valid point amount between ${minVal} and 10000.` });
                    return;
                  }
                  setBusyKey('bulk-points');
                  setFeedback(null);
                  try {
                    const res = await onBulkSetPoints({
                      mode: bulkMode,
                      points: target,
                      notifyUsers: bulkNotifyUsers,
                    });
                    if (res.ok) {
                      setBulkPointsOpen(false);
                      setFeedback({
                        kind: 'ok',
                        text:
                          bulkMode === 'add'
                            ? `Added +${res.addedPoints ?? target} pts to ${res.updatedCount ?? 0} users${res.notifiedCount ? ` (${res.notifiedCount} notified)` : ''}.`
                            : `Updated ${res.updatedCount ?? 0} of ${res.totalUsers ?? 0} users to ${res.setPoints ?? target} pts${res.notifiedCount ? ` (${res.notifiedCount} notified)` : ''}.`,
                      });
                    } else {
                      setFeedback({ kind: 'err', text: res.error || 'Bulk update failed.' });
                    }
                  } finally {
                    setBusyKey(null);
                  }
                }}
                className="flex-1 h-11 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-xl cursor-pointer"
              >
                {busyKey === 'bulk-points' ? 'Updating...' : bulkMode === 'add' ? 'Add to All' : 'Apply to All'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
