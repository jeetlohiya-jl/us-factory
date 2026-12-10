// Supabase Edge Function: zoho-so-sync
//
// Zoho Books -> Factory Goods Outward. Zoho Books calls this (a Workflow Rule webhook on SALES ORDERS) whenever a sales
// order is created or edited. Only Fieldale orders matter: the database function zoho_upsert_sales_order (migration 0123)
// ignores everything else, and turns each Fieldale order into ONE Pending Goods Outward record -- Customer PO
// (the order's Reference#), the SO number, the trays on the order as a reference, and a line per SKU (pallets = trays
// / Trays per Pallet). Re-sends never duplicate; a record with picks is never changed except for its PO / trays reference.
//
// The webhook's "Default Payload" carries the whole sales order, so NO Zoho API credentials are needed -- only a shared secret.
//
//   POST /zoho-so-sync     <- Zoho webhook; header "x-zoho-webhook-secret" (or query "?secret=")
//
// Deploy with JWT verification off (Zoho doesn't send a Supabase JWT):
//   supabase secrets set ZOHO_WEBHOOK_SECRET=<same secret as zoho-po-sync>   (already set if the PO sync is live)
//   supabase functions deploy zoho-so-sync --no-verify-jwt
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

export type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;

function pickSo(j: any): any | null {
  if (!j || typeof j !== "object") return null;
  for (const c of [j.salesorder, j.data?.salesorder, j]) {
    if (c && typeof c === "object" && c.salesorder_id && Array.isArray(c.line_items)) return c;
  }
  return null;
}

/** Zoho can send multi-line fields (a line's description) with raw line breaks inside JSON strings. */
function escapeRawControlChars(t: string): string {
  let out = "", inStr = false, esc = false;
  for (const ch of t) {
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === "\\") { out += ch; esc = true; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      const c = ch.charCodeAt(0);
      if (c < 0x20) { out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : "\\u" + c.toString(16).padStart(4, "0"); continue; }
      out += ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}
function parseMaybe(t: string | null | undefined): any | null {
  if (!t) return null;
  try { return JSON.parse(t); } catch { /* lenient form below */ }
  try { return JSON.parse(escapeRawControlChars(t)); } catch { return null; }
}

export async function readSalesOrder(req: Request): Promise<{ so: any | null; shape: string }> {
  const text = await req.text();
  console.log(JSON.stringify({ received: { content_type: req.headers.get("content-type"), length: text.length, start: text.slice(0, 300) } }));
  if (!text) return { so: null, shape: "empty" };
  const j = parseMaybe(text);
  if (j) {
    const inner = typeof j.JSONString === "string" ? parseMaybe(j.JSONString) : typeof j.payload === "string" ? parseMaybe(j.payload) : null;
    return { so: pickSo(inner ?? j), shape: inner ? "json+JSONString" : "json" };
  }
  for (const [key, value] of new URLSearchParams(text).entries()) {
    const inner = parseMaybe(value);
    const so = inner && (pickSo(inner) ?? pickSo({ salesorder: inner }));
    if (so) return { so, shape: `form:${key}` };
  }
  return { so: null, shape: "form" };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function handle(req: Request, env: Env, f: Fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  const secret = req.headers.get("x-zoho-webhook-secret") || url.searchParams.get("secret");
  if (!env.ZOHO_WEBHOOK_SECRET || secret !== env.ZOHO_WEBHOOK_SECRET) {
    // Never log the secret itself -- only whether it was sent and how long it is, so a mismatch (or a stray space) shows up in the logs.
    console.log(JSON.stringify({
      unauthorized: true, secret_configured: !!env.ZOHO_WEBHOOK_SECRET, header_present: !!secret,
      header_length: secret ? secret.length : 0, expected_length: env.ZOHO_WEBHOOK_SECRET ? env.ZOHO_WEBHOOK_SECRET.length : 0,
    }));
    return json(401, { error: "unauthorized" });
  }
  if (req.method !== "POST") return json(405, { error: "POST only" });
  try {
    const { so, shape } = await readSalesOrder(req);
    if (!so) {
      console.log(JSON.stringify({ source: "webhook", error: "no sales order in body", shape }));
      return json(400, { error: "The webhook body has no sales order. In the Zoho webhook, choose Body = Default Payload." });
    }
    const r = await f(`${env.SUPABASE_URL}/rest/v1/rpc/zoho_upsert_sales_order`, {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY || "", Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json", "x-product": "factory",
      },
      body: JSON.stringify({ _so: so }),
    });
    const result = await r.json();
    if (!r.ok) throw new Error(`Goods Outward sync failed: ${JSON.stringify(result).slice(0, 300)}`);
    console.log(JSON.stringify({
      source: `webhook:${shape}`, salesorder_number: so.salesorder_number, customer: so.customer_name, status: so.status,
      lines: so.line_items?.length ?? 0, action: result?.action, reason: result?.reason ?? null, notes: result?.notes ?? null,
    }));
    return json(200, { salesorder_id: so.salesorder_id, salesorder_number: so.salesorder_number, ...result });
  } catch (e) {
    return json(500, { error: e instanceof Error ? e.message : String(e) });
  }
}

// deno-lint-ignore no-explicit-any
const D = (globalThis as any).Deno;
if (D?.serve) {
  D.serve((req: Request) => handle(req, D.env.toObject()));
}
