/* server.js — Hwaseon Image Host (Persistent Disk /data)
 * - Express + Session(FileStore@/data/sessions)
 * - Static: ./public
 * - Upload: diskStorage -> /data/uploads/<id>.<ext> (메모리 절약)
 * - Metadata: /data/images.json, /data/users.json (집계형 통계)
 * - Health: /healthz (200)
 * - Bind: 0.0.0.0 + PORT from env
 * - Migration: 기존 ips/visits/referers -> dailyCounts/topReferers로 1회 변환
 */

const express = require('express');
const path   = require('path');
const fs     = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const ExcelJS = require('exceljs');
const fetch = require('node-fetch');
try { require('dotenv').config(); } catch (_) {}

// 서버사이드 텍스트→PNG 렌더링
let canvasLib = null;
try {
  canvasLib = require('@napi-rs/canvas');
  const fontPath = path.join(__dirname, 'public', 'fonts', 'Pretendard-Medium.ttf');
  if (fs.existsSync(fontPath)) {
    canvasLib.GlobalFonts.registerFromPath(fontPath, 'Pretendard');
    console.log('[canvas] Pretendard font registered');
  }
} catch(e) {
  console.warn('[canvas] @napi-rs/canvas not available:', e.message);
}

// 처리 안 된 오류로 프로세스가 죽지 않게 — 로그만 남기고 계속(이미지 공개 주소 우선).
// listen 전에 난 치명 오류(포트 사용 중 등)는 종료한다.
let LISTENING = false;
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection] (프로세스 유지)', reason && reason.stack || reason);
});
process.on('uncaughtException', (err) => {
  if (!LISTENING) {
    console.error('[uncaughtException] listen 전 치명 오류 — 종료', err && err.stack || err);
    process.exit(1);
  }
  console.error('[uncaughtException] (프로세스 유지)', err && err.stack || err);
});

const app  = express();
const PORT = process.env.PORT || 3000;

// ---- 운영 상수 --------------------------------------------------------------
const DATA_DIR      = '/data';                     // Persistent Disk
const USERS_FILE    = path.join(DATA_DIR, 'users.json');
const IMAGES_FILE   = path.join(DATA_DIR, 'images.json');
const BLOG_LINKS_FILE = path.join(DATA_DIR, 'blog-links.json');  // 블로그 링크 저장 파일
const UPLOADS_DIR   = path.join(DATA_DIR, 'uploads');
const SESSIONS_DIR  = path.join(DATA_DIR, 'sessions');
const MAX_DAILY_TRAFFIC = 1500;                   // 이미지별 일일 제한
const MAX_REFERERS      = 100;                    // referer의 상한
const MAX_DAYS_KEEP     = 180;                    // 일자 집계 보존일수
const MAX_UPLOAD_MB     = 5;                      // 업로드 제한(MB)

const MAX_VISITORS = 300;          // 이미지별 IP×UA 엔트리 상한
const MAX_VISITS_PER_VISITOR = 10; // 각 방문자에 저장할 최근 시각 상한

// ---- 부팅 가드(디렉토리/파일) ----------------------------------------------
function ensureDir(p) { try { fs.mkdirSync(p, { recursive: true }); } catch(_){} }
// 읽기에 실패한 파일 — 원본을 지키기 위해 이번 실행 동안은 덮어쓰지 않는다(읽기 전용)
const READ_ONLY_FILES = new Set();
function loadJson(file, fallback) {
  if (!fs.existsSync(file)) {
    saveJson(file, fallback);
    return fallback;
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (!READ_ONLY_FILES.has(file)) {
      console.error(`[loadJson] ${file} 읽기/파싱 실패 — 원본을 덮어쓰지 않고 이번 실행 동안 읽기 전용으로 둠:`, e.message);
      READ_ONLY_FILES.add(file);
    }
    return fallback;
  }
}
// 원자적 쓰기(tmp → rename). 읽기 전용 파일은 쓰지 않는다.
function saveJson(file, data) {
  if (READ_ONLY_FILES.has(file)) {
    console.error(`[saveJson] ${file} 은 읽기 실패로 읽기 전용 — 저장하지 않음(원본 보존)`);
    return false;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    console.error('[saveJson]', file, e.message);
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

ensureDir(DATA_DIR);
ensureDir(UPLOADS_DIR);
ensureDir(SESSIONS_DIR);


// ---- 앱 기본 ---------------------------------------------------------------
app.set('trust proxy', 1);

const IS_PROD = process.env.NODE_ENV === 'production';

// 비밀값 읽기 — 운영(NODE_ENV=production)에서 환경변수가 없거나 예전 기본값(소스에 공개됨)이면
// [FATAL] 로그를 남기되 서버는 계속 뜬다(이미지 공개 주소는 절대 멈추면 안 된다).
//  - SESSION_SECRET → 임시 무작위 값 (재시작마다 전원 재로그인)
//  - ADMIN_PASSWORD → null = 관리자 계정 생성·동기화 안 함, 관리자 로그인 거부
// 개발 환경에서만 예전 기본값으로 실행. 단 ADMIN_PASSWORD 는 기본값이 없다 — 저장소가 공개라
// 비밀번호를 코드에 적지 않는다. 개발에서도 환경변수로 넣어야 관리자 로그인이 된다.
const LEGACY_DEFAULTS = {
  SESSION_SECRET: 'hwaseon-image-secret-key'
};
const SECRET_SOURCE = {}; // name → 'env' | 'missing'(운영, 대체값) | 'dev-default'
function readSecret(name) {
  const v = process.env[name];
  if (v && v !== LEGACY_DEFAULTS[name]) { SECRET_SOURCE[name] = 'env'; return v; }
  if (IS_PROD) {
    SECRET_SOURCE[name] = 'missing';
    const what = name === 'SESSION_SECRET' ? '임시 무작위 값으로 계속 실행(재시작마다 전원 재로그인)' : '관리자 로그인은 모두 거부';
    console.error(`[FATAL] ${name} 환경변수가 ${v ? '예전 기본값과 같습니다' : '없습니다'} — ${what}. Render 환경변수에 ${name} 을 넣고 다시 배포하세요.`);
    return name === 'SESSION_SECRET' ? crypto.randomBytes(32).toString('hex') : null;
  }
  SECRET_SOURCE[name] = 'dev-default';
  console.warn(`[WARN] ${name} 미설정 — ${LEGACY_DEFAULTS[name] ? '개발용 기본값 사용 중' : '이 값을 쓰는 인증은 모두 거부'}`);
  return v || LEGACY_DEFAULTS[name] || null;
}
const SESSION_SECRET = readSecret('SESSION_SECRET');
const SESSION_SECRET_IS_TEMP = SECRET_SOURCE.SESSION_SECRET === 'missing';

// ERP(hwaseon.com) iframe 임베드 허용 — HTML 화면 응답에만 붙인다.
// 이미지 응답(/image/:id 등)·API 응답에는 붙이지 않는다.
const FRAME_ANCESTORS_CSP = "frame-ancestors 'self' https://hwaseon.com https://www.hwaseon.com";
const HTML_PAGE_PATHS = new Set(['/', '/dashboard']);
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const p = req.path.toLowerCase().replace(/(.)\/+$/, '$1');
    if (HTML_PAGE_PATHS.has(p) || /^\/[^/]+\.html$/.test(p)) {
      res.setHeader('Content-Security-Policy', FRAME_ANCESTORS_CSP);
    }
  }
  next();
});

