import { useEffect, useState } from 'react';
import {
  Calendar,
  Check,
  Image as ImageIcon,
  Lock,
  Megaphone,
  Minus,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  UserPlus,
  X,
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
}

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
  onRequireAuth,
  onRefresh,
  onAdjustPoints,
  onAddUser,
  onRemoveUser,
  onBroadcastNews,
  onResolveRequest,
  onSaveSettings,
  onFetchProof,
}: AdminDashboardProps) {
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

  const [newUserId, setNewUserId] = useState('');
  const [newUserName, setNewUserName] = useState('');
  const [newUserPoints, setNewUserPoints] = useState('2');

  const [newsText, setNewsText] = useState('');
  const [customUserChatId, setCustomUserChatId] = useState<string | null>(null);
  const [customUserAmount, setCustomUserAmount] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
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

  if (!adminAuthenticated) {
    return (
      <section className="bg-white border border-slate-200 rounded-xl p-10 md:p-14 text-center max-w-xl mx-auto my-10">
        <div className="w-12 h-12 rounded-xl bg-teal-50 text-teal-700 flex items-center justify-center mx-auto mb-5">
          <Lock className="w-5 h-5" />
        </div>
        <h2 className="text-xl font-semibold text-slate-900">Admin Dashboard</h2>
        <p className="text-sm text-slate-600 mt-2 leading-relaxed">
          Private operator workspace. New Telegram users auto-join with a one-time 2-point starter bonus, while you approve Buy Points requests, manage balances, and broadcast news to all users.
        </p>
        <div className="mt-6 grid grid-cols-3 gap-4 border-t border-slate-200 pt-6 text-left">
          <div>
            <p className="text-xs text-slate-500">Starter Bonus</p>
            <p className="text-sm font-semibold text-slate-900 mt-0.5">2 pts (Once)</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Admin Account</p>
            <p className="text-sm font-semibold text-teal-700 mt-0.5">Unlimited</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Re-downloads</p>
            <p className="text-sm font-semibold text-slate-900 mt-0.5">Free (0 pts)</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRequireAuth}
          className="mt-7 px-6 py-2.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
        >
          {claimRequired ? 'Set Admin Passcode' : 'Sign In as Admin'}
        </button>
      </section>
    );
  }

  const pendingRequests = pointRequests.filter((r) => r.status === 'pending');
  const pendingChatIds = new Set(pendingRequests.map((r) => r.chatId));

  const filteredUsers = users.filter((u) => {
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
          text: `Saved: new users get ${Math.floor(parsedStarter)} starter point(s) once (exact balance preserved if they leave and restart).`,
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
              ? `Added +${pointsToAdd} point${pointsToAdd === 1 ? '' : 's'} for ${req.displayName}${res.notified ? ' and notified them on Telegram' : ''}.`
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
      setFeedback({ kind: 'err', text: 'Enter a valid numeric Telegram User ID (e.g. 123456789).' });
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
            ? `Added User ID ${trimmedId} with ${parsedPoints} point${parsedPoints === 1 ? '' : 's'}${res.notified ? ' (notified on Telegram)' : ''}.`
            : `Updated existing User ID ${trimmedId}${parsedPoints > 0 ? ` (+${parsedPoints} pts added)` : ''}.`,
        });
        setNewUserId('');
        setNewUserName('');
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
              ? 'No Telegram users in the bot yet.'
              : `News delivered to ${res.sentCount ?? 0} of ${res.totalTargets ?? 0} user${(res.totalTargets ?? 0) === 1 ? '' : 's'}${res.failedCount ? ` (${res.failedCount} failed)` : ''}.`,
        });
        if ((res.sentCount ?? 0) > 0) {
          setNewsText('');
        }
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
              ? `Added ${deltaPoints} point${deltaPoints === 1 ? '' : 's'} to ${user.displayName}${res.notified ? ' (Telegram notification sent)' : ''}.`
              : `Removed ${Math.abs(deltaPoints)} point${Math.abs(deltaPoints) === 1 ? '' : 's'} from ${user.displayName}.`,
        });
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Failed to adjust points.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleSetCustomUserPoints = async (user: BotUser) => {
    const val = Math.floor(Number(customUserAmount));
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
          text: `Set ${user.displayName} balance to ${val} point${val === 1 ? '' : 's'}${res.notified ? ' (notified on Telegram)' : ''}.`,
        });
        setCustomUserChatId(null);
        setCustomUserAmount('');
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Failed to set points.' });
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
        setConfirmDeleteId(null);
        setFeedback({ kind: 'ok', text: `Removed user ${user.displayName} (${user.chatId}).` });
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not remove user.' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Users, Point Requests &amp; News</h2>
          <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
            Starter bonus: {settings?.starterPoints ?? 2} pts once per user
            <span className="mx-1.5" aria-hidden="true">·</span>
            Admin: Unlimited
            <span className="mx-1.5" aria-hidden="true">·</span>
            Re-downloads free
          </p>
        </div>

        <button
          type="button"
          disabled={loading}
          onClick={() => void onRefresh()}
          className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors inline-flex items-center gap-1.5 self-start sm:self-auto whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Data
        </button>
      </div>

      {/* 4-Column Full-Width KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => setFilter('all')}
          className="bg-white border border-slate-200 hover:border-slate-300 rounded-xl p-5 text-left transition-colors cursor-pointer"
        >
          <p className="text-xs font-medium text-slate-500">All Telegram Users</p>
          <p className="text-3xl font-semibold text-slate-900 tabular-nums mt-2">
            {stats?.totalUsers ?? 0}
          </p>
          <p className="text-xs text-slate-500 mt-1.5">{stats?.activeUsersWithPoints ?? 0} active</p>
        </button>

        <button
          type="button"
          onClick={() => setFilter('requested')}
          className="bg-white border border-slate-200 hover:border-slate-300 rounded-xl p-5 text-left transition-colors cursor-pointer"
        >
          <p className="text-xs font-medium text-slate-500">Buy Points Requests</p>
          <p
            className={`text-3xl font-semibold tabular-nums mt-2 ${
              pendingRequests.length > 0 ? 'text-amber-700' : 'text-slate-900'
            }`}
          >
            {pendingRequests.length}
          </p>
          <p className="text-xs text-slate-500 mt-1.5">Pending top-up approvals</p>
        </button>

        <button
          type="button"
          onClick={() => setFilter('zero')}
          className="bg-white border border-slate-200 hover:border-slate-300 rounded-xl p-5 text-left transition-colors cursor-pointer"
        >
          <p className="text-xs font-medium text-slate-500">Out of Points (0)</p>
          <p
            className={`text-3xl font-semibold tabular-nums mt-2 ${
              (stats?.outOfPointsUsers ?? 0) > 0 ? 'text-red-700' : 'text-slate-900'
            }`}
          >
            {stats?.outOfPointsUsers ?? 0}
          </p>
          <p className="text-xs text-slate-500 mt-1.5">Blocked from new PDFs</p>
        </button>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Today&apos;s PDFs</p>
          <p className="text-3xl font-semibold text-teal-700 tabular-nums mt-2">
            {stats?.pdfsToday ?? 0}
          </p>
          <p className="text-xs text-slate-500 tabular-nums mt-1.5">
            7d: {stats?.pdfsWeek ?? 0}
            <span className="mx-1.5" aria-hidden="true">·</span>
            Mo: {stats?.pdfsMonth ?? 0}
            <span className="mx-1.5" aria-hidden="true">·</span>
            All: {stats?.totalPdfsDelivered ?? 0}
          </p>
        </div>
      </div>

      {feedback && (
        <div
          className={`px-4 py-3 rounded-lg border text-sm flex items-center justify-between gap-4 ${
            feedback.kind === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-xs opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            aria-label="Dismiss message"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Daily, Weekly & Monthly PDF Activity Report */}
      {(() => {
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
            if (existing) {
              existing.count += u.count;
            } else {
              weekUserMap.set(u.chatId, { ...u });
            }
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

        return (
          <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="p-5 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-teal-700" />
                  <h3 className="text-base font-semibold text-slate-900">
                    Daily, Weekly &amp; Monthly PDF Activity
                  </h3>
                </div>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  Check total PDFs per period, downloads per user, and each user&apos;s remaining balance (Ethiopia GMT+3).
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                  {[
                    { key: 'daily' as ReportTab, label: `Daily (${stats?.pdfsToday ?? 0})` },
                    { key: 'weekly' as ReportTab, label: `Weekly (${stats?.pdfsWeek ?? 0})` },
                    { key: 'monthly' as ReportTab, label: `Monthly (${stats?.pdfsMonth ?? 0})` },
                  ].map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setReportTab(tab.key)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer tabular-nums ${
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
                    className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600"
                  >
                    {dailySummaries.map((d) => (
                      <option key={d.dateKey} value={d.dateKey}>
                        {d.dateKey === stats?.todayDateKey ? `${d.label} (Today)` : d.label} — {d.totalPdfs} PDFs
                      </option>
                    ))}
                  </select>
                )}

                {reportTab === 'monthly' && monthlySummaries.length > 0 && (
                  <select
                    value={activeMonth?.monthKey || ''}
                    onChange={(e) => setSelectedMonthKey(e.target.value)}
                    aria-label="Select month"
                    className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600"
                  >
                    {monthlySummaries.map((m) => (
                      <option key={m.monthKey} value={m.monthKey}>
                        {m.label} — {m.totalPdfs} PDFs
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            {reportTab === 'daily' && (
              <div className="p-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-4 bg-slate-50 border border-slate-200 rounded-lg px-4 py-3">
                  <div>
                    <p className="text-xs text-slate-500">Selected Date</p>
                    <p className="text-sm font-semibold text-slate-900">
                      {activeDay?.label || 'Today'}
                      {activeDay?.dateKey === stats?.todayDateKey ? ' (Today)' : ''}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-500">Total PDFs on This Day</p>
                    <p className="text-2xl font-bold text-teal-700 tabular-nums">
                      {activeDay?.totalPdfs ?? 0}
                    </p>
                  </div>
                </div>

                {!activeDay || activeDay.users.length === 0 ? (
                  <p className="text-sm text-slate-500 text-center py-4">
                    No PDFs downloaded on {activeDay?.label || 'this day'}.
                  </p>
                ) : (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                    <div className="lg:col-span-7 overflow-x-auto border border-slate-200 rounded-lg">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                            <th className="py-2.5 px-3.5">User</th>
                            <th className="py-2.5 px-3.5 text-right">PDFs on Day</th>
                            <th className="py-2.5 px-3.5 text-right">Total PDFs</th>
                            <th className="py-2.5 px-3.5 text-right">Remaining Balance</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 text-sm">
                          {activeDay.users.map((u) => {
                            const fullUser = userById.get(u.chatId);
                            return (
                              <tr key={u.chatId} className="hover:bg-slate-50">
                                <td className="py-2.5 px-3.5">
                                  <p className="font-medium text-slate-900">{u.displayName}</p>
                                  <p className="text-xs text-slate-500 font-mono">
                                    @{u.username} · {u.chatId}
                                  </p>
                                </td>
                                <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-semibold text-teal-700">
                                  {u.count}
                                </td>
                                <td className="py-2.5 px-3.5 text-right font-mono tabular-nums text-slate-600">
                                  {fullUser?.downloadsUsed ?? u.count}
                                </td>
                                <td className="py-2.5 px-3.5 text-right font-mono tabular-nums">
                                  {u.isAdmin ? (
                                    <span className="text-teal-700 font-semibold">Unlimited</span>
                                  ) : (
                                    <span className={u.remainingPoints <= 0 ? 'text-red-700 font-semibold' : 'text-slate-900 font-semibold'}>
                                      {u.remainingPoints} pts ({u.remainingBirr} ETB)
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div className="lg:col-span-5 border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-600">
                        Downloads Log ({dayPdfs.length})
                      </div>
                      <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
                        {dayPdfs.map((rec) => {
                          const who = userById.get(rec.chatId)?.displayName || rec.chatId;
                          return (
                            <div key={rec.id} className="px-3.5 py-2.5 text-xs flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <p className="font-medium text-slate-900 truncate">{rec.fullName}</p>
                                <p className="text-slate-500 truncate">
                                  {who} · {rec.fanMasked}
                                </p>
                              </div>
                              <div className="text-right shrink-0 tabular-nums">
                                <p className="font-mono text-slate-700">{formatAddisTimeClient(rec.createdAt)}</p>
                                <p className="text-slate-500">
                                  {rec.pointsDeducted > 0 ? '-1 pt' : 'Free'}
                                </p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {reportTab === 'weekly' && (
              <div className="p-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-4 bg-slate-50 border border-slate-200 rounded-lg px-4 py-3">
                  <div>
                    <p className="text-xs text-slate-500">Period</p>
                    <p className="text-sm font-semibold text-slate-900">Last 7 Days (Ethiopia GMT+3)</p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-500">Total Weekly PDFs</p>
                    <p className="text-2xl font-bold text-teal-700 tabular-nums">{stats?.pdfsWeek ?? 0}</p>
                  </div>
                </div>

                {weekDays.filter((d) => d.totalPdfs > 0).length === 0 ? (
                  <p className="text-sm text-slate-500 text-center py-4">No PDFs downloaded in the last 7 days.</p>
                ) : (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                    <div className="lg:col-span-5 border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-600">
                        Day-by-Day Totals
                      </div>
                      <div className="divide-y divide-slate-100">
                        {weekDays.map((day) => (
                          <div key={day.dateKey} className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
                            <div className="min-w-0">
                              <p className="font-semibold text-slate-900">
                                {day.label}
                                {day.dateKey === stats?.todayDateKey ? ' (Today)' : ''}
                              </p>
                              <p className="text-slate-500 truncate">
                                {day.users.length > 0
                                  ? day.users.map((u) => `${u.displayName} (${u.count})`).join(', ')
                                  : 'No downloads'}
                              </p>
                            </div>
                            <span className="font-mono tabular-nums font-semibold text-teal-700 shrink-0">
                              {day.totalPdfs} PDF{day.totalPdfs === 1 ? '' : 's'}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="lg:col-span-7 overflow-x-auto border border-slate-200 rounded-lg">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                            <th className="py-2.5 px-3.5">User</th>
                            <th className="py-2.5 px-3.5 text-right">7-Day PDFs</th>
                            <th className="py-2.5 px-3.5 text-right">Remaining Balance</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 text-sm">
                          {weekUsers.map((u) => (
                            <tr key={u.chatId} className="hover:bg-slate-50">
                              <td className="py-2.5 px-3.5">
                                <p className="font-medium text-slate-900">{u.displayName}</p>
                                <p className="text-xs text-slate-500 font-mono">@{u.username} · {u.chatId}</p>
                              </td>
                              <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-semibold text-teal-700">
                                {u.count}
                              </td>
                              <td className="py-2.5 px-3.5 text-right font-mono tabular-nums">
                                {u.isAdmin ? (
                                  <span className="text-teal-700 font-semibold">Unlimited</span>
                                ) : (
                                  <span className={u.remainingPoints <= 0 ? 'text-red-700 font-semibold' : 'text-slate-900 font-semibold'}>
                                    {u.remainingPoints} pts ({u.remainingBirr} ETB)
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {reportTab === 'monthly' && (
              <div className="p-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-4 bg-slate-50 border border-slate-200 rounded-lg px-4 py-3">
                  <div>
                    <p className="text-xs text-slate-500">Selected Month</p>
                    <p className="text-sm font-semibold text-slate-900">{activeMonth?.label || 'This Month'}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-500">Total Monthly PDFs</p>
                    <p className="text-2xl font-bold text-teal-700 tabular-nums">
                      {activeMonth?.totalPdfs ?? 0}
                    </p>
                  </div>
                </div>

                {!activeMonth || activeMonth.users.length === 0 ? (
                  <p className="text-sm text-slate-500 text-center py-4">
                    No PDFs downloaded in {activeMonth?.label || 'this month'}.
                  </p>
                ) : (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                    <div className="lg:col-span-5 border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-600">
                        Daily Breakdown in {activeMonth.label}
                      </div>
                      <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                        {monthDays.map((day) => (
                          <div key={day.dateKey} className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
                            <div className="min-w-0">
                              <p className="font-semibold text-slate-900">{day.label}</p>
                              <p className="text-slate-500 truncate">
                                {day.users.length > 0
                                  ? day.users.map((u) => `${u.displayName} (${u.count})`).join(', ')
                                  : 'No downloads'}
                              </p>
                            </div>
                            <span className="font-mono tabular-nums font-semibold text-teal-700 shrink-0">
                              {day.totalPdfs} PDF{day.totalPdfs === 1 ? '' : 's'}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="lg:col-span-7 overflow-x-auto border border-slate-200 rounded-lg">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                            <th className="py-2.5 px-3.5">User</th>
                            <th className="py-2.5 px-3.5 text-right">Month PDFs</th>
                            <th className="py-2.5 px-3.5 text-right">Remaining Balance</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 text-sm">
                          {activeMonth.users.map((u) => (
                            <tr key={u.chatId} className="hover:bg-slate-50">
                              <td className="py-2.5 px-3.5">
                                <p className="font-medium text-slate-900">{u.displayName}</p>
                                <p className="text-xs text-slate-500 font-mono">@{u.username} · {u.chatId}</p>
                              </td>
                              <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-semibold text-teal-700">
                                {u.count}
                              </td>
                              <td className="py-2.5 px-3.5 text-right font-mono tabular-nums">
                                {u.isAdmin ? (
                                  <span className="text-teal-700 font-semibold">Unlimited</span>
                                ) : (
                                  <span className={u.remainingPoints <= 0 ? 'text-red-700 font-semibold' : 'text-slate-900 font-semibold'}>
                                    {u.remainingPoints} pts ({u.remainingBirr} ETB)
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        );
      })()}

      {/* Pending Point Top-Up Requests */}
      {pendingRequests.length > 0 && (
        <section className="bg-white border border-amber-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Buy Points Requests ({pendingRequests.length})
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Tap an amount to credit points immediately and notify the user on Telegram.
              </p>
            </div>
          </div>
          <div className="divide-y divide-slate-100">
            {pendingRequests.map((req) => {
              const reqUser = users.find((u) => u.chatId === req.chatId);
              const isBusy = busyKey === `req-${req.id}`;
              return (
                <div
                  key={req.id}
                  className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-slate-900">{req.displayName}</span>
                      <span className="text-xs text-slate-500">@{req.username}</span>
                      <span className="text-xs font-mono text-slate-500">ID: {req.chatId}</span>
                      {req.hasProof ? (
                        <button
                          type="button"
                          onClick={() => void openProofModal(req)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <ImageIcon className="w-3 h-3" />
                          View Screenshot
                        </button>
                      ) : (
                        <span className="text-xs text-amber-700 font-medium">No screenshot</span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 mt-1 tabular-nums">
                      Current balance: <span className="font-semibold text-slate-800">{reqUser?.points ?? 0} pts</span>
                      <span className="mx-1.5" aria-hidden="true">·</span>
                      Requested {formatRelativeTime(req.proofSubmittedAt || req.createdAt)}
                      {req.proofCaption ? (
                        <>
                          <span className="mx-1.5" aria-hidden="true">·</span>
                          <span className="text-slate-700">Note: {req.proofCaption}</span>
                        </>
                      ) : null}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {[1, 2, 5, 10].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleResolve(req, 'approve', amt)}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap tabular-nums"
                      >
                        <Check className="w-3 h-3" />+{amt} pt{amt === 1 ? '' : 's'}
                      </button>
                    ))}
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleResolve(req, 'dismiss')}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md transition-colors cursor-pointer whitespace-nowrap"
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

      {/* Broadcast News + Optional Add User by ID */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center gap-2 mb-2.5">
            <Megaphone className="w-4 h-4 text-teal-700" />
            <h3 className="text-sm font-semibold text-slate-900">Broadcast News to All Users</h3>
          </div>
          <p className="text-xs text-slate-500 mb-3">
            Send announcements or updates to all active Telegram users immediately.
          </p>

          <form onSubmit={(e) => void handleSendBroadcast(e)} className="space-y-3">
            <textarea
              rows={3}
              maxLength={3500}
              value={newsText}
              onChange={(e) => setNewsText(e.target.value)}
              placeholder="Write news or announcement for all users..."
              className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600 resize-none"
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500 tabular-nums">
                {newsText.length}/3500 chars
              </span>
              <button
                type="submit"
                disabled={busyKey === 'broadcast' || !newsText.trim()}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Megaphone className="w-3.5 h-3.5" />
                {busyKey === 'broadcast' ? 'Sending...' : 'Send News'}
              </button>
            </div>
          </form>
        </section>

        <section className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center gap-2 mb-2.5">
            <UserPlus className="w-4 h-4 text-teal-700" />
            <h3 className="text-sm font-semibold text-slate-900">Add or Top Up User by Telegram ID</h3>
          </div>
          <p className="text-xs text-slate-500 mb-4">
            New Telegram users join automatically when they press <span className="font-mono">/start</span>. You can also add or credit a User ID directly here.
          </p>

          <form onSubmit={(e) => void handleRegisterUser(e)} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
              <div className="sm:col-span-5">
                <label htmlFor="new-user-id" className="block text-xs font-medium text-slate-700 mb-1">
                  User ID (Chat ID)
                </label>
                <input
                  id="new-user-id"
                  type="text"
                  value={newUserId}
                  onChange={(e) => setNewUserId(e.target.value)}
                  placeholder="e.g. 5820941123"
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>
              <div className="sm:col-span-4">
                <label htmlFor="new-user-name" className="block text-xs font-medium text-slate-700 mb-1">
                  Name (optional)
                </label>
                <input
                  id="new-user-name"
                  type="text"
                  maxLength={64}
                  value={newUserName}
                  onChange={(e) => setNewUserName(e.target.value)}
                  placeholder="Auto from Telegram"
                  className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>
              <div className="sm:col-span-3">
                <label htmlFor="new-user-points" className="block text-xs font-medium text-slate-700 mb-1">
                  Points
                </label>
                <input
                  id="new-user-points"
                  type="number"
                  min={0}
                  max={10000}
                  value={newUserPoints}
                  onChange={(e) => setNewUserPoints(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busyKey === 'add-user' || !newUserId.trim()}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <UserPlus className="w-3.5 h-3.5" />
                {busyKey === 'add-user' ? 'Saving...' : 'Add / Credit User'}
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* Starter Bonus & Admin Contact Settings Bar */}
      <form
        onSubmit={(e) => void handleSavePolicy(e)}
        className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-end justify-between gap-4"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 flex-1">
          <div>
            <label htmlFor="starter-points" className="block text-xs font-medium text-slate-700 mb-1.5">
              Free Starter Points (1x per new user)
            </label>
            <input
              id="starter-points"
              type="number"
              min={0}
              max={1000}
              value={starterInput}
              onChange={(e) => setStarterInput(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>
          <div>
            <label htmlFor="admin-contact" className="block text-xs font-medium text-slate-700 mb-1.5">
              Admin Contact Shown on Buy Points
            </label>
            <input
              id="admin-contact"
              type="text"
              maxLength={120}
              value={contactInput}
              onChange={(e) => setContactInput(e.target.value)}
              placeholder="@YourAdminUsername or 0911..."
              className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={busyKey === 'settings'}
          className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors inline-flex items-center gap-1.5 self-start lg:self-auto whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Save className="w-3.5 h-3.5" />
          {busyKey === 'settings' ? 'Saving...' : 'Save Policy'}
        </button>
      </form>

      {/* Full Users Directory & Quick Point Control Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-200 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900">User Accounts &amp; Points</h3>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Showing {filteredUsers.length} of {users.length} accounts (saved balances stay exact across leave &amp; restart)
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={notifyOnAdd}
                  onChange={(e) => setNotifyOnAdd(e.target.checked)}
                  className="rounded border-slate-300 text-teal-700 focus:ring-teal-600"
                />
                Notify user on Telegram when adding
              </label>

              <div className="relative w-full sm:w-64">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search name, @user, or User ID..."
                  className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>
            </div>
          </div>

          {/* Segmented Filter Tabs */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
            {[
              { key: 'all' as UserFilter, label: `All (${users.length})` },
              { key: 'requested' as UserFilter, label: `Requested (${pendingRequests.length})` },
              {
                key: 'zero' as UserFilter,
                label: `0 Points (${users.filter((u) => !u.isAdmin && u.points <= 0).length})`,
              },
              {
                key: 'active' as UserFilter,
                label: `With Points (${users.filter((u) => u.isAdmin || u.points > 0).length})`,
              },
            ].map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer tabular-nums ${
                  filter === tab.key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {loading && users.length === 0 ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="h-11 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm text-slate-600">No users match this filter.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                  <th className="py-3 px-4">User ID</th>
                  <th className="py-3 px-4">User</th>
                  <th className="py-3 px-4">State</th>
                  <th className="py-3 px-4 text-right">Points Used</th>
                  <th className="py-3 px-4 text-right">PDFs (Today / Total)</th>
                  <th className="py-3 px-4 text-right">Points Left</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredUsers.map((user) => {
                  const isBusy = busyKey === `user-${user.chatId}`;
                  const isEditingCustom = customUserChatId === user.chatId;
                  const isConfirmingDelete = confirmDeleteId === user.chatId;
                  const hasPendingReq = pendingChatIds.has(user.chatId);
                  const canDelete = !user.isAdmin && user.chatId !== 'web-console';
                  return (
                    <tr key={user.chatId} className="hover:bg-slate-50 transition-colors">
                      <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600">
                        {user.chatId}
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-medium text-slate-900">{user.displayName}</p>
                        <p className="text-xs text-slate-500">
                          @{user.username}
                          <span className="mx-1.5" aria-hidden="true">·</span>
                          {formatRelativeTime(user.updatedAt)}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-xs font-medium whitespace-nowrap">
                        {user.isAdmin ? (
                          <span className="text-teal-700">Admin · Unlimited</span>
                        ) : hasPendingReq ? (
                          <span className="text-amber-700">Requested top-up</span>
                        ) : user.points <= 0 ? (
                          <span className="text-red-700">Out of points</span>
                        ) : (
                          <span className="text-emerald-700">Active</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">
                        {user.verifiedFans?.length ?? 0}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500">
                        <span className={(user.todayPdfs ?? 0) > 0 ? 'font-semibold text-teal-700' : ''}>
                          {user.todayPdfs ?? 0}
                        </span>
                        {' / '}
                        {user.downloadsUsed}
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-mono tabular-nums font-semibold ${
                          user.isAdmin
                            ? 'text-teal-700'
                            : user.points <= 0
                              ? 'text-red-700'
                              : 'text-slate-900'
                        }`}
                      >
                        {user.isAdmin ? (
                          'Unlimited'
                        ) : (
                          <div>
                            <span>{user.points} pts</span>
                            <p className="text-[11px] font-normal text-slate-500">{user.balanceEtb} ETB</p>
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right">
                        {isEditingCustom ? (
                          <div className="inline-flex items-center gap-1.5">
                            <input
                              type="number"
                              min={0}
                              max={10000}
                              value={customUserAmount}
                              onChange={(e) => setCustomUserAmount(e.target.value)}
                              placeholder="Set pts"
                              className="w-20 px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-teal-600"
                            />
                            <button
                              type="button"
                              disabled={isBusy || customUserAmount === ''}
                              onClick={() => void handleSetCustomUserPoints(user)}
                              className="px-2.5 py-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md cursor-pointer whitespace-nowrap"
                            >
                              Set
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setCustomUserChatId(null);
                                setCustomUserAmount('');
                              }}
                              className="p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
                              aria-label="Cancel custom edit"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex flex-wrap items-center justify-end gap-1">
                            {[1, 2, 5].map((amt) => (
                              <button
                                key={`rem-${amt}`}
                                type="button"
                                disabled={isBusy || user.points <= 0 || Boolean(user.isAdmin)}
                                onClick={() => void handleQuickAdjust(user, -amt)}
                                className="px-2 py-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 disabled:opacity-40 rounded-md transition-colors inline-flex items-center gap-0.5 cursor-pointer whitespace-nowrap tabular-nums"
                                title={`Remove ${amt} point${amt === 1 ? '' : 's'}`}
                              >
                                <Minus className="w-3 h-3" />
                                {amt}
                              </button>
                            ))}
                            <span className="w-px h-4 bg-slate-200 mx-0.5" aria-hidden="true" />
                            {[1, 2, 5, 10].map((amt) => (
                              <button
                                key={`add-${amt}`}
                                type="button"
                                disabled={isBusy || Boolean(user.isAdmin)}
                                onClick={() => void handleQuickAdjust(user, amt)}
                                className="px-2 py-1 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 rounded-md transition-colors inline-flex items-center gap-0.5 cursor-pointer whitespace-nowrap tabular-nums"
                                title={`Add ${amt} point${amt === 1 ? '' : 's'}`}
                              >
                                <Plus className="w-3 h-3" />
                                {amt}
                              </button>
                            ))}
                            <button
                              type="button"
                              disabled={isBusy || Boolean(user.isAdmin)}
                              onClick={() => {
                                setCustomUserChatId(user.chatId);
                                setCustomUserAmount(String(user.points));
                              }}
                              className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                            >
                              Set
                            </button>
                            {canDelete && (
                              isConfirmingDelete ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleDeleteUser(user)}
                                    className="px-2 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer whitespace-nowrap"
                                  >
                                    Confirm
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
                                    aria-label="Cancel remove user"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setConfirmDeleteId(user.chatId)}
                                  className="p-1.5 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-md transition-colors cursor-pointer"
                                  title="Remove user"
                                  aria-label={`Remove ${user.displayName}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Transfer Screenshot Modal */}
      {proofModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={closeProofModal}
        >
          <div
            className="bg-white rounded-xl max-w-2xl w-full max-h-[90vh] overflow-hidden shadow-xl flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <h4 className="text-sm font-semibold text-slate-900 truncate">
                  Payment Transfer Screenshot — {proofModal.req.displayName}
                </h4>
                <p className="text-xs text-slate-500 font-mono">
                  @{proofModal.req.username} · ID: {proofModal.req.chatId}
                </p>
              </div>
              <button
                type="button"
                onClick={closeProofModal}
                className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md cursor-pointer"
                aria-label="Close screenshot preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex-1 flex flex-col items-center justify-center bg-slate-50 min-h-[260px]">
              {proofModal.loading ? (
                <p className="text-sm text-slate-500">Loading screenshot...</p>
              ) : proofModal.imageUrl ? (
                <img
                  src={proofModal.imageUrl}
                  alt={`Payment proof from ${proofModal.req.displayName}`}
                  className="max-h-[60vh] w-auto rounded-lg border border-slate-200 bg-white object-contain"
                />
              ) : (
                <p className="text-sm text-red-700">{proofModal.error || 'Screenshot unavailable.'}</p>
              )}
              {proofModal.req.proofCaption && (
                <p className="text-xs text-slate-700 mt-3 bg-white border border-slate-200 rounded-md px-3 py-2 w-full">
                  <span className="font-semibold">Note:</span> {proofModal.req.proofCaption}
                </p>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 flex flex-wrap items-center justify-end gap-2 bg-white">
              {[1, 2, 5, 10].map((amt) => (
                <button
                  key={amt}
                  type="button"
                  disabled={busyKey === `req-${proofModal.req.id}`}
                  onClick={() => {
                    const target = proofModal.req;
                    closeProofModal();
                    void handleResolve(target, 'approve', amt);
                  }}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1 cursor-pointer tabular-nums"
                >
                  <Check className="w-3 h-3" />+{amt} pt{amt === 1 ? '' : 's'}
                </button>
              ))}
              <button
                type="button"
                disabled={busyKey === `req-${proofModal.req.id}`}
                onClick={() => {
                  const target = proofModal.req;
                  closeProofModal();
                  void handleResolve(target, 'dismiss');
                }}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
