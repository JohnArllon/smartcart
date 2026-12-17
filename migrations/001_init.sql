CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- 1. Utilizadores e Workspaces (Família / Sócios)
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE workspaces (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE workspace_members (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'MEMBER', -- OWNER | MEMBER
    PRIMARY KEY (workspace_id, user_id)
);

-- 2. Carteiras e Orçamento Mensal (VA, VR, Cartão de Crédito, PIX, etc.)
CREATE TABLE payment_methods (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL, -- VA | VR | CREDIT | DEBIT | PIX | CASH
    active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE monthly_budgets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    payment_method_id UUID NOT NULL REFERENCES payment_methods(id) ON DELETE CASCADE,
    year_month CHAR(7) NOT NULL, -- Formato "2026-12"
    limit_amount NUMERIC(12, 2) NOT NULL CHECK (limit_amount >= 0),
    UNIQUE (payment_method_id, year_month)
);

-- 3. Estabelecimentos e Produtos Canónicos
CREATE TABLE stores (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cnpj VARCHAR(14) UNIQUE,
    trade_name TEXT NOT NULL,
    city TEXT,
    neighborhood TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE canonical_products (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    card_color TEXT DEFAULT '#FEF08A',
    base_unit VARCHAR(5) NOT NULL DEFAULT 'UN', -- KG | L | UN
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_canonical_products_trgm ON canonical_products USING GIN (name gin_trgm_ops);

-- Regra híbrida: código de barras/interno no mesmo estabelecimento -> produto canónico
CREATE TABLE store_product_aliases (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    barcode_or_code TEXT NOT NULL,
    raw_description TEXT NOT NULL,
    canonical_product_id UUID NOT NULL REFERENCES canonical_products(id) ON DELETE CASCADE,
    UNIQUE (workspace_id, store_id, barcode_or_code)
);

-- 4. Faturas/Notas Fiscais, Pagamentos e Itens Comprados
CREATE TABLE receipts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    store_id UUID NOT NULL REFERENCES stores(id),
    access_key VARCHAR(44),
    issued_at TIMESTAMPTZ NOT NULL,
    total_amount NUMERIC(12, 2) NOT NULL,
    source_type TEXT NOT NULL, -- QR_CODE | PDF_OCR | MANUAL
    status TEXT NOT NULL DEFAULT 'CONFIRMED', -- PENDING_REVIEW | CONFIRMED
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, access_key)
);

CREATE TABLE receipt_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    receipt_id UUID NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    payment_method_id UUID NOT NULL REFERENCES payment_methods(id),
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0)
);

CREATE TABLE receipt_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    receipt_id UUID NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    canonical_product_id UUID REFERENCES canonical_products(id) ON DELETE SET NULL,
    barcode_or_code TEXT,
    raw_description TEXT NOT NULL,
    raw_quantity NUMERIC(12, 4) NOT NULL,
    raw_unit VARCHAR(10) NOT NULL, -- g, kg, ml, l, un, cx
    normalized_quantity NUMERIC(12, 4) NOT NULL, -- Convertido para KG, L ou UN
    base_unit VARCHAR(5) NOT NULL, -- KG | L | UN
    unit_price NUMERIC(12, 4) NOT NULL,
    normalized_unit_price NUMERIC(12, 4) NOT NULL, -- Valor por KG, L ou UN
    total_price NUMERIC(12, 2) NOT NULL
);

CREATE INDEX idx_receipt_items_product ON receipt_items(canonical_product_id);

-- 5. Lista de Compras em Kanban (Post-its)
CREATE TABLE kanban_cards (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    canonical_product_id UUID REFERENCES canonical_products(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Geral',
    card_color TEXT NOT NULL DEFAULT '#FEF08A',
    column_status TEXT NOT NULL DEFAULT 'TO_BUY', -- PANTRY | TO_BUY | IN_CART | BOUGHT
    position DOUBLE PRECISION NOT NULL DEFAULT 1000.0,
    planned_qty NUMERIC(12, 3) NOT NULL DEFAULT 1,
    unit_label VARCHAR(10) NOT NULL DEFAULT 'un',
    shelf_unit_price NUMERIC(12, 2),
    notes TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_kanban_workspace_col ON kanban_cards(workspace_id, column_status, position);