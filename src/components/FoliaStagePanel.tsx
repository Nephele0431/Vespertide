import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Radio,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { FoliaAutoDetectResponse, FoliaTestResponse } from '../hooks/useRoomSync';
import type { FoliaConnectionState, RoomState } from '../types';
import { formatDuration, formatSourceLabel, formatTimeClock } from '../utils/format';

interface FoliaStagePanelProps {
  roomState: RoomState;
  onSaveFoliaConfig: (cfg: {
    enabled?: boolean;
    baseUrl?: string;
    token?: string;
    clearToken?: boolean;
    takeoverMode?: boolean;
    autoConnectOnStartup?: boolean;
    autoReconnect?: boolean;
    allowDanmakuControl?: boolean;
    dismissUpgradeNotice?: boolean;
  }) => Promise<RoomState>;
  onAutoDetectFolia: () => Promise<FoliaAutoDetectResponse>;
  onTestFolia: (draft?: { baseUrl?: string; token?: string }) => Promise<FoliaTestResponse>;
  onRetryFailedTrack: (recordId: string) => Promise<RoomState>;
  onClearFailedTracks: () => Promise<RoomState>;
  onNotify: (msg: string) => void;
}

const STATE_META: Record<
  FoliaConnectionState,
  { label: string; iconClass: string; textClass: string }
> = {
  disabled: {
    label: '未启用',
    iconClass: 'text-slate-400',
    textClass: 'text-slate-500 dark:text-slate-400',
  },
  waiting: {
    label: '等待连接',
    iconClass: 'text-slate-400',
    textClass: 'text-slate-500 dark:text-slate-400',
  },
  checking: {
    label: '正在检测',
    iconClass: 'text-sky-600 dark:text-sky-400 animate-pulse',
    textClass: 'text-sky-700 dark:text-sky-400',
  },
  connected: {
    label: '已连接',
    iconClass: 'text-emerald-600 dark:text-emerald-400',
    textClass: 'text-emerald-700 dark:text-emerald-400',
  },
  auth_failed: {
    label: '鉴权失败',
    iconClass: 'text-rose-600 dark:text-rose-400',
    textClass: 'text-rose-700 dark:text-rose-400',
  },
  unavailable: {
    label: '服务不可用',
    iconClass: 'text-amber-600 dark:text-amber-400',
    textClass: 'text-amber-700 dark:text-amber-400',
  },
  reconnecting: {
    label: '正在重连',
    iconClass: 'text-amber-600 dark:text-amber-400 animate-pulse',
    textClass: 'text-amber-700 dark:text-amber-400',
  },
};

