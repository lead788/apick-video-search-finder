// 선언형 레시피(recipe.json)를 실행하는 공통 엔진. 입력 읽기 → 검증 → 호출 → 정리 → 출력.
import { readFile, writeFile, mkdir, stat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, basename, dirname, resolve as resolvePath } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { parseCsv, toCsv } from './csv.mjs';
import { ApickClient, ApickError } from './client.mjs';

const COST_GUARD = 10; // 호출 수가 이보다 많으면 --yes 가 있어야 실행한다.

// ───────── 값 정규화 ─────────
const NORMALIZERS = {
  none: (v) => v,
  trim: (v) => v.trim(),
  digits: (v) => v.replace(/\D/g, ''),
  bizno10: (v) => { const d = v.replace(/\D/g, ''); if (d.length !== 10) throw new Error('사업자등록번호는 숫자 10자리여야 합니다'); return d; },
  crno13: (v) => { const d = v.replace(/\D/g, ''); if (d.length !== 13) throw new Error('법인등록번호는 숫자 13자리여야 합니다'); return d; },
  email: (v) => { const s = v.trim().toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new Error('이메일 형식이 아닙니다'); return s; },
  phone: (v) => { const d = v.replace(/[^\d+]/g, ''); if (d.replace(/\D/g, '').length < 8) throw new Error('전화번호 형식이 아닙니다'); return d; },
  carno: (v) => { const s = v.replace(/\s+/g, ''); if (!/^\d{2,3}[가-힣]\d{4}$/.test(s)) throw new Error('차량번호 형식이 아닙니다 (예: 12가3456)'); return s; },
  tracking: (v) => { const s = v.replace(/[\s-]/g, ''); if (!/^[0-9A-Za-z]{8,30}$/.test(s)) throw new Error('운송장번호 형식이 아닙니다'); return s; },
  url: (v) => {
    const s = /^https?:\/\//i.test(v.trim()) ? v.trim() : 'https://' + v.trim();
    let u; try { u = new URL(s); } catch { throw new Error('URL 형식이 아닙니다'); }
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) throw new Error('URL 형식이 아닙니다');
    return u.toString();
  },
  domain: (v) => { const s = v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(s)) throw new Error('도메인 형식이 아닙니다'); return s; },
  ip: (v) => { const s = v.trim(); if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(s) && !/^[0-9a-f:]+$/i.test(s)) throw new Error('IP 주소 형식이 아닙니다'); return s; },
  yyyymm: (v) => { const d = v.replace(/\D/g, ''); if (!/^(19|20)\d{2}(0[1-9]|1[0-2])$/.test(d)) throw new Error('YYYYMM 형식이어야 합니다'); return d; },
  lawd5: (v) => { const d = v.replace(/\D/g, ''); if (d.length !== 5) throw new Error('법정동코드 앞 5자리여야 합니다'); return d; },
  keyword: (v) => { const s = v.trim(); if (!s) throw new Error('검색어가 비어 있습니다'); if (s.length > 200) throw new Error('검색어는 200자 이내여야 합니다'); return s; },
  text: (v) => { if (!v.trim()) throw new Error('내용이 비어 있습니다'); return v; },
  asin: (v) => v.trim(),
  appid: (v) => { const d = v.replace(/\D/g, ''); if (!d) throw new Error('숫자 앱 ID 가 필요합니다'); return d; },
  symbols: (v) => v.trim().toUpperCase(),
  ym7: (v) => { const m = /^(\d{4})[-./]?(\d{2})$/.exec(v.trim()); if (!m) throw new Error('YYYY-MM 형식이어야 합니다'); return `${m[1]}-${m[2]}`; },
  date: (v) => { const m = /^(\d{4})[-./]?(\d{2})[-./]?(\d{2})$/.exec(v.trim()); if (!m) throw new Error('YYYY-MM-DD 형식이어야 합니다'); return `${m[1]}-${m[2]}-${m[3]}`; },
  coords: (v) => { const s = v.trim(); if (!/^-?\d+(\.\d+)?\s*[, ]\s*-?\d+(\.\d+)?/.test(s)) throw new Error('경도,위도 형식이어야 합니다'); return s; },
};

