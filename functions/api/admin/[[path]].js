/**
 * 오르비스 관리자 API — Cloudflare Pages Functions
 * 경로: /api/admin/*
 *
 * 관리자 화면(/admin)이 글·매물·설정 파일을 깃허브 저장소에 저장할 때 씁니다.
 * 저장하면 깃허브 Actions(인사이트 발행)가 사이트 파일을 다시 만들고, Cloudflare가 1~2분 안에 배포합니다.
 *
 * ★ Cloudflare → Workers & Pages → 프로젝트 → Settings → Variables and Secrets 에 등록
 *   ADMIN_PASSWORD : 관리자 로그인 비밀번호 (12자 이상 권장, 필수)
 *   GITHUB_TOKEN   : 깃허브 토큰 (fine-grained, 저장소 orbis-estate만 / Contents 읽기·쓰기, Actions 읽기·쓰기) (필수)
 *   GITHUB_REPO    : 기본값 naadaa87/orbis-estate (선택)
 *   GITHUB_BRANCH  : 기본값 main (선택)
 *   ADMIN_SECRET   : 로그인 유지용 서명 키 (선택 — 없으면 위 값들로 만들어 씁니다)
 *   D1 바인딩(DB)   : 상담 접수·방문 통계·매물·공동중개·리포트 저장소. 이 메뉴들은 깃허브 토큰 없이도 동작합니다.
 *   DATA_GO_KR_KEY : (선택) 공공데이터포털 인증키 — 리포트의 건축물대장·실거래가 자동 채움
 *   VWORLD_KEY     : (선택) 브이월드 인증키 — 리포트의 토지·공시지가·지도 자동 채움
 */

import { leadDb, ensureSchema } from '../lead.js';
import { computeKpi, computeMembers } from '../t.js';
import { handleDesk } from '../../_lib/desk.js';
import { ssoTicketOk, ssoGo } from '../../_lib/family-sso.js';

const COOKIE = 'orbis_admin';
const SESSION_HOURS = 12;
const WRITABLE = /^content\/(insights\/[a-z0-9-]+\.md|properties\.json|settings\.json|pages\/(faq|glossary)\.md)$/;
const READABLE = /^(content\/[a-z0-9/_.-]+|sitemap\.xml|rss\.xml)$/;

const enc = new TextEncoder();
const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});

function b64encode(str) {
  const bytes = enc.encode(str); let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
async function hmac(keyStr, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
async function secretOf(env) {
  if (env.ADMIN_SECRET) return env.ADMIN_SECRET;
  return hmac('orbis-admin-v1', `${env.ADMIN_PASSWORD || ''}|${env.GITHUB_TOKEN || ''}`);
}
function getCookie(req, name) {
  const m = (req.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}
async function sessionCookie(env) {
  const exp = Date.now() + SESSION_HOURS * 3600e3;
  const sig = await hmac(await secretOf(env), `admin|${exp}`);
  return `${COOKIE}=${exp}.${sig}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`;
}
async function isAuthed(req, env) {
  const v = getCookie(req, COOKIE); if (!v) return false;
  const [exp, sig] = v.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await hmac(await secretOf(env), `admin|${exp}`));
}

// ---------------------------------------------------------------- GitHub
function gh(env) {
  const repo = env.GITHUB_REPO || 'naadaa87/orbis-estate';
  const branch = env.GITHUB_BRANCH || 'main';
  const call = async (method, path, body) => {
    const r = await fetch(`${env.GITHUB_API_BASE || 'https://api.github.com'}/repos/${repo}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'orbis-admin',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
    if (!r.ok) { const e = new Error((data && data.message) || `GitHub ${r.status}`); e.status = r.status; throw e; }
    return data;
  };
  return {
    repo, branch,
    async read(path) {
      try {
        const d = await call('GET', `/contents/${encodeURI(path)}?ref=${branch}`);
        return { path, sha: d.sha, text: b64decode(d.content) };
      } catch (e) { if (e.status === 404) return null; throw e; }
    },
    async list(path) {
      try { return await call('GET', `/contents/${encodeURI(path)}?ref=${branch}`); } catch (e) { if (e.status === 404) return []; throw e; }
    },
    write(path, text, sha, message) {
      return call('PUT', `/contents/${encodeURI(path)}`, { message, content: b64encode(text), branch, ...(sha ? { sha } : {}) });
    },
    remove(path, sha, message) { return call('DELETE', `/contents/${encodeURI(path)}`, { message, sha, branch }); },
    commits(n = 10) { return call('GET', `/commits?sha=${branch}&per_page=${n}`); },
    runs(file, n = 6) { return call('GET', `/actions/workflows/${file}/runs?per_page=${n}`); },
    dispatch(file) { return call('POST', `/actions/workflows/${file}/dispatches`, { ref: branch }); },
  };
}

// ---------------------------------------------------------------- 검증
// 사이트에 넣지 않기로 한 이름은 저장소에 글자로 남기지 않고, 한글 세 글자 단위 해시로만 비교합니다
const HIDDEN_NAME_HASHES = new Set([0xf09d9743]);
const fnv1a = (str) => { let h = 0x811c9dc5; for (const ch of str) { const c = ch.codePointAt(0); h ^= c & 0xff; h = Math.imul(h, 0x01000193) >>> 0; h ^= c >>> 8; h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; };
function hasHiddenName(text) {
  const s = [...String(text || '').replace(/[^\uAC00-\uD7A3]/g, '')];
  for (let i = 0; i + 3 <= s.length; i++) if (HIDDEN_NAME_HASHES.has(fnv1a(s[i] + s[i + 1] + s[i + 2]))) return true;
  return false;
}
function checkPost(text) {
  const errors = [];
  if (text.length > 200000) errors.push('글이 너무 깁니다.');
  if (!/^---\n[\s\S]*?\n---/.test(text.replace(/\r\n?/g, '\n'))) errors.push('머리말(---)이 없습니다.');
  if (!/\ntitle:\s*\S/.test(text)) errors.push('제목이 없습니다.');
  if (!/\ncategory:\s*(market|invest|area|brand|legal|asset)\s*\n/.test(text)) errors.push('분야가 올바르지 않습니다.');
  if (hasHiddenName(text)) errors.push('사이트에 넣지 않기로 한 이름이 들어 있습니다.');
  return errors;
}


// ---------------------------------------------------------------- 상담 접수 (D1)
const LEAD_STATUS = ['new', 'contacted', 'progress', 'contract', 'closed', 'spam'];
const STATUS_KO = { new: '신규', contacted: '연락함', progress: '진행 중', contract: '계약', closed: '종료', spam: '스팸·무효' };
function kst(iso) {
  const d = new Date(new Date(iso).getTime() + 9 * 3600e3);
  return isNaN(d) ? '' : d.toISOString().slice(0, 16).replace('T', ' ');
}
function csvCell(v) { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
async function handleLeads(route, method, url, request, env) {
  const db = leadDb(env);
  if (!db) return json({ ok: false, error: 'no_db', message: 'Cloudflare에 D1 데이터베이스가 연결되지 않았습니다. (Settings → Bindings → D1, 변수 이름 DB)' }, 503);
  await ensureSchema(db);
  if (route === '/leads' && method === 'GET') {
    const status = url.searchParams.get('status') || '';
    const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
    const page = Math.max(0, parseInt(url.searchParams.get('page') || '0', 10) || 0);
    const where = []; const args = [];
    const type = (url.searchParams.get('type') || '').trim().slice(0, 30);
    if (type) { where.push('type LIKE ?'); args.push(type + '%'); }
    if (status === 'open') where.push("status IN ('new','contacted','progress')");
    else if (LEAD_STATUS.includes(status)) { where.push('status = ?'); args.push(status); }
    else where.push("status != 'spam'");
    if (q) { where.push('(name LIKE ? OR phone LIKE ? OR summary LIKE ? OR type LIKE ? OR memo LIKE ? OR id LIKE ?)'); const like = `%${q}%`; args.push(like, like, like, like, like, like); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const [rows, counts, total] = await db.batch([
      db.prepare(`SELECT id, created_at, type, name, phone, summary, status, memo, notified FROM leads ${w} ORDER BY created_at DESC LIMIT 50 OFFSET ?`).bind(...args, page * 50),
      db.prepare('SELECT status, COUNT(*) AS n FROM leads GROUP BY status'),
      db.prepare(`SELECT COUNT(*) AS n FROM leads ${w}`).bind(...args),
    ]);
    const c = {}; for (const r of counts.results) c[r.status] = r.n;
    return json({ ok: true, leads: rows.results, counts: c, total: (total.results[0] || {}).n || 0, page });
  }
  if (route === '/lead' && method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const row = await db.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
    if (!row) return json({ ok: false, error: 'not_found', message: '접수 내역을 찾을 수 없습니다.' }, 404);
    let data = {}; try { data = JSON.parse(row.data); } catch {}
    delete row.ip_hash;
    return json({ ok: true, lead: { ...row, data } });
  }
  if (route === '/lead' && method === 'PUT') {
    const b = await request.json();
    const id = String(b.id || '');
    const status = String(b.status || '');
    if (!LEAD_STATUS.includes(status)) return json({ ok: false, error: 'bad_status' }, 400);
    const memo = String(b.memo || '').slice(0, 4000);
    const r = await db.prepare('UPDATE leads SET status = ?, memo = ?, updated_at = ? WHERE id = ?').bind(status, memo, new Date().toISOString(), id).run();
    if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'not_found', message: '접수 내역을 찾을 수 없습니다.' }, 404);
    return json({ ok: true });
  }
  if (route === '/lead' && method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    await db.prepare('DELETE FROM leads WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  if (route === '/leads.csv' && method === 'GET') {
    const { results } = await db.prepare("SELECT * FROM leads WHERE status != 'spam' ORDER BY created_at DESC LIMIT 5000").all();
    const head = ['접수번호', '접수일시', '문의 유형', '처리 상태', '성함', '연락처', '이메일', '요약', '메모', '접수 페이지', '전체 내용'];
    const lines = [head.join(',')];
    for (const r of results) {
      let d = {}; try { d = JSON.parse(r.data); } catch {}
      const all = Object.entries(d).filter(([k]) => !['성함', '연락처', '이메일', '문의유형', '접수페이지'].includes(k)).map(([k, v]) => `${k}: ${v}`).join(' | ');
      lines.push([r.id, kst(r.created_at), r.type, STATUS_KO[r.status] || r.status, r.name, r.phone, r.email, r.summary, r.memo, r.page, all].map(csvCell).join(','));
    }
    const name = `orbis-leads-${kst(new Date().toISOString()).slice(0, 10)}.csv`;
    return new Response('﻿' + lines.join('\r\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' } });
  }
  return null;
}

// ---------------------------------------------------------------- 라우터
export async function onRequest(context) {
  const { request, env, params } = context;
  const route = '/' + [].concat(params.path || []).join('/');
  const method = request.method;
  const url = new URL(request.url);

  if (!env.ADMIN_PASSWORD) return json({ ok: false, error: 'not_configured', message: 'Cloudflare에 ADMIN_PASSWORD가 등록되지 않았습니다.' }, 503);
  // choisijun.com 통합 관리자 로그인 — 폼으로 들어오므로 헤더 대신 서명된 표로 확인
  if (route === '/sso' && method === 'POST') return ssoGo('/admin/', (await ssoTicketOk(request, 'orbis')) ? [await sessionCookie(env)] : []);
  if (method !== 'GET' && request.headers.get('X-Orbis-Admin') !== '1') return json({ ok: false, error: 'bad_request' }, 400);

  // 로그인 · 로그아웃
  if (route === '/login' && method === 'POST') {
    let body = {}; try { body = await request.json(); } catch {}
    const ok = safeEqual(String(body.password || ''), env.ADMIN_PASSWORD);
    if (!ok) { await new Promise((r) => setTimeout(r, 900)); return json({ ok: false, error: 'wrong_password', message: '비밀번호가 맞지 않습니다.' }, 401); }
    return json({ ok: true }, 200, { 'Set-Cookie': await sessionCookie(env) });
  }
  if (route === '/logout') return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });

  if (!(await isAuthed(request, env))) return json({ ok: false, error: 'login_required' }, 401);

  // 로그인 확인 · 상담 접수 (깃허브 토큰 없이도 동작)
  if (route === '/me') {
    const db = leadDb(env); let newLeads = null;
    if (db) { try { await ensureSchema(db); newLeads = (await db.prepare("SELECT COUNT(*) AS n FROM leads WHERE status = 'new'").first()).n; } catch (e) { newLeads = null; } }
    return json({ ok: true, github: !!env.GITHUB_TOKEN, leads: { db: !!db, new: newLeads, webhook: !!(env.LEAD_WEBHOOK || (env.RESEND_API_KEY && env.LEAD_TO)) }, session_hours: SESSION_HOURS });
  }
  if (route === '/leads' || route === '/lead' || route === '/leads.csv') {
    try { const r = await handleLeads(route, method, url, request, env); if (r) return r; }
    catch (e) { return json({ ok: false, error: 'db', message: '상담 접수 저장소를 읽지 못했습니다. (' + e.message + ')' }, 500); }
    return json({ ok: false, error: 'not_found' }, 404);
  }

  if (route === '/kpi' || route === '/kpi/members' || route === '/kpi/members.csv') {
    const db = leadDb(env);
    if (!db) return json({ ok: false, error: 'no_db', message: 'Cloudflare에 D1 데이터베이스가 연결되지 않았습니다. (Settings → Bindings → D1, 변수 이름 DB)' }, 503);
    const q = Object.fromEntries(url.searchParams);
    try {
      await ensureSchema(db);
      if (route === '/kpi') return json(await computeKpi(db, { ...q, lite: q.lite === '1' }));
      if (route === '/kpi/members') return json(await computeMembers(db, q));
      const m = await computeMembers(db, { ...q, all: true });
      const subs = q.kind === 'subscribers';
      const head = subs ? ['이메일', '처음 구독', '최근 신청', '신청 횟수'] : ['성함', '연락처', '이메일', '문의 수', '첫 문의', '최근 문의', '최근 문의 유형', '처리 상태', '최근 접수번호'];
      const lines = [head.join(',')];
      if (subs) for (const r of m.subscribers.list) lines.push([r.email, kst(r.first), kst(r.last), r.n].map(csvCell).join(','));
      else for (const r of m.customers.list) lines.push([r.name, r.phone, r.email, r.n, kst(r.first), kst(r.last), r.type, STATUS_KO[r.status] || r.status, r.id].map(csvCell).join(','));
      const name = `orbis-${subs ? 'subscribers' : 'customers'}-${kst(new Date().toISOString()).slice(0, 10)}.csv`;
      return new Response('\ufeff' + lines.join('\r\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' } });
    } catch (e) { return json({ ok: false, error: 'db', message: '통계를 계산하지 못했습니다. (' + e.message + ')' }, 500); }
  }

  // 매물 · 공동중개 · 리포트 · 사진 · 공공데이터 조회 (깃허브 토큰 없이도 동작)
  { const r = await handleDesk(route, request, env, url, context); if (r) return r; }

  if (!env.GITHUB_TOKEN) return json({ ok: false, error: 'no_token', message: 'Cloudflare에 GITHUB_TOKEN이 등록되지 않았습니다. 글·매물·설정 저장에 필요합니다.' }, 503);
  const G = gh(env);

  try {

    // 글 목록: 빌드가 만든 목록 + 아직 빌드 전인 원고 파일
    if (route === '/posts' && method === 'GET') {
      const [man, files] = await Promise.all([G.read('content/insights/index.json'), G.list('content/insights')]);
      const manifest = man ? JSON.parse(man.text) : { posts: [] };
      const mdFiles = (Array.isArray(files) ? files : []).filter((f) => f.name.endsWith('.md')).map((f) => ({ slug: f.name.replace(/\.md$/, ''), sha: f.sha }));
      return json({ ok: true, generatedAt: manifest.generatedAt, posts: manifest.posts || [], files: mdFiles });
    }
    if (route === '/post' && method === 'GET') {
      const slug = url.searchParams.get('slug') || '';
      if (!/^[a-z0-9-]+$/.test(slug)) return json({ ok: false, error: 'bad_slug' }, 400);
      const f = await G.read(`content/insights/${slug}.md`);
      return f ? json({ ok: true, slug, sha: f.sha, text: f.text }) : json({ ok: false, error: 'not_found' }, 404);
    }
    if (route === '/post' && method === 'PUT') {
      const b = await request.json();
      const slug = String(b.slug || '');
      if (!/^[a-z0-9][a-z0-9-]{2,80}$/.test(slug)) return json({ ok: false, error: 'bad_slug', message: '주소(슬러그)는 영문 소문자·숫자·하이픈 3자 이상입니다.' }, 400);
      const text = String(b.text || '').replace(/\r\n?/g, '\n');
      const errs = checkPost(text);
      if (errs.length) return json({ ok: false, error: 'invalid', message: errs.join(' ') }, 400);
      const title = (text.match(/\ntitle:\s*"?([^"\n]+)/) || [, slug])[1];
      const r = await G.write(`content/insights/${slug}.md`, text, b.sha || undefined, `인사이트 저장: ${title} (관리자 화면)`);
      return json({ ok: true, sha: r.content.sha, commit: r.commit.sha });
    }
    if (route === '/post' && method === 'DELETE') {
      const slug = url.searchParams.get('slug') || ''; const sha = url.searchParams.get('sha') || '';
      if (!/^[a-z0-9-]+$/.test(slug) || !sha) return json({ ok: false, error: 'bad_request' }, 400);
      await G.remove(`content/insights/${slug}.md`, sha, `인사이트 삭제: ${slug} (관리자 화면)`);
      return json({ ok: true });
    }

    // 매물·설정·고정 페이지 원고
    if (route === '/file' && method === 'GET') {
      const p = url.searchParams.get('path') || '';
      if (!READABLE.test(p) || p.includes('..')) return json({ ok: false, error: 'forbidden' }, 403);
      const f = await G.read(p);
      return f ? json({ ok: true, path: p, sha: f.sha, text: f.text }) : json({ ok: false, error: 'not_found' }, 404);
    }
    if (route === '/file' && method === 'PUT') {
      const b = await request.json();
      const p = String(b.path || '');
      if (!WRITABLE.test(p)) return json({ ok: false, error: 'forbidden' }, 403);
      const text = String(b.text || '');
      if (p.endsWith('.json')) { try { JSON.parse(text); } catch { return json({ ok: false, error: 'invalid_json', message: '저장할 내용의 형식이 올바르지 않습니다.' }, 400); } }
      if (text.length > 300000) return json({ ok: false, error: 'too_large' }, 400);
      const label = p.includes('properties') ? '매물' : p.includes('settings') ? '사이트 설정' : p.includes('faq') ? '자주 묻는 질문' : p.includes('glossary') ? '용어사전' : '파일';
      const r = await G.write(p, text, b.sha || undefined, `${label} 저장 (관리자 화면)`);
      return json({ ok: true, sha: r.content.sha });
    }

    // 배포·발행 상태
    if (route === '/status' && method === 'GET') {
      const out = { ok: true, commits: [], runs: [], runsError: null };
      const cs = await G.commits(8);
      out.commits = cs.map((c) => ({ sha: c.sha.slice(0, 7), message: c.commit.message.split('\n')[0], date: c.commit.author.date, author: c.commit.author.name }));
      try {
        const rs = await G.runs('content-publish.yml', 6);
        out.runs = (rs.workflow_runs || []).map((r) => ({ id: r.id, event: r.event, status: r.status, conclusion: r.conclusion, created: r.created_at, url: r.html_url }));
      } catch (e) { out.runsError = e.message; }
      return json(out);
    }
    if (route === '/rebuild' && method === 'POST') {
      await G.dispatch('content-publish.yml');
      return json({ ok: true });
    }
    return json({ ok: false, error: 'not_found' }, 404);
  } catch (e) {
    const status = e.status === 409 || e.status === 422 ? 409 : e.status === 401 || e.status === 403 ? 502 : 500;
    const message = status === 409 ? '다른 곳에서 먼저 수정했습니다. 새로고침한 뒤 다시 저장해 주세요.'
      : status === 502 ? '깃허브 토큰 권한을 확인해 주세요. (' + e.message + ')' : e.message;
    return json({ ok: false, error: 'github', message }, status);
  }
}
