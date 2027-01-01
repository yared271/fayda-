import { useState } from 'react';
import { Check, Copy, Send } from 'lucide-react';
import type { AppStatusResponse } from '../types';

interface IntegrationSetupProps {
  status: AppStatusResponse | null;
  adminToken: string | null;
  onRefreshStatus: () => Promise<void>;
  onRequireAuth: () => void;
}

export default function IntegrationSetup({
  status,
  adminToken,
  onRefreshStatus,
  onRequireAuth,
}: IntegrationSetupProps) {
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [testChatId, setTestChatId] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [apiBalance, setApiBalance] = useState<string | null>(null);
  const [addBalanceOpen, setAddBalanceOpen] = useState(false);
  const [balanceCodeInput, setBalanceCodeInput] = useState('');
  const [busy, setBusy] = useState(false);

  const handleCopy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // Clipboard blocked
    }
  };

  const handleTogglePolling = async (enable: boolean) => {
    if (!adminToken) {
      onRequireAuth();
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/bot/polling', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ enable }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setFeedback(data.error || 'Could not change polling state.');
      } else {
        setFeedback(enable ? 'Telegram bot polling started.' : 'Telegram bot polling stopped.');
      }
      await onRefreshStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleSendTestMessage = async () => {
    if (!adminToken) {
      onRequireAuth();
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/bot/test-message', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ chatId: testChatId.trim() }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setFeedback(data.error || 'Failed to send test message.');
      } else {
        setFeedback('Test message dispatched to Telegram.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCheckBalance = async () => {
    if (!adminToken) {
      onRequireAuth();
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/fayda/balance', {
        headers: {
          Authorization: `Bearer ${adminToken}`,
        },
      });
      const data = (await res.json()) as { summary?: string; error?: string };
      if (!res.ok) {
        setApiBalance(null);
        setFeedback(data.error || 'Could not fetch API balance.');
      } else {
        setApiBalance(data.summary || 'Retrieved');
        setFeedback(`Upstream API balance: ${data.summary || 'Retrieved'}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAddApiBalance = async () => {
    if (!adminToken) {
      onRequireAuth();
      return;
    }
    const code = balanceCodeInput.trim();
    if (!code) {
      setFeedback('Enter the API balance code or link.');
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/fayda/balance/redeem', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ code }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        message?: string;
        balanceSummary?: string | null;
        error?: string;
      };
      if (!res.ok) {
        setFeedback(data.error || 'Could not add API balance.');
      } else {
        setBalanceCodeInput('');
        setAddBalanceOpen(false);
        if (data.balanceSummary) {
          setApiBalance(data.balanceSummary);
        }
        setFeedback(
          data.balanceSummary
            ? `${data.message || 'API balance added.'} New balance: ${data.balanceSummary}`
            : data.message || 'API balance added.'
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const readinessRows = [
    {
      name: 'FAYDA_API_BASE_URL',
      purpose: 'Base URL for POST /api/v1/otp, POST /api/v1/pdf, and GET /api/v1/balance',
      configured: Boolean(status?.fayda.apiBaseUrlConfigured),
    },
    {
      name: 'FAYDA_API_KEY',
      purpose: 'Sent in the Authorization: Bearer <API_KEY> request header',
      configured: Boolean(status?.fayda.apiKeyConfigured),
    },
    {
      name: 'TELEGRAM_BOT_TOKEN',
      purpose: 'Connects server polling and webhook replies to your Telegram bot',
      configured: Boolean(status?.telegram.configured),
    },
    {
      name: 'TELEGRAM_ADMIN_CHAT_ID',
      purpose: 'Receives Buy Points requests and test dispatches',
      configured: Boolean(status?.telegram.adminChatConfigured),
    },
    {
      name: 'TELEGRAM_WEBHOOK_SECRET',
      purpose: 'Verifies incoming Telegram webhook requests',
      configured: Boolean(status?.telegram.webhookSecretConfigured),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Telegram Bot Connection */}
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Telegram Bot Connection</h2>
              <p className="text-xs text-slate-500 mt-1">
                Configure <span className="font-mono">TELEGRAM_BOT_TOKEN</span> in your runtime Secrets panel.
              </p>
            </div>
            <span className="text-xs font-medium text-slate-700 whitespace-nowrap">
              {status?.telegram.pollingActive ? 'Polling Active' : 'Polling Idle'}
            </span>
          </div>

          <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Detected Bot</span>
              <span className="font-mono text-slate-900">
                {status?.telegram.botUsername ? `@${status.telegram.botUsername}` : 'Not connected'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Webhook Endpoint</span>
              <button
                type="button"
                onClick={() => void handleCopy('webhook', status?.webhookUrl || '/api/telegram/webhook')}
                className="font-mono text-teal-700 hover:text-teal-800 inline-flex items-center gap-1 cursor-pointer truncate max-w-[260px]"
              >
                <span className="truncate">{status?.webhookUrl || '/api/telegram/webhook'}</span>
                {copiedField === 'webhook' ? <Check className="w-3.5 h-3.5 shrink-0" /> : <Copy className="w-3.5 h-3.5 shrink-0" />}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleTogglePolling(!status?.telegram.pollingActive)}
              className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              {status?.telegram.pollingActive ? 'Stop Long-Polling' : 'Start Long-Polling'}
            </button>
          </div>

          <div className="pt-4 border-t border-slate-200 space-y-2.5">
            <label className="block text-xs font-medium text-slate-700" htmlFor="test-chat-id">
              Send Test Message to Telegram Chat ID
            </label>
            <div className="flex items-center gap-2">
              <input
                id="test-chat-id"
                type="text"
                value={testChatId}
                onChange={(e) => setTestChatId(e.target.value)}
                placeholder="Numeric Chat ID (leave blank for TELEGRAM_ADMIN_CHAT_ID)"
                className="flex-1 min-w-0 px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSendTestMessage()}
                className="px-3.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                Send Test
              </button>
            </div>
          </div>
        </section>

        {/* Fayda REST API Configuration */}
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Fayda REST API Flow</h2>
              <p className="text-xs text-slate-500 mt-1">
                Two-step HTTP integration using <span className="font-mono">Authorization: Bearer</span> authentication.
              </p>
            </div>
            <span className="text-xs font-medium text-slate-700 whitespace-nowrap">
              {status?.fayda.ready ? 'Ready' : 'Incomplete'}
            </span>
          </div>

          <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Configured Base URL</span>
              <span className="font-mono text-slate-900 truncate max-w-[260px]">
                {status?.fayda.apiBaseUrlHost || 'Not set'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Step 1 · Request OTP</span>
              <span className="font-mono text-slate-800">POST /api/v1/otp</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Step 2 · Get PDF</span>
              <span className="font-mono text-slate-800">POST /api/v1/pdf</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Balance Check</span>
              <span className="font-mono text-slate-800">
                {apiBalance ? `${apiBalance}` : 'GET /api/v1/balance'}
              </span>
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={busy || !status?.fayda.ready}
                onClick={() => void handleCheckBalance()}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                Check API Balance
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={busy || !status?.fayda.ready}
                onClick={() => setAddBalanceOpen((prev) => !prev)}
                className="px-4 py-2 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                + Add API Balance
              </button>
            </div>
            {addBalanceOpen && (
              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 space-y-2.5">
                <label className="block text-xs font-medium text-slate-700">
                  API Balance Code or Link
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={balanceCodeInput}
                    onChange={(e) => setBalanceCodeInput(e.target.value)}
                    placeholder="Paste code from your API provider"
                    className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                  <button
                    type="button"
                    disabled={busy || !balanceCodeInput.trim()}
                    onClick={() => void handleAddApiBalance()}
                    className="px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    {busy ? 'Adding...' : 'Add'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {status?.fayda.configError && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {status.fayda.configError}
            </div>
          )}

          <p className="text-xs text-slate-500 leading-relaxed">
            Set <span className="font-mono">FAYDA_API_BASE_URL</span> and <span className="font-mono">FAYDA_API_KEY</span> in Settings → Secrets. Keys remain strictly on the server.
          </p>
        </section>
      </div>

      {feedback && (
        <div className="px-4 py-3 rounded-lg border border-slate-200 bg-white text-sm text-slate-800">
          {feedback}
        </div>
      )}

      {/* Server Environment Readiness Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Server Environment Variables (Secrets)</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Set these keys in your deployment Secrets panel. Values remain strictly on the server.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-3 px-4">Variable Name</th>
                <th className="py-3 px-4">Purpose</th>
                <th className="py-3 px-4 text-right">State</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {readinessRows.map((row) => (
                <tr key={row.name}>
                  <td className="py-3 px-4 font-mono text-xs text-slate-900">{row.name}</td>
                  <td className="py-3 px-4 text-xs text-slate-600">{row.purpose}</td>
                  <td className="py-3 px-4 text-right text-xs font-medium">
                    <span className={row.configured ? 'text-emerald-700' : 'text-amber-700'}>
                      {row.configured ? 'Configured' : 'Not Set'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