// ───────── 응답 탐색 ─────────
export function deepPick(data, keys, maxDepth = 5) {
  if (data === null || data === undefined) return undefined;
  const list = Array.isArray(keys) ? keys : [keys];
  for (const k of list) if (data && typeof data === 'object' && !Array.isArray(data) && Object.prototype.hasOwnProperty.call(data, k)) return data[k];
  let level = [data];
  for (let d = 0; d < maxDepth; d++) {
    const next = [];
    for (const node of level) {
      const kids = Array.isArray(node) ? node.slice(0, 3) : node && typeof node === 'object' ? Object.values(node) : [];
      for (const kid of kids) {
        if (kid && typeof kid === 'object') {
          if (!Array.isArray(kid)) for (const k of list) if (Object.prototype.hasOwnProperty.call(kid, k)) return kid[k];
          next.push(kid);
        }
      }
    }
    level = next;
    if (!level.length) break;
  }
  return undefined;
}

function pickChain(data, path) {
  // path 항목 "a.b" 는 점 경로로 따라간다. 그 외는 deepPick 후보.
  const plain = path.filter((p) => !p.includes('.'));
  const dotted = path.filter((p) => p.includes('.'));
  for (const d of dotted) {
    let cur = data;
    for (const seg of d.split('.')) { cur = cur && typeof cur === 'object' ? cur[Array.isArray(cur) && /^\d+$/.test(seg) ? Number(seg) : seg] : undefined; }
    if (cur !== undefined && cur !== '') return cur;
  }
  return plain.length ? deepPick(data, plain) : undefined;
}

// ───────── 서식 ─────────
const pad = (n) => String(n).padStart(2, '0');
function fmtValue(v, fmt) {
  if (v === undefined || v === null) return '';
  const [name, arg] = String(fmt || 'str').split(/:(.*)/s);
  switch (name) {
    case 'num': { if (v === '') return ''; const n = Number(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : ''; }
    case 'won': { if (v === '') return ''; const n = Number(String(v).replace(/[,원\s]/g, '')); return Number.isFinite(n) ? n.toLocaleString('en-US') : String(v); }
    case 'pct': { if (v === '') return ''; const n = Number(String(v).replace(/[%\s]/g, '')); return Number.isFinite(n) ? `${Math.round(n * 100) / 100}%` : String(v); }
    case 'date': { const s = String(v).trim(); const m = /^(\d{4})[-./]?(\d{2})[-./]?(\d{2})/.exec(s); return m ? `${m[1]}-${m[2]}-${m[3]}` : s; }
    case 'count': return Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : (v === '' ? 0 : 1));
    case 'first': return Array.isArray(v) ? fmtValue(v[0], 'str') : fmtValue(v, 'str');
    case 'join': return Array.isArray(v) ? v.map((x) => fmtValue(x, 'str')).join(arg ?? ' | ') : fmtValue(v, 'str');
    case 'cut': { const s = fmtValue(v, 'str'); const n = Number(arg) || 80; return s.length > n ? s.slice(0, n) + '…' : s; }
    case 're': { const m = new RegExp(arg ?? '', 'i').exec(String(v)); return m ? (m[1] !== undefined ? m[1] : m[0]).trim() : ''; }
    case 'sha8': return createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 8);
    case 'len': return String(v).length;
    case 'lower': return String(v).toLowerCase();
    case 'yn': return v === true || /^(y|yes|true|1)$/i.test(String(v)) ? 'Y' : 'N';
    default:
      if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim();
      if (typeof v === 'number' || typeof v === 'boolean') return v;
      if (Array.isArray(v)) return v.every((x) => x === null || typeof x !== 'object') ? v.join(' | ') : JSON.stringify(v);
      return JSON.stringify(v);
  }
}

