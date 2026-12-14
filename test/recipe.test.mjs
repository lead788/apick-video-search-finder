import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../lib/engine.mjs';
import { ApickError } from '../lib/client.mjs';

const recipe = JSON.parse(readFileSync(new URL('../recipe.json', import.meta.url), 'utf8'));
const fx = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'));

function mockClient(calls, failWith) {
  return {
    async call(endpoint, o) {
      calls.push({ endpoint, method: o.method || 'POST', params: o.params || {}, files: o.files || {} });
      if (failWith) throw new ApickError(failWith);
      const key = Object.keys(fx.mock).find((k) => k === endpoint) || Object.keys(fx.mock).find((k) => endpoint.startsWith(k));
      const m = fx.mock[key];
      if (m.__binary) return { data: null, cost: m.cost ?? null, bytes: new Uint8Array(Buffer.from(m.__binary, 'base64')), contentType: 'application/pdf', filename: m.filename || 'result.pdf' };
      return { data: m.data !== undefined ? m.data : m, cost: m.cost ?? null };
    },
  };
}

async function run(argv, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'apick-t-'));
  let out = '', err = '';
  const calls = [];
  const input = extra.input ? extra.input(dir) : [];
  const code = await main(recipe, [...input, ...argv, '--no-save', '--state', join(dir, 's.json'), '--outdir', join(dir, 'out')], {
    stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, env: extra.env || { APICK_API_KEY: 'apick-mock-key-0001' }, cwd: dir,
    client: extra.noClient ? undefined : mockClient(calls, extra.fail), sleep: async () => {}, stdin: async () => '', writeBin: async (d, name) => join('out', name),
  });
  rmSync(dir, { recursive: true, force: true });
  return { code, out, err, calls };
}

function sampleInput(dir) {
  if (fx.sampleKind === 'none') return [];
  const f = join(dir, fx.sampleFile);
  if (fx.sampleKind === 'text') writeFileSync(f, fx.sampleText, 'utf8');
  else if (fx.sampleKind === 'file') writeFileSync(f, Buffer.from('mock-bytes'));
  else if (fx.sampleKind === 'csv') writeFileSync(f, fx.sampleCsv, 'utf8');
  else writeFileSync(f, fx.sampleValues.join('\n') + '\n', 'utf8');
  return fx.sampleKind === 'none' ? [] : [f];
}
const optArgs = Object.entries(fx.sampleOptions || {}).flatMap(([k, v]) => ['--' + k, String(v)]);

test('샘플 입력 결과가 기대한 결과와 같다', async () => {
  const r = await run(['--format', 'json', '--yes', ...optArgs], { input: sampleInput });
  assert.equal(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.deepEqual(parsed.결과, fx.expectedRows);
});

test('핵심 값이 올바르게 추출된다', async () => {
  const r = await run(['--format', 'json', '--yes', ...optArgs], { input: sampleInput });
  const first = JSON.parse(r.out).결과[0];
  for (const [k, v] of Object.entries(fx.expect)) assert.equal(String(first[k]), String(v), k);
});

test('요청 형식이 올바르다', async () => {
  const r = await run(['--format', 'json', '--yes', ...optArgs], { input: sampleInput });
  assert.ok(r.calls.length >= 1);
  assert.deepEqual(r.calls.map((c) => c.endpoint), fx.expectedEndpoints);
  assert.deepEqual(r.calls[0].params, fx.expectedFirstParams);
});

test('API 오류는 오류 행으로 남고 종료 코드가 1이다', async () => {
  const r = await run(['--format', 'json', '--yes', ...optArgs], { input: sampleInput, fail: '모의 오류' });
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.out).결과[0].처리상태, /^오류: 모의 오류/);
});

test('--dry-run 은 호출하지 않는다', async () => {
  const r = await run(['--dry-run', ...optArgs], { input: sampleInput });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /dry-run/);
});

test('API 키가 없으면 종료 코드 2', async () => {
  const r = await run(['--yes', ...optArgs], { input: sampleInput, noClient: true, env: {} });
  assert.equal(r.code, 2);
  assert.match(r.err, /APICK_API_KEY/);
});

test('도움말이 출력된다', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /사용법/);
});
