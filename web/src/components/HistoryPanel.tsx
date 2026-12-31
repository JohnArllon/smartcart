"use client";

import React, { useState } from "react";

export interface HistoryItem {
  title: string;
  quantity: number;
  unit_label: string;
  unit_price: number;
  total_price: number;
}

export interface HistoryPurchase {
  id: string;
  store_name: string;
  issued_at: string;
  total_amount: number;
  items: HistoryItem[];
}

interface Props {
  history: HistoryPurchase[];
  loading: boolean;
}

export function HistoryPanel({ history, loading }: Props) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (loading) {
    return (
      <div className="p-6 text-center text-sm text-gray-500">
        Carregando histórico de compras...
      </div>
    );
  }

  if (!history.length) {
    return (
      <div className="p-6 text-center rounded-xl border border-dashed border-gray-300 bg-white text-sm text-gray-500">
        Nenhuma compra finalizada ainda. Quando você finalizar itens na aba{" "}
        <strong>Comprado</strong>, o local, data, valor e os itens ficarão salvos aqui.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {history.map((purchase) => {
        const isOpen = expandedId === purchase.id;
        const formattedDate = new Date(purchase.issued_at).toLocaleDateString("pt-BR");
        const formattedTotal = purchase.total_amount.toLocaleString("pt-BR", {
          style: "currency",
          currency: "BRL",
        });

        return (
          <div
            key={purchase.id}
            className="rounded-xl border border-gray-200 bg-white shadow-sm overflow-hidden"
          >
            <button
              type="button"
              onClick={() => setExpandedId(isOpen ? null : purchase.id)}
              className="w-full px-4 py-3 flex items-center justify-between text-left hover:bg-gray-50 transition"
            >
              <div>
                <div className="font-semibold text-gray-900">{purchase.store_name}</div>
                <div className="text-xs text-gray-500">
                  {formattedDate} • {purchase.items.length}{" "}
                  {purchase.items.length === 1 ? "item" : "itens"}
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className="font-bold text-emerald-700">{formattedTotal}</span>
                <span className="text-gray-400 text-xs">{isOpen ? "▲" : "▼"}</span>
              </div>
            </button>

            {isOpen && (
              <div className="border-t border-gray-100 bg-gray-50 px-4 py-3 space-y-1.5">
                {purchase.items.map((item, idx) => (
                  <div
                    key={idx}
                    className="flex items-center justify-between text-sm text-gray-700"
                  >
                    <span>
                      {item.title}{" "}
                      <span className="text-xs text-gray-400">
                        ({item.quantity} {item.unit_label})
                      </span>
                    </span>
                    <span className="font-medium tabular-nums">
                      {item.total_price.toLocaleString("pt-BR", {
                        style: "currency",
                        currency: "BRL",
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
