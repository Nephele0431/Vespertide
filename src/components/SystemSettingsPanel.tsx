import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  Info,
  Keyboard,
  LockOpen,
  Monitor,
  Moon,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { DesktopClientState } from '../hooks/useDesktopBridge';
import type { RoomDiagnosticsInfo } from '../hooks/useRoomSync';
import type {
  PortableImportPreview,
  PortableRoomConfig,
  RequestRuleConfig,
  RoomState,
} from '../types';
import { formatSourceLabel, formatTimeClock } from '../utils/format';

interface SystemSettingsPanelProps {
  roomState: RoomState;
  desktopState: DesktopClientState;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  onSetAlwaysOnTop: (enabled: boolean) => Promise<void>;
  onSetCloseToTray: (enabled: boolean) => Promise<void>;
  onSetGlobalHotkeys: (enabled: boolean) => Promise<void>;
  onOpenDataFolder: () => Promise<boolean> | undefined;
  onUpdateRules: (patch: Partial<RequestRuleConfig>) => Promise<unknown>;
  onRetryFailedTrack: (recordId: string) => Promise<RoomState>;
  onClearFailedTracks: () => Promise<RoomState>;
  onExportConfig: () => Promise<PortableRoomConfig>;
  onPreviewImportConfig: (cfg: unknown) => Promise<PortableImportPreview>;
  onImportConfig: (cfg: Partial<PortableRoomConfig>) => Promise<RoomState>;
  onMigrateLockedToLocal: (passcode: string) => Promise<RoomState>;
  onGetDiagnostics: () => Promise<RoomDiagnosticsInfo>;
  onNotify: (msg: string) => void;
}

