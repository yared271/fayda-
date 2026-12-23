import { useState } from 'react';
import { Download, Lock, Search } from 'lucide-react';
import type { PdfRecord } from '../types';

interface PdfArchiveProps {
  pdfs: PdfRecord[];
  loading: boolean;
  adminAuthenticated: boolean;
  onRequireAuth: () => void;
}

export default function PdfArchive({
  pdfs,
  loading,
  adminAuthenticated,
  onRequireAuth,
}: PdfArchiveProps) {
  const [query, setQuery] = useState('');

  if (!adminAuthenticated) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-10 text-center max-w-lg mx-auto my-8">
        <div className="w-10 h-10 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center mx-auto mb-4">
          <Lock className="w-5 h-5" />
        </div>
        <h2 className="text-base font-semibold text-slate-900">Operator Sign-In Required</h2>
        <p className="text-sm text-slate-600 mt-1.5">
          Sign in to browse and re-download Fayda PDF records across all Telegram chats.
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

  const filtered = pdfs.filter((item) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      item.fullName.toLowerCase().includes(q) ||
      item.fanMasked.toLowerCase().includes(q) ||
      item.chatId.toLowerCase().includes(q) ||
      item.fileName.toLowerCase().includes(q)
    );
  });

  return (
    <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="p-5 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Downloaded PDF Archive</h2>
          <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
            {pdfs.length} downloaded document{pdfs.length === 1 ? '' : 's'}
          </p>
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search name, FAN, or Chat ID..."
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
          <p className="text-sm text-slate-600">No PDF records match the current filter.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-3 px-4">Document / Resident</th>
                <th className="py-3 px-4">FAN</th>
                <th className="py-3 px-4">Chat ID</th>
                <th className="py-3 px-4 text-right">Size</th>
                <th className="py-3 px-4 text-right">Points</th>
                <th className="py-3 px-4 text-right">Document</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filtered.map((item) => (
                <tr key={item.id} className="hover:bg-slate-50 transition-colors">
                  <td className="py-3 px-4">
                    <p className="font-medium text-slate-900">{item.fullName}</p>
                    <p className="text-xs text-slate-500 font-mono">{item.fileName}</p>
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-700">{item.fanMasked}</td>
                  <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600">{item.chatId}</td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-600">
                    {(item.fileSizeBytes / 1024).toFixed(1)} KB
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">
                    {item.pointsDeducted}
                  </td>
                  <td className="py-3 px-4 text-right">
                    <a
                      href={`/api/pdfs/${item.id}`}
                      target="_blank"
                      rel="noreferrer"
                      className="px-3 py-1.5 text-xs font-medium text-teal-700 bg-teal-50 hover:bg-teal-100 rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Open PDF
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
