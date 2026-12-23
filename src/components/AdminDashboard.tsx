import { useEffect, useState } from 'react';
import {
  Check,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { AdminStats, BotUser, PointRequest, StoreSettings } from '../types';

interface AdminDashboardProps {
  users: BotUser[];
  pointRequests: PointRequest[];
  settings: StoreSettings | null;
  stats: AdminStats | null;
  loading: boolean;
  adminAuthenticated: boolean;
  claimRequired: boolean;
  onRequireAuth: () => void;
  onRefresh: () => Promise<void>;
  onAdjustPoints: (
    chatId: string,
    options: { deltaPoints?: number; setPoints?: number; notifyUser?: boolean }
  ) => Promise<{ ok: boolean; error?: string; notified?: boolean }>;
  onResolveRequest: (
    requestId: string,
    action: 'approve' | 'dismiss',
    pointsToAdd?: number
  ) => Promise<{ ok: boolean; error?: string; notified?: boolean }>;
  onSaveSettings: (settings: StoreSettings) => Promise<{ ok: boolean; error?: string }>;
}

type UserFilter = 'all' | 'zero' | 'active' | 'requested';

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
  pointRequests,
  settings,
  stats,
  loading,
  adminAuthenticated,
  claimRequired,
  onRequireAuth,
  onRefresh,
  onAdjustPoints,
  onResolveRequest,
  onSaveSettings,
}: AdminDashboardProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<UserFilter>('all');
  const [notifyOnAdd, setNotifyOnAdd] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [starterDraft, setStarterDraft] = useState('2');
  const [contactDraft, setContactDraft] = useState('');
  const [customReqAmounts, setCustomReqAmounts] = useState<Record<string, string>>({});
  const [customUserChatId, setCustomUserChatId] = useState<string | null>(null);
  const [customUserAmount, setCustomUserAmount] = useState('');

  useEffect(() => {
    if (settings) {
      setStarterDraft(String(settings.starterPoints));
      setContactDraft(settings.adminContact);
    }
  }, [settings]);

  if (!adminAuthenticated) {
    return (
      <section className="bg-white border border-slate-200 rounded-xl p-10 md:p-14 text-center max-w-xl mx-auto my-10">
        <div className="w-12 h-12 rounded-xl bg-teal-50 text-teal-700 flex items-center justify-center mx-auto mb-5">
          <Lock className="w-5 h-5" />
        </div>
        <h2 className="text-xl font-semibold text-slate-900">Admin Points Dashboard</h2>
        <p className="text-sm text-slate-600 mt-2 leading-relaxed">
          Private operator workspace. Sign in to view Telegram users, approve point requests, configure new-user starter points, and add points directly to accounts.
        </p>
        <div className="mt-6 grid grid-cols-3 gap-4 border-t border-slate-200 pt-6 text-left">
          <div>
            <p className="text-xs text-slate-500">New User Bonus</p>
            <p className="text-sm font-semibold text-slate-900 tabular-nums mt-0.5">2 Points</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Cost per PDF</p>
            <p className="text-sm font-semibold text-slate-900 tabular-nums mt-0.5">1 Point</p>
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
  const recentResolved = pointRequests.filter((r) => r.status !== 'pending').slice(0, 6);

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
    const parsedStarter = Math.floor(Number(starterDraft));
    if (!Number.isFinite(parsedStarter) || parsedStarter < 0 || parsedStarter > 1000) {
      setFeedback({ kind: 'err', text: 'Starter points must be between 0 and 1000.' });
      return;
    }
    setBusyKey('policy');
    setFeedback(null);
    try {
      const res = await onSaveSettings({
        starterPoints: parsedStarter,
        adminContact: contactDraft.trim(),
      });
      setFeedback(
        res.ok
          ? {
              kind: 'ok',
              text: `Policy saved. New users now receive ${parsedStarter} starter point${parsedStarter === 1 ? '' : 's'}.`,
            }
          : { kind: 'err', text: res.error || 'Could not save settings.' }
      );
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

  const handleRequestAction = async (
    req: PointRequest,
    action: 'approve' | 'dismiss',
    pointsToAdd?: number
  ) => {
    setBusyKey(`req-${req.id}`);
    setFeedback(null);
    try {
      const res = await onResolveRequest(req.id, action, pointsToAdd);
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text:
            action === 'approve'
              ? `Approved ${req.displayName} (+${pointsToAdd} points)${res.notified ? ' and notified on Telegram.' : '.'}`
              : `Dismissed request from ${req.displayName}.`,
        });
      } else {
        setFeedback({ kind: 'err', text: res.error || 'Could not update request.' });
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
          <h2 className="text-lg font-semibold text-slate-900">Points &amp; Users Overview</h2>
          <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
            Starter bonus: {settings?.starterPoints ?? 2} points
            <span className="mx-1.5" aria-hidden="true">·</span>
            1 point per new PDF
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
          <p className="text-xs font-medium text-slate-500">Telegram Users</p>
          <p className="text-3xl font-semibold text-slate-900 tabular-nums mt-2">
            {stats?.totalUsers ?? 0}
          </p>
          <p className="text-xs text-slate-500 tabular-nums mt-1.5">
            {stats?.activeUsersWithPoints ?? 0} with points left
          </p>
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
          <p className="text-xs text-slate-500 mt-1.5">Blocked until topped up</p>
        </button>

        <button
          type="button"
          onClick={() => setFilter('requested')}
          className="bg-white border border-slate-200 hover:border-slate-300 rounded-xl p-5 text-left transition-colors cursor-pointer"
        >
          <p className="text-xs font-medium text-slate-500">Pending Requests</p>
          <p
            className={`text-3xl font-semibold tabular-nums mt-2 ${
              (stats?.pendingRequests ?? 0) > 0 ? 'text-amber-700' : 'text-slate-900'
            }`}
          >
            {stats?.pendingRequests ?? 0}
          </p>
          <p className="text-xs text-slate-500 mt-1.5">Waiting for your approval</p>
        </button>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">PDFs Delivered</p>
          <p className="text-3xl font-semibold text-slate-900 tabular-nums mt-2">
            {stats?.totalPdfsDelivered ?? 0}
          </p>
          <p className="text-xs text-slate-500 tabular-nums mt-1.5">
            {stats?.totalPointsInCirculation ?? 0} left
            <span className="mx-1.5" aria-hidden="true">·</span>
            {users.reduce((sum, u) => sum + (u.verifiedFans?.length ?? 0), 0)} pts used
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

      {/* Pending Point Requests Queue */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Point Top-Up Requests</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Users appear here automatically when they run out of points and tap Request Points or Buy Points on Telegram.
            </p>
          </div>
          <span className="text-xs font-medium text-slate-600 tabular-nums whitespace-nowrap shrink-0">
            {pendingRequests.length} pending
          </span>
        </div>

        {pendingRequests.length === 0 ? (
          <div className="px-5 py-8 text-center">
            <p className="text-sm text-slate-600">No pending point requests right now.</p>
            {recentResolved.length > 0 && (
              <p className="text-xs text-slate-500 mt-1 tabular-nums">
                Last handled: {recentResolved[0].displayName} ({recentResolved[0].status}
                {recentResolved[0].pointsAdded ? ` · +${recentResolved[0].pointsAdded} pts` : ''})
              </p>
            )}
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {pendingRequests.map((req) => {
              const userRecord = users.find((u) => u.chatId === req.chatId);
              const isBusy = busyKey === `req-${req.id}`;
              const customVal = customReqAmounts[req.id] ?? '';
              return (
                <div
                  key={req.id}
                  className="px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <p className="text-sm font-semibold text-slate-900">{req.displayName}</p>
                      <span className="text-xs text-slate-500">@{req.username}</span>
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span className="text-xs font-mono tabular-nums text-slate-600">{req.chatId}</span>
                    </div>
                    <p className="text-xs text-slate-500 tabular-nums mt-1">
                      Current balance: {userRecord?.points ?? 0} pts
                      <span className="mx-1.5" aria-hidden="true">·</span>
                      Requested {formatRelativeTime(req.createdAt)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {[2, 5, 10, 20].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRequestAction(req, 'approve', amt)}
                        className="px-3 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap cursor-pointer tabular-nums"
                      >
                        +{amt} pts
                      </button>
                    ))}
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={1}
                        max={1000}
                        value={customVal}
                        onChange={(e) =>
                          setCustomReqAmounts((prev) => ({ ...prev, [req.id]: e.target.value }))
                        }
                        placeholder="Custom"
                        className="w-20 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-teal-600"
                      />
                      <button
                        type="button"
                        disabled={isBusy || !customVal || Number(customVal) < 1}
                        onClick={() =>
                          void handleRequestAction(req, 'approve', Math.floor(Number(customVal)))
                        }
                        className="px-2.5 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-40 rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                      >
                        <Check className="w-3.5 h-3.5" />
                        Add
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleRequestAction(req, 'dismiss')}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Starter Points & Admin Contact Policy */}
      <section className="bg-white border border-slate-200 rounded-xl p-5">
        <form onSubmit={(e) => void handleSavePolicy(e)} className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-end">
          <div className="lg:col-span-3">
            <label htmlFor="starter-points" className="block text-xs font-medium text-slate-700 mb-1.5">
              New User Free Points
            </label>
            <input
              id="starter-points"
              type="number"
              min={0}
              max={1000}
              value={starterDraft}
              onChange={(e) => setStarterDraft(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>

          <div className="lg:col-span-6">
            <label htmlFor="admin-contact" className="block text-xs font-medium text-slate-700 mb-1.5">
              Admin Contact (shown on Telegram when user hits 0 points)
            </label>
            <input
              id="admin-contact"
              type="text"
              maxLength={120}
              value={contactDraft}
              onChange={(e) => setContactDraft(e.target.value)}
              placeholder="@your_telegram or phone number"
              className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>

          <div className="lg:col-span-3 flex items-center justify-end">
            <button
              type="submit"
              disabled={busyKey === 'policy'}
              className="w-full lg:w-auto px-5 py-2 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              {busyKey === 'policy' ? 'Saving...' : 'Save Policy'}
            </button>
          </div>
        </form>
      </section>

      {/* Full Users Directory & Quick Point Control Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-200 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900">User Accounts &amp; Points</h3>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Showing {filteredUsers.length} of {users.length} accounts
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
                  placeholder="Search name, @user, or Chat ID..."
                  className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>
            </div>
          </div>

          {/* Segmented Filter Tabs */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
            {[
              { key: 'all' as UserFilter, label: `All (${users.length})` },
              {
                key: 'zero' as UserFilter,
                label: `0 Points (${users.filter((u) => !u.isAdmin && u.points <= 0).length})`,
              },
              {
                key: 'active' as UserFilter,
                label: `With Points (${users.filter((u) => u.isAdmin || u.points > 0).length})`,
              },
              {
                key: 'requested' as UserFilter,
                label: `Requested (${pendingChatIds.size})`,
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
                  <th className="py-3 px-4">Chat ID</th>
                  <th className="py-3 px-4">User</th>
                  <th className="py-3 px-4">State</th>
                  <th className="py-3 px-4 text-right">Points Used</th>
                  <th className="py-3 px-4 text-right">PDFs</th>
                  <th className="py-3 px-4 text-right">Points Left</th>
                  <th className="py-3 px-4 text-right">Add / Remove Points</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredUsers.map((user) => {
                  const isBusy = busyKey === `user-${user.chatId}`;
                  const isRequested = pendingChatIds.has(user.chatId);
                  const isEditingCustom = customUserChatId === user.chatId;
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
                        ) : isRequested ? (
                          <span className="text-amber-700">Requested points</span>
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
                        {user.isAdmin ? 'Unlimited' : user.points}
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
                                disabled={isBusy || user.points <= 0}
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
                                disabled={isBusy}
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
                              disabled={isBusy}
                              onClick={() => {
                                setCustomUserChatId(user.chatId);
                                setCustomUserAmount(String(user.points));
                              }}
                              className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                            >
                              Set
                            </button>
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
    </div>
  );
}
