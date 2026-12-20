import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  ArrowUpToLine,
  Check,
  Copy,
  ExternalLink,
  FilePlus2,
  FolderOpen,
  Gift,
  GripVertical,
  Layers,
  Link2,
  ListMusic,
  Loader2,
  Lock,
  MessageSquare,
  Moon,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Send,
  Settings,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Unplug,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type DesktopPlaybackCommand, useDesktopBridge } from '../hooks/useDesktopBridge';
import { useRoomSync } from '../hooks/useRoomSync';
import { useSkinMods } from '../hooks/useSkinMods';
import type {
  GuardLevel,
  MediaTrack,
  OverlaySkin,
  SearchResultItem,
  SearchSourceFilter,
} from '../types';
import {
  buildModeUrl,
  formatDuration,
  formatGuardLabel,
  formatPlayCount,
  formatSourceLabel,
  formatTimeClock,
  formatVersionTagLabel,
  isRetiredSource,
} from '../utils/format';
import {
  clampInt,
  getPresetOverlayDimensions,
  resolveOverlayLayout,
} from '../utils/overlayLayout';
import { AccountsPanel, UpdaterPanel } from './AccountAndPortabilityPanels';
import { CoverArt } from './CoverArt';
import { DesktopTitleBar } from './DesktopTitleBar';
import { FoliaStagePanel } from './FoliaStagePanel';
import { MediaPlayerEngine } from './MediaPlayerEngine';
import { ObsOverlayPreviewStage } from './ObsOverlayView';
import { SystemSettingsPanel } from './SystemSettingsPanel';

type ConsoleTab =
  | 'console'
  | 'search'
  | 'danmaku'
  | 'folia'
  | 'overlay'
  | 'accounts'
  | 'settings'
  | 'updater';

interface StudioConsoleProps {
  roomCode: string;
  initialHostToken?: string;
  onSwitchRoom?: (nextCode: string, nextHostToken?: string) => void;
  darkMode: boolean;
  onToggleDarkMode: () => void;
}

const NAV_ITEMS: Array<{ id: ConsoleTab; label: string; icon: typeof ListMusic }> = [
  { id: 'console', label: '播控与队列', icon: ListMusic },
  { id: 'search', label: '聚合点歌库', icon: Search },
  { id: 'danmaku', label: '弹幕与规则', icon: SlidersHorizontal },
  { id: 'folia', label: 'Folia 舞台', icon: Sparkles },
  { id: 'overlay', label: 'OBS 透明组件', icon: Layers },
  { id: 'accounts', label: '账号与音源', icon: UserCheck },
  { id: 'settings', label: '系统设置', icon: Settings },
  { id: 'updater', label: '检测更新', icon: ArrowUpCircle },
];

