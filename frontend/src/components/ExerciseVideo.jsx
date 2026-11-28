// Phase 2-1: one player for an exercise's demo link — a YouTube or Vimeo page
// (embedded) or a direct video file (<video>). The links are checked when an
// admin saves them (backend/src/utils/videoLink.js).
import './ExerciseVideo.css';

function youtubeId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\./, '');
    if (host === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.pathname === '/watch') return u.searchParams.get('v');
      const m = u.pathname.match(/^\/(embed|shorts|live)\/([^/?#]+)/);
      return m ? m[2] : null;
    }
  } catch { /* not a URL */ }
  return null;
}

function vimeoId(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)vimeo\.com$/.test(u.hostname)) return null;
    const m = u.pathname.match(/(\d{5,})/);
    return m ? m[1] : null;
  } catch { return null; }
}

export default function ExerciseVideo({ src, title = 'Exercise demo', className = '' }) {
  if (!src) return null;
  const yt = youtubeId(src);
  const vm = !yt && vimeoId(src);
  if (yt || vm) {
    const embed = yt
      ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(yt)}?rel=0&playsinline=1`
      : `https://player.vimeo.com/video/${vm}`;
    return (
      <div className={`exercise-video exercise-video-embed ${className}`}>
        <iframe
          src={embed}
          title={title}
          allow="encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
          loading="lazy"
          referrerPolicy="strict-origin-when-cross-origin"
        />
      </div>
    );
  }
  return (
    <div className={`exercise-video ${className}`}>
      <video src={src} controls playsInline preload="metadata" aria-label={title} />
    </div>
  );
}
