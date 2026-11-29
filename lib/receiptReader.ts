// Lee una foto o PDF de un recibo/factura con Claude (API de Anthropic) y
// devuelve los datos clave. Solo se ejecuta en el servidor (webhook).
//
// Variables de entorno: ANTHROPIC_API_KEY (obligatoria),
// ANTHROPIC_MODEL (opcional, por defecto un modelo rápido y económico).

export type ReceiptData = {
  isReceipt: boolean;
  amount: number | null; // total pagado, con IVA
  merchant: string | null;
  date: string | null; // YYYY-MM-DD
  category: string | null; // nombre de una de las categorías del hogar
  summary: string | null; // qué se compró, en pocas palabras
  paidWithCard: boolean | null;
};

const DEFAULT_MODEL = "claude-haiku-5-5";

export function buildPrompt(categories: string[], today: string) {
  return [
    "Eres un asistente que lee recibos, tickets y facturas electrónicas (RIDE del SRI) de Ecuador.",
    `Hoy es ${today}. La moneda es el dólar estadounidense.`,
    "Extrae los datos del documento y responde SOLO con un objeto JSON, sin texto adicional, con estas claves:",
    '- "is_receipt": true si es un recibo, ticket, factura o comprobante de pago; false si no lo es.',
    '- "amount": el TOTAL pagado (con IVA, propina y recargos incluidos) como número con punto decimal, o null si no se ve.',
    '- "merchant": nombre comercial del local (ej. "Supermaxi El Bosque", "Fybeca"), corto, sin "S.A." ni RUC.',
    '- "date": fecha de la compra en formato YYYY-MM-DD, o null si no aparece. Las fechas en Ecuador se escriben día/mes/año.',
    `- "category": la categoría más adecuada, elegida EXACTAMENTE de esta lista: ${categories.map((c) => `"${c}"`).join(", ")}.`,
    '- "summary": qué se compró, en máximo 6 palabras (ej. "víveres y limpieza").',
    '- "paid_with_card": true si el comprobante indica pago con tarjeta de crédito/débito, false si indica efectivo, null si no se sabe.',
    "Si hay varios totales (subtotal, IVA, total), usa el total final que pagó el cliente.",
  ].join("\n");
}

export function parseReceiptJson(text: string): ReceiptData | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let obj: any;
  try {
    obj = JSON.parse(match[0]);
  } catch {
    return null;
  }
  const rawAmount = typeof obj.amount === "string" ? parseFloat(obj.amount.replace(",", ".")) : Number(obj.amount);
  const amount = isFinite(rawAmount) && rawAmount > 0 ? Math.round(rawAmount * 100) / 100 : null;
  const date = typeof obj.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(obj.date) ? obj.date : null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : null);
  return {
    isReceipt: obj.is_receipt !== false,
    amount,
    merchant: str(obj.merchant),
    date,
    category: str(obj.category),
    summary: str(obj.summary),
    paidWithCard: typeof obj.paid_with_card === "boolean" ? obj.paid_with_card : null,
  };
}

export async function readReceipt(opts: {
  base64: string;
  mediaType: string; // image/jpeg, image/png, image/webp o application/pdf
  categories: string[];
  today: string;
}): Promise<ReceiptData | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    console.error("Recibos: falta ANTHROPIC_API_KEY");
    return null;
  }
  const isPdf = opts.mediaType === "application/pdf";
  const media = isPdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: opts.base64 } }
    : { type: "image", source: { type: "base64", media_type: opts.mediaType, data: opts.base64 } };

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: 400,
      messages: [
        {
          role: "user",
          content: [media, { type: "text", text: buildPrompt(opts.categories, opts.today) }],
        },
      ],
    }),
  });
  if (!res.ok) {
    console.error("Recibos: error de la API de Anthropic", res.status, await res.text());
    return null;
  }
  const data = await res.json();
  const text = (data.content ?? [])
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("\n");
  return parseReceiptJson(text);
}