export function SystemSettingsPanel({
  roomState,
  desktopState,
  darkMode,
  onToggleDarkMode,
  onSetAlwaysOnTop,
  onSetCloseToTray,
  onSetGlobalHotkeys,
  onOpenDataFolder,
  onUpdateRules,
  onRetryFailedTrack,
  onClearFailedTracks,
  onExportConfig,
  onPreviewImportConfig,
  onImportConfig,
  onMigrateLockedToLocal,
  onGetDiagnostics,
  onNotify,
}: SystemSettingsPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingImportData, setPendingImportData] = useState<Partial<PortableRoomConfig> | null>(null);
  const [importPreview, setImportPreview] = useState<PortableImportPreview | null>(null);
  const [importBusy, setImportBusy] = useState(false);

  const [migratePasscode, setMigratePasscode] = useState('');
  const [migrating, setMigrating] = useState(false);

  const [diagnostics, setDiagnostics] = useState<RoomDiagnosticsInfo | null>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const policy = roomState.rules.localPlaybackPolicy;
  const localFailures = (roomState.failedTracks || []).filter((item) => item.engine === 'local');

  const refreshDiagnostics = async () => {
    setLoadingDiag(true);
    try {
      const info = await onGetDiagnostics();
      setDiagnostics(info);
    } catch {
      // ignore if locked
    } finally {
      setLoadingDiag(false);
    }
  };

  useEffect(() => {
    void refreshDiagnostics();
  }, [roomState.roomCode, roomState.obsOverlayCount, roomState.liveBridge.bilibiliRoomId]);

  const handleExport = async () => {
    try {
      const snapshot = await onExportConfig();
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vespertide-config-v2-${roomState.roomCode.toLowerCase()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify('已导出脱敏配置 JSON（不包含任何账号 Cookie、Folia Token 或密码）');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '导出配置失败');
    }
  };

  const handleSelectImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportBusy(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Partial<PortableRoomConfig>;
      const preview = await onPreviewImportConfig(parsed);
      setPendingImportData(parsed);
      setImportPreview(preview);
      if (!preview.valid) {
        onNotify(preview.errors[0] || '配置文件校验未通过');
      }
    } catch (err) {
      setPendingImportData(null);
      setImportPreview(null);
      onNotify(err instanceof Error ? `配置文件解析失败：${err.message}` : '无效的 JSON 配置文件');
    } finally {
      setImportBusy(false);
      e.target.value = '';
    }
  };

  const handleConfirmImport = async () => {
    if (!pendingImportData || !importPreview?.valid) return;
    setImportBusy(true);
    try {
      await onImportConfig(pendingImportData);
      setPendingImportData(null);
      setImportPreview(null);
      onNotify('已按预检结果导入配置并立即生效');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '导入配置失败');
    } finally {
      setImportBusy(false);
    }
  };

  const handleMigrateToLocal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!migratePasscode.trim()) {
      onNotify('请输入旧版主控口令或 B站身份码以确认解锁');
      return;
    }
    setMigrating(true);
    try {
      await onMigrateLockedToLocal(migratePasscode.trim());
      setMigratePasscode('');
      onNotify('验证通过，已迁移为无锁定的本机桌面工作区');
      void refreshDiagnostics();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '验证失败，请核对口令或身份码');
    } finally {
      setMigrating(false);
    }
  };

  const updatePolicy = (patch: Partial<RoomState['rules']['localPlaybackPolicy']>) => {
    void onUpdateRules({
      localPlaybackPolicy: {
        ...policy,
        ...patch,
      },
    }).catch((err) => onNotify(err instanceof Error ? err.message : '保存本地播放策略失败'));
  };

  return (
    <div className="space-y-6">
      {/* 1. Desktop Behavior & Appearance */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Monitor className="w-4 h-4 text-rose-600 dark:text-rose-400" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                桌面客户端行为与外观
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              窗口置顶、后台托盘常驻、全局游戏内快捷键与深浅色界面主题设置
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              {darkMode ? '切换浅色主题' : '切换深色主题'}
            </button>
            {desktopState.isDesktop && (
              <button
                type="button"
                onClick={() => void onOpenDataFolder()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                打开本地数据目录
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <label
            className={`flex items-center justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 ${
              desktopState.isDesktop ? 'cursor-pointer' : 'opacity-65 cursor-not-allowed'
            }`}
          >
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">关闭时最小化到系统托盘</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">后台稳定播歌与监听弹幕</div>
            </div>
            <input
              type="checkbox"
              disabled={!desktopState.isDesktop}
              checked={desktopState.closeToTray}
              onChange={(e) => {
                void onSetCloseToTray(e.target.checked);
                onNotify(e.target.checked ? '已开启关闭缩入系统托盘' : '关闭窗口将直接退出客户端');
              }}
              className="accent-rose-600 shrink-0"
            />
          </label>

          <label
            className={`flex items-center justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 ${
              desktopState.isDesktop ? 'cursor-pointer' : 'opacity-65 cursor-not-allowed'
            }`}
          >
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">窗口始终置顶</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">单屏直播时方便随时切歌</div>
            </div>
            <input
              type="checkbox"
              disabled={!desktopState.isDesktop}
              checked={desktopState.alwaysOnTop}
              onChange={(e) => {
                void onSetAlwaysOnTop(e.target.checked);
                onNotify(e.target.checked ? '已开启客户端窗口置顶' : '已取消客户端窗口置顶');
              }}
              className="accent-rose-600 shrink-0"
            />
          </label>

          <label
            className={`flex items-center justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 ${
              desktopState.isDesktop ? 'cursor-pointer' : 'opacity-65 cursor-not-allowed'
            }`}
          >
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">全局游戏内快捷键</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">全屏游戏无需切窗控歌</div>
            </div>
            <input
              type="checkbox"
              disabled={!desktopState.isDesktop}
              checked={desktopState.globalHotkeysEnabled}
              onChange={(e) => {
                void onSetGlobalHotkeys(e.target.checked);
                onNotify(e.target.checked ? '已启用全局快捷键' : '已停用全局快捷键');
              }}
              className="accent-rose-600 shrink-0"
            />
          </label>
        </div>

        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-slate-500 dark:text-slate-400">
          <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium">
            <Keyboard className="w-3.5 h-3.5" />
            <span>全局快捷键映射</span>
          </div>
          <span>
            切下一首{' '}
            <span className="font-mono text-slate-800 dark:text-slate-200 ml-1">
              {desktopState.hotkeys.nextTrack}
            </span>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            播放 / 暂停{' '}
            <span className="font-mono text-slate-800 dark:text-slate-200 ml-1">
              {desktopState.hotkeys.togglePlay}
            </span>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            静音切换{' '}
            <span className="font-mono text-slate-800 dark:text-slate-200 ml-1">
              {desktopState.hotkeys.toggleMute}
            </span>
          </span>
        </div>
      </section>

      {/* 2. Local Playback Failover & Error Policy */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            本地播放异常处理策略（仅本地输出生效）
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            当本地直连流遇到 VIP、版权受限、30 秒试听截断或网络超时时的自动换源与跳过策略；开启 Folia 接管播放后此策略自动停用。
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <label className="flex items-start justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">允许本地自动换源</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                按音源优先级自动尝试其他可用本地平台
              </div>
            </div>
            <input
              type="checkbox"
              checked={policy.enableFailover}
              onChange={(e) => updatePolicy({ enableFailover: e.target.checked })}
              className="accent-rose-600 mt-0.5 shrink-0"
            />
          </label>

          <label className="flex items-start justify-between gap-3 p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">全部失败时自动跳过</div>
              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                记录失败原因并切往下一首，防止直播间卡歌
              </div>
            </div>
            <input
              type="checkbox"
              checked={policy.skipWhenAllFailed}
              onChange={(e) => updatePolicy({ skipWhenAllFailed: e.target.checked })}
              className="accent-rose-600 mt-0.5 shrink-0"
            />
          </label>

          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 space-y-1.5">
            <label className="block font-medium text-slate-800 dark:text-slate-200">
              单源解析超时（3–30 秒）
            </label>
            <input
              type="number"
              min={3}
              max={30}
              value={policy.resolveTimeoutSec}
              onChange={(e) =>
                updatePolicy({
                  resolveTimeoutSec: Math.max(3, Math.min(30, Math.round(Number(e.target.value) || 8))),
                })
              }
              className="w-full px-2.5 py-1.5 font-mono tabular-nums rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
            />
          </div>

          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 space-y-1.5">
            <label className="block font-medium text-slate-800 dark:text-slate-200">
              最多换源尝试次数（0–5 次）
            </label>
            <input
              type="number"
              min={0}
              max={5}
              value={policy.maxFailoverAttempts}
              onChange={(e) =>
                updatePolicy({
                  maxFailoverAttempts: Math.max(0, Math.min(5, Math.round(Number(e.target.value) || 0))),
                })
              }
              className="w-full px-2.5 py-1.5 font-mono tabular-nums rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
            />
          </div>
        </div>

        {/* Local Failure Records */}
        {localFailures.length > 0 && (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
              <span className="font-medium text-slate-700 dark:text-slate-300">
                最近本地播放失败记录（{localFailures.length} 条）
              </span>
              <button
                type="button"
                onClick={() =>
                  void onClearFailedTracks()
                    .then(() => onNotify('已清空失败曲目记录'))
                    .catch((err) => onNotify(err instanceof Error ? err.message : '清空失败'))
                }
                className="inline-flex items-center gap-1 text-slate-500 hover:text-rose-600"
              >
                <Trash2 className="w-3.5 h-3.5" />
                清空
              </button>
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {localFailures.map((rec) => (
                <div
                  key={rec.id}
                  className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                        {rec.track.title}
                      </span>
                      <span className="text-slate-500 dark:text-slate-400">
                        {rec.track.artist} · {formatSourceLabel(rec.track.source)}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] text-slate-400">
                        {formatTimeClock(rec.timestamp)}
                      </span>
                    </div>
                    <p className="text-amber-700 dark:text-amber-400 mt-0.5 break-words">{rec.reason}</p>
                  </div>
                  <button
                    type="button"
                    disabled={retryingId === rec.id}
                    onClick={() => {
                      setRetryingId(rec.id);
                      void onRetryFailedTrack(rec.id)
                        .then(() => onNotify(`已重新尝试播放《${rec.track.title}》`))
                        .catch((err) => onNotify(err instanceof Error ? err.message : '重试失败'))
                        .finally(() => setRetryingId(null));
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RotateCcw className="w-3 h-3" />
                    {retryingId === rec.id ? '重试中...' : '手动重试'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* 3. Portable Config Backup & Migration (v2 JSON with Pre-Import Validation & Preview) */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              配置备份与迁移（JSON）
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              导出或恢复直播间规则、音源优先级、OBS 外观、空闲歌单与 Folia 非敏感偏好。导出文件严格脱敏，绝不含账号 Cookie、Folia Token、主控口令或加密密钥。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleExport()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              导出配置 JSON
            </button>
            <button
              type="button"
              disabled={importBusy}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              选择 JSON 预检导入
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={(e) => void handleSelectImportFile(e)}
              className="hidden"
            />
          </div>
        </div>

        {/* Two-step Import Preview Box */}
        {importPreview && (
          <div
            className={`rounded-xl border p-4 space-y-3 text-xs ${
              importPreview.valid
                ? 'border-sky-300 dark:border-sky-800 bg-sky-50/70 dark:bg-sky-950/30'
                : 'border-rose-300 dark:border-rose-800 bg-rose-50/70 dark:bg-rose-950/30'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-slate-100">
                {importPreview.valid ? (
                  <CheckCircle2 className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                ) : (
                  <ShieldAlert className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                )}
                <span>
                  {importPreview.valid
                    ? `导入预检通过（配置格式 v${importPreview.schemaVersion}）`
                    : '导入预检未通过，已阻止覆盖'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPendingImportData(null);
                  setImportPreview(null);
                }}
                className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
              >
                取消
              </button>
            </div>

            {importPreview.errors.length > 0 && (
              <ul className="list-disc pl-5 space-y-1 text-rose-700 dark:text-rose-300">
                {importPreview.errors.map((err, i) => (
                  <li key={i}>{err}</li>
                ))}
              </ul>
            )}

            {importPreview.valid && (
              <>
                <div className="space-y-1 text-slate-700 dark:text-slate-300">
                  <div>
                    将覆盖以下配置区块：
                    <span className="font-medium ml-1">
                      {importPreview.sectionsToOverwrite.join('、') || '无'}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    说明：导入不会清除或覆盖当前已登录的账号凭证与 Folia Token；旧版配置文件中未包含的字段会保留当前设定。
                  </div>
                </div>

                {importPreview.warnings.length > 0 && (
                  <div className="rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 p-2.5 space-y-1 text-amber-800 dark:text-amber-200">
                    <div className="font-medium flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>迁移提示</span>
                    </div>
                    <ul className="list-disc pl-5 space-y-0.5">
                      {importPreview.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={importBusy}
                    onClick={() => void handleConfirmImport()}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    {importBusy ? '导入中...' : '确认覆盖导入'}
                  </button>
                  <button
                    type="button"
                    disabled={importBusy}
                    onClick={() => {
                      setPendingImportData(null);
                      setImportPreview(null);
                    }}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    取消
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </section>

      {/* 4. Legacy Locked Workspace Migration (ONLY shown if old passcode or identityBound exists) */}
      {(roomState.hasHostPasscode || roomState.identityBound) && (
        <section className="rounded-xl border border-amber-300 dark:border-amber-800/80 bg-amber-50/60 dark:bg-amber-950/25 p-6 space-y-4">
          <div className="flex items-start gap-2.5">
            <LockOpen className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-amber-900 dark:text-amber-100">
                旧版锁定工作区迁移为本地工作区
              </h3>
              <p className="text-xs text-amber-800/90 dark:text-amber-200/80 leading-relaxed">
                检测到此工作区保留了旧版的{roomState.identityBound ? ' B站身份码绑定或' : ''}主控口令保护。桌面版现已默认仅监听本机回环地址，无需每次解锁；验证原有口令或身份码后可安全解除锁定，原有歌单、规则与账号登录态将完整保留。
              </p>
            </div>
          </div>

          <form onSubmit={handleMigrateToLocal} className="flex flex-col sm:flex-row gap-2.5 max-w-lg">
            <input
              type="password"
              value={migratePasscode}
              onChange={(e) => setMigratePasscode(e.target.value)}
              placeholder={
                roomState.identityBound ? '输入原有 B站身份码或主控口令' : '输入原有主控口令'
              }
              className="flex-1 px-3 py-2 text-xs rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-950"
            />
            <button
              type="submit"
              disabled={migrating}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800 disabled:opacity-50 whitespace-nowrap"
            >
              {migrating ? '验证迁移中...' : '验证并迁移为本地工作区'}
            </button>
          </form>
        </section>
      )}

      {/* 5. About & Local Diagnostics */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Info className="w-4 h-4 text-slate-500" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              关于与本地诊断信息
            </h3>
          </div>
          <button
            type="button"
            disabled={loadingDiag}
            onClick={() => void refreshDiagnostics()}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`w-3 h-3 ${loadingDiag ? 'animate-spin' : ''}`} />
            刷新诊断
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">B站直播间号</div>
            <div className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 mt-1">
              {roomState.liveBridge.bilibiliRoomId || '未连接直播间'}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">B站登录账号 UID</div>
            <div className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 mt-1">
              {roomState.accounts.bilibili.loggedIn && roomState.accounts.bilibili.uid
                ? roomState.accounts.bilibili.uid
                : '未登录'}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">OBS 透明源实时连接</div>
            <div className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 mt-1">
              {roomState.obsOverlayCount > 0 ? `已连接（${roomState.obsOverlayCount} 个源）` : '未连接（0 个源）'}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">本地工作区标识</div>
            <div className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 mt-1">
              {roomState.roomCode}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">本地服务监听端口</div>
            <div className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 mt-1">
              {diagnostics?.port ? `127.0.0.1:${diagnostics.port}` : '本机回环服务'}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
            <div className="text-slate-500 dark:text-slate-400">数据目录路径</div>
            <div
              className="font-mono text-[11px] font-medium text-slate-900 dark:text-slate-100 mt-1 truncate"
              title={diagnostics?.dataDir || ''}
            >
              {diagnostics?.dataDir || 'syncbeat-data'}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
