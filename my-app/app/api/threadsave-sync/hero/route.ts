export const dynamic = 'force-dynamic';

// Public capability discovery only. Authorization is enforced on every PUT.
export function HEAD() {
  return new Response(null, { headers: {
    'X-Threadsave-Hero-Version': '1', 'Cache-Control': 'no-store',
  } });
}
