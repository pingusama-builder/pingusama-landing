import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ThreadsaveLibrary from '@/components/ThreadsaveLibrary';
import { filterArchives } from '@/lib/threadsave-library';
import { snapshot } from '../fixtures/threadsave';
import type { SavedThread } from '@/lib/threadsave-sync';
const saved = () => snapshot().archives as SavedThread[];
it('filters exact Unicode category names without confusing reserved display labels', () => {
  const rows = saved(); rows[0].category = '回收筒';
  expect(filterArchives(rows, { scope: 'category', category: '回收筒', query: '' })).toHaveLength(1);
  expect(filterArchives(rows, { scope: 'trash', category: '', query: '' })).toHaveLength(0);
});
it('searches replies and notes with all terms and keeps trash separate', () => {
  const rows = saved();
  expect(filterArchives(rows, { scope: 'all', category: '', query: '原文 私人' })).toHaveLength(1);
  rows[0].deletedAt = 10;
  expect(filterArchives(rows, { scope: 'all', category: '', query: '' })).toHaveLength(0);
  expect(filterArchives(rows, { scope: 'trash', category: '', query: '閱讀' })).toHaveLength(1);
});
it('renders all category labels including empty categories as safe text and no media requests', () => {
  const html = renderToStaticMarkup(<ThreadsaveLibrary initialData={{ categories: ['未分類', '學習 📚', '空分類', '<script>category</script>'], archives: saved(), accepted_at: '2026-10-18T00:00:00Z' }} />);
  expect(html).toContain('空分類'); expect(html).toContain('&lt;script&gt;category&lt;/script&gt;'); expect(html).not.toContain('<script>category');
  expect(html).not.toContain('<img'); expect(html).not.toContain('<video'); expect(html).toContain('私人收藏庫');
});
it('uses the private version URL only for current synced root images, excluding trash and missing images', () => {
  const [entry] = saved();
  const trash = { ...entry, code: 'trash1', deletedAt: 1, posts: [{ ...entry.posts[0], code: 'trash1' }] };
  const noImage = { ...entry, code: 'empty1', posts: [{ ...entry.posts[0], code: 'empty1', media: [] }] };
  const pending = { ...entry, code: 'pending1', posts: [{ ...entry.posts[0], code: 'pending1' }] };
  const heroes = { versions: { ROOT123: 'first-version', trash1: 'deleted', empty1: 'no-media' }, used_bytes: 1_290_123 };
  const html = renderToStaticMarkup(<ThreadsaveLibrary initialData={{ categories: [entry.category], archives: [entry, trash, noImage, pending], accepted_at: '2026-12-28T00:00:00Z', heroes }} />);
  expect(html).toContain('主圖已同步');
  expect(html).toContain('1 / 2');
  expect(html).toContain('1.29 / 50 MB');
  expect(html).toContain('只睇有主圖');
  expect(html.match(/<img /g)).toHaveLength(1);
  expect(html).toContain('src="/api/threadsave-admin/hero/first-version"');
  expect(html).toContain('loading="lazy"');
  expect(html).not.toMatch(/cdninstagram|_next\/image|\/hero\/deleted|\/hero\/no-media/);
});
it('does not mistake a failed image index for zero synced images or hide the text', () => {
  const html = renderToStaticMarkup(<ThreadsaveLibrary initialData={{ categories: [], archives: saved(), accepted_at: '2026-12-28T00:00:00Z', heroes: null }} />);
  expect(html).toContain('暫時未能讀取主圖');
  expect(html).toContain('原文');
  expect(html).not.toContain('主圖已同步');
  expect(html).not.toContain('<img');
});
