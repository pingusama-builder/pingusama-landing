import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { HEAD } from '@/app/api/threadsave-sync/hero/route';
import { PUT } from '@/app/api/threadsave-sync/hero/[archiveCode]/route';
import { GET as getImage } from '@/app/api/threadsave-admin/hero/[version]/route';
import { GET as library, POST as textSync } from '@/app/api/threadsave-sync/route';
import { threadsaveRepository } from '@/lib/db/threadsave';
import { digest, type HeroIndex, type Snapshot } from '@/lib/threadsave-sync';
import { snapshot } from '../fixtures/threadsave';
import { other, owner, proposalDb } from '../isolated/proposal-db';
import { rest } from '../isolated/proposal-rest';

const user = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({ getCurrentUser: user, isAdmin: (u: { admin: boolean }) => u.admin }));
const token = 'a'.repeat(64);
const url = 'https://pingu.test/api/threadsave-sync';
const auth = { authorization: 'Bearer ' + token };
let db: Awaited<ReturnType<typeof proposalDb>>;
let jpeg: Buffer;
let saved: Snapshot;
let broken = '';
const photo = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#b1057b' } });

function put(body = jpeg, headers: Record<string, string> = {}, archiveCode = 'ROOT123') {
  return PUT(new Request(url + '/hero/' + archiveCode, {
    method: 'PUT', body: new Uint8Array(body), headers: {
      ...auth, 'content-type': 'image/jpeg', 'x-threadsave-device': saved.device_id,
      'x-threadsave-revision': String(saved.revision), 'x-content-sha256': digest(body), ...headers,
    },
  }), { params: Promise.resolve({ archiveCode }) });
}
async function publish() {
  const res = await textSync(new Request(url, { method: 'POST', body: JSON.stringify(saved),
    headers: { ...auth, 'content-type': 'application/json' } }));
  expect(res.status).toBe(200);
  expect((await res.json()).revision).toBe(saved.revision);
}
async function index(): Promise<HeroIndex> { return (await (await library()).json()).heroes; }
function get(version: string) {
  return getImage(new Request('https://pingu.test/api/threadsave-admin/hero/' + version, { headers: auth }),
    { params: Promise.resolve({ version }) });
}

beforeAll(async () => {
  db = await proposalDb();
  jpeg = await photo(384, 512).jpeg().toBuffer();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (new URL(req.url).origin !== 'https://fixture.test') throw Error('Network disabled');
    if (broken && req.url.endsWith(broken)) return Response.json({ message: 'private error' }, { status: 503 });
    return rest(db, req);
  });
}, 60000);
beforeEach(async () => {
  broken = '';
  user.mockResolvedValue({ id: owner, admin: true });
  await db.exec('TRUNCATE threadsave_heroes');
  await threadsaveRepository.admin(owner, 'rotate', digest(token));
  saved = snapshot() as Snapshot;
  await publish();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db?.close();
});

it('advertises the Android protocol and acknowledges the exact JPEG once, including after a lost response', async () => {
  const discovery = HEAD();
  expect(discovery.status).toBe(200);
  expect(discovery.headers.get('x-threadsave-hero-version')).toBe('1');
  expect(discovery.headers.get('cache-control')).toContain('no-store');
  expect(await discovery.text()).toBe('');
  const attempts = await Promise.all([put(), put(), put()]);
  for (const res of attempts) expect(res.status).toBe(200);
  const receipts = await Promise.all(attempts.map(r => r.json()));
  const ack = { archive_code: 'ROOT123', revision: 1, bytes: jpeg.length, sha256: digest(jpeg), accepted_at: expect.any(String) };
  expect(receipts[0]).toEqual(ack);
  expect(receipts[1]).toEqual(receipts[0]);
  expect(receipts[2]).toEqual(receipts[0]);
  const { versions, used_bytes } = await index();
  expect(used_bytes).toBe(jpeg.length);
  expect(versions.ROOT123).toMatch(/^[a-f0-9-]{36}$/);
  const response = await get(versions.ROOT123);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  expect(response.headers.get('content-type')).toBe('image/jpeg');
  expect(Buffer.from(await response.arrayBuffer()).equals(jpeg)).toBe(true);
  const data = await (await library()).json();
  expect(data.archives).toEqual(saved.archives);
  expect(JSON.stringify(data)).not.toContain(jpeg.toString('base64'));
  expect(data).not.toHaveProperty('key_hash');
  expect(data).not.toHaveProperty('device_id');
});

