import { threadsaveOAuth } from "@/lib/proposals/oauth"

export function GET() {
  return Response.json(threadsaveOAuth.authorizationMetadata(), { headers: { "Access-Control-Allow-Origin": "*" } })
}
