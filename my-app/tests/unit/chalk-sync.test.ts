import { describe, it, expect } from 'vitest';
import { chooseYear, hongKongToday, indexCalendar } from '../../lib/chalk-calendar';
import { validateSnapshot, publicCalendar, makeHandlers } from '../../lib/chalk-sync';
const payload = () => ({ schema: 1, device_id: 'dev_test', revision: 1, published: true, year: 2026,
    habits: [{ key: 'h1_test', slot: 1, name: '<img onerror=alert(1)>', since: '2026-09-22' }],
    rows: [{ device_id: 'dev_test', habit_key: 'h1_test', habit_slot: 1, day: '2026-09-22', marked_at: '2026-09-22T00:00:00Z', strokes: [{ pts: [[0.1, 0.2], [0.8, 0.9]], w: 0.085, seed: 7 }] }] });
describe('public calendar HTTP contract', () => {
    it('preserves original strokes and excludes private and device fields from public read', () => {
        const p = validateSnapshot(payload());
        const pub = publicCalendar({ published: true, payload: p, accepted_at: '2026-09-22T00:00:00Z' });
        expect(pub.rows[0].strokes).toEqual(payload().rows[0].strokes);
        expect(JSON.stringify(pub)).not.toContain('device_id');
        expect(JSON.stringify(pub)).not.toContain('marked_at');
        expect(pub.habits[0].name).toBe('<img onerror=alert(1)>');
    });
    it.each(['notes', 'token', 'owner_id'])('rejects unintended field %s', field => expect(() => validateSnapshot({ ...payload(), [field]: 'private' })).toThrow());
    it('rejects invalid calendar dates, duplicate marks and foreign habits', () => {
        const p = payload();
        p.rows[0].day = '2026-02-30';
        expect(() => validateSnapshot(p)).toThrow();
        const q = payload();
        q.rows.push(q.rows[0]);
        expect(() => validateSnapshot(q)).toThrow();
        const r = payload();
        r.rows[0].habit_key = 'foreign';
        expect(() => validateSnapshot(r)).toThrow();
    });
    it('rejects nonfinite geometry, unsupported schema and fractional revision', () => {
        const p = payload();
        p.rows[0].strokes[0].pts[0][0] = Infinity;
        expect(() => validateSnapshot(p)).toThrow();
        expect(() => validateSnapshot({ ...payload(), schema: 3 })).toThrow();
        expect(() => validateSnapshot({ ...payload(), revision: 1.1 })).toThrow();
    });
    it('allows 40 emoji code points and rejects 41', () => { const p = payload(); p.habits[0].name = '😀'.repeat(40); expect(validateSnapshot(p).habits[0].name).toBe(p.habits[0].name); p.habits[0].name += '😀'; expect(() => validateSnapshot(p)).toThrow(); });
    it('keeps the installed v1 request byte shape and projects blank particulars', () => {
        const p = validateSnapshot(payload());
        expect(p).toEqual(payload());
        const pub = publicCalendar({ published: true, payload: p, accepted_at: null });
        expect(pub.habits[0].particulars).toBe('');
        expect(pub.rows[0].version).toBe(0);
    });
    it('accepts refinement history and publishes the version behind each X', () => {
        const p = { ...payload(), schema: 2, habits: [{ ...payload().habits[0], particulars: '10 pages',
            refinements: [{ particulars: '15 pages', at: '2026-09-23T08:00:00Z' }] }],
            rows: [{ ...payload().rows[0], version: 0 }, { ...payload().rows[0], day: '2026-09-23', version: 1 }] };
        const checked = validateSnapshot(p);
        const pub = publicCalendar({ published: true, payload: checked, accepted_at: null });
        expect(pub.habits[0].refinements[0].particulars).toBe('15 pages');
        expect(pub.rows.map(r => r.version)).toEqual([0, 1]);
        expect(JSON.stringify(pub)).not.toContain('device_id');
        expect(() => validateSnapshot({ ...p, rows: [{ ...p.rows[0], version: 2 }] })).toThrow();
        expect(() => validateSnapshot({ ...p, habits: [{ ...p.habits[0], refinements: [{ particulars: '10 pages', at: '2026-09-23T08:00:00Z' }] }] })).toThrow();
    });
    it('withdrawal contains no public data', () => { expect(() => validateSnapshot({ ...payload(), published: false })).toThrow(); expect(validateSnapshot({ ...payload(), published: false, habits: [], rows: [] }).published).toBe(false); });
    it('rejects anonymous requests before reading their body or reaching storage', async () => {
        let calls = 0;
        const h = makeHandlers({ read: async () => null, publish: async () => { calls++; return { status: 200 }; } });
        const r = await h.POST(new Request('https://pingu.test/api/habit-sync', { method: 'POST', body: 'invalid' }));
        expect(r.status).toBe(401);
        expect(calls).toBe(0);
    });
    it('transmits only a hashed credential to storage and propagates conflicts', async () => {
        let captured: { hash?: string; p?: unknown; digest?: string } = {};
        const h = makeHandlers({ read: async () => null, publish: async (hash, p, digest) => { captured = { hash, p, digest }; return { status: 409 }; } });
        const token = 'a'.repeat(64);
        const r = await h.POST(new Request('https://pingu.test/api/habit-sync', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) }));
        expect(r.status).toBe(409);
        expect(captured.hash).toHaveLength(64);
        expect(captured.hash).not.toBe(token);
        expect(captured.p).toEqual(payload());
    });
    it('keeps database failures distinct from empty publication', async () => {
        const empty = makeHandlers({ read: async () => null, publish: async () => ({ status: 200 }) });
        expect((await empty.GET()).status).toBe(200);
        const fail = makeHandlers({ read: async () => { throw Error('secret connection detail'); }, publish: async () => ({ status: 200 }) });
        const r = await fail.GET();
        expect(r.status).toBe(503);
        expect(await r.text()).not.toContain('secret');
    });
});


