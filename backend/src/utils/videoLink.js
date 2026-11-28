// Exercise video links (Phase 2-1): an admin pastes a link; we store the URL.
// Allowed: http(s) only, and a plausible video — a YouTube or Vimeo page, or
// a direct video file (.mp4, .webm, .mov, .m4v, .ogv / .ogg).
const VIDEO_FILE_RE = /\.(mp4|webm|mov|m4v|ogv|ogg)$/i;

function youtubeId(u) {
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtu.be') return u.pathname.slice(1).split('/')[0] || '';
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') return u.searchParams.get('v') || '';
    const m = u.pathname.match(/^\/(embed|shorts|live)\/([^/?#]+)/);
    return m ? m[2] : '';
  }
  return null;   // not a YouTube address ('' = YouTube without a video id)
}

/** { value } with the trimmed URL, or { error } with a clear message. Blank → { value: null }. */
function checkVideoLink(raw, field = 'video link') {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return { value: null };
  if (typeof raw !== 'string') return { error: `${field} must be a link` };
  const text = raw.trim();
  if (text.length > 2000) return { error: `${field} is too long` };
  let u;
  try { u = new URL(text); } catch (_) { return { error: `${field} must be a full link starting with https:// (for example a YouTube link)` }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: `${field} must start with http:// or https://` };
  if (u.username || u.password) return { error: `${field} must not contain a user name or password` };
  const yt = youtubeId(u);
  if (yt !== null) {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(yt)) return { error: `${field} looks like a YouTube link but has no video id` };
    return { value: text, kind: 'youtube', youtube_id: yt };
  }
  const host = u.hostname.replace(/^www\./, '');
  if ((host === 'vimeo.com' || host === 'player.vimeo.com') && /\d{5,}/.test(u.pathname)) return { value: text, kind: 'vimeo' };
  if (VIDEO_FILE_RE.test(u.pathname)) return { value: text, kind: 'file' };
  return { error: `${field} is not a video link: use a YouTube or Vimeo link, or a direct video file (.mp4, .webm, .mov)` };
}

module.exports = { checkVideoLink, youtubeId, VIDEO_FILE_RE };
