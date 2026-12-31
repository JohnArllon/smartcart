"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable";
import { SortableCard } from "../components/SortableCard";
import { HistoryPanel, type HistoryPurchase } from "../components/HistoryPanel";

// Chaves base das colunas principais do fluxo de compras
type BuiltinKey = "PANTRY" | "TO_BUY" | "IN_CART" | "BOUGHT";

interface KanbanColumn {
  key: string;
  label: string;
  locked?: boolean; // Impede renomear ou excluir colunas críticas (No Carrinho e Comprado)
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

// Item editável gerado a partir do retorno do doc-parser antes de importar ao Kanban
interface ParsedItemDraft {
  id: string;
  selected: boolean;
  barcode_or_code: string | null;
  raw_description: string;
  quantity: number;
  unit: string;
  unit_price: number;
  total_price: number;
}

// Contrato da resposta de /api/v1/receipts/parse-document
interface ParsedReceiptResponse {
  source_type: string;
  access_key: string | null;
  store_cnpj: string | null;
  store_name: string;
  issued_at: string;
  total_amount: number;
  items: Array<{
    barcode_or_code?: string | null;
    raw_description: string;
    quantity: number;
    unit: string;
    unit_price: number;
    total_price: number;
  }>;
  raw_text_preview?: string | null;
}

// Ordem fixa das últimas colunas para manter o fluxo Comprar | No Carrinho | Comprado
const TAIL_ORDER = ["TO_BUY", "IN_CART", "BOUGHT"] as const;

// Colunas iniciais padrão caso o usuário ainda não tenha salvo colunas customizadas
const DEFAULT_COLUMNS: KanbanColumn[] = [
  { key: "PANTRY", label: "Despensa" },
  { key: "TO_BUY", label: "Comprar" },
  { key: "IN_CART", label: "No Carrinho", locked: true },
  { key: "BOUGHT", label: "Comprado", locked: true },
];

/**
 * Reordena as colunas mantendo categorias/colunas extras na frente
 * e garantindo Comprar | No Carrinho | Comprado no final (inclusive sobre cache antigo).
 */
function normalizeColumnOrder(cols: KanbanColumn[]): KanbanColumn[] {
  const byKey = new Map<string, KanbanColumn>();

  for (const col of cols) {
    if (!col?.key) continue;
    const locked = col.key === "IN_CART" || col.key === "BOUGHT";
    byKey.set(col.key, { ...col, locked });
  }

  // Garante a presença das colunas obrigatórias do fluxo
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

// Paleta de cores dos post-its
const POSTIT_COLORS = ["#FEF08A", "#BBF7D0", "#BAE6FD", "#FBCFE8", "#FED7AA"];

// URL base da API Go e workspace padrão (podem ser sobrescritos por variáveis de ambiente)
const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8080";
const DEFAULT_WORKSPACE_ID =
  process.env.NEXT_PUBLIC_WORKSPACE_ID || "00000000-0000-0000-0000-000000000001";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function resolveWorkspaceId(): string {
  if (typeof window === "undefined") return DEFAULT_WORKSPACE_ID;
  const w = new URLSearchParams(window.location.search).get("w")?.trim() || "";
  return UUID_REGEX.test(w) ? w : DEFAULT_WORKSPACE_ID;
}

// Resolve a API Go usando o host atual quando acessado pelo celular na LAN (ex.: 192.168.0.19:8080)
function resolveApiBase(): string {
  if (process.env.NEXT_PUBLIC_API_URL) return process.env.NEXT_PUBLIC_API_URL;
  if (typeof window !== "undefined" && window.location.hostname !== "localhost") {
    return `http://${window.location.hostname}:8080`;
  }
  return API_BASE;
}

// Gera um identificador único para colunas criadas pelo usuário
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
  const [workspaceId, setWorkspaceId] = useState<string>(DEFAULT_WORKSPACE_ID);
  const [wsReady, setWsReady] = useState(false);

  useEffect(() => {
    const resolved = resolveWorkspaceId();
    setWorkspaceId(resolved);
    setWsReady(true);
  }, []);
  // Chaves de cache local isoladas por workspace
  const colsStorageKey = `smartcart_cols_${workspaceId}`;
  const cardsStorageKey = `smartcart_cards_${workspaceId}`;

  // Aba ativa e estado principal do quadro Kanban
  const [activeTab, setActiveTab] = useState<"KANBAN" | "SCAN" | "HISTORY">("KANBAN");
  const [columns, setColumns] = useState<KanbanColumn[]>(DEFAULT_COLUMNS);
  const [historyList, setHistoryList] = useState<HistoryPurchase[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [checkoutStore, setCheckoutStore] = useState("");
  const [checkoutDate, setCheckoutDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [checkoutTotal, setCheckoutTotal] = useState("");
  const [checkoutSaving, setCheckoutSaving] = useState(false);
  const [activeCol, setActiveCol] = useState<string>("TO_BUY");
  const [cards, setCards] = useState<KanbanCard[]>([]);

  // Campos do formulário para colar um novo post-it
  const [newTitle, setNewTitle] = useState("");
  const [newQty, setNewQty] = useState("1");
  const [newUnit, setNewUnit] = useState("un");
  const [newColor, setNewColor] = useState(POSTIT_COLORS[0]);

  // Estados do gerenciador de colunas (criar, renomear, excluir)
  const [showColManager, setShowColManager] = useState(false);
  const [newColName, setNewColName] = useState("");
  const [renameValue, setRenameValue] = useState("");

  // IDs selecionados para estorno, movimentação ou remoção em lote
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const orderStorageKey = `smartcart_order_${workspaceId}`;
  const [cardOrder, setCardOrder] = useState<Record<string, string[]>>({});

  useEffect(() => {
    try {
      const saved = localStorage.getItem(orderStorageKey);
      if (saved) setCardOrder(JSON.parse(saved));
    } catch {
      // ignora erro de leitura
    }
  }, [orderStorageKey]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 8 } })
  );

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const currentIds = visibleCards.map((c) => c.id);
    const oldIndex = currentIds.indexOf(String(active.id));
    const newIndex = currentIds.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) return;

    const reorderedIds = arrayMove(currentIds, oldIndex, newIndex);
    const nextOrder = { ...cardOrder, [activeCol]: reorderedIds };
    setCardOrder(nextOrder);
    try {
      localStorage.setItem(orderStorageKey, JSON.stringify(nextOrder));
    } catch {
      // ignora erro de quota
    }
  }

  // Estados do modal de edição inline do post-it
  const [editingCard, setEditingCard] = useState<KanbanCard | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editQty, setEditQty] = useState("1");
  const [editUnit, setEditUnit] = useState("un");
  const [editPrice, setEditPrice] = useState("");
  const [editColor, setEditColor] = useState(POSTIT_COLORS[0]);

  // Coluna/categoria escolhida no modal de edição para mover o card livremente
  const [editColumn, setEditColumn] = useState("TO_BUY");

  // Coluna destino padrão para movimentação em lote na barra de seleção
  const [bulkTargetCol, setBulkTargetCol] = useState("TO_BUY");

  // Estados do modal de confirmação de quantidade + preço ao ir para o carrinho
  const [cartModalCard, setCartModalCard] = useState<KanbanCard | null>(null);
  const [cartQtyInput, setCartQtyInput] = useState("1");
  const [cartPriceInput, setCartPriceInput] = useState("");

  // Estados da aba de envio, revisão e importação de NF-e / PDF / imagem
  const [statusMsg, setStatusMsg] = useState("");
  const [parseResult, setParseResult] = useState<string>("");
  const [parsedMeta, setParsedMeta] = useState<Omit<ParsedReceiptResponse, "items"> | null>(null);
  const [draftItems, setDraftItems] = useState<ParsedItemDraft[]>([]);
  const [importTargetCol, setImportTargetCol] = useState<string>("TO_BUY");
  const [importingReceipt, setImportingReceipt] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);

  // Atualiza cards no estado e salva cópia no localStorage (suporte offline)
  function persistCards(next: KanbanCard[]) {
    setCards(next);
    try {
      localStorage.setItem(cardsStorageKey, JSON.stringify(next));
    } catch {
      // Ignora erro de quota para não bloquear a interface
    }
  }

  // Atualiza colunas no estado e salva cópia no localStorage
  function persistColumns(next: KanbanColumn[]) {
    setColumns(next);
    try {
      localStorage.setItem(`smartcart_cols_${resolveWorkspaceId()}`, JSON.stringify(next));
    } catch {
      // Ignora erro de quota para não bloquear a interface
    }
  }

  // Hidrata a tela com o cache local e tenta sincronizar os cards com a API Go
  async function loadInitialData() {
    let localCols = DEFAULT_COLUMNS;
    try {
      const savedCols = localStorage.getItem(`smartcart_cols_${resolveWorkspaceId()}`);
      if (savedCols) {
        const parsed = JSON.parse(savedCols);
        if (Array.isArray(parsed) && parsed.length > 0) {
          localCols = parsed;
        }
      }
    } catch {
      // Mantém DEFAULT_COLUMNS se o localStorage estiver inválido
    }
    let localCards: KanbanCard[] = [];

    try {
      const res = await fetch(`${resolveApiBase()}/api/v1/kanban?workspace_id=${workspaceId}`);
      if (res.ok) {
        const data: KanbanCard[] = await res.json();
        if (Array.isArray(data) && data.length > 0) {
          persistCards(data);

          // Reconstrói colunas customizadas que existem nos cards vindos da API
          // mas ainda não estão no localStorage deste dispositivo (ex.: smartphone)
          const mergedCols = [...localCols];
          const existingKeys = new Set(mergedCols.map((c) => c.key));

          for (const card of data) {
            if (!card.column_status || existingKeys.has(card.column_status)) continue;
            mergedCols.push({
              key: card.column_status,
              label:
                card.category && card.category.trim() !== ""
                  ? card.category.trim()
                  : card.column_status.replace(/^CUSTOM_/, "").replace(/_/g, " "),
              locked: false,
            });
            existingKeys.add(card.column_status);
          }

          const normalized = normalizeColumnOrder(mergedCols);
          persistColumns(normalized);
        }
      }
    } catch {
      // Mantém dados locais quando a API está indisponível
    }

    setColumns(normalizeColumnOrder(localCols));
    if (localCards.length > 0) {
      setCards(localCards);
    }

    try {
      const res = await fetch(`${resolveApiBase()}/api/v1/kanban?workspace_id=${workspaceId}`);
      if (res.ok) {
        const data: KanbanCard[] = await res.json();
        if (Array.isArray(data) && data.length > 0) {
          persistCards(data);
        }
      }
    } catch {
      // Mantém dados locais quando a API está indisponível
    }
  }

  // Carrega dados iniciais apenas na montagem do componente
  useEffect(() => {
    if (!wsReady) return;
    loadInitialData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsReady, workspaceId]);

  // Resolve o objeto completo da coluna atualmente selecionada
  const currentColObj = useMemo(
    () => columns.find((c) => c.key === activeCol) || columns[0],
    [columns, activeCol]
  );

  // Sincroniza campo de renomear e limpa seleção múltipla ao trocar de aba/coluna
  useEffect(() => {
    setRenameValue(currentColObj?.label || "");
    setSelectedIds([]);
  }, [activeCol, currentColObj?.label]);

  // Cria uma coluna customizada no início da lista (antes das colunas fixas finais)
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

    const nextCols = normalizeColumnOrder([newCol, ...columns]);

    persistColumns(nextCols);
    setNewColName("");
    setActiveCol(newCol.key);
  }

  // Renomeia a coluna ativa, bloqueando alterações em No Carrinho e Comprado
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

  // Remove uma coluna customizada e devolve os cards dela para Comprar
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

  // Cria um novo post-it na coluna ativa e tenta registrar no backend Go
  async function handleAddCard(e: React.FormEvent) {
    e.preventDefault();
    if (!newTitle.trim()) return;

    const apiBase = resolveApiBase();
    const tempCard: KanbanCard = {
      id: `local-${Date.now()}`,
      workspace_id: workspaceId,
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
      const res = await fetch(`${apiBase}/api/v1/kanban`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace_id: workspaceId,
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

  // Abre o modal de edição populado com os valores atuais do post-it
  function openEditModal(card: KanbanCard) {
    setEditingCard(card);
    setEditTitle(card.title);
    setEditQty(String(card.planned_qty));
    setEditUnit(card.unit_label || "un");
    setEditPrice(card.shelf_unit_price ? String(card.shelf_unit_price) : "");
    setEditColor(card.card_color || POSTIT_COLORS[0]);
    setEditColumn(card.column_status);
  }

  // Salva edição de nome, quantidade, unidade, preço ou cor e tenta sincronizar via PATCH
  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editingCard || !editTitle.trim()) return;

    const parsedQty = Math.max(0.1, Number(editQty.replace(",", ".")) || 1);
    const trimmedPrice = editPrice.trim();
    const parsedPrice = trimmedPrice === "" ? null : Number(trimmedPrice.replace(",", "."));
    const finalPrice =
      parsedPrice !== null && !Number.isNaN(parsedPrice) && parsedPrice >= 0
        ? parsedPrice
        : editingCard.shelf_unit_price;

    const updated: KanbanCard = {
      ...editingCard,
      title: editTitle.trim(),
      planned_qty: parsedQty,
      unit_label: editUnit,
      shelf_unit_price: finalPrice,
      card_color: editColor,
      column_status: editColumn,
      category: columns.find((c) => c.key === editColumn)?.label || editingCard.category,
    };

    const nextCards = cards.map((c) => (c.id === updated.id ? updated : c));
    persistCards(nextCards);
    setEditingCard(null);

    if (!updated.id.startsWith("local-")) {
      try {
        await fetch(`${resolveApiBase()}/api/v1/kanban/${updated.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: updated.title,
            planned_qty: updated.planned_qty,
            unit_label: updated.unit_label,
            shelf_unit_price: updated.shelf_unit_price,
            card_color: updated.card_color,
          }),
        });
      } catch {
        // Mantém estado local se o endpoint PATCH falhar
      }
    }
  }

  // Abre o modal de conferência de quantidade e preço unitário antes de mover para o carrinho
  function openCartModal(card: KanbanCard) {
    setCartModalCard(card);
    setCartQtyInput(String(card.planned_qty || 1));
    setCartPriceInput(card.shelf_unit_price ? String(card.shelf_unit_price) : "");
  }

  // Confirma a entrada em No Carrinho usando a quantidade e o preço informados no modal
  async function confirmMoveToCart(e: React.FormEvent) {
    e.preventDefault();
    if (!cartModalCard) return;

    const qty = Math.max(
      0.1,
      Number(cartQtyInput.replace(",", ".")) || cartModalCard.planned_qty || 1
    );
    const trimmedPrice = cartPriceInput.trim();
    const parsedPrice =
      trimmedPrice === "" ? cartModalCard.shelf_unit_price : Number(trimmedPrice.replace(",", "."));
    const shelfPrice =
      parsedPrice !== null && !Number.isNaN(parsedPrice) && parsedPrice >= 0
        ? parsedPrice
        : null;

    await applyMoveCard(cartModalCard, "IN_CART", qty, shelfPrice);
    setCartModalCard(null);
  }

  // Atualiza coluna, quantidade e preço do card e tenta sincronizar com /move
  async function applyMoveCard(
    card: KanbanCard,
    nextCol: string,
    qty: number,
    shelfPrice: number | null
  ) {
    const nextCards = cards.map((c) =>
      c.id === card.id
        ? { ...c, column_status: nextCol, planned_qty: qty, shelf_unit_price: shelfPrice }
        : c
    );
    persistCards(nextCards);

    if (!card.id.startsWith("local-")) {
      try {
        await fetch(`${resolveApiBase()}/api/v1/kanban/${card.id}/move`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            column_status: nextCol,
            position: card.position,
            planned_qty: qty,
            shelf_unit_price: shelfPrice,
          }),
        });
      } catch {
        // Segue com o estado local
      }
    }
  }

  // Direciona movimentações para IN_CART ao modal de quantidade/preço; demais colunas movem direto
  async function handleMoveCard(card: KanbanCard, nextCol: string) {
    if (nextCol === "IN_CART") {
      openCartModal(card);
      return;
    }
    await applyMoveCard(card, nextCol, card.planned_qty, card.shelf_unit_price);
  }

  // Exclui um ou mais cards selecionados e tenta sincronizar DELETE na API
  async function handleDeleteCards(ids: string[]) {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const nextCards = cards.filter((c) => !idSet.has(c.id));
    persistCards(nextCards);
    setSelectedIds((prev) => prev.filter((id) => !idSet.has(id)));

    const apiBase = resolveApiBase();
    for (const id of ids) {
      if (!id.startsWith("local-")) {
        try {
          await fetch(`${apiBase}/api/v1/kanban/${id}`, { method: "DELETE" });
        } catch {
          // Ignora falha de rede para não travar a remoção na UI
        }
      }
    }
  }

  // Move em lote todos os cards marcados para uma coluna base (ex.: estornar de Comprado para Comprar)
  function handleBulkReturn(targetCol: BuiltinKey) {
    if (selectedIds.length === 0) return;
    const idSet = new Set(selectedIds);
    const nextCards = cards.map((c) =>
      idSet.has(c.id) ? { ...c, column_status: targetCol } : c
    );
    persistCards(nextCards);
    setSelectedIds([]);
  }

  // Move em lote os post-its marcados para qualquer coluna escolhida (customizada ou fixa)
  async function handleBulkMoveToColumn(targetCol: string) {
    if (selectedIds.length === 0) return;

    // Se houver 1 item indo para o carrinho, reaproveita o modal de quantidade e preço
    if (targetCol === "IN_CART" && selectedIds.length === 1) {
      const card = cards.find((c) => c.id === selectedIds[0]);
      if (card) {
        openCartModal(card);
        return;
      }
    }

    const idSet = new Set(selectedIds);
    const targetLabel = columns.find((c) => c.key === targetCol)?.label;
    const nextCards = cards.map((c) =>
      idSet.has(c.id)
        ? {
            ...c,
            column_status: targetCol,
            category: targetLabel || c.category,
          }
        : c
    );
    persistCards(nextCards);
    setSelectedIds([]);

    const apiBase = resolveApiBase();
    for (const id of selectedIds) {
      if (!id.startsWith("local-")) {
        const card = cards.find((c) => c.id === id);
        try {
          await fetch(`${apiBase}/api/v1/kanban/${id}/move`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              column_status: targetCol,
              position: card?.position ?? 1,
              shelf_unit_price: card?.shelf_unit_price ?? null,
            }),
          });
        } catch {
          // Mantém o estado local se a API falhar
        }
      }
    }
  }

  // Marca ou desmarca um card na seleção múltipla
  function toggleSelect(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  }

  // Envia arquivo PDF ou imagem de nota para o parser via API Go e monta a revisão editável
  async function handleUploadDoc(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setStatusMsg("Processando nota/documento...");
    setParsedMeta(null);
    setDraftItems([]);

    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await fetch(`${resolveApiBase()}/api/v1/receipts/parse-document`, {
        method: "POST",
        body: formData,
      });
      const text = await res.text();
      setParseResult(text);

      if (!res.ok) {
        setStatusMsg("Falha ao ler documento.");
        return;
      }

      const data = JSON.parse(text) as ParsedReceiptResponse;
      const { items: rawItems, ...meta } = data;
      setParsedMeta(meta);
      setDraftItems(
        (rawItems || []).map((item, idx) => ({
          id: `draft-${Date.now()}-${idx}`,
          selected: true,
          barcode_or_code: item.barcode_or_code ?? null,
          raw_description: item.raw_description,
          quantity: Number(item.quantity) || 1,
          unit: (item.unit || "un").toLowerCase(),
          unit_price: Number(item.unit_price) || 0,
          total_price: Number(item.total_price) || 0,
        }))
      );
      setStatusMsg("Leitura concluída! Revise os itens abaixo.");
    } catch {
      setStatusMsg("Erro de rede ao enviar o documento.");
    }
  }

  // Atualiza um campo do rascunho e recalcula o total da linha quando qtd ou preço mudam
  function updateDraftItem(
    id: string,
    patch: Partial<
      Pick<ParsedItemDraft, "selected" | "raw_description" | "quantity" | "unit" | "unit_price">
    >
  ) {
    setDraftItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const next = { ...item, ...patch };
        if ("quantity" in patch || "unit_price" in patch) {
          next.total_price = Number((next.quantity * next.unit_price).toFixed(2));
        }
        return next;
      })
    );
  }

  // Importa os itens marcados para o Kanban via POST /api/v1/kanban (com fallback offline)
  async function handleImportDraftItems() {
    const selected = draftItems.filter((d) => d.selected && d.raw_description.trim());
    if (selected.length === 0 || importingReceipt) return;

    setImportingReceipt(true);
    const targetColObj = columns.find((c) => c.key === importTargetCol);
    const createdCards: KanbanCard[] = [];
    const apiBase = resolveApiBase();

    for (let i = 0; i < selected.length; i++) {
      const item = selected[i];
      const payload = {
        workspace_id: workspaceId,
        title: item.raw_description.trim(),
        category: parsedMeta?.store_name || targetColObj?.label || "Mercado",
        card_color: POSTIT_COLORS[0],
        column_status: importTargetCol,
        planned_qty: item.quantity || 1,
        unit_label: item.unit || "un",
        shelf_unit_price: item.unit_price > 0 ? item.unit_price : null,
      };

      try {
        const res = await fetch(`${apiBase}/api/v1/kanban`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          createdCards.push((await res.json()) as KanbanCard);
          continue;
        }
      } catch {
        // Fallback local se a API falhar durante o teste mobile
      }

      createdCards.push({
        id: `local-${Date.now()}-${i}`,
        workspace_id: workspaceId,
        title: payload.title,
        category: payload.category,
        card_color: payload.card_color,
        column_status: payload.column_status,
        position: cards.length + i + 1,
        planned_qty: payload.planned_qty,
        unit_label: payload.unit_label,
        shelf_unit_price: payload.shelf_unit_price,
        best_store_name: parsedMeta?.store_name ?? null,
      });
    }

    persistCards([...cards, ...createdCards]);
    setImportingReceipt(false);
    setActiveCol(importTargetCol);
    setActiveTab("KANBAN");
    setStatusMsg(
      `${createdCards.length} item(ns) importado(s) para ${targetColObj?.label || "Kanban"}.`
    );
  }

  // Soma o valor estimado dos itens em No Carrinho (preço unitário * quantidade)
  const cartTotal = useMemo(() => {
    return cards
      .filter((c) => c.column_status === "IN_CART" && c.shelf_unit_price)
      .reduce((acc, c) => acc + Number(c.shelf_unit_price) * Number(c.planned_qty), 0);
  }, [cards]);

  // Cards filtrados pela coluna ativa e flag de "todos selecionados"
  const normalizeSearch = (text: string) =>
    text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const rawVisibleCards = cards.filter((c) => {
    if (!searchQuery.trim()) return c.column_status === activeCol;
    return normalizeSearch(c.title || "").includes(normalizeSearch(searchQuery.trim()));
  });

  const visibleCards = useMemo(() => {
    if (searchQuery.trim()) return rawVisibleCards;
    const savedIds = cardOrder[activeCol];
    if (!savedIds || savedIds.length === 0) return rawVisibleCards;
    const orderMap = new Map(savedIds.map((id, idx) => [id, idx]));
    return [...rawVisibleCards].sort((a, b) => {
      const idxA = orderMap.has(a.id) ? orderMap.get(a.id)! : Number.MAX_SAFE_INTEGER;
      const idxB = orderMap.has(b.id) ? orderMap.get(b.id)! : Number.MAX_SAFE_INTEGER;
      return idxA - idxB;
    });
  }, [rawVisibleCards, cardOrder, activeCol, searchQuery]);
  const allVisibleSelected =
    visibleCards.length > 0 && visibleCards.every((c) => selectedIds.includes(c.id));

  const selectedDraftTotal = useMemo(
    () =>
      draftItems
        .filter((d) => d.selected)
        .reduce((acc, d) => acc + Number(d.total_price || 0), 0),
    [draftItems]
  );

  const boughtCards = useMemo(
    () => cards.filter((c) => c.column_status === "BOUGHT"),
    [cards]
  );

  const boughtTotal = useMemo(
    () =>
      boughtCards.reduce(
        (acc, c) => acc + (Number(c.planned_qty) || 0) * (Number(c.shelf_unit_price) || 0),
        0
      ),
    [boughtCards]
  );

  const fetchHistory = async () => {
    setHistoryLoading(true);
    try {
      const wsParam = new URLSearchParams(window.location.search).get("w") || "00000000-0000-0000-0000-000000000001";
      const res = await fetch(`${API_BASE}/api/v1/history?workspace_id=${encodeURIComponent(wsParam)}`);
      if (res.ok) {
        const data = await res.json();
        setHistoryList(Array.isArray(data) ? data : []);
      }
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (activeTab === "HISTORY") {
      fetchHistory();
    }
  }, [activeTab]);

  const openCheckoutModal = () => {
    setCheckoutStore("");
    setCheckoutDate(new Date().toISOString().slice(0, 10));
    setCheckoutTotal(boughtTotal.toFixed(2));
    setShowCheckoutModal(true);
  };

  const handleCheckoutSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkoutStore.trim()) return;
    setCheckoutSaving(true);
    try {
      const wsParam = new URLSearchParams(window.location.search).get("w") || "00000000-0000-0000-0000-000000000001";
      const parsedTotal = parseFloat(checkoutTotal.replace(",", "."));
      const res = await fetch(`${API_BASE}/api/v1/history/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace_id: wsParam,
          store_name: checkoutStore.trim(),
          issued_at: checkoutDate,
          total_amount: Number.isFinite(parsedTotal) ? parsedTotal : boughtTotal,
        }),
      });
      if (res.ok) {
        setShowCheckoutModal(false);
        await fetchHistory();
        window.location.reload();
      } else {
        const msg = await res.text();
        alert(`Erro ao salvar no histórico: ${msg}`);
      }
    } finally {
      setCheckoutSaving(false);
    }
  };

  return (
    <main className="min-h-screen bg-slate-100 text-slate-900 pb-24 max-w-md mx-auto">
      {/* Cabeçalho fixo com subtotal do carrinho e alternância de abas */}
      <header className="sticky top-0 z-20 bg-slate-900 text-white px-4 py-3 h-[64px] flex items-center justify-between shadow">
        <div>
          <h1 className="text-base font-bold">SmartCart</h1>
          <p className="text-xs text-slate-300">
            Carrinho:{" "}
            <span className="font-semibold text-emerald-300">R$ {cartTotal.toFixed(2)}</span>
          </p>
        </div>
        <div className="flex gap-2 text-xs">
          <button
            type="button"
            onClick={() => setActiveTab("KANBAN")}
            className={`px-3 py-1.5 rounded-lg font-medium ${
              activeTab === "KANBAN" ? "bg-amber-300 text-slate-950" : "bg-slate-800 text-slate-200"
            }`}
          >
            Post-its
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("SCAN")}
            className={`px-3 py-1.5 rounded-lg font-medium ${
              activeTab === "SCAN" ? "bg-amber-300 text-slate-950" : "bg-slate-800 text-slate-200"
            }`}
          >
            Nota / PDF
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("HISTORY")}
            className={`px-3 py-1.5 rounded-lg font-medium ${
              activeTab === "HISTORY" ? "bg-amber-300 text-slate-950" : "bg-slate-800 text-slate-200"
            }`}
          >
            Histórico
          </button>
        </div>
      </header>

      {activeTab === "HISTORY" ? (
        <div className="p-3 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-800">Histórico de Compras</h2>
            <button
              type="button"
              onClick={fetchHistory}
              className="text-xs font-medium text-emerald-700 hover:underline"
            >
              Atualizar
            </button>
          </div>
          <HistoryPanel history={historyList} loading={historyLoading} />
        </div>
      ) : activeTab === "KANBAN" ? (
        <div className="p-3 space-y-3">
          {/* Navegação horizontal entre colunas + gatilho do gerenciador */}
          <div className="flex items-center gap-1.5 bg-white p-1.5 rounded-xl shadow-sm overflow-x-auto">
            {columns.map((col) => {
              const count = cards.filter((c) => c.column_status === col.key).length;
              const selected = activeCol === col.key;
              return (
                <button
                  type="button"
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

          {activeCol === "BOUGHT" && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex items-center justify-between shadow-sm">
              <div>
                <p className="text-[11px] font-medium text-emerald-700 uppercase tracking-wide">
                  Total em Comprado ({boughtCards.length})
                </p>
                <p className="text-lg font-bold text-emerald-900">
                  Total em Comprado: R$ {boughtTotal.toFixed(2)}
                </p>
              </div>
              <button
                type="button"
                disabled={boughtCards.length === 0}
                onClick={openCheckoutModal}
                className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold px-3 py-2 rounded-lg shadow-sm"
              >
                Finalizar Compra
              </button>
            </div>
          )}

          {/* Painel de criação, renomeação e exclusão de colunas customizadas */}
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
                  As colunas <strong>No Carrinho</strong> e <strong>Comprado</strong> são fixas e não
                  podem ser renomeadas ou excluídas; o fluxo termina em{" "}
                  <strong>Comprar | No Carrinho | Comprado</strong>.
                </p>
              )}
            </div>
          )}

          {/* Formulário rápido para adicionar post-it na coluna ativa */}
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

          {/* Barra de seleção múltipla, estorno, movimentação e remoção em lote */}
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
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeCol === "BOUGHT" && (
                    <button
                      type="button"
                      onClick={() => handleBulkReturn("TO_BUY")}
                      className="bg-amber-200 text-slate-900 font-semibold px-2.5 py-1 rounded-lg"
                    >
                      ↩ Comprar
                    </button>
                  )}
                  <select
                    value={bulkTargetCol}
                    onChange={(e) => setBulkTargetCol(e.target.value)}
                    className="border border-slate-300 rounded-lg px-2 py-1 text-xs bg-white text-slate-800"
                    aria-label="Coluna destino para mover selecionados"
                  >
                    {columns.map((col) => (
                      <option key={col.key} value={col.key}>
                        Mover → {col.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => handleBulkMoveToColumn(bulkTargetCol)}
                    className="bg-slate-900 text-white font-semibold px-2.5 py-1 rounded-lg"
                  >
                    Aplicar
                  </button>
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

          <div className="sticky top-[64px] z-10 bg-slate-100/95 backdrop-blur-sm py-1.5 -mx-3 px-3 border-b border-slate-200/70">
            <div className="relative">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar item em todas as abas..."
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs pr-8 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-slate-400"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 text-sm font-bold px-1"
                  aria-label="Limpar busca"
                >
                  ×
                </button>
              )}
            </div>
          </div>

          {/* Lista de post-its da coluna atual */}
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={visibleCards.map((c) => c.id)} strategy={verticalListSortingStrategy}>
          <div className="space-y-2.5">
            {visibleCards.length === 0 ? (
              <p className="text-center text-sm text-slate-500 py-8">Nenhum post-it nesta coluna.</p>
            ) : (
              visibleCards.map((card) => (
                <SortableCard
                  key={card.id}
                  id={card.id}
                  disabled={Boolean(searchQuery.trim())}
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
                        Qtd:{" "}
                        <strong>
                          {card.planned_qty} {card.unit_label}
                        </strong>
                        {card.shelf_unit_price
                          ? ` • Prateleira: R$ ${card.shelf_unit_price.toFixed(2)}`
                          : ""}
                      </div>
                    </div>
                  </div>

                  {/* Botões de transição de etapa, edição inline e remoção individual */}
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
                      onClick={() => openEditModal(card)}
                      className="bg-white/90 text-slate-900 text-[11px] font-semibold px-2.5 py-1 rounded-lg border border-black/15"
                    >
                      Editar
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const origin = columns.find(
                          (c) =>
                            c.label.trim().toLowerCase() === (card.category || "").trim().toLowerCase() &&
                            !["TO_BUY", "IN_CART", "BOUGHT"].includes(c.key)
                        );
                        if (origin && ["TO_BUY", "IN_CART"].includes(card.column_status)) {
                          handleMoveCard(card, origin.key);
                        } else {
                          handleDeleteCards([card.id]);
                        }
                      }}
                      className="bg-white/80 text-rose-700 text-[11px] font-semibold px-2.5 py-1 rounded-lg border border-rose-200"
                    >
                      Retirar
                    </button>
                  </div>
                </SortableCard>
              ))
            )}
          </div>
          </SortableContext>
          </DndContext>
        </div>
      ) : (
        /* Aba de upload, revisão editável e importação de PDF / foto de cupom */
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

            {parsedMeta && (
              <div className="border-t border-slate-200 pt-3 space-y-2.5 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-bold text-slate-900">{parsedMeta.store_name}</div>
                    <div className="text-[11px] text-slate-500">
                      CNPJ: {parsedMeta.store_cnpj || "—"} •{" "}
                      {parsedMeta.issued_at.slice(0, 16).replace("T", " ")}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-semibold text-slate-900">
                      Cupom: R$ {parsedMeta.total_amount.toFixed(2)}
                    </div>
                    <div className="text-[11px] text-slate-600">
                      Marcados: R$ {selectedDraftTotal.toFixed(2)}
                    </div>
                  </div>
                </div>

                {Math.abs(selectedDraftTotal - parsedMeta.total_amount) > 1 && (
                  <p className="text-[11px] bg-amber-50 text-amber-900 border border-amber-200 rounded-lg px-2.5 py-1.5">
                    Soma dos itens marcados difere do total lido no cupom (OCR/descontos). Revise
                    antes de importar.
                  </p>
                )}

                <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                  {draftItems.map((item) => (
                    <div
                      key={item.id}
                      className="border border-slate-200 rounded-xl p-2.5 space-y-2 bg-slate-50"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={item.selected}
                          onChange={(e) =>
                            updateDraftItem(item.id, { selected: e.target.checked })
                          }
                        />
                        <input
                          type="text"
                          value={item.raw_description}
                          onChange={(e) =>
                            updateDraftItem(item.id, { raw_description: e.target.value })
                          }
                          className="flex-1 border border-slate-300 rounded-lg px-2 py-1 text-xs bg-white"
                        />
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        <input
                          type="number"
                          step="0.1"
                          value={item.quantity}
                          onChange={(e) =>
                            updateDraftItem(item.id, {
                              quantity: Math.max(0.1, Number(e.target.value) || 1),
                            })
                          }
                          className="border border-slate-300 rounded-lg px-2 py-1 text-xs bg-white"
                          aria-label="Quantidade"
                        />
                        <input
                          type="text"
                          value={item.unit}
                          onChange={(e) => updateDraftItem(item.id, { unit: e.target.value })}
                          className="border border-slate-300 rounded-lg px-2 py-1 text-xs bg-white"
                          aria-label="Unidade"
                        />
                        <input
                          type="number"
                          step="0.01"
                          value={item.unit_price}
                          onChange={(e) =>
                            updateDraftItem(item.id, {
                              unit_price: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="border border-slate-300 rounded-lg px-2 py-1 text-xs bg-white"
                          aria-label="Preço unitário"
                        />
                      </div>
                    </div>
                  ))}
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <select
                    value={importTargetCol}
                    onChange={(e) => setImportTargetCol(e.target.value)}
                    className="border border-slate-300 rounded-lg px-2 py-2 text-xs bg-white"
                  >
                    {columns.map((col) => (
                      <option key={col.key} value={col.key}>
                        → {col.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={importingReceipt || draftItems.every((d) => !d.selected)}
                    onClick={handleImportDraftItems}
                    className="flex-1 bg-slate-900 disabled:opacity-50 text-white font-semibold py-2 rounded-lg text-xs"
                  >
                    {importingReceipt
                      ? "Importando..."
                      : `Confirmar (${draftItems.filter((d) => d.selected).length}) no Kanban`}
                  </button>
                </div>
              </div>
            )}

            {parseResult && (
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => setShowRawJson((v) => !v)}
                  className="text-[11px] font-semibold text-slate-600 underline"
                >
                  {showRawJson ? "Ocultar JSON bruto" : "Ver JSON bruto do OCR"}
                </button>
                {showRawJson && (
                  <pre className="mt-1.5 text-[11px] bg-slate-900 text-emerald-200 p-3 rounded-lg overflow-x-auto max-h-64">
                    {parseResult}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal: solicita quantidade e preço unitário ao mover o post-it para No Carrinho */}
      {cartModalCard && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={confirmMoveToCart}
            className="bg-white w-full max-w-sm rounded-2xl p-4 shadow-xl space-y-3"
          >
            <h2 className="text-sm font-bold text-slate-900">
              Mover para o carrinho — {cartModalCard.title}
            </h2>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs font-medium text-slate-700 space-y-1">
                <span>Quantidade ({cartModalCard.unit_label})</span>
                <input
                  type="number"
                  step="0.1"
                  min="0.1"
                  value={cartQtyInput}
                  onChange={(e) => setCartQtyInput(e.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                  autoFocus
                />
              </label>
              <label className="text-xs font-medium text-slate-700 space-y-1">
                <span>Preço unit. (R$)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="opcional"
                  value={cartPriceInput}
                  onChange={(e) => setCartPriceInput(e.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCartModalCard(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 text-slate-700"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white"
              >
                Confirmar
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: edição completa do post-it (nome, quantidade, unidade, preço e cor) */}
      {editingCard && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEdit}
            className="bg-white w-full max-w-sm rounded-2xl p-4 shadow-xl space-y-3"
          >
            <h2 className="text-sm font-bold text-slate-900">Editar post-it</h2>
            <label className="block text-xs font-medium text-slate-700 space-y-1">
              <span>Nome</span>
              <input
                type="text"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                required
              />
            </label>
            {/* Permite trocar o post-it de coluna/categoria livremente ao salvar */}
            <label className="block text-xs font-medium text-slate-700 space-y-1">
              <span>Coluna / Categoria</span>
              <select
                value={editColumn}
                onChange={(e) => setEditColumn(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"
              >
                {columns.map((col) => (
                  <option key={col.key} value={col.key}>
                    {col.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-3 gap-2">
              <label className="text-xs font-medium text-slate-700 space-y-1">
                <span>Qtd</span>
                <input
                  type="number"
                  step="0.1"
                  min="0.1"
                  value={editQty}
                  onChange={(e) => setEditQty(e.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-2 py-2 text-sm"
                />
              </label>
              <label className="text-xs font-medium text-slate-700 space-y-1">
                <span>Unidade</span>
                <select
                  value={editUnit}
                  onChange={(e) => setEditUnit(e.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-2 py-2 text-sm bg-white"
                >
                  <option value="un">un</option>
                  <option value="kg">kg</option>
                  <option value="L">L</option>
                </select>
              </label>
              <label className="text-xs font-medium text-slate-700 space-y-1">
                <span>Preço (R$)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="—"
                  value={editPrice}
                  onChange={(e) => setEditPrice(e.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-2 py-2 text-sm"
                />
              </label>
            </div>
            <div className="flex gap-1.5 pt-1">
              {POSTIT_COLORS.map((hex) => (
                <button
                  type="button"
                  key={hex}
                  onClick={() => setEditColor(hex)}
                  style={{ backgroundColor: hex }}
                  className={`w-6 h-6 rounded-full border ${
                    editColor === hex ? "ring-2 ring-slate-900 scale-110" : "border-slate-300"
                  }`}
                />
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setEditingCard(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 text-slate-700"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white"
              >
                Salvar
              </button>
            </div>
          </form>
        </div>
      )}
          {showCheckoutModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleCheckoutSubmit}
            className="bg-white w-full max-w-sm rounded-2xl p-4 shadow-xl space-y-3"
          >
            <h3 className="text-base font-bold text-slate-900">Finalizar Compra</h3>
            <p className="text-xs text-slate-500">
              Os itens de <strong>Comprado</strong> serão salvos no Histórico e voltarão para suas colunas originais.
            </p>
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">Local da compra</label>
              <input
                type="text"
                required
                placeholder="Ex: Atacadão, Assaí, Carrefour..."
                value={checkoutStore}
                onChange={(e) => setCheckoutStore(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">Data</label>
                <input
                  type="date"
                  required
                  value={checkoutDate}
                  onChange={(e) => setCheckoutDate(e.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-2 py-2 text-sm"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">Valor Total (R$)</label>
                <input
                  type="number"
                  step="0.01"
                  required
                  value={checkoutTotal}
                  onChange={(e) => setCheckoutTotal(e.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCheckoutModal(false)}
                className="px-3 py-2 text-xs font-semibold text-slate-600 rounded-lg hover:bg-slate-100"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={checkoutSaving}
                className="px-4 py-2 text-xs font-semibold bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50"
              >
                {checkoutSaving ? "Salvando..." : "Salvar e Devolver"}
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}