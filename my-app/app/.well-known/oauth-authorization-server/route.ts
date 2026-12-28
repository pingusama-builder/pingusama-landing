import { authorizationMetadata } from "@/lib/proposals/oauth"

export function GET() {
  return Response.json(authorizationMetadata(), { headers: { "Access-Control-Allow-Origin": "*" } })
}
