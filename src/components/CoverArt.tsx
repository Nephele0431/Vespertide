import { Disc3, Music2, Video } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { MediaSource } from '../types';
import { isSafeMediaHref } from '../utils/format';

interface CoverArtProps {
  src?: string;
  alt: string;
  source?: MediaSource;
  className?: string;
  roundedClass?: string;
  spinning?: boolean;
}

export function CoverArt({
  src,
  alt,
  source,
  className = 'w-12 h-12',
  roundedClass = 'rounded-lg',
  spinning = false,
}: CoverArtProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const validSrc = isSafeMediaHref(src) && !failed ? src : '';

  const fallbackGradient =
    source === 'bilibili_video' || source === 'bilibili_audio'
      ? 'from-sky-900 via-slate-800 to-slate-900 text-sky-300'
      : source === 'netease'
        ? 'from-rose-950 via-slate-900 to-slate-950 text-rose-300'
        : source === 'qqmusic'
          ? 'from-emerald-950 via-slate-900 to-slate-950 text-emerald-300'
          : source === 'kugou'
            ? 'from-blue-950 via-slate-900 to-slate-950 text-blue-300'
            : source === 'folia'
              ? 'from-violet-950 via-slate-900 to-slate-950 text-violet-300'
              : 'from-slate-800 via-slate-900 to-slate-950 text-slate-300';

  if (!validSrc) {
    return (
      <div
        className={`${className} ${roundedClass} bg-gradient-to-br ${fallbackGradient} flex items-center justify-center shrink-0 border border-slate-200/20 dark:border-slate-700/60 overflow-hidden select-none ${spinning ? 'animate-vinyl-spin' : ''}`}
        aria-label={alt}
      >
        {source === 'bilibili_video' ? (
          <Video className="w-5 h-5 opacity-80" />
        ) : spinning ? (
          <Disc3 className="w-6 h-6 opacity-80" />
        ) : (
          <Music2 className="w-5 h-5 opacity-80" />
        )}
      </div>
    );
  }

  return (
    <img
      src={validSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`${className} ${roundedClass} object-cover shrink-0 bg-slate-200 dark:bg-slate-800 ${spinning ? 'animate-vinyl-spin' : ''}`}
    />
  );
}
