import { protectedMetadata } from "@/lib/proposals/oauth"

export function GET() {
  return Response.json(protectedMetadata(), { headers: { "Access-Control-Allow-Origin": "*" } })
}
