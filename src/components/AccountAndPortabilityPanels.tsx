import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  GripVertical,
  LogOut,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { DesktopClientState, DesktopUpdaterConfig } from '../hooks/useDesktopBridge';
import type {
  AccountProfile,
  BilibiliSourceMode,
  LocalPlatformSource,
  RequestRuleConfig,
  RoomState,
} from '../types';
import { formatBilibiliModeLabel } from '../utils/format';
import { CoverArt } from './CoverArt';

interface AccountsPanelProps {
  roomState: RoomState;
  onGenerateBiliQr: () => Promise<{ qrcodeKey: string; url: string; qrDataUrl: string }>;
  onPollBiliQr: (qrcodeKey: string) => Promise<{
    status: 'waiting' | 'scanned' | 'expired' | 'confirmed';
    message: string;
  }>;
  onLoginBiliCookie: (cookie: string) => Promise<unknown>;
  onLogoutBili: () => Promise<unknown>;
  onGenerateNetEaseQr: () => Promise<{ unikey: string; url: string; qrDataUrl: string }>;
  onPollNetEaseQr: (unikey: string) => Promise<{
    status: 'waiting' | 'scanned' | 'expired' | 'confirmed';
    message: string;
  }>;
  onLoginNetEaseCookie: (cookie: string) => Promise<unknown>;
  onLogoutNetEase: () => Promise<unknown>;
  onGenerateQQQr: () => Promise<{ qrSessionId: string; qrDataUrl: string }>;
  onPollQQQr: (qrSessionId: string) => Promise<{
    status:
      | 'waiting'
      | 'scanned'
      | 'expired'
      | 'confirmed'
      | 'cancelled'
      | 'invalid'
      | 'network_error';
    message: string;
  }>;
  onCancelQQQr: (qrSessionId: string) => Promise<unknown>;
  onLoginQQCookie: (cookie: string) => Promise<unknown>;
  onLogoutQQ: () => Promise<unknown>;
  onVerifyAccounts: () => Promise<RoomState>;
  onUpdateRules: (patch: Partial<RequestRuleConfig>) => Promise<unknown>;
  onNotify: (msg: string) => void;
}

const PLATFORM_META: Record<
  LocalPlatformSource,
  { label: string; desc: string }
> = {
  netease: {
    label: '网易云音乐',
    desc: '支持免登录搜索；扫码或绑定账号可提升 VIP 曲目解析率',
  },
  qqmusic: {
    label: 'QQ 音乐',
    desc: '支持免登录搜索；扫码或绑定账号可提升绿钻曲目解析率',
  },
  bilibili: {
    label: '哔哩哔哩（视频 / 音频统一音源）',
    desc: '合并原 B站视频与 B站音频源，支持 BV/av/au 与自动备用换源',
  },
};

function renderVerificationBadge(profile: AccountProfile) {
  if (!profile.loggedIn) return null;
  if (profile.verificationStatus === 'invalid') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
        <ShieldAlert className="w-3 h-3" />
        凭证已失效，请重新登录
      </span>
    );
  }
  if (profile.verificationStatus === 'pending') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
        <AlertTriangle className="w-3 h-3" />
        待复核（网络波动时保留原登录态）
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
      <CheckCircle2 className="w-3 h-3" />
      凭证已验证
    </span>
  );
}