export function StudioConsole({
  roomCode,
  initialHostToken,
  darkMode,
  onToggleDarkMode,
}: StudioConsoleProps) {
  const sync = useRoomSync(roomCode, 'console', '桌面主控台', initialHostToken);
  const [activeTab, setActiveTab] = useState<ConsoleTab>('console');
  const [toast, setToast] = useState('');

  // Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchSource, setSearchSource] = useState<SearchSourceFilter>('auto');
  const [searchResults, setSearchResults] = useState<SearchResultItem[]>([]);
  const [searching, setSearching] = useState(false);

  // Live bridge & danmaku test state
  const [biliRoomInput, setBiliRoomInput] = useState('');
  const [connectingLive, setConnectingLive] = useState(false);
  const [testUser, setTestUser] = useState('测试观众');
  const [testGuard, setTestGuard] = useState<GuardLevel>(0);
  const [testCmd, setTestCmd] = useState('点歌 稻香');
  const [sendingTest, setSendingTest] = useState(false);

  // Blacklist, danmaku capture keywords & idle drag-reorder state
  const [blacklistDraft, setBlacklistDraft] = useState('');
  const [captureKeywordDraft, setCaptureKeywordDraft] = useState('');
  const [dragIdleIdx, setDragIdleIdx] = useState<number | null>(null);
  const [dragOverIdleIdx, setDragOverIdleIdx] = useState<number | null>(null);
  const [idleImportOpen, setIdleImportOpen] = useState(false);
  const [idleImportUrl, setIdleImportUrl] = useState('');
  const [idleImportMode, setIdleImportMode] = useState<'append' | 'replace'>('append');
  const [idleImportLimit, setIdleImportLimit] = useState<number>(50);
  const [idleImporting, setIdleImporting] = useState(false);
  const [idleImportNotice, setIdleImportNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [passcodePrompt, setPasscodePrompt] = useState('');
  const [copiedObs, setCopiedObs] = useState(false);
  const [foliaEnqueuePrompt, setFoliaEnqueuePrompt] = useState<string>('');
  const [rematchTarget, setRematchTarget] = useState<{
    listType: 'queue' | 'idle';
    track: MediaTrack;
  } | null>(null);
  const [rematchQuery, setRematchQuery] = useState('');
  const [rematchResults, setRematchResults] = useState<SearchResultItem[]>([]);
  const [rematchLoading, setRematchLoading] = useState(false);

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? '' : curr));
    }, 3200);
  };

  const state = sync.roomState;
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const enabledLocal = state?.rules.enabledLocalSources || [];
    const biliMode = state?.rules.bilibiliSourceMode || 'aggregate_and_fallback';
    if (searchSource === 'netease' && !enabledLocal.includes('netease')) {
      setSearchSource('auto');
    } else if (searchSource === 'qqmusic' && !enabledLocal.includes('qqmusic')) {
      setSearchSource('auto');
    } else if (
      (searchSource === 'bilibili' ||
        searchSource === 'bilibili_video' ||
        searchSource === 'bilibili_audio') &&
      (!enabledLocal.includes('bilibili') || biliMode !== 'aggregate_and_fallback')
    ) {
      setSearchSource('auto');
    }
  }, [searchSource, state?.rules.enabledLocalSources, state?.rules.bilibiliSourceMode]);

  const handleDesktopCommand = useCallback(
    (cmd: DesktopPlaybackCommand) => {
      const current = stateRef.current;
      if (!current) return;
      if (cmd === 'next-track') {
        void sync.queueAction('next').catch((e) => notify(e.message));
      } else if (cmd === 'toggle-play') {
        void sync
          .updatePlayback({ isPlaying: !current.playback.isPlaying })
          .catch((e) => notify(e.message));
      } else if (cmd === 'toggle-mute') {
        if (current.foliaBridge.takeoverMode || current.playback.playbackEngine === 'folia') {
          notify('Folia 接管模式下暂不支持主控台静音，请在 Folia 客户端调节音量');
          return;
        }
        void sync
          .updatePlayback({ muted: !current.playback.muted })
          .catch((e) => notify(e.message));
      }
    },
    [sync],
  );

  const desktop = useDesktopBridge(handleDesktopCommand);
  const skinMods = useSkinMods();
  const skinModZipInputRef = useRef<HTMLInputElement | null>(null);
  const [skinModBusy, setSkinModBusy] = useState(false);

  const handleCreateSkinTemplate = async () => {
    setSkinModBusy(true);
    try {
      const created = await skinMods.createTemplate(roomCode, sync.hostToken);
      await sync.updateOverlay({
        skin: created.id,
        ...(created.tokens.accentColor ? { accentColor: created.tokens.accentColor } : {}),
      });
      notify(`已生成皮肤模板「${created.id}」并应用，可在皮肤目录直接编辑 manifest.json 与 skin.css`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '生成皮肤模板失败');
    } finally {
      setSkinModBusy(false);
    }
  };

  const handleImportSkinZip = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSkinModBusy(true);
    try {
      const imported = await skinMods.importZip(roomCode, file, sync.hostToken);
      await sync.updateOverlay({
        skin: imported.id,
        ...(imported.tokens.accentColor ? { accentColor: imported.tokens.accentColor } : {}),
      });
      notify(`已导入并应用皮肤 Mod：${imported.name}（${imported.id}）`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '导入皮肤 Mod 失败');
    } finally {
      setSkinModBusy(false);
      e.target.value = '';
    }
  };

  const handleSearch = async (e?: React.FormEvent, overrideQuery?: string) => {
    if (e) e.preventDefault();
    const q = (overrideQuery ?? searchQuery).trim();
    if (!q) return;
    setSearching(true);
    try {
      const list = await sync.searchTracks(q, searchSource);
      setSearchResults(list);
      if (list.length === 0) {
        notify('未检索到相关曲目，可尝试输入歌曲名、BV 号或完整链接');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : '搜索失败');
    } finally {
      setSearching(false);
    }
  };

  const handleImportIdlePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    const rawUrl = idleImportUrl.trim();
    if (!rawUrl) {
      setIdleImportNotice({ ok: false, text: '请先粘贴歌单链接或分享文案' });
      return;
    }
    setIdleImporting(true);
    setIdleImportNotice(null);
    try {
      const res = await sync.importIdlePlaylist(rawUrl, {
        mode: idleImportMode,
        limit: idleImportLimit,
      });
      const details: string[] = [];
      if (res.skippedDuplicates > 0) details.push(`跳过重复 ${res.skippedDuplicates} 首`);
      if (res.truncatedCount > 0) details.push(`因上限 100 首截断 ${res.truncatedCount} 首`);
      const suffix = details.length > 0 ? `（${details.join('，')}）` : '';
      const msg =
        res.addedCount > 0
          ? `已从${res.platformLabel}《${res.playlistName}》导入 ${res.addedCount} 首曲目${suffix}`
          : `《${res.playlistName}》中的曲目已全部存在于空闲歌单${suffix}`;
      setIdleImportNotice({ ok: true, text: msg });
      setIdleImportUrl('');
      notify(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '歌单解析或导入失败';
      setIdleImportNotice({ ok: false, text: msg });
      notify(msg);
    } finally {
      setIdleImporting(false);
    }
  };

  const handleEnqueue = async (item: SearchResultItem, pin = false) => {
    if (item.source === 'folia' && !state?.foliaBridge.takeoverMode) {
      setFoliaEnqueuePrompt(
        `《${item.title}》是 Folia 专属曲目，当前处于本地播放模式。请先前往「Folia 舞台」手动开启「由 Folia 接管播放」后再点播（系统不会私自切换音频输出通道）。`,
      );
      notify('Folia 专属曲目需开启「Folia 接管播放」后方可播放');
      return;
    }
    setFoliaEnqueuePrompt('');
    try {
      const res = await sync.enqueueTrack(item, {
        requesterName: '主播点歌',
        bypassRules: true,
        pin,
      });
      notify(res.message);
    } catch (err) {
      notify(err instanceof Error ? err.message : '点歌失败');
    }
  };

  const openRematchModal = async (listType: 'queue' | 'idle', track: MediaTrack) => {
    const defaultQuery = `${track.title} ${track.artist || ''}`.trim();
    setRematchTarget({ listType, track });
    setRematchQuery(defaultQuery);
    setRematchResults([]);
    setRematchLoading(true);
    try {
      const preferred: SearchSourceFilter =
        state?.foliaBridge.takeoverMode && state?.foliaBridge.enabled ? 'folia' : 'auto';
      const list = await sync.searchTracks(defaultQuery, preferred);
      setRematchResults(list);
    } catch (err) {
      notify(err instanceof Error ? err.message : '搜索替代曲目失败');
    } finally {
      setRematchLoading(false);
    }
  };

  const runRematchSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = rematchQuery.trim();
    if (!q) return;
    setRematchLoading(true);
    try {
      const preferred: SearchSourceFilter =
        state?.foliaBridge.takeoverMode && state?.foliaBridge.enabled ? 'folia' : 'auto';
      const list = await sync.searchTracks(q, preferred);
      setRematchResults(list);
    } catch (err) {
      notify(err instanceof Error ? err.message : '搜索替代曲目失败');
    } finally {
      setRematchLoading(false);
    }
  };

  const applyRematchCandidate = async (candidate: SearchResultItem) => {
    if (!rematchTarget) return;
    try {
      await sync.rematchTrack(rematchTarget.listType, rematchTarget.track.id, candidate);
      notify(`已将《${rematchTarget.track.title}》重新匹配至 ${formatSourceLabel(candidate.source)}`);
      setRematchTarget(null);
      setRematchResults([]);
    } catch (err) {
      notify(err instanceof Error ? err.message : '重新匹配失败');
    }
  };

  const handleConnectLive = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetRoom = biliRoomInput.trim() || state?.liveBridge.bilibiliRoomId || '';
    if (!targetRoom) {
      notify('请输入 B站直播间房间号');
      return;
    }
    setConnectingLive(true);
    try {
      const next = await sync.connectBilibiliLive(targetRoom);
      notify(next.liveBridge.statusMessage || '已发起直播间弹幕连接');
    } catch (err) {
      notify(err instanceof Error ? err.message : '直播间连接失败');
    } finally {
      setConnectingLive(false);
    }
  };

  const handleSendTestCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testCmd.trim()) return;
    setSendingTest(true);
    try {
      const res = await sync.sendTestDanmaku({
        kind: 'danmaku',
        username: testUser.trim() || '测试观众',
        content: testCmd.trim(),
        guardLevel: testGuard,
      });
      if (res.resultNote) notify(res.resultNote);
    } catch (err) {
      notify(err instanceof Error ? err.message : '测试发送失败');
    } finally {
      setSendingTest(false);
    }
  };

  const handleSendTestGift = async () => {
    try {
      const res = await sync.sendTestDanmaku({
        kind: 'gift',
        username: testUser.trim() || '测试观众',
        giftName: '电池礼物',
        num: 1,
        totalCoinYuan: Math.max(5, state?.rules.giftPinThresholdCoin || 5),
      });
      if (res.resultNote) notify(res.resultNote);
    } catch (err) {
      notify(err instanceof Error ? err.message : '礼物触发测试失败');
    }
  };

  const activeOverlayMod = state
    ? skinMods.mods.find((m) => m.id === state.overlay.skin)
    : undefined;
  const resolvedOverlayLayout = resolveOverlayLayout(state?.overlay, activeOverlayMod);
  const verticalPreset = getPresetOverlayDimensions('vertical', activeOverlayMod);
  const horizontalPreset = getPresetOverlayDimensions('horizontal', activeOverlayMod);
  const obsOverlayUrl = state
    ? buildModeUrl(
        'overlay',
        state.roomCode,
        state.overlay.skin,
        resolvedOverlayLayout.mode,
        resolvedOverlayLayout.isCustomSize
          ? { width: resolvedOverlayLayout.width, height: resolvedOverlayLayout.height }
          : null,
      )
    : '';

  const handleCopyObsUrl = async () => {
    if (!state || !obsOverlayUrl) return;
    try {
      await navigator.clipboard.writeText(obsOverlayUrl);
      setCopiedObs(true);
      notify('OBS 浏览器源地址已复制，可直接粘贴到 OBS Studio');
      setTimeout(() => setCopiedObs(false), 1800);
    } catch {
      notify('复制失败，请手动选中文本框复制');
    }
  };

  const handleUnlockHost = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await sync.verifyPasscode(passcodePrompt);
      setPasscodePrompt('');
      notify('主控口令验证成功');
    } catch (err) {
      notify(err instanceof Error ? err.message : '口令验证失败');
    }
  };

  const handleUnlockAndMigrateLocal = async () => {
    if (!passcodePrompt.trim()) {
      notify('请先输入原有的主控口令或 B站身份码');
      return;
    }
    try {
      await sync.migrateLockedRoomToLocal(passcodePrompt.trim());
      setPasscodePrompt('');
      notify('已验证并迁移为无锁定的本地工作区');
    } catch (err) {
      notify(err instanceof Error ? err.message : '验证失败，无法迁移为本地工作区');
    }
  };

  const activeNavTitle = NAV_ITEMS.find((n) => n.id === activeTab)?.label || '播控与队列';
  const liveConnected = Boolean(state?.liveBridge.connected);
  const liveAnchorName = state?.liveBridge.anchorName?.trim() || '';
  const liveRoomTitle = state?.liveBridge.roomTitle?.trim() || '';
  const headerRoomLabel = liveConnected
    ? [liveAnchorName, liveRoomTitle].filter(Boolean).join(' · ') || state?.roomName || '直播间'
    : state?.roomName || '本地桌面直播台';
  const headerRoomId = liveConnected && state?.liveBridge.bilibiliRoomId
    ? `直播间 ${state.liveBridge.bilibiliRoomId}`
    : `工作区 ${roomCode}`;

  return (
    <div
      className={`${desktop.isDesktop ? 'h-screen overflow-hidden' : 'min-h-screen'} flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100`}
    >
      {desktop.isDesktop && (
        <DesktopTitleBar
          desktopState={desktop.desktopState}
          roomCode={headerRoomId}
          onToggleAlwaysOnTop={() => void desktop.setAlwaysOnTop(!desktop.desktopState.alwaysOnTop)}
          onOpenUpdater={() => setActiveTab('updater')}
          onMinimize={() => void desktop.minimize()}
          onToggleMaximize={() => void desktop.toggleMaximize()}
          onClose={() => void desktop.closeWindow()}
        />
      )}
      <div className="flex-1 min-h-0 flex">
      {/* Desktop Sidebar (240px) */}
      <aside className="hidden lg:flex lg:flex-col w-60 shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="h-16 px-5 flex items-center border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/app-icon.png"
              alt="Vespertide"
              referrerPolicy="no-referrer"
              className="w-8 h-8 rounded-lg shadow-sm shrink-0 object-cover"
            />
            <span className="text-base font-bold tracking-tight whitespace-nowrap truncate">
              Vespertide
            </span>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const hasPendingUpdate =
              item.id === 'updater' &&
              (desktop.desktopState.updateState.status === 'available' ||
                desktop.desktopState.updateState.status === 'ready-to-restart');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </span>
                {hasPendingUpdate && (
                  <span
                    className="w-2 h-2 rounded-full bg-emerald-500 shrink-0"
                    title="发现新版本可热更新"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Real Desktop Status Summary in Sidebar Footer */}
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-2 text-xs text-slate-500 dark:text-slate-400">
          <div className="flex items-center justify-between">
            <span>直播弹幕</span>
            <span className={state?.liveBridge.connected ? 'text-emerald-600 dark:text-emerald-400 font-medium' : ''}>
              {state?.liveBridge.connected ? `房间 ${state.liveBridge.bilibiliRoomId}` : '未连接'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>OBS 透明源</span>
            <span
              className={
                (state?.obsOverlayCount || 0) > 0
                  ? 'text-emerald-600 dark:text-emerald-400 font-medium font-mono tabular-nums'
                  : 'font-mono tabular-nums'
              }
            >
              {(state?.obsOverlayCount || 0) > 0 ? `已连接 (${state?.obsOverlayCount})` : '未连接'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>音频输出</span>
            <span
              className={
                state?.foliaBridge.takeoverMode
                  ? 'text-violet-600 dark:text-violet-400 font-medium'
                  : 'text-slate-700 dark:text-slate-300'
              }
            >
              {state?.foliaBridge.takeoverMode ? 'Folia 接管' : '本地直连'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className={`flex-1 min-w-0 flex flex-col ${desktop.isDesktop ? 'overflow-y-auto' : ''}`}>
        {/* Clean Top Bar */}
        <header className="h-16 px-4 sm:px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 sticky top-0 z-20">
          <div className="flex items-center gap-2 text-sm min-w-0">
            <img
              src="/app-icon.png"
              alt="Vespertide"
              referrerPolicy="no-referrer"
              className="w-6 h-6 rounded-md shadow-sm lg:hidden shrink-0 object-cover"
            />
            <span className="font-semibold text-slate-900 dark:text-slate-100 lg:hidden whitespace-nowrap">
              Vespertide
            </span>
            <span className="text-slate-300 dark:text-slate-700 lg:hidden">/</span>
            <span
              className="text-slate-600 dark:text-slate-300 hidden lg:inline truncate max-w-[360px]"
              title={headerRoomLabel}
            >
              {headerRoomLabel}
            </span>
            <span className="text-slate-300 dark:text-slate-700 hidden lg:inline">/</span>
            <span className="font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0">
              {activeNavTitle}
            </span>
            <span className="text-slate-300 dark:text-slate-700 hidden sm:inline">·</span>
            <span
              className="hidden sm:inline text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0"
              title={
                liveConnected
                  ? `B站直播间号：${state?.liveBridge.bilibiliRoomId}`
                  : `本地桌面工作区标识：${roomCode}`
              }
            >
              {headerRoomId}
            </span>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              aria-label={darkMode ? '切换浅色主题' : '切换深色主题'}
              title={darkMode ? '切换浅色主题' : '切换深色主题'}
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        {/* Mobile Tab Navigation */}
        <div className="lg:hidden flex items-center gap-1 overflow-x-auto px-4 py-2 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Main Workspace Container */}
        <main className="flex-1 w-full max-w-[1280px] mx-auto px-4 sm:px-6 py-6 space-y-6">
          {/* Host Passcode / Identity Code Prompt if Locked */}
          {sync.authRequired && (
            <form
              onSubmit={handleUnlockHost}
              className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                <Lock className="w-4 h-4 shrink-0" />
                <span>
                  {state?.identityBound
                    ? '此房间已通过 B站身份码保护，请输入身份码或主控口令解锁播控与配置权限'
                    : '此房间已设置主控口令，请输入口令解锁播控与配置权限'}
                </span>
              </div>
              <div className="flex items-center gap-2 w-full sm:w-auto">
                <input
                  type="password"
                  value={passcodePrompt}
                  onChange={(e) => setPasscodePrompt(e.target.value)}
                  placeholder={state?.identityBound ? '输入 B站身份码或主控口令' : '输入主控口令'}
                  className="flex-1 sm:w-44 px-3 py-1.5 text-sm rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900"
                />
                <button
                  type="submit"
                  className="px-4 py-1.5 text-xs font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800 whitespace-nowrap"
                >
                  解锁
                </button>
                <button
                  type="button"
                  onClick={() => void handleUnlockAndMigrateLocal()}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-400 dark:border-amber-700 bg-white dark:bg-slate-900 text-amber-800 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-amber-950/60 whitespace-nowrap"
                >
                  解锁并迁移为本地工作区
                </button>
              </div>
            </form>
          )}

          {/* Toast Feedback Banner */}
          {toast && (
            <div className="fixed bottom-5 right-5 z-50 max-w-sm px-4 py-3 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-medium shadow-lg border border-slate-800 dark:border-slate-300">
              {toast}
            </div>
          )}

          {sync.loading || !state ? (
            <div className="space-y-4">
              <div className="h-36 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
              <div className="h-64 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
            </div>
          ) : (
            <>
              {state.storageHealth?.saveBlocked && (
                <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-4 py-3 flex items-start gap-2.5 text-xs text-rose-800 dark:text-rose-200">
                  <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-semibold">
                      本地数据保护已触发：本次会话已暂停自动覆盖写入，以防止原有配置或加密凭证丢失
                    </div>
                    {state.storageHealth.roomsLoadError && (
                      <div>{state.storageHealth.roomsLoadError}</div>
                    )}
                    {state.storageHealth.vaultLoadError && (
                      <div>{state.storageHealth.vaultLoadError}</div>
                    )}
                  </div>
                </div>
              )}
              {/* Persistent Unified Audio/Video Media Player Engine (stays mounted across all tabs) */}
              <MediaPlayerEngine
                playback={state.playback}
                foliaTakeoverMode={state.foliaBridge.takeoverMode}
                compact={activeTab !== 'console'}
                onExpandConsole={() => setActiveTab('console')}
                onUpdatePlayback={sync.updatePlayback}
                onReportLocalError={sync.reportLocalPlaybackError}
                onRetryTrack={sync.retryCurrentTrack}
                onNext={() => sync.queueAction('next')}
                onProgressSync={sync.sendPlaybackProgress}
              />

              {/* ========================================== */}
              {/* TAB 1: STUDIO CONSOLE & LIVE QUEUE         */}
              {/* ========================================== */}
              {activeTab === 'console' && (
                <div className="space-y-6">

                  {/* Compact KPI Overview Strip (Clean Typographic Metrics, Zero Pills) */}
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3.5">
                      <div className="text-xs text-slate-500 dark:text-slate-400">待播队列</div>
                      <div className="text-xl font-semibold font-mono tabular-nums mt-1">
                        {state.queue.length}
                        <span className="text-xs font-normal text-slate-400 ml-1">
                          / {state.rules.maxQueueSize} 首
                        </span>
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3.5">
                      <div className="text-xs text-slate-500 dark:text-slate-400">B站弹幕通道</div>
                      <div className="text-sm font-semibold mt-1.5 truncate">
                        {state.liveBridge.connected
                          ? `已连接 · ${state.liveBridge.bilibiliRoomId}`
                          : '未连接（前往弹幕页接入）'}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3.5">
                      <div className="text-xs text-slate-500 dark:text-slate-400">OBS 透明源</div>
                      <div className="text-sm font-semibold mt-1.5 truncate font-mono tabular-nums">
                        {state.obsOverlayCount > 0
                          ? `已连接 · ${state.obsOverlayCount} 个源`
                          : '未连接（0 个源）'}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3.5">
                      <div className="text-xs text-slate-500 dark:text-slate-400">播放输出与 Folia</div>
                      <div className="text-sm font-semibold mt-1.5 truncate">
                        {state.foliaBridge.takeoverMode
                          ? state.foliaBridge.connected
                            ? 'Folia 接管 · 已连通'
                            : 'Folia 接管 · 待恢复'
                          : '本地直连输出'}
                      </div>
                    </div>
                  </div>

                  {/* Two-Column Split: Queue Table + Live Danmaku & Quick Input */}
                  <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
                    {/* Left 2 Columns: Queue + Idle Fallback */}
                    <div className="xl:col-span-2 space-y-6">
                      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <h3 className="text-sm font-semibold">实时待播队列</h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                              直播弹幕点歌与本地点歌库添加均在此实时汇聚
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setActiveTab('search')}
                              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 whitespace-nowrap"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              搜索添歌
                            </button>
                            {state.queue.length > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  void sync
                                    .queueAction('clear')
                                    .then(() => notify('已清空待播队列'))
                                    .catch((e) => notify(e.message))
                                }
                                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                              >
                                清空队列
                              </button>
                            )}
                          </div>
                        </div>

                        {state.queue.length === 0 ? (
                          <div className="py-12 px-6 text-center space-y-3">
                            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                              待播队列当前为空
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                              可前往「聚合点歌库」检索网易云音乐或 B站视频，或在右侧测试台发送「点歌 歌名 / BV号」体验弹幕点歌。
                            </p>
                            <button
                              type="button"
                              onClick={() => setActiveTab('search')}
                              className="px-4 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors"
                            >
                              前往聚合搜索点歌
                            </button>
                          </div>
                        ) : (
                          <div className="divide-y divide-slate-100 dark:divide-slate-800">
                            {state.queue.map((item, idx) => (
                              <div
                                key={item.id}
                                className="px-5 py-3 flex items-center justify-between gap-3 hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                              >
                                <div className="flex items-center gap-3 min-w-0">
                                  <span className="text-xs font-mono tabular-nums text-slate-400 w-5 shrink-0">
                                    {String(idx + 1).padStart(2, '0')}
                                  </span>
                                  <CoverArt
                                    src={item.coverUrl}
                                    alt={item.title}
                                    source={item.source}
                                    className="w-10 h-10"
                                  />
                                  <div className="min-w-0">
                                    <p className="text-sm font-medium truncate">
                                      {item.pinned && (
                                        <span className="text-rose-600 dark:text-rose-400 mr-1.5">
                                          [置顶]
                                        </span>
                                      )}
                                      {item.title}
                                    </p>
                                      <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                        <span className="truncate max-w-[160px]">{item.artist}</span>
                                        <span aria-hidden="true">·</span>
                                        <span>{formatSourceLabel(item.source)}</span>
                                        {(item.retiredSource || isRetiredSource(item.source)) && (
                                          <>
                                            <span aria-hidden="true">·</span>
                                            <span className="text-amber-600 dark:text-amber-400 font-medium">
                                              音源已下架，可重新匹配
                                            </span>
                                          </>
                                        )}
                                        {item.foliaProvider && (
                                          <>
                                            <span aria-hidden="true">·</span>
                                            <span className="font-mono text-[11px] text-violet-600 dark:text-violet-400">
                                              {item.foliaProvider}
                                            </span>
                                          </>
                                        )}
                                        <span aria-hidden="true">·</span>
                                        <span className="font-mono tabular-nums">
                                          {formatDuration(item.durationSec)}
                                        </span>
                                        <span aria-hidden="true">·</span>
                                        <span>
                                          点歌：{item.requesterName}
                                          {formatGuardLabel(item.guardLevel)
                                            ? ` (${formatGuardLabel(item.guardLevel)})`
                                            : ''}
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-1 shrink-0">
                                    {(item.retiredSource || isRetiredSource(item.source)) && (
                                      <button
                                        type="button"
                                        onClick={() => void openRematchModal('queue', item)}
                                        className="px-2 py-1 text-[11px] font-medium rounded-md border border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 whitespace-nowrap mr-1"
                                      >
                                        重新匹配
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void sync
                                          .queueAction('playNow', item.id)
                                          .catch((e) => notify(e.message))
                                      }
                                      className="p-2 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700"
                                      title="立即播放"
                                    >
                                      <Play className="w-3.5 h-3.5" />
                                    </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void sync
                                        .queueAction('pin', item.id)
                                        .catch((e) => notify(e.message))
                                    }
                                    className="p-2 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700"
                                    title="置顶插队"
                                  >
                                    <ArrowUpToLine className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === 0}
                                    onClick={() =>
                                      void sync
                                        .queueAction('moveUp', item.id)
                                        .catch((e) => notify(e.message))
                                    }
                                    className="p-2 rounded-md text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 disabled:opacity-30"
                                    title="上移"
                                  >
                                    <ArrowUp className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === state.queue.length - 1}
                                    onClick={() =>
                                      void sync
                                        .queueAction('moveDown', item.id)
                                        .catch((e) => notify(e.message))
                                    }
                                    className="p-2 rounded-md text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 disabled:opacity-30"
                                    title="下移"
                                  >
                                    <ArrowDown className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void sync
                                        .queueAction('remove', item.id)
                                        .catch((e) => notify(e.message))
                                    }
                                    className="p-2 rounded-md text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                                    title="移除"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </section>

                      {/* Idle Fallback Playlist */}
                      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5">
                          <div className="flex items-center gap-2 min-w-0">
                            <h3 className="text-sm font-semibold">空闲歌单（队列为空时自动轮播）</h3>
                            <span className="text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                              {state.idlePlaylist.length}/100
                            </span>
                            {state.idlePlaylist.length > 1 && (
                              <span className="text-[11px] text-slate-400 dark:text-slate-500 hidden sm:inline">
                                · 支持拖拽或按钮调整顺序
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setIdleImportOpen((prev) => !prev);
                                setIdleImportNotice(null);
                              }}
                              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                                idleImportOpen
                                  ? 'border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300'
                                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                              }`}
                              title="通过网易云、QQ音乐或B站歌单/收藏夹链接批量导入空闲队列"
                            >
                              <Link2 className="w-3.5 h-3.5" />
                              导入歌单
                            </button>
                            <button
                              type="button"
                              disabled={state.idlePlaylist.length < 2}
                              onClick={() =>
                                void sync
                                  .mutateIdlePlaylist('shuffle')
                                  .then(() => notify('已随机打乱空闲歌单播放顺序并保存'))
                                  .catch((e) => notify(e.message))
                              }
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap"
                              title="随机打乱空闲歌单顺序"
                            >
                              <Shuffle className="w-3.5 h-3.5" />
                              一键打乱
                            </button>
                            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer whitespace-nowrap">
                              <input
                                type="checkbox"
                                checked={state.rules.idleAutoPlay}
                                onChange={(e) =>
                                  void sync
                                    .updateRules({ idleAutoPlay: e.target.checked })
                                    .catch((err) => notify(err.message))
                                }
                                className="accent-rose-600"
                              />
                              启用空闲自动连播
                            </label>
                          </div>
                        </div>

                        {idleImportOpen && (
                          <form
                            onSubmit={(e) => void handleImportIdlePlaylist(e)}
                            className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 space-y-2.5"
                          >
                            <div className="flex flex-col sm:flex-row gap-2">
                              <input
                                type="text"
                                value={idleImportUrl}
                                onChange={(e) => setIdleImportUrl(e.target.value)}
                                placeholder="粘贴网易云、QQ音乐歌单链接，或 B站收藏夹 / 合集 / 分享文案..."
                                className="flex-1 min-w-0 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-rose-500/30"
                              />
                              <button
                                type="submit"
                                disabled={idleImporting}
                                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                              >
                                {idleImporting ? (
                                  <>
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    解析导入中...
                                  </>
                                ) : (
                                  '解析并导入'
                                )}
                              </button>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                              <div className="flex flex-wrap items-center gap-3">
                                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                  <input
                                    type="radio"
                                    name="idle-import-mode"
                                    checked={idleImportMode === 'append'}
                                    onChange={() => setIdleImportMode('append')}
                                    className="accent-rose-600"
                                  />
                                  追加到末尾（自动去重）
                                </label>
                                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                  <input
                                    type="radio"
                                    name="idle-import-mode"
                                    checked={idleImportMode === 'replace'}
                                    onChange={() => setIdleImportMode('replace')}
                                    className="accent-rose-600"
                                  />
                                  覆盖当前空闲歌单
                                </label>
                              </div>

                              <label className="inline-flex items-center gap-1.5">
                                <span>单次导入上限</span>
                                <select
                                  value={idleImportLimit}
                                  onChange={(e) => setIdleImportLimit(Number(e.target.value))}
                                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 text-[11px]"
                                >
                                  <option value={20}>20 首</option>
                                  <option value={50}>50 首</option>
                                  <option value={100}>100 首</option>
                                </select>
                              </label>
                            </div>

                            <p className="text-[11px] text-slate-400 dark:text-slate-500 leading-relaxed">
                              支持平台：网易云音乐歌单、QQ音乐歌单、B站收藏夹 / 视频合集 / 音频歌单（支持 App 分享短链；私密歌单将自动使用已登录账号读取）。
                            </p>

                            {idleImportNotice && (
                              <div
                                className={`text-xs px-3 py-2 rounded-lg border ${
                                  idleImportNotice.ok
                                    ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300'
                                    : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {idleImportNotice.text}
                              </div>
                            )}
                          </form>
                        )}

                        {state.idlePlaylist.length === 0 ? (
                          <div className="py-8 px-5 text-center text-xs text-slate-500 dark:text-slate-400">
                            空闲歌单当前为空（已自动记忆当前配置），可点击上方「导入歌单」粘贴歌单链接批量导入，或在「聚合点歌库」点击「加入空闲单」添加。
                          </div>
                        ) : (
                          <div className="divide-y divide-slate-100 dark:divide-slate-800">
                            {state.idlePlaylist.map((track, idx) => {
                              const isDropTarget = dragOverIdleIdx === idx && dragIdleIdx !== null && dragIdleIdx !== idx;
                              return (
                                <div
                                  key={track.id}
                                  draggable={state.idlePlaylist.length > 1}
                                  onDragStart={(e) => {
                                    setDragIdleIdx(idx);
                                    e.dataTransfer.effectAllowed = 'move';
                                    e.dataTransfer.setData('text/plain', String(idx));
                                  }}
                                  onDragOver={(e) => {
                                    e.preventDefault();
                                    if (dragOverIdleIdx !== idx) setDragOverIdleIdx(idx);
                                  }}
                                  onDragLeave={() => {
                                    if (dragOverIdleIdx === idx) setDragOverIdleIdx(null);
                                  }}
                                  onDrop={(e) => {
                                    e.preventDefault();
                                    const from = dragIdleIdx;
                                    setDragIdleIdx(null);
                                    setDragOverIdleIdx(null);
                                    if (from !== null && from !== idx) {
                                      void sync
                                        .mutateIdlePlaylist('reorder', { fromIndex: from, toIndex: idx })
                                        .then(() => notify('已调整空闲歌单顺序并保存'))
                                        .catch((err) => notify(err.message));
                                    }
                                  }}
                                  onDragEnd={() => {
                                    setDragIdleIdx(null);
                                    setDragOverIdleIdx(null);
                                  }}
                                  className={`px-5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                                    isDropTarget
                                      ? 'bg-rose-50/70 dark:bg-rose-950/30 ring-1 ring-inset ring-rose-400/60'
                                      : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/30'
                                  } ${dragIdleIdx === idx ? 'opacity-50' : ''}`}
                                >
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    <span
                                      className="text-slate-300 dark:text-slate-600 cursor-grab active:cursor-grabbing shrink-0"
                                      title="拖拽调整顺序"
                                    >
                                      <GripVertical className="w-3.5 h-3.5" />
                                    </span>
                                    <span className="text-xs font-mono tabular-nums text-slate-400 w-5 shrink-0">
                                      {String(idx + 1).padStart(2, '0')}
                                    </span>
                                    <CoverArt
                                      src={track.coverUrl}
                                      alt={track.title}
                                      source={track.source}
                                      className="w-9 h-9"
                                    />
                                      <div className="min-w-0">
                                        <p className="text-sm font-medium truncate">{track.title}</p>
                                        <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                                          {track.artist} · {formatSourceLabel(track.source)}
                                          {(track.retiredSource || isRetiredSource(track.source)) && (
                                            <span className="text-amber-600 dark:text-amber-400 ml-1.5">
                                              · 音源已下架，可重新匹配
                                            </span>
                                          )}
                                        </p>
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
                                      {(track.retiredSource || isRetiredSource(track.source)) && (
                                        <button
                                          type="button"
                                          onClick={() => void openRematchModal('idle', track)}
                                          className="px-2 py-1 text-[11px] font-medium rounded-md border border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 whitespace-nowrap mr-1"
                                        >
                                          重新匹配
                                        </button>
                                      )}
                                    <button
                                      type="button"
                                      disabled={idx === 0}
                                      onClick={() =>
                                        void sync
                                          .mutateIdlePlaylist('moveToTop', { trackId: track.id })
                                          .catch((e) => notify(e.message))
                                      }
                                      className="p-1.5 rounded-md text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 disabled:opacity-30 transition-colors"
                                      title="移到最前"
                                    >
                                      <ArrowUpToLine className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={idx === 0}
                                      onClick={() =>
                                        void sync
                                          .mutateIdlePlaylist('moveUp', { trackId: track.id })
                                          .catch((e) => notify(e.message))
                                      }
                                      className="p-1.5 rounded-md text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 disabled:opacity-30 transition-colors"
                                      title="上移一位"
                                    >
                                      <ArrowUp className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={idx === state.idlePlaylist.length - 1}
                                      onClick={() =>
                                        void sync
                                          .mutateIdlePlaylist('moveDown', { trackId: track.id })
                                          .catch((e) => notify(e.message))
                                      }
                                      className="p-1.5 rounded-md text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 disabled:opacity-30 transition-colors"
                                      title="下移一位"
                                    >
                                      <ArrowDown className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void sync
                                          .removeIdleTrack(track.id)
                                          .then(() => notify('已从空闲歌单移除并保存'))
                                          .catch((e) => notify(e.message))
                                      }
                                      className="p-1.5 rounded-md text-slate-400 hover:text-rose-600 transition-colors"
                                      title="移除空闲曲目"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    </div>

                    {/* Right Column: Live Danmaku Feed + Command Tester */}
                    <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden flex flex-col">
                      <div className="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <MessageSquare className="w-4 h-4 text-slate-500 shrink-0" />
                          <h3 className="text-sm font-semibold truncate">弹幕指令流与实测台</h3>
                          {state.rules.danmakuKeywordFilterOnly && (
                            <span className="text-[11px] text-slate-400 dark:text-slate-500 whitespace-nowrap shrink-0">
                              · 仅关键词
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab('danmaku')}
                          className="text-xs text-rose-600 dark:text-rose-400 hover:underline whitespace-nowrap shrink-0"
                        >
                          连接直播间
                        </button>
                      </div>

                      {/* Command Simulator (AwooMusicBot diagnostic strength) */}
                      <form
                        onSubmit={handleSendTestCommand}
                        className="p-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 space-y-2.5"
                      >
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="text"
                            value={testUser}
                            onChange={(e) => setTestUser(e.target.value)}
                            placeholder="测试用户名"
                            className="px-2.5 py-1.5 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                          />
                          <select
                            value={testGuard}
                            onChange={(e) => setTestGuard(Number(e.target.value) as GuardLevel)}
                            className="px-2.5 py-1.5 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                          >
                            <option value={0}>普通观众</option>
                            <option value={3}>大航海 · 舰长</option>
                            <option value={2}>大航海 · 提督</option>
                            <option value={1}>大航海 · 总督</option>
                          </select>
                        </div>
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            value={testCmd}
                            onChange={(e) => setTestCmd(e.target.value)}
                            placeholder="输入弹幕，如：点歌 晴天 / 点歌 B站 BV..."
                            className="flex-1 px-2.5 py-1.5 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                          />
                          <button
                            type="submit"
                            disabled={sendingTest}
                            className="px-3 py-1.5 text-xs font-medium rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 flex items-center gap-1 whitespace-nowrap"
                          >
                            <Send className="w-3 h-3" />
                            实测
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                          <button
                            type="button"
                            onClick={() => setTestCmd('点歌 网易云 晴天')}
                            className="hover:text-slate-900 dark:hover:text-slate-200 underline underline-offset-2"
                          >
                            点歌 网易云 晴天
                          </button>
                          <span>·</span>
                          <button
                            type="button"
                            onClick={() => setTestCmd('点歌 QQ 稻香')}
                            className="hover:text-slate-900 dark:hover:text-slate-200 underline underline-offset-2"
                          >
                            点歌 QQ 稻香
                          </button>
                          <span>·</span>
                          <button
                            type="button"
                            onClick={() => setTestCmd('点歌 B站 起风了')}
                            className="hover:text-slate-900 dark:hover:text-slate-200 underline underline-offset-2"
                          >
                            点歌 B站 起风了
                          </button>
                          <span>·</span>
                          <button
                            type="button"
                            onClick={() => void handleSendTestGift()}
                            className="flex items-center gap-0.5 text-rose-600 dark:text-rose-400 hover:underline"
                          >
                            <Gift className="w-3 h-3" />
                            测礼物插队
                          </button>
                        </div>
                      </form>

                      {/* Real-time Log List */}
                      <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
                        {state.danmakuLog.map((evt) => (
                          <div key={evt.id} className="px-4 py-2.5 text-xs space-y-1">
                            <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
                              <span className="font-medium text-slate-700 dark:text-slate-300 truncate">
                                {evt.username}
                                {formatGuardLabel(evt.guardLevel)
                                  ? ` · ${formatGuardLabel(evt.guardLevel)}`
                                  : ''}
                              </span>
                              <span className="font-mono tabular-nums shrink-0">
                                {formatTimeClock(evt.timestamp)}
                              </span>
                            </div>
                            <p className="text-slate-800 dark:text-slate-200 break-words">{evt.content}</p>
                            {evt.resultNote && (
                              <p
                                className={`text-[11px] ${
                                  evt.accepted
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-amber-600 dark:text-amber-400'
                                }`}
                              >
                                {evt.resultNote}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  </div>
                </div>
              )}

              {/* ========================================== */}
              {/* TAB 2: MULTI-SOURCE SEARCH                 */}
              {/* ========================================== */}
              {activeTab === 'search' && (
                <div className="space-y-6">
                  <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
                    <div className="flex flex-col gap-3">
                      <div>
                        <h2 className="text-base font-semibold">多音源聚合检索与链接解析</h2>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                          按音源优先级并发检索网易云、QQ音乐与哔哩哔哩（支持 BV/av/au 与直链）；Folia 专属曲库在右侧独立标签页中检索
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800 w-fit">
                          {(
                            [
                              ['auto', '智能聚合'],
                              ['netease', '网易云'],
                              ['qqmusic', 'QQ音乐'],
                              ['bilibili', '哔哩哔哩'],
                            ] as Array<[SearchSourceFilter, string]>
                          )
                            .filter(([key]) => {
                              if (key === 'auto') return true;
                              const enabledLocal = state.rules.enabledLocalSources || [];
                              if (key === 'bilibili') {
                                return (
                                  enabledLocal.includes('bilibili') &&
                                  state.rules.bilibiliSourceMode === 'aggregate_and_fallback'
                                );
                              }
                              return enabledLocal.includes(key as 'netease' | 'qqmusic');
                            })
                            .map(([key, label]) => (
                              <button
                                key={key}
                                type="button"
                                onClick={() => setSearchSource(key)}
                                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                                  searchSource === key
                                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                                }`}
                              >
                                {label}
                              </button>
                            ))}
                        </div>

                        <div className="p-1 rounded-lg bg-violet-50 dark:bg-violet-950/40 border border-violet-200 dark:border-violet-800/70">
                          <button
                            type="button"
                            onClick={() => setSearchSource('folia')}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                              searchSource === 'folia'
                                ? 'bg-violet-600 text-white shadow-xs'
                                : 'text-violet-700 dark:text-violet-300 hover:bg-violet-100/70 dark:hover:bg-violet-900/40'
                            }`}
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            Folia 专属
                          </button>
                        </div>
                      </div>
                    </div>

                    {searchSource === 'auto' && state.rules.enabledLocalSources.length === 0 && (
                      <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/35 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-200">
                        <span className="inline-flex items-center gap-1.5">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          暂无本地音源：当前未启用任何本地平台，聚合检索将返回空列表。
                        </span>
                        <button
                          type="button"
                          onClick={() => setActiveTab('accounts')}
                          className="font-medium underline underline-offset-2 whitespace-nowrap"
                        >
                          前往账号与音源开启
                        </button>
                      </div>
                    )}

                    {searchSource === 'folia' && !state.foliaBridge.enabled && (
                      <div className="rounded-lg border border-violet-300 dark:border-violet-800 bg-violet-50/70 dark:bg-violet-950/30 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-violet-800 dark:text-violet-200">
                        <span>尚未开启 Folia Stage 连接，请先前往「Folia 舞台」连接本机 Folia。</span>
                        <button
                          type="button"
                          onClick={() => setActiveTab('folia')}
                          className="font-medium underline underline-offset-2 whitespace-nowrap"
                        >
                          前往 Folia 舞台
                        </button>
                      </div>
                    )}

                    {foliaEnqueuePrompt && (
                      <div className="rounded-lg border border-violet-300 dark:border-violet-800 bg-violet-50/80 dark:bg-violet-950/40 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-violet-900 dark:text-violet-200">
                        <span>{foliaEnqueuePrompt}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setFoliaEnqueuePrompt('');
                              setActiveTab('folia');
                            }}
                            className="px-2.5 py-1 rounded-md bg-violet-600 text-white font-medium hover:bg-violet-700 whitespace-nowrap"
                          >
                            前往 Folia 舞台开启接管
                          </button>
                          <button
                            type="button"
                            onClick={() => setFoliaEnqueuePrompt('')}
                            className="text-violet-600 dark:text-violet-300 hover:underline"
                          >
                            关闭
                          </button>
                        </div>
                      </div>
                    )}

                    <form onSubmit={handleSearch} className="flex gap-2.5">
                      <div className="relative flex-1">
                        <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder="输入歌名、歌手、BV1...、au12345、网易云/QQ音乐歌曲链接或 MP3/MP4 直链"
                          className="w-full pl-10 pr-4 py-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-rose-500/30"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={searching}
                        className="px-5 py-2.5 text-sm font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                      >
                        {searching ? '检索中...' : '搜索音源'}
                      </button>
                    </form>

                    {/* Quick Example Queries */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      <span>快捷试搜：</span>
                      {['稻香', '晴天', '起风了', 'Lemon 米津玄师', 'BV1GJ411x7h7'].map((sample) => (
                        <button
                          key={sample}
                          type="button"
                          onClick={() => {
                            setSearchQuery(sample);
                            void handleSearch(undefined, sample);
                          }}
                          className="hover:text-rose-600 dark:hover:text-rose-400 underline underline-offset-2"
                        >
                          {sample}
                        </button>
                      ))}
                    </div>
                  </section>

                  <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                      <h3 className="text-sm font-semibold">检索结果</h3>
                      <span className="text-xs font-mono tabular-nums text-slate-500">
                        共 {searchResults.length} 条
                      </span>
                    </div>

                    {searchResults.length === 0 ? (
                      <div className="py-16 text-center text-sm text-slate-500 dark:text-slate-400">
                        {searching
                          ? '正在向多音源曲库检索实时结果...'
                          : searchSource === 'auto' && state.rules.enabledLocalSources.length === 0
                            ? '暂无本地音源，请先在「账号与音源」启用至少一个本地平台，或切换至「Folia 专属」标签'
                            : '输入关键词或粘贴 BV 号 / QQ / 网易云链接开始点歌'}
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-100 dark:divide-slate-800">
                        {searchResults.map((item) => {
                          const versionLabel = formatVersionTagLabel(item.versionTag);
                          return (
                            <div
                              key={`${item.source}-${item.foliaProvider || ''}-${item.sourceId}`}
                              className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                            >
                              <div className="flex items-center gap-3.5 min-w-0">
                                <CoverArt
                                  src={item.coverUrl}
                                  alt={item.title}
                                  source={item.source}
                                  className="w-12 h-12"
                                />
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <p className="text-sm font-medium truncate">{item.title}</p>
                                    {versionLabel && (
                                      <span className="text-[11px] font-medium text-sky-600 dark:text-sky-400 shrink-0">
                                        [{versionLabel}]
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                    <span className="truncate max-w-[180px]">{item.artist}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{formatSourceLabel(item.source)}</span>
                                    {item.mergedSources && item.mergedSources.length > 1 && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-emerald-600 dark:text-emerald-400">
                                          多源：{item.mergedSources.map((s) => formatSourceLabel(s)).join(' / ')}
                                        </span>
                                      </>
                                    )}
                                    {item.foliaProvider && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="font-mono text-[11px] text-violet-600 dark:text-violet-400">
                                          {item.foliaProvider}
                                        </span>
                                      </>
                                    )}
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">
                                      {formatDuration(item.durationSec)}
                                    </span>
                                    {item.bvid && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="font-mono">{item.bvid}</span>
                                      </>
                                    )}
                                    {item.playCount ? (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span>{formatPlayCount(item.playCount)}</span>
                                      </>
                                    ) : null}
                                    {item.isVip && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-amber-600 dark:text-amber-400">
                                          VIP曲目（本地模式可按优先级自动换源）
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  onClick={() =>
                                    void sync
                                      .addIdleTrack(item)
                                      .then(() => notify(`已将《${item.title}》加入空闲歌单`))
                                      .catch((e) => notify(e.message))
                                  }
                                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                                >
                                  加入空闲单
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleEnqueue(item, true)}
                                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                                >
                                  置顶插队
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleEnqueue(item, false)}
                                  className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors whitespace-nowrap"
                                >
                                  加入队列
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                </div>
              )}

              {/* ========================================== */}
              {/* TAB 3: LIVE DANMAKU BRIDGE & RULE ENGINE   */}
              {/* ========================================== */}
              {activeTab === 'danmaku' && (
                <div className="space-y-6">
                  {/* Bilibili Live Room Connector */}
                  <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <h2 className="text-base font-semibold">B站直播间实时弹幕接入</h2>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                          游客直连模式只需填写房间号即可监听点歌弹幕；在「账号与音源」登录 B站后可显示完整用户名
                        </p>
                      </div>
                      <div className="flex items-center gap-2 text-xs font-medium">
                        <Radio
                          className={`w-4 h-4 ${
                            state.liveBridge.connected ? 'text-emerald-600' : 'text-slate-400'
                          }`}
                        />
                        <span>
                          {state.liveBridge.connected
                            ? `已连接 · ${state.liveBridge.roomTitle || state.liveBridge.bilibiliRoomId}`
                            : state.liveBridge.statusMessage || '当前未连接直播间'}
                        </span>
                      </div>
                    </div>

                    <form onSubmit={handleConnectLive} className="flex flex-wrap gap-2.5">
                      <input
                        type="text"
                        value={biliRoomInput || state.liveBridge.bilibiliRoomId}
                        onChange={(e) => setBiliRoomInput(e.target.value)}
                        placeholder="输入 B站直播间房间号（支持短号，例如 22637261）"
                        className="flex-1 min-w-[240px] px-3.5 py-2 text-sm font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                      />
                      <button
                        type="submit"
                        disabled={connectingLive}
                        className="px-5 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
                      >
                        {connectingLive ? '连接中...' : state.liveBridge.connected ? '重新连接' : '连接直播间弹幕'}
                      </button>
                      {state.liveBridge.connected && (
                        <button
                          type="button"
                          onClick={() =>
                            void sync
                              .disconnectBilibiliLive()
                              .then(() => notify('已断开直播间弹幕连接'))
                              .catch((e) => notify(e.message))
                          }
                          className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                        >
                          <Unplug className="w-3.5 h-3.5" />
                          断开连接
                        </button>
                      )}
                    </form>
                  </section>

                  {/* Rule Engine Configuration */}
                  <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-6">
                    <div>
                      <h3 className="text-base font-semibold">弹幕指令与防刷规则引擎</h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        融合 AwooMusicBot 的大航海/礼物特权与 BiliAudioBot 的 VIP 自动替补策略，修改后立即同步至所有端
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          点歌指令前缀
                        </label>
                        <input
                          type="text"
                          value={state.rules.commandPrefix}
                          onChange={(e) => void sync.updateRules({ commandPrefix: e.target.value })}
                          className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          切歌指令
                        </label>
                        <input
                          type="text"
                          value={state.rules.skipCommand}
                          onChange={(e) => void sync.updateRules({ skipCommand: e.target.value })}
                          className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          撤回指令
                        </label>
                        <input
                          type="text"
                          value={state.rules.withdrawCommand}
                          onChange={(e) => void sync.updateRules({ withdrawCommand: e.target.value })}
                          className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          当前搜索音源优先级
                        </label>
                        <div className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-slate-700 dark:text-slate-300">
                            {state.rules.sourcePriority
                              .map((s) => formatSourceLabel(s))
                              .join(' › ')}
                          </span>
                          <button
                            type="button"
                            onClick={() => setActiveTab('accounts')}
                            className="text-rose-600 dark:text-rose-400 hover:underline whitespace-nowrap shrink-0"
                          >
                            调整
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          普通观众待播上限（首）
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={20}
                          value={state.rules.maxPerUser}
                          onChange={(e) =>
                            void sync.updateRules({ maxPerUser: Math.max(1, Number(e.target.value) || 1) })
                          }
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          舰长/提督/总督上限（首）
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={30}
                          value={state.rules.guardMaxPerUser}
                          onChange={(e) =>
                            void sync.updateRules({
                              guardMaxPerUser: Math.max(1, Number(e.target.value) || 1),
                            })
                          }
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          点歌冷却时间（秒）
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={600}
                          value={state.rules.userCooldownSec}
                          onChange={(e) =>
                            void sync.updateRules({
                              userCooldownSec: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                          礼物自动置顶门槛（元）
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={1000}
                          value={state.rules.giftPinThresholdCoin}
                          onChange={(e) =>
                            void sync.updateRules({
                              giftPinThresholdCoin: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800 text-sm">
                      {(
                        [
                          {
                            key: 'allowVideoRequests' as const,
                            label: '允许观众点播 B站视频（BV / av 号直点；独立于音频/MV 播放模式）',
                          },
                          {
                            key: 'guardPriority' as const,
                            label: '大航海（舰长 / 提督 / 总督）点歌免冷却并自动插队置顶',
                          },
                          {
                            key: 'allowRequesterSkip' as const,
                            label: '允许当前歌曲的点歌人发送「切歌」跳过自己点的曲目',
                          },
                          {
                            key: 'danmakuKeywordFilterOnly' as const,
                            label: '仅捕获含关键词的弹幕（自动过滤普通闲聊，只保留指令与设定关键词）',
                          },
                        ]
                      ).map((opt) => (
                        <label
                          key={opt.key}
                          className="flex items-center gap-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer text-xs"
                        >
                          <input
                            type="checkbox"
                            checked={state.rules[opt.key]}
                            onChange={(e) =>
                              void sync
                                .updateRules({ [opt.key]: e.target.checked })
                                .catch((err) => notify(err.message))
                            }
                            className="accent-rose-600 shrink-0"
                          />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>

                    {/* Extra Danmaku Capture Keywords */}
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                      <div className="space-y-0.5">
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                          弹幕捕获关键词（已默认包含指令词：{state.rules.commandPrefix} / {state.rules.skipCommand} / {state.rules.withdrawCommand} / {state.rules.pinCommand}）
                        </label>
                        <p className="text-[11px] text-slate-400 dark:text-slate-500">
                          开启「仅捕获含关键词的弹幕」后，只有包含上述指令词或下方自定义关键词的弹幕才会被捕获显示
                        </p>
                      </div>
                      <div className="flex gap-2 max-w-md">
                        <input
                          type="text"
                          value={captureKeywordDraft}
                          onChange={(e) => setCaptureKeywordDraft(e.target.value)}
                          placeholder="添加额外捕获关键词，如：歌单、什么歌、BGM"
                          className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const word = captureKeywordDraft.trim();
                            if (!word) return;
                            const existing = state.rules.danmakuCaptureKeywords || [];
                            const next = Array.from(new Set([...existing, word]));
                            void sync.updateRules({ danmakuCaptureKeywords: next });
                            setCaptureKeywordDraft('');
                          }}
                          className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                        >
                          添加关键词
                        </button>
                      </div>
                      {(state.rules.danmakuCaptureKeywords || []).length > 0 && (
                        <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                          {(state.rules.danmakuCaptureKeywords || []).map((kw) => (
                            <span key={kw} className="inline-flex items-center gap-1.5">
                              <span>{kw}</span>
                              <button
                                type="button"
                                onClick={() =>
                                  void sync.updateRules({
                                    danmakuCaptureKeywords: (state.rules.danmakuCaptureKeywords || []).filter(
                                      (w) => w !== kw,
                                    ),
                                  })
                                }
                                className="text-slate-400 hover:text-rose-600"
                                aria-label={`移除关键词 ${kw}`}
                              >
                                ×
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Keyword Blacklist */}
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        曲目关键词黑名单（命中则自动拒绝点歌）
                      </label>
                      <div className="flex gap-2 max-w-md">
                        <input
                          type="text"
                          value={blacklistDraft}
                          onChange={(e) => setBlacklistDraft(e.target.value)}
                          placeholder="输入需要屏蔽的歌名或关键词"
                          className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const word = blacklistDraft.trim();
                            if (!word) return;
                            const next = Array.from(new Set([...state.rules.blacklistKeywords, word]));
                            void sync.updateRules({ blacklistKeywords: next });
                            setBlacklistDraft('');
                          }}
                          className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                        >
                          添加屏蔽词
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                        {state.rules.blacklistKeywords.map((kw) => (
                          <span key={kw} className="inline-flex items-center gap-1.5">
                            <span>{kw}</span>
                            <button
                              type="button"
                              onClick={() =>
                                void sync.updateRules({
                                  blacklistKeywords: state.rules.blacklistKeywords.filter((w) => w !== kw),
                                })
                              }
                              className="text-slate-400 hover:text-rose-600"
                              aria-label={`移除 ${kw}`}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  </section>
                </div>
              )}

              {/* ========================================== */}
              {/* TAB 4: FOLIA STAGE INTEGRATION             */}
              {/* ========================================== */}
              {activeTab === 'folia' && (
                <FoliaStagePanel
                  roomState={state}
                  onSaveFoliaConfig={sync.saveFoliaConfig}
                  onAutoDetectFolia={sync.autoDetectFolia}
                  onTestFolia={sync.testFoliaConnection}
                  onRetryFailedTrack={sync.retryFailedTrack}
                  onClearFailedTracks={sync.clearFailedTracks}
                  onNotify={notify}
                />
              )}

              {/* ========================================== */}
              {/* TAB 5: OBS TRANSPARENT OVERLAY STUDIO      */}
              {/* ========================================== */}
              {activeTab === 'overlay' && (
                <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
                  <section className="lg:col-span-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden flex flex-col">
                    <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold">OBS 透明组件实时预览</h2>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          棋盘格区域在 OBS Studio / B站直播姬浏览器源中将呈现完全透明 · 当前尺寸{' '}
                          <span className="font-mono tabular-nums">
                            {resolvedOverlayLayout.width} × {resolvedOverlayLayout.height}
                          </span>
                        </p>
                      </div>
                      <a
                        href={obsOverlayUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        新标签预览
                      </a>
                    </div>

                    <div className="flex-1 min-h-[400px] p-5 obs-checkerboard flex items-center justify-center bg-slate-200/50 dark:bg-slate-950">
                      <ObsOverlayPreviewStage roomState={state} skinMods={skinMods.mods} />
                    </div>
                  </section>

                  <section className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
                    <div>
                      <h3 className="text-sm font-semibold">OBS 样式与浏览器源地址</h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        更换皮肤或排版模式可实时同步生效，支持在安全范围内自由调节组件尺寸
                      </p>
                    </div>

                    {/* Layout Dimension Mode Selector + Custom Size Controls */}
                    <div className="space-y-2.5">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        组件排版模式
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        {(
                          [
                            [
                              'vertical',
                              `标准纵向 · ${verticalPreset.width}×${verticalPreset.height}`,
                              '待播队列在进度条下方',
                            ],
                            [
                              'horizontal',
                              `宽屏横向 · ${horizontalPreset.width}×${horizontalPreset.height}`,
                              '待播队列在进度条右侧',
                            ],
                          ] as const
                        ).map(([modeKey, title, desc]) => {
                          const active = resolvedOverlayLayout.mode === modeKey;
                          return (
                            <button
                              key={modeKey}
                              type="button"
                              onClick={() => {
                                const nextPreset =
                                  modeKey === 'horizontal' ? horizontalPreset : verticalPreset;
                                void sync.updateOverlay({
                                  layoutMode: modeKey,
                                  ...(state.overlay.customSizeEnabled
                                    ? {
                                        customWidth: nextPreset.width,
                                        customHeight: nextPreset.height,
                                      }
                                    : {}),
                                });
                              }}
                              className={`px-3 py-2 rounded-lg border text-left transition-colors ${
                                active
                                  ? 'border-rose-600 bg-rose-50/70 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300'
                                  : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                              }`}
                            >
                              <div className="text-xs font-medium font-mono tabular-nums whitespace-nowrap">
                                {title}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                {desc}
                              </div>
                            </button>
                          );
                        })}
                      </div>

                      {/* Custom Size Guardrailed Panel */}
                      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-3 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                            <input
                              type="checkbox"
                              disabled={!resolvedOverlayLayout.allowCustomSize}
                              checked={
                                resolvedOverlayLayout.allowCustomSize &&
                                Boolean(state.overlay.customSizeEnabled)
                              }
                              onChange={(e) => {
                                const enabled = e.target.checked;
                                void sync.updateOverlay({
                                  customSizeEnabled: enabled,
                                  customWidth: enabled
                                    ? resolvedOverlayLayout.width
                                    : resolvedOverlayLayout.presetWidth,
                                  customHeight: enabled
                                    ? resolvedOverlayLayout.height
                                    : resolvedOverlayLayout.presetHeight,
                                });
                              }}
                              className="accent-rose-600 disabled:opacity-50"
                            />
                            <span>自定义画布尺寸</span>
                          </label>
                          {resolvedOverlayLayout.allowCustomSize &&
                            state.overlay.customSizeEnabled && (
                              <button
                                type="button"
                                onClick={() =>
                                  void sync.updateOverlay({
                                    customSizeEnabled: false,
                                    customWidth: resolvedOverlayLayout.presetWidth,
                                    customHeight: resolvedOverlayLayout.presetHeight,
                                  })
                                }
                                className="text-[11px] text-rose-600 dark:text-rose-400 hover:underline whitespace-nowrap"
                              >
                                恢复默认 ({resolvedOverlayLayout.presetWidth}×
                                {resolvedOverlayLayout.presetHeight})
                              </button>
                            )}
                        </div>

                        {!resolvedOverlayLayout.allowCustomSize ? (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            当前皮肤 Mod 已锁定推荐尺寸（{resolvedOverlayLayout.presetWidth}×
                            {resolvedOverlayLayout.presetHeight}px）以保证最佳排版效果。
                          </p>
                        ) : state.overlay.customSizeEnabled ? (
                          <div className="space-y-2.5 pt-0.5">
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400">
                                <span>
                                  宽度（{resolvedOverlayLayout.limits.minWidth}–
                                  {resolvedOverlayLayout.limits.maxWidth} px）
                                </span>
                                <div className="flex items-center gap-1">
                                  <input
                                    type="number"
                                    min={resolvedOverlayLayout.limits.minWidth}
                                    max={resolvedOverlayLayout.limits.maxWidth}
                                    step={10}
                                    value={resolvedOverlayLayout.width}
                                    onChange={(e) => {
                                      const val = Number(e.target.value);
                                      if (!Number.isFinite(val)) return;
                                      void sync.updateOverlay({
                                        customSizeEnabled: true,
                                        customWidth: clampInt(
                                          val,
                                          resolvedOverlayLayout.limits.minWidth,
                                          resolvedOverlayLayout.limits.maxWidth,
                                        ),
                                        customHeight: resolvedOverlayLayout.height,
                                      });
                                    }}
                                    className="w-16 px-1.5 py-0.5 text-right font-mono tabular-nums text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                                  />
                                  <span className="font-mono">px</span>
                                </div>
                              </div>
                              <input
                                type="range"
                                min={resolvedOverlayLayout.limits.minWidth}
                                max={resolvedOverlayLayout.limits.maxWidth}
                                step={10}
                                value={resolvedOverlayLayout.width}
                                onChange={(e) =>
                                  void sync.updateOverlay({
                                    customSizeEnabled: true,
                                    customWidth: Number(e.target.value),
                                    customHeight: resolvedOverlayLayout.height,
                                  })
                                }
                                className="w-full accent-rose-600 cursor-pointer"
                              />
                            </div>

                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400">
                                <span>
                                  高度（{resolvedOverlayLayout.limits.minHeight}–
                                  {resolvedOverlayLayout.limits.maxHeight} px）
                                </span>
                                <div className="flex items-center gap-1">
                                  <input
                                    type="number"
                                    min={resolvedOverlayLayout.limits.minHeight}
                                    max={resolvedOverlayLayout.limits.maxHeight}
                                    step={10}
                                    value={resolvedOverlayLayout.height}
                                    onChange={(e) => {
                                      const val = Number(e.target.value);
                                      if (!Number.isFinite(val)) return;
                                      void sync.updateOverlay({
                                        customSizeEnabled: true,
                                        customWidth: resolvedOverlayLayout.width,
                                        customHeight: clampInt(
                                          val,
                                          resolvedOverlayLayout.limits.minHeight,
                                          resolvedOverlayLayout.limits.maxHeight,
                                        ),
                                      });
                                    }}
                                    className="w-16 px-1.5 py-0.5 text-right font-mono tabular-nums text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                                  />
                                  <span className="font-mono">px</span>
                                </div>
                              </div>
                              <input
                                type="range"
                                min={resolvedOverlayLayout.limits.minHeight}
                                max={resolvedOverlayLayout.limits.maxHeight}
                                step={10}
                                value={resolvedOverlayLayout.height}
                                onChange={(e) =>
                                  void sync.updateOverlay({
                                    customSizeEnabled: true,
                                    customWidth: resolvedOverlayLayout.width,
                                    customHeight: Number(e.target.value),
                                  })
                                }
                                className="w-full accent-rose-600 cursor-pointer"
                              />
                            </div>
                          </div>
                        ) : (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            勾选后可在安全范围（宽 {resolvedOverlayLayout.limits.minWidth}–
                            {resolvedOverlayLayout.limits.maxWidth}px，高{' '}
                            {resolvedOverlayLayout.limits.minHeight}–
                            {resolvedOverlayLayout.limits.maxHeight}px）内自由调整排版大小；也支持在 Mod 的{' '}
                            <span className="font-mono">manifest.json</span> 中预设。
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Built-in Skin Selector */}
                    <div className="space-y-2">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        选择官方组件皮肤
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        {(
                          [
                            ['glass', '默认玻璃卡片'],
                            ['minimal', '极简游戏底栏'],
                            ['vinyl', '黑胶电台唱片'],
                            ['video', 'MV 视听窗'],
                          ] as Array<[OverlaySkin, string]>
                        ).map(([skinKey, label]) => (
                          <button
                            key={skinKey}
                            type="button"
                            onClick={() => void sync.updateOverlay({ skin: skinKey })}
                            className={`px-3 py-2 text-xs font-medium rounded-lg border text-left transition-colors ${
                              state.overlay.skin === skinKey
                                ? 'border-rose-600 bg-rose-50/70 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300'
                                : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Custom Skin Mods Section */}
                    <div className="space-y-2.5 pt-3 border-t border-slate-100 dark:border-slate-800">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="text-xs font-medium text-slate-600 dark:text-slate-400">
                          自定义皮肤 Mod（{skinMods.mods.length} 个已加载）
                        </label>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={skinModBusy}
                            onClick={() => skinModZipInputRef.current?.click()}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-purple-200 dark:border-purple-800/70 bg-purple-50/70 dark:bg-purple-950/30 text-purple-700 dark:text-purple-300 hover:bg-purple-100/70 dark:hover:bg-purple-900/40 transition-colors whitespace-nowrap disabled:opacity-50"
                          >
                            <Upload className="w-3 h-3" />
                            导入 Mod (.zip)
                          </button>
                          <input
                            ref={skinModZipInputRef}
                            type="file"
                            accept=".zip,application/zip,application/x-zip-compressed"
                            onChange={(e) => void handleImportSkinZip(e)}
                            className="hidden"
                          />
                          <button
                            type="button"
                            disabled={skinModBusy}
                            onClick={() => void handleCreateSkinTemplate()}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap disabled:opacity-50"
                          >
                            <FilePlus2 className="w-3 h-3" />
                            生成模板
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void skinMods.reload().then((list) =>
                                notify(`已重新扫描 skin-mods 目录，共加载 ${list.length} 个皮肤 Mod`),
                              )
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                          >
                            <RefreshCw className="w-3 h-3" />
                            刷新 Mod
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (desktop.isDesktop) {
                                void desktop.openSkinModsFolder();
                              } else {
                                notify(
                                  `Mod 文件夹路径：${skinMods.userModsDir || 'skin-mods/'}（内含 README.md 与 _template-custom-skin 模板）`,
                                );
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                          >
                            <FolderOpen className="w-3 h-3" />
                            打开文件夹
                          </button>
                        </div>
                      </div>

                      {skinMods.mods.length === 0 ? (
                        <div className="p-3 rounded-lg border border-dashed border-slate-200 dark:border-slate-700 text-xs text-slate-500 dark:text-slate-400">
                          暂未检测到皮肤 Mod，可点击上方「导入 Mod (.zip)」直接安装，或点击「生成模板」创建专属皮肤。
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {skinMods.mods.map((mod) => {
                            const selected = state.overlay.skin === mod.id;
                            const modV = getPresetOverlayDimensions('vertical', mod);
                            const modH = getPresetOverlayDimensions('horizontal', mod);
                            return (
                              <button
                                key={mod.id}
                                type="button"
                                onClick={() =>
                                  void sync
                                    .updateOverlay({
                                      skin: mod.id,
                                      ...(mod.tokens.accentColor
                                        ? { accentColor: mod.tokens.accentColor }
                                        : {}),
                                      ...(mod.layout?.defaultMode
                                        ? { layoutMode: mod.layout.defaultMode }
                                        : {}),
                                      customSizeEnabled: false,
                                    })
                                    .then(() => notify(`已切换至皮肤 Mod：${mod.name}`))
                                    .catch((e) => notify(e.message))
                                }
                                className={`w-full p-2.5 rounded-lg border text-left transition-colors ${
                                  selected
                                    ? 'border-purple-500 bg-purple-50/70 dark:bg-purple-950/30'
                                    : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span
                                      className="w-3.5 h-3.5 rounded-sm border border-black/15 shrink-0"
                                      style={{ backgroundColor: mod.previewSwatch }}
                                    />
                                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                                      {mod.name}
                                    </span>
                                  </div>
                                  <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                                    v{mod.version}
                                  </span>
                                </div>
                                {mod.description && (
                                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 line-clamp-2">
                                    {mod.description}
                                  </p>
                                )}
                                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                                  <span>
                                    纵向 {modV.width}×{modV.height}
                                  </span>
                                  <span>·</span>
                                  <span>
                                    横向 {modH.width}×{modH.height}
                                  </span>
                                  <span>·</span>
                                  <span>
                                    {mod.layout?.allowCustomSize === false
                                      ? '锁定推荐尺寸'
                                      : '支持自由尺寸'}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <p className="text-[11px] text-slate-400 dark:text-slate-500 leading-relaxed">
                        皮肤目录已内置 <span className="font-mono">README.md</span> 完整字段说明与{' '}
                        <span className="font-mono">_template-custom-skin/</span> 参考模板，支持一键导入{' '}
                        <span className="font-mono">.zip</span> 或手动编辑后点击刷新。
                      </p>
                    </div>

                    {/* Display Toggles */}
                    <div className="space-y-2 text-xs">
                      <label className="flex items-center justify-between py-1.5 cursor-pointer">
                        <span>显示专辑 / 视频封面</span>
                        <input
                          type="checkbox"
                          checked={state.overlay.showCover}
                          onChange={(e) => void sync.updateOverlay({ showCover: e.target.checked })}
                          className="accent-rose-600"
                        />
                      </label>
                      <label className="flex items-center justify-between py-1.5 cursor-pointer">
                        <span>显示点歌观众昵称</span>
                        <input
                          type="checkbox"
                          checked={state.overlay.showRequester}
                          onChange={(e) => void sync.updateOverlay({ showRequester: e.target.checked })}
                          className="accent-rose-600"
                        />
                      </label>
                      <label className="flex items-center justify-between py-1.5 cursor-pointer">
                        <span>显示待播队列预览</span>
                        <input
                          type="checkbox"
                          checked={state.overlay.showUpcoming}
                          onChange={(e) => void sync.updateOverlay({ showUpcoming: e.target.checked })}
                          className="accent-rose-600"
                        />
                      </label>
                      <label className="flex items-center justify-between py-1.5 cursor-pointer">
                        <span>在 MV 视听窗中同步播放视频画面</span>
                        <input
                          type="checkbox"
                          checked={state.overlay.showVideoInOverlay}
                          onChange={(e) =>
                            void sync.updateOverlay({ showVideoInOverlay: e.target.checked })
                          }
                          className="accent-rose-600"
                        />
                      </label>
                    </div>

                    {/* Accent Color */}
                    <div className="space-y-2">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        进度条主题色
                      </label>
                      <div className="flex items-center gap-2">
                        {['#e11d48', '#0284c7', '#10b981', '#f59e0b', '#6366f1'].map((hex) => (
                          <button
                            key={hex}
                            type="button"
                            onClick={() => void sync.updateOverlay({ accentColor: hex })}
                            className={`w-7 h-7 rounded-md border-2 transition-transform ${
                              state.overlay.accentColor === hex
                                ? 'border-slate-900 dark:border-white scale-110'
                                : 'border-transparent'
                            }`}
                            style={{ backgroundColor: hex }}
                            aria-label={`选择主题色 ${hex}`}
                          />
                        ))}
                      </div>
                    </div>

                    {/* Copy OBS Browser Source URL */}
                    <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        OBS 浏览器源 URL（请填写尺寸{' '}
                        <span className="font-mono tabular-nums">
                          {resolvedOverlayLayout.width} × {resolvedOverlayLayout.height}
                        </span>
                        ）
                      </label>
                      <input
                        type="text"
                        readOnly
                        value={obsOverlayUrl}
                        className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCopyObsUrl()}
                        className="w-full flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors"
                      >
                        {copiedObs ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                        {copiedObs ? '已复制 OBS 地址' : '复制 OBS 浏览器源地址'}
                      </button>
                    </div>
                  </section>
                </div>
              )}

              {/* ========================================== */}
              {/* TAB 6: ACCOUNTS & SOURCES                  */}
              {/* ========================================== */}
              {activeTab === 'accounts' && (
                <AccountsPanel
                  roomState={state}
                  onGenerateBiliQr={sync.generateBiliQr}
                  onPollBiliQr={sync.pollBiliQr}
                  onLoginBiliCookie={sync.loginBiliCookie}
                  onLogoutBili={sync.logoutBili}
                  onGenerateNetEaseQr={sync.generateNetEaseQr}
                  onPollNetEaseQr={sync.pollNetEaseQr}
                  onLoginNetEaseCookie={sync.loginNetEaseCookie}
                  onLogoutNetEase={sync.logoutNetEase}
                  onGenerateQQQr={sync.generateQQQr}
                  onPollQQQr={sync.pollQQQr}
                  onCancelQQQr={sync.cancelQQQr}
                  onLoginQQCookie={sync.loginQQMusicCookie}
                  onLogoutQQ={sync.logoutQQMusic}
                  onVerifyAccounts={sync.verifyAccounts}
                  onUpdateRules={sync.updateRules}
                  onNotify={notify}
                />
              )}

              {/* ========================================== */}
              {/* TAB 7: SYSTEM SETTINGS                     */}
              {/* ========================================== */}
              {activeTab === 'settings' && (
                <SystemSettingsPanel
                  roomState={state}
                  desktopState={desktop.desktopState}
                  darkMode={darkMode}
                  onToggleDarkMode={onToggleDarkMode}
                  onSetAlwaysOnTop={desktop.setAlwaysOnTop}
                  onSetCloseToTray={desktop.setCloseToTray}
                  onSetGlobalHotkeys={desktop.setGlobalHotkeys}
                  onOpenDataFolder={desktop.openDataFolder}
                  onUpdateRules={sync.updateRules}
                  onRetryFailedTrack={sync.retryFailedTrack}
                  onClearFailedTracks={sync.clearFailedTracks}
                  onExportConfig={sync.exportConfig}
                  onPreviewImportConfig={sync.previewImportConfig}
                  onImportConfig={sync.importConfig}
                  onMigrateLockedToLocal={sync.migrateLockedRoomToLocal}
                  onGetDiagnostics={sync.getDiagnostics}
                  onNotify={notify}
                />
              )}

              {/* ========================================== */}
              {/* TAB 8: DESKTOP HOT-UPDATER                 */}
              {/* ========================================== */}
              {activeTab === 'updater' && (
                <UpdaterPanel
                  desktopState={desktop.desktopState}
                  onSaveUpdaterConfig={desktop.saveUpdaterConfig}
                  onCheckForUpdates={desktop.checkForUpdates}
                  onDownloadHotUpdate={desktop.downloadHotUpdate}
                  onApplyHotUpdate={desktop.applyHotUpdate}
                  onOpenExternalUrl={desktop.openExternalUrl}
                  onNotify={notify}
                />
              )}
            </>
          )}

          {/* Retired Source Rematch Modal */}
          {rematchTarget && (
            <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4">
              <div className="w-full max-w-xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden flex flex-col max-h-[82vh]">
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      重新匹配曲目：{rematchTarget.track.title}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      原音源（酷狗）已下架，请从当前可用平台选择替代曲目以保留原有排序
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRematchTarget(null)}
                    className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                    aria-label="关闭重新匹配窗口"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <form
                  onSubmit={(e) => void runRematchSearch(e)}
                  className="p-4 border-b border-slate-200 dark:border-slate-800 flex gap-2"
                >
                  <input
                    type="text"
                    value={rematchQuery}
                    onChange={(e) => setRematchQuery(e.target.value)}
                    placeholder="输入歌名或歌手关键词重新检索..."
                    className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                  />
                  <button
                    type="submit"
                    disabled={rematchLoading}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
                  >
                    {rematchLoading ? '检索中...' : '检索'}
                  </button>
                </form>

                <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                  {rematchLoading ? (
                    <div className="py-10 text-center text-xs text-slate-500">
                      正在检索可用替代曲目...
                    </div>
                  ) : rematchResults.length === 0 ? (
                    <div className="py-10 text-center text-xs text-slate-500">
                      未找到替代曲目，请尝试修改关键词
                    </div>
                  ) : (
                    rematchResults.map((cand) => (
                      <div
                        key={`${cand.source}-${cand.sourceId}`}
                        className="px-4 py-3 flex items-center justify-between gap-3 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/40"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-slate-900 dark:text-slate-100 truncate">
                            {cand.title}
                          </p>
                          <p className="text-slate-500 dark:text-slate-400 truncate mt-0.5">
                            {cand.artist} · {formatSourceLabel(cand.source)} ·{' '}
                            {formatDuration(cand.durationSec)}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void applyRematchCandidate(cand)}
                          className="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 whitespace-nowrap shrink-0"
                        >
                          替换为该源
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
      </div>
    </div>
  );
}