app.use(express.static('public'));
app.use(express.json());

// 핫링크 허용(CORS 오픈) — 필요시 도메인으로 제한
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods','GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Origin, X-Requested-With, Content-Type, Accept, Referer, User-Agent');
  res.setHeader('Access-Control-Max-Age','86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// 세션
app.use(session({
  // 쿠키 이름 변경: 예전 SameSite=Lax 쿠키(connect.sid)와 새 Partitioned 쿠키가 같은 이름으로 겹쳐
  // 예전 쿠키가 먼저 읽히는 일을 막는다 (배포 후 1회 재로그인)
  name: 'hws.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: new FileStore({
    path: SESSIONS_DIR,
    ttl: 24 * 60 * 60,
    reapInterval: 60 * 60,
    retries: 0
  }),
  cookie: {
    httpOnly: true,
    secure: IS_PROD,
    maxAge: 24 * 60 * 60 * 1000,
    // 운영: ERP iframe 안에서도 로그인이 유지되도록 SameSite=None + Partitioned(CHIPS). 로컬 http 는 기존대로 lax
    sameSite: IS_PROD ? 'none' : 'lax',
    partitioned: IS_PROD
  }
}));

// SameSite=None 보완 — 세션으로 인증된 상태 변경 요청은 Origin(없으면 Referer)이 자기 사이트일 때만 통과.
// Origin·Referer 가 둘 다 없는 요청(서버 간 호출·스크립트)과 세션 없는 요청은 기존 동작 그대로.
const OWN_ORIGINS = new Set(['https://hwaseon-image.com', 'https://www.hwaseon-image.com']);
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (!req.session?.user) return next();
  const src = req.headers.origin || req.headers.referer;
  if (!src) {
    // 브라우저만 붙이는 헤더 — 서버 간 호출에는 없다
    if (req.headers['sec-fetch-site'] !== 'cross-site') return next();
  } else {
    try {
      const u = new URL(src);
      const sameHost = IS_PROD ? u.origin === 'https://' + req.get('host') : u.host === req.get('host');
      if (OWN_ORIGINS.has(u.origin) || sameHost) return next();
    } catch (_) { /* 'null' 등 해석 불가 → 거부 */ }
  }
  console.warn('[CSRF] 출처 불일치 차단:', req.method, req.path, src || 'sec-fetch-site=cross-site');
  return res.status(403).json({ success: false, error: '허용되지 않은 출처의 요청입니다.' });
});

// ---- 데이터 로드 ------------------------------------------------------------
const ADMIN_ID       = process.env.ADMIN_ID       || 'hwaseon';
const ADMIN_PASSWORD = readSecret('ADMIN_PASSWORD');
// 관리자 비밀번호 동기화 표식 — HMAC(SESSION_SECRET, ADMIN_PASSWORD). 같은 값으로는 한 번만 덮어쓴다.
// ADMIN_PASSWORD 가 환경변수로 정상 지정되고 SESSION_SECRET 도 임시값이 아닐 때만 쓴다.
const ADMIN_SYNC_ENABLED = SECRET_SOURCE.ADMIN_PASSWORD === 'env' && !SESSION_SECRET_IS_TEMP;
const adminSyncTag = (pw) => crypto.createHmac('sha256', SESSION_SECRET).update('hwaseon-image-admin-sync:' + pw).digest('hex').slice(0, 32);

// 배열 파일 읽기 — 실패하거나 배열이 아니면 잠깐 쉬고 다시(최대 3회). 그래도 안 되면 원본 보존·읽기 전용.
function loadJsonArray(file, tries = 3) {
  if (!fs.existsSync(file)) { saveJson(file, []); return []; }
  let lastErr = '';
  for (let k = 1; k <= tries; k++) {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(v)) return v.filter(x => x && typeof x === 'object' && !Array.isArray(x));
      lastErr = '배열이 아님(' + (v === null ? 'null' : typeof v) + ')';
    } catch (e) { lastErr = e.message; }
    if (k < tries) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); // 200ms 동기 대기
  }
  console.error(`[loadJson] ${file} 읽기/파싱 실패(${tries}회) — 원본을 덮어쓰지 않고 이번 실행 동안 읽기 전용으로 둠:`, lastErr);
  READ_ONLY_FILES.add(file);
  return [];
}
let users  = loadJsonArray(USERS_FILE);
let images = loadJsonArray(IMAGES_FILE);

function persistUsers()  { saveJson(USERS_FILE, users); }
function persistImages() { saveJson(IMAGES_FILE, images); }

// 부트 시 평문 pw → bcrypt 마이그레이션 + admin 계정 보장
(async function bootMigrate() {
  let changed = false;

  // 기존 plain pw가 있는 계정을 bcrypt로 변환
  for (const u of users) {
    if (u.pw && !u.passwordHash) {
      u.passwordHash = await bcrypt.hash(u.pw, 10);
      delete u.pw;
      changed = true;
    }
  }

  // admin 계정 보장
  const adminUser = users.find(u => u.id === ADMIN_ID);
  if (READ_ONLY_FILES.has(USERS_FILE)) {
    console.error('[boot] users.json 을 읽지 못해 관리자 계정 생성·동기화를 건너뜀(원본 보존, 읽기 전용)');
  } else if (!ADMIN_PASSWORD) {
    console.error('[boot] ADMIN_PASSWORD 가 정상 지정되지 않아 관리자 계정 생성·비밀번호 동기화를 건너뜀(관리자 로그인 거부)');
  } else if (!adminUser) {
    const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 10);
    users.unshift({ id: ADMIN_ID, passwordHash, role: 'admin', createdAt: new Date().toISOString(),
      ...(ADMIN_SYNC_ENABLED ? { adminPwSyncTag: adminSyncTag(ADMIN_PASSWORD) } : {}) });
    changed = true;
  } else if (ADMIN_SYNC_ENABLED) {
    // 이미 있는 관리자 계정은 예전에는 처음 만들 때의 비밀번호가 계속 쓰였다 →
    // ADMIN_PASSWORD 환경변수 값이 바뀌면 그 값으로 1회 맞춘다
    const tag = adminSyncTag(ADMIN_PASSWORD);
    if (adminUser.adminPwSyncTag !== tag) {
      adminUser.passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 10);
      adminUser.adminPwSyncTag = tag;
      changed = true;
      console.log('[boot] 관리자 계정 비밀번호를 ADMIN_PASSWORD 로 맞춤:', ADMIN_ID);
    }
  }

  if (changed) persistUsers();
})().catch(e => console.error('[boot] 사용자 마이그레이션 실패 — 건너뛰고 계속:', e && e.stack || e));

