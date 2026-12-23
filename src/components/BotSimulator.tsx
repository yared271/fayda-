import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Download,
  ExternalLink,
  FileText,
  KeyRound,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import type { ChatBubble, FaydaConfigStatus, PdfRecord, SimulatorStateResponse } from '../types';

interface BotSimulatorProps {
  faydaStatus: FaydaConfigStatus | null;
  onPdfGenerated: () => void;
}

function formatTimeNow(): string {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function renderFormattedText(text: string): React.ReactNode {
  const lines = text.split('\n');
  return lines.map((line, lineIdx) => {
    const tokens = line.split(/(\*[^*]+\*|`[^`]+`)/g);
    return (
      <React.Fragment key={lineIdx}>
        {tokens.map((token, idx) => {
          if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
            return (
              <strong key={idx} className="font-semibold text-slate-900">
                {token.slice(1, -1)}
              </strong>
            );
          }
          if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
            return (
              <code key={idx} className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded text-slate-800">
                {token.slice(1, -1)}
              </code>
            );
          }
          return <React.Fragment key={idx}>{token}</React.Fragment>;
        })}
        {lineIdx < lines.length - 1 && <br />}
      </React.Fragment>
    );
  });
}

export default function BotSimulator({ faydaStatus, onPdfGenerated }: BotSimulatorProps) {
  const [simState, setSimState] = useState<SimulatorStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [inputText, setInputText] = useState('');
  const [selectedPdf, setSelectedPdf] = useState<PdfRecord | null>(null);
  const [messages, setMessages] = useState<ChatBubble[]>([]);
  const chatBottomRef = useRef<HTMLDivElement | null>(null);

  const loadConsoleState = useCallback(async () => {
    try {
      const res = await fetch('/api/simulator/state?chatId=web-console');
      if (!res.ok) return;
      const data = (await res.json()) as SimulatorStateResponse;
      setSimState(data);
      setMessages((prev) => {
        if (prev.length > 0) return prev;
        return [
          {
            id: 'welcome-msg',
            sender: 'bot',
            text: data.accountSummary,
            timestamp: formatTimeNow(),
          },
        ];
      });
      if (data.pdfs.length > 0) {
        setSelectedPdf((curr) => curr || data.pdfs[0]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConsoleState();
  }, [loadConsoleState]);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const appendBubble = (bubble: Omit<ChatBubble, 'id' | 'timestamp'>) => {
    setMessages((prev) => [
      ...prev,
      {
        ...bubble,
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: formatTimeNow(),
      },
    ]);
  };

  const runAction = async (
    action: 'dashboard' | 'language' | 'help' | 'my_id' | 'buy_points' | 'forgot_fan' | 'resend_otp' | 'cancel_otp',
    userLabel?: string
  ) => {
    if (busy) return;
    if (userLabel) {
      appendBubble({ sender: 'user', text: userLabel });
    }
    setBusy(true);
    try {
      const res = await fetch('/api/simulator/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: 'web-console', action }),
      });
      const data = (await res.json()) as { ok?: boolean; messages?: string[] };
      if (data.messages) {
        for (const msg of data.messages) {
          appendBubble({
            sender: 'bot',
            text: msg,
            ...(action === 'resend_otp' && data.ok
              ? {
                  inlineButtons: [
                    { label: 'Resend OTP', action: 'resend_otp' },
                    { label: 'Cancel', action: 'cancel_otp' },
                  ],
                }
              : {}),
          });
        }
      }
      await loadConsoleState();
    } finally {
      setBusy(false);
    }
  };

  const handleSendText = async (overrideText?: string) => {
    const text = (overrideText ?? inputText).trim();
    if (!text || busy) return;
    if (!overrideText) {
      setInputText('');
    }
    appendBubble({ sender: 'user', text });

    const cleanDigits = text.replace(/\s+/g, '');
    if (/^\d{4,8}$/.test(cleanDigits)) {
      setBusy(true);
      appendBubble({ sender: 'bot', text: 'Verifying OTP...' });
      try {
        const res = await fetch('/api/simulator/verify-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId: 'web-console', otp: cleanDigits }),
        });
        const data = (await res.json()) as {
          ok: boolean;
          messages?: string[];
          record?: PdfRecord;
        };
        if (data.ok && data.record) {
          appendBubble({
            sender: 'bot',
            text: 'OTP verified! PDF downloaded from Fayda API.',
            pdfAttachment: {
              id: data.record.id,
              fileName: data.record.fileName,
              fileSizeBytes: data.record.fileSizeBytes,
            },
          });
          if (data.messages?.[0]) {
            appendBubble({ sender: 'bot', text: data.messages[0] });
          }
          setSelectedPdf(data.record);
          onPdfGenerated();
        } else {
          appendBubble({
            sender: 'bot',
            text: data.messages?.[0] || 'Verification failed.',
          });
        }
        await loadConsoleState();
      } finally {
        setBusy(false);
      }
      return;
    }

    if (/^\d{12}$/.test(cleanDigits) || /^\d{16}$/.test(cleanDigits)) {
      setBusy(true);
      appendBubble({ sender: 'bot', text: 'Sending OTP... please wait.' });
      try {
        const res = await fetch('/api/simulator/fan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId: 'web-console', fan: cleanDigits }),
        });
        const data = (await res.json()) as {
          ok: boolean;
          messages?: string[];
          hasPendingOtp?: boolean;
        };
        appendBubble({
          sender: 'bot',
          text: data.messages?.[0] || 'Unable to process FAN.',
          ...(data.hasPendingOtp
            ? {
                inlineButtons: [
                  { label: 'Resend OTP', action: 'resend_otp' },
                  { label: 'Cancel', action: 'cancel_otp' },
                ],
              }
            : {}),
        });
        await loadConsoleState();
      } finally {
        setBusy(false);
      }
      return;
    }

    const cleanedPhone = text.replace(/[\s()-]/g, '');
    if (/^(\+?251|0)[79]\d{8}$/.test(cleanedPhone)) {
      setBusy(true);
      try {
        const res = await fetch('/api/simulator/forgot-fan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId: 'web-console', phone: text }),
        });
        const data = (await res.json()) as { message?: string };
        appendBubble({
          sender: 'bot',
          text: data.message || 'Unable to process Forgot FAN/FIN request.',
        });
      } finally {
        setBusy(false);
      }
      return;
    }

    appendBubble({
      sender: 'bot',
      text: 'Send a 16-digit *FAN* or 12-digit *FIN* to call `POST /api/v1/otp`, a 6-digit OTP, or a phone number (`09...`) for Forgot FAN/FIN.',
    });
  };

  if (loading) {
    return (
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 h-[660px] bg-white border border-slate-200 rounded-xl animate-pulse" />
        <div className="lg:col-span-5 h-[660px] bg-white border border-slate-200 rounded-xl animate-pulse" />
      </div>
    );
  }

  const user = simState?.user;
  const pending = simState?.pendingSession;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left Column: Bot Chat Workspace */}
      <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col h-[700px]">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4 bg-white">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 truncate">Fayda PDF Downloader</h2>
            <p className="text-xs text-slate-500 tabular-nums">
              API: {faydaStatus?.ready ? faydaStatus.apiBaseUrlHost : 'Not Configured'}
              <span className="mx-1.5" aria-hidden="true">·</span>
              Points: {user?.points ?? 0}
              <span className="mx-1.5" aria-hidden="true">·</span>
              Used: {user?.downloadsUsed ?? 0}
            </p>
          </div>
          <span className="text-xs font-medium text-slate-600 whitespace-nowrap shrink-0">
            {faydaStatus?.ready ? 'Live REST API' : 'Awaiting Secrets'}
          </span>
        </div>

        {/* Chat Message Stream */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-slate-50">
          {!faydaStatus?.ready && (
            <div className="p-3.5 rounded-lg border border-amber-200 bg-amber-50 text-xs text-amber-900">
              {faydaStatus?.configError ||
                'Configure FAYDA_API_BASE_URL and FAYDA_API_KEY in Settings -> Secrets to enable live OTP & PDF requests.'}
            </div>
          )}

          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${msg.sender === 'user' ? 'items-end' : 'items-start'}`}
            >
              <div
                className={`max-w-[85%] rounded-xl px-4 py-3 text-sm leading-relaxed ${
                  msg.sender === 'user'
                    ? 'bg-teal-700 text-white'
                    : 'bg-white border border-slate-200 text-slate-700'
                }`}
              >
                <div className={msg.sender === 'user' ? 'font-mono tabular-nums text-white' : ''}>
                  {msg.sender === 'user' ? msg.text : renderFormattedText(msg.text)}
                </div>

                {msg.pdfAttachment && (
                  <div className="mt-3 pt-3 border-t border-slate-100 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-9 h-9 rounded-lg bg-teal-50 text-teal-700 flex items-center justify-center shrink-0">
                        <FileText className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-slate-900 truncate font-mono">
                          {msg.pdfAttachment.fileName}
                        </p>
                        <p className="text-xs text-slate-500 tabular-nums">
                          {(msg.pdfAttachment.fileSizeBytes / 1024).toFixed(1)} KB
                        </p>
                      </div>
                    </div>
                    <a
                      href={`/api/pdfs/${msg.pdfAttachment.id}`}
                      target="_blank"
                      rel="noreferrer"
                      className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Open PDF
                    </a>
                  </div>
                )}

                <p
                  className={`mt-1.5 text-[11px] tabular-nums ${
                    msg.sender === 'user' ? 'text-teal-100 text-right' : 'text-slate-400'
                  }`}
                >
                  {msg.timestamp}
                </p>
              </div>

              {msg.inlineButtons && (
                <div className="mt-1.5 flex items-center gap-2">
                  {msg.inlineButtons.map((btn) => (
                    <button
                      key={btn.action}
                      type="button"
                      disabled={busy}
                      onClick={() => void runAction(btn.action)}
                      className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 hover:border-slate-300 text-slate-700 rounded-lg transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      {btn.action === 'resend_otp' ? (
                        <RefreshCw className="w-3 h-3" />
                      ) : (
                        <X className="w-3 h-3" />
                      )}
                      {btn.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
          <div ref={chatBottomRef} />
        </div>

        {/* Message Composer + Telegram Reply Keyboard */}
        <div className="border-t border-slate-200 bg-white p-3 space-y-2.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendText();
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder="Enter 16-digit FAN, 12-digit FIN, or 6-digit OTP..."
              className="flex-1 min-w-0 px-3.5 py-2.5 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600 focus:border-transparent"
            />
            <button
              type="submit"
              disabled={busy || !inputText.trim()}
              className="px-4 py-2.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Send className="w-4 h-4" />
              Send
            </button>
          </form>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('forgot_fan', 'Forgot FAN / FIN')}
              className="px-2.5 py-2 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 rounded-md transition-colors truncate cursor-pointer"
            >
              Forgot FAN / FIN
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('dashboard', 'My Points')}
              className="px-2.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors truncate cursor-pointer"
            >
              My Points
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('buy_points', 'Request Points')}
              className="px-2.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors truncate cursor-pointer"
            >
              Request Points
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('language', 'Language')}
              className="px-2.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors truncate cursor-pointer"
            >
              Language ({user?.language === 'am' ? 'AM' : 'EN'})
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('help', 'Help')}
              className="px-2.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors truncate cursor-pointer"
            >
              Help
            </button>
            <button
              type="button"
              disabled={busy || !pending}
              onClick={() => void runAction('cancel_otp')}
              className="px-2.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-md transition-colors truncate cursor-pointer"
            >
              Cancel OTP
            </button>
          </div>
        </div>
      </section>

      {/* Right Column: Active API Session + Downloaded PDF Preview */}
      <div className="lg:col-span-5 space-y-6">
        <section className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2.5">
              <KeyRound className="w-4 h-4 text-teal-700 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900">Active OTP Session</h3>
            </div>
            <span className="text-xs text-slate-500">
              {pending ? 'Awaiting OTP' : 'Idle'}
            </span>
          </div>

          {pending ? (
            <div className="p-4 rounded-lg border border-slate-200 bg-slate-50 space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">FAN / FIN</span>
                <span className="font-mono tabular-nums text-slate-900 font-medium">{pending.fanMasked}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">Session ID</span>
                <span className="font-mono text-slate-900 truncate max-w-[200px]">{pending.sessionId}</span>
              </div>
              {pending.maskedMobile && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Mobile</span>
                  <span className="font-mono tabular-nums text-slate-900">{pending.maskedMobile}</span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">Expires</span>
                <span className="font-mono tabular-nums text-slate-700">
                  {new Date(pending.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
              <p className="pt-2 border-t border-slate-200 text-slate-600">
                Enter the 6-digit SMS OTP received on the resident&apos;s phone to call{' '}
                <span className="font-mono">POST /api/v1/pdf</span>.
              </p>
            </div>
          ) : (
            <div className="py-6 px-4 text-center rounded-lg border border-dashed border-slate-200 bg-slate-50">
              <p className="text-sm text-slate-600">No active OTP session</p>
              <p className="text-xs text-slate-500 mt-1">
                Send a 16-digit FAN or 12-digit FIN on the left to invoke <span className="font-mono">POST /api/v1/otp</span>.
              </p>
            </div>
          )}
        </section>

        <section className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between gap-3 mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Downloaded Fayda PDF</h3>
            {selectedPdf && (
              <a
                href={`/api/pdfs/${selectedPdf.id}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-medium text-teal-700 hover:text-teal-800 inline-flex items-center gap-1 whitespace-nowrap"
              >
                Open Full PDF
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>

          {selectedPdf ? (
            <div className="space-y-4">
              <div className="rounded-lg border border-slate-200 overflow-hidden bg-slate-100 h-72">
                <iframe
                  title={selectedPdf.fileName}
                  src={`/api/pdfs/${selectedPdf.id}`}
                  className="w-full h-full border-0"
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-slate-900 truncate font-mono">{selectedPdf.fileName}</p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {selectedPdf.fanMasked} · {(selectedPdf.fileSizeBytes / 1024).toFixed(1)} KB
                  </p>
                </div>
                <a
                  href={`/api/pdfs/${selectedPdf.id}`}
                  download={selectedPdf.fileName}
                  className="px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download PDF
                </a>
              </div>
            </div>
          ) : (
            <div className="py-8 px-4 text-center rounded-lg border border-dashed border-slate-200 bg-slate-50">
              <p className="text-sm text-slate-600">No PDF downloaded yet</p>
              <p className="text-xs text-slate-500 mt-1">
                Complete the FAN and OTP verification flow to preview and download the PDF.
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
