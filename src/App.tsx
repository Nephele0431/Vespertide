import { useEffect, useState } from 'react';
import { ObsOverlayView } from './components/ObsOverlayView';
import { StudioConsole } from './components/StudioConsole';
import type { OverlayLayoutMode, OverlaySkin } from './types';

const PRIVATE_ROOM_STORAGE_KEY = 'syncbeat_private_room_id';

function generatePrivateRoomCode(): string {
  const bytes = new Uint8Array(6);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  return `PRIV-${hex}`;
}

function getOrCreateConsoleRoomCode(): string {
  try {
    const saved = (window.localStorage.getItem(PRIVATE_ROOM_STORAGE_KEY) || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '');
    if (saved.length >= 6 && saved.length <= 32 && saved !== 'STUDIO-01') {
      return saved;
    }
  } catch {
    // ignore storage access errors in restricted iframes
  }
  const fresh = generatePrivateRoomCode();
  try {
    window.localStorage.setItem(PRIVATE_ROOM_STORAGE_KEY, fresh);
  } catch {
    // ignore storage errors
  }
  return fresh;
}

function readUrlContext(): {
  mode: 'console' | 'overlay' | 'retired';
  retiredKind?: 'remote' | 'request';
  roomCode: string;
  skin?: OverlaySkin;
  layout?: OverlayLayoutMode;
  width?: number;
  height?: number;
} {
  const params = new URLSearchParams(window.location.search);
  const rawMode = (params.get('mode') || '').trim().toLowerCase();

  let mode: 'console' | 'overlay' | 'retired' = 'console';
  let retiredKind: 'remote' | 'request' | undefined;
  if (rawMode === 'overlay') {
    mode = 'overlay';
  } else if (rawMode === 'remote' || rawMode === 'request') {
    mode = 'retired';
    retiredKind = rawMode;
  }

  const rawRoom = (params.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  let roomCode: string;
  if (rawRoom.length >= 3 && rawRoom.length <= 32) {
    roomCode = rawRoom;
  } else if (mode === 'console') {
    roomCode = getOrCreateConsoleRoomCode();
  } else {
    roomCode = 'STUDIO-01';
  }

  const rawSkin = (params.get('skin') || '').trim();
  const skin: OverlaySkin | undefined = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,47}$/.test(rawSkin)
    ? rawSkin
    : undefined;

  const rawLayout = (params.get('layout') || '').trim();
  const layout: OverlayLayoutMode | undefined =
    rawLayout === 'vertical' || rawLayout === 'horizontal' ? rawLayout : undefined;

  const parsedW = Number(params.get('w'));
  const parsedH = Number(params.get('h'));
  const width = Number.isFinite(parsedW) && parsedW > 0 ? Math.round(parsedW) : undefined;
  const height = Number.isFinite(parsedH) && parsedH > 0 ? Math.round(parsedH) : undefined;

  return { mode, retiredKind, roomCode, skin, layout, width, height };
}

function RetiredEntryNotice({ kind }: { kind?: 'remote' | 'request' }) {
  const title = kind === 'remote' ? '副屏遥控入口已下线' : '观众网页点歌入口已下线';
  const desc =
    kind === 'remote'
      ? 'Vespertide 桌面版已聚焦本机主控体验，不再提供跨设备副屏遥控页面。请直接在本机桌面主控台进行播控与队列管理。'
      : 'Vespertide 桌面版已停止提供观众网页自助点歌入口。观众请直接在 B站直播间发送点歌弹幕参与点歌。';

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-6">
      <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-3 shadow-xs">
        <div className="flex items-center gap-2.5">
          <img
            src="/app-icon.png"
            alt="Vespertide"
            referrerPolicy="no-referrer"
            className="w-7 h-7 rounded-md object-cover shrink-0"
          />
          <span className="text-sm font-semibold">Vespertide 桌面版</span>
        </div>
        <h1 className="text-base font-semibold text-slate-900 dark:text-slate-100">{title}</h1>
        <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">{desc}</p>
        <p className="text-[11px] text-slate-400 dark:text-slate-500 pt-1">
          OBS 透明组件（mode=overlay）不受影响，原有浏览器源链接可继续正常使用。
        </p>
      </div>
    </div>
  );
}

export default function App() {
  const [urlCtx, setUrlCtx] = useState(() => readUrlContext());
  // Keep host tokens strictly in React memory (never persisted to localStorage/sessionStorage)
  const [hostTokensByRoom, setHostTokensByRoom] = useState<Record<string, string>>({});
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('syncbeat-theme');
      if (saved === 'dark') return true;
      if (saved === 'light') return false;
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      window.localStorage.setItem('syncbeat-theme', darkMode ? 'dark' : 'light');
    } catch {
      // ignore storage errors in restricted iframes
    }
  }, [darkMode]);

  useEffect(() => {
    const onPopState = () => setUrlCtx(readUrlContext());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Automatically resume the last active workspace so restarting the app stays in the original workspace.
  useEffect(() => {
    if (urlCtx.mode !== 'console') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('room')) return;
    if (urlCtx.roomCode.startsWith('BL-')) return;

    let cancelled = false;
    fetch('/api/rooms/last-active', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { roomCode?: string | null; authenticated?: boolean } | null) => {
        if (cancelled || !data?.roomCode) return;
        const nextCode = data.roomCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
        if (nextCode.length < 3 || nextCode === urlCtx.roomCode) return;
        try {
          if (nextCode !== 'STUDIO-01') {
            window.localStorage.setItem(PRIVATE_ROOM_STORAGE_KEY, nextCode);
          }
        } catch {
          // ignore storage errors
        }
        setUrlCtx((prev) => ({ ...prev, roomCode: nextCode }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [urlCtx.mode, urlCtx.roomCode]);

  const handleSwitchRoom = (rawCode: string, nextHostToken?: string) => {
    const cleaned = rawCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (cleaned.length < 3) return;
    if (nextHostToken) {
      setHostTokensByRoom((prev) => ({ ...prev, [cleaned]: nextHostToken }));
    }
    try {
      if (cleaned !== 'STUDIO-01') {
        window.localStorage.setItem(PRIVATE_ROOM_STORAGE_KEY, cleaned);
      }
    } catch {
      // ignore storage errors
    }
    const url = new URL(window.location.href);
    url.searchParams.set('room', cleaned);
    window.history.pushState({}, '', url.toString());
    setUrlCtx((prev) => ({ ...prev, roomCode: cleaned }));
  };

  if (urlCtx.mode === 'overlay') {
    return (
      <ObsOverlayView
        roomCode={urlCtx.roomCode}
        skinParam={urlCtx.skin}
        layoutParam={urlCtx.layout}
        widthParam={urlCtx.width}
        heightParam={urlCtx.height}
      />
    );
  }

  if (urlCtx.mode === 'retired') {
    return <RetiredEntryNotice kind={urlCtx.retiredKind} />;
  }

  return (
    <StudioConsole
      roomCode={urlCtx.roomCode}
      initialHostToken={hostTokensByRoom[urlCtx.roomCode]}
      onSwitchRoom={handleSwitchRoom}
      darkMode={darkMode}
      onToggleDarkMode={() => setDarkMode((d) => !d)}
    />
  );
}
