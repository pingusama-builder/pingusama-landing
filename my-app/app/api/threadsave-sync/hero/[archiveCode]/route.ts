import sharp from 'sharp';
import { heroPaired, putHero } from '@/lib/db/threadsave';
import { digest, phoneToken, readBounded, reply } from '@/lib/threadsave-sync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const maxBytes = 50_000;
const fail = (status: number) => reply({ error: 'hero_not_saved' }, status);

async function validThumbnail(bytes: Buffer) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
    bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return false;
  try {
    const image = sharp(bytes, { limitInputPixels: 512 * 512, failOn: 'warning' });
    const m = await image.metadata();
    if (m.format !== 'jpeg' || m.width > 512 || m.height > 512 ||
        m.exif || m.xmp || m.iptc || m.comments?.length) return false;
    // Decode the complete image. A plausible header can mask a truncated scan.
    await image.raw().toBuffer();
    return true;
  } catch { return false; }
}

export async function PUT(req: Request, { params }: { params: Promise<{ archiveCode: string }> }) {
  const token = phoneToken(req);
  if (!token) return fail(401);
  const { archiveCode } = await params;
  const device = req.headers.get('x-threadsave-device') ?? '';
  const revision = req.headers.get('x-threadsave-revision') ?? '';
  const hash = req.headers.get('x-content-sha256') ?? '';
  if (!/^[A-Za-z0-9_-]{3,100}$/.test(archiveCode) || !/^[A-Za-z0-9_-]{1,64}$/.test(device) ||
    !/^[1-9]\d{0,15}$/.test(revision) || !Number.isSafeInteger(Number(revision)) ||
    !/^[a-f0-9]{64}$/.test(hash)) return fail(400);
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'image/jpeg') return fail(415);
  const keyHash = digest(token);
  try {
    if (!await heroPaired(keyHash)) return fail(401);
    let jpeg: Buffer;
    try { jpeg = await readBounded(req, maxBytes); }
    catch (e) { return fail(e instanceof RangeError ? 413 : 400); }
    if (digest(jpeg) !== hash || !await validThumbnail(jpeg)) return fail(400);
    const { status, ...receipt } = await putHero(keyHash, device, Number(revision), archiveCode, hash, jpeg);
    if (status !== 200) return fail(status);
    return reply(receipt);
  } catch { return fail(503); }
}
