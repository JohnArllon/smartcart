"use client";

import React, { useEffect, useMemo, useState } from "react";

type ColumnStatus = "PANTRY" | "TO_BUY" | "IN_CART" | "BOUGHT";

interface KanbanCard {
  id: string;
  workspace_id: string;
  title: string;
  category: string;
  card_color: string;
  column_status: ColumnStatus;
  position: number;
  planned_qty: number;
  unit_label: string;
  shelf_unit_price: number | null;
  last_paid_price?: number | null;
  best_store_name?: string | null;
}

const COLUMNS: { key: ColumnStatus; label: string }[] = [
  { key: "PANTRY", label: "Despensa" },
  { key: "TO_BUY", label: "Comprar" },
  { key: "IN_CART", label: "No Carrinho" },
  { key: "BOUGHT", label: "Comprado" },
];

const POSTIT_COLORS = ["#FEF08A", "#BBF7D0", "#BAE6FD", "#FBCFE8", "#FED7AA"];

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8080";
// Substitua pelo UUID do seu workspace após criar o registro inicial no banco
const DEFAULT_WORKSPACE_ID =
  process.env.NEXT_PUBLIC_WORKSPACE_ID || "00000000-0000-0000-0000-000000000001";

export default function SmartCartPage() {
  const [activeTab, setActiveTab] = useState<"KANBAN" | "SCAN">("KANBAN");
  const [activeCol, setActiveCol] = useState<ColumnStatus>("TO_BUY");
  const [cards, setCards] = useState<KanbanCard[]>([]);
  const [newTitle, setNewTitle] = useState("");
  const [newQty, setNewQty] = useState("1");
  const [newUnit, setNewUnit] = useState("un");
  const [newColor, setNewColor] = useState(POSTIT_COLORS[0]);
  const [statusMsg, setStatusMsg] = useState("");
  const [parseResult, setParseResult] = useState<string>("");

  async function loadCards() {
    try {
      const res = await fetch(`${API_BASE}/api/v1/kanban?workspace_id=${DEFAULT_WORKSPACE_ID}`);
      if (!res.ok) return;
      const data: KanbanCard[] = await res.json();
      setCards(data);
    } catch {
      // Offline / API indisponível no momento
    }
  }

  useEffect(() => {
    loadCards();
  }, []);

  async function handleAddCard(e: React.FormEvent) {
    e.preventDefault();
    if (!newTitle.trim()) return;

    const payload = {
      workspace_id: DEFAULT_WORKSPACE_ID,
      title: newTitle.trim(),
      category: "Mercado",
      card_color: newColor,
      column_status: activeCol,
      planned_qty: Number(newQty) || 1,
      unit_label: newUnit,
    };

    const res = await fetch(`${API_BASE}/api/v1/kanban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      const created: KanbanCard = await res.json();
      setCards((prev) => [...prev, created]);
      setNewTitle("");
      setNewQty("1");
    }
  }

  async function handleMoveCard(card: KanbanCard, nextCol: ColumnStatus) {
    let shelfPrice = card.shelf_unit_price;
    if (nextCol === "IN_CART") {
      const input = window.prompt(`Preço unitário na prateleira para "${card.title}" (opcional):`, "");
      if (input && input.trim() !== "") {
        const parsed = Number(input.replace(",", "."));
        if (!Number.isNaN(parsed) && parsed > 0) {
          shelfPrice = parsed;
        }
      }
    }

    const res = await fetch(`${API_BASE}/api/v1/kanban/${card.id}/move`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        column_status: nextCol,
        position: card.position,
        shelf_unit_price: shelfPrice,
      }),
    });

    if (res.ok) {
      setCards((prev) =>
        prev.map((c) =>
          c.id === card.id ? { ...c, column_status: nextCol, shelf_unit_price: shelfPrice } : c
        )
      );
    }
  }

  async function handleUploadDoc(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg("Processando nota/documento...");
    const formData = new FormData();
    formData.append("file", file);

    const res = await fetch(`${API_BASE}/api/v1/receipts/parse-document`, {
      method: "POST",
      body: formData,
    });
    const text = await res.text();
    setParseResult(text);
    setStatusMsg(res.ok ? "Leitura concluída! Revise os itens abaixo." : "Falha ao ler documento.");
  }

  const cartTotal = useMemo(() => {
    return cards
      .filter((c) => c.column_status === "IN_CART" && c.shelf_unit_price)
      .reduce((acc, c) => acc + Number(c.shelf_unit_price) * Number(c.planned_qty), 0);
  }, [cards]);

  const visibleCards = cards.filter((c) => c.column_status === activeCol);

  return (
    <main className="min-h-screen bg-slate-100 text-slate-900 pb-20 max-w-md mx-auto">
      <header className="sticky top-0 z-10 bg-slate-900 text-white px-4 py-3 flex items-center justify-between shadow">
        <div>
          <h1 className="text-base font-bold">SmartCart</h1>
          <p className="text-xs text-slate-300">
            Carrinho: <span className="font-semibold text-emerald-300">R$ {cartTotal.toFixed(2)}</span>
          </p>
        </div>
        <div className="flex gap-2 text-xs">
          <button
            onClick={() => setActiveTab("KANBAN")}
            className={`px-3 py-1.5 rounded-lg font-medium ${
              activeTab === "KANBAN" ? "bg-amber-300 text-slate-950" : "bg-slate-800 text-slate-200"
            }`}
          >
            Post-its
          </button>
          <button
            onClick={() => setActiveTab("SCAN")}
            className={`px-3 py-1.5 rounded-lg font-medium ${
              activeTab === "SCAN" ? "bg-amber-300 text-slate-950" : "bg-slate-800 text-slate-200"
            }`}
          >
            Nota / PDF
          </button>
        </div>
      </header>

      {activeTab === "KANBAN" ? (
        <div className="p-3 space-y-3">
          {/* Abas das colunas para uso com 1 mão no celular */}
          <div className="grid grid-cols-4 gap-1.5 bg-white p-1.5 rounded-xl shadow-sm">
            {COLUMNS.map((col) => {
              const count = cards.filter((c) => c.column_status === col.key).length;
              const selected = activeCol === col.key;
              return (
                <button
                  key={col.key}
                  onClick={() => setActiveCol(col.key)}
                  className={`py-2 px-1 rounded-lg text-xs font-semibold flex flex-col items-center ${
                    selected ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  <span>{col.label}</span>
                  <span className="text-[11px] opacity-80">({count})</span>
                </button>
              );
            })}
          </div>

          {/* Adicionar novo post-it */}
          <form onSubmit={handleAddCard} className="bg-white p-3 rounded-xl shadow-sm space-y-2">
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="Novo post-it (ex: Café 500g)..."
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                className="flex-1 border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
              <input
                type="number"
                step="0.1"
                value={newQty}
                onChange={(e) => setNewQty(e.target.value)}
                className="w-16 border border-slate-300 rounded-lg px-2 py-2 text-sm text-center"
              />
              <select
                value={newUnit}
                onChange={(e) => setNewUnit(e.target.value)}
                className="border border-slate-300 rounded-lg px-2 py-2 text-sm bg-white"
              >
                <option value="un">un</option>
                <option value="kg">kg</option>
                <option value="L">L</option>
              </select>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex gap-1.5">
                {POSTIT_COLORS.map((hex) => (
                  <button
                    type="button"
                    key={hex}
                    onClick={() => setNewColor(hex)}
                    style={{ backgroundColor: hex }}
                    className={`w-6 h-6 rounded-full border ${
                      newColor === hex ? "ring-2 ring-slate-900 scale-110" : "border-slate-300"
                    }`}
                  />
                ))}
              </div>
              <button
                type="submit"
                className="bg-slate-900 text-white text-xs font-semibold px-4 py-2 rounded-lg"
              >
                + Colar Post-it
              </button>
            </div>
          </form>

          {/* Lista de post-its da coluna */}
          <div className="space-y-2.5">
            {visibleCards.length === 0 ? (
              <p className="text-center text-sm text-slate-500 py-8">Nenhum post-it nesta coluna.</p>
            ) : (
              visibleCards.map((card) => (
                <div
                  key={card.id}
                  style={{ backgroundColor: card.card_color || "#FEF08A" }}
                  className="p-3.5 rounded-xl shadow-sm border border-black/10 flex items-center justify-between gap-2"
                >
                  <div>
                    <div className="font-bold text-sm text-slate-900">{card.title}</div>
                    <div className="text-xs text-slate-700 mt-0.5">
                      Qtd: <strong>{card.planned_qty} {card.unit_label}</strong>
                      {card.shelf_unit_price ? ` • Prateleira: R$ ${card.shelf_unit_price.toFixed(2)}` : ""}
                    </div>
                    {card.last_paid_price ? (
                      <div className="text-[11px] text-slate-700 mt-0.5">
                        Último pago: R$ {card.last_paid_price.toFixed(2)}
                        {card.best_store_name ? ` (Menor: ${card.best_store_name})` : ""}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-1 shrink-0">
                    {activeCol !== "IN_CART" && activeCol !== "BOUGHT" && (
                      <button
                        onClick={() => handleMoveCard(card, "IN_CART")}
                        className="bg-slate-900/90 text-white text-[11px] font-semibold px-2.5 py-1.5 rounded-lg"
                      >
                        → Carrinho
                      </button>
                    )}
                    {activeCol === "IN_CART" && (
                      <button
                        onClick={() => handleMoveCard(card, "BOUGHT")}
                        className="bg-emerald-700 text-white text-[11px] font-semibold px-2.5 py-1.5 rounded-lg"
                      >
                        ✓ Comprado
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="p-4 space-y-3">
          <div className="bg-white p-4 rounded-xl shadow-sm space-y-3">
            <h2 className="font-bold text-sm">Enviar PDF (CamScanner / Impressora) ou Foto</h2>
            <input
              type="file"
              accept="application/pdf,image/*"
              onChange={handleUploadDoc}
              className="block w-full text-xs text-slate-600 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-slate-900 file:text-white file:font-semibold"
            />
            {statusMsg && <p className="text-xs font-medium text-slate-700">{statusMsg}</p>}
            {parseResult && (
              <pre className="text-[11px] bg-slate-900 text-emerald-200 p-3 rounded-lg overflow-x-auto max-h-80">
                {parseResult}
              </pre>
            )}
          </div>
        </div>
      )}
    </main>
  );
}