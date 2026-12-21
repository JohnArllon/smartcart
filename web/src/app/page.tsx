"use client";

import React, { useEffect, useMemo, useState } from "react";

type BuiltinKey = "PANTRY" | "TO_BUY" | "IN_CART" | "BOUGHT";

interface KanbanColumn {
  key: string;
  label: string;
  locked?: boolean; // No Carrinho e Comprado não podem ser renomeados/excluídos
}

interface KanbanCard {
  id: string;
  workspace_id: string;
  title: string;
  category: string;
  card_color: string;
  column_status: string;
  position: number;
  planned_qty: number;
  unit_label: string;
  shelf_unit_price: number | null;
  last_paid_price?: number | null;
  best_store_name?: string | null;
}

const TAIL_ORDER = ["TO_BUY", "IN_CART", "BOUGHT"] as const;

const DEFAULT_COLUMNS: KanbanColumn[] = [
  { key: "PANTRY", label: "Despensa" },
  { key: "TO_BUY", label: "Comprar" },
  { key: "IN_CART", label: "No Carrinho", locked: true },
  { key: "BOUGHT", label: "Comprado", locked: true },
];

function normalizeColumnOrder(cols: KanbanColumn[]): KanbanColumn[] {
  const byKey = new Map<string, KanbanColumn>();

  for (const col of cols) {
    if (!col?.key) continue;
    const locked = col.key === "IN_CART" || col.key === "BOUGHT";
    byKey.set(col.key, { ...col, locked });
  }

  if (!byKey.has("TO_BUY")) byKey.set("TO_BUY", { key: "TO_BUY", label: "Comprar" });
  if (!byKey.has("IN_CART")) {
    byKey.set("IN_CART", { key: "IN_CART", label: "No Carrinho", locked: true });
  }
  if (!byKey.has("BOUGHT")) {
    byKey.set("BOUGHT", { key: "BOUGHT", label: "Comprado", locked: true });
  }

  const leading = Array.from(byKey.values()).filter(
    (c) => !TAIL_ORDER.includes(c.key as (typeof TAIL_ORDER)[number])
  );
  const tail = TAIL_ORDER.map((key) => byKey.get(key)!);

  return [...leading, ...tail];
}

const POSTIT_COLORS = ["#FEF08A", "#BBF7D0", "#BAE6FD", "#FBCFE8", "#FED7AA"];

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8080";
const DEFAULT_WORKSPACE_ID =
  process.env.NEXT_PUBLIC_WORKSPACE_ID || "00000000-0000-0000-0000-000000000001";

function slugifyColumnKey(name: string) {
  const base = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return `CUSTOM_${base || "COL"}_${Date.now().toString(36).slice(-4)}`;
}

export default function SmartCartPage() {
  const colsStorageKey = `smartcart_cols_${DEFAULT_WORKSPACE_ID}`;
  const cardsStorageKey = `smartcart_cards_${DEFAULT_WORKSPACE_ID}`;

  const [activeTab, setActiveTab] = useState<"KANBAN" | "SCAN">("KANBAN");
  const [columns, setColumns] = useState<KanbanColumn[]>(DEFAULT_COLUMNS);
  const [activeCol, setActiveCol] = useState<string>("TO_BUY");
  const [cards, setCards] = useState<KanbanCard[]>([]);

  // Criação de post-it
  const [newTitle, setNewTitle] = useState("");
  const [newQty, setNewQty] = useState("1");
  const [newUnit, setNewUnit] = useState("un");
  const [newColor, setNewColor] = useState(POSTIT_COLORS[0]);

  // Gerenciamento de colunas
  const [showColManager, setShowColManager] = useState(false);
  const [newColName, setNewColName] = useState("");
  const [renameValue, setRenameValue] = useState("");

  // Seleção múltipla
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Upload de nota
  const [statusMsg, setStatusMsg] = useState("");
  const [parseResult, setParseResult] = useState<string>("");

  function persistCards(next: KanbanCard[]) {
    setCards(next);
    try {
      localStorage.setItem(cardsStorageKey, JSON.stringify(next));
    } catch {
      // ignora erro de quota
    }
  }

  function persistColumns(next: KanbanColumn[]) {
    setColumns(next);
    try {
      localStorage.setItem(colsStorageKey, JSON.stringify(next));
    } catch {
      // ignora erro de quota
    }
  }

  async function loadInitialData() {
    let localCols = DEFAULT_COLUMNS;
    let localCards: KanbanCard[] = [];

    try {
      const savedCols = localStorage.getItem(colsStorageKey);
      if (savedCols) {
        const parsed = JSON.parse(savedCols) as KanbanColumn[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          localCols = normalizeColumnOrder(parsed);
        }
      }
      const savedCards = localStorage.getItem(cardsStorageKey);
      if (savedCards) {
        localCards = JSON.parse(savedCards) as KanbanCard[];
      }
    } catch {
      // ignora erro de leitura local
    }

    setColumns(localCols);
    if (localCards.length > 0) {
      setCards(localCards);
    }

    try {
      const res = await fetch(`${API_BASE}/api/v1/kanban?workspace_id=${DEFAULT_WORKSPACE_ID}`);
      if (res.ok) {
        const data: KanbanCard[] = await res.json();
        if (Array.isArray(data) && data.length > 0) {
          persistCards(data);
        }
      }
    } catch {
      // mantém cache local offline
    }
  }

  useEffect(() => {
    loadInitialData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentColObj = useMemo(
    () => columns.find((c) => c.key === activeCol) || columns[0],
    [columns, activeCol]
  );

  useEffect(() => {
    setRenameValue(currentColObj?.label || "");
    setSelectedIds([]);
  }, [activeCol, currentColObj?.label]);

  function handleCreateColumn(e: React.FormEvent) {
    e.preventDefault();
    const label = newColName.trim();
    if (!label) return;

    const exists = columns.some((c) => c.label.toLowerCase() === label.toLowerCase());
    if (exists) return;

    const newCol: KanbanColumn = {
      key: slugifyColumnKey(label),
      label,
      locked: false,
    };

    // Insere antes de "No Carrinho" e "Comprado"
    const nextCols = normalizeColumnOrder([newCol, ...columns]);

    persistColumns(nextCols);
    setNewColName("");
    setActiveCol(newCol.key);
  }

  function handleRenameCurrentColumn(e: React.FormEvent) {
    e.preventDefault();
    if (!currentColObj || currentColObj.locked) return;
    const trimmed = renameValue.trim();
    if (!trimmed) return;

    const nextCols = columns.map((c) =>
      c.key === currentColObj.key ? { ...c, label: trimmed } : c
    );
    persistColumns(nextCols);
  }

  function handleDeleteCurrentColumn() {
    if (!currentColObj || currentColObj.locked) return;
    const fallbackKey = columns.find((c) => c.key === "TO_BUY")?.key || "IN_CART";

    const movedCards = cards.map((card) =>
      card.column_status === currentColObj.key ? { ...card, column_status: fallbackKey } : card
    );
    const nextCols = columns.filter((c) => c.key !== currentColObj.key);

    persistCards(movedCards);
    persistColumns(nextCols);
    setActiveCol(fallbackKey);
    setShowColManager(false);
  }

  async function handleAddCard(e: React.FormEvent) {
    e.preventDefault();
    if (!newTitle.trim()) return;

    const tempCard: KanbanCard = {
      id: `local-${Date.now()}`,
      workspace_id: DEFAULT_WORKSPACE_ID,
      title: newTitle.trim(),
      category: currentColObj?.label || "Mercado",
      card_color: newColor,
      column_status: activeCol,
      position: cards.length + 1,
      planned_qty: Number(newQty) || 1,
      unit_label: newUnit,
      shelf_unit_price: null,
    };

    try {
      const res = await fetch(`${API_BASE}/api/v1/kanban`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace_id: DEFAULT_WORKSPACE_ID,
          title: tempCard.title,
          category: tempCard.category,
          card_color: tempCard.card_color,
          column_status: tempCard.column_status,
          planned_qty: tempCard.planned_qty,
          unit_label: tempCard.unit_label,
        }),
      });
      if (res.ok) {
        const created: KanbanCard = await res.json();
        persistCards([...cards, created]);
      } else {
        persistCards([...cards, tempCard]);
      }
    } catch {
      persistCards([...cards, tempCard]);
    }

    setNewTitle("");
    setNewQty("1");
  }

  async function handleMoveCard(card: KanbanCard, nextCol: string) {
    let shelfPrice = card.shelf_unit_price;
    if (nextCol === "IN_CART") {
      const input = window.prompt(
        `Preço unitário na prateleira para "${card.title}" (opcional):`,
        shelfPrice ? String(shelfPrice) : ""
      );
      if (input && input.trim() !== "") {
        const parsed = Number(input.replace(",", "."));
        if (!Number.isNaN(parsed) && parsed > 0) {
          shelfPrice = parsed;
        }
      }
    }

    const nextCards = cards.map((c) =>
      c.id === card.id ? { ...c, column_status: nextCol, shelf_unit_price: shelfPrice } : c
    );
    persistCards(nextCards);

    if (!card.id.startsWith("local-")) {
      try {
        await fetch(`${API_BASE}/api/v1/kanban/${card.id}/move`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            column_status: nextCol,
            position: card.position,
            shelf_unit_price: shelfPrice,
          }),
        });
      } catch {
        // segue com estado local
      }
    }
  }

  async function handleDeleteCards(ids: string[]) {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const nextCards = cards.filter((c) => !idSet.has(c.id));
    persistCards(nextCards);
    setSelectedIds((prev) => prev.filter((id) => !idSet.has(id)));

    for (const id of ids) {
      if (!id.startsWith("local-")) {
        try {
          await fetch(`${API_BASE}/api/v1/kanban/${id}`, { method: "DELETE" });
        } catch {
          // ignora falha de rede para não bloquear UX
        }
      }
    }
  }

  function handleBulkReturn(targetCol: BuiltinKey) {
    if (selectedIds.length === 0) return;
    const idSet = new Set(selectedIds);
    const nextCards = cards.map((c) =>
      idSet.has(c.id) ? { ...c, column_status: targetCol } : c
    );
    persistCards(nextCards);
    setSelectedIds([]);
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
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
  const allVisibleSelected =
    visibleCards.length > 0 && visibleCards.every((c) => selectedIds.includes(c.id));

  return (
    <main className="min-h-screen bg-slate-100 text-slate-900 pb-24 max-w-md mx-auto">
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
          {/* Abas das colunas (rolagem horizontal para colunas extras) */}
          <div className="flex items-center gap-1.5 bg-white p-1.5 rounded-xl shadow-sm overflow-x-auto">
            {columns.map((col) => {
              const count = cards.filter((c) => c.column_status === col.key).length;
              const selected = activeCol === col.key;
              return (
                <button
                  key={col.key}
                  onClick={() => setActiveCol(col.key)}
                  className={`shrink-0 py-2 px-3 rounded-lg text-xs font-semibold flex flex-col items-center ${
                    selected ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  <span>{col.label}</span>
                  <span className="text-[11px] opacity-80">({count})</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setShowColManager((v) => !v)}
              className="shrink-0 py-2 px-2.5 rounded-lg text-xs font-semibold border border-dashed border-slate-300 text-slate-700 hover:bg-slate-50"
              title="Gerenciar colunas"
            >
              + Colunas
            </button>
          </div>

          {/* Gerenciador de colunas */}
          {showColManager && (
            <div className="bg-white p-3 rounded-xl shadow-sm space-y-3 border border-slate-200">
              <form onSubmit={handleCreateColumn} className="flex gap-2">
                <input
                  type="text"
                  placeholder="Nova coluna (ex: Higiene pessoal, Limpeza)..."
                  value={newColName}
                  onChange={(e) => setNewColName(e.target.value)}
                  className="flex-1 border border-slate-300 rounded-lg px-3 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  className="bg-slate-900 text-white text-xs font-semibold px-3 py-1.5 rounded-lg"
                >
                  Criar
                </button>
              </form>

              {currentColObj && !currentColObj.locked ? (
                <form onSubmit={handleRenameCurrentColumn} className="flex gap-2 items-center">
                  <input
                    type="text"
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    className="flex-1 border border-slate-300 rounded-lg px-3 py-1.5 text-xs"
                  />
                  <button
                    type="submit"
                    className="bg-amber-300 text-slate-950 text-xs font-semibold px-3 py-1.5 rounded-lg"
                  >
                    Renomear
                  </button>
                  <button
                    type="button"
                    onClick={handleDeleteCurrentColumn}
                    className="bg-rose-100 text-rose-800 text-xs font-semibold px-2.5 py-1.5 rounded-lg"
                  >
                    Excluir
                  </button>
                </form>
              ) : (
                <p className="text-[11px] text-slate-500">
                  As colunas <strong>No Carrinho</strong> e <strong>Comprado</strong> são fixas e não podem ser renomeadas ou excluídas; o fluxo termina em <strong>Comprar | No Carrinho | Comprado</strong>.
                </p>
              )}
            </div>
          )}

          {/* Adicionar novo post-it */}
          <form onSubmit={handleAddCard} className="bg-white p-3 rounded-xl shadow-sm space-y-2">
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="Novo post-it (ex: Sabonete, Detergente)..."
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

          {/* Barra de seleção múltipla / estorno em lote */}
          {visibleCards.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-white px-3 py-2 rounded-xl shadow-sm text-xs">
              <label className="flex items-center gap-2 font-medium text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={() => {
                    if (allVisibleSelected) {
                      setSelectedIds((prev) =>
                        prev.filter((id) => !visibleCards.some((c) => c.id === id))
                      );
                    } else {
                      setSelectedIds((prev) =>
                        Array.from(new Set([...prev, ...visibleCards.map((c) => c.id)]))
                      );
                    }
                  }}
                />
                <span>Selecionar todos ({selectedIds.length})</span>
              </label>

              {selectedIds.length > 0 && (
                <div className="flex items-center gap-1.5">
                  {activeCol === "BOUGHT" && (
                    <button
                      type="button"
                      onClick={() => handleBulkReturn("TO_BUY")}
                      className="bg-amber-200 text-slate-900 font-semibold px-2.5 py-1 rounded-lg"
                    >
                      ↩ Comprar
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDeleteCards(selectedIds)}
                    className="bg-rose-600 text-white font-semibold px-2.5 py-1 rounded-lg"
                  >
                    Remover ({selectedIds.length})
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Lista de post-its da coluna */}
          <div className="space-y-2.5">
            {visibleCards.length === 0 ? (
              <p className="text-center text-sm text-slate-500 py-8">Nenhum post-it nesta coluna.</p>
            ) : (
              visibleCards.map((card) => (
                <div
                  key={card.id}
                  style={{ backgroundColor: card.card_color || "#FEF08A" }}
                  className="p-3.5 rounded-xl shadow-sm border border-black/10 flex items-start justify-between gap-2"
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(card.id)}
                      onChange={() => toggleSelect(card.id)}
                      className="mt-1"
                    />
                    <div>
                      <div className="font-bold text-sm text-slate-900">{card.title}</div>
                      <div className="text-xs text-slate-700 mt-0.5">
                        Qtd: <strong>{card.planned_qty} {card.unit_label}</strong>
                        {card.shelf_unit_price
                          ? ` • Prateleira: R$ ${card.shelf_unit_price.toFixed(2)}`
                          : ""}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1 shrink-0">
                    {activeCol !== "IN_CART" && activeCol !== "BOUGHT" && (
                      <button
                        type="button"
                        onClick={() => handleMoveCard(card, "IN_CART")}
                        className="bg-slate-900/90 text-white text-[11px] font-semibold px-2.5 py-1.5 rounded-lg"
                      >
                        → Carrinho
                      </button>
                    )}
                    {activeCol === "IN_CART" && (
                      <button
                        type="button"
                        onClick={() => handleMoveCard(card, "BOUGHT")}
                        className="bg-emerald-700 text-white text-[11px] font-semibold px-2.5 py-1.5 rounded-lg"
                      >
                        ✓ Comprado
                      </button>
                    )}
                    {activeCol === "BOUGHT" && (
                      <button
                        type="button"
                        onClick={() => handleMoveCard(card, "TO_BUY")}
                        className="bg-amber-900/90 text-white text-[11px] font-semibold px-2.5 py-1.5 rounded-lg"
                      >
                        ↩ Comprar
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleDeleteCards([card.id])}
                      className="bg-white/80 text-rose-700 text-[11px] font-semibold px-2.5 py-1 rounded-lg border border-rose-200"
                    >
                      Retirar
                    </button>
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