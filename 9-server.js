'use strict';

/**
 * Houda for Download — server
 *
 * GET  /api/health          السيرفر و yt-dlp و ffmpeg شغالين ولا لأ
 * GET  /api/info?url=...    الجودات والصيغ الحقيقية المتاحة للينك
 * POST /api/jobs            ابدأ تجهيز ملف  { url, kind, height, container, title }
 * GET  /api/jobs/:id        حالة التجهيز (working | ready | error)
 * GET  /api/jobs/:id/file   نزّل الملف الجاهز
 *
 * كل التحميل بيتم بـ yt-dlp على السيرفر، والتجميع واستخراج الصوت بـ ffmpeg.
 */

const express = require('express');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const FFMPEG_DIR = process.env.FFMPEG_DIR || '';              // مجلد ffmpeg لو مش على PATH
const MAX_DURATION = Number(process.env.MAX_DURATION_SECONDS || 3600);
const MAX_MB = Number(process.env.MAX_FILESIZE_MB || 400);
const INFO_TIMEOUT_MS = Number(process.env.INFO_TIMEOUT_MS || 30000);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 300000);
const RECODE_MAX_SECONDS = Number(process.env.RECODE_MAX_SECONDS || 900);
const INFO_LIMIT = Number(process.env.INFO_LIMIT_PER_10MIN || 40);
const JOB_LIMIT = Number(process.env.JOB_LIMIT_PER_10MIN || 8);
const MAX_PARALLEL = Number(process.env.MAX_PARALLEL_DOWNLOADS || 2);
const JOB_TTL_MS = 30 * 60 * 1000;

const QUALITIES = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];
const VIDEO_CONTAINERS = ['mp4', 'webm', 'mov'];
const AUDIO_CONTAINERS = ['mp3', 'm4a', 'wav'];
const MIME = {
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav'
};

const MSG = {
  bad_url: 'اللينك مش صح. حط لينك كامل يبدأ بـ http أو https.',
  private: 'الفيديو ده خاص أو محتاج تسجيل دخول، فالسيرفر مش قادر يوصله.',
  unsupported: 'الموقع ده مش مدعوم، أو اللينك مش لينك فيديو.',
  unavailable: 'الفيديو مش موجود أو اتحذف من المنصة.',
  blocked: 'المنصة رفضت الطلب من السيرفر (بتفتكره بوت). جرّب لينك تاني أو نزّله من جهازك.',
  too_long: 'الفيديو أطول من الحد المسموح (' + Math.round(MAX_DURATION / 60) + ' دقيقة).',
  too_large: 'الملف أكبر من الحد المسموح (' + MAX_MB + ' ميجا).',
  timeout: 'المنصة اتأخرت في الرد. جرّب تاني بعد شوية.',
  busy: 'الموقع مشغول دلوقتي. جرّب بعد دقيقة.',
  rate: 'عملت طلبات كتير في وقت قصير. استنى شوية وجرّب تاني.',
  format_unavailable: 'الجودة أو الصيغة دي مش متاحة للفيديو ده. اختار حاجة تانية.',
  ffmpeg: 'السيرفر محتاج ffmpeg عشان يجهز الصيغة دي، ومش متثبت عليه.',
  failed: 'حصلت مشكلة والسيرفر مش قادر يجهز الملف. جرّب لينك تاني.',
  not_found: 'مفيش ملف جاهز بالمعرف ده.'
};

const BASE = ['--ignore-config', '--no-warnings', '--no-playlist', '--no-progress',
  '--socket-timeout', '15', '--retries', '2'];

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8kb' }));

/* ------------------------------------------------------------------ helpers */

function fail(res, status, code) {
  return res.status(status).json({ ok: false, error: code, message: MSG[code] || MSG.failed });
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

const buckets = new Map();
function rateLimited(ip, limit) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now > b.reset) { b = { n: 0, reset: now + 10 * 60 * 1000 }; buckets.set(ip, b); }
  b.n += 1;
  return b.n > limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
}, 60 * 1000).unref();

/** منع السيرفر إنه يروح على عناوين داخلية (SSRF) */
function safeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null;
  if (host.startsWith('[')) return null;                       // IPv6 حرفي
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const p = host.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return null;
    if (p[0] === 169 && p[1] === 254) return null;
    if (p[0] === 192 && p[1] === 168) return null;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return null;
  }
  return u;
}

