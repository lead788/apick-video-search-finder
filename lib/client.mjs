// 에이픽 REST 호출용 얇은 클라이언트(의존성 없음, Node.js 18+).
// 인증: Authorization: Bearer <APICK_API_KEY>. 키는 환경변수로만 받는다.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

export const DEFAULT_BASE_URL = 'https://apick.app';

export class ApickError extends Error {
  constructor(message, { status = 0, code = 'APICK_ERROR' } = {}) {
    super(message);
    this.name = 'ApickError';
    this.status = status;
    this.code = code;
  }
}

function appendField(form, name, value) {
  if (value === undefined || value === null) return;
  if (value instanceof Blob) { form.append(name, value); return; }
  if (Array.isArray(value)) { value.forEach((v, i) => appendField(form, `${name}[${i}]`, v)); return; }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) appendField(form, `${name}[${k}]`, value[k]);
    return;
  }
  form.append(name, String(value));
}

function safeBase(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password) throw new ApickError('base URL 은 인증 정보 없는 https 주소여야 합니다.', { code: 'APICK_CONFIG' });
  return u.toString().replace(/\/+$/, '');
}

function redact(text, key) {
  let out = String(text || '');
  if (key) out = out.split(key).join('***');
  return out.replace(/(Bearer\s+)\S+/gi, '$1***');
}

export class ApickClient {
  #key; #base; #fetch; #timeout; #sleep;
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, fetchImpl, timeoutMs = 60000, sleep } = {}) {
    if (!apiKey) throw new ApickError('APICK_API_KEY 환경변수가 필요합니다. (.env.example 참고)', { code: 'APICK_NO_KEY' });
    this.#key = apiKey;
    this.#base = safeBase(baseUrl);
    this.#fetch = fetchImpl || globalThis.fetch;
    this.#timeout = timeoutMs;
    this.#sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** 반환: { data, cost, bytes?, contentType?, filename? } */
  async call(endpoint, { method = 'POST', params = {}, files = {}, json = false, output = 'json', timeoutMs } = {}) {
    const headers = { Accept: output === 'binary' ? '*/*' : 'application/json', Authorization: `Bearer ${this.#key}` };
    let url = this.#base + endpoint;
    const init = { method, headers, redirect: 'error' };
    if (method === 'GET') {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.append(k, String(v));
      const s = q.toString();
      if (s) url += (url.includes('?') ? '&' : '?') + s;
    } else if (json) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(params);
    } else {
      const form = new FormData();
      for (const [k, v] of Object.entries(params)) appendField(form, k, v);
      for (const [k, p] of Object.entries(files)) {
        const buf = await readFile(p);
        form.append(k, new Blob([buf]), basename(p));
      }
      init.body = form;
    }
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs || this.#timeout);
      let res;
      try {
        res = await this.#fetch(url, { ...init, signal: ctl.signal });
      } catch (e) {
        const timedOut = ctl.signal.aborted;
        throw new ApickError(timedOut ? '요청 시간이 초과되었습니다.' : redact(e && e.message || '네트워크 오류', this.#key), { code: timedOut ? 'APICK_TIMEOUT' : 'APICK_NETWORK' });
      } finally { clearTimeout(timer); }
      // 처리되지 않았음이 확실한 429·503 만 재시도한다(과금 요청의 중복 방지).
      if ((res.status === 429 || res.status === 503) && attempt < 2) {
        const wait = Math.min(Number(res.headers.get('retry-after')) || 2 * (attempt + 1), 20);
        await this.#sleep(wait * 1000);
        continue;
      }
      return await this.#read(res, output);
    }
  }

  async #read(res, output) {
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    const isJson = type.includes('json');
    if (output === 'binary' && res.ok && !isJson) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      const cd = res.headers.get('content-disposition') || '';
      const m = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(cd);
      return { data: null, cost: null, bytes, contentType: type.split(';')[0], filename: m ? decodeURIComponent(m[1]) : null };
    }
    const raw = await res.text();
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* 아래에서 처리 */ }
    // 자막처럼 본문 자체가 텍스트인 정상 응답은 {text} 로 감싼다.
    if (body === null && res.ok && raw.trim() && !isJson) return { data: { text: raw }, cost: null };
    if (body === null) throw new ApickError(`예상하지 못한 응답입니다 (HTTP ${res.status}).`, { status: res.status, code: 'APICK_INVALID_RESPONSE' });
    const msg = [body?.data?.error, body?.result?.error, body?.error, body?.message, body?.msg].find((x) => typeof x === 'string' && x.trim());
    const failed = !res.ok || body?.api?.success === false || body?.data?.error || body?.result?.error;
    if (failed) throw new ApickError(redact(msg || `요청이 실패했습니다 (HTTP ${res.status}).`, this.#key), { status: res.status, code: res.status === 401 ? 'APICK_AUTH' : 'APICK_API' });
    const data = body && Object.prototype.hasOwnProperty.call(body, 'data') ? body.data : body;
    const cost = body?.api?.cost ?? null;
    return { data, cost };
  }
}
