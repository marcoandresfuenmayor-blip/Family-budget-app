// Webhook de WhatsApp (Meta Cloud API). Recibe los mensajes que la
// pareja manda al número de la app y los convierte en gastos.
//
// Variables de entorno necesarias en Vercel (ver README, sección 3.7):
//   WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET, WHATSAPP_ACCESS_TOKEN,
//   WHATSAPP_PHONE_NUMBER_ID, SUPABASE_SERVICE_ROLE_KEY
//   ANTHROPIC_API_KEY (para leer fotos y PDF de recibos)
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { descriptionKey, monthEndKey, normalizeText, stripAutoSuffix } from "@/lib/insights";
import { detectCommand, HELP_TEXT, parseAmount, parseExpenseMessage } from "@/lib/whatsappParser";
import { readReceipt } from "@/lib/receiptReader";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60; // leer un recibo con IA puede tardar unos segundos

type Link = { phone: string; user_id: string; household_id: string };

function admin(): SupabaseClient {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL as string, process.env.SUPABASE_SERVICE_ROLE_KEY as string, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function todayEcuador() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Guayaquil",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function money(n: number) {
  return `$${n.toFixed(2)}`;
}

async function sendText(to: string, body: string) {
  const version = process.env.WHATSAPP_GRAPH_VERSION || "v21.0";
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!phoneId || !token) {
    console.error("WhatsApp: faltan WHATSAPP_PHONE_NUMBER_ID o WHATSAPP_ACCESS_TOKEN");
    return;
  }
  const res = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body, preview_url: false } }),
  });
  if (!res.ok) console.error("WhatsApp: error al responder", res.status, await res.text());
}

// --- Verificación del webhook (Meta llama con GET una sola vez al configurarlo)
export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  const expected = process.env.WHATSAPP_VERIFY_TOKEN;
  if (expected && p.get("hub.mode") === "subscribe" && p.get("hub.verify_token") === expected) {
    return new NextResponse(p.get("hub.challenge") ?? "", { status: 200 });
  }
  return new NextResponse("Forbidden", { status: 403 });
}

// --- Mensajes entrantes
export async function POST(req: NextRequest) {
  const raw = await req.text();

  // Solo aceptamos mensajes firmados por Meta: sin esto, cualquiera que
  // conozca la URL podría inventar gastos.
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error("WhatsApp: faltan WHATSAPP_APP_SECRET o SUPABASE_SERVICE_ROLE_KEY");
    return NextResponse.json({ ok: false }, { status: 500 });
  }
  const signature = req.headers.get("x-hub-signature-256") ?? "";
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const valid =
    signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  if (!valid) return new NextResponse("Invalid signature", { status: 401 });

  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: true });
  }

  const db = admin();
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const msg of change.value?.messages ?? []) {
        try {
          await handleMessage(db, msg);
        } catch (err) {
          console.error("WhatsApp: error procesando mensaje", err);
        }
      }
    }
  }
  return NextResponse.json({ ok: true });
}