describe('HTTP resource bounds', () => {
 it('rejects oversized bodies before storage', async () => {
  let called=false;
  const h=makeHandlers({read:async()=>null,publish:async()=>{called=true;return {status:200};}});
  const response=await h.POST(new Request('https://pingu.test/api/habit-sync',{method:'POST',headers:{Authorization:'Bearer '+'a'.repeat(64),'Content-Type':'application/json'},body:'"'+'x'.repeat(2_000_000)+'"'}));
  expect(response.status).toBe(413);expect(called).toBe(false);
 });
 it('does not cache public data or failures',async()=>{
  const h=makeHandlers({read:async()=>null,publish:async()=>({status:401})});
  expect((await h.GET()).headers.get('cache-control')).toBe('no-store');
 });
});

describe('multi-year calendars', () => {
    it.each([null, undefined, '2027', 2027.1, 999, 10000])('rejects invalid year %s', year => {
        expect(() => validateSnapshot({ ...payload(), year })).toThrow();
    });
    it.each(['2027-02-29', '2100-02-29', '2027-01-32', '2027-1-2', '2027-06-00', '0999-12-31'])(
        'rejects invalid local date %s for either field', day => {
            const p = payload();
            expect(() => validateSnapshot({ ...p, rows: [{ ...p.rows[0], day }] })).toThrow();
            expect(() => validateSnapshot({ ...p, habits: [{ ...p.habits[0], since: day }] })).toThrow();
        });
    it('rejects invalid leap days in mark and refinement timestamps', () => {
        const p = payload();
        const invalid = '2100-02-29T12:00:00Z';
        expect(() => validateSnapshot({ ...p, rows: [{ ...p.rows[0], marked_at: invalid }] })).toThrow();
        expect(() => validateSnapshot({ ...p, schema: 2, rows: [], habits: [{
            ...p.habits[0], particulars: '', refinements: [{ particulars: 'text', at: invalid }],
        }] })).toThrow();
        expect(validateSnapshot({ ...p, rows: [{ ...p.rows[0], marked_at: '2028-02-29T12:00:00.123456Z' }] })
            .rows[0].marked_at).toBe('2028-02-29T12:00:00.123456Z');
    });
    it('retains queued v1 years on POST and derives the public year from dated history', () => {
        const p = payload();
        p.rows.push({ ...p.rows[0], day: '2027-01-01' }, { ...p.rows[0], day: '2028-02-29' });
        const checked = validateSnapshot(p);
        expect(checked).toEqual(p);
        const dto = publicCalendar({ published: true, payload: checked, accepted_at: null });
        expect(dto.year).toBe(2028);
        expect(dto.rows.map(r => r.day)).toEqual(['2026-09-22', '2027-01-01', '2028-02-29']);
        const hidden = publicCalendar({ published: false, payload: checked, accepted_at: 'old' });
        expect(hidden).toEqual({ published: false, year: hongKongToday().year, publishedAt: null, rows: [], habits: [] });
    });
    it('supports both habits on every day of a leap year without truncating the previous year', () => {
        const p = payload();
        p.year = 2028;
        p.habits.push({ ...p.habits[0], key: 'h2_test', slot: 2, since: '2028-01-01' });
        for (let d = 1; d <= 366; d++) {
            const day = new Date(Date.UTC(2028, 0, d)).toISOString().slice(0, 10);
            for (const h of [...p.habits].reverse()) {
                p.rows.push({ ...p.rows[0], habit_key: h.key, habit_slot: h.slot, day });
            }
        }
        const checked = validateSnapshot(p);
        expect(checked.rows.length).toBe(733);
        const index = indexCalendar(checked);
        expect(index.daysMarked.get(2028)).toBe(366);
        expect(index.byDay.get('2028-02-29')?.map(row => row.habit_slot)).toEqual([1, 2]);
        expect(chooseYear(index, 2026, null)).toEqual({ year: 2026, years: [2028, 2026] });
        expect(chooseYear(index, 2029, null)).toEqual({ year: 2028, years: [2029, 2028, 2026] });
        expect(chooseYear(index, 2029, 2026).year).toBe(2026);
        expect(chooseYear(index, 2029, 2027).year).toBe(2028);
        expect(chooseYear(index, 2029, 2029).year).toBe(2029);
    });
    it('indexes a publication with no marks by the habit start year', () => {
        const p = validateSnapshot({ ...payload(), year: 2030, rows: [] });
        const dto = publicCalendar({ published: true, payload: p, accepted_at: null });
        expect(chooseYear(indexCalendar(dto), 2031, null)).toEqual({ year: 2026, years: [2031, 2026] });
    });
    it('uses Hong Kong midnight even when the visitor is in another timezone', () => {
        expect(hongKongToday(new Date('2027-12-31T15:59:59Z'))).toEqual({ year: 2027, month: 12, day: 31 });
        expect(hongKongToday(new Date('2027-12-31T16:00:00Z'))).toEqual({ year: 2028, month: 1, day: 1 });
    });
    it('rejects private free-calendar data even when mixed years are otherwise valid', () => {
        expect(() => validateSnapshot({ ...payload(), year: 2027, free: [] })).toThrow();
    });
});
