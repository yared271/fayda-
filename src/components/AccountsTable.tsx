import { useState } from 'react';
import { Lock, Plus, Search } from 'lucide-react';
import type { BotUser } from '../types';

interface AccountsTableProps {
  users: BotUser[];
  loading: boolean;
  adminAuthenticated: boolean;
  onRequireAuth: () => void;
  onAddCredits: (chatId: string, deltaEtb: number) => Promise<void>;
}

export default function AccountsTable({
  users,
  loading,
  adminAuthenticated,
  onRequireAuth,
  onAddCredits,
}: AccountsTableProps) {
  const [query, setQuery] = useState('');
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  if (!adminAuthenticated) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-10 text-center max-w-lg mx-auto my-8">
        <div className="w-10 h-10 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center mx-auto mb-4">
          <Lock className="w-5 h-5" />
        </div>
        <h2 className="text-base font-semibold text-slate-900">Operator Sign-In Required</h2>
        <p className="text-sm text-slate-600 mt-1.5">
          Sign in to the operator console to inspect Telegram user accounts and top up ETB balances.
        </p>
        <button
          type="button"
          onClick={onRequireAuth}
          className="mt-5 px-4 py-2 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors cursor-pointer"
        >
          Sign In to Console
        </button>
      </div>
    );
  }

  const filtered = users.filter((u) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      u.chatId.toLowerCase().includes(q) ||
      u.username.toLowerCase().includes(q) ||
      u.displayName.toLowerCase().includes(q)
    );
  });

  const handleAdjust = async (chatId: string, deltaEtb: number) => {
    setUpdatingId(chatId);
    try {
      await onAddCredits(chatId, deltaEtb);
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="p-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Telegram Accounts &amp; Wallet Credits</h2>
          <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
            {users.length} registered chat account{users.length === 1 ? '' : 's'}
            <span className="mx-1.5" aria-hidden="true">·</span>
            15 ETB per PDF
          </p>
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by Chat ID or name..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
          />
        </div>
      </div>

      {loading ? (
        <div className="p-6 space-y-3">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-10 bg-slate-100 rounded animate-pulse" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="p-10 text-center">
          <p className="text-sm text-slate-600">No matching Telegram accounts found.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-3 px-4">Chat ID</th>
                <th className="py-3 px-4">Account</th>
                <th className="py-3 px-4">Language</th>
                <th className="py-3 px-4 text-right">Used</th>
                <th className="py-3 px-4 text-right">Available</th>
                <th className="py-3 px-4 text-right">Balance (ETB)</th>
                <th className="py-3 px-4 text-right">Top Up</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filtered.map((user) => {
                const available = Math.floor(user.balanceEtb / user.pdfPriceEtb);
                const busy = updatingId === user.chatId;
                return (
                  <tr key={user.chatId} className="hover:bg-slate-50 transition-colors">
                    <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-700">{user.chatId}</td>
                    <td className="py-3 px-4">
                      <p className="font-medium text-slate-900">{user.displayName}</p>
                      <p className="text-xs text-slate-500">@{user.username}</p>
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-600">
                      {user.language === 'am' ? 'Amharic' : 'English'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">
                      {user.downloadsUsed}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">{available}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                      {user.balanceEtb}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleAdjust(user.chatId, 150)}
                          className="px-2.5 py-1 text-xs font-medium text-teal-700 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                        >
                          <Plus className="w-3 h-3" />
                          150
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleAdjust(user.chatId, 600)}
                          className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                        >
                          <Plus className="w-3 h-3" />
                          600
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