async function handleMessage(db: SupabaseClient, msg: any) {
  const from: string = String(msg.from ?? "").replace(/\D/g, "");
  const waId: string = msg.id;
  if (!from || !waId) return;
  const text: string = msg.type === "text" ? String(msg.text?.body ?? "").trim() : "";

  const isMedia = msg.type === "image" || msg.type === "document";
  const caption: string = String(msg.image?.caption ?? msg.document?.caption ?? "").trim();

  // Evita procesar dos veces el mismo mensaje si WhatsApp lo reenvía.
  const { error: dupError } = await db
    .from("whatsapp_messages")
    .insert({ wa_message_id: waId, phone: from, body: isMedia ? `[${msg.type}] ${caption}`.trim() : text });
  if (dupError) return;

  if (msg.type !== "text" && !isMedia) {
    await sendText(from, "Puedo leer texto (ej. *gasolina 20*), fotos de recibos y facturas en PDF. Ese tipo de mensaje todavía no lo entiendo.");
    return;
  }

  const command = isMedia ? null : detectCommand(text);

  if (command?.type === "link") {
    await linkNumber(db, from, command.code);
    return;
  }

  const { data: link } = await db.from("whatsapp_links").select("phone, user_id, household_id").eq("phone", from).maybeSingle();
  if (!link) {
    await sendText(
      from,
      "Hola 👋 Este número todavía no está vinculado a Finanzas Familiares. Entra a la app → *💬 WhatsApp* → *Generar código*, y mándame el mensaje que te aparece (ej. *vincular AB12CD*)."
    );
    return;
  }

  if (isMedia || !command) return handleReceipt(db, link as Link, msg, caption);
  if (command.type === "confirm") return confirmReceipt(db, link as Link, command.rest, waId);
  if (command.type === "reject") return rejectReceipt(db, link as Link);
  if (command.type === "help") return sendText(from, HELP_TEXT);
  if (command.type === "undo") return undoLast(db, link as Link);
  if (command.type === "summary") return sendSummary(db, link as Link);
  if (command.type === "query") return answerQuery(db, link as Link, command.text);
  return registerExpense(db, link as Link, text, waId);
}

async function linkNumber(db: SupabaseClient, from: string, code: string) {
  const { data: row } = await db
    .from("whatsapp_link_codes")
    .select("code, user_id, household_id, expires_at")
    .eq("code", code)
    .maybeSingle();
  if (!row || new Date(row.expires_at) < new Date()) {
    await sendText(from, "❌ Ese código no existe o ya venció (duran 15 minutos). Genera uno nuevo en la app → 💬 WhatsApp.");
    return;
  }
  await db
    .from("whatsapp_links")
    .upsert({ phone: from, user_id: row.user_id, household_id: row.household_id }, { onConflict: "phone" });
  await db.from("whatsapp_link_codes").delete().eq("code", code);
  const { data: member } = await db
    .from("household_members")
    .select("display_name")
    .eq("user_id", row.user_id)
    .eq("household_id", row.household_id)
    .maybeSingle();
  await sendText(
    from,
    `✅ Listo${member?.display_name ? `, ${member.display_name}` : ""}! Este número quedó vinculado. Desde ahora puedes registrar gastos escribiéndome.\n\n${HELP_TEXT}`
  );
}

async function loadContext(db: SupabaseClient, householdId: string) {
  const [cats, cards, budgets] = await Promise.all([
    db.from("categories").select("id, name, icon").eq("household_id", householdId),
    db.from("cards").select("id, name").eq("household_id", householdId),
    db.from("category_budgets").select("category_id, monthly_limit").eq("household_id", householdId),
  ]);
  return {
    categories: (cats.data ?? []) as { id: string; name: string; icon: string }[],
    cards: (cards.data ?? []) as { id: string; name: string }[],
    budgets: (budgets.data ?? []) as { category_id: string; monthly_limit: number }[],
  };
}

async function monthSpentInCategory(db: SupabaseClient, householdId: string, categoryId: string, month: string) {
  const { data } = await db
    .from("expenses")
    .select("amount")
    .eq("household_id", householdId)
    .eq("category_id", categoryId)
    .gte("expense_date", `${month}-01`)
    .lte("expense_date", monthEndKey(month));
  return (data ?? []).reduce((s, e: any) => s + Number(e.amount), 0);
}

async function registerExpense(db: SupabaseClient, link: Link, text: string, waId: string) {
  const ctx = await loadContext(db, link.household_id);
  const { data: history } = await db
    .from("expenses")
    .select("description, category_id")
    .eq("household_id", link.household_id)
    .order("created_at", { ascending: false })
    .limit(400);

  const parsed = parseExpenseMessage(text, ctx.cards, ctx.categories, (history ?? []) as any);
  if (!parsed || !parsed.categoryId) {
    await sendText(link.phone, `🤔 No encontré el monto. Escríbelo así: *descripción monto*, por ejemplo *gasolina 20*.\n\nEscribe *ayuda* para ver más ejemplos.`);
    return;
  }

  await saveAndReply(db, link, ctx, {
    categoryId: parsed.categoryId,
    cardId: parsed.cardId,
    description: parsed.description,
    amount: parsed.amount,
    date: todayEcuador(),
    isExtra: parsed.isExtra,
    isFreeMoney: parsed.isFreeMoney,
    unknownCategory: parsed.categoryReason === "otros",
    waId,
  });
}

