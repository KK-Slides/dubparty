const TYPES = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
  json: 'application/json', vtt: 'text/vtt; charset=utf-8', srt: 'text/plain; charset=utf-8',
};
export function mimeFor(key) {
  const ext = String(key).split('.').pop().toLowerCase();
  return TYPES[ext] || 'application/octet-stream';
}
