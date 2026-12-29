import { getCurrentUser, isAdmin } from '@/lib/auth';
import { getHero } from '@/lib/db/threadsave';
import { reply } from '@/lib/threadsave-sync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(_req: Request, { params }: { params: Promise<{ version: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user || !isAdmin(user)) return reply({ error: 'Unauthorized' }, 401);
    const { version } = await params;
    const jpeg = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(version)
      ? await getHero(user.id, version) : null;
    if (!jpeg) return reply({ error: 'not_found' }, 404);
    return new Response(new Uint8Array(jpeg), { headers: {
      'Content-Type': 'image/jpeg', 'Content-Length': String(jpeg.length),
      'Cache-Control': 'private, no-store', 'Vary': 'Cookie',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
    } });
  } catch { return reply({ error: 'hero_unavailable' }, 503); }
}