type Ctx = Awaited<ReturnType<typeof loadContext>>;
type NewExpense = {
  categoryId: string;
  cardId: string | null;
  description: string;
  amount: number;
  date: string;
  isExtra: boolean;
  isFreeMoney: boolean;
  unknownCategory: boolean;
  waId: string;
};

async function saveAndReply(db: SupabaseClient, link: Link, ctx: Ctx, x: NewExpense) {
  const { data: inserted, error } = await db
    .from("expenses")
    .insert({
      household_id: link.household_id,
      category_id: x.categoryId,
      card_id: x.cardId,
      description: x.description,
      amount: x.amount,
      expense_date: x.date,
      is_recurring: false,
      is_extra: x.isExtra,
      is_free_money: x.isFreeMoney,
      created_by: link.user_id,
      source: "whatsapp",
    })
    .select("id")
    .single();

  if (error || !inserted) {
    console.error("WhatsApp: error guardando gasto", error);
    await sendText(link.phone, "⚠️ No pude guardar el gasto por un error. Intenta de nuevo en un momento o regístralo en la app.");
    return;
  }
  await db.from("whatsapp_messages").update({ expense_id: inserted.id }).eq("wa_message_id", x.waId);

  // ¿Ya había uno igual ese día?
  const { data: sameDay } = await db
    .from("expenses")
    .select("id, description")
    .eq("household_id", link.household_id)
    .eq("expense_date", x.date)
    .eq("amount", x.amount)
    .neq("id", inserted.id);
  const duplicate = (sameDay ?? []).some((e: any) => descriptionKey(e.description) === descriptionKey(x.description));

  const cat = ctx.categories.find((c) => c.id === x.categoryId);
  const card = ctx.cards.find((c) => c.id === x.cardId);
  const month = x.date.slice(0, 7);
  const spent = await monthSpentInCategory(db, link.household_id, x.categoryId, month);
  const limit = Number(ctx.budgets.find((b) => b.category_id === x.categoryId)?.monthly_limit ?? 0);

  const lines = [
    `✅ Registrado: *${money(x.amount)}* · ${x.description}${x.date !== todayEcuador() ? ` (${x.date.slice(8, 10)}/${x.date.slice(5, 7)})` : ""}`,
    `${cat ? `${cat.icon} ${cat.name}` : ""}${card ? ` · 💳 ${card.name}` : " · efectivo / sin tarjeta"}`,
  ];
  const tags = [x.isFreeMoney ? "🎈 plata libre" : "", x.isExtra ? "⚡ imprevisto" : ""].filter(Boolean);
  if (tags.length) lines.push(tags.join(" · "));
  if (limit > 0) {
    const pct = (spent / limit) * 100;
    const icon = pct >= 100 ? "🔴" : pct >= 80 ? "🟡" : "🟢";
    lines.push(`${icon} Llevan ${money(spent)} de ${money(limit)} en ${cat?.name ?? "esta categoría"} este mes (${pct.toFixed(0)}%).`);
  } else {
    lines.push(`Llevan ${money(spent)} en ${cat?.name ?? "esta categoría"} este mes.`);
  }
  if (x.unknownCategory) lines.push("📦 No supe la categoría, lo dejé en Otros — puedes cambiarla en la app.");
  if (duplicate) lines.push("👀 Ojo: ya había un gasto igual ese día. Si fue por error, responde *deshacer*.");
  else lines.push("Si algo está mal, responde *deshacer*.");

  await sendText(link.phone, lines.join("\n"));
}

