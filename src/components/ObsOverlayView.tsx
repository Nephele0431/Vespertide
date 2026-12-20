import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { useRoomSync } from '../hooks/useRoomSync';
import { useSkinMods } from '../hooks/useSkinMods';
import type {
  BuiltinOverlaySkin,
  OverlayConfig,
  OverlayLayoutMode,
  OverlaySkin,
  OverlaySkinMod,
  RoomState,
} from '../types';
import { formatDuration, formatSourceLabel, isSafeMediaHref } from '../utils/format';
import {
  GLOBAL_OVERLAY_DEFAULTS,
  type ResolvedOverlayLayout,
  clampInt,
  resolveOverlayLayout,
} from '../utils/overlayLayout';
import { CoverArt } from './CoverArt';

export const OVERLAY_DIMENSIONS = GLOBAL_OVERLAY_DEFAULTS;

interface ObsOverlayRendererProps {
  roomState: RoomState;
  skinMods?: OverlaySkinMod[];
  skinOverride?: OverlaySkin;
  layoutOverride?: OverlayLayoutMode;
  widthOverride?: number;
  heightOverride?: number;
  previewMode?: boolean;
}

const BUILTIN_SKINS = new Set<BuiltinOverlaySkin>(['glass', 'minimal', 'vinyl', 'video']);
const SUPPORTED_SOURCES_HINT = '支持网易云 · QQ音乐 · 酷狗 · B站 · Folia';

type OverlayContainerStyle = CSSProperties & {
  '--overlay-width'?: string;
  '--overlay-height'?: string;
  '--overlay-padding'?: string;
  '--overlay-queue-ratio'?: string;
};

function buildModContainerStyle(
  mod: OverlaySkinMod | undefined,
  fontScale: number,
  resolved: ResolvedOverlayLayout,
  includePadding: boolean,
): OverlayContainerStyle {
  const base: OverlayContainerStyle = {
    width: `${resolved.width}px`,
    height: `${resolved.height}px`,
    fontSize: `${Math.round((fontScale || 1) * 100)}%`,
    ...(includePadding ? { padding: `${resolved.paddingPx}px` } : {}),
    '--overlay-width': `${resolved.width}px`,
    '--overlay-height': `${resolved.height}px`,
    '--overlay-padding': `${resolved.paddingPx}px`,
    '--overlay-queue-ratio': String(resolved.queueRatio),
  };
  if (!mod) return base;

  const t = mod.tokens;
  if (t.surfaceBg) base.background = t.surfaceBg;
  if (t.borderColor) base.borderColor = t.borderColor;
  if (t.textPrimary) base.color = t.textPrimary;
  if (typeof t.borderRadiusPx === 'number') base.borderRadius = `${t.borderRadiusPx}px`;
  if (t.boxShadow) base.boxShadow = t.boxShadow;
  if (typeof t.blurPx === 'number') {
    base.backdropFilter = `blur(${t.blurPx}px) saturate(150%)`;
    base.WebkitBackdropFilter = `blur(${t.blurPx}px) saturate(150%)`;
  }
  return base;
}

export function ObsOverlayRenderer({
  roomState,
  skinMods = [],
  skinOverride,
  layoutOverride,
  widthOverride,
  heightOverride,
  previewMode = false,
}: ObsOverlayRendererProps) {
  const { playback, queue, overlay, rules } = roomState;
  const track = playback.currentTrack;
  const requestCommand = (rules?.commandPrefix || '点歌').trim() || '点歌';
  const rawSkin: OverlaySkin = skinOverride || overlay.skin || 'glass';
  const activeMod = skinMods.find((m) => m.id === rawSkin);
  const resolvedLayout = resolveOverlayLayout(overlay, activeMod, {
    layoutMode: layoutOverride,
    width: widthOverride,
    height: heightOverride,
  });
  const layoutMode = resolvedLayout.mode;
  const isHorizontal = layoutMode === 'horizontal';
  const isCompactHeight = isHorizontal ? resolvedLayout.height < 200 : resolvedLayout.height < 260;

  const layout: BuiltinOverlaySkin = activeMod
    ? activeMod.baseLayout
    : BUILTIN_SKINS.has(rawSkin as BuiltinOverlaySkin)
      ? (rawSkin as BuiltinOverlaySkin)
      : 'glass';

  // Smooth local progress interpolation between server updates
  const [displayPos, setDisplayPos] = useState(playback.positionSec);
  const totalDur = playback.foliaDurationSec || track?.durationSec || 0;

  useEffect(() => {
    setDisplayPos(playback.positionSec);
  }, [playback.positionSec, track?.id, playback.updatedAt]);

  useEffect(() => {
    if (!playback.isPlaying || !track || playback.externalPlaybackStarted === false) return;
    const timer = setInterval(() => {
      setDisplayPos((prev) => {
        if (totalDur > 0 && prev >= totalDur) return totalDur;
        return prev + 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [playback.isPlaying, playback.externalPlaybackStarted, track, totalDur]);

  const pct = totalDur > 0 ? Math.min(100, (displayPos / totalDur) * 100) : 0;
  const maxUpcoming = Math.max(1, overlay.upcomingCount || 3);
  const upcoming = queue.slice(0, maxUpcoming);
  const accent = overlay.accentColor || activeMod?.tokens.accentColor || '#e11d48';

  // Adaptive sub-panel dimensions derived from custom width/height & Mod queueRatio
  const horizontalQueueWidth = clampInt(
    resolvedLayout.width * resolvedLayout.queueRatio,
    156,
    Math.min(380, Math.round(resolvedLayout.width * 0.52)),
  );
  const videoVerticalHeight = clampInt(
    resolvedLayout.height * (1 - resolvedLayout.queueRatio),
    116,
    Math.max(130, resolvedLayout.height - 96),
  );
  const videoHorizontalWidth = clampInt(
    resolvedLayout.width * (1 - resolvedLayout.queueRatio),
    220,
    Math.max(240, resolvedLayout.width - 168),
  );

  const containerStyle = buildModContainerStyle(
    activeMod,
    overlay.fontScale || 1,
    resolvedLayout,
    layout !== 'video',
  );
  const secondaryStyle: CSSProperties | undefined = activeMod?.tokens.textSecondary
    ? { color: activeMod.tokens.textSecondary }
    : undefined;
  const mutedStyle: CSSProperties | undefined = activeMod?.tokens.textMuted
    ? { color: activeMod.tokens.textMuted }
    : undefined;
  const dividerStyle: CSSProperties | undefined = activeMod?.tokens.dividerColor
    ? { borderColor: activeMod.tokens.dividerColor }
    : undefined;
  const trackBgStyle: CSSProperties | undefined = activeMod?.tokens.progressTrackBg
    ? { backgroundColor: activeMod.tokens.progressTrackBg }
    : undefined;
  const primaryTextStyle: CSSProperties | undefined = activeMod?.tokens.textPrimary
    ? { color: activeMod.tokens.textPrimary }
    : undefined;

  const horizontalQueueStyle: CSSProperties = {
    ...(dividerStyle || {}),
    width: `${horizontalQueueWidth}px`,
  };

  if (layout === 'minimal') {
    const coverSizeClass = !overlay.showUpcoming
      ? isCompactHeight
        ? 'w-14 h-14'
        : 'w-20 h-20'
      : isCompactHeight
        ? 'w-11 h-11'
        : 'w-14 h-14';

    return (
      <div
        data-skin-mod={activeMod?.id}
        data-overlay-layout={layoutMode}
        className={`shrink-0 box-border overflow-hidden rounded-xl bg-slate-950/84 backdrop-blur-md border border-white/12 text-white ${
          isHorizontal ? 'flex items-stretch gap-4' : 'flex flex-col'
        }`}
        style={containerStyle}
      >
        <div
          className={
            isHorizontal
              ? 'flex-1 min-w-0 flex flex-col justify-between gap-2.5'
              : `flex flex-col gap-3 ${overlay.showUpcoming ? '' : 'my-auto'}`
          }
        >
          <div className="flex items-center gap-3.5 min-w-0">
            {overlay.showCover && (
              <div data-skin-role="cover" className="rounded-md shrink-0 overflow-hidden">
                <CoverArt
                  src={track?.coverUrl}
                  alt={track?.title || '待播'}
                  source={track?.source}
                  className={coverSizeClass}
                  roundedClass="rounded-md"
                />
              </div>
            )}
            <div className="flex-1 min-w-0">
              <div
                data-skin-role="meta"
                className="flex items-center justify-between gap-2 text-[11px] text-slate-300/80"
                style={mutedStyle}
              >
                <span className="truncate">
                  {track ? formatSourceLabel(track.source) : '待播中'}
                  {overlay.showRequester && track ? ` · 点歌 ${track.requesterName}` : ''}
                </span>
                {!isHorizontal && (
                  <span className="font-mono tabular-nums shrink-0">
                    {formatDuration(displayPos)} / {formatDuration(totalDur)}
                  </span>
                )}
              </div>
              <p
                data-skin-role="title"
                className="text-base font-semibold truncate mt-0.5"
                style={primaryTextStyle}
              >
                {track ? track.title : `发送「${requestCommand} 歌名」加入点歌单`}
              </p>
              <p
                data-skin-role="artist"
                className="text-xs text-slate-300/85 truncate mt-0.5"
                style={secondaryStyle}
              >
                {track ? track.artist : SUPPORTED_SOURCES_HINT}
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <div
              data-skin-role="progress-track"
              className="w-full h-1 bg-white/15 rounded-full overflow-hidden"
              style={trackBgStyle}
            >
              <div
                data-skin-role="progress-fill"
                className="h-full rounded-full transition-[width] duration-500"
                style={{ width: `${pct}%`, backgroundColor: accent }}
              />
            </div>
            {isHorizontal && (
              <div
                className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-300/85"
                style={mutedStyle}
              >
                <span>{formatDuration(displayPos)}</span>
                <span>{formatDuration(totalDur)}</span>
              </div>
            )}
          </div>
        </div>

        {overlay.showUpcoming && (
          <div
            data-skin-role="queue"
            className={
              isHorizontal
                ? 'shrink-0 pl-4 border-l border-white/10 flex flex-col overflow-hidden'
                : 'flex-1 min-h-0 mt-3.5 pt-3 border-t border-white/10 flex flex-col overflow-hidden'
            }
            style={isHorizontal ? horizontalQueueStyle : dividerStyle}
          >
            <div
              className="flex items-center justify-between text-[11px] text-slate-400 mb-1.5 shrink-0"
              style={mutedStyle}
            >
              <span>待播队列</span>
              <span className="font-mono tabular-nums">共 {queue.length} 首</span>
            </div>
            {upcoming.length === 0 ? (
              <p className="text-xs text-slate-400 leading-relaxed my-auto" style={mutedStyle}>
                队列空闲中 · 发送「{requestCommand} 歌名」点播
              </p>
            ) : (
              <div className="space-y-1.5 flex-1 min-h-0 overflow-hidden">
                {upcoming.map((item, idx) => (
                  <div
                    key={item.id}
                    data-skin-role="queue-item"
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="truncate text-slate-100" style={primaryTextStyle}>
                      <span className="font-mono tabular-nums text-slate-400 mr-1.5" style={mutedStyle}>
                        {idx + 1}.
                      </span>
                      {item.title}
                    </span>
                    <span
                      className="text-[11px] text-slate-400 shrink-0 max-w-[78px] truncate"
                      style={mutedStyle}
                    >
                      {item.requesterName}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  if (layout === 'vinyl') {
    const discSizeClass = isCompactHeight
      ? 'w-14 h-14'
      : isHorizontal || !overlay.showUpcoming
        ? 'w-20 h-20'
        : 'w-16 h-16';

    return (
      <div
        data-skin-mod={activeMod?.id}
        data-overlay-layout={layoutMode}
        className={`shrink-0 box-border overflow-hidden rounded-2xl bg-slate-950/86 backdrop-blur-md border border-white/12 text-white ${
          isHorizontal ? 'flex items-stretch gap-4' : 'flex flex-col'
        }`}
        style={containerStyle}
      >
        <div
          className={
            isHorizontal
              ? 'flex-1 min-w-0 flex flex-col justify-between gap-2.5'
              : `flex flex-col gap-3 ${overlay.showUpcoming ? '' : 'my-auto'}`
          }
        >
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="relative shrink-0">
              <div
                data-skin-role="cover"
                className={`${discSizeClass} rounded-full bg-slate-900 p-1.5 border border-white/15 flex items-center justify-center`}
              >
                <CoverArt
                  src={track?.coverUrl}
                  alt={track?.title || '黑胶唱片'}
                  source={track?.source}
                  className="w-full h-full"
                  roundedClass="rounded-full"
                  spinning={playback.isPlaying}
                />
              </div>
              <div className="w-3 h-3 rounded-full bg-slate-950 border border-white/30 absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2" />
            </div>
            <div className="flex-1 min-w-0">
              <div
                data-skin-role="meta"
                className="text-[11px] text-slate-300/80 flex items-center gap-1.5"
                style={mutedStyle}
              >
                <span className="truncate">{track ? formatSourceLabel(track.source) : '待播电台'}</span>
                {overlay.showRequester && track && (
                  <>
                    <span>·</span>
                    <span className="truncate">点歌 {track.requesterName}</span>
                  </>
                )}
              </div>
              <h3
                data-skin-role="title"
                className="text-base font-semibold truncate mt-0.5"
                style={primaryTextStyle}
              >
                {track ? track.title : `发送「${requestCommand} 歌名」加入队列`}
              </h3>
              <p
                data-skin-role="artist"
                className="text-xs text-slate-300 truncate mt-0.5"
                style={secondaryStyle}
              >
                {track ? track.artist : SUPPORTED_SOURCES_HINT}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <div
              data-skin-role="progress-track"
              className="flex-1 h-1.5 bg-white/15 rounded-full overflow-hidden"
              style={trackBgStyle}
            >
              <div
                data-skin-role="progress-fill"
                className="h-full rounded-full transition-[width] duration-500"
                style={{ width: `${pct}%`, backgroundColor: accent }}
              />
            </div>
            <span
              className="text-[11px] font-mono tabular-nums text-slate-300 shrink-0"
              style={mutedStyle}
            >
              {formatDuration(displayPos)} / {formatDuration(totalDur)}
            </span>
          </div>
        </div>

        {overlay.showUpcoming && (
          <div
            data-skin-role="queue"
            className={
              isHorizontal
                ? 'shrink-0 pl-4 border-l border-white/10 flex flex-col overflow-hidden'
                : 'flex-1 min-h-0 mt-3.5 pt-3 border-t border-white/10 flex flex-col overflow-hidden'
            }
            style={isHorizontal ? horizontalQueueStyle : dividerStyle}
          >
            <div
              className="flex items-center justify-between text-[11px] text-slate-400 mb-1.5 shrink-0"
              style={mutedStyle}
            >
              <span>即将播放</span>
              <span className="font-mono tabular-nums">共 {queue.length} 首</span>
            </div>
            {upcoming.length === 0 ? (
              <p className="text-xs text-slate-400 leading-relaxed my-auto" style={mutedStyle}>
                队列空闲中 · 发送「{requestCommand} 歌名」点播
              </p>
            ) : (
              <div className="space-y-1.5 flex-1 min-h-0 overflow-hidden">
                {upcoming.map((item, idx) => (
                  <div
                    key={item.id}
                    data-skin-role="queue-item"
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="truncate text-slate-200" style={primaryTextStyle}>
                      <span className="font-mono tabular-nums text-slate-400 mr-2" style={mutedStyle}>
                        0{idx + 1}
                      </span>
                      {item.title}
                    </span>
                    <span
                      className="text-[11px] text-slate-400 shrink-0 truncate max-w-[78px]"
                      style={mutedStyle}
                    >
                      {item.requesterName}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  if (layout === 'video') {
    const canShowVideo =
      !previewMode &&
      track &&
      overlay.showVideoInOverlay &&
      playback.resolvedStreamUrl &&
      playback.resolvedMediaKind === 'video' &&
      isSafeMediaHref(playback.resolvedStreamUrl);

    const videoStageStyle: CSSProperties | undefined = overlay.showUpcoming
      ? isHorizontal
        ? { width: `${videoHorizontalWidth}px`, height: '100%' }
        : { height: `${videoVerticalHeight}px`, width: '100%' }
      : undefined;

    return (
      <div
        data-skin-mod={activeMod?.id}
        data-overlay-layout={layoutMode}
        className={`shrink-0 box-border overflow-hidden rounded-xl bg-slate-950/88 backdrop-blur-md border border-white/12 text-white ${
          isHorizontal ? 'flex items-stretch' : 'flex flex-col'
        }`}
        style={containerStyle}
      >
        <div
          className={
            overlay.showUpcoming
              ? 'shrink-0 bg-slate-900 relative overflow-hidden'
              : 'flex-1 w-full h-full bg-slate-900 relative overflow-hidden'
          }
          style={videoStageStyle}
        >
          {canShowVideo ? (
            <video
              src={playback.resolvedStreamUrl}
              autoPlay
              muted
              playsInline
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full relative">
              <CoverArt
                src={track?.coverUrl}
                alt={track?.title || 'MV 视窗'}
                source={track?.source}
                className="w-full h-full"
                roundedClass="rounded-none"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-950/35 to-transparent" />
            </div>
          )}
          <div className="absolute inset-x-0 bottom-0 p-3.5 bg-gradient-to-t from-black/85 via-black/45 to-transparent text-white">
            <div data-skin-role="meta" className="text-[11px] text-slate-300 flex items-center gap-1.5">
              <span className="truncate">
                {track ? formatSourceLabel(track.source) : SUPPORTED_SOURCES_HINT}
              </span>
              {overlay.showRequester && track && (
                <>
                  <span>·</span>
                  <span className="shrink-0">点歌：{track.requesterName}</span>
                </>
              )}
            </div>
            <h3 data-skin-role="title" className="text-sm font-semibold truncate mt-0.5">
              {track ? track.title : `发送「${requestCommand} 歌名 / BV号」点播`}
            </h3>
            <div className="flex items-center gap-2 mt-2">
              <div
                data-skin-role="progress-track"
                className="flex-1 h-1 bg-white/20 rounded-full overflow-hidden"
              >
                <div
                  data-skin-role="progress-fill"
                  className="h-full rounded-full transition-[width] duration-500"
                  style={{ width: `${pct}%`, backgroundColor: accent }}
                />
              </div>
              <span className="text-[11px] font-mono tabular-nums text-slate-200 shrink-0">
                {formatDuration(displayPos)} / {formatDuration(totalDur)}
              </span>
            </div>
          </div>
        </div>
        {overlay.showUpcoming && (
          <div
            data-skin-role="queue"
            className={
              isHorizontal
                ? 'flex-1 min-w-0 px-4 py-3.5 border-l border-white/10 flex flex-col overflow-hidden'
                : 'flex-1 min-h-0 px-4 py-3 border-t border-white/10 flex flex-col overflow-hidden'
            }
            style={dividerStyle}
          >
            <div
              className="flex items-center justify-between text-[11px] text-slate-400 mb-1.5 shrink-0"
              style={mutedStyle}
            >
              <span>待播队列</span>
              <span className="font-mono tabular-nums">共 {queue.length} 首</span>
            </div>
            {upcoming.length === 0 ? (
              <p className="text-xs text-slate-400 leading-relaxed my-auto" style={mutedStyle}>
                队列空闲中 · 发送「{requestCommand} 歌名 / BV号」点播
              </p>
            ) : (
              <div className="space-y-1.5 flex-1 min-h-0 overflow-hidden">
                {upcoming.map((item, idx) => (
                  <div
                    key={item.id}
                    data-skin-role="queue-item"
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="truncate text-slate-200" style={primaryTextStyle}>
                      <span className="font-mono tabular-nums text-slate-400 mr-1.5" style={mutedStyle}>
                        {idx + 1}.
                      </span>
                      {item.title}
                    </span>
                    <span
                      className="text-[11px] text-slate-400 shrink-0 max-w-[72px] truncate"
                      style={mutedStyle}
                    >
                      {item.requesterName}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // Default: 'glass' (supports custom width/height + Mod layout tokens)
  if (isHorizontal) {
    return (
      <div
        data-skin-mod={activeMod?.id}
        data-overlay-layout="horizontal"
        className="shrink-0 box-border overflow-hidden rounded-xl bg-slate-950/84 backdrop-blur-md border border-white/14 text-white flex items-stretch gap-4"
        style={containerStyle}
      >
        {/* Left: Current Track + Progress Bar */}
        <div className="flex-1 min-w-0 flex flex-col justify-between gap-2.5">
          <div className="flex items-center gap-3.5 min-w-0">
            {overlay.showCover && (
              <div data-skin-role="cover" className="rounded-lg shrink-0 overflow-hidden">
                <CoverArt
                  src={track?.coverUrl}
                  alt={track?.title || '正在播放'}
                  source={track?.source}
                  className={isCompactHeight ? 'w-14 h-14' : 'w-20 h-20'}
                  roundedClass="rounded-lg"
                />
              </div>
            )}
            <div className="flex-1 min-w-0">
              <div
                data-skin-role="meta"
                className="flex items-center justify-between gap-2 text-[11px] text-slate-300/85"
                style={mutedStyle}
              >
                <span className="truncate">
                  {track ? formatSourceLabel(track.source) : '待播中'}
                  {overlay.showRequester && track ? ` · 点歌 ${track.requesterName}` : ''}
                </span>
              </div>
              <h3
                data-skin-role="title"
                className="text-base font-semibold truncate mt-0.5"
                style={primaryTextStyle}
              >
                {track ? track.title : `发送「${requestCommand} 歌名」加入点歌单`}
              </h3>
              <p
                data-skin-role="artist"
                className="text-xs text-slate-300 truncate mt-0.5"
                style={secondaryStyle}
              >
                {track ? track.artist : SUPPORTED_SOURCES_HINT}
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <div
              data-skin-role="progress-track"
              className="w-full h-1.5 bg-white/12 rounded-full overflow-hidden"
              style={trackBgStyle}
            >
              <div
                data-skin-role="progress-fill"
                className="h-full rounded-full transition-[width] duration-500"
                style={{ width: `${pct}%`, backgroundColor: accent }}
              />
            </div>
            <div
              className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-300/85"
              style={mutedStyle}
            >
              <span>{formatDuration(displayPos)}</span>
              <span>{formatDuration(totalDur)}</span>
            </div>
          </div>
        </div>

        {/* Right: Upcoming Queue beside the progress bar */}
        {overlay.showUpcoming && (
          <div
            data-skin-role="queue"
            className="shrink-0 pl-4 border-l border-white/10 flex flex-col overflow-hidden"
            style={horizontalQueueStyle}
          >
            <div
              className="flex items-center justify-between text-[11px] text-slate-400 mb-1.5 shrink-0"
              style={mutedStyle}
            >
              <span>待播队列</span>
              <span className="font-mono tabular-nums">共 {queue.length} 首</span>
            </div>
            {upcoming.length === 0 ? (
              <p className="text-xs text-slate-400 leading-relaxed my-auto" style={mutedStyle}>
                队列空闲中 · 发送「{requestCommand} 歌名 / BV号」点播
              </p>
            ) : (
              <div className="space-y-1.5 flex-1 min-h-0 overflow-hidden">
                {upcoming.map((item, idx) => (
                  <div
                    key={item.id}
                    data-skin-role="queue-item"
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="font-mono tabular-nums text-[11px] text-slate-400 w-4 shrink-0"
                        style={mutedStyle}
                      >
                        {idx + 1}.
                      </span>
                      <span className="truncate text-slate-100" style={primaryTextStyle}>
                        {item.title}
                      </span>
                    </div>
                    <span
                      className="text-[11px] text-slate-400 shrink-0 max-w-[74px] truncate"
                      style={mutedStyle}
                    >
                      {item.requesterName}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-skin-mod={activeMod?.id}
      data-overlay-layout="vertical"
      className="shrink-0 box-border overflow-hidden rounded-xl bg-slate-950/84 backdrop-blur-md border border-white/14 text-white flex flex-col"
      style={containerStyle}
    >
      <div className={overlay.showUpcoming ? '' : 'my-auto'}>
        <div className="flex items-center gap-3.5 min-w-0">
          {overlay.showCover && (
            <div data-skin-role="cover" className="rounded-lg shrink-0 overflow-hidden">
              <CoverArt
                src={track?.coverUrl}
                alt={track?.title || '正在播放'}
                source={track?.source}
                className={
                  !overlay.showUpcoming
                    ? 'w-20 h-20'
                    : isCompactHeight
                      ? 'w-12 h-12'
                      : 'w-16 h-16'
                }
                roundedClass="rounded-lg"
              />
            </div>
          )}
          <div className="flex-1 min-w-0">
            <div
              data-skin-role="meta"
              className="flex items-center justify-between gap-2 text-[11px] text-slate-300/85"
              style={mutedStyle}
            >
              <span className="truncate">
                {track ? formatSourceLabel(track.source) : '待播中'}
                {overlay.showRequester && track ? ` · 点歌 ${track.requesterName}` : ''}
              </span>
              <span className="font-mono tabular-nums shrink-0">
                {formatDuration(displayPos)} / {formatDuration(totalDur)}
              </span>
            </div>
            <h3
              data-skin-role="title"
              className="text-base font-semibold truncate mt-0.5"
              style={primaryTextStyle}
            >
              {track ? track.title : `发送「${requestCommand} 歌名」加入点歌单`}
            </h3>
            <p
              data-skin-role="artist"
              className="text-xs text-slate-300 truncate mt-0.5"
              style={secondaryStyle}
            >
              {track ? track.artist : SUPPORTED_SOURCES_HINT}
            </p>
          </div>
        </div>

        <div
          data-skin-role="progress-track"
          className={`w-full h-1.5 bg-white/12 rounded-full overflow-hidden ${
            isCompactHeight ? 'mt-2.5' : 'mt-3.5'
          }`}
          style={trackBgStyle}
        >
          <div
            data-skin-role="progress-fill"
            className="h-full rounded-full transition-[width] duration-500"
            style={{ width: `${pct}%`, backgroundColor: accent }}
          />
        </div>
      </div>

      {overlay.showUpcoming && (
        <div
          data-skin-role="queue"
          className={`flex-1 min-h-0 border-t border-white/10 flex flex-col overflow-hidden ${
            isCompactHeight ? 'mt-2.5 pt-2.5' : 'mt-3.5 pt-3'
          }`}
          style={dividerStyle}
        >
          <div
            className="flex items-center justify-between text-[11px] text-slate-400 mb-1.5 shrink-0"
            style={mutedStyle}
          >
            <span>待播队列</span>
            <span className="font-mono tabular-nums">共 {queue.length} 首</span>
          </div>
          {upcoming.length === 0 ? (
            <p className="text-xs text-slate-400 my-auto" style={mutedStyle}>
              队列空闲中 · 发送「{requestCommand} 歌名 / BV号」点播
            </p>
          ) : (
            <div className="space-y-1.5 flex-1 min-h-0 overflow-hidden">
              {upcoming.map((item, idx) => (
                <div
                  key={item.id}
                  data-skin-role="queue-item"
                  className="flex items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="font-mono tabular-nums text-[11px] text-slate-400 w-4 shrink-0"
                      style={mutedStyle}
                    >
                      {idx + 1}.
                    </span>
                    <span className="truncate text-slate-100" style={primaryTextStyle}>
                      {item.title}
                    </span>
                  </div>
                  <span
                    className="text-[11px] text-slate-400 shrink-0 max-w-[96px] truncate"
                    style={mutedStyle}
                  >
                    {item.requesterName}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface ObsOverlayPreviewStageProps {
  roomState: RoomState;
  skinMods?: OverlaySkinMod[];
}

export function ObsOverlayPreviewStage({ roomState, skinMods = [] }: ObsOverlayPreviewStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const activeMod = skinMods.find((m) => m.id === roomState.overlay.skin);
  const resolved = resolveOverlayLayout(roomState.overlay, activeMod);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const recalc = () => {
      const availableW = Math.max(240, el.clientWidth - 24);
      const scaleW = availableW / resolved.width;
      const scaleH = resolved.height > 480 ? 480 / resolved.height : 1;
      setScale(Math.min(1, scaleW, scaleH));
    };
    recalc();
    const ro = new ResizeObserver(recalc);
    ro.observe(el);
    return () => ro.disconnect();
  }, [resolved.width, resolved.height]);

  const scaledW = Math.round(resolved.width * scale);
  const scaledH = Math.round(resolved.height * scale);

  return (
    <div ref={stageRef} className="w-full flex flex-col items-center justify-center gap-2.5">
      <div
        className="relative rounded-xl outline-1 outline-dashed outline-slate-400/60 dark:outline-slate-600/70"
        style={{ width: `${scaledW}px`, height: `${scaledH}px` }}
      >
        <div
          style={{
            width: `${resolved.width}px`,
            height: `${resolved.height}px`,
            transform: scale < 1 ? `scale(${scale})` : undefined,
            transformOrigin: 'top left',
          }}
        >
          <ObsOverlayRenderer roomState={roomState} skinMods={skinMods} previewMode />
        </div>
      </div>
      <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
        实际组件画布：{resolved.width} × {resolved.height} px
        {resolved.isCustomSize ? ' · 自定义尺寸' : ' · 推荐预设'}
        {scale < 1 ? `（预览自适应缩放 ${Math.round(scale * 100)}%）` : '（1:1 真实像素）'}
      </div>
    </div>
  );
}

interface ObsOverlayViewProps {
  roomCode: string;
  skinParam?: OverlaySkin;
  layoutParam?: OverlayLayoutMode;
  widthParam?: number;
  heightParam?: number;
}

export function ObsOverlayView({
  roomCode,
  skinParam,
  layoutParam,
  widthParam,
  heightParam,
}: ObsOverlayViewProps) {
  const { roomState } = useRoomSync(roomCode, 'overlay', 'OBS 浏览器源');
  const { mods } = useSkinMods();

  useEffect(() => {
    document.documentElement.classList.add('obs-transparent');
    return () => {
      document.documentElement.classList.remove('obs-transparent');
    };
  }, []);

  if (!roomState) {
    return null;
  }

  const targetSkin = skinParam || roomState.overlay.skin;
  const activeMod = mods.find((m) => m.id === targetSkin);
  const resolved = resolveOverlayLayout(roomState.overlay, activeMod, {
    layoutMode: layoutParam,
    width: widthParam,
    height: heightParam,
  });

  const effectiveOverlay: OverlayConfig = {
    ...roomState.overlay,
    skin: targetSkin,
    layoutMode: resolved.mode,
    ...(widthParam || heightParam
      ? {
          customSizeEnabled: resolved.allowCustomSize,
          customWidth: resolved.width,
          customHeight: resolved.height,
        }
      : {}),
  };

  return (
    <div
      className="bg-transparent overflow-hidden"
      style={{ width: `${resolved.width}px`, height: `${resolved.height}px` }}
    >
      <ObsOverlayRenderer
        roomState={{ ...roomState, overlay: effectiveOverlay }}
        skinMods={mods}
        skinOverride={targetSkin}
        layoutOverride={resolved.mode}
        widthOverride={widthParam}
        heightOverride={heightParam}
      />
    </div>
  );
}