export function FoliaStagePanel({
  roomState,
  onSaveFoliaConfig,
  onAutoDetectFolia,
  onTestFolia,
  onRetryFailedTrack,
  onClearFailedTracks,
  onNotify,
}: FoliaStagePanelProps) {
  const folia = roomState.foliaBridge;
  const [baseUrlDraft, setBaseUrlDraft] = useState(folia.baseUrl);
  const [tokenDraft, setTokenDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [togglingTakeover, setTogglingTakeover] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<{
    ok: boolean;
    connectionState: FoliaConnectionState;
    message: string;
    isTemporary: boolean;
  } | null>(null);

  useEffect(() => {
    setBaseUrlDraft(folia.baseUrl);
  }, [folia.baseUrl]);

  const activeState: FoliaConnectionState =
    saving || testing || detecting
      ? 'checking'
      : folia.connectionState || (folia.connected ? 'connected' : folia.enabled ? 'waiting' : 'disabled');
  const stateMeta = STATE_META[activeState] || STATE_META.waiting;
  const foliaFailures = (roomState.failedTracks || []).filter((item) => item.engine === 'folia');

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setTestFeedback(null);
    try {
      const next = await onSaveFoliaConfig({
        enabled: true,
        baseUrl: baseUrlDraft.trim(),
        ...(tokenDraft.trim() ? { token: tokenDraft.trim() } : {}),
      });
      setTokenDraft('');
      onNotify(
        next.foliaBridge.connected
          ? next.foliaBridge.statusMessage || 'Folia Stage 配置已保存并已连通'
          : next.foliaBridge.statusMessage || '配置已保存，但当前未能连通 Folia Stage',
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存 Folia 配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await onTestFolia({
        baseUrl: baseUrlDraft.trim(),
        ...(tokenDraft.trim() ? { token: tokenDraft.trim() } : {}),
      });
      setTestFeedback({
        ok: res.ok,
        connectionState: res.result.connectionState,
        message: res.result.statusMessage,
        isTemporary: res.isTemporary,
      });
      onNotify(
        res.isTemporary
          ? `[临时检测，未覆盖已保存配置] ${res.result.statusMessage}`
          : res.result.statusMessage,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '检测 Folia 连接失败';
      setTestFeedback({
        ok: false,
        connectionState: 'unavailable',
        message,
        isTemporary: true,
      });
      onNotify(message);
    } finally {
      setTesting(false);
    }
  };

  const handleAutoDetect = async () => {
    setDetecting(true);
    setTestFeedback(null);
    try {
      const res = await onAutoDetectFolia();
      if (res.baseUrl) {
        setBaseUrlDraft(res.baseUrl);
      }
      setTokenDraft('');
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '自动检测本机 Folia 失败');
    } finally {
      setDetecting(false);
    }
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setSaving(true);
    setTestFeedback(null);
    try {
      const next = await onSaveFoliaConfig({ enabled: nextEnabled });
      onNotify(
        nextEnabled
          ? next.foliaBridge.statusMessage || '已开启 Folia Stage 连接'
          : '已关闭 Folia Stage 连接并恢复本地播放通道',
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '切换 Folia 连接失败');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleTakeover = async (nextTakeover: boolean) => {
    setTogglingTakeover(true);
    try {
      await onSaveFoliaConfig({ takeoverMode: nextTakeover });
      onNotify(
        nextTakeover
          ? '已开启 Folia 接管播放（严格单路输出：本地播放器已立即停止）'
          : '已切回 Vespertide 本地播放模式',
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '切换播放输出模式失败');
    } finally {
      setTogglingTakeover(false);
    }
  };

  const handleRetryRecord = async (recordId: string) => {
    setRetryingId(recordId);
    try {
      await onRetryFailedTrack(recordId);
      onNotify('已重新触发 Folia 播放该曲目');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '重试失败');
    } finally {
      setRetryingId(null);
    }
  };

  const currentPos = folia.currentPositionSec ?? 0;
  const currentDur = folia.currentDurationSec ?? 0;
  const liveProgressPct = currentDur > 0 ? Math.min(100, (currentPos / currentDur) * 100) : 0;

  return (
    <div className="space-y-6">
      {/* One-time migration notice for legacy foliaSyncPlayback users */}
      {folia.upgradeNotice && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/35 p-4 flex items-start justify-between gap-3 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{folia.upgradeNotice}</span>
          </div>
          <button
            type="button"
            onClick={() =>
              void onSaveFoliaConfig({ dismissUpgradeNotice: true }).catch((e) =>
                onNotify(e instanceof Error ? e.message : '关闭提醒失败'),
              )
            }
            className="p-1 rounded-md text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 shrink-0"
            aria-label="关闭迁移提醒"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Primary Control Header & Strict Single-Output Mode Split */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-violet-600 dark:text-violet-400" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Folia 舞台联动（Stage API 0.8.4）
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed max-w-2xl">
              通过本机回环接口连接开源桌面播放器 Folia。本版本采用严格单路输出架构：你可以仅连接 Folia 浏览其专属曲库，或开启「由 Folia 接管播放」让全部点歌统一交由 Folia 播放与渲染动态歌词，绝不出现双端同时出声。
            </p>
          </div>
          <div className="inline-flex items-center gap-2 text-xs font-medium shrink-0 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950">
            <Radio className={`w-3.5 h-3.5 ${stateMeta.iconClass}`} />
            <span className={stateMeta.textClass}>
              {activeState === 'connected' && folia.wsConnected ? '已连接 · 实时同步' : stateMeta.label}
            </span>
          </div>
        </div>

        {/* Two Explicit Independent Switches: Connect vs Takeover */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                1. 连接 Folia（Stage API）
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                开启后保持本机回环连接与状态订阅，可在聚合点歌库使用独立的「Folia 专属」检索标签；不改变当前本地播放输出。
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer shrink-0 pt-0.5">
              <input
                type="checkbox"
                disabled={saving || detecting}
                checked={folia.enabled}
                onChange={(e) => void handleToggleEnabled(e.target.checked)}
                className="accent-violet-600 w-4 h-4"
              />
              <span>{folia.enabled ? '已连接' : '已关闭'}</span>
            </label>
          </div>

          <div
            className={`p-4 rounded-xl border flex items-start justify-between gap-4 transition-colors ${
              folia.takeoverMode
                ? 'border-violet-400 dark:border-violet-700 bg-violet-50/60 dark:bg-violet-950/30'
                : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60'
            } ${!folia.enabled ? 'opacity-65' : ''}`}
          >
            <div className="space-y-1">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                2. 由 Folia 接管播放（单路输出）
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                开启后立即停止本地音频输出，全部队列曲目（含网易云/QQ/B站音乐与 Folia 曲目）统一交给 Folia 匹配并播放，禁用本地回退；单曲无法匹配时自动跳过 1 次并保留失败记录。
              </p>
            </div>
            <label
              className={`inline-flex items-center gap-2 text-xs font-medium shrink-0 pt-0.5 ${
                folia.enabled ? 'cursor-pointer' : 'cursor-not-allowed'
              }`}
            >
              <input
                type="checkbox"
                disabled={!folia.enabled || togglingTakeover || saving}
                checked={folia.takeoverMode}
                onChange={(e) => void handleToggleTakeover(e.target.checked)}
                className="accent-violet-600 w-4 h-4"
              />
              <span>{folia.takeoverMode ? '接管中' : '本地输出'}</span>
            </label>
          </div>
        </div>

        {/* Live Folia Stage Status Bar */}
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-4 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-slate-800 dark:text-slate-200">
              {folia.statusMessage || '尚未连接 Folia Stage'}
            </span>
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {folia.playerState && <span>状态 {folia.playerState}</span>}
              {folia.playbackContext && <span>· {folia.playbackContext}</span>}
              {folia.lastCheckedAt && <span>· 更新于 {formatTimeClock(folia.lastCheckedAt)}</span>}
            </div>
          </div>

          {folia.connected && folia.currentFoliaTitle && (
            <div className="pt-2 border-t border-slate-200/70 dark:border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-700 dark:text-slate-300 truncate">
                  Folia 当前舞台曲目：<strong className="font-semibold">{folia.currentFoliaTitle}</strong>
                </span>
                <span className="font-mono tabular-nums text-slate-500 shrink-0">
                  {formatDuration(currentPos)} / {formatDuration(currentDur)}
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-violet-600 rounded-full transition-[width] duration-300"
                  style={{ width: `${liveProgressPct}%` }}
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Connection Credentials & Behavior Settings */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              本机连接配置与自动检测
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              仅允许访问本机回环地址（127.0.0.1 / localhost）；Bearer Token 仅在 Node.js 后端加密保存与发送，绝不暴露至浏览器或 OBS 页面。
            </p>
          </div>
          <button
            type="button"
            disabled={detecting || saving}
            onClick={() => void handleAutoDetect()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-violet-300 dark:border-violet-800 bg-violet-50/70 dark:bg-violet-950/30 text-violet-700 dark:text-violet-300 hover:bg-violet-100/70 dark:hover:bg-violet-900/40 disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <ScanSearch className={`w-3.5 h-3.5 ${detecting ? 'animate-pulse' : ''}`} />
            {detecting ? '正在检测本机 Folia...' : '自动检测本机 Folia'}
          </button>
        </div>

        <form onSubmit={handleSave} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end text-xs">
          <div className="md:col-span-4 space-y-1">
            <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
              Stage API 地址
            </label>
            <input
              type="text"
              value={baseUrlDraft}
              onChange={(e) => {
                setBaseUrlDraft(e.target.value);
                setTestFeedback(null);
              }}
              placeholder="http://127.0.0.1:32107"
              className="w-full px-3 py-2 font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-violet-500/30"
            />
          </div>

          <div className="md:col-span-5 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <KeyRound className="w-3 h-3" />
                <span>Bearer Token{folia.hasToken ? '（后端已加密保存）' : '（未配置）'}</span>
              </label>
              {folia.hasToken && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void onSaveFoliaConfig({ clearToken: true })
                      .then(() => {
                        setTokenDraft('');
                        onNotify('已清除保存的 Folia Token');
                      })
                      .catch((err) => onNotify(err instanceof Error ? err.message : '清除失败'))
                  }
                  className="text-[11px] text-rose-600 dark:text-rose-400 hover:underline"
                >
                  清除 Token
                </button>
              )}
            </div>
            <input
              type="password"
              value={tokenDraft}
              onChange={(e) => {
                setTokenDraft(e.target.value);
                setTestFeedback(null);
              }}
              placeholder={
                folia.hasToken
                  ? '留空沿用已保存令牌，或粘贴新令牌覆盖'
                  : '粘贴 Folia Stage Bearer Token（或点击右上角自动检测）'
              }
              className="w-full px-3 py-2 font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-violet-500/30"
            />
          </div>

          <div className="md:col-span-3 flex items-center gap-2">
            <button
              type="submit"
              disabled={saving || testing || detecting}
              className="flex-1 px-3 py-2 text-xs font-medium rounded-lg bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              {saving ? '保存中...' : '保存并连接'}
            </button>
            <button
              type="button"
              disabled={saving || testing || detecting}
              onClick={() => void handleTest()}
              className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
              测试连接
            </button>
          </div>
        </form>

        {testFeedback && (
          <div
            className={`rounded-lg px-3.5 py-2.5 border text-xs flex items-start gap-2 ${
              testFeedback.ok
                ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300'
                : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300'
            }`}
          >
            {testFeedback.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span>
              {testFeedback.isTemporary ? '【临时测试，未覆盖保存项】' : ''}
              {testFeedback.message}
            </span>
          </div>
        )}

        {/* Behavior Preferences */}
        <div className="pt-4 border-t border-slate-100 dark:border-slate-800 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <label className="flex items-start justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">启动时自动连接</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                打开 Vespertide 时自动握手本机 Folia Stage
              </div>
            </div>
            <input
              type="checkbox"
              checked={folia.autoConnectOnStartup}
              onChange={(e) =>
                void onSaveFoliaConfig({ autoConnectOnStartup: e.target.checked }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '更新失败'),
                )
              }
              className="accent-violet-600 mt-0.5 shrink-0"
            />
          </label>

          <label className="flex items-start justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">断线自动重连</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                Folia 重启或短暂断开时自动恢复状态同步
              </div>
            </div>
            <input
              type="checkbox"
              checked={folia.autoReconnect}
              onChange={(e) =>
                void onSaveFoliaConfig({ autoReconnect: e.target.checked }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '更新失败'),
                )
              }
              className="accent-violet-600 mt-0.5 shrink-0"
            />
          </label>

          <label className="flex items-start justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">允许弹幕控制切歌</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                接管期间允许点歌人通过弹幕「切歌」跳过当前 Folia 曲目
              </div>
            </div>
            <input
              type="checkbox"
              checked={folia.allowDanmakuControl}
              onChange={(e) =>
                void onSaveFoliaConfig({ allowDanmakuControl: e.target.checked }).catch((err) =>
                  onNotify(err instanceof Error ? err.message : '更新失败'),
                )
              }
              className="accent-violet-600 mt-0.5 shrink-0"
            />
          </label>
        </div>
      </section>

      {/* Folia Failed Track History (Strategy A) */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Folia 播放失败记录（单曲自动跳过，支持手动重试）
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              接管模式下遇到未匹配或不支持的曲目时绝不回退本地出声，会自动跳过并记录于此；若为 Folia 整体断连或未授权，则会保留当前队列等待恢复。
            </p>
          </div>
          {foliaFailures.length > 0 && (
            <button
              type="button"
              onClick={() =>
                void onClearFailedTracks()
                  .then(() => onNotify('已清空失败曲目记录'))
                  .catch((err) => onNotify(err instanceof Error ? err.message : '清空失败'))
              }
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              清空记录
            </button>
          )}
        </div>

        {foliaFailures.length === 0 ? (
          <div className="py-10 px-6 text-center text-xs text-slate-500 dark:text-slate-400">
            暂无 Folia 播放失败记录
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {foliaFailures.map((rec) => (
              <div
                key={rec.id}
                className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                      {rec.track.title}
                    </span>
                    <span className="text-slate-500 dark:text-slate-400 truncate">
                      {rec.track.artist} · {formatSourceLabel(rec.track.source)}
                    </span>
                    <span className="font-mono tabular-nums text-[11px] text-slate-400">
                      {formatTimeClock(rec.timestamp)}
                    </span>
                  </div>
                  <p className="text-rose-600 dark:text-rose-400 break-words">{rec.reason}</p>
                </div>

                <button
                  type="button"
                  disabled={retryingId === rec.id}
                  onClick={() => void handleRetryRecord(rec.id)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {retryingId === rec.id ? '重试中...' : '手动重试'}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