// ---- 레거시 -> 집계형 마이그레이션 -----------------------------------------
function migrateLegacyImage(img) {
  if (!img.dailyCounts) img.dailyCounts = {};
  if (!img.topReferers) img.topReferers = {};

  if (Array.isArray(img.ips)) {
    for (const entry of img.ips) {
      const visits = Array.isArray(entry?.visits) ? entry.visits : [];
      for (const v of visits) {
        const t = v?.time;
        if (t && typeof t === 'string' && t.length >= 10) {
          const d = t.slice(0,10); // YYYY-MM-DD
          img.dailyCounts[d] = (img.dailyCounts[d] || 0) + 1;
        }
      }
    }
  }
  if (Array.isArray(img.referers)) {
    for (const r of img.referers) {
      const url = r?.referer;
      const count = r?.count || 0;
      if (url && count > 0) {
        img.topReferers[url] = (img.topReferers[url] || 0) + count;
      }
    }
  }
  const entries = Object.entries(img.topReferers).sort((a,b)=>b[1]-a[1]);
  if (entries.length > MAX_REFERERS) {
    img.topReferers = Object.fromEntries(entries.slice(0, MAX_REFERERS));
  }
  const days = Object.keys(img.dailyCounts).sort(); // asc
  if (days.length > MAX_DAYS_KEEP) {
    const cut = days.length - MAX_DAYS_KEEP;
    for (let i=0;i<cut;i++) delete img.dailyCounts[days[i]];
  }
  delete img.ips;
  delete img.referers;
  return img;
}
let migrated = false;
try {
  for (let i=0;i<images.length;i++) {
    const img = images[i];
    if (img && (img.ips || img.referers)) {
      images[i] = migrateLegacyImage(img);
      migrated = true;
    }
  }
} catch (e) {
  console.error('[boot] 이미지 레거시 마이그레이션 실패 — 건너뛰고 계속:', e && e.stack || e);
}
if (migrated) persistImages();

// ---- 유틸 (블로그 판별) ------------------------------------------------------
function isRealBlogPost(url) {
  if (!url) return false;
  return /^https?:\/\/(?:blog|m\.blog)\.naver\.com\/(?:[^/]+\/\d+|PostView\.naver\?blogId=[^&]+&logNo=\d+)/.test(url);
}
function isNaverBlogReferer(url) {
  if (!url) return false;
  if (!/^https?:\/\/(blog|m\.blog)\.naver\.com\//.test(url)) return false;
  if (/PostWriteForm\.naver/.test(url)) return false;
  if (/\/home([/?#]|$)/.test(url)) return false;
  if (/\/section([/?#]|$)/.test(url)) return false;
  if (/\/dashboard([/?#]|$)/.test(url)) return false;
  return true;
}
function isMySiteReferer(url) {
  if (!url) return false;
  return /hwaseon-image\.com|onrender\.com/.test(url);
}

// ---- 블로그 링크 헬퍼 ---------------------------------------------------------
// 블로그 링크 파일 읽기 (없으면 기본 구조 반환)
function readBlogLinks() {
  return loadJson(BLOG_LINKS_FILE, { blogLinks: [] });
}
// 블로그 링크 파일 쓰기
function writeBlogLinks(data) {
  saveJson(BLOG_LINKS_FILE, data);
}

// 네이버 블로그 HTML fetch (모바일 우선, PC fallback)
async function fetchBlogHtml(url) {
  // PC URL을 모바일 URL로 변환 (모바일 버전은 정적 HTML 비율이 높음)
  const mobileUrl = url
    .replace('https://blog.naver.com/', 'https://m.blog.naver.com/')
    .replace('http://blog.naver.com/', 'https://m.blog.naver.com/');
  const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' };
  try {
    // 모바일 버전 우선 시도
    const res = await fetch(mobileUrl, { headers, timeout: 10000 });
    if (res.ok) return await res.text();
  } catch (e) {
    // 모바일 실패 시 PC 버전으로 fallback (원인 출력)
    console.error('[fetchBlogHtml] 모바일 fetch 실패, PC로 재시도:', e.message);
  }
  // PC 버전 fallback
  const res = await fetch(url, { headers, timeout: 10000 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// hwaseon-image.com 이미지 ID 추출 (3가지 패턴)
function extractHwaseonImageIds(html) {
  const foundIds = new Set();
  // 패턴1: /image/<id> 형태 (현재 서비스 URL 구조)
  const p1 = /https?:\/\/hwaseon-image\.com\/image\/([a-zA-Z0-9_\-]+)/g;
  // 패턴2: /uploads/<id>.<ext> 형태
  const p2 = /https?:\/\/hwaseon-image\.com\/uploads\/([a-zA-Z0-9_\-]+)\.[a-zA-Z]{2,5}/g;
  // 패턴3: 네이버 이미지 프록시(URL 인코딩)를 거친 경우
  const p3 = /hwaseon-image\.com(?:%2F|\/)(image|uploads)(?:%2F|\/)([a-zA-Z0-9_\-]+)/g;
  let m;
  while ((m = p1.exec(html)) !== null) foundIds.add(m[1]);
  while ((m = p2.exec(html)) !== null) foundIds.add(m[1]);
  while ((m = p3.exec(html)) !== null) foundIds.add(m[2]);
  return Array.from(foundIds);
}

// 블로그 HTML에서 <title> 추출
function extractTitle(html) {
  const m = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  return m ? m[1].replace(/\s+/g,' ').trim().slice(0, 100) : '';
}

// ---- Multer: 업로드는 디스크 직저장 -----------------------------------------
const diskStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = (path.extname(file.originalname) || '.jpg').toLowerCase();
    const id  = Date.now().toString() + crypto.randomBytes(4).toString('hex');
    cb(null, `${id}${ext}`);
  }
});
const uploadDisk = multer({
  storage: diskStorage,
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg','image/png','image/webp','image/gif'].includes(file.mimetype);
    cb(ok ? null : new Error('지원하지 않는 이미지 형식입니다.'), ok);
  },
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 }
});

// 교체는 메모리로 받아 **덮어쓰기만** 수행(파일명 유지)
const uploadMem = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg','image/png','image/webp','image/gif'].includes(file.mimetype);
    cb(ok ? null : new Error('지원하지 않는 이미지 형식입니다.'), ok);
  },
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 }
});

// ---- 라우트 ------------------------------------------------------------------

// Health check
app.get('/healthz', (_, res) => res.status(200).send('ok'));

// 데이터 파일(users/images)을 읽지 못한 상태면 변경 요청은 받지 않는다 — 저장이 안 되는데 성공처럼 보이지 않게.
// 이미지 보기(GET)·로그인/로그아웃은 그대로.
app.use((req, res, next) => {
  if (!(READ_ONLY_FILES.has(USERS_FILE) || READ_ONLY_FILES.has(IMAGES_FILE)) || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path === '/login' || req.path === '/logout') return next();
  console.error('[read-only] 데이터 파일 읽기 실패 상태라 변경 요청 거부:', req.method, req.path);
  return res.status(503).json({ success: false, error: '데이터 파일 읽기 오류로 지금은 변경할 수 없습니다. 관리자에게 알려주세요.' });
});

// 로그인/세션
app.get('/login', (req, res) => res.redirect('/login.html'));
app.post('/login', async (req, res) => {
  try {
    const { id, pw } = req.body || {};
    if (typeof id !== 'string' || typeof pw !== 'string' || !id || !pw) return res.status(400).json({ error: '아이디와 비밀번호를 입력해주세요.' });

    const user = users.find(u => u.id === id);
    if (!user) return res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' });

    // 운영에서 관리자 비밀번호 동기화가 꺼져 있으면(ADMIN_PASSWORD 또는 SESSION_SECRET 이 정상 지정 안 됨)
    // 저장된 관리자 해시가 옛 비밀번호일 수 있으므로 관리자 로그인은 무조건 거부
    if (IS_PROD && user.role === 'admin' && !ADMIN_SYNC_ENABLED) return res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' });
    const ok = await bcrypt.compare(pw, user.passwordHash || '');
    if (!ok) return res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' });

    req.session.user = { id: user.id, role: user.role };
    req.session.save(err => {
      if (err) return res.status(500).json({ error: '세션 저장 오류' });
      res.json({ success: true, role: user.role });
    });
  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ error: '로그인 중 오류가 발생했습니다.' });
  }
});
app.post('/logout', (req, res) => {
  try { req.session.destroy(() => res.json({ success: true })); }
  catch (e) { console.error('Logout error:', e); res.status(500).json({ error: '로그아웃 중 오류가 발생했습니다.' }); }
});
app.get('/me', (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });
    res.json(req.session.user);
  } catch (e) {
    console.error('Me error:', e);
    res.status(500).json({ error: '사용자 정보 조회 중 오류가 발생했습니다.' });
  }
});