// ---------------------------------------------------------------
// RECIBOS: foto o PDF -> la IA lo lee -> se pide confirmar con "sí"
// ---------------------------------------------------------------
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const MAX_BYTES = 5 * 1024 * 1024;

type PendingPayload = {
  amount: number;
  description: string;
  date: string;
  categoryId: string;
  cardId: string | null;
  isExtra: boolean;
  isFreeMoney: boolean;
  unknownCategory: boolean;
};

async function downloadMedia(mediaId: string) {
  const version = process.env.WHATSAPP_GRAPH_VERSION || "v21.0";
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const meta = await fetch(`https://graph.facebook.com/${version}/${mediaId}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!meta.ok) return null;
  const info = await meta.json();
  if (!info.url) return null;
  if (info.file_size && Number(info.file_size) > MAX_BYTES) return { tooBig: true as const };
  const file = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } });
  if (!file.ok) return null;
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > MAX_BYTES) return { tooBig: true as const };
  return { base64: buf.toString("base64"), mimeType: String(info.mime_type ?? "").split(";")[0] };
}

function titleCase(s: string) {
  return s
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ");
}

async function handleReceipt(db: SupabaseClient, link: Link, msg: any, caption: string) {
  const media = msg.image ?? msg.document;
  if (msg.type === "document" && media?.mime_type !== "application/pdf") {
    await sendText(link.phone, "📄 De documentos solo leo PDF (por ejemplo, la factura electrónica). También puedes mandar una foto del recibo.");
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    await sendText(link.phone, "📸 La lectura de recibos todavía no está activada. Mientras tanto, escríbeme el gasto, por ejemplo: *supermaxi 34,50*.");
    return;
  }

  await sendText(link.phone, "📸 Recibido, estoy leyendo el recibo…");

  const file = media?.id ? await downloadMedia(media.id) : null;
  if (!file) {
    await sendText(link.phone, "⚠️ No pude descargar el archivo. Intenta enviarlo otra vez.");
    return;
  }
  if ("tooBig" in file) {
    await sendText(link.phone, "⚠️ El archivo pesa más de 5 MB. Prueba con una foto normal (no en calidad HD) o un PDF más liviano.");
    return;
  }
  const mediaType = msg.type === "document" ? "application/pdf" : IMAGE_TYPES.includes(file.mimeType) ? file.mimeType : "image/jpeg";

  const ctx = await loadContext(db, link.household_id);
  const today = todayEcuador();
  const receipt = await readReceipt({
    base64: file.base64,
    mediaType,
    categories: ctx.categories.map((c) => c.name),
    today,
  });

  if (!receipt || !receipt.isReceipt || !receipt.amount) {
    await sendText(
      link.phone,
      "🤔 No logré leer el total de ese recibo. Prueba con una foto más cerca y con buena luz, o escríbeme el gasto: *supermaxi 34,50*."
    );
    return;
  }

  // Descripción: si ya registraron este local, usa el mismo nombre (así los promedios quedan juntos).
  const { data: history } = await db
    .from("expenses")
    .select("description, category_id, card_id")
    .eq("household_id", link.household_id)
    .order("created_at", { ascending: false })
    .limit(400);
  const hist = (history ?? []) as { description: string; category_id: string; card_id: string | null }[];
  const merchant = receipt.merchant ? titleCase(receipt.merchant) : receipt.summary ? titleCase(receipt.summary) : "Compra";
  const mKey = descriptionKey(merchant);
  const firstWord = mKey.split(" ")[0] ?? "";
  const same =
    hist.find((h) => descriptionKey(h.description) === mKey) ??
    (firstWord.length >= 4 ? hist.find((h) => descriptionKey(h.description).startsWith(firstWord)) : undefined);
  const description = same ? stripAutoSuffix(same.description) : merchant;

  // Categoría: historial del local > lo que sugirió la IA > Otros.
  let categoryId = same?.category_id ?? null;
  let unknownCategory = false;
  if (!categoryId && receipt.category) {
    const k = normalizeText(receipt.category);
    categoryId = ctx.categories.find((c) => normalizeText(c.name) === k)?.id ?? null;
  }
  if (!categoryId) {
    const fallback = parseExpenseMessage(`${merchant} ${receipt.amount}`, [], ctx.categories, hist);
    categoryId = fallback?.categoryId ?? ctx.categories[0]?.id ?? null;
    unknownCategory = fallback?.categoryReason === "otros";
  }
  if (!categoryId) {
    await sendText(link.phone, "⚠️ No encontré categorías en tu hogar. Revisa la app.");
    return;
  }

  // Tarjeta y marcas: del texto que acompaña la foto (ej. "daya libre").
  const fromCaption = caption ? parseExpenseMessage(`${caption} ${receipt.amount}`, ctx.cards, ctx.categories, hist) : null;
  const cardId = fromCaption?.cardId ?? null;

  // Fecha: la del recibo si es de los últimos 60 días; si no, hoy.
  const minDate = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
  const date = receipt.date && receipt.date <= today && receipt.date >= minDate ? receipt.date : today;

  const payload: PendingPayload = {
    amount: receipt.amount,
    description,
    date,
    categoryId,
    cardId,
    isExtra: fromCaption?.isExtra ?? false,
    isFreeMoney: fromCaption?.isFreeMoney ?? false,
    unknownCategory,
  };
  await db.from("whatsapp_pending_receipts").delete().eq("phone", link.phone);
  await db.from("whatsapp_pending_receipts").insert({
    phone: link.phone,
    user_id: link.user_id,
    household_id: link.household_id,
    payload,
  });

  const cat = ctx.categories.find((c) => c.id === categoryId);
  const card = ctx.cards.find((c) => c.id === cardId);
  const cardLine = card
    ? `💳 ${card.name}`
    : receipt.paidWithCard
    ? "💳 pagado con tarjeta, pero no sé cuál (dime *sí daya* o *sí marco*)"
    : "💵 efectivo / sin tarjeta";
  await sendText(
    link.phone,
    [
      "📸 Leí este recibo:",
      `*${money(receipt.amount)}* · ${description}${receipt.summary ? ` (${receipt.summary})` : ""}`,
      `📅 ${date.slice(8, 10)}/${date.slice(5, 7)} · ${cat ? `${cat.icon} ${cat.name}` : ""}`,
      cardLine,
      "",
      "Responde *sí* para registrarlo o *no* para descartarlo.",
      "También puedes corregir: *sí 52,30* · *sí daya* · *sí libre*.",
    ].join("\n")
  );
}

async function latestPending(db: SupabaseClient, link: Link) {
  const { data } = await db
    .from("whatsapp_pending_receipts")
    .select("id, payload, expires_at")
    .eq("phone", link.phone)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data as { id: string; payload: PendingPayload } | null;
}

async function confirmReceipt(db: SupabaseClient, link: Link, rest: string, waId: string) {
  const pending = await latestPending(db, link);
  if (!pending) {
    // Sin recibo pendiente: "ok 20" o "listo 15" se tratan como gasto normal.
    if (rest && parseAmount(rest)) return registerExpense(db, link, rest, waId);
    await sendText(link.phone, "No tengo ningún recibo esperando confirmación (duran 30 minutos). Mándame la foto otra vez o escribe el gasto.");
    return;
  }
  const ctx = await loadContext(db, link.household_id);
  const p = { ...pending.payload };

  if (rest) {
    // Correcciones: monto, tarjeta, "libre", "imprevisto", "efectivo".
    const amt = parseAmount(rest);
    if (amt) p.amount = amt.amount;
    const hint = parseExpenseMessage(`${amt ? amt.rest : rest} ${p.amount}`, ctx.cards, ctx.categories, []);
    if (hint?.cardId) p.cardId = hint.cardId;
    if (/efectivo|sin tarjeta/i.test(rest)) p.cardId = null;
    if (hint?.isFreeMoney) p.isFreeMoney = true;
    if (hint?.isExtra) p.isExtra = true;
  }

  await db.from("whatsapp_pending_receipts").delete().eq("phone", link.phone);
  await saveAndReply(db, link, ctx, { ...p, waId });
}

async function rejectReceipt(db: SupabaseClient, link: Link) {
  const pending = await latestPending(db, link);
  await db.from("whatsapp_pending_receipts").delete().eq("phone", link.phone);
  await sendText(link.phone, pending ? "🗑️ Listo, descarté ese recibo. No se registró nada." : "No había ningún recibo pendiente.");
}

async function undoLast(db: SupabaseClient, link: Link) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: last } = await db
    .from("expenses")
    .select("id, description, amount")
    .eq("household_id", link.household_id)
    .eq("created_by", link.user_id)
    .eq("source", "whatsapp")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!last) {
    await sendText(link.phone, "No encontré nada registrado por WhatsApp en las últimas 24 horas para deshacer.");
    return;
  }
  await db.from("expenses").delete().eq("id", last.id);
  await sendText(link.phone, `↩️ Borré: *${money(Number(last.amount))}* · ${last.description}`);
}

async function sendSummary(db: SupabaseClient, link: Link) {
  const month = todayEcuador().slice(0, 7);
  const ctx = await loadContext(db, link.household_id);
  const [{ data: exp }, { data: inc }] = await Promise.all([
    db
      .from("expenses")
      .select("amount, category_id, is_card_payment")
      .eq("household_id", link.household_id)
      .gte("expense_date", `${month}-01`)
      .lte("expense_date", monthEndKey(month)),
    db
      .from("income_entries")
      .select("amount")
      .eq("household_id", link.household_id)
      .gte("entry_date", `${month}-01`)
      .lte("entry_date", monthEndKey(month)),
  ]);
  const spent = (exp ?? []).reduce((s, e: any) => s + Number(e.amount), 0);
  const income = (inc ?? []).reduce((s, e: any) => s + Number(e.amount), 0);
  const byCat = new Map<string, number>();
  (exp ?? []).forEach((e: any) => {
    if (e.is_card_payment) return;
    byCat.set(e.category_id, (byCat.get(e.category_id) ?? 0) + Number(e.amount));
  });
  const top = Array.from(byCat.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([id, amt]) => {
      const c = ctx.categories.find((x) => x.id === id);
      return `• ${c ? `${c.icon} ${c.name}` : "Sin categoría"}: ${money(amt)}`;
    });
  const balance = income - spent;
  await sendText(
    link.phone,
    [
      `📊 *Resumen del mes*`,
      `💵 Ingresos: ${money(income)}`,
      `🧾 Gastos: ${money(spent)}`,
      `${balance >= 0 ? "🎉" : "⚠️"} Balance: ${money(balance)}`,
      top.length ? `\nLo que más pesa:\n${top.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n")
  );
}

async function answerQuery(db: SupabaseClient, link: Link, normText: string) {
  const ctx = await loadContext(db, link.household_id);
  const cat = ctx.categories.find((c) =>
    normalizeText(c.name)
      .split(" ")
      .filter((w) => w.length >= 4)
      .some((w) => normText.includes(w))
  );
  if (!cat) return sendSummary(db, link);
  const month = todayEcuador().slice(0, 7);
  const spent = await monthSpentInCategory(db, link.household_id, cat.id, month);
  const limit = Number(ctx.budgets.find((b) => b.category_id === cat.id)?.monthly_limit ?? 0);
  if (limit > 0) {
    const [y, m] = month.split("-").map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    const today = Number(todayEcuador().slice(8, 10));
    const pct = (spent / limit) * 100;
    await sendText(
      link.phone,
      `${cat.icon} Llevan *${money(spent)}* de ${money(limit)} en ${cat.name} este mes (${pct.toFixed(0)}%). Quedan ${money(
        Math.max(limit - spent, 0)
      )} y ${lastDay - today} días.`
    );
  } else {
    await sendText(link.phone, `${cat.icon} Llevan *${money(spent)}* en ${cat.name} este mes (sin límite definido).`);
  }
}