// ───────── 템플릿 ─────────
function resolveTpl(tpl, ctx) {
  if (tpl === null || tpl === undefined) return tpl;
  if (Array.isArray(tpl)) return tpl.map((t) => resolveTpl(t, ctx)).filter((t) => t !== undefined);
  if (typeof tpl === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(tpl)) { const r = resolveTpl(v, ctx); if (r !== undefined) out[k] = r; }
    return out;
  }
  if (typeof tpl !== 'string') return tpl;
  const whole = /^\{([^{}]+)\}$/.exec(tpl);
  const one = (ref) => {
    if (ref === 'input') return ctx.input;
    if (ref === 'input.year') return String(ctx.input).slice(0, 4);
    if (ref === 'input.month') return String(ctx.input).slice(4, 6);
    if (/^input\.\d+$/.test(ref)) return String(ctx.input).split(/[,\s]+/)[Number(ref.slice(6))];
    if (ref.startsWith('col.')) return ctx.extra ? ctx.extra[ref.slice(4)] : undefined;
    if (ref.startsWith('opt.')) return ctx.opt[ref.slice(4)];
    if (ref.startsWith('@')) { const [id, keys] = ref.slice(1).split(/:(.*)/s); return pickChain(ctx.steps[id], (keys || '').split('|')); }
    return undefined;
  };
  if (whole) { const r = one(whole[1]); return r === '' ? undefined : r; }
  const s = tpl.replace(/\{([^{}]+)\}/g, (_, ref) => { const r = one(ref); return r === undefined || r === null ? '' : String(r); });
  return s === '' ? undefined : s;
}

function cond(row, c) {
  const v = row[c.col];
  const s = v === undefined || v === null ? '' : String(v);
  const n = s === '' ? NaN : Number(String(v).replace(/[,%원\s]/g, ''));
  switch (c.op) {
    case 'eq': return s === String(c.value);
    case 'ne': return s !== String(c.value);
    case 'contains': return s.includes(String(c.value));
    case 'notcontains': return !s.includes(String(c.value));
    case 'gt': return Number.isFinite(n) && n > Number(c.value);
    case 'ge': return Number.isFinite(n) && n >= Number(c.value);
    case 'lt': return s !== '' && Number.isFinite(n) && n < Number(c.value);
    case 'le': return s !== '' && Number.isFinite(n) && n <= Number(c.value);
    case 'empty': return s === '';
    case 'notempty': return s !== '';
    case 'regex': return new RegExp(c.value).test(s);
    case 'in': return String(c.value).split('|').includes(s);
    default: return false;
  }
}

// ───────── 입력 읽기 ─────────
const BIN_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.pdf', '.gif', '.bmp', '.tif', '.tiff', '.mp3', '.wav', '.m4a', '.docx']);

async function readItems(recipe, positional, values, io) {
  const inp = recipe.input || { type: 'none' };
  if (inp.type === 'none') return [{ raw: '', label: '' }];
  const out = [];
  const stdinText = async () => (io.stdin ? await io.stdin() : '');
  if (inp.type === 'text') {
    let text;
    if (values.text !== undefined) text = values.text;
    else if (positional[0] === '-') text = await stdinText();
    else if (positional[0] && existsSync(positional[0])) text = await readFile(positional[0], 'utf8');
    else text = positional.join(' ');
    return [{ raw: text, label: text.slice(0, 30).replace(/\s+/g, ' ') }];
  }
  if (inp.type === 'file') {
    for (const p of positional) {
      if (!existsSync(p)) { out.push({ raw: p, label: p, error: '파일을 찾을 수 없습니다' }); continue; }
      const st = await stat(p);
      if (st.isDirectory()) {
        for (const f of (await readdir(p)).sort()) if (BIN_EXT.has(extname(f).toLowerCase())) out.push({ raw: join(p, f), label: f });
      } else out.push({ raw: p, label: basename(p) });
    }
    return out;
  }
  // csv / lines
  const srcs = positional.length ? positional : (io.stdin && !io.isTTY ? ['-'] : []);
  for (const a of srcs) {
    if (a === '-' || (existsSync(a) && (await stat(a)).isFile())) {
      const text = a === '-' ? await stdinText() : await readFile(a, 'utf8');
      const ext = extname(a).toLowerCase();
      if (inp.type === 'csv' && (ext === '.csv' || ext === '.tsv' || /[,\t]/.test((text.split(/\r?\n/, 1)[0] || '')))) {
        const rows = parseCsv(text);
        if (!rows.length) continue;
        const head = rows[0].map((h) => h.trim());
        const want = [values.col, inp.column, ...(inp.alias || [])].filter(Boolean);
        let idx = head.findIndex((h) => want.includes(h));
        let body = rows.slice(1);
        if (idx < 0) {
          if (head.length === 1 && !values.col) { idx = 0; if (!want.includes(head[0]) && NORMALIZE_OK(inp, head[0])) body = rows; }
          else { out.push({ raw: '', label: a, error: `CSV 에서 '${want[0]}' 열을 찾을 수 없습니다 (열: ${head.join(', ')})` }); continue; }
        }
        for (const r of body) { const v = (r[idx] ?? '').trim(); if (v) out.push({ raw: v, label: v, extra: Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])) }); }
      } else {
        for (const line of text.split(/\r?\n/)) { const v = line.trim(); if (v && !v.startsWith('#')) out.push({ raw: v, label: v }); }
      }
    } else out.push({ raw: a.trim(), label: a.trim() });
  }
  return out;
}
function NORMALIZE_OK(inp, v) { try { (NORMALIZERS[inp.normalize || 'none'])(v); return true; } catch { return false; } }

// ───────── 실행 ─────────
async function runStep(client, step, ctx) {
  const params = Object.fromEntries(Object.entries(resolveTpl(step.params || {}, ctx) || {}).filter(([, v]) => v !== ''));
  // 쉼표 등으로 받은 목록 옵션을 서버가 받는 줄바꿈 목록으로 바꾼다.
  for (const [k, sep] of Object.entries(step.splitParams || {})) {
    if (params[k] !== undefined) params[k] = String(params[k]).split(sep).map((x) => x.trim()).filter(Boolean).join('\n');
  }
  const filesT = resolveTpl(step.files || {}, ctx) || {};
  const endpoint = resolveTpl(step.endpoint, ctx);
  const res = await client.call(endpoint, { method: step.method || 'POST', params, files: filesT, json: step.body === 'json', output: step.output || 'json', timeoutMs: step.timeoutMs });
  return res;
}

function doneStatus(v) { return /^(done|completed|complete|success|succeeded|finished|ready|완료)$/i.test(String(v ?? '')); }
function failStatus(v) { return /^(failed|fail|error|cancelled|canceled|실패|취소)$/i.test(String(v ?? '')); }

async function runPoll(client, step, first, ctx, sleep) {
  const p = step.poll;
  const id = pickChain(first.data, p.idFrom || ['job_id', 'jobId', 'id']);
  if (!id) throw new Error('작업 ID 를 응답에서 찾지 못했습니다');
  for (let i = 0; i < (p.maxTries || 40); i++) {
    await sleep(p.intervalMs ?? 3000);
    const st = await client.call(p.statusEndpoint.replace('{job_id}', encodeURIComponent(id)), { method: 'GET', output: 'json' });
    const status = pickChain(st.data, p.statusKey || ['status', 'state']);
    if (failStatus(status)) throw new Error(`작업이 실패했습니다 (${status})`);
    if (doneStatus(status)) {
      if (p.resultEndpoint) return await client.call(p.resultEndpoint.replace('{job_id}', encodeURIComponent(id)), { method: 'GET', output: p.resultOutput || 'json' });
      return st;
    }
  }
  throw new Error('작업 완료를 기다리다 시간이 초과되었습니다 (작업 ID: ' + id + ')');
}

async function processItem(recipe, client, item, opt, outdir, sleep, writeBin) {
  const ctx = { input: item.value, opt, steps: {}, extra: item.extra };
  let cost = 0;
  let saved = '';
  for (const step of recipe.steps) {
    if (step.when) {
      const probe = { v: resolveTpl('{' + step.when.ref + '}', ctx) };
      if (!cond({ v: probe.v }, { col: 'v', op: step.when.op, value: step.when.value })) { ctx.steps[step.id] = undefined; continue; }
    }
    let res = await runStep(client, step, ctx);
    if (step.poll) res = await runPoll(client, step, res, ctx, sleep);
    if (typeof res.cost === 'number') cost += res.cost;
    if (res.bytes) {
      const ext = step.saveExt || (res.filename ? extname(res.filename).slice(1) : 'bin');
      const safe = String(item.label || 'out').replace(/[^\w가-힣.-]+/g, '_').slice(0, 60);
      const name = `${recipe.bin}_${safe}.${ext}`.replace(/\.\./g, '.');
      saved = await writeBin(outdir, name, res.bytes);
      ctx.steps[step.id] = { 저장파일: saved, 파일크기: res.bytes.length };
    } else if (step.saveText && res.data) {
      const txt = pickChain(res.data, step.saveText.path);
      const safe = String(item.label || 'out').replace(/[^\w가-힣.-]+/g, '_').slice(0, 60);
      saved = txt ? await writeBin(outdir, `${recipe.bin}_${safe}.${step.saveText.ext || 'txt'}`.replace(/\.\./g, '.'), Buffer.from(String(txt), 'utf8')) : '';
      ctx.steps[step.id] = { ...res.data, 저장파일: saved };
    } else ctx.steps[step.id] = res.data;
  }
  return { ctx, cost, saved };
}

function buildRows(recipe, item, ctx, cost) {
  const base = recipe.noInputColumn ? {} : { 입력값: item.label ?? item.value };
  const colsFor = (scopeData, rootCtx, idx) => {
    const row = {};
    for (const c of recipe.columns) {
      let v;
      const p = c.path || [];
      if (p[0] === '$input') v = item.value;
      else if (p[0] === '$cost') v = cost;
      else if (p[0] === '$index') v = idx + 1;
      else if (p[0] === '$extra') v = item.extra ? item.extra[p[1]] : undefined;
      else if (p[0] === '$const') v = p[1];
      else if (p[0] === '$raw') v = scopeData !== undefined && recipe.rows && (c.scope || 'item') === 'item' ? scopeData : rootCtx.steps[c.step || recipe.steps[recipe.steps.length - 1].id];
      else {
        const scope = c.scope || (recipe.rows ? 'item' : 'root');
        const src = scope === 'item' ? scopeData : rootCtx.steps[c.step || recipe.steps[recipe.steps.length - 1].id];
        v = c.join ? c.path.map((k) => fmtValue(pickChain(src, [k]), 'str')).filter(Boolean).join(c.join) : pickChain(src, p);
      }
      row[c.name] = c.join ? v : fmtValue(v, c.fmt);
      if (row[c.name] === '' && c.default !== undefined) row[c.name] = c.default;
    }
    return row;
  };
  if (!recipe.rows) return [{ ...base, ...colsFor(undefined, ctx, 0) }];
  const src = ctx.steps[recipe.rows.step || recipe.steps[recipe.steps.length - 1].id];
  let list = pickChain(src, recipe.rows.path);
  if (!Array.isArray(list)) list = list && typeof list === 'object' ? Object.entries(list).map(([k, v]) => (v && typeof v === 'object' ? { _key: k, ...v } : { _key: k, _value: v })) : [];
  const max = recipe.rows.max || 200;
  return list.slice(0, max).map((el, i) => ({ ...base, ...colsFor(el !== null && typeof el === 'object' ? el : { _value: el }, ctx, i) }));
}

function applyFlags(recipe, rows) {
  if (!recipe.flags || !recipe.flags.length) return;
  for (const r of rows) {
    const hit = recipe.flags.filter((f) => f.when.every((c) => cond(r, c))).map((f) => f.label);
    r['플래그'] = hit.join(' / ');
  }
}

