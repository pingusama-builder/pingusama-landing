// Narrow test double for the PostgREST wire format used by the proposal routes.
// Supabase-js still builds the actual HTTP requests. All SQL, constraints and
// procedures run in the in-memory instance. No connection to a project.
import type { PGlite } from "@electric-sql/pglite"

const names = new Set(["pingu_mcp_clients", "pingu_mcp_grants", "content_proposals", "posts", "tinker_entries",
  "threadsave_archive", "threadsave_mcp_clients", "threadsave_mcp_grants"])
const procedures = new Set(["pingu_mcp_identity", "pingu_submit_proposal", "pingu_review_proposal", "threadsave_mcp_identity",
  "threadsave_publish", "threadsave_admin", "threadsave_hero_paired", "threadsave_put_hero",
  "threadsave_hero_index", "threadsave_get_hero"])
function ident(value: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error("unknown identifier")
  return '"' + value + '"'
}

export async function rest(db: PGlite, req: Request) {
  const url = new URL(req.url)
  const name = url.pathname.split("/").at(-1) ?? ""
  const body: Record<string, unknown> = req.body ? await req.json() : {}
  const params: unknown[] = []
  function bind(value: unknown) {
    params.push(value && typeof value === "object" ? JSON.stringify(value) : value)
    return "$" + params.length
  }
  if (url.pathname.startsWith("/rest/v1/rpc/") && procedures.has(name)) {
    const args = Object.entries(body).map(([k, v]) => ident(k) + " => " + bind(v)).join(",")
    const result = await db.query<{ value: unknown }>("SELECT public." + ident(name) + "(" + args + ") value", params)
    return Response.json(result.rows[0].value)
  }
  if (!names.has(name)) throw new Error("Unexpected table " + name)
  const table = "public." + ident(name)
  const query = url.searchParams
  const fields = (query.get("select") || "*").split(",").map((field) => {
    if (field === "*") return field
    const [alias, key] = field.split(":")
    return key ? ident(key) + " AS " + ident(alias) : ident(alias)
  }).join(",")
  const where: string[] = []
  for (const [key, value] of query) {
    if (["limit", "offset", "columns", "select", "order"].includes(key)) continue
    if (value === "is.null") where.push(ident(key) + " IS NULL")
    else {
      const op = new Map([["eq.", "="], ["gt.", ">"], ["lt.", "<"]]).get(value.slice(0, 3))
      if (!op) throw new Error("Unexpected PostgREST filter")
      where.push(ident(key) + op + bind(value.slice(3)))
    }
  }
  const filters = where.length ? " WHERE " + where.join(" AND ") : ""
  const returning = query.has("select") ? " RETURNING " + fields : ""
  let sql = ""
  let count = 0
  if (req.method === "GET" || req.method === "HEAD") {
    sql = "SELECT " + fields + " FROM " + table + filters
    if (req.headers.get("prefer")?.includes("count=exact")) {
      count = (await db.query<{ n: number }>("SELECT count(*)::int n FROM " + table + filters, params)).rows[0].n
    }
    const order = query.get("order")
    if (order) sql += " ORDER BY " + order.split(",").map((o) => {
      const [key, dir] = o.split(".")
      return ident(key) + (dir === "desc" ? " DESC" : " ASC")
    }).join(",")
    for (const k of ["limit", "offset"]) if (query.has(k)) sql += " " + k + " " + bind(Number(query.get(k)))
  } else if (req.method === "POST") {
    sql = "INSERT INTO " + table + "(" + Object.keys(body).map(ident).join(",") + ") VALUES (" +
      Object.values(body).map(bind).join(",") + ")" + returning
  } else if (req.method === "PATCH") {
    sql = "UPDATE " + table + " SET " + Object.entries(body).map(([k, v]) => ident(k) + "=" + bind(v)).join(",") + filters + returning
  } else if (req.method === "DELETE") {
    sql = "DELETE FROM " + table + filters + returning
  } else throw new Error("unexpected method")
  const { rows } = await db.query(sql, params)
  const single = req.headers.get("accept")?.includes("application/vnd.pgrst.object")
  if (single && rows.length !== 1) {
    return Response.json({ code: "PGRST116", details: "The result contains " + rows.length + " rows" }, { status: 406 })
  }
  return new Response(req.method === "HEAD" ? null : JSON.stringify(single ? rows[0] : rows), {
    headers: { "content-type": "application/json", "content-range": "0-0/" + count },
  })
}