export function AccountsPanel({
  roomState,
  onGenerateBiliQr,
  onPollBiliQr,
  onLoginBiliCookie,
  onLogoutBili,
  onGenerateNetEaseQr,
  onPollNetEaseQr,
  onLoginNetEaseCookie,
  onLogoutNetEase,
  onGenerateQQQr,
  onPollQQQr,
  onCancelQQQr,
  onLoginQQCookie,
  onLogoutQQ,
  onVerifyAccounts,
  onUpdateRules,
  onNotify,
}: AccountsPanelProps) {
  const [biliQr, setBiliQr] = useState<{
    qrcodeKey: string;
    qrDataUrl: string;
    statusText: string;
    expired: boolean;
  } | null>(null);
  const [biliQrLoading, setBiliQrLoading] = useState(false);

  const [neteaseQr, setNeteaseQr] = useState<{
    unikey: string;
    qrDataUrl: string;
    statusText: string;
    expired: boolean;
  } | null>(null);
  const [neteaseQrLoading, setNeteaseQrLoading] = useState(false);

  const [qqQr, setQqQr] = useState<{
    qrSessionId: string;
    qrDataUrl: string;
    statusText: string;
    expired: boolean;
  } | null>(null);
  const [qqQrLoading, setQqQrLoading] = useState(false);

  const [biliCookieInput, setBiliCookieInput] = useState('');
  const [neteaseCookieInput, setNeteaseCookieInput] = useState('');
  const [qqCookieInput, setQqCookieInput] = useState('');
  const [submitting, setSubmitting] = useState<'bili' | 'netease' | 'qq' | null>(null);
  const [verifyingAccounts, setVerifyingAccounts] = useState(false);

  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  const biliPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const neteasePollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const qqPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeQqSessionRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const biliQrSeqRef = useRef(0);
  const neteaseQrSeqRef = useRef(0);
  const qqQrSeqRef = useRef(0);

  const stopBiliPolling = () => {
    biliQrSeqRef.current += 1;
    if (biliPollTimerRef.current) {
      clearInterval(biliPollTimerRef.current);
      biliPollTimerRef.current = null;
    }
  };

  const stopNetEasePolling = () => {
    neteaseQrSeqRef.current += 1;
    if (neteasePollTimerRef.current) {
      clearInterval(neteasePollTimerRef.current);
      neteasePollTimerRef.current = null;
    }
  };

  const stopQQPolling = (cancelServerSession = false) => {
    qqQrSeqRef.current += 1;
    if (qqPollTimerRef.current) {
      clearInterval(qqPollTimerRef.current);
      qqPollTimerRef.current = null;
    }
    if (cancelServerSession && activeQqSessionRef.current) {
      const sid = activeQqSessionRef.current;
      activeQqSessionRef.current = null;
      void onCancelQQQr(sid).catch(() => {});
    } else if (!cancelServerSession) {
      activeQqSessionRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopBiliPolling();
      stopNetEasePolling();
      stopQQPolling(true);
    };
  }, []);

  const startBiliQr = async () => {
    stopBiliPolling();
    const seq = biliQrSeqRef.current;
    setBiliQrLoading(true);
    try {
      const qr = await onGenerateBiliQr();
      if (!mountedRef.current || biliQrSeqRef.current !== seq) return;
      setBiliQr({
        qrcodeKey: qr.qrcodeKey,
        qrDataUrl: qr.qrDataUrl,
        statusText: '请使用哔哩哔哩手机 App 扫描上方二维码',
        expired: false,
      });

      biliPollTimerRef.current = setInterval(async () => {
        if (!mountedRef.current || biliQrSeqRef.current !== seq) {
          stopBiliPolling();
          return;
        }
        try {
          const res = await onPollBiliQr(qr.qrcodeKey);
          if (!mountedRef.current || biliQrSeqRef.current !== seq) return;
          setBiliQr((prev) =>
            prev && prev.qrcodeKey === qr.qrcodeKey
              ? {
                  ...prev,
                  statusText: res.message,
                  expired: res.status === 'expired',
                }
              : prev,
          );
          if (res.status === 'confirmed') {
            stopBiliPolling();
            setBiliQr(null);
            onNotify('B站账号扫码登录成功，已解锁高清音视频与完整弹幕用户名');
          } else if (res.status === 'expired') {
            stopBiliPolling();
          }
        } catch {
          // transient error; keep polling briefly
        }
      }, 2500);
    } catch (err) {
      if (mountedRef.current && biliQrSeqRef.current === seq) {
        onNotify(err instanceof Error ? err.message : '获取 B站二维码失败');
      }
    } finally {
      if (mountedRef.current && biliQrSeqRef.current === seq) {
        setBiliQrLoading(false);
      }
    }
  };

  const startNetEaseQr = async () => {
    stopNetEasePolling();
    const seq = neteaseQrSeqRef.current;
    setNeteaseQrLoading(true);
    try {
      const qr = await onGenerateNetEaseQr();
      if (!mountedRef.current || neteaseQrSeqRef.current !== seq) return;
      setNeteaseQr({
        unikey: qr.unikey,
        qrDataUrl: qr.qrDataUrl,
        statusText: '请使用网易云音乐手机 App 扫描上方二维码',
        expired: false,
      });

      neteasePollTimerRef.current = setInterval(async () => {
        if (!mountedRef.current || neteaseQrSeqRef.current !== seq) {
          stopNetEasePolling();
          return;
        }
        try {
          const res = await onPollNetEaseQr(qr.unikey);
          if (!mountedRef.current || neteaseQrSeqRef.current !== seq) return;
          setNeteaseQr((prev) =>
            prev && prev.unikey === qr.unikey
              ? {
                  ...prev,
                  statusText: res.message,
                  expired: res.status === 'expired',
                }
              : prev,
          );
          if (res.status === 'confirmed') {
            stopNetEasePolling();
            setNeteaseQr(null);
            onNotify('网易云音乐账号扫码登录成功，凭证已加密保存');
          } else if (res.status === 'expired') {
            stopNetEasePolling();
          }
        } catch {
          // transient error
        }
      }, 2500);
    } catch (err) {
      if (mountedRef.current && neteaseQrSeqRef.current === seq) {
        onNotify(err instanceof Error ? err.message : '获取网易云二维码失败');
      }
    } finally {
      if (mountedRef.current && neteaseQrSeqRef.current === seq) {
        setNeteaseQrLoading(false);
      }
    }
  };

  const startQQQr = async () => {
    stopQQPolling(true);
    const seq = qqQrSeqRef.current;
    setQqQrLoading(true);
    try {
      const qr = await onGenerateQQQr();
      if (!mountedRef.current || qqQrSeqRef.current !== seq) {
        void onCancelQQQr(qr.qrSessionId).catch(() => {});
        return;
      }
      activeQqSessionRef.current = qr.qrSessionId;
      setQqQr({
        qrSessionId: qr.qrSessionId,
        qrDataUrl: qr.qrDataUrl,
        statusText: '请使用手机 QQ 扫描上方二维码授权 QQ 音乐登录',
        expired: false,
      });

      qqPollTimerRef.current = setInterval(async () => {
        if (!mountedRef.current || qqQrSeqRef.current !== seq || activeQqSessionRef.current !== qr.qrSessionId) {
          stopQQPolling(false);
          return;
        }
        try {
          const res = await onPollQQQr(qr.qrSessionId);
          if (!mountedRef.current || qqQrSeqRef.current !== seq || activeQqSessionRef.current !== qr.qrSessionId) {
            return;
          }
          setQqQr((prev) =>
            prev && prev.qrSessionId === qr.qrSessionId
              ? {
                  ...prev,
                  statusText: res.message,
                  expired:
                    res.status === 'expired' ||
                    res.status === 'cancelled' ||
                    res.status === 'invalid',
                }
              : prev,
          );
          if (res.status === 'confirmed') {
            stopQQPolling(false);
            setQqQr(null);
            onNotify('QQ 音乐扫码登录成功，凭证已加密保存');
          } else if (
            res.status === 'expired' ||
            res.status === 'cancelled' ||
            res.status === 'invalid'
          ) {
            stopQQPolling(false);
          }
        } catch {
          // network error during poll
        }
      }, 2500);
    } catch (err) {
      if (mountedRef.current && qqQrSeqRef.current === seq) {
        onNotify(err instanceof Error ? err.message : '获取 QQ 音乐二维码失败');
      }
    } finally {
      if (mountedRef.current && qqQrSeqRef.current === seq) {
        setQqQrLoading(false);
      }
    }
  };

  const handleBiliCookieSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!biliCookieInput.trim()) return;
    setSubmitting('bili');
    try {
      await onLoginBiliCookie(biliCookieInput);
      setBiliCookieInput('');
      onNotify('B站 Cookie 验证通过并已加密保存');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'B站 Cookie 验证失败');
    } finally {
      setSubmitting(null);
    }
  };

  const handleNetEaseCookieSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!neteaseCookieInput.trim()) return;
    setSubmitting('netease');
    try {
      await onLoginNetEaseCookie(neteaseCookieInput);
      setNeteaseCookieInput('');
      onNotify('网易云 MUSIC_U 验证通过并已加密保存');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '网易云凭证验证失败');
    } finally {
      setSubmitting(null);
    }
  };

  const handleQQCookieSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!qqCookieInput.trim()) return;
    setSubmitting('qq');
    try {
      await onLoginQQCookie(qqCookieInput);
      setQqCookieInput('');
      onNotify('QQ 音乐 Cookie 验证通过并已加密保存');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'QQ 音乐凭证验证失败');
    } finally {
      setSubmitting(null);
    }
  };

  const { bilibili, netease, qqmusic } = roomState.accounts;
  const sourcePriority: LocalPlatformSource[] =
    roomState.rules.sourcePriority && roomState.rules.sourcePriority.length > 0
      ? roomState.rules.sourcePriority
      : ['netease', 'qqmusic', 'bilibili'];
  const enabledLocalSources: LocalPlatformSource[] = Array.isArray(
    roomState.rules.enabledLocalSources,
  )
    ? roomState.rules.enabledLocalSources
    : ['netease', 'qqmusic', 'bilibili'];
  const bilibiliMode: BilibiliSourceMode =
    roomState.rules.bilibiliSourceMode || 'aggregate_and_fallback';

  const persistPriority = (nextOrder: LocalPlatformSource[]) => {
    void onUpdateRules({ sourcePriority: nextOrder })
      .then(() => onNotify('已更新本地音源优先级并保存'))
      .catch((err) => onNotify(err instanceof Error ? err.message : '保存音源优先级失败'));
  };

  const movePriority = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= sourcePriority.length) return;
    const next = [...sourcePriority];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    persistPriority(next);
  };

  const toggleLocalPlatform = (platform: 'netease' | 'qqmusic') => {
    const exists = enabledLocalSources.includes(platform);
    const next = exists
      ? enabledLocalSources.filter((s) => s !== platform)
      : [...enabledLocalSources, platform];
    void onUpdateRules({ enabledLocalSources: next }).catch((err) =>
      onNotify(err instanceof Error ? err.message : '更新本地音源开关失败'),
    );
  };

  const handleBilibiliModeChange = (mode: BilibiliSourceMode) => {
    const nextEnabled: LocalPlatformSource[] =
      mode === 'disabled'
        ? enabledLocalSources.filter((s) => s !== 'bilibili')
        : enabledLocalSources.includes('bilibili')
          ? enabledLocalSources
          : [...enabledLocalSources, 'bilibili'];
    void onUpdateRules({
      bilibiliSourceMode: mode,
      enabledLocalSources: nextEnabled,
    })
      .then(() => onNotify(`B站音乐音源模式已切换为「${formatBilibiliModeLabel(mode)}」`))
      .catch((err) => onNotify(err instanceof Error ? err.message : '更新 B站音源模式失败'));
  };

  const handleVerifyAll = async () => {
    setVerifyingAccounts(true);
    try {
      await onVerifyAccounts();
      onNotify('已完成已登录账号凭证状态复核');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '凭证复核失败');
    } finally {
      setVerifyingAccounts(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Local Music Source Priority & Aggregation Policy */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            <div className="space-y-1 min-w-0">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                本地音源优先级与聚合配置
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                聚合搜索与本地换源将按下方优先级顺序并发检索与匹配。所有已登录凭证均仅在本机加密保存，绝不下发至 OBS 或写入配置导出文件。（注：酷狗音源已下架，Folia 舞台请前往左侧「Folia 舞台」独立配置）
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={verifyingAccounts}
            onClick={() => void handleVerifyAll()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 self-start"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${verifyingAccounts ? 'animate-spin' : ''}`} />
            {verifyingAccounts ? '正在复核凭证...' : '重新验证已登账号'}
          </button>
        </div>

        {enabledLocalSources.length === 0 && (
          <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/35 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <span>
              暂无本地音源：当前所有本地音乐平台均已关闭，智能聚合搜索将返回空结果；若使用 Folia 舞台接管播放，请前往「Folia 舞台」开启接管，或至少开启一个本地音源。
            </span>
          </div>
        )}

        {/* Drag & Arrow Reorderable Priority List */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-medium text-slate-700 dark:text-slate-300">
              音源优先级顺序（支持拖拽或点击上下箭头调整，#1 最高）
            </span>
            <span className="font-mono tabular-nums">
              已启用 {enabledLocalSources.length} / 3 个本地平台
            </span>
          </div>

          <div className="space-y-2">
            {sourcePriority.map((platform, idx) => {
              const meta = PLATFORM_META[platform];
              const isEnabled =
                platform === 'bilibili'
                  ? bilibiliMode !== 'disabled'
                  : enabledLocalSources.includes(platform);
              const isDropTarget = dragOverIdx === idx && dragIdx !== null && dragIdx !== idx;

              return (
                <div
                  key={platform}
                  draggable
                  onDragStart={(e) => {
                    setDragIdx(idx);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', String(idx));
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragOverIdx !== idx) setDragOverIdx(idx);
                  }}
                  onDragLeave={() => {
                    if (dragOverIdx === idx) setDragOverIdx(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = dragIdx;
                    setDragIdx(null);
                    setDragOverIdx(null);
                    if (from !== null && from !== idx) {
                      const next = [...sourcePriority];
                      const [moved] = next.splice(from, 1);
                      next.splice(idx, 0, moved);
                      persistPriority(next);
                    }
                  }}
                  onDragEnd={() => {
                    setDragIdx(null);
                    setDragOverIdx(null);
                  }}
                  className={`p-3.5 rounded-xl border flex flex-col md:flex-row md:items-center justify-between gap-3 transition-colors ${
                    isDropTarget
                      ? 'border-rose-400 bg-rose-50/60 dark:bg-rose-950/30'
                      : isEnabled
                        ? 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/30 dark:bg-slate-950/30 opacity-70'
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <span
                      className="text-slate-400 cursor-grab active:cursor-grabbing mt-0.5 shrink-0"
                      title="拖拽调整优先级"
                    >
                      <GripVertical className="w-4 h-4" />
                    </span>
                    <span className="font-mono tabular-nums text-xs font-semibold text-rose-600 dark:text-rose-400 w-6 shrink-0 mt-0.5">
                      #{idx + 1}
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                        {meta.label}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {meta.desc}
                      </div>
                      {platform === 'bilibili' && (
                        <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                          提示：禁用 B站音乐音源仅关闭音乐搜索/换源，绝不影响 B站直播间弹幕连接与礼物监听。
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {platform === 'bilibili' ? (
                      <select
                        value={bilibiliMode}
                        onChange={(e) =>
                          handleBilibiliModeChange(e.target.value as BilibiliSourceMode)
                        }
                        aria-label="B站音乐音源模式"
                        className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200"
                      >
                        <option value="aggregate_and_fallback">参与聚合及换源</option>
                        <option value="fallback_only">仅作备用</option>
                        <option value="disabled">禁用音乐音源</option>
                      </select>
                    ) : (
                      <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer px-2 py-1">
                        <input
                          type="checkbox"
                          checked={isEnabled}
                          onChange={() => toggleLocalPlatform(platform)}
                          className="accent-rose-600"
                        />
                        <span>{isEnabled ? '已启用' : '已关闭'}</span>
                      </label>
                    )}

                    <div className="flex items-center gap-1 border-l border-slate-200 dark:border-slate-800 pl-2">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => movePriority(idx, -1)}
                        className="p-1.5 rounded-md text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-30"
                        title="提高优先级"
                        aria-label={`提高 ${meta.label} 优先级`}
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === sourcePriority.length - 1}
                        onClick={() => movePriority(idx, 1)}
                        className="p-1.5 rounded-md text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-30"
                        title="降低优先级"
                        aria-label={`降低 ${meta.label} 优先级`}
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Aggregation Ranking Toggles */}
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <label className="flex items-start justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">
                聚合搜索合并同歌多源
              </div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                相同歌曲按优先级保留主结果并附带备选平台，减少重复条目
              </div>
            </div>
            <input
              type="checkbox"
              checked={roomState.rules.mergeSearchResults}
              onChange={(e) =>
                void onUpdateRules({ mergeSearchResults: e.target.checked }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '更新失败'),
                )
              }
              className="accent-rose-600 mt-0.5 shrink-0"
            />
          </label>

          <label className="flex items-start justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">
                优先原唱版本（区分翻唱 / 现场 / 伴奏）
              </div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                原唱优先排前，不同版本不会错误合并，本地换源时也保持版本一致
              </div>
            </div>
            <input
              type="checkbox"
              checked={roomState.rules.preferOriginalVersion}
              onChange={(e) =>
                void onUpdateRules({ preferOriginalVersion: e.target.checked }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '更新失败'),
                )
              }
              className="accent-rose-600 mt-0.5 shrink-0"
            />
          </label>
        </div>
      </section>

      {/* Unified 3-Platform Account Cards (QR Primary + Collapsible Manual Cookie) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* 1. NetEase Cloud Music */}
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  网易云音乐账号
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  官方手机 App 扫码登录，解锁黑胶 VIP 曲库与私密歌单导入
                </p>
              </div>
              {netease.loggedIn && (
                <button
                  type="button"
                  onClick={() => void onLogoutNetEase().then(() => onNotify('已退出网易云账号'))}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  退出
                </button>
              )}
            </div>

            {netease.loggedIn ? (
              <div className="space-y-2.5">
                <div className="flex items-center gap-3.5 p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <CoverArt
                    src={netease.avatarUrl}
                    alt={netease.nickname || '网易云头像'}
                    source="netease"
                    className="w-11 h-11 shrink-0"
                    roundedClass="rounded-full"
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{netease.nickname}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5 truncate">
                      ID {netease.uid} · {netease.vipLabel || '已登录'}
                    </p>
                  </div>
                </div>
                <div>{renderVerificationBadge(netease)}</div>
              </div>
            ) : (
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col items-center text-center gap-3">
                {neteaseQr ? (
                  <>
                    <img
                      src={neteaseQr.qrDataUrl}
                      alt="网易云扫码登录二维码"
                      className="w-40 h-40 rounded-lg border border-slate-200 bg-white p-1.5"
                    />
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      {neteaseQr.statusText}
                    </p>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void startNetEaseQr()}
                        className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 hover:text-rose-700"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        刷新二维码
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          stopNetEasePolling();
                          setNeteaseQr(null);
                        }}
                        className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                      >
                        <X className="w-3.5 h-3.5" />
                        取消
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <QrCode className="w-7 h-7 text-slate-400" />
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      使用网易云音乐 App 扫码授权
                    </p>
                    <button
                      type="button"
                      disabled={neteaseQrLoading}
                      onClick={() => void startNetEaseQr()}
                      className="px-4 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors"
                    >
                      {neteaseQrLoading ? '正在生成二维码...' : '扫码登录网易云'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {!netease.loggedIn && (
            <details className="group pt-3 border-t border-slate-100 dark:border-slate-800 text-xs">
              <summary className="list-none flex items-center justify-between cursor-pointer text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200">
                <span>高级选项（手动 Cookie 登录）</span>
                <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
              </summary>
              <form onSubmit={handleNetEaseCookieSubmit} className="mt-2.5 flex gap-2">
                <input
                  type="password"
                  value={neteaseCookieInput}
                  onChange={(e) => setNeteaseCookieInput(e.target.value)}
                  placeholder="MUSIC_U=xxxx..."
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
                <button
                  type="submit"
                  disabled={submitting === 'netease'}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  {submitting === 'netease' ? '验证中' : '绑定'}
                </button>
              </form>
            </details>
          )}
        </section>

        {/* 2. QQ Music */}
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  QQ 音乐账号
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  手机 QQ 扫码授权，提升绿钻曲目直连解析率与歌单访问能力
                </p>
              </div>
              {qqmusic.loggedIn && (
                <button
                  type="button"
                  onClick={() => void onLogoutQQ().then(() => onNotify('已退出 QQ 音乐账号'))}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  退出
                </button>
              )}
            </div>

            {qqmusic.loggedIn ? (
              <div className="space-y-2.5">
                <div className="flex items-center gap-3.5 p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <CoverArt
                    src={qqmusic.avatarUrl}
                    alt={qqmusic.nickname || 'QQ音乐头像'}
                    source="qqmusic"
                    className="w-11 h-11 shrink-0"
                    roundedClass="rounded-full"
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{qqmusic.nickname}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5 truncate">
                      {qqmusic.uid ? `UIN ${qqmusic.uid} · ` : ''}
                      {qqmusic.vipLabel || '已登录'}
                    </p>
                  </div>
                </div>
                <div>{renderVerificationBadge(qqmusic)}</div>
              </div>
            ) : (
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col items-center text-center gap-3">
                {qqQr ? (
                  <>
                    <img
                      src={qqQr.qrDataUrl}
                      alt="QQ 音乐扫码登录二维码"
                      className="w-40 h-40 rounded-lg border border-slate-200 bg-white p-1.5"
                    />
                    <p className="text-xs text-slate-600 dark:text-slate-300">{qqQr.statusText}</p>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void startQQQr()}
                        className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 hover:text-emerald-700"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        刷新二维码
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          stopQQPolling(true);
                          setQqQr(null);
                        }}
                        className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                      >
                        <X className="w-3.5 h-3.5" />
                        取消
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <QrCode className="w-7 h-7 text-slate-400" />
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      使用手机 QQ 扫描二维码登录 QQ 音乐
                    </p>
                    <button
                      type="button"
                      disabled={qqQrLoading}
                      onClick={() => void startQQQr()}
                      className="px-4 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors"
                    >
                      {qqQrLoading ? '正在生成二维码...' : '扫码登录 QQ 音乐'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {!qqmusic.loggedIn && (
            <details className="group pt-3 border-t border-slate-100 dark:border-slate-800 text-xs">
              <summary className="list-none flex items-center justify-between cursor-pointer text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200">
                <span>高级选项（手动 Cookie 登录）</span>
                <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
              </summary>
              <form onSubmit={handleQQCookieSubmit} className="mt-2.5 flex gap-2">
                <input
                  type="password"
                  value={qqCookieInput}
                  onChange={(e) => setQqCookieInput(e.target.value)}
                  placeholder="uin=123456; qm_keyst=..."
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
                <button
                  type="submit"
                  disabled={submitting === 'qq'}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  {submitting === 'qq' ? '验证中' : '绑定'}
                </button>
              </form>
            </details>
          )}
        </section>

        {/* 3. Bilibili */}
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  哔哩哔哩账号
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  官方 Passport 扫码，解锁高清音视频与直播弹幕完整用户名
                </p>
              </div>
              {bilibili.loggedIn && (
                <button
                  type="button"
                  onClick={() => void onLogoutBili().then(() => onNotify('已退出 B站账号'))}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  退出
                </button>
              )}
            </div>

            {bilibili.loggedIn ? (
              <div className="space-y-2.5">
                <div className="flex items-center gap-3.5 p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <CoverArt
                    src={bilibili.avatarUrl}
                    alt={bilibili.nickname || 'B站头像'}
                    source="bilibili_video"
                    className="w-11 h-11 shrink-0"
                    roundedClass="rounded-full"
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{bilibili.nickname}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5 truncate">
                      UID {bilibili.uid} · {bilibili.vipLabel || '已登录'}
                    </p>
                  </div>
                </div>
                <div>{renderVerificationBadge(bilibili)}</div>
              </div>
            ) : (
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col items-center text-center gap-3">
                {biliQr ? (
                  <>
                    <img
                      src={biliQr.qrDataUrl}
                      alt="B站扫码登录二维码"
                      className="w-40 h-40 rounded-lg border border-slate-200 bg-white p-1.5"
                    />
                    <p className="text-xs text-slate-600 dark:text-slate-300">{biliQr.statusText}</p>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void startBiliQr()}
                        className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 hover:text-rose-700"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        刷新二维码
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          stopBiliPolling();
                          setBiliQr(null);
                        }}
                        className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                      >
                        <X className="w-3.5 h-3.5" />
                        取消
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <QrCode className="w-7 h-7 text-slate-400" />
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      使用哔哩哔哩手机 App 扫码授权
                    </p>
                    <button
                      type="button"
                      disabled={biliQrLoading}
                      onClick={() => void startBiliQr()}
                      className="px-4 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors"
                    >
                      {biliQrLoading ? '正在生成二维码...' : '扫码登录 B站'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {!bilibili.loggedIn && (
            <details className="group pt-3 border-t border-slate-100 dark:border-slate-800 text-xs">
              <summary className="list-none flex items-center justify-between cursor-pointer text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200">
                <span>高级选项（手动 Cookie 登录）</span>
                <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
              </summary>
              <form onSubmit={handleBiliCookieSubmit} className="mt-2.5 flex gap-2">
                <input
                  type="password"
                  value={biliCookieInput}
                  onChange={(e) => setBiliCookieInput(e.target.value)}
                  placeholder="SESSDATA=xxxx..."
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
                <button
                  type="submit"
                  disabled={submitting === 'bili'}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  {submitting === 'bili' ? '验证中' : '绑定'}
                </button>
              </form>
            </details>
          )}
        </section>
      </div>
    </div>
  );
}

interface UpdaterPanelProps {
  desktopState: DesktopClientState;
  onSaveUpdaterConfig: (cfg: Partial<DesktopUpdaterConfig>) => Promise<void>;
  onCheckForUpdates: () => Promise<void>;
  onDownloadHotUpdate: () => Promise<void>;
  onApplyHotUpdate: () => Promise<boolean> | undefined;
  onOpenExternalUrl: (url: string) => Promise<boolean> | undefined;
  onNotify: (msg: string) => void;
}

export function UpdaterPanel({
  desktopState,
  onSaveUpdaterConfig,
  onCheckForUpdates,
  onDownloadHotUpdate,
  onApplyHotUpdate,
  onOpenExternalUrl,
  onNotify,
}: UpdaterPanelProps) {
  const [repoDraft, setRepoDraft] = useState(desktopState.updaterConfig.githubRepo);
  const [mirrorDraft, setMirrorDraft] = useState(desktopState.updaterConfig.mirrorPrefix);

  useEffect(() => {
    setRepoDraft(desktopState.updaterConfig.githubRepo);
    setMirrorDraft(desktopState.updaterConfig.mirrorPrefix);
  }, [desktopState.updaterConfig.githubRepo, desktopState.updaterConfig.mirrorPrefix]);

  const upd = desktopState.updateState;

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <ArrowUpCircle className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                桌面端轻量热更新中心
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              从 GitHub Releases 自动拉取约 2MB 的核心热更包并执行 SHA-256 完整性校验，Windows 标准安装版（NSIS）与 macOS 安装版均无需手动重下完整安装包；若新版异常将自动回滚至上一可用版本。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={
                !desktopState.isDesktop ||
                upd.status === 'checking' ||
                upd.status === 'downloading'
              }
              onClick={() => void onCheckForUpdates()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-opacity disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${upd.status === 'checking' ? 'animate-spin' : ''}`} />
              {upd.status === 'checking' ? '检查更新中...' : '立即检查更新'}
            </button>

            {upd.status === 'available' && (
              <button
                type="button"
                onClick={() => void onDownloadHotUpdate()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                下载热更新 v{upd.latestVersion}
                {upd.bundleSize > 0
                  ? `（${(upd.bundleSize / 1024 / 1024).toFixed(2)} MB）`
                  : ''}
              </button>
            )}

            {upd.status === 'ready-to-restart' && (
              <button
                type="button"
                onClick={() => void onApplyHotUpdate()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                立即重启生效
              </button>
            )}

            {upd.status === 'shell-update-required' && upd.releasePageUrl && (
              <button
                type="button"
                onClick={() => void onOpenExternalUrl(upd.releasePageUrl)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                前往下载新版安装包
              </button>
            )}
          </div>
        </div>

        {/* Version Overview Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">当前核心版本</div>
            <div className="text-base font-semibold font-mono tabular-nums mt-1 text-slate-900 dark:text-slate-100">
              v{upd.currentAppVersion}
            </div>
          </div>
          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">桌面外壳版本</div>
            <div className="text-base font-semibold font-mono tabular-nums mt-1 text-slate-900 dark:text-slate-100">
              v{upd.shellVersion}
            </div>
          </div>
          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">运行模式</div>
            <div className="text-sm font-semibold mt-1.5 text-slate-900 dark:text-slate-100">
              {!desktopState.isDesktop
                ? '浏览器预览态（热更新仅桌面端可用）'
                : upd.runtimeMode === 'hot-updated'
                  ? '热更新核心运行中'
                  : '安装包内置核心'}
            </div>
          </div>
        </div>

        {/* Live Status & Download Progress */}
        {(upd.message || upd.status === 'downloading') && (
          <div className="p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span
                className={
                  upd.status === 'error'
                    ? 'text-rose-600 dark:text-rose-400 font-medium'
                    : upd.status === 'ready-to-restart' || upd.status === 'available'
                      ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                      : 'text-slate-700 dark:text-slate-300'
                }
              >
                {upd.message}
              </span>
              {upd.status === 'downloading' && (
                <span className="font-mono tabular-nums text-slate-500">{upd.downloadPercent}%</span>
              )}
            </div>
            {upd.status === 'downloading' && (
              <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-emerald-600 rounded-full transition-[width] duration-200"
                  style={{ width: `${upd.downloadPercent}%` }}
                />
              </div>
            )}
            {upd.releaseNotes && (
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed whitespace-pre-line">
                更新说明：{upd.releaseNotes}
              </p>
            )}
          </div>
        )}
      </section>

      {/* Update Source Settings */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">更新源与加速镜像设置</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            通过 GitHub Actions 发布版本时会自动注入仓库路径；国内网络可填写 HTTPS 镜像前缀以加速下载。
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void onSaveUpdaterConfig({
              githubRepo: repoDraft.trim(),
              mirrorPrefix: mirrorDraft.trim(),
            }).then(() => onNotify('热更新源配置已保存'));
          }}
          className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs items-end"
        >
          <div className="md:col-span-4 space-y-1">
            <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
              GitHub 仓库（CI 打包时自动写入）
            </label>
            <input
              type="text"
              disabled={!desktopState.isDesktop}
              value={repoDraft}
              onChange={(e) => setRepoDraft(e.target.value)}
              placeholder="例如 yourname/syncbeat-live"
              className="w-full px-3 py-2 font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 disabled:opacity-60"
            />
          </div>
          <div className="md:col-span-5 space-y-1">
            <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
              国内下载加速镜像前缀（可选，留空直连 GitHub）
            </label>
            <input
              type="text"
              disabled={!desktopState.isDesktop}
              value={mirrorDraft}
              onChange={(e) => setMirrorDraft(e.target.value)}
              placeholder="例如 https://gh-proxy.com/"
              className="w-full px-3 py-2 font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 disabled:opacity-60"
            />
          </div>
          <div className="md:col-span-3 flex items-center justify-between gap-2">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer whitespace-nowrap">
              <input
                type="checkbox"
                disabled={!desktopState.isDesktop}
                checked={desktopState.updaterConfig.autoCheckUpdates}
                onChange={(e) => {
                  void onSaveUpdaterConfig({ autoCheckUpdates: e.target.checked });
                  onNotify(e.target.checked ? '已开启启动时自动检查热更新' : '已关闭自动检查更新');
                }}
                className="accent-rose-600"
              />
              启动自动检测
            </label>
            <button
              type="submit"
              disabled={!desktopState.isDesktop}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              保存源
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