function summarize(recipe, rows, meta) {
  const lines = [];
  const ok = rows.filter((r) => !String(r['처리상태']).startsWith('오류'));
  lines.push(`총 ${meta.inputs}건 입력, 성공 ${meta.okInputs}건, 실패 ${meta.failInputs}건, 결과 행 ${rows.length}개` + (meta.cost ? `, 사용 포인트 ${meta.cost.toLocaleString('en-US')}` : ''));
  for (const s of recipe.summary || []) {
    const t = s.title || s.type;
    const nums = ok.filter((r) => r[s.col] !== undefined && r[s.col] !== null && r[s.col] !== '').map((r) => Number(String(r[s.col]).replace(/[,%원\s]/g, ''))).filter((x) => Number.isFinite(x));
    if (s.type === 'count_by') {
      const m = new Map(); for (const r of ok) { const k = String(r[s.col] ?? '') || '(없음)'; m.set(k, (m.get(k) || 0) + 1); }
      lines.push(`${t}: ` + [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${k} ${c}건`).join(', '));
    } else if (s.type === 'sum') lines.push(`${t}: ${nums.reduce((a, b) => a + b, 0).toLocaleString('en-US')}`);
    else if (s.type === 'avg') lines.push(`${t}: ${nums.length ? (Math.round(nums.reduce((a, b) => a + b, 0) / nums.length * 100) / 100).toLocaleString('en-US') : '-'}`);
    else if (s.type === 'min') lines.push(`${t}: ${nums.length ? Math.min(...nums).toLocaleString('en-US') : '-'}`);
    else if (s.type === 'max') lines.push(`${t}: ${nums.length ? Math.max(...nums).toLocaleString('en-US') : '-'}`);
    else if (s.type === 'flagged') lines.push(`${t}: ${rows.filter((r) => r['플래그']).length}건`);
    else if (s.type === 'changed') lines.push(`${t}: ${rows.filter((r) => r['변동']).length}건`);
    else if (s.type === 'unique') lines.push(`${t}: ${new Set(ok.map((r) => r[s.col])).size}종`);
  }
  return lines;
}

function mdTable(columns, rows) {
  const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  return ['| ' + columns.join(' | ') + ' |', '| ' + columns.map(() => '---').join(' | ') + ' |', ...rows.map((r) => '| ' + columns.map((c) => cell(r[c])).join(' | ') + ' |')].join('\n');
}
const htmlEsc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function render(format, recipe, columns, rows, summaryLines) {
  if (format === 'json') return JSON.stringify({ 요약: summaryLines, 결과: rows }, null, 2) + '\n';
  if (format === 'csv') return toCsv(columns, rows);
  if (format === 'html') {
    return `<!doctype html><meta charset="utf-8"><title>${htmlEsc(recipe.title)}</title><style>body{font:14px/1.5 system-ui,sans-serif;margin:24px}table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f3f4f6}</style><h1>${htmlEsc(recipe.title)}</h1><ul>${summaryLines.map((l) => `<li>${htmlEsc(l)}</li>`).join('')}</ul><table><tr>${columns.map((c) => `<th>${htmlEsc(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${columns.map((c) => `<td>${htmlEsc(r[c])}</td>`).join('')}</tr>`).join('')}</table>\n`;
  }
  return `# ${recipe.title}\n\n${summaryLines.map((l) => `- ${l}`).join('\n')}\n\n${mdTable(columns, rows)}\n`;
}

async function applyWatch(recipe, rows, statePath, save) {
  const w = recipe.watch; if (!w) return;
  let prev = {};
  try { prev = JSON.parse(await readFile(statePath, 'utf8')); } catch { /* 첫 실행 */ }
  const next = { ...prev };
  for (const r of rows) {
    if (String(r['처리상태']).startsWith('오류')) { r['변동'] = ''; continue; }
    const key = w.key.map((k) => r[k]).join('|');
    const cur = Object.fromEntries(w.fields.map((f) => [f, r[f] ?? '']));
    const old = prev[key];
    if (!old) r['변동'] = Object.keys(prev).length || w.markFirstRun ? '신규' : '최초 기록';
    else {
      const diffs = w.fields.filter((f) => String(old[f] ?? '') !== String(cur[f])).map((f) => `${f}: ${old[f] || '(없음)'} → ${cur[f] || '(없음)'}`);
      r['변동'] = diffs.length ? '변경 (' + diffs.join('; ') + ')' : '';
    }
    next[key] = cur;
  }
  if (save) { await mkdir(dirname(statePath), { recursive: true }); await writeFile(statePath, JSON.stringify(next, null, 2)); }
}

async function loadDotenv(cwd, env) {
  try {
    const text = await readFile(join(cwd, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* .env 없음 */ }
}

export function helpText(recipe) {
  const o = (recipe.options || []).map((x) => `  --${x.name} <값>   ${x.help || ''}${x.default !== undefined ? ` (기본: ${x.default})` : ''}`).join('\n');
  return `${recipe.title}\n${recipe.description}\n\n사용법: ${recipe.bin} ${recipe.usage || '<입력>'} [옵션]\n\n옵션:\n${o ? o + '\n' : ''}  --out <파일>        결과 저장 (확장자 csv·json·md·html 로 형식 결정)\n  --format <형식>     csv | json | md | html (기본 md)\n  --outdir <폴더>     파일 결과(PDF·이미지 등) 저장 폴더 (기본 ./out)\n  --col <열 이름>     CSV 입력 열 이름\n  --limit <N>         앞의 N건만 처리\n  --delay <ms>        호출 사이 대기 (기본 0)\n  --state <파일>      변동 비교용 상태 파일${recipe.watch ? '' : ' (이 도구는 사용 안 함)'}\n  --no-save           상태 파일을 갱신하지 않음\n  --dry-run           호출하지 않고 요청 계획만 출력\n  --yes               ${COST_GUARD}건 초과·고비용 호출 확인\n  -h, --help          도움말\n\n환경변수: APICK_API_KEY (필수), APICK_BASE_URL (선택, https 만)\n`;
}

export async function main(recipe, argv, deps = {}) {
  const out = deps.stdout || ((s) => process.stdout.write(s));
  const err = deps.stderr || ((s) => process.stderr.write(s));
  const env = deps.env || process.env;
  const cwd = deps.cwd || process.cwd();
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const options = {
    out: { type: 'string' }, format: { type: 'string' }, outdir: { type: 'string' }, col: { type: 'string' }, limit: { type: 'string' },
    delay: { type: 'string' }, state: { type: 'string' }, 'no-save': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, text: { type: 'string' },
  };
  for (const o of recipe.options || []) options[o.name] = { type: 'string' };
  let parsed;
  try { parsed = parseArgs({ args: argv, options, allowPositionals: true }); } catch (e) { err(`옵션 오류: ${e.message}\n`); return 2; }
  const v = parsed.values;
  if (v.help) { out(helpText(recipe)); return 0; }

  const opt = {};
  for (const o of recipe.options || []) {
    let val = v[o.name] ?? o.default;
    if (val === undefined && o.required) { err(`--${o.name} 값이 필요합니다.\n`); return 2; }
    if (val !== undefined && o.normalize) { try { val = NORMALIZERS[o.normalize](String(val)); } catch (e) { err(`--${o.name}: ${e.message}\n`); return 2; } }
    if (val !== undefined && o.choices && !o.choices.includes(String(val))) { err(`--${o.name} 은(는) ${o.choices.join(' | ')} 중 하나여야 합니다.\n`); return 2; }
    opt[o.name] = val === undefined ? undefined : String(val);
  }
  const format = v.format || (v.out ? extname(v.out).slice(1).toLowerCase() : '') || recipe.defaultFormat || 'md';
  if (!['csv', 'json', 'md', 'html'].includes(format)) { err('--format 은 csv, json, md, html 중 하나여야 합니다.\n'); return 2; }

  let items;
  try { items = await readItems(recipe, parsed.positionals, v, deps.io || { stdin: deps.stdin, isTTY: true }); } catch (e) { err(`입력을 읽지 못했습니다: ${e.message}\n`); return 2; }
  if (v.limit) { const n = Number(v.limit); if (!Number.isInteger(n) || n < 1) { err('--limit 은 1 이상의 정수여야 합니다.\n'); return 2; } items = items.slice(0, n); }
  if (!items.length) { err(`처리할 입력이 없습니다. 사용법: ${recipe.bin} ${recipe.usage || '<입력>'}\n`); return 2; }

  const norm = NORMALIZERS[(recipe.input && recipe.input.normalize) || 'none'];
  for (const it of items) {
    if (it.error) continue;
    try { it.value = recipe.input.type === 'file' ? it.raw : norm(String(it.raw)); } catch (e) { it.error = e.message; }
  }
  const valid = items.filter((i) => !i.error);
  const callsPer = recipe.steps.filter((s) => !s.when).length || 1;
  const totalCalls = valid.length * callsPer;

  if (v['dry-run']) {
    out(`[dry-run] 입력 ${items.length}건 (유효 ${valid.length}건), 예상 호출 ${totalCalls}회. 실제 호출은 하지 않습니다.\n`);
    for (const it of valid.slice(0, 3)) {
      const ctx = { input: it.value, opt, steps: {}, extra: it.extra };
      for (const s of recipe.steps) out(`  ${s.method || 'POST'} ${resolveTpl(s.endpoint, ctx)} ${JSON.stringify(resolveTpl(s.params || {}, ctx))}${s.files ? ' files=' + JSON.stringify(resolveTpl(s.files, ctx)) : ''}\n`);
    }
    for (const it of items.filter((i) => i.error)) out(`  입력 오류: ${it.label} — ${it.error}\n`);
    return 0;
  }
  if ((totalCalls > COST_GUARD || recipe.highCost) && !v.yes) {
    err(`${recipe.highCost ? '이 도구는 건당 포인트 소모가 큽니다. ' : ''}${totalCalls}회 호출 시 포인트가 차감됩니다. 계속하려면 --yes 를 붙이세요. (먼저 --dry-run 으로 확인할 수 있습니다)\n`);
    return 2;
  }

  await loadDotenv(cwd, env);
  let client;
  try { client = deps.client || new ApickClient({ apiKey: env.APICK_API_KEY, baseUrl: env.APICK_BASE_URL || undefined, fetchImpl: deps.fetchImpl, sleep }); } catch (e) { err(`${e.message}\n`); return 2; }

  const outdir = v.outdir || join(cwd, 'out');
  const writeBin = deps.writeBin || (async (dir, name, bytes) => { await mkdir(dir, { recursive: true }); const p = join(dir, name); await writeFile(p, bytes); return p; });
  const delay = Number(v.delay || 0) || 0;
  const rows = [];
  let okInputs = 0, failInputs = 0, cost = 0;
  const failMsg = (e) => (e instanceof ApickError ? e.message : (e && e.message) || String(e));
  const baseCols = recipe.noInputColumn ? [] : ['입력값'];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.error) { failInputs++; rows.push({ ...(recipe.noInputColumn ? {} : { 입력값: it.label }), 처리상태: `오류: ${it.error}` }); continue; }
    if (i > 0 && delay) await sleep(delay);
    try {
      const r = await processItem(recipe, client, it, opt, outdir, sleep, writeBin);
      cost += r.cost;
      const made = buildRows(recipe, it, r.ctx, r.cost);
      for (const row of made) row['처리상태'] = '완료';
      if (!made.length) made.push({ ...(recipe.noInputColumn ? {} : { 입력값: it.label }), 처리상태: '완료 (결과 없음)' });
      rows.push(...made); okInputs++;
    } catch (e) {
      failInputs++;
      rows.push({ ...(recipe.noInputColumn ? {} : { 입력값: it.label }), 처리상태: `오류: ${failMsg(e)}` });
    }
  }
  applyFlags(recipe, rows);
  const statePath = v.state || join(cwd, '.apick-state', `${recipe.bin}.json`);
  await applyWatch(recipe, rows, statePath, !v['no-save']);
  const columns = [...baseCols, ...recipe.columns.map((c) => c.name)];
  if (recipe.flags && recipe.flags.length) columns.push('플래그');
  if (recipe.watch) columns.push('변동');
  columns.push('처리상태');
  const summaryLines = summarize(recipe, rows, { inputs: items.length, okInputs, failInputs, cost });
  const text = render(format, recipe, columns, rows, summaryLines);
  if (v.out) { await mkdir(dirname(resolvePath(v.out)), { recursive: true }); await writeFile(v.out, text); out(summaryLines.join('\n') + `\n결과를 ${v.out} 에 저장했습니다.\n`); }
  else out(text);
  return failInputs && !okInputs ? 1 : 0;
}