function mapYtdlpError(stderr) {
  const t = String(stderr || '').toLowerCase();
  if (/sign in to confirm|not a bot|confirm you.re not a bot/.test(t)) return 'blocked';
  if (/private video|this video is private|login required|logged-in|requires authentication|use --cookies|members-only/.test(t)) return 'private';
  if (/unsupported url|no suitable inf(o)?extractor|is not a valid url/.test(t)) return 'unsupported';
  if (/video unavailable|has been removed|does not exist|no longer available|removed by the uploader/.test(t)) return 'unavailable';
  if (/larger than max-filesize|file is larger/.test(t)) return 'too_large';
  if (/requested format is not available/.test(t)) return 'format_unavailable';
  if (/ffmpeg/.test(t)) return 'ffmpeg';
  return 'failed';
}

function runYtdlp(args, timeoutMs) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    if (FFMPEG_DIR) env.PATH = FFMPEG_DIR + path.delimiter + (env.PATH || '');
    let child;
    try {
      child = spawn(YTDLP, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: String(e), timedOut: false });
    }
    let out = '', errText = '', timedOut = false, done = false;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, stdout: out, stderr: errText, timedOut }); } };
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; if (out.length > 8e6) child.kill('SIGKILL'); });
    child.stderr.on('data', (d) => { errText += d; if (errText.length > 200000) errText = errText.slice(-200000); });
    child.on('error', (e) => { errText += String(e); finish(-1); });
    child.on('close', (code) => finish(code));
  });
}

function hasFfmpeg() {
  return new Promise((resolve) => {
    const bin = FFMPEG_DIR ? path.join(FFMPEG_DIR, 'ffmpeg') : 'ffmpeg';
    let c;
    try { c = spawn(bin, ['-version'], { stdio: 'ignore' }); } catch { return resolve(false); }
    c.on('error', () => resolve(false));
    c.on('close', (code) => resolve(code === 0));
  });
}

/* --------------------------------------------------------------------- info */

async function fetchInfo(rawUrl) {
  const r = await runYtdlp([...BASE, '-J', rawUrl], INFO_TIMEOUT_MS);
  if (r.timedOut) return { error: 'timeout' };
  if (r.code !== 0) return { error: mapYtdlpError(r.stderr) };

  const at = r.stdout.indexOf('{');
  if (at < 0) return { error: 'unsupported' };
  let j;
  try { j = JSON.parse(r.stdout.slice(at)); } catch { return { error: 'unsupported' }; }
  if (j && Array.isArray(j.entries)) j = j.entries.find((e) => e && e.formats) || j.entries[0];
  if (!j || !Array.isArray(j.formats)) return { error: 'unsupported' };

  const duration = Math.round(Number(j.duration || 0));
  if (duration && duration > MAX_DURATION) return { error: 'too_long' };

  const formats = j.formats.filter(Boolean);
  const videos = formats.filter((f) => (f.vcodec && f.vcodec !== 'none') || (f.video_ext && f.video_ext !== 'none'));
  const hasAudio = formats.some((f) => f.acodec && f.acodec !== 'none');
  const canRecode = duration > 0 && duration <= RECODE_MAX_SECONDS;

  const qualities = [];
  for (const q of QUALITIES) {
    // استثني الجودات اللي حجمها أكبر من الحد، عشان الزرار ما يوعدش بحاجة السيرفر هيرفضها
    const cap = MAX_MB * 1024 * 1024;
    const near = videos.filter((v) => v.height >= q * 0.85 && v.height <= q * 1.05 && !((v.filesize || v.filesize_approx || 0) > cap));
    if (!near.length) continue;
    const exts = new Set(near.map((v) => v.ext));
    const containers = [];
    if (exts.has('mp4')) containers.push('mp4', 'mov');
    if (exts.has('webm')) containers.push('webm');
    if (containers.indexOf('mp4') === -1 && canRecode) containers.push('mp4');   // تحويل
    const sizes = near.map((v) => v.filesize || v.filesize_approx || 0).filter(Boolean);
    qualities.push({
      height: q,
      label: q + 'p',
      containers: containers,
      approxSize: sizes.length ? Math.max.apply(null, sizes) : null
    });
  }
  if (!qualities.length && videos.length) {
    const exts = new Set(videos.map((v) => v.ext));
    const containers = [];
    if (exts.has('mp4')) containers.push('mp4', 'mov');
    if (exts.has('webm')) containers.push('webm');
    if (containers.indexOf('mp4') === -1) containers.push('mp4');
    qualities.push({ height: 0, label: 'الأصلية', containers: containers, approxSize: null });
  }
  if (!qualities.length && !hasAudio) return { error: 'format_unavailable' };

  return {
    ok: true,
    title: j.title || 'فيديو',
    duration: duration,
    uploader: j.uploader || j.channel || j.creator || '',
    site: j.extractor_key || j.extractor || '',
    thumbnail: j.thumbnail || '',
    webpage_url: j.webpage_url || rawUrl,
    qualities: qualities,
    audio: hasAudio ? AUDIO_CONTAINERS.slice() : [],
    limits: { maxDurationSeconds: MAX_DURATION, maxFilesizeMB: MAX_MB }
  };
}

