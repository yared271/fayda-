import { useCallback, useEffect, useState } from 'react';
import {
  FileText,
  KeyRound,
  LayoutDashboard,
  MessageSquare,
  Settings,
} from 'lucide-react';
import AdminAuthModal from './components/AdminAuthModal';
import AdminDashboard from './components/AdminDashboard';
import BotSimulator from './components/BotSimulator';
import IntegrationSetup from './components/IntegrationSetup';
import PdfArchive from './components/PdfArchive';
import type {
  ActivityDaySummary,
  ActivityMonthSummary,
  AdminOverviewResponse,
  AdminStats,
  AppStatusResponse,
  BotUser,
  PdfRecord,
  PointRequest,
  StoreSettings,
} from './types';

type TabKey = 'dashboard' | 'simulator' | 'pdfs' | 'integration';

const NAV_ITEMS: Array<{ key: TabKey; label: string; icon: typeof LayoutDashboard }> = [
  { key: 'dashboard', label: 'Admin Dashboard', icon: LayoutDashboard },
  { key: 'simulator', label: 'Bot Simulator', icon: MessageSquare },
  { key: 'pdfs', label: 'PDF Archive', icon: FileText },
  { key: 'integration', label: 'Integration Setup', icon: Settings },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('dashboard');
  const [status, setStatus] = useState<AppStatusResponse | null>(null);
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [users, setUsers] = useState<BotUser[]>([]);
  const [pdfs, setPdfs] = useState<PdfRecord[]>([]);
  const [pointRequests, setPointRequests] = useState<PointRequest[]>([]);
  const [settings, setSettings] = useState<StoreSettings | null>(null);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [dailySummaries, setDailySummaries] = useState<ActivityDaySummary[]>([]);
  const [monthlySummaries, setMonthlySummaries] = useState<ActivityMonthSummary[]>([]);
  const [adminLoading, setAdminLoading] = useState(false);
  const [isMiniApp, setIsMiniApp] = useState(false);
  const [miniAppAuthorizing, setMiniAppAuthorizing] = useState(false);
  const [miniAppError, setMiniAppError] = useState<string | null>(null);

  useEffect(() => {
    const tgWin = window as unknown as {
      Telegram?: {
        WebApp?: {
          initData?: string;
          ready?: () => void;
          expand?: () => void;
        };
      };
    };
    const webApp = tgWin.Telegram?.WebApp;
    const initData = webApp?.initData || '';
    const params = new URLSearchParams(window.location.search);
    const openedAsTgAdmin = params.get('tgAdmin') === '1' || Boolean(initData);
    if (openedAsTgAdmin) {
      setIsMiniApp(true);
      setActiveTab('dashboard');
      webApp?.ready?.();
      webApp?.expand?.();
    }
    if (initData) {
      setMiniAppAuthorizing(true);
      void fetch('/api/auth/telegram-webapp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData }),
      })
        .then(async (res) => {
          const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
          if (res.ok && data.token) {
            setAdminToken(data.token);
            setMiniAppError(null);
          } else {
            setMiniAppError(data.error || 'Admin access denied.');
          }
        })
        .catch(() => {
          setMiniAppError('Could not verify Telegram session.');
        })
        .finally(() => {
          setMiniAppAuthorizing(false);
        });
    }
  }, []);

  const fetchStatus = useCallback(async () => {
    const res = await fetch('/api/status', {
      headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : undefined,
    });
    if (res.ok) {
      const data = (await res.json()) as AppStatusResponse;
      setStatus(data);
    }
  }, [adminToken]);

  const fetchAdminOverview = useCallback(async () => {
    if (!adminToken) return;
    setAdminLoading(true);
    try {
      const res = await fetch('/api/admin/overview', {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (res.status === 401) {
        setAdminToken(null);
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as AdminOverviewResponse;
        setUsers(data.users);
        setPdfs(data.pdfs);
        setPointRequests(data.pointRequests);
        setSettings(data.settings);
        setStats(data.stats);
        setDailySummaries(data.dailySummaries || []);
        setMonthlySummaries(data.monthlySummaries || []);
      }
    } finally {
      setAdminLoading(false);
    }
  }, [adminToken]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    if (adminToken) {
      void fetchAdminOverview();
    }
  }, [adminToken, fetchAdminOverview]);

  const handleAdjustPoints = async (
    chatId: string,
    options: { deltaPoints?: number; setPoints?: number; notifyUser?: boolean }
  ): Promise<{ ok: boolean; error?: string; notified?: boolean }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch(`/api/admin/users/${encodeURIComponent(chatId)}/points`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(options),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; notified?: boolean };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not update points.' };
    }
    await fetchAdminOverview();
    return { ok: true, notified: data.notified };
  };

  const handleBulkSetPoints = async (options: {
    mode: 'add' | 'set';
    points: number;
    notifyUsers?: boolean;
  }): Promise<{
    ok: boolean;
    error?: string;
    mode?: 'add' | 'set';
    updatedCount?: number;
    totalUsers?: number;
    setPoints?: number;
    addedPoints?: number;
    notifiedCount?: number;
  }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch('/api/admin/users/bulk-points', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(options),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      mode?: 'add' | 'set';
      updatedCount?: number;
      totalUsers?: number;
      setPoints?: number;
      addedPoints?: number;
      notifiedCount?: number;
    };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not update user points.' };
    }
    await fetchAdminOverview();
    return {
      ok: true,
      mode: data.mode,
      updatedCount: data.updatedCount,
      totalUsers: data.totalUsers,
      setPoints: data.setPoints,
      addedPoints: data.addedPoints,
      notifiedCount: data.notifiedCount,
    };
  };

  const handleAddUser = async (payload: {
    chatId: string;
    points: number;
    displayName?: string;
  }): Promise<{ ok: boolean; error?: string; created?: boolean; notified?: boolean }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch('/api/admin/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      created?: boolean;
      notified?: boolean;
    };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not register user.' };
    }
    await fetchAdminOverview();
    return { ok: true, created: data.created, notified: data.notified };
  };

  const handleRemoveUser = async (chatId: string): Promise<{ ok: boolean; error?: string }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch(`/api/admin/users/${encodeURIComponent(chatId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not remove user.' };
    }
    await fetchAdminOverview();
    return { ok: true };
  };

  const handleBroadcastNews = async (
    message: string
  ): Promise<{ ok: boolean; error?: string; sentCount?: number; totalTargets?: number; failedCount?: number }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch('/api/admin/broadcast', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ message }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      sentCount?: number;
      totalTargets?: number;
      failedCount?: number;
    };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not send news broadcast.' };
    }
    return {
      ok: true,
      sentCount: data.sentCount,
      totalTargets: data.totalTargets,
      failedCount: data.failedCount,
    };
  };

  const handleResolveRequest = async (
    requestId: string,
    action: 'approve' | 'dismiss',
    pointsToAdd?: number
  ): Promise<{ ok: boolean; error?: string; notified?: boolean }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch(`/api/admin/point-requests/${encodeURIComponent(requestId)}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ action, pointsToAdd }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; notified?: boolean };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not resolve point request.' };
    }
    await fetchAdminOverview();
    return { ok: true, notified: data.notified };
  };

  const handleSaveSettings = async (
    nextSettings: StoreSettings
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(nextSettings),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not save bot settings.' };
    }
    await fetchAdminOverview();
    return { ok: true };
  };

  const activeNav = NAV_ITEMS.find((n) => n.key === activeTab) || NAV_ITEMS[0];
  const adminAuthenticated = Boolean(adminToken);

  const handleFetchProof = async (requestId: string): Promise<string | null> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return null;
    }
    const res = await fetch(`/api/admin/point-requests/${encodeURIComponent(requestId)}/proof`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (!res.ok) {
      return null;
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  };

  const handleExportBackup = async (): Promise<{ ok: boolean; error?: string }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    const res = await fetch('/api/admin/backup', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (!res.ok) {
      return { ok: false, error: 'Could not export backup.' };
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fayda-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return { ok: true };
  };

  const handleRestoreBackup = async (
    file: File
  ): Promise<{ ok: boolean; error?: string; usersMerged?: number; pdfsMerged?: number; totalAllTimePdfs?: number }> => {
    if (!adminToken) {
      setAuthModalOpen(true);
      return { ok: false, error: 'Admin sign-in required.' };
    }
    let parsed: unknown;
    try {
      const text = await file.text();
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: 'Selected file is not valid JSON.' };
    }
    const res = await fetch('/api/admin/restore', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(parsed),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      usersMerged?: number;
      pdfsMerged?: number;
      totalAllTimePdfs?: number;
    };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not restore backup.' };
    }
    await fetchAdminOverview();
    return {
      ok: true,
      usersMerged: data.usersMerged,
      pdfsMerged: data.pdfsMerged,
      totalAllTimePdfs: data.totalAllTimePdfs,
    };
  };

  if (isMiniApp) {
    return (
      <div className="min-h-screen bg-[#f4f7fa] text-slate-900">
        {miniAppAuthorizing && !adminAuthenticated ? (
          <div className="min-h-screen flex items-center justify-center p-6">
            <div className="bg-white rounded-2xl shadow-sm p-8 text-center max-w-xs w-full">
              <div className="w-10 h-10 rounded-full border-2 border-sky-600 border-t-transparent animate-spin mx-auto mb-4" />
              <p className="text-sm font-bold text-slate-900">FAYDA ADMIN</p>
              <p className="text-xs text-slate-500 mt-1">Opening dashboard...</p>
            </div>
          </div>
        ) : (
          <>
            {miniAppError && !adminAuthenticated && (
              <div className="mx-4 mt-4 px-4 py-3 rounded-2xl bg-rose-50 text-rose-800 text-sm">
                {miniAppError}
              </div>
            )}
            <AdminDashboard
              users={users}
              pdfs={pdfs}
              pointRequests={pointRequests}
              settings={settings}
              stats={stats}
              dailySummaries={dailySummaries}
              monthlySummaries={monthlySummaries}
              loading={adminLoading}
              adminAuthenticated={adminAuthenticated}
              claimRequired={Boolean(status?.adminClaimRequired)}
              isMiniApp
              onRequireAuth={() => setAuthModalOpen(true)}
              onRefresh={fetchAdminOverview}
              onAdjustPoints={handleAdjustPoints}
              onAddUser={handleAddUser}
              onRemoveUser={handleRemoveUser}
              onBroadcastNews={handleBroadcastNews}
              onResolveRequest={handleResolveRequest}
              onSaveSettings={handleSaveSettings}
              onFetchProof={handleFetchProof}
              onExportBackup={handleExportBackup}
              onRestoreBackup={handleRestoreBackup}
              onBulkSetPoints={handleBulkSetPoints}
            />
          </>
        )}
        <AdminAuthModal
          open={authModalOpen}
          claimRequired={Boolean(status?.adminClaimRequired)}
          onClose={() => setAuthModalOpen(false)}
          onAuthenticated={(token) => setAdminToken(token)}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f4f7fa] text-slate-900 flex flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="w-full lg:w-64 shrink-0 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 flex flex-col justify-between">
        <div>
          <div className="px-6 py-5 border-b border-slate-200">
            <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
              Fayda Bot Console
            </span>
          </div>

          <nav className="p-3 flex lg:flex-col gap-1 overflow-x-auto">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setActiveTab(item.key)}
                  className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? 'bg-sky-50 text-sky-700'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                  }`}
                >
                  <span className="inline-flex items-center gap-3">
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="hidden lg:block p-5 border-t border-slate-200 text-xs text-slate-500 space-y-1.5">
          <p className="font-medium text-slate-700">Runtime Summary</p>
          <p>
            Fayda API:{' '}
            <span className="font-medium text-slate-900">
              {status?.fayda.ready ? 'Configured' : 'Not configured'}
            </span>
          </p>
          <p>
            Telegram Bot:{' '}
            <span className="font-medium text-slate-900">
              {status?.telegram.configured
                ? status.telegram.botUsername
                  ? `@${status.telegram.botUsername}`
                  : 'Connected'
                : 'Not configured'}
            </span>
          </p>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb on left, 1 primary action on right */}
        <header className="bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between gap-8">
          <div className="min-w-0 flex items-center gap-2 text-sm">
            <span className="text-slate-500 whitespace-nowrap">Fayda Bot Console</span>
            <span className="text-slate-300" aria-hidden="true">/</span>
            <h1 className="font-semibold text-slate-900 truncate">{activeNav.label}</h1>
          </div>

          <div className="shrink-0">
            {adminAuthenticated ? (
              <button
                type="button"
                onClick={() => setAdminToken(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign Out
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="px-4 py-2 text-xs font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5" />
                {status?.adminClaimRequired ? 'Set Admin Passcode' : 'Admin Sign In'}
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto space-y-6">
          {activeTab === 'dashboard' && (
            <AdminDashboard
              users={users}
              pdfs={pdfs}
              pointRequests={pointRequests}
              settings={settings}
              stats={stats}
              dailySummaries={dailySummaries}
              monthlySummaries={monthlySummaries}
              loading={adminLoading}
              adminAuthenticated={adminAuthenticated}
              claimRequired={Boolean(status?.adminClaimRequired)}
              onRequireAuth={() => setAuthModalOpen(true)}
              onRefresh={fetchAdminOverview}
              onAdjustPoints={handleAdjustPoints}
              onAddUser={handleAddUser}
              onRemoveUser={handleRemoveUser}
              onBroadcastNews={handleBroadcastNews}
              onResolveRequest={handleResolveRequest}
              onSaveSettings={handleSaveSettings}
              onFetchProof={handleFetchProof}
              onExportBackup={handleExportBackup}
              onRestoreBackup={handleRestoreBackup}
              onBulkSetPoints={handleBulkSetPoints}
            />
          )}

          {activeTab === 'simulator' && (
            <BotSimulator
              faydaStatus={status?.fayda || null}
              onPdfGenerated={() => {
                if (adminToken) {
                  void fetchAdminOverview();
                }
              }}
            />
          )}

          {activeTab === 'pdfs' && (
            <PdfArchive
              pdfs={pdfs}
              loading={adminLoading}
              adminAuthenticated={adminAuthenticated}
              onRequireAuth={() => setAuthModalOpen(true)}
            />
          )}

          {activeTab === 'integration' && (
            <IntegrationSetup
              status={status}
              adminToken={adminToken}
              onRefreshStatus={fetchStatus}
              onRequireAuth={() => setAuthModalOpen(true)}
            />
          )}
        </main>
      </div>

      <AdminAuthModal
        open={authModalOpen}
        claimRequired={Boolean(status?.adminClaimRequired)}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={(token) => setAdminToken(token)}
      />
    </div>
  );
}