it('rejects malformed, unpaired, stale and cross-device writes and rechecks revocation at commit', async () => {
  for (const header of ['', 'Bearer invalid', 'Bearer ' + 'c'.repeat(64)]) {
    expect((await put(jpeg, { authorization: header })).status).toBe(401);
  }
  expect((await put(jpeg, {}, '../invalid')).status).toBe(400);
  expect((await put(jpeg, {}, 'not-in-library')).status).toBe(409);
  expect((await put(jpeg, { 'x-threadsave-device': 'different' })).status).toBe(409);
  expect((await put(jpeg, { 'x-threadsave-device': 'bad.device' })).status).toBe(400);
  for (const v of ['0', '01', '1e0', '-1', '1.5', '9007199254740992']) {
    expect((await put(jpeg, { 'x-threadsave-revision': v })).status).toBe(400);
  }
  expect((await put(jpeg, { 'x-threadsave-revision': '2' })).status).toBe(409);
  saved.revision++;
  await publish();
  expect((await put(jpeg, { 'x-threadsave-revision': '1' })).status).toBe(409);
  await threadsaveRepository.admin(owner, 'revoke', null);
  expect((await put()).status).toBe(401);
  const result = await db.query('SELECT threadsave_put_hero($1,$2,2,$3,$4,$5) AS r',
    [digest(token), saved.device_id, 'ROOT123', digest(jpeg), jpeg.toString('base64')]);
  expect(result.rows).toEqual([{ r: { status: 401 } }]);
  expect(await index()).toEqual({ versions: {}, used_bytes: 0 });
});

it('enforces both byte caps, the incoming hash, JPEG decoding, dimensions and metadata removal', async () => {
  expect((await put(jpeg, { 'content-type': 'image/png' })).status).toBe(415);
  expect((await put(jpeg, { 'x-content-sha256': digest('bogus') })).status).toBe(400);
  expect((await put(jpeg, { 'x-content-sha256': 'invalid' })).status).toBe(400);
  expect((await put(jpeg, { 'content-length': '50001' })).status).toBe(413);
  expect((await put(Buffer.alloc(50_001))).status).toBe(413);
  expect((await put(Buffer.alloc(50_001), { 'content-length': '20' })).status).toBe(413);
  for (const invalid of [Buffer.from(''), Buffer.from('not an image'), Buffer.from('ffd8ff00ffd9', 'hex'),
    Buffer.concat([jpeg.subarray(0, jpeg.length / 2), Buffer.from('ffd9', 'hex')]), await photo(30, 30).png().toBuffer(),
    await photo(513, 10).jpeg().toBuffer(), await photo(12, 513).jpeg().toBuffer(),
    await photo(1024, 1024).jpeg().toBuffer(), await photo(30, 30).withExif({ IFD0: { Artist: 'PRIVATE' } }).jpeg().toBuffer()]) {
    expect((await put(invalid)).status).toBe(400);
  }
  expect((await index()).used_bytes).toBe(0);
});

it('serves bytes only to the current administrator who owns the library, never the phone, a guest or another admin', async () => {
  expect((await put()).status).toBe(200);
  const version = (await index()).versions.ROOT123;
  user.mockResolvedValue(null);
  expect((await get(version)).status).toBe(401);
  user.mockResolvedValue({ id: owner, admin: false });
  expect((await get(version)).status).toBe(401);
  user.mockResolvedValue({ id: other, admin: true });
  expect((await get(version)).status).toBe(404);
  expect((await library()).status).toBe(403);
  user.mockResolvedValue({ id: owner, admin: true });
  expect((await get('invalid')).status).toBe(404);
  await threadsaveRepository.admin(owner, 'revoke', null);
  expect((await get(version)).status).toBe(200);
  await db.query("UPDATE auth.users SET raw_app_meta_data='{}' WHERE id=$1", [owner]);
  try { expect((await get(version)).status).toBe(404); }
  finally { await db.query("UPDATE auth.users SET raw_app_meta_data=$1 WHERE id=$2", [JSON.stringify({ role: 'admin' }), owner]); }
});