/* --------------------------------------------------------------------- jobs */

const jobs = new Map();
let active = 0;

function makeFilename(title, ext) {
  const clean = String(title || 'houda-video')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'houda-video';
  return 'Houda - ' + clean + '.' + ext;
}

async function cleanupJob(job) {
  try { await fsp.rm(job.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function prepare(job, target) {
  const outTpl = path.join(job.dir, '%(title).60s.%(ext)s');
  const common = ['--max-filesize', MAX_MB + 'M', '--match-filter', 'duration <=? ' + MAX_DURATION];
  let args;

  if (job.kind === 'audio') {
    // الصوت: خد أصغر فورمات فيه صوت (ba لو موجود، وإلا فيديو صغير) بدل ما تنزّل الأصل كامل
    args = [...BASE, ...common, '-f', 'ba/bv*[height<=480]/b[height<=480]/b', '-x',
      '--audio-format', job.container, '--audio-quality', '0', '-o', outTpl, target.href];
  } else {
    const cap = job.height > 0 ? '[height<=' + job.height + ']' : '';
    const fmt = job.container === 'webm'
      ? 'bv*[ext=webm]' + cap + '+ba[ext=webm]/b[ext=webm]' + cap + '/bv*' + cap + '+ba/b' + cap + '/b'
      : 'bv*[ext=mp4]' + cap + '+ba[ext=m4a]/b[ext=mp4]' + cap + '/bv*' + cap + '+ba/b' + cap + '/b';
    args = [...BASE, ...common, '-f', fmt, '--merge-output-format', job.container, '-o', outTpl];
    if (job.container === 'mp4') args.push('--recode-video', 'mp4');   // لو المصدر مش mp4
    args.push(target.href);
  }

  const r = await runYtdlp(args, DOWNLOAD_TIMEOUT_MS);
  if (r.timedOut) { job.status = 'error'; job.error = 'timeout'; await cleanupJob(job); return; }
  if (r.code !== 0) { job.status = 'error'; job.error = mapYtdlpError(r.stderr); await cleanupJob(job); return; }

  let files = [];
  try { files = await fsp.readdir(job.dir); } catch { /* ignore */ }
  let best = null, size = 0, fallback = null, fallbackSize = 0;
  for (const f of files) {
    if (f.endsWith('.part') || f.endsWith('.ytdl')) continue;
    const st = await fsp.stat(path.join(job.dir, f)).catch(() => null);
    if (!st) continue;
    if (path.extname(f).slice(1).toLowerCase() === job.container && st.size > size) { size = st.size; best = f; }
    if (st.size > fallbackSize) { fallbackSize = st.size; fallback = f; }
  }
  if (!best) { best = fallback; size = fallbackSize; }
  if (!best) { job.status = 'error'; job.error = 'failed'; await cleanupJob(job); return; }
  if (size > MAX_MB * 1024 * 1024 * 1.3) { job.status = 'error'; job.error = 'too_large'; await cleanupJob(job); return; }

  job.file = path.join(job.dir, best);
  job.size = size;
  job.ext = path.extname(best).slice(1).toLowerCase() || 'bin';
  job.filename = makeFilename(job.title, job.ext);
  job.status = 'ready';
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) { jobs.delete(id); cleanupJob(job).catch(() => {}); }
  }
}, 5 * 60 * 1000).unref();

/* ------------------------------------------------------------------- routes */

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.get('/api/health', async (req, res) => {
  const y = await runYtdlp(['--version'], 10000);
  res.json({
    ok: true,
    ytdlp: y.code === 0 ? String(y.stdout).trim().split('\n').pop() : null,
    ffmpeg: await hasFfmpeg(),
    limits: { maxDurationSeconds: MAX_DURATION, maxFilesizeMB: MAX_MB, maxParallel: MAX_PARALLEL }
  });
});

app.get('/api/info', async (req, res) => {
  const ip = clientIp(req);
  if (rateLimited(ip, INFO_LIMIT)) return fail(res, 429, 'rate');
  const target = safeUrl(String(req.query.url || ''));
  if (!target) return fail(res, 400, 'bad_url');
  const info = await fetchInfo(target.href);
  if (info.error) return fail(res, 422, info.error);
  res.json(info);
});

app.post('/api/jobs', async (req, res) => {
  const ip = clientIp(req);
  if (rateLimited(ip, JOB_LIMIT)) return fail(res, 429, 'rate');
  const body = req.body || {};
  const target = safeUrl(String(body.url || ''));
  if (!target) return fail(res, 400, 'bad_url');

  const kind = body.kind === 'audio' ? 'audio' : 'video';
  const container = String(body.container || '').toLowerCase();
  if (kind === 'audio' ? AUDIO_CONTAINERS.indexOf(container) === -1 : VIDEO_CONTAINERS.indexOf(container) === -1) {
    return fail(res, 400, 'format_unavailable');
  }
  const rawH = Math.round(Number(body.height) || 0);
  const height = rawH > 0 ? Math.min(4320, Math.max(144, rawH)) : 0;
  if (active >= MAX_PARALLEL) return fail(res, 503, 'busy');

  const id = crypto.randomBytes(9).toString('hex');
  let dir;
  try { dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'houda-')); }
  catch { return fail(res, 500, 'failed'); }

  const job = {
    id, status: 'working', dir, kind, container, height,
    title: String(body.title || '').slice(0, 120),
    createdAt: Date.now(), file: null, size: 0, error: null, ext: null, filename: null
  };
  jobs.set(id, job);
  active += 1;
  res.status(202).json({ ok: true, id: id });

  prepare(job, target)
    .catch((e) => { job.status = 'error'; job.error = 'failed'; console.error('[job ' + id + ']', e && e.message); })
    .finally(() => { active -= 1; });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return fail(res, 404, 'not_found');
  res.json({
    ok: true,
    id: job.id,
    status: job.status,
    error: job.error,
    message: job.error ? (MSG[job.error] || MSG.failed) : null,
    size: job.size || 0,
    filename: job.filename || null
  });
});

app.get('/api/jobs/:id/file', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'ready' || !job.file) return fail(res, 404, 'not_found');
  const ascii = job.filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', MIME[job.ext] || 'application/octet-stream');
  res.setHeader('Content-Length', job.size);
  res.setHeader('Content-Disposition',
    'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(job.filename));
  const stream = fs.createReadStream(job.file);
  let cleaned = false;
  const done = () => {
    if (cleaned) return;
    cleaned = true;
    jobs.delete(job.id);
    cleanupJob(job).catch((e) => console.error('[cleanup ' + job.id + ']', e && e.message));
  };
  stream.on('error', () => { if (!res.headersSent) fail(res, 500, 'failed'); else res.destroy(); done(); });
  stream.on('close', done);
  res.on('close', done);
  res.on('finish', done);
  stream.pipe(res);
});

app.use('/api', (req, res) => fail(res, 404, 'not_found'));

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log('Houda for Download شغال على http://localhost:' + PORT);
  console.log('yt-dlp: ' + YTDLP + (FFMPEG_DIR ? ' | ffmpeg dir: ' + FFMPEG_DIR : ''));
});

function shutdown() {
  for (const job of jobs.values()) cleanupJob(job).catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
