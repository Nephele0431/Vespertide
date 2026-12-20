import {
  AlertCircle,
  ExternalLink,
  Headphones,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  Sparkles,
  Video,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { PlaybackState } from '../types';
import { formatDuration, formatSourceLabel, isSafeMediaHref } from '../utils/format';
import { CoverArt } from './CoverArt';

interface MediaPlayerEngineProps {
  playback: PlaybackState;
  foliaTakeoverMode?: boolean;
  compact?: boolean;
  onExpandConsole?: () => void;
  onUpdatePlayback: (
    patch: Partial<{
      isPlaying: boolean;
      positionSec: number;
      volume: number;
      muted: boolean;
      preferVideoMode: boolean;
    }>,
  ) => Promise<unknown>;
  onReportLocalError?: (trackId: string, detail?: string) => Promise<unknown>;
  onRetryTrack?: () => Promise<unknown>;
  onNext: () => Promise<unknown>;
  onProgressSync: (positionSec: number) => void;
}

export function MediaPlayerEngine({
  playback,
  foliaTakeoverMode = false,
  compact = false,
  onExpandConsole,
  onUpdatePlayback,
  onReportLocalError,
  onRetryTrack,
  onNext,
  onProgressSync,
}: MediaPlayerEngineProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [localTime, setLocalTime] = useState(0);
  const [localDuration, setLocalDuration] = useState(0);
  const [mediaError, setMediaError] = useState('');
  const [useEmbedFallback, setUseEmbedFallback] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const lastSyncRef = useRef(0);
  const foliaSeekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportedErrorTrackRef = useRef<string | null>(null);

  const track = playback.currentTrack;
  const isFoliaEngine = Boolean(
    foliaTakeoverMode ||
      (track &&
        (playback.playbackEngine === 'folia' || track.source === 'folia')),
  );
  const hasStream = Boolean(
    !isFoliaEngine && playback.resolvedStreamUrl && isSafeMediaHref(playback.resolvedStreamUrl),
  );
  const hasEmbed = Boolean(
    !isFoliaEngine && playback.resolvedEmbedUrl && isSafeMediaHref(playback.resolvedEmbedUrl),
  );
  const isNativeVideo =
    !isFoliaEngine &&
    hasStream &&
    playback.resolvedMediaKind === 'video' &&
    playback.preferVideoMode &&
    !useEmbedFallback;
  const showEmbedPlayer = Boolean(
    !isFoliaEngine && track && hasEmbed && ((!hasStream && playback.isPlaying) || useEmbedFallback),
  );
  const foliaAwaiting = isFoliaEngine && playback.foliaConfirmationState === 'awaiting';
  const foliaDetached = isFoliaEngine && playback.foliaConfirmationState === 'detached';
  const foliaFailed = Boolean(
    isFoliaEngine &&
      !foliaAwaiting &&
      (playback.externalPlaybackStarted === false ||
        playback.foliaConfirmationState === 'unconfirmed' ||
        foliaDetached),
  );
  const canSeekFolia = Boolean(
    isFoliaEngine &&
      !foliaAwaiting &&
      !foliaFailed &&
      !foliaDetached &&
      playback.foliaControlCapabilities?.seek !== false &&
      (playback.foliaDurationSec || track?.durationSec || 0) > 0,
  );

  // Cleanup pending Folia seek debounce timer
  useEffect(
    () => () => {
      if (foliaSeekTimerRef.current) {
        clearTimeout(foliaSeekTimerRef.current);
        foliaSeekTimerRef.current = null;
      }
    },
    [],
  );

  // Immediately stop local HTMLMediaElements when entering Folia takeover mode
  useEffect(() => {
    if (!isFoliaEngine) return;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
    }
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
    }
  }, [isFoliaEngine]);

  // Reset local error/embed state when track changes
  useEffect(() => {
    setMediaError('');
    setUseEmbedFallback(false);
    reportedErrorTrackRef.current = null;
    setLocalTime(playback.positionSec || 0);
    setLocalDuration(playback.foliaDurationSec || track?.durationSec || 0);
  }, [track?.id, playback.resolvedStreamUrl, playback.preferVideoMode]);

  // Keep Folia external playback progress smoothly interpolated from sampled positionMs/sampledAtMs
  useEffect(() => {
    if (!isFoliaEngine || !track) return;
    const durationCap = playback.foliaDurationSec || track.durationSec || 0;
    if (durationCap > 0) {
      setLocalDuration(durationCap);
    }

    const computePos = () => {
      const basePos = Math.max(0, playback.positionSec || 0);
      if (!playback.isPlaying || foliaFailed || foliaAwaiting || foliaDetached) {
        return durationCap > 0 ? Math.min(durationCap, basePos) : basePos;
      }
      const anchor = playback.foliaSampledAtMs || playback.updatedAt || Date.now();
      const elapsedSec = Math.max(0, (Date.now() - anchor) / 1000);
      const next = basePos + elapsedSec;
      return durationCap > 0 ? Math.min(durationCap, next) : next;
    };

    setLocalTime(computePos());
    if (!playback.isPlaying || foliaFailed || foliaAwaiting || foliaDetached) {
      return;
    }

    const timer = setInterval(() => {
      setLocalTime(computePos());
    }, 500);
    return () => clearInterval(timer);
  }, [
    isFoliaEngine,
    foliaFailed,
    foliaAwaiting,
    foliaDetached,
    track?.id,
    track?.durationSec,
    playback.isPlaying,
    playback.positionSec,
    playback.foliaSampledAtMs,
    playback.updatedAt,
    playback.foliaDurationSec,
  ]);

  // Sync play/pause & volume to active HTMLMediaElement (local playback only)
  useEffect(() => {
    if (isFoliaEngine) return;
    const el = isNativeVideo ? videoRef.current : audioRef.current;
    if (!el || !hasStream || showEmbedPlayer) return;

    el.volume = playback.muted ? 0 : playback.volume;
    el.muted = playback.muted;

    if (playback.isPlaying) {
      el.play().catch(() => {
        setMediaError('浏览器阻止了自动播放，请点击播放按钮开始出声');
      });
    } else {
      el.pause();
    }
  }, [
    isFoliaEngine,
    track?.id,
    playback.isPlaying,
    playback.volume,
    playback.muted,
    playback.resolvedStreamUrl,
    isNativeVideo,
    hasStream,
    showEmbedPlayer,
  ]);

  // Sync external seek from remote device (local playback only)
  useEffect(() => {
    if (isFoliaEngine) return;
    const el = isNativeVideo ? videoRef.current : audioRef.current;
    if (!el || !hasStream || showEmbedPlayer) return;
    if (Math.abs(el.currentTime - playback.positionSec) > 3.5) {
      el.currentTime = playback.positionSec;
      setLocalTime(playback.positionSec);
    }
  }, [isFoliaEngine, playback.positionSec, hasStream, isNativeVideo, showEmbedPlayer]);

  const handleTimeUpdate = (el: HTMLMediaElement) => {
    if (isFoliaEngine) return;
    const t = el.currentTime || 0;
    setLocalTime(t);
    if (el.duration && Number.isFinite(el.duration)) {
      setLocalDuration(el.duration);
    }
    const now = Date.now();
    if (now - lastSyncRef.current > 2000) {
      lastSyncRef.current = now;
      onProgressSync(Math.floor(t));
    }
  };

  const handleSeek = (nextSec: number) => {
    const clamped = Math.max(0, Math.round(nextSec));
    setLocalTime(clamped);
    if (isFoliaEngine) {
      if (foliaSeekTimerRef.current) clearTimeout(foliaSeekTimerRef.current);
      foliaSeekTimerRef.current = setTimeout(() => {
        foliaSeekTimerRef.current = null;
        void onUpdatePlayback({ positionSec: clamped });
      }, 180);
      return;
    }
    const el = isNativeVideo ? videoRef.current : audioRef.current;
    if (el && hasStream && !showEmbedPlayer) {
      el.currentTime = clamped;
    }
    void onUpdatePlayback({ positionSec: clamped });
  };

  const handleMediaError = () => {
    if (isFoliaEngine) return;
    if (hasEmbed) {
      setUseEmbedFallback(true);
      setMediaError('');
      return;
    }

    if (track && onReportLocalError && reportedErrorTrackRef.current !== `${track.id}:${playback.resolvedStreamUrl || ''}`) {
      reportedErrorTrackRef.current = `${track.id}:${playback.resolvedStreamUrl || ''}`;
      setMediaError('当前本地音频流加载受阻，正在按本地异常处理策略尝试换源或跳过…');
      void onReportLocalError(track.id, '本地媒体流加载失败')
        .catch(() => {
          setMediaError('当前音源流加载受阻，可点击切歌或重试播放');
        });
      return;
    }

    setMediaError('当前音源流加载受阻，可点击切歌或重试播放');
  };

  const handleRetry = async () => {
    if (!onRetryTrack || retrying) return;
    setRetrying(true);
    try {
      await onRetryTrack();
    } finally {
      setRetrying(false);
    }
  };

  const totalDuration = isFoliaEngine
    ? playback.foliaDurationSec || track?.durationSec || localDuration || 0
    : localDuration || track?.durationSec || 0;
  const progressPct = totalDuration > 0 ? Math.min(100, (localTime / totalDuration) * 100) : 0;
  const noticeText = mediaError || playback.playbackError || playback.streamWarning;

  return (
    <section
      className={
        compact && !track
          ? 'hidden'
          : 'rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden'
      }
    >
      {/* Video Stage when playing Bilibili Video or Embed — kept mounted when compact so playback never stops */}
      {track && (isNativeVideo || showEmbedPlayer) && (
        <div
          className={
            compact
              ? 'h-0 overflow-hidden opacity-0 pointer-events-none'
              : 'bg-slate-950 border-b border-slate-200 dark:border-slate-800 relative'
          }
          aria-hidden={compact}
        >
          <div className="aspect-video max-h-[380px] w-full mx-auto flex items-center justify-center bg-black">
            {isNativeVideo && playback.resolvedStreamUrl ? (
              <video
                ref={videoRef}
                key={`${track.id}-${playback.resolvedStreamUrl}`}
                src={playback.resolvedStreamUrl}
                className="w-full h-full object-contain"
                playsInline
                onTimeUpdate={(e) => handleTimeUpdate(e.currentTarget)}
                onEnded={() => void onNext()}
                onError={handleMediaError}
              />
            ) : showEmbedPlayer && playback.resolvedEmbedUrl ? (
              <iframe
                key={`${track.id}-${playback.resolvedEmbedUrl}`}
                src={playback.resolvedEmbedUrl}
                title={track.title}
                className="w-full h-full border-0"
                allow="autoplay; fullscreen"
                referrerPolicy="no-referrer"
                sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
              />
            ) : null}
          </div>
          {hasEmbed && hasStream && (
            <div className="absolute top-3 right-3 flex items-center gap-2">
              <button
                type="button"
                onClick={() => setUseEmbedFallback((v) => !v)}
                className="px-2.5 py-1 text-xs font-medium rounded-md bg-slate-900/80 text-slate-100 hover:bg-slate-800 border border-slate-700 transition-colors whitespace-nowrap"
              >
                {useEmbedFallback ? '切换代理直连流' : '切换B站官方播放器'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Hidden HTML5 Audio element for audio-only playback */}
      {!isFoliaEngine && track && hasStream && !isNativeVideo && !showEmbedPlayer && playback.resolvedStreamUrl && (
        <audio
          ref={audioRef}
          key={`${track.id}-${playback.resolvedStreamUrl}`}
          src={playback.resolvedStreamUrl}
          onTimeUpdate={(e) => handleTimeUpdate(e.currentTarget)}
          onEnded={() => void onNext()}
          onError={handleMediaError}
        />
      )}

      {/* Compact Persistent Bar when browsing other tabs */}
      {compact ? (
        track ? (
          <div className="px-4 py-2.5 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <CoverArt
                src={track.coverUrl}
                alt={track.title}
                source={track.source}
                className="w-9 h-9 shrink-0"
                roundedClass="rounded-md"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                    {track.title}
                  </span>
                  <span className="text-xs text-slate-500 dark:text-slate-400 truncate hidden sm:inline">
                    · {track.artist}
                  </span>
                </div>
                <div className="flex items-center gap-2 mt-1">
                  <div className="flex-1 max-w-[220px] h-1 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-rose-600 rounded-full"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                    {formatDuration(localTime)} / {formatDuration(totalDuration)}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={isFoliaEngine}
                onClick={() => void onUpdatePlayback({ muted: !playback.muted })}
                className="p-2 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
                title={
                  isFoliaEngine
                    ? 'Folia Stage API 暂不支持独立音量控制，请在 Folia 客户端调节音量'
                    : playback.muted
                      ? '取消静音'
                      : '静音'
                }
                aria-label={playback.muted ? '取消静音' : '静音'}
              >
                {playback.muted || playback.volume === 0 ? (
                  <VolumeX className="w-4 h-4" />
                ) : (
                  <Volume2 className="w-4 h-4" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void onUpdatePlayback({ isPlaying: !playback.isPlaying })}
                className="flex items-center justify-center w-8 h-8 rounded-lg bg-rose-600 hover:bg-rose-700 text-white transition-colors"
                aria-label={playback.isPlaying ? '暂停' : '播放'}
              >
                {playback.isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
              </button>
              <button
                type="button"
                onClick={() => void onNext()}
                className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                title="切下一首"
                aria-label="切下一首"
              >
                <SkipForward className="w-3.5 h-3.5" />
              </button>
              {onExpandConsole && (
                <button
                  type="button"
                  onClick={onExpandConsole}
                  className="hidden sm:inline-flex px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                >
                  返回播控
                </button>
              )}
            </div>
          </div>
        ) : null
      ) : (
        /* Main Studio Transport Deck */
        <div className="p-5 sm:p-6">
        {!track ? (
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 py-4">
            <div className="flex items-center gap-4">
              <CoverArt alt="待播" className="w-16 h-16" roundedClass="rounded-lg" />
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  当前暂无播放曲目
                </h2>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                  在聚合点歌库点播网易云、QQ音乐、B站或 Folia 曲目，或点击右侧按钮启动空闲歌单。
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void onNext()}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors whitespace-nowrap shrink-0"
            >
              播放下一首 / 空闲歌单
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-center gap-4 min-w-0">
                <CoverArt
                  src={track.coverUrl}
                  alt={track.title}
                  source={track.source}
                  className="w-16 h-16 shrink-0"
                  roundedClass="rounded-lg"
                />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span>{formatSourceLabel(track.source)}</span>
                    {track.foliaProvider && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono text-[11px] text-violet-600 dark:text-violet-400">
                          {track.foliaProvider}
                        </span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>点歌人：{track.requesterName}</span>
                    {track.isVipFallback && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-amber-600 dark:text-amber-400">
                          {track.fallbackNote || 'VIP 自动替补'}
                        </span>
                      </>
                    )}
                  </div>
                  <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-50 truncate mt-0.5">
                    {track.title}
                  </h2>
                  <p className="text-sm text-slate-600 dark:text-slate-400 truncate">
                    {track.artist}
                    {track.bvid ? ` · ${track.bvid}` : ''}
                  </p>
                </div>
              </div>

              {/* Transport & Mode Controls */}
              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                {isFoliaEngine ? (
                  <div className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-violet-200 dark:border-violet-800/70 bg-violet-50/70 dark:bg-violet-950/30 text-violet-700 dark:text-violet-300 whitespace-nowrap">
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>
                      {foliaAwaiting
                        ? '等待 Folia 确认'
                        : foliaDetached
                          ? 'Folia 已脱离接管'
                          : foliaFailed
                            ? 'Folia 播放未启动'
                            : playback.foliaPlayerState === 'PAUSED'
                              ? 'Folia 已暂停'
                              : 'Folia 外部播放'}
                    </span>
                  </div>
                ) : (
                  /* Audio / Video Mode Switch (BiliAudioBot capability) */
                  <div className="flex items-center p-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                    <button
                      type="button"
                      onClick={() => void onUpdatePlayback({ preferVideoMode: false })}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        !playback.preferVideoMode
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      <Headphones className="w-3.5 h-3.5" />
                      纯音频
                    </button>
                    <button
                      type="button"
                      onClick={() => void onUpdatePlayback({ preferVideoMode: true })}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        playback.preferVideoMode
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      <Video className="w-3.5 h-3.5" />
                      MV 视频
                    </button>
                  </div>
                )}

                {hasEmbed && !showEmbedPlayer && (
                  <button
                    type="button"
                    onClick={() => setUseEmbedFallback(true)}
                    className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                    title="使用 B站官方内嵌播放器"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    内嵌播放
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void onUpdatePlayback({ isPlaying: !playback.isPlaying })}
                  className="flex items-center justify-center w-10 h-10 rounded-lg bg-rose-600 hover:bg-rose-700 text-white transition-colors shrink-0"
                  aria-label={playback.isPlaying ? '暂停' : '播放'}
                >
                  {playback.isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
                </button>

                <button
                  type="button"
                  onClick={() => void onNext()}
                  className="flex items-center gap-1.5 px-3.5 h-10 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0"
                >
                  <SkipForward className="w-4 h-4" />
                  切歌
                </button>
              </div>
            </div>

            {/* Progress & Volume Row */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-4 pt-1">
              <div className="flex-1 flex items-center gap-3">
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 w-11 text-right">
                  {formatDuration(localTime)}
                </span>
                <div className="relative flex-1 h-5 flex items-center">
                  <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-rose-600 rounded-full"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(1, totalDuration)}
                    value={Math.min(localTime, Math.max(1, totalDuration))}
                    onChange={(e) => handleSeek(Number(e.target.value))}
                    disabled={isFoliaEngine ? !canSeekFolia : showEmbedPlayer || !hasStream}
                    aria-label="播放进度"
                    className="absolute inset-0 w-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
                  />
                </div>
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 w-11">
                  {formatDuration(totalDuration)}
                </span>
              </div>

              {/* Volume slider */}
              <div
                className={`flex items-center gap-2 sm:w-36 shrink-0 ${isFoliaEngine ? 'opacity-45' : ''}`}
                title={
                  isFoliaEngine
                    ? 'Folia Stage API 暂不支持独立音量控制，请在 Folia 客户端调节音量'
                    : undefined
                }
              >
                <button
                  type="button"
                  disabled={isFoliaEngine}
                  onClick={() => void onUpdatePlayback({ muted: !playback.muted })}
                  className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 disabled:cursor-not-allowed transition-colors"
                  aria-label={playback.muted ? '取消静音' : '静音'}
                >
                  {playback.muted || playback.volume === 0 ? (
                    <VolumeX className="w-4 h-4" />
                  ) : (
                    <Volume2 className="w-4 h-4" />
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  disabled={isFoliaEngine}
                  value={playback.muted ? 0 : playback.volume}
                  onChange={(e) =>
                    void onUpdatePlayback({
                      volume: Number(e.target.value),
                      muted: Number(e.target.value) === 0,
                    })
                  }
                  aria-label="音量"
                  className="w-full accent-rose-600 cursor-pointer disabled:cursor-not-allowed"
                />
              </div>
            </div>

            {/* Real Stream / Folia / Fallback Notice */}
            {noticeText && (
              <div
                className={`flex items-start justify-between gap-3 text-xs rounded-lg px-3 py-2 border ${
                  foliaFailed
                    ? 'text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-900/60'
                    : 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900/60'
                }`}
              >
                <div className="flex items-start gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="break-words">{noticeText}</span>
                </div>
                {foliaFailed && onRetryTrack && (
                  <button
                    type="button"
                    disabled={retrying}
                    onClick={() => void handleRetry()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-rose-300 dark:border-rose-800 bg-white dark:bg-slate-900 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/60 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RotateCcw className="w-3 h-3" />
                    {retrying ? '重试中...' : '重试播放'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        </div>
      )}
    </section>
  );
}