it('handles root-only media identity, signature rotation, trash, restore, replacement and removal', async () => {
  const archive = saved.archives[0], root = archive.posts[0], first = root.media[0];
  archive.posts.unshift({ ...root, code: 'reply1', url: 'https://www.threads.com/t/reply1' });
  root.media = [{ kind: 'video', url: 'https://s.cdninstagram.com/v.mp4' }];
  saved.revision++; await publish();
  expect((await put()).status).toBe(409);
  root.media.push(first, { kind: 'image', url: 'https://s.cdninstagram.com/b.jpg' });
  saved.revision++; await publish();
  expect((await put()).status).toBe(200);
  const v1 = (await index()).versions.ROOT123;
  first.url = 'https://s.cdninstagram.com/a.jpg?oe=00000000&new=1#signed';
  saved.revision++; await publish();
  expect((await index()).versions.ROOT123).toBe(v1);
  expect((await get(v1)).status).toBe(200);
  archive.deletedAt = 6000;
  saved.revision++; await publish();
  expect((await index()).versions).toEqual({});
  expect((await get(v1)).status).toBe(404);
  expect((await put()).status).toBe(409);
  archive.deletedAt = 0;
  saved.revision++; await publish();
  expect((await get(v1)).status).toBe(200);
  root.media.splice(1, 1);
  saved.revision++; await publish();
  expect((await get(v1)).status).toBe(404);
  expect((await index()).versions).toEqual({});
  const replacement = await photo(100, 30).jpeg().toBuffer();
  expect((await put(replacement)).status).toBe(200);
  const next = await index();
  expect(next.used_bytes).toBe(replacement.length);
  expect(next.versions.ROOT123).not.toBe(v1);
  expect((await get(v1)).status).toBe(404);
  saved.archives = [];
  saved.revision++; await publish();
  expect((await get(next.versions.ROOT123)).status).toBe(404);
});

it('keeps text sync independent of failed thumbnail reads and does not expose internal errors', async () => {
  await put();
  const version = (await index()).versions.ROOT123;
  broken = 'threadsave_get_hero';
  const res = await get(version);
  expect(res.status).toBe(503);
  expect(await res.text()).not.toContain('private error');
  broken = 'threadsave_hero_index';
  saved.revision++; await publish();
  expect(await (await library()).json()).toMatchObject({ archives: saved.archives, heroes: null });
  broken = 'threadsave_put_hero';
  expect((await put()).status).toBe(503);
  broken = '';
  expect((await get(version)).status).toBe(200);
});

it('denies every direct table operation and public RPC access, allowing only the service RPCs', async () => {
  const result = await db.query(
    "SELECT rolname, relrowsecurity AS rls, has_table_privilege(rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS direct, " +
    "has_function_privilege(rolname,'threadsave_hero_sources(jsonb,text)','execute') AS helper, " +
    "has_function_privilege(rolname,'threadsave_put_hero(text,text,bigint,text,text,text)','execute') AS put, " +
    "has_function_privilege(rolname,'threadsave_get_hero(uuid,uuid)','execute') AS get, " +
    "has_function_privilege(rolname,'threadsave_hero_index(uuid,timestamptz)','execute') AS list " +
    "FROM pg_roles CROSS JOIN pg_class c WHERE rolname IN ('anon','authenticated','service_role') " +
    "AND relname='threadsave_heroes' ORDER BY rolname");
  const allowed = (rolname: string, service: boolean) =>
    ({ rolname, rls: true, direct: false, helper: false, put: service, get: service, list: service });
  expect(result.rows).toEqual([allowed('anon', false), allowed('authenticated', false), allowed('service_role', true)]);
});

it('keeps the actual 50,000,000-byte boundary through retries, concurrent adds and failed replacements', async () => {
  const second = structuredClone(saved.archives[0]);
  second.code = second.posts[0].code = 'ROOT456';
  second.url = second.posts[0].url = 'https://www.threads.com/t/ROOT456';
  saved.archives.push(second); saved.revision++; await publish();
  // Fill an isolated in-memory PostgreSQL store to precisely one thumbnail below the cap.
  await db.query(
    "INSERT INTO threadsave_heroes(owner_id, archive_code, source_hash, jpeg) " +
    "SELECT $1, 'fixture_' || n, sha256('data'), repeat('x', CASE WHEN n=1000 THEN 50000-$2::int ELSE 50000 END)::bytea " +
    "FROM generate_series(1,1000) n", [owner, jpeg.length]);
  const results = await Promise.all(['ROOT123', 'ROOT456'].map(code => put(jpeg, {}, code)));
  expect(results.map(r => r.status).sort()).toEqual([200, 507]);
  const { versions, used_bytes } = await index();
  expect(used_bytes).toBe(50_000_000);
  const winner = Object.keys(versions)[0];
  expect((await put(jpeg, {}, winner)).status).toBe(200);
  const larger = await photo(512, 512).jpeg().toBuffer();
  expect(larger.length).toBeGreaterThan(jpeg.length);
  expect((await put(larger, {}, winner)).status).toBe(507);
  expect(await index()).toEqual({ versions, used_bytes });
  const smaller = await photo(72, 70).jpeg().toBuffer();
  expect((await put(smaller, {}, winner)).status).toBe(200);
  expect((await index()).used_bytes).toBe(50_000_000 - jpeg.length + smaller.length);
}, 30000);