// 대시보드 페이지
app.get('/dashboard', (req, res) => {
  if (!req.session.user) return res.redirect('/login.html');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});
app.get('/dashboard.html', (req, res) => {
  if (!req.session.user) return res.redirect('/login.html');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// 사용자/권한
app.get('/users', (req, res) => {
  try {
    if (!req.session.user || req.session.user.role !== 'admin')
      return res.status(403).json({ error: '권한이 없습니다.' });
    // 비밀번호 해시 등은 내보내지 않는다 (화면은 id·role 만 쓴다)
    res.json(users.map(u => ({ id: u.id, role: u.role, createdAt: u.createdAt })));
  } catch (e) {
    console.error('Users list error:', e);
    res.status(500).json({ error: '사용자 목록 조회 중 오류가 발생했습니다.' });
  }
});
app.post('/register', async (req, res) => {
  try {
    if (!req.session.user || req.session.user.role !== 'admin')
      return res.status(403).json({ error: '관리자만 사용자를 등록할 수 있습니다.' });
    const { id, pw } = req.body || {};
    if (!id || !pw) return res.status(400).json({ error: '아이디와 비밀번호를 모두 입력해주세요.' });
    if (users.some(u => u.id === id)) return res.status(400).json({ error: '이미 존재하는 아이디입니다.' });
    const passwordHash = await bcrypt.hash(pw, 10);
    const newUser = { id, passwordHash, role: 'user', createdAt: new Date().toISOString() };
    users.push(newUser);
    persistUsers();
    res.json({ success: true, user: { id: newUser.id, role: newUser.role, createdAt: newUser.createdAt } });
  } catch (e) {
    console.error('Register error:', e);
    res.status(500).json({ error: '사용자 등록 중 오류가 발생했습니다.' });
  }
});
app.delete('/users/:id', (req, res) => {
  try {
    if (!req.session.user || req.session.user.role !== 'admin')
      return res.status(403).json({ error: '권한이 없습니다.' });
    const userId = req.params.id;
    const idx = users.findIndex(u => u.id === userId);
    if (idx === -1) return res.status(404).json({ error: '사용자를 찾을 수 없습니다.' });
    if (users[idx].role === 'admin') return res.status(403).json({ error: '관리자는 삭제할 수 없습니다.' });
    users.splice(idx, 1);
    persistUsers();
    res.json({ success: true });
  } catch (e) {
    console.error('Delete user error:', e);
    res.status(500).json({ error: '사용자 삭제 중 오류가 발생했습니다.' });
  }
});

// 업로드(디스크 직저장)
app.post('/upload', uploadDisk.single('image'), (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: '로그인이 필요합니다.' });
    if (!req.file) return res.status(400).json({ error: '이미지 파일이 필요합니다.' });

    const filename = req.file.filename;     // "<id>.<ext>"
    const id = path.parse(filename).name;   // "<id>"
    const owner = req.session.user ? req.session.user.id : null;
    const memo  = (req.body?.memo ?? '').toString();
    const url   = `/image/${id}`;

    images.push({
      id, filename, url, memo, owner,
      views: 0,
      dailyCounts: {},       // 집계형
      topReferers: {},       // 집계형
      createdAt: new Date().toISOString()
    });
    persistImages();

    return res.json({ url, memo });
  } catch (e) {
    console.error('Upload error:', e);
    res.status(500).json({ error: '이미지 업로드 중 오류가 발생했습니다.' });
  }
});

// 텍스트 → 이미지 생성

