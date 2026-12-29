import { heroPaired, putHero } from '@/lib/db/threadsave';
import { digest, phoneToken, readBounded, reply } from '@/lib/threadsave-sync';
import { maxHeroBytes, prepareThumbnail } from '@/lib/threadsave-thumbnail';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
function fail(status: number, reason: string, bytes?: number) {
  // Only fixed reason codes and counts. No exceptions, URLs, keys, hashes or image data.
  if (status !== 401) console.warn('threadsave.hero.reject', { status, reason, bytes });
  return reply({ error: 'hero_not_saved', reason }, status);
}

export async function PUT(req: Request, { params }: { params: Promise<{ archiveCode: string }> }) {
  const token = phoneToken(req);
  if (!token) return fail(401, 'pairing');
  const { archiveCode } = await params;
  const device = req.headers.get('x-threadsave-device') ?? '';
  const revision = req.headers.get('x-threadsave-revision') ?? '';
  const hash = req.headers.get('x-content-sha256') ?? '';
  if (!/^[A-Za-z0-9_-]{3,100}$/.test(archiveCode) || !/^[A-Za-z0-9_-]{1,64}$/.test(device) ||
    !/^[1-9]\d{0,15}$/.test(revision) || !Number.isSafeInteger(Number(revision)) ||
    !/^[a-f0-9]{64}$/.test(hash)) return fail(400, 'headers');
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'image/jpeg') return fail(415, 'media_type');

  // Drain the bounded stream immediately, without waiting for a remote RPC.
  // Only the paired phone can invoke the decoder or write to the library.
  let upload: Buffer;
  try { upload = await readBounded(req, maxHeroBytes); }
  catch (e) { return e instanceof RangeError ? fail(413, 'size') : fail(400, 'body'); }
  const declared = req.headers.get('content-length');
  if (declared !== null && Number(declared) !== upload.length) return fail(400, 'length', upload.length);
  if (digest(upload) !== hash) return fail(400, 'checksum', upload.length);

  const keyHash = digest(token);
  try {
    if (!await heroPaired(keyHash)) return fail(401, 'pairing');
    const result = await prepareThumbnail(upload);
    if ('error' in result) {
      const tooLarge = result.error === 'jpeg_dimensions' || result.error === 'jpeg_size';
      return fail(tooLarge ? 413 : 400, result.error, upload.length);
    }
    const { jpeg, source } = result;
    const storedHash = jpeg === upload ? hash : digest(jpeg);
    const { status, ...receipt } = await putHero(keyHash, device, Number(revision), archiveCode, storedHash, jpeg);
    if (status !== 200) return fail(status, 'store', jpeg.length);
    if (receipt.archive_code !== archiveCode || receipt.revision !== Number(revision) ||
        receipt.bytes !== jpeg.length || receipt.sha256 !== storedHash) return fail(503, 'receipt');
    if (source !== 'plain') console.info('threadsave.hero.cleaned', { source, received: upload.length, stored: jpeg.length });
    // PostgreSQL accounts for the sanitized bytes. Android verifies the wire bytes.
    return reply({ ...receipt, sha256: hash, bytes: upload.length });
  } catch { return fail(503, 'unavailable'); }
}
