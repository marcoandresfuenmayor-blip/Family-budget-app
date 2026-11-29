"use client";

import { useEffect, useMemo, useState } from "react";
import AuthGuard from "@/components/AuthGuard";
import { Icon, PageHeader, Pill, Section } from "@/components/ui";
import { useHousehold } from "@/lib/HouseholdContext";
import { useTable } from "@/lib/hooks";
import { supabase } from "@/lib/supabaseClient";
import { Card, Category, CategoryBudget, Expense } from "@/lib/types";
import { formatCurrency, toMonthValue } from "@/lib/utils";
import { normalizeText, toDateKey } from "@/lib/insights";

// ---------------------------------------------------------------
// Tipos de esta sección
// ---------------------------------------------------------------
type Status = "ok" | "low" | "out";
type Kind = "quincenal" | "semanal";

type PantryItem = {
  id: string;
  household_id: string;
  name: string;
  brand: string | null;
  size: string | null;
  grupo: string;
  frequency: Kind;
  status: Status;
  default_qty: number;
  last_price: number | null;
  last_price_date: string | null;
  active: boolean;
};
type PantryPrice = { id: string; item_id: string; unit_price: number; qty: number; purchased_on: string };
type Extra = { id: string; name: string; qty: number; est_price: number | null; kind: Kind };
type Trip = {
  id: string;
  kind: "quincenal" | "semanal" | "extra";
  store: string | null;
  trip_date: string;
  planned_total: number;
  actual_total: number;
  items_count: number;
  off_list_count: number;
  expense_id: string | null;
};
type Settings = {
  household_id: string;
  next_big_date: string | null;
  weekly_day: number | null;
  budget_quincenal: number | null;
  budget_semanal: number | null;
  default_store: string | null;
};

type Row = {
  key: string;
  itemId: string | null;
  extraId: string | null;
  label: string;
  detail: string;
  lastPrice: number | null;
  qty: number;
  offList: boolean;
  status?: Status;
};
type CartLine = { checked: boolean; qty: string; price: string };

const GROUPS = ["Frutas y verduras", "Lácteos y huevos", "Carnes", "Básicos", "Panadería", "Bebidas", "Limpieza", "Aseo personal", "José Ignacio", "Mascotas", "Otros"];
const STATUS_LABEL: Record<Status, string> = { ok: "Hay", low: "Queda poco", out: "No hay" };
const STATUS_STYLE: Record<Status, string> = {
  ok: "bg-emerald-50 text-emerald-700 border-emerald-200",
  low: "bg-amber-50 text-amber-700 border-amber-200",
  out: "bg-rose-50 text-rose-700 border-rose-200",
};
const NEXT_STATUS: Record<Status, Status> = { ok: "low", low: "out", out: "ok" };
const DAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

const STARTER: Omit<PantryItem, "id" | "household_id" | "status" | "last_price" | "last_price_date" | "active">[] = [
  { name: "Leche", brand: null, size: "1 L", grupo: "Lácteos y huevos", frequency: "quincenal", default_qty: 6 },
  { name: "Huevos", brand: null, size: "30 u", grupo: "Lácteos y huevos", frequency: "quincenal", default_qty: 1 },
  { name: "Queso", brand: null, size: null, grupo: "Lácteos y huevos", frequency: "quincenal", default_qty: 1 },
  { name: "Arroz", brand: null, size: "5 lb", grupo: "Básicos", frequency: "quincenal", default_qty: 1 },
  { name: "Aceite", brand: null, size: "1 L", grupo: "Básicos", frequency: "quincenal", default_qty: 1 },
  { name: "Azúcar", brand: null, size: "2 kg", grupo: "Básicos", frequency: "quincenal", default_qty: 1 },
  { name: "Café", brand: null, size: null, grupo: "Básicos", frequency: "quincenal", default_qty: 1 },
  { name: "Pollo", brand: null, size: null, grupo: "Carnes", frequency: "quincenal", default_qty: 1 },
  { name: "Carne", brand: null, size: null, grupo: "Carnes", frequency: "quincenal", default_qty: 1 },
  { name: "Pan", brand: null, size: null, grupo: "Panadería", frequency: "semanal", default_qty: 1 },
  { name: "Frutas de la semana", brand: null, size: null, grupo: "Frutas y verduras", frequency: "semanal", default_qty: 1 },
  { name: "Verduras de la semana", brand: null, size: null, grupo: "Frutas y verduras", frequency: "semanal", default_qty: 1 },
  { name: "Papel higiénico", brand: null, size: null, grupo: "Limpieza", frequency: "quincenal", default_qty: 1 },
  { name: "Detergente", brand: null, size: null, grupo: "Limpieza", frequency: "quincenal", default_qty: 1 },
  { name: "Pañales", brand: null, size: null, grupo: "José Ignacio", frequency: "quincenal", default_qty: 1 },
  { name: "Pasta dental", brand: null, size: null, grupo: "Aseo personal", frequency: "quincenal", default_qty: 1 },
];