// 이미지 제공(집계/캐시 포함)
// images.json 을 읽지 못해(읽기 전용) 메타데이터가 없을 때 — 업로드 파일명 규칙(<id>.<ext>, PC 판 <id>_pc.png)으로 직접 내준다.
// 통계·트래픽 제한은 건너뛴다(저장할 곳이 없으므로). id 는 영숫자·_·- 만(경로 조작 불가).
const FALLBACK_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
function serveImageFallback(req, res, id) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return false;
  const ext = FALLBACK_EXTS.find(e => fs.existsSync(path.join(UPLOADS_DIR, id + e)));
  if (!ext) return false;
  const ua = req.headers['user-agent'] || '';
  const isMobile = /Mobi|Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  let serveFile = path.join(UPLOADS_DIR, id + ext);
  const pcPath = path.join(UPLOADS_DIR, `${id}_pc.png`);
  if (!isMobile && fs.existsSync(pcPath)) serveFile = pcPath;
  const stat = fs.statSync(serveFile);
  res.set('Last-Modified', stat.mtime.toUTCString());
  res.set('ETag', `${stat.ino}-${stat.mtimeMs}-${stat.size}`);
  res.set('Cache-Control', 'public, max-age=600, must-revalidate'); // 10분
  res.set('Vary', 'User-Agent');
  const map = { '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.gif':'image/gif', '.webp':'image/webp' };
  res.set('Content-Type', map[ext] || 'application/octet-stream');
  res.sendFile(serveFile);
  return true;
}

app.get('/image/:id', (req, res) => {
  const id = (req.params.id || '').replace(/\.[^/.]+$/,''); // 확장자 붙여도 허용
  const img = images.find(i => i.id === id);
  if (!img) {
    if (READ_ONLY_FILES.has(IMAGES_FILE) && serveImageFallback(req, res, id)) return;
    return res.status(404).json({ error: '이미지를 찾을 수 없습니다.' });
  }

  const todayStr = new Date().toISOString().slice(0,10);
  if (!img.todayDate || img.todayDate !== todayStr) { img.todayDate = todayStr; img.todayCount = 0; }
  if ((img.todayCount || 0) >= MAX_DAILY_TRAFFIC) {
    return res.status(429).json({ error: '하루 트래픽(1,500회) 초과' });
  }
  img.todayCount = (img.todayCount || 0) + 1;

  const filePath = path.join(UPLOADS_DIR, img.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: '이미지 파일을 찾을 수 없습니다.' });

  const referer = req.headers['referer'] || '';
  // 통계: 네이버 블로그만 카운트(자체/렌더 도메인은 제외)
  if (isNaverBlogReferer(referer) && !isMySiteReferer(referer)) {

    // ----- 방문자(IP+UA) 로그: 상한 유지 -----
    const ip = (req.headers['x-forwarded-for'] || req.connection.remoteAddress || '').split(',')[0].trim();
    const ua = req.headers['user-agent'] || '';
    const now = new Date();

    const key = `${ip}__${ua}`;
    if (!img.visitors) img.visitors = [];

    let v = img.visitors.find(x => x.key === key);
    if (!v) {
      if (img.visitors.length >= MAX_VISITORS) {
        img.visitors.sort((a,b) => (new Date(a.lastAt||0)) - (new Date(b.lastAt||0)));
        img.visitors.splice(0, Math.max(1, img.visitors.length - MAX_VISITORS + 1));
      }
      v = { key, ip, ua, count: 0, visits: [], lastAt: null };
      img.visitors.push(v);
    }
    v.count = (v.count || 0) + 1;
    v.lastAt = now.toISOString();
    if (!Array.isArray(v.visits)) v.visits = [];
    v.visits.push({ time: v.lastAt });
    if (v.visits.length > MAX_VISITS_PER_VISITOR) {
      v.visits.splice(0, v.visits.length - MAX_VISITS_PER_VISITOR);
    }

    img.views = (img.views || 0) + 1;

    if (!img.dailyCounts) img.dailyCounts = {};
    img.dailyCounts[todayStr] = (img.dailyCounts[todayStr] || 0) + 1;

    if (!img.topReferers) img.topReferers = {};
    img.topReferers[referer] = (img.topReferers[referer] || 0) + 1;

    const entries = Object.entries(img.topReferers).sort((a,b)=>b[1]-a[1]);
    if (entries.length > MAX_REFERERS) {
      img.topReferers = Object.fromEntries(entries.slice(0, MAX_REFERERS));
    }

    const days = Object.keys(img.dailyCounts).sort(); // asc
    if (days.length > MAX_DAYS_KEEP) {
      const cut = days.length - MAX_DAYS_KEEP;
      for (let i=0;i<cut;i++) delete img.dailyCounts[days[i]];
    }
  }
  persistImages();

  // UA 기반 PC/모바일 분기 — PC 버전 파일이 있을 때만
  const ua = req.headers['user-agent'] || '';
  const isMobile = /Mobi|Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  let serveFile = filePath;
  if (!isMobile && img.pcFilename) {
    const pcPath = path.join(UPLOADS_DIR, img.pcFilename);
    if (fs.existsSync(pcPath)) serveFile = pcPath;
  }

  // 캐시 헤더(교체를 고려하여 짧게)
  const stat = fs.statSync(serveFile);
  res.set('Last-Modified', stat.mtime.toUTCString());
  res.set('ETag', `${stat.ino}-${stat.mtimeMs}-${stat.size}`);
  res.set('Cache-Control', 'public, max-age=600, must-revalidate'); // 10분
  res.set('Vary', 'User-Agent');

  // Content-Type
  const ext = path.extname(img.filename).toLowerCase();
  const map = { '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.gif':'image/gif', '.webp':'image/webp' };
  res.set('Content-Type', map[ext] || 'application/octet-stream');

  res.sendFile(serveFile);
});

// 상세
app.get('/image/:id/detail', (req, res) => {
  try {
    const img = images.find(i => i.id === req.params.id);
    if (!img) return res.status(404).json({ error: '이미지를 찾을 수 없습니다.' });

    const views = img.views || 0;

    // 가장 많이 불러간 블로그 referer (네이버 본문만)
    let blogUrl = null, blogCount = 0;
    if (img.topReferers && typeof img.topReferers === 'object') {
      const entries = Object.entries(img.topReferers)
        .filter(([u]) => isRealBlogPost(u)) // ★ 필터링 추가
        .sort((a,b)=>b[1]-a[1]);
      if (entries.length) { blogUrl = entries[0][0]; blogCount = entries[0][1]; }
    }

    // 오늘 방문수
    const todayStr = new Date().toISOString().slice(0,10);
    const todayVisits = (img.dailyCounts?.[todayStr]) || 0;

    // ★ visitors 응답에 포함 (프론트에서 표 렌더)
    const visitors = (img.visitors || []).map(x => ({
      ip: x.ip,
      ua: x.ua,
      count: x.count || 0,
      visits: Array.isArray(x.visits) ? x.visits : [],
      lastAt: x.lastAt || null
    }));

    res.json({
      id: img.id,
      filename: img.filename,
      blogUrl,
      blogCount,
      views,
      todayVisits,
      visitors,                 // ★ 추가
      dailyCounts: img.dailyCounts || {},
      topReferers: img.topReferers || {}
    });
  } catch (e) {
    console.error('상세 정보 조회 오류:', e);
    res.status(500).json({ error: '상세 정보 조회 중 오류가 발생했습니다.' });
  }
});

