import { threadsaveOAuth } from "@/lib/proposals/oauth"

export function GET() {
  return Response.json(threadsaveOAuth.protectedMetadata(), { headers: { "Access-Control-Allow-Origin": "*" } })
}