function addDays(key: string, n: number) {
  const d = new Date(key + "T00:00:00");
  d.setDate(d.getDate() + n);
  return toDateKey(d);
}
function daysBetween(a: string, b: string) {
  return Math.round((new Date(b + "T00:00:00").getTime() - new Date(a + "T00:00:00").getTime()) / 86400000);
}
function fmtDay(key: string) {
  return new Date(key + "T00:00:00").toLocaleDateString("es-ES", { weekday: "short", day: "numeric", month: "short" });
}
const itemTitle = (i: PantryItem) => [i.name, i.brand].filter(Boolean).join(" · ");

export default function ComprasPage() {
  return (
    <AuthGuard>
      <ComprasContent />
    </AuthGuard>
  );
}

function ComprasContent() {
  const { householdId, session } = useHousehold();
  const userId = session?.user.id ?? null;
  const { data: items, refresh: refreshItems } = useTable<PantryItem>("pantry_items", householdId, { column: "name" });
  const { data: prices, refresh: refreshPrices } = useTable<PantryPrice>("pantry_prices", householdId, {
    column: "purchased_on",
    ascending: false,
  });
  const { data: extras, refresh: refreshExtras } = useTable<Extra>("shopping_extras", householdId, { column: "created_at" });
  const { data: trips, refresh: refreshTrips } = useTable<Trip>("shopping_trips", householdId, { column: "trip_date", ascending: false });
  const { data: categories } = useTable<Category>("categories", householdId, { column: "name" });
  const { data: budgets } = useTable<CategoryBudget>("category_budgets", householdId);
  const { data: cards } = useTable<Card>("cards", householdId, { column: "name" });
  const { data: expenses, refresh: refreshExpenses } = useTable<Expense>("expenses", householdId);
  const [settings, setSettings] = useState<Settings | null>(null);

  const loadSettings = async () => {
    if (!householdId) return;
    const { data } = await supabase.from("shopping_settings").select("*").eq("household_id", householdId).maybeSingle();
    setSettings((data as Settings) ?? null);
  };
  useEffect(() => {
    loadSettings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [householdId]);

  const today = toDateKey(new Date());
  const month = toMonthValue(new Date());
  const activeItems = items.filter((i) => i.active);

  // ---- Presupuesto: Alimentación del mes
  const foodCat = categories.find((c) => normalizeText(c.name).includes("aliment"));
  const foodLimit = Number(budgets.find((b) => b.category_id === foodCat?.id)?.monthly_limit ?? 0);
  const foodSpent = expenses
    .filter((e) => e.category_id === foodCat?.id && e.expense_date.startsWith(month))
    .reduce((s, e) => s + Number(e.amount), 0);
  const tripsThisMonth = trips.filter((t) => t.trip_date.startsWith(month));
  const plannedSpent = tripsThisMonth.reduce((s, t) => s + Number(t.actual_total), 0);
  const outsidePlanned = Math.max(0, foodSpent - plannedSpent);

  const budgetQ = settings?.budget_quincenal ?? (foodLimit ? Math.round(foodLimit * 0.35) : null);
  const budgetS = settings?.budget_semanal ?? (foodLimit ? Math.round((foodLimit * 0.3) / 4.33) : null);

  // ---- Próximas compras
  let nextBig = settings?.next_big_date ?? null;
  if (nextBig) while (nextBig < today) nextBig = addDays(nextBig, 15);
  const weeklyDay = settings?.weekly_day ?? null;
  const nextWeekly = weeklyDay === null ? null : addDays(today, (weeklyDay - new Date().getDay() + 7) % 7);

  // ---- Lista
  const [kind, setKind] = useState<Kind>("quincenal");
  const rows: Row[] = useMemo(() => {
    const needed = activeItems.filter((i) => {
      if (kind === "semanal") {
        if (i.frequency !== "semanal") return false;
        // Perecibles: vuelven solos a la lista si no se compraron en los últimos 5 días.
        const stale = !i.last_price_date || daysBetween(i.last_price_date, today) >= 5;
        return i.status !== "ok" || stale;
      }
      if (i.frequency === "semanal") {
        const stale = !i.last_price_date || daysBetween(i.last_price_date, today) >= 5;
        return i.status !== "ok" || stale;
      }
      return i.status !== "ok";
    });
    const list: Row[] = needed.map((i) => ({
      key: i.id,
      itemId: i.id,
      extraId: null,
      label: itemTitle(i),
      detail: [i.size, i.grupo].filter(Boolean).join(" · "),
      lastPrice: i.last_price,
      qty: Number(i.default_qty) || 1,
      offList: false,
      status: i.status,
    }));
    extras
      .filter((x) => kind === "quincenal" || x.kind === "semanal")
      .forEach((x) =>
        list.push({
          key: `x:${x.id}`,
          itemId: null,
          extraId: x.id,
          label: x.name,
          detail: "agregado a la lista",
          lastPrice: x.est_price,
          qty: Number(x.qty) || 1,
          offList: false,
        })
      );
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, extras, kind, today]);

  const [cart, setCart] = useState<Record<string, CartLine>>({});
  const [offList, setOffList] = useState<Row[]>([]);
  const allRows = [...rows, ...offList];
  const line = (r: Row): CartLine =>
    cart[r.key] ?? { checked: false, qty: String(r.qty), price: r.lastPrice != null ? String(r.lastPrice) : "" };
  const setLine = (r: Row, patch: Partial<CartLine>) => setCart((c) => ({ ...c, [r.key]: { ...line(r), ...patch } }));
  const subtotal = (r: Row) => (Number(line(r).qty) || 0) * (Number(String(line(r).price).replace(",", ".")) || 0);
  const plannedTotal = rows.reduce((s, r) => s + subtotal(r), 0);
  const cartTotal = allRows.filter((r) => line(r).checked).reduce((s, r) => s + subtotal(r), 0);
  const budget = kind === "quincenal" ? budgetQ : budgetS;
  const missingPrices = rows.filter((r) => !line(r).price).length;

  const [newExtra, setNewExtra] = useState("");
  async function addExtra() {
    const name = newExtra.trim();
    if (!name || !householdId) return;
    await supabase.from("shopping_extras").insert({ household_id: householdId, name, kind, added_by: userId });
    setNewExtra("");
    refreshExtras();
  }
  async function removeExtra(id: string) {
    await supabase.from("shopping_extras").delete().eq("id", id);
    refreshExtras();
  }
  async function extraToPantry(r: Row) {
    if (!householdId || !r.extraId) return;
    await supabase.from("pantry_items").insert({
      household_id: householdId,
      name: r.label,
      grupo: kind === "semanal" ? "Frutas y verduras" : "Otros",
      frequency: kind,
      status: "out",
      default_qty: r.qty,
      last_price: r.lastPrice,
    });
    await supabase.from("shopping_extras").delete().eq("id", r.extraId);
    refreshExtras();
    refreshItems();
  }

  const [offName, setOffName] = useState("");
  const [offPrice, setOffPrice] = useState("");
  function addOffList() {
    const name = offName.trim();
    if (!name) return;
    const key = `o:${Date.now()}`;
    const r: Row = { key, itemId: null, extraId: null, label: name, detail: "fuera de la lista", lastPrice: null, qty: 1, offList: true };
    setOffList((l) => [...l, r]);
    setCart((c) => ({ ...c, [key]: { checked: true, qty: "1", price: offPrice } }));
    setOffName("");
    setOffPrice("");
  }

  // ---- Terminar compra
  const [finishing, setFinishing] = useState(false);
  const [store, setStore] = useState("");
  const [tripDate, setTripDate] = useState(today);
  const [cardId, setCardId] = useState("");
  const [registerExpense, setRegisterExpense] = useState(true);
  const [expenseCat, setExpenseCat] = useState("");
  const [saving, setSaving] = useState(false);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);

  function openFinish() {
    setStore(settings?.default_store ?? "Supermaxi");
    setTripDate(today);
    setExpenseCat(foodCat?.id ?? categories[0]?.id ?? "");
    setFinishing(true);
  }

  async function finish() {
    if (!householdId) return;
    const bought = allRows.filter((r) => line(r).checked);
    if (bought.length === 0) return;
    setSaving(true);
    const actual = Math.round(cartTotal * 100) / 100;
    const { data: trip, error } = await supabase
      .from("shopping_trips")
      .insert({
        household_id: householdId,
        kind,
        store: store.trim() || null,
        trip_date: tripDate,
        planned_total: Math.round(plannedTotal * 100) / 100,
        actual_total: actual,
        items_count: bought.length,
        off_list_count: bought.filter((r) => r.offList).length,
        created_by: userId,
      })
      .select("id")
      .single();
    if (error || !trip) {
      setSaving(false);
      setDoneMsg("No se pudo guardar la compra: " + (error?.message ?? ""));
      return;
    }

    for (const r of bought) {
      const l = line(r);
      const unit = Number(String(l.price).replace(",", ".")) || 0;
      const qty = Number(l.qty) || 1;
      if (r.itemId) {
        if (unit > 0) {
          await supabase.from("pantry_prices").insert({
            household_id: householdId,
            item_id: r.itemId,
            trip_id: trip.id,
            unit_price: unit,
            qty,
            purchased_on: tripDate,
          });
        }
        await supabase
          .from("pantry_items")
          .update({ status: "ok", ...(unit > 0 ? { last_price: unit, last_price_date: tripDate } : { last_price_date: tripDate }) })
          .eq("id", r.itemId);
      } else if (r.extraId) {
        await supabase.from("shopping_extras").delete().eq("id", r.extraId);
      }
    }

    if (registerExpense && expenseCat && actual > 0) {
      const { data: exp } = await supabase
        .from("expenses")
        .insert({
          household_id: householdId,
          category_id: expenseCat,
          card_id: cardId || null,
          description: `Compra ${kind === "semanal" ? "semanal (perecibles)" : "quincenal"}${store.trim() ? ` ${store.trim()}` : ""}`,
          amount: actual,
          expense_date: tripDate,
          is_recurring: false,
          is_extra: false,
          created_by: userId,
        })
        .select("id")
        .single();
      if (exp) await supabase.from("shopping_trips").update({ expense_id: exp.id }).eq("id", trip.id);
    }

    if (kind === "quincenal") {
      await supabase
        .from("shopping_settings")
        .upsert({ household_id: householdId, next_big_date: addDays(tripDate, 15), updated_at: new Date().toISOString() });
    }

    setSaving(false);
    setFinishing(false);
    setCart({});
    setOffList([]);
    setDoneMsg(`✅ Compra guardada: ${formatCurrency(actual)}${registerExpense ? " (también quedó registrada en Gastos)" : ""}.`);
    refreshItems();
    refreshPrices();
    refreshExtras();
    refreshTrips();
    refreshExpenses();
    loadSettings();
  }

  // ---- Despensa: alta / edición
  const emptyForm = { name: "", brand: "", size: "", grupo: "Básicos", frequency: "quincenal" as Kind, default_qty: "1", price: "" };
  const [form, setForm] = useState(emptyForm);
  const [editing, setEditing] = useState<PantryItem | null>(null);
  const [filter, setFilter] = useState<"todos" | Kind | "faltan">("todos");

  function startEdit(i: PantryItem) {
    setEditing(i);
    setForm({
      name: i.name,
      brand: i.brand ?? "",
      size: i.size ?? "",
      grupo: i.grupo,
      frequency: i.frequency,
      default_qty: String(i.default_qty),
      price: i.last_price != null ? String(i.last_price) : "",
    });
  }
  async function saveItem(e: React.FormEvent) {
    e.preventDefault();
    if (!householdId || !form.name.trim()) return;
    const price = form.price ? Number(form.price.replace(",", ".")) : null;
    const row = {
      name: form.name.trim(),
      brand: form.brand.trim() || null,
      size: form.size.trim() || null,
      grupo: form.grupo,
      frequency: form.frequency,
      default_qty: Number(form.default_qty) || 1,
      ...(price !== null && (!editing || price !== editing.last_price) ? { last_price: price, last_price_date: today } : {}),
    };
    if (editing) await supabase.from("pantry_items").update(row).eq("id", editing.id);
    else await supabase.from("pantry_items").insert({ ...row, household_id: householdId, status: "out" });
    setEditing(null);
    setForm(emptyForm);
    refreshItems();
  }
  async function cycleStatus(i: PantryItem) {
    await supabase.from("pantry_items").update({ status: NEXT_STATUS[i.status] }).eq("id", i.id);
    refreshItems();
  }
  async function removeItem(i: PantryItem) {
    if (!confirm(`¿Quitar "${i.name}" de la despensa?`)) return;
    await supabase.from("pantry_items").update({ active: false }).eq("id", i.id);
    refreshItems();
  }
  async function addStarter() {
    if (!householdId) return;
    await supabase.from("pantry_items").insert(STARTER.map((s) => ({ ...s, household_id: householdId, status: "out" })));
    refreshItems();
  }

  // ---- Configuración
  const [cfg, setCfg] = useState({ next: "", day: "", bq: "", bs: "", store: "" });
  useEffect(() => {
    setCfg({
      next: nextBig ?? "",
      day: weeklyDay === null ? "" : String(weeklyDay),
      bq: budgetQ != null ? String(budgetQ) : "",
      bs: budgetS != null ? String(budgetS) : "",
      store: settings?.default_store ?? "Supermaxi",
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, foodLimit]);
  async function saveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!householdId) return;
    await supabase.from("shopping_settings").upsert({
      household_id: householdId,
      next_big_date: cfg.next || null,
      weekly_day: cfg.day === "" ? null : Number(cfg.day),
      budget_quincenal: cfg.bq ? Number(cfg.bq) : null,
      budget_semanal: cfg.bs ? Number(cfg.bs) : null,
      default_store: cfg.store.trim() || null,
      updated_at: new Date().toISOString(),
    });
    loadSettings();
  }

  // ---- Alzas de precio
  const priceChanges = useMemo(() => {
    const byItem = new Map<string, PantryPrice[]>();
    prices.forEach((p) => byItem.set(p.item_id, [...(byItem.get(p.item_id) ?? []), p]));
    const out: { item: PantryItem; prev: number; last: number; pct: number }[] = [];
    byItem.forEach((list, id) => {
      if (list.length < 2) return;
      const [last, prev] = list; // ya vienen ordenados del más reciente al más antiguo
      const item = items.find((i) => i.id === id);
      if (!item || !prev.unit_price) return;
      const pct = ((last.unit_price - prev.unit_price) / prev.unit_price) * 100;
      if (Math.abs(pct) >= 5) out.push({ item, prev: Number(prev.unit_price), last: Number(last.unit_price), pct });
    });
    return out.sort((a, b) => b.pct - a.pct);
  }, [prices, items]);

  const shownItems = activeItems.filter((i) =>
    filter === "todos" ? true : filter === "faltan" ? i.status !== "ok" : i.frequency === filter
  );
  const groups = GROUPS.concat(Array.from(new Set(activeItems.map((i) => i.grupo))).filter((g) => !GROUPS.includes(g)));

  return (
    <div className="space-y-5">
      <PageHeader
        icon="list"
        eyebrow="Hogar"
        title="Compras y despensa"
        subtitle="Compra grande cada 15 días, perecibles cada semana"
      />

      {/* Resumen */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-white rounded-3xl border border-slate-200/70 shadow-sm p-4">
          <p className="text-xs text-slate-500">Próxima compra grande</p>
          <p className="text-xl font-bold text-slate-900 mt-1">{nextBig ? fmtDay(nextBig) : "Sin fecha"}</p>
          <p className="text-xs text-slate-500">
            {nextBig ? (nextBig === today ? "¡Es hoy!" : `en ${daysBetween(today, nextBig)} días`) : "Defínela en Configuración"}
            {budgetQ ? ` · presupuesto ${formatCurrency(budgetQ)}` : ""}
          </p>
        </div>
        <div className="bg-white rounded-3xl border border-slate-200/70 shadow-sm p-4">
          <p className="text-xs text-slate-500">Perecibles (frutas y verduras)</p>
          <p className="text-xl font-bold text-slate-900 mt-1">{nextWeekly ? fmtDay(nextWeekly) : "Sin día"}</p>
          <p className="text-xs text-slate-500">
            {weeklyDay !== null ? `cada ${DAYS[weeklyDay]}` : "Elige el día en Configuración"}
            {budgetS ? ` · presupuesto ${formatCurrency(budgetS)}` : ""}
          </p>
        </div>
        <div className="bg-white rounded-3xl border border-slate-200/70 shadow-sm p-4" title="Gasto en Alimentación del mes que no salió de una compra registrada aquí (comidas fuera, tiendas, antojos).">
          <p className="text-xs text-slate-500">Alimentación este mes</p>
          <p className="text-xl font-bold text-slate-900 mt-1">
            {formatCurrency(foodSpent)}
            {foodLimit > 0 && <span className="text-sm font-medium text-slate-400"> / {formatCurrency(foodLimit)}</span>}
          </p>
          <p className="text-xs text-slate-500">
            Compras planificadas {formatCurrency(plannedSpent)} ·{" "}
            <span className={outsidePlanned > plannedSpent ? "text-rose-600 font-semibold" : ""}>fuera de ellas {formatCurrency(outsidePlanned)}</span>
          </p>
        </div>
      </div>

      {/* Lista */}
      <Section
        id="compras-lista"
        icon="list"
        accent="indigo"
        title="Lista de compras"
        subtitle="Se arma sola con lo que falta en la despensa"
        help="Aparecen los productos marcados como 'Queda poco' o 'No hay', más lo que agreguen a mano. Los perecibles semanales vuelven solos a la lista si no se compraron en los últimos 5 días. En el supermercado, marquen lo que ponen en el carrito y corrijan el precio: el total se va sumando."
        badge={<Pill tone="indigo">{rows.length}</Pill>}
      >
        <div className="card space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex bg-slate-100 rounded-xl p-1">
              {(["quincenal", "semanal"] as Kind[]).map((k) => (
                <button
                  key={k}
                  onClick={() => setKind(k)}
                  className={`text-xs font-semibold px-3 py-1.5 rounded-lg ${kind === k ? "bg-white shadow text-slate-900" : "text-slate-500"}`}
                >
                  {k === "quincenal" ? "🛒 Compra quincenal" : "🥦 Perecibles (semanal)"}
                </button>
              ))}
            </div>
            {doneMsg && <span className="text-xs font-semibold text-emerald-600">{doneMsg}</span>}
          </div>

          {allRows.length === 0 ? (
            <p className="text-sm text-slate-500 py-4 text-center">
              {activeItems.length === 0
                ? "Todavía no tienen productos en la despensa. Agréguenlos abajo o carguen los básicos sugeridos."
                : "No falta nada para esta compra. 🎉"}
            </p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {allRows.map((r) => {
                const l = line(r);
                const unit = Number(String(l.price).replace(",", ".")) || 0;
                const change = r.lastPrice && unit ? ((unit - r.lastPrice) / r.lastPrice) * 100 : 0;
                return (
                  <li key={r.key} className={`py-2 flex flex-wrap items-center gap-2 ${l.checked ? "opacity-60" : ""}`}>
                    <input
                      type="checkbox"
                      checked={l.checked}
                      onChange={(e) => setLine(r, { checked: e.target.checked })}
                      aria-label={`En el carrito: ${r.label}`}
                    />
                    <div className="flex-1 min-w-[140px]">
                      <p className={`text-sm text-slate-800 ${l.checked ? "line-through" : ""}`}>
                        {r.label}
                        {r.status && r.status !== "ok" && (
                          <span className={`ml-2 text-[10px] px-1.5 py-0.5 rounded border ${STATUS_STYLE[r.status]}`}>{STATUS_LABEL[r.status]}</span>
                        )}
                        {r.offList && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">fuera de lista</span>}
                      </p>
                      <p className="text-[11px] text-slate-400">{r.detail}</p>
                    </div>
                    <input
                      className="input !py-1 !w-14 text-center"
                      type="number"
                      min="0"
                      step="0.5"
                      value={l.qty}
                      onChange={(e) => setLine(r, { qty: e.target.value })}
                      aria-label="Cantidad"
                    />
                    <span className="text-xs text-slate-400">×</span>
                    <input
                      className="input !py-1 !w-20"
                      inputMode="decimal"
                      placeholder="precio"
                      value={l.price}
                      onChange={(e) => setLine(r, { price: e.target.value })}
                      aria-label="Precio unitario"
                    />
                    <span className="w-20 text-right text-sm font-medium tabular-nums">{formatCurrency(subtotal(r))}</span>
                    {Math.abs(change) >= 5 && (
                      <span className={`text-[11px] font-semibold ${change > 0 ? "text-rose-600" : "text-emerald-600"}`} title={`Antes ${formatCurrency(r.lastPrice ?? 0)}`}>
                        {change > 0 ? "▲" : "▼"}
                        {Math.abs(change).toFixed(0)}%
                      </span>
                    )}
                    {r.extraId && (
                      <span className="flex gap-2">
                        <button onClick={() => extraToPantry(r)} className="text-[11px] text-brand-600 hover:underline" title="Guardarlo en la despensa para las próximas compras">
                          → despensa
                        </button>
                        <button onClick={() => removeExtra(r.extraId!)} className="text-[11px] text-rose-500 hover:underline">
                          quitar
                        </button>
                      </span>
                    )}
                    {r.offList && (
                      <button onClick={() => setOffList((o) => o.filter((x) => x.key !== r.key))} className="text-[11px] text-rose-500 hover:underline">
                        quitar
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <div className="flex flex-wrap gap-2">
            <input
              className="input flex-1 min-w-[180px]"
              placeholder="Agregar a la lista (ej. velas de cumpleaños)"
              value={newExtra}
              onChange={(e) => setNewExtra(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addExtra()}
            />
            <button onClick={addExtra} className="btn-secondary !text-sm">
              Agregar
            </button>
          </div>

          <details className="text-sm">
            <summary className="cursor-pointer text-xs font-semibold text-amber-700">+ Agregar algo que compraron y no estaba en la lista</summary>
            <div className="flex flex-wrap gap-2 mt-2">
              <input className="input flex-1 min-w-[160px]" placeholder="Qué fue" value={offName} onChange={(e) => setOffName(e.target.value)} />
              <input className="input !w-24" inputMode="decimal" placeholder="precio" value={offPrice} onChange={(e) => setOffPrice(e.target.value)} />
              <button onClick={addOffList} className="btn-secondary !text-sm">
                Agregar
              </button>
            </div>
          </details>

          {/* Totales */}
          <div className="bg-slate-50 rounded-2xl p-3 space-y-1.5">
            <div className="flex justify-between text-sm">
              <span className="text-slate-500">Lista completa (estimado)</span>
              <span className="font-semibold tabular-nums">{formatCurrency(plannedTotal)}</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-slate-500">En el carrito</span>
              <span className="font-bold text-slate-900 tabular-nums">{formatCurrency(cartTotal)}</span>
            </div>
            {budget ? (
              <>
                <div className="h-2 bg-slate-200 rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full ${cartTotal > budget ? "bg-rose-500" : "bg-brand-gradient"}`}
                    style={{ width: `${Math.min(100, (Math.max(cartTotal, 0) / budget) * 100)}%` }}
                  />
                </div>
                <p className={`text-xs ${cartTotal > budget || plannedTotal > budget ? "text-rose-600" : "text-slate-500"}`}>
                  Presupuesto de esta compra: {formatCurrency(budget)}.{" "}
                  {cartTotal > budget
                    ? `Se pasan por ${formatCurrency(cartTotal - budget)}.`
                    : plannedTotal > budget
                    ? `La lista completa se pasa por ${formatCurrency(plannedTotal - budget)}: prioricen lo que dice "No hay".`
                    : `Les quedan ${formatCurrency(budget - cartTotal)}.`}
                </p>
              </>
            ) : (
              <p className="text-xs text-slate-400">Pongan un presupuesto por compra en Configuración para ver si se pasan.</p>
            )}
            {missingPrices > 0 && (
              <p className="text-[11px] text-slate-400">
                {missingPrices} producto{missingPrices === 1 ? "" : "s"} sin precio todavía: el estimado mejora con cada compra.
              </p>
            )}
          </div>

          {!finishing ? (
            <button onClick={openFinish} disabled={!allRows.some((r) => line(r).checked)} className="btn-primary w-full">
              Terminar compra ({allRows.filter((r) => line(r).checked).length} productos · {formatCurrency(cartTotal)})
            </button>
          ) : (
            <div className="border-2 border-brand-200 rounded-2xl p-3 space-y-3">
              <p className="text-sm font-semibold text-slate-800">Guardar compra de {formatCurrency(cartTotal)}</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label className="label">Dónde</label>
                  <input className="input" value={store} onChange={(e) => setStore(e.target.value)} />
                </div>
                <div>
                  <label className="label">Fecha</label>
                  <input className="input" type="date" value={tripDate} onChange={(e) => setTripDate(e.target.value)} />
                </div>
                <div>
                  <label className="label">Tarjeta</label>
                  <select className="input" value={cardId} onChange={(e) => setCardId(e.target.value)}>
                    <option value="">Efectivo / débito</option>
                    {cards.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" checked={registerExpense} onChange={(e) => setRegisterExpense(e.target.checked)} />
                Registrarla también como gasto en
                <select className="input !w-auto !py-1" value={expenseCat} onChange={(e) => setExpenseCat(e.target.value)} disabled={!registerExpense}>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.icon} {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <p className="text-[11px] text-slate-400">
                Si ya registraron este gasto (por ejemplo, por WhatsApp), desmarquen la casilla para no contarlo dos veces.
              </p>
              <div className="flex gap-2 justify-end">
                <button onClick={() => setFinishing(false)} className="btn-secondary !text-sm">
                  Cancelar
                </button>
                <button onClick={finish} disabled={saving} className="btn-primary !text-sm">
                  {saving ? "Guardando..." : "Guardar compra"}
                </button>
              </div>
            </div>
          )}
        </div>
      </Section>

      {/* Despensa */}
      <Section
        id="compras-despensa"
        icon="gift"
        accent="emerald"
        title="Despensa"
        subtitle="Lo que siempre compran, con marca y presentación"
        help="Toquen el estado de cada producto para cambiarlo entre Hay, Queda poco y No hay. Lo que no esté en 'Hay' pasa a la lista. El precio se actualiza solo con cada compra."
        badge={<Pill tone="green">{activeItems.length}</Pill>}
        openSignal={editing?.id}
      >
        <div className="card space-y-4">
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["todos", "Todos"],
                ["faltan", "Faltan"],
                ["quincenal", "Quincenales"],
                ["semanal", "Perecibles"],
              ] as const
            ).map(([v, l]) => (
              <button
                key={v}
                onClick={() => setFilter(v)}
                className={`text-xs font-semibold px-3 py-1.5 rounded-full border ${
                  filter === v ? "bg-brand-50 border-brand-300 text-brand-700" : "border-slate-200 text-slate-600"
                }`}
              >
                {l}
              </button>
            ))}
            {activeItems.length === 0 && (
              <button onClick={addStarter} className="btn-primary !text-xs !px-3 !py-1.5 ml-auto">
                Cargar productos básicos sugeridos
              </button>
            )}
          </div>

          {groups
            .filter((g) => shownItems.some((i) => i.grupo === g))
            .map((g) => (
              <div key={g}>
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">{g}</p>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {shownItems
                    .filter((i) => i.grupo === g)
                    .map((i) => (
                      <div key={i.id} className="flex items-center gap-2 border border-slate-200 rounded-xl px-3 py-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm text-slate-800 truncate">
                            {itemTitle(i)}
                            {i.frequency === "semanal" && <span className="ml-1.5 text-[10px] text-emerald-600">🥦 semanal</span>}
                          </p>
                          <p className="text-[11px] text-slate-400 truncate">
                            {[i.size, i.default_qty > 1 ? `${i.default_qty} por compra` : null].filter(Boolean).join(" · ")}
                            {i.last_price != null && ` · ${formatCurrency(Number(i.last_price))}`}
                            {i.last_price_date && ` (${new Date(i.last_price_date + "T00:00:00").toLocaleDateString("es-ES", { day: "numeric", month: "short" })})`}
                          </p>
                        </div>
                        <button
                          onClick={() => cycleStatus(i)}
                          className={`text-[11px] font-semibold px-2 py-1 rounded-lg border whitespace-nowrap ${STATUS_STYLE[i.status]}`}
                          title="Tocar para cambiar"
                        >
                          {STATUS_LABEL[i.status]}
                        </button>
                        <button onClick={() => startEdit(i)} className="text-[11px] text-brand-600 hover:underline">
                          editar
                        </button>
                        <button onClick={() => removeItem(i)} className="text-slate-300 hover:text-rose-500" aria-label="Quitar">
                          <Icon name="x" className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                </div>
              </div>
            ))}

          <form onSubmit={saveItem} className="border-t border-slate-100 pt-3 grid grid-cols-2 md:grid-cols-7 gap-2 items-end">
            <p className="col-span-2 md:col-span-7 text-sm font-semibold text-slate-700">
              {editing ? `Editar: ${editing.name}` : "Agregar producto"}
            </p>
            <div className="col-span-2">
              <label className="label">Producto</label>
              <input className="input" required placeholder="Leche" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div>
              <label className="label">Marca</label>
              <input className="input" placeholder="Vita" value={form.brand} onChange={(e) => setForm({ ...form, brand: e.target.value })} />
            </div>
            <div>
              <label className="label">Presentación</label>
              <input className="input" placeholder="1 L" value={form.size} onChange={(e) => setForm({ ...form, size: e.target.value })} />
            </div>
            <div>
              <label className="label">Grupo</label>
              <select className="input" value={form.grupo} onChange={(e) => setForm({ ...form, grupo: e.target.value })}>
                {groups.map((g) => (
                  <option key={g}>{g}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">Cada cuánto</label>
              <select className="input" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value as Kind })}>
                <option value="quincenal">Quincenal</option>
                <option value="semanal">Semanal (perecible)</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">Cant.</label>
                <input className="input" type="number" min="0.5" step="0.5" value={form.default_qty} onChange={(e) => setForm({ ...form, default_qty: e.target.value })} />
              </div>
              <div>
                <label className="label">Precio</label>
                <input className="input" inputMode="decimal" placeholder="1,10" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} />
              </div>
            </div>
            <div className="col-span-2 md:col-span-7 flex gap-2 justify-end">
              {editing && (
                <button
                  type="button"
                  onClick={() => {
                    setEditing(null);
                    setForm(emptyForm);
                  }}
                  className="btn-secondary !text-sm"
                >
                  Cancelar
                </button>
              )}
              <button type="submit" className="btn-primary !text-sm">
                {editing ? "Guardar cambios" : "Agregar a la despensa"}
              </button>
            </div>
          </form>
        </div>
      </Section>

      {/* Historial */}
      <Section
        id="compras-historial"
        icon="chart"
        accent="violet"
        title="Historial y precios"
        subtitle="Cómo les fue en cada compra y qué subió de precio"
        defaultOpen={false}
        help="Cada compra guardada: lo planeado contra lo real y cuántas cosas fueron fuera de la lista. Abajo, los productos cuyo precio cambió 5% o más entre las dos últimas compras."
      >
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          <div className="card lg:col-span-2 overflow-x-auto">
            {trips.length === 0 ? (
              <p className="text-sm text-slate-400">Todavía no hay compras guardadas.</p>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-slate-500 border-b">
                    <th className="py-2 pr-2">Fecha</th>
                    <th className="py-2 pr-2">Tipo</th>
                    <th className="py-2 pr-2 text-right">Lista</th>
                    <th className="py-2 pr-2 text-right">Real</th>
                    <th className="py-2 pr-2 text-right">Fuera de lista</th>
                  </tr>
                </thead>
                <tbody>
                  {trips.slice(0, 20).map((t) => {
                    const b = t.kind === "quincenal" ? budgetQ : t.kind === "semanal" ? budgetS : null;
                    return (
                      <tr key={t.id} className="border-b last:border-0">
                        <td className="py-2 pr-2 whitespace-nowrap">{fmtDay(t.trip_date)}</td>
                        <td className="py-2 pr-2">
                          {t.kind === "semanal" ? "🥦 Semanal" : "🛒 Quincenal"}
                          {t.store && <span className="text-slate-400"> · {t.store}</span>}
                        </td>
                        <td className="py-2 pr-2 text-right tabular-nums">{formatCurrency(Number(t.planned_total))}</td>
                        <td className={`py-2 pr-2 text-right tabular-nums font-semibold ${b && Number(t.actual_total) > b ? "text-rose-600" : ""}`}>
                          {formatCurrency(Number(t.actual_total))}
                        </td>
                        <td className="py-2 pr-2 text-right">{t.off_list_count > 0 ? `${t.off_list_count} de ${t.items_count}` : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
          <div className="card">
            <h4 className="text-sm font-semibold mb-2">Cambios de precio</h4>
            {priceChanges.length === 0 ? (
              <p className="text-sm text-slate-400">Aparecerán desde la segunda vez que compren un producto.</p>
            ) : (
              <ul className="space-y-1.5">
                {priceChanges.slice(0, 10).map((c) => (
                  <li key={c.item.id} className="flex justify-between gap-2 text-sm">
                    <span className="truncate">{itemTitle(c.item)}</span>
                    <span className={`whitespace-nowrap font-semibold ${c.pct > 0 ? "text-rose-600" : "text-emerald-600"}`}>
                      {formatCurrency(c.prev)} → {formatCurrency(c.last)} ({c.pct > 0 ? "+" : ""}
                      {c.pct.toFixed(0)}%)
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Section>

      {/* Configuración */}
      <Section
        id="compras-config"
        icon="calendar"
        accent="amber"
        title="Configuración"
        subtitle="Cada cuánto compran y cuánto quieren gastar por compra"
        defaultOpen={!settings}
        help={`Si no ponen presupuesto, se sugiere a partir del límite de Alimentación (${formatCurrency(foodLimit)}): 70% para las dos compras quincenales y 30% para los perecibles de las ~4 semanas.`}
      >
        <form onSubmit={saveSettings} className="card grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
          <div>
            <label className="label">Próxima compra grande</label>
            <input className="input" type="date" value={cfg.next} onChange={(e) => setCfg({ ...cfg, next: e.target.value })} />
          </div>
          <div>
            <label className="label">Día de perecibles</label>
            <select className="input" value={cfg.day} onChange={(e) => setCfg({ ...cfg, day: e.target.value })}>
              <option value="">Elegir</option>
              {DAYS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Presupuesto quincenal</label>
            <input className="input" type="number" min="0" value={cfg.bq} onChange={(e) => setCfg({ ...cfg, bq: e.target.value })} />
          </div>
          <div>
            <label className="label">Presupuesto semanal</label>
            <input className="input" type="number" min="0" value={cfg.bs} onChange={(e) => setCfg({ ...cfg, bs: e.target.value })} />
          </div>
          <div>
            <label className="label">Supermercado habitual</label>
            <input className="input" value={cfg.store} onChange={(e) => setCfg({ ...cfg, store: e.target.value })} />
          </div>
          <div className="sm:col-span-2 lg:col-span-5 flex justify-end">
            <button type="submit" className="btn-primary !text-sm">
              Guardar configuración
            </button>
          </div>
        </form>
      </Section>
    </div>
  );
}