// 일자별 방문
app.get('/image/:id/daily-visits', (req, res) => {
  try {
    const img = images.find(i => i.id === req.params.id);
    if (!img) return res.status(404).json({ error: '이미지를 찾을 수 없습니다.' });

    const dc = img.dailyCounts || {};
    const dailyVisits = Object.entries(dc)
      .map(([date, count]) => ({ date, count }))
      .sort((a,b) => a.date.localeCompare(b.date));
    res.json({ id: img.id, dailyVisits });
  } catch (e) {
    console.error('일자별 방문수 조회 오류:', e);
    res.status(500).json({ error: '일자별 방문수 조회 중 오류가 발생했습니다.' });
  }
});

// 대시보드 데이터 (페이지네이션: ?page=1&limit=20)
app.get('/dashboard-data', (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });

    const PAGE_LIMIT = 20;
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || PAGE_LIMIT));
    const blogFilter = (req.query.blog || '').toLowerCase();

    const base = (req.session.user.role === 'admin')
      ? images
      : images.filter(img => img.owner === req.session.user.id);

    // 오늘 날짜 (YYYY-MM-DD)
    const todayStr = new Date().toISOString().slice(0,10);

    // blogUrl + todayViews(오늘 방문수) 계산
    const withBlog = base.map(img => {
      let blogUrl = null;
      if (img.topReferers && typeof img.topReferers === 'object') {
        const best = Object.entries(img.topReferers)
          .filter(([u]) => isRealBlogPost(u))
          .sort((a,b)=>b[1]-a[1])[0];
        blogUrl = best ? best[0] : null;
      }
      // 오늘 방문수: dailyCounts에서 오늘 날짜 키 값 (없으면 0)
      const todayViews = (img.dailyCounts?.[todayStr]) || 0;
      return { ...img, blogUrl, todayViews };
    }).sort((a,b) => {
      // 앞 13자리(Date.now 타임스탬프)만 비교 — 21자리 순수숫자 ID를 parseInt하면 Number 정밀도 초과로 오정렬됨
      const aTs = parseInt((a.id||'').slice(0,13), 10) || 0;
      const bTs = parseInt((b.id||'').slice(0,13), 10) || 0;
      if (bTs !== aTs) return bTs - aTs;
      return (b.id||'').localeCompare(a.id||'');
    });

    // 검색 필터 (서버사이드) — 이미지 URL, 메모, 블로그 referer 부분 일치
    const filtered = blogFilter
      ? withBlog.filter(img => {
          if ((img.url||'').toLowerCase().includes(blogFilter)) return true;
          if ((img.id||'').toLowerCase().includes(blogFilter)) return true;
          if ((img.memo||'').toLowerCase().includes(blogFilter)) return true;
          const tr = img.topReferers;
          if (tr && typeof tr === 'object') {
            return Object.keys(tr).some(k => k.toLowerCase().includes(blogFilter));
          }
          return false;
        })
      : withBlog;

    const total = filtered.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const items = filtered.slice((page - 1) * limit, page * limit);

    res.json({ items, total, page, totalPages, limit });
  } catch (e) {
    console.error('Dashboard data error:', e);
    res.status(500).json({ error: '대시보드 데이터 조회 중 오류가 발생했습니다.' });
  }
});

// 대시보드 데이터(엑셀)
app.get('/dashboard-excel', async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });

    const filtered = (req.session.user.role === 'admin')
      ? images
      : images.filter(i => i.owner === req.session.user.id);

    // 모든 날짜 수집(집계형)
    const allDatesSet = new Set();
    filtered.forEach(img => {
      Object.keys(img.dailyCounts || {}).forEach(d => allDatesSet.add(d));
    });
    const allDates = Array.from(allDatesSet).sort((a,b) => b.localeCompare(a)); // desc

    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet('Dashboard');

    const baseColumns = [
      { header: '이미지 링크', key: 'image', width: 40 },
      { header: '주요 블로그 URL', key: 'blog', width: 40 },
      { header: '메모', key: 'memo', width: 30 },
      { header: '총 방문수', key: 'views', width: 12 }
    ];
    const dateColumns = allDates.map(d => ({ header: d, key: `date_${d}`, width: 12 }));
    ws.columns = [...baseColumns, ...dateColumns];

    filtered.forEach(img => {
      // 블로그 상위 1개 (네이버 본문만)
      let blogUrl = '-';
      if (img.topReferers && typeof img.topReferers === 'object') {
        const entries = Object.entries(img.topReferers)
          .filter(([u]) => isRealBlogPost(u))
          .sort((a,b)=>b[1]-a[1]);
        if (entries.length) blogUrl = entries[0][0];
      }
      const row = {
        image: `${req.protocol}://${req.get('host')}/image/${img.id}`,
        blog: blogUrl,
        memo: img.memo || '',
        views: img.views || 0
      };
      allDates.forEach(d => { row[`date_${d}`] = (img.dailyCounts?.[d]) || 0; });
      ws.addRow(row);
    });

    ws.getRow(1).font = { bold: true };
    ws.getRow(1).alignment = { vertical: 'middle', horizontal: 'center' };

    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition','attachment; filename=dashboard_data.xlsx');
    await workbook.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error('Excel download error:', e);
    res.status(500).json({ error: '엑셀 다운로드 중 오류가 발생했습니다.' });
  }
});

// 선택 일괄 삭제 — body { ids: [...] }
// ★ :id 라우트보다 먼저 선언해야 '/images/batch'가 '/image/:id'와 충돌하지 않음(경로 prefix가 다르므로 안전하지만 명시적 우선)
app.delete('/images/batch', (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: '로그인이 필요합니다.' });

    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (!ids.length) return res.status(400).json({ error: '삭제할 이미지 ID가 없습니다.' });

    const isAdmin = req.session.user.role === 'admin';
    let deleted = 0;

    for (const id of ids) {
      const idx = images.findIndex(img => img.id === id);
      if (idx === -1) continue;  // 없는 ID는 건너뜀

      // 권한 확인: 관리자가 아니면 본인 소유만 삭제
      if (!isAdmin && images[idx].owner !== req.session.user.id) continue;

      // 파일 삭제 (실패해도 진행, 원인 출력)
      const filePath = path.join(UPLOADS_DIR, images[idx].filename);
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (err) { console.error('[batch delete] 파일 삭제 실패:', images[idx].filename, err.message); }
      }
      // PC 버전 파일도 있으면 삭제
      if (images[idx].pcFilename) {
        const pcPath = path.join(UPLOADS_DIR, images[idx].pcFilename);
        if (fs.existsSync(pcPath)) {
          try { fs.unlinkSync(pcPath); } catch (err) { console.error('[batch delete] PC 파일 삭제 실패:', images[idx].pcFilename, err.message); }
        }
      }

      images.splice(idx, 1);
      deleted++;
    }

    persistImages();
    res.json({ success: true, deleted });
  } catch (e) {
    console.error('이미지 일괄 삭제 오류:', e);
    res.status(500).json({ error: '이미지 일괄 삭제 중 오류가 발생했습니다.' });
  }
});

// 삭제
app.delete('/image/:id', (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: '로그인이 필요합니다.' });
    const id = req.params.id;
    const idx = images.findIndex(img => img.id === id);
    if (idx === -1) return res.status(404).json({ error: '이미지를 찾을 수 없습니다.' });

    const isAdmin = req.session.user.role === 'admin';
    if (!isAdmin && images[idx].owner !== req.session.user.id)
      return res.status(403).json({ error: '권한이 없습니다.' });

    const filePath = path.join(UPLOADS_DIR, images[idx].filename);
    if (fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch (err) { console.error('Error deleting image file:', err); }
    }
    images.splice(idx, 1);
    persistImages();

    res.json({ success: true });
  } catch (e) {
    console.error('이미지 삭제 오류:', e);
    res.status(500).json({ error: '이미지 삭제 중 오류가 발생했습니다.' });
  }
});

// 교체(파일 내용만 덮어쓰기, URL/파일명 유지)
app.post('/replace-image', uploadMem.single('image'), (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ success: false, error: '로그인이 필요합니다.' });
    const id = req.body.id;
    if (!id || !req.file) return res.json({ success: false, error: 'ID 또는 파일 누락' });

    const target = images.find(img => img.id === id);
    if (!target) return res.json({ success: false, error: '이미지 ID 불일치' });

    const isAdmin = req.session.user.role === 'admin';
    if (!isAdmin && target.owner !== req.session.user.id)
      return res.status(403).json({ success: false, error: '권한이 없습니다.' });

    const imagePath = path.join(UPLOADS_DIR, target.filename);
    fs.writeFileSync(imagePath, req.file.buffer);  // 기존 파일 내용만 교체

    // 교체 이력 기록 (마지막 교체 시각 + 최근 10건 히스토리)
    target.replacedAt = new Date().toISOString();
    if (!Array.isArray(target.replaceHistory)) target.replaceHistory = [];
    target.replaceHistory.push(new Date().toISOString());
    if (target.replaceHistory.length > 10) target.replaceHistory = target.replaceHistory.slice(-10);
    persistImages();

    // 프런트에서 캐시 무력화를 원하면, /image/:id?ts=... 형태로 요청 권장.
    res.json({ success: true, newUrl: target.url, replacedAt: target.replacedAt });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// 텍스트로 이미지 교체 (서버사이드 renderTextToBlob)
function renderTextServer({ text, fontSize, color, bgColor, canvasWidth }) {
  if (!canvasLib) throw new Error('@napi-rs/canvas not available');
  const { createCanvas } = canvasLib;

  const CANVAS_W  = canvasWidth ? Math.max(200, parseInt(canvasWidth)) : 780;
  const PADDING_X = Math.round(CANVAS_W * 0.062);  // ~6.2% padding
  const PADDING_Y = 40;
  const MAX_W     = CANVAS_W - PADDING_X * 2;
  const lines     = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  // 폰트 크기 자동 결정
  const tmp  = createCanvas(CANVAS_W, 80);
  const tc   = tmp.getContext('2d');
  const maxSz = Math.round(CANVAS_W * 0.103);  // 캔버스 너비 비례 최대 폰트 (780→80, 600→62)
  const minSz = Math.round(CANVAS_W * 0.036);  // 캔버스 너비 비례 최소 폰트 (780→28, 600→22)
  let finalSize = minSz;
  const wantAuto = !fontSize || fontSize === 'auto';
  if (wantAuto) {
    for (let sz = maxSz; sz >= minSz; sz -= 2) {
      tc.font = `500 ${sz}px Pretendard, "Malgun Gothic", sans-serif`;
      if (lines.every(l => tc.measureText(l || ' ').width <= MAX_W)) {
        finalSize = sz;
        break;
      }
    }
  } else {
    finalSize = Math.max(10, Math.min(200, parseInt(fontSize) || 40));
  }

  const lineH   = Math.ceil(finalSize * 1.6);
  const canvasH = Math.max(80, PADDING_Y * 2 + lines.length * lineH);
  const canvas  = createCanvas(CANVAS_W, canvasH);
  const ctx     = canvas.getContext('2d');

  // 배경
  if (bgColor) {
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, CANVAS_W, canvasH);
  }

  ctx.font         = `500 ${finalSize}px Pretendard, "Malgun Gothic", sans-serif`;
  ctx.fillStyle    = color || '#000000';
  ctx.textAlign    = 'center';
  ctx.textBaseline = 'middle';
  lines.forEach((line, i) => {
    ctx.fillText(line || '', CANVAS_W / 2, PADDING_Y + i * lineH + lineH / 2);
  });

  return canvas.toBuffer('image/png');
}

