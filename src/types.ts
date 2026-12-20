export type MediaSource =
  | 'netease'
  | 'qqmusic'
  | 'kugou'
  | 'bilibili_video'
  | 'bilibili_audio'
  | 'folia'
  | 'direct'
  | 'unknown';

export type LocalPlatformSource = 'netease' | 'qqmusic' | 'bilibili';

export type BilibiliSourceMode = 'aggregate_and_fallback' | 'fallback_only' | 'disabled';

export type ConfigurableMediaSource =
  | 'netease'
  | 'qqmusic'
  | 'kugou'
  | 'bilibili_video'
  | 'bilibili_audio'
  | 'folia';

export type SearchSourceFilter =
  | 'auto'
  | 'netease'
  | 'qqmusic'
  | 'bilibili'
  | 'folia'
  | 'bilibili_video'
  | 'bilibili_audio';

export type TrackVersionTag = 'original' | 'cover' | 'live' | 'instrumental' | 'remix';

export type MediaKind = 'audio' | 'video';

export type BuiltinOverlaySkin = 'glass' | 'minimal' | 'vinyl' | 'video';

export type OverlaySkin = BuiltinOverlaySkin | (string & {});

export type OverlayLayoutMode = 'vertical' | 'horizontal';

export interface OverlaySkinModTokens {
  surfaceBg?: string;
  borderColor?: string;
  textPrimary?: string;
  textSecondary?: string;
  textMuted?: string;
  dividerColor?: string;
  progressTrackBg?: string;
  accentColor?: string;
  blurPx?: number;
  borderRadiusPx?: number;
  boxShadow?: string;
}

export interface OverlaySizeConstraints {
  minWidth: number;
  maxWidth: number;
  minHeight: number;
  maxHeight: number;
}

export interface OverlaySkinModLayoutPreset {
  width: number;
  height: number;
}

export interface OverlaySkinModLayout {
  defaultMode?: OverlayLayoutMode;
  allowCustomSize?: boolean;
  paddingPx?: number;
  queueRatio?: number;
  vertical?: OverlaySkinModLayoutPreset;
  horizontal?: OverlaySkinModLayoutPreset;
  limits?: {
    vertical?: Partial<OverlaySizeConstraints>;
    horizontal?: Partial<OverlaySizeConstraints>;
  };
}

export interface OverlaySkinMod {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  baseLayout: BuiltinOverlaySkin;
  previewSwatch: string;
  tokens: OverlaySkinModTokens;
  layout?: OverlaySkinModLayout;
  customCss?: string;
  sourceDir: 'builtin' | 'user';
}

export type ClientRole = 'console' | 'remote' | 'overlay' | 'request';

export type GuardLevel = 0 | 1 | 2 | 3; // 0: 普通观众, 3: 舰长, 2: 提督, 1: 总督

export interface SearchResultItem {
  sourceId: string;
  extraId?: string;
  foliaSongRef?: string;
  foliaProvider?: string;
  bvid?: string;
  cid?: number;
  source: MediaSource;
  mediaKind: MediaKind;
  title: string;
  artist: string;
  album?: string;
  coverUrl: string;
  durationSec: number;
  isVip?: boolean;
  playCount?: number;
  directUrl?: string;
  embedUrl?: string;
  versionTag?: TrackVersionTag;
  mergedSources?: MediaSource[];
  alternateCandidates?: SearchResultItem[];
  retiredSource?: boolean;
}

export interface MediaTrack {
  id: string; // Unique queue item id
  sourceId: string; // NetEase song id, QQ songmid, legacy Kugou hash, BV id, au id, Folia id, or URL
  extraId?: string; // Optional secondary id (e.g. QQ albumMid, Folia provider)
  foliaSongRef?: string; // Folia Stage canonical cross-provider reference, e.g. "netease:123456"
  foliaProvider?: string; // Folia Stage provider identifier, e.g. "netease"
  matchedFoliaSongRef?: string; // Actual Folia reference matched at playback time for non-Folia tracks
  matchedFoliaProvider?: string;
  matchedFoliaTitle?: string;
  bvid?: string;
  cid?: number;
  source: MediaSource;
  mediaKind: MediaKind;
  title: string;
  artist: string;
  album?: string;
  coverUrl: string;
  durationSec: number;
  requesterName: string;
  requesterUid?: string;
  guardLevel?: GuardLevel;
  pinned?: boolean;
  isVipFallback?: boolean;
  fallbackNote?: string;
  addedAt: number;
  directUrl?: string;
  embedUrl?: string;
  isIdleTrack?: boolean;
  retiredSource?: boolean;
  unknownSource?: boolean;
  originalSource?: string;
  versionTag?: TrackVersionTag;
  alternateCandidates?: SearchResultItem[];
}

export interface FailedTrackRecord {
  id: string;
  trackId: string;
  title: string;
  artist: string;
  source: MediaSource;
  sourceId: string;
  requesterName: string;
  engine: 'local' | 'folia';
  reason: string;
  errorCode?: string;
  timestamp: number;
  track: MediaTrack;
}

export type FoliaConnectionState =
  | 'disabled'
  | 'waiting'
  | 'checking'
  | 'connected'
  | 'auth_failed'
  | 'unavailable'
  | 'reconnecting';

export type FoliaPlayerState = 'IDLE' | 'PLAYING' | 'PAUSED';

export interface FoliaControlCapabilities {
  play?: boolean;
  pause?: boolean;
  resume?: boolean;
  seek?: boolean;
  previous?: boolean;
  next?: boolean;
}

export interface PlaybackState {
  currentTrack: MediaTrack | null;
  isPlaying: boolean;
  positionSec: number;
  updatedAt: number;
  volume: number; // 0 - 1
  muted: boolean;
  preferVideoMode: boolean; // Play Bilibili video viewport when available
  resolvedStreamUrl?: string;
  resolvedMediaKind?: MediaKind;
  resolvedEmbedUrl?: string;
  streamWarning?: string;
  playbackEngine?: 'local' | 'folia';
  externalPlaybackStarted?: boolean;
  foliaConfirmationState?: 'idle' | 'awaiting' | 'confirmed' | 'unconfirmed' | 'detached';
  playbackError?: string;
  foliaPlayerState?: FoliaPlayerState;
  foliaPlaybackContext?: string;
  foliaSampledAtMs?: number;
  foliaDurationSec?: number;
  foliaControlCapabilities?: FoliaControlCapabilities;
}

export interface LocalPlaybackPolicy {
  enableFailover: boolean;
  skipWhenAllFailed: boolean;
  resolveTimeoutSec: number;
  maxFailoverAttempts: number;
}

export interface RequestRuleConfig {
  commandPrefix: string; // e.g. "点歌"
  skipCommand: string; // e.g. "切歌"
  withdrawCommand: string; // e.g. "撤回"
  pinCommand: string; // e.g. "置顶"
  defaultSource: SearchSourceFilter;
  enabledSources: ConfigurableMediaSource[];
  enabledLocalSources: LocalPlatformSource[];
  sourcePriority: LocalPlatformSource[];
  bilibiliSourceMode: BilibiliSourceMode;
  mergeSearchResults: boolean;
  preferOriginalVersion: boolean;
  localPlaybackPolicy: LocalPlaybackPolicy;
  autoVipFallback: boolean; // Kept in sync with localPlaybackPolicy.enableFailover for backwards compatibility
  allowAudienceWebRequest: boolean; // Legacy field kept false in desktop-only mode
  allowVideoRequests: boolean; // Allow audience to request BV/AV video tracks
  maxQueueSize: number;
  maxPerUser: number;
  userCooldownSec: number;
  maxDurationSec: number;
  guardPriority: boolean; // 舰长/提督/总督自动插队或更高额度
  guardMaxPerUser: number;
  giftPinThresholdCoin: number; // Gift value (in CNY yuan) to auto-pin user's latest song
  blacklistKeywords: string[];
  allowRequesterSkip: boolean;
  idleAutoPlay: boolean;
  danmakuKeywordFilterOnly: boolean; // Only capture danmaku containing command/custom keywords
  danmakuCaptureKeywords: string[]; // Extra keywords to capture in addition to command keywords
}

export type AccountVerificationStatus = 'verified' | 'pending' | 'invalid';

export interface AccountProfile {
  loggedIn: boolean;
  uid?: string;
  nickname?: string;
  avatarUrl?: string;
  vipLabel?: string;
  updatedAt?: number;
  verificationStatus?: AccountVerificationStatus;
  verificationMessage?: string;
}

export interface FoliaBridgeStatus {
  enabled: boolean;
  connected: boolean;
  connectionState?: FoliaConnectionState;
  wsConnected?: boolean;
  baseUrl: string;
  hasToken: boolean;
  takeoverMode: boolean; // Single-output playback takeover: when true, ONLY Folia outputs audio
  syncPlaybackToFolia: boolean; // Legacy field kept false to guarantee no dual-output
  autoConnectOnStartup: boolean;
  autoReconnect: boolean;
  allowDanmakuControl: boolean;
  upgradeNotice?: string;
  statusMessage?: string;
  currentFoliaTitle?: string;
  currentPositionSec?: number;
  currentDurationSec?: number;
  playerState?: FoliaPlayerState;
  playbackContext?: string;
  controlCapabilities?: FoliaControlCapabilities;
  lastErrorCode?: string;
  lastCheckedAt?: number;
}

export interface LiveBridgeStatus {
  bilibiliRoomId: string;
  connected: boolean;
  roomTitle?: string;
  anchorName?: string;
  anchorUid?: string;
  onlineCount?: number;
  statusMessage?: string;
  lastConnectedAt?: number;
}

export interface DanmakuEventItem {
  id: string;
  type: 'danmaku' | 'gift' | 'system' | 'command';
  username: string;
  uid?: string;
  guardLevel?: GuardLevel;
  content: string;
  resultNote?: string;
  accepted?: boolean;
  timestamp: number;
}

export interface ConnectedDevice {
  clientId: string;
  role: ClientRole;
  label: string;
  connectedAt: number;
}

export interface OverlayConfig {
  skin: OverlaySkin;
  layoutMode?: OverlayLayoutMode;
  customSizeEnabled?: boolean;
  customWidth?: number;
  customHeight?: number;
  showCover: boolean;
  showRequester: boolean;
  showUpcoming: boolean;
  upcomingCount: number;
  accentColor: string;
  fontScale: number;
  showVideoInOverlay: boolean;
}

export interface RoomState {
  roomCode: string;
  roomName: string;
  hasHostPasscode: boolean;
  identityBound: boolean;
  obsOverlayCount: number;
  playback: PlaybackState;
  queue: MediaTrack[];
  history: MediaTrack[];
  idlePlaylist: MediaTrack[];
  failedTracks: FailedTrackRecord[];
  rules: RequestRuleConfig;
  overlay: OverlayConfig;
  accounts: {
    bilibili: AccountProfile;
    netease: AccountProfile;
    qqmusic: AccountProfile;
    kugou?: AccountProfile;
  };
  foliaBridge: FoliaBridgeStatus;
  liveBridge: LiveBridgeStatus;
  danmakuLog: DanmakuEventItem[];
  devices: ConnectedDevice[];
  storageHealth?: {
    roomsLoadError?: string;
    vaultLoadError?: string;
    saveBlocked?: boolean;
  };
}

export interface PortableFoliaPreferences {
  baseUrl?: string;
  enabled?: boolean;
  takeoverMode?: boolean;
  autoConnectOnStartup?: boolean;
  autoReconnect?: boolean;
  allowDanmakuControl?: boolean;
}

export interface PortableRoomConfig {
  schemaVersion: 1 | 2;
  exportedAt: string;
  roomName?: string;
  bilibiliRoomId?: string;
  rules?: Partial<RequestRuleConfig>;
  overlay?: Partial<OverlayConfig>;
  idlePlaylist?: MediaTrack[];
  foliaPreferences?: PortableFoliaPreferences;
  playbackPreferences?: {
    volume?: number;
    preferVideoMode?: boolean;
  };
}

export interface PortableImportPreview {
  valid: boolean;
  schemaVersion: 1 | 2 | 'unknown';
  sectionsToOverwrite: string[];
  warnings: string[];
  errors: string[];
  idleTrackCount: number;
  retiredKugouCount: number;
}

export interface IdlePlaylistImportResult {
  state: RoomState;
  playlistName: string;
  platformLabel: string;
  totalCount: number;
  fetchedCount: number;
  addedCount: number;
  skippedDuplicates: number;
  truncatedCount: number;
}

export interface WsServerMessage {
  type:
    | 'room:state'
    | 'playback:update'
    | 'queue:update'
    | 'danmaku:event'
    | 'devices:update'
    | 'toast';
  payload: unknown;
}