// POST /batch-replace-text — 텍스트 값만 보내면 서버가 PNG 생성 후 교체
// target: 'mobile'(기본) → 기존 파일 교체 / 'pc' → {id}_pc.png 별도 생성
app.post('/batch-replace-text', express.json(), (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ success: false, error: '로그인이 필요합니다.' });
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length === 0)
      return res.json({ success: false, error: 'items 배열 필요' });

    const results = [];
    for (const item of items) {
      const { id, text, fontSize = 'auto', color = '#000000', bgColor = '', canvasWidth, target: ver = 'mobile' } = item;
      if (!id || !text) { results.push({ id, success: false, error: 'id/text 누락' }); continue; }

      const imgRecord = images.find(img => img.id === id);
      if (!imgRecord) { results.push({ id, success: false, error: 'ID 없음' }); continue; }

      let pngBuf;
      try {
        pngBuf = renderTextServer({ text, fontSize, color, bgColor, canvasWidth });
      } catch(e) {
        results.push({ id, success: false, error: `렌더 실패: ${e.message}` });
        continue;
      }

      if (ver === 'pc') {
        const pcFilename = `${id}_pc.png`;
        fs.writeFileSync(path.join(UPLOADS_DIR, pcFilename), pngBuf);
        imgRecord.pcFilename = pcFilename;
        imgRecord.pcText = text;
        imgRecord.pcTextOptions = { fontSize, color, bgColor };
      } else {
        fs.writeFileSync(path.join(UPLOADS_DIR, imgRecord.filename), pngBuf);
        imgRecord.replacedAt = new Date().toISOString();
        imgRecord.lastText = text;
        imgRecord.textOptions = { fontSize, color, bgColor };
        if (!Array.isArray(imgRecord.replaceHistory)) imgRecord.replaceHistory = [];
        imgRecord.replaceHistory.push(imgRecord.replacedAt);
        if (imgRecord.replaceHistory.length > 10) imgRecord.replaceHistory = imgRecord.replaceHistory.slice(-10);
      }
      results.push({ id, success: true, url: ver === 'pc' ? `/image/${id}/pc` : `/image/${id}` });
    }

    persistImages();
    const ok  = results.filter(r => r.success).length;
    const bad = results.filter(r => !r.success).length;
    res.json({ success: true, replaced: ok, failed: bad, results });
  } catch(err) {
    res.json({ success: false, error: err.message });
  }
});

// GET /image/:id/pc — PC 전용 이미지 제공
app.get('/image/:id/pc', (req, res) => {
  const id = (req.params.id || '').replace(/\.[^/.]+$/, '');
  const imgRecord = images.find(i => i.id === id);
  if (!imgRecord) return res.status(404).json({ error: '이미지를 찾을 수 없습니다.' });
  if (!imgRecord.pcFilename) return res.status(404).json({ error: 'PC 버전이 없습니다.' });

  const filePath = path.join(UPLOADS_DIR, imgRecord.pcFilename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'PC 파일을 찾을 수 없습니다.' });

  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Content-Type', 'image/png');
  res.sendFile(filePath);
});

// ---- 블로그 링크 라우트 ------------------------------------------------------

// GET /blog-links — 로그인 사용자가 등록한 블로그 링크 목록
app.get('/blog-links', (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });
    const db = readBlogLinks();
    const mine = db.blogLinks.filter(b => b.owner === req.session.user.id);
    res.json({ success: true, blogLinks: mine });
  } catch (e) {
    console.error('blog-links GET error:', e);
    res.status(500).json({ error: '서버 오류' });
  }
});

// POST /blog-links — 블로그 URL 등록 + 즉시 스캔
app.post('/blog-links', async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });
    const { url } = req.body || {};
    if (!url) return res.status(400).json({ success: false, message: 'url 필드가 필요합니다' });

    // URL 형식 검사 (http/https만 허용)
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { return res.status(400).json({ success: false, message: '올바른 URL 형식이 아닙니다' }); }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) return res.status(400).json({ success: false, message: '올바른 URL 형식이 아닙니다' });

    // 동일 owner의 동일 url 중복 확인
    const db = readBlogLinks();
    const isDup = db.blogLinks.some(b => b.owner === req.session.user.id && b.url === url);
    if (isDup) return res.status(409).json({ success: false, message: '이미 등록된 URL입니다' });

    // 블로그 HTML fetch + 이미지 ID 스캔
    let html = '', title = '', foundImageIds = [], scanStatus = 'ok';
    try {
      html = await fetchBlogHtml(url);
      title = extractTitle(html);
      foundImageIds = extractHwaseonImageIds(html);
      if (foundImageIds.length === 0) scanStatus = 'partial';  // fetch는 됐으나 이미지 미발견
    } catch (e) {
      console.error('fetchBlogHtml error:', e);  // 외부 URL fetch 실패
      scanStatus = 'fetch_failed';
    }

    const now = new Date().toISOString();
    const newLink = {
      id: `bl_${Date.now()}`,
      owner: req.session.user.id,
      url,
      title: title || url,
      registeredAt: now,
      lastScannedAt: now,
      foundImageIds,
      scanStatus
    };
    db.blogLinks.push(newLink);
    writeBlogLinks(db);
    res.json({ success: true, blogLink: newLink });
  } catch (e) {
    console.error('blog-links POST error:', e);
    res.status(500).json({ error: '서버 오류' });
  }
});

// DELETE /blog-links/:id — 본인 소유 블로그 링크 삭제
app.delete('/blog-links/:id', (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });
    const db = readBlogLinks();
    const idx = db.blogLinks.findIndex(b => b.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: '블로그 링크를 찾을 수 없습니다' });
    if (db.blogLinks[idx].owner !== req.session.user.id) return res.status(403).json({ error: '권한이 없습니다' });
    db.blogLinks.splice(idx, 1);
    writeBlogLinks(db);
    res.json({ success: true });
  } catch (e) {
    console.error('blog-links DELETE error:', e);
    res.status(500).json({ error: '서버 오류' });
  }
});

// POST /blog-links/:id/rescan — 등록된 블로그 링크 재스캔
app.post('/blog-links/:id/rescan', async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });
    const db = readBlogLinks();
    const link = db.blogLinks.find(b => b.id === req.params.id && b.owner === req.session.user.id);
    if (!link) return res.status(404).json({ error: '블로그 링크를 찾을 수 없습니다' });

    let foundImageIds = [], scanStatus = 'ok';
    try {
      const html = await fetchBlogHtml(link.url);
      foundImageIds = extractHwaseonImageIds(html);
      if (foundImageIds.length === 0) scanStatus = 'partial';
    } catch (e) {
      console.error('rescan fetch error:', e);  // 재스캔 fetch 실패 원인 출력
      scanStatus = 'fetch_failed';
    }
    link.foundImageIds = foundImageIds;
    link.lastScannedAt = new Date().toISOString();
    link.scanStatus = scanStatus;
    writeBlogLinks(db);
    res.json({ success: true, foundImageIds, lastScannedAt: link.lastScannedAt, scanStatus });
  } catch (e) {
    console.error('rescan error:', e);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 에러 핸들러
app.use((err, req, res, next) => {
  console.error('[Error middleware]', err);
  res.status(500).json({ error: err.message || '서버 오류가 발생했습니다.' });
});

// Start
app.listen(PORT, '0.0.0.0', () => {
  LISTENING = true;
  console.log(`[boot] listening on ${PORT}`);
  console.log(`[boot] DATA_DIR=${DATA_DIR}`);
  console.log(`[boot] UPLOADS_DIR=${UPLOADS_DIR}`);
  console.log(`[boot] SESSIONS_DIR=${SESSIONS_DIR}`);
});