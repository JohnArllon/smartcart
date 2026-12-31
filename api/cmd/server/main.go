package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/go-chi/cors"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Server encapsula o pool de conexões PostgreSQL e o endereço do serviço doc-parser.
type Server struct {
	db           *pgxpool.Pool
	docParserURL string
}

// NormalizeUnit converte gramas para KG e mililitros para L para comparação justa.
func NormalizeUnit(qty float64, rawUnit string) (float64, string) {
	u := strings.ToUpper(strings.TrimSpace(rawUnit))
	switch u {
	case "G", "GR", "GRAMAS":
		return qty / 1000.0, "KG"
	case "KG", "QUILO":
		return qty, "KG"
	case "ML":
		return qty / 1000.0, "L"
	case "L", "LT", "LITRO":
		return qty, "L"
	default:
		return qty, "UN"
	}
}

// KanbanCard representa um post-it do board enriquecido com histórico de compras.
type KanbanCard struct {
	ID                 string   `json:"id"`
	WorkspaceID        string   `json:"workspace_id"`
	CanonicalProductID *string  `json:"canonical_product_id"`
	Title              string   `json:"title"`
	Category           string   `json:"category"`
	CardColor          string   `json:"card_color"`
	ColumnStatus       string   `json:"column_status"`
        OriginColumn       string   `json:"origin_column"`
	Position           float64  `json:"position"`
	PlannedQty         float64  `json:"planned_qty"`
	UnitLabel          string   `json:"unit_label"`
	ShelfUnitPrice     *float64 `json:"shelf_unit_price"`
	LastPaidPrice      *float64 `json:"last_paid_price,omitempty"`
	BestStoreName      *string  `json:"best_store_name,omitempty"`
	Notes              *string  `json:"notes"`
}

// listKanbanCards retorna os cards do workspace ordenados por coluna e posição.
func (s *Server) listKanbanCards(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.URL.Query().Get("workspace_id")
	if workspaceID == "" {
		http.Error(w, "workspace_id obrigatório", http.StatusBadRequest)
		return
	}

	// Subqueries correlacionadas trazem último preço pago e menor preço por loja.
	query := `
		SELECT 
			k.id, k.workspace_id, k.canonical_product_id, k.title, k.category,
			k.card_color, k.column_status, COALESCE(k.origin_column, 'TO_BUY'), k.position, k.planned_qty, k.unit_label,
			k.shelf_unit_price, k.notes,
			(
				SELECT ri.normalized_unit_price
				FROM receipt_items ri
				JOIN receipts rec ON rec.id = ri.receipt_id
				WHERE ri.canonical_product_id = k.canonical_product_id
				  AND rec.workspace_id = k.workspace_id
				ORDER BY rec.issued_at DESC LIMIT 1
			) AS last_paid_price,
			(
				SELECT st.trade_name
				FROM receipt_items ri
				JOIN receipts rec ON rec.id = ri.receipt_id
				JOIN stores st ON st.id = rec.store_id
				WHERE ri.canonical_product_id = k.canonical_product_id
				  AND rec.workspace_id = k.workspace_id
				ORDER BY ri.normalized_unit_price ASC LIMIT 1
			) AS best_store_name
		FROM kanban_cards k
		WHERE k.workspace_id = $1
		ORDER BY k.column_status, k.position ASC
	`

	rows, err := s.db.Query(r.Context(), query, workspaceID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	cards := make([]KanbanCard, 0)
	for rows.Next() {
		var c KanbanCard
		if err := rows.Scan(
			&c.ID, &c.WorkspaceID, &c.CanonicalProductID, &c.Title, &c.Category,
			&c.CardColor, &c.ColumnStatus, &c.OriginColumn, &c.Position, &c.PlannedQty, &c.UnitLabel,
			&c.ShelfUnitPrice, &c.Notes, &c.LastPaidPrice, &c.BestStoreName,
		); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		cards = append(cards, c)
	}

	writeJSON(w, http.StatusOK, cards)
}

// createKanbanCard insere um novo post-it no final da coluna informada.
func (s *Server) createKanbanCard(w http.ResponseWriter, r *http.Request) {
	var req KanbanCard
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "JSON inválido", http.StatusBadRequest)
		return
	}

	// Aplica defaults seguros para evitar colunas, cores ou quantidades inválidas.
	if req.ColumnStatus == "" {
		req.ColumnStatus = "TO_BUY"
	}
	if req.CardColor == "" {
		req.CardColor = "#FEF08A"
	}
	if req.PlannedQty <= 0 {
		req.PlannedQty = 1
	}

	err := s.db.QueryRow(r.Context(), `
		INSERT INTO kanban_cards (
			workspace_id, canonical_product_id, title, category, card_color,
			column_status, position, planned_qty, unit_label, notes
		)
		VALUES ($1, $2, $3, $4, $5, $6,
			COALESCE((SELECT MAX(position) + 1000 FROM kanban_cards WHERE workspace_id = $1 AND column_status = $6), 1000),
			$7, $8, $9
		)
		RETURNING id, position
	`, req.WorkspaceID, req.CanonicalProductID, req.Title, req.Category, req.CardColor,
		req.ColumnStatus, req.PlannedQty, req.UnitLabel, req.Notes, req.OriginColumn,
	).Scan(&req.ID, &req.Position)

	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusCreated, req)
}

// moveKanbanCard atualiza coluna, posição, quantidade planejada e preço de prateleira do card.
func (s *Server) moveKanbanCard(w http.ResponseWriter, r *http.Request) {
	cardID := chi.URLParam(r, "id")
	var payload struct {
		ColumnStatus   string   `json:"column_status"`
		Position       float64  `json:"position"`
		PlannedQty     *float64 `json:"planned_qty"`
		ShelfUnitPrice *float64 `json:"shelf_unit_price"`
	}
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		http.Error(w, "JSON inválido", http.StatusBadRequest)
		return
	}

	// Preserva planned_qty e shelf_unit_price quando não enviados no payload.
	cmd, err := s.db.Exec(r.Context(), `
		UPDATE kanban_cards
		SET column_status = $1,
		    position = $2,
		    planned_qty = COALESCE($3, planned_qty),
		    shelf_unit_price = COALESCE($4, shelf_unit_price),
		    updated_at = NOW()
		WHERE id = $5
	`, payload.ColumnStatus, payload.Position, payload.PlannedQty, payload.ShelfUnitPrice, cardID)

	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if cmd.RowsAffected() == 0 {
		http.Error(w, "Card não encontrado", http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "moved"})
}

// updateKanbanCard aplica edição parcial (PATCH) nos campos do post-it.
func (s *Server) updateKanbanCard(w http.ResponseWriter, r *http.Request) {
	cardID := chi.URLParam(r, "id")
	var payload struct {
		Title          *string  `json:"title"`
		Category       *string  `json:"category"`
		CardColor      *string  `json:"card_color"`
		ColumnStatus   *string  `json:"column_status"`
		PlannedQty     *float64 `json:"planned_qty"`
		UnitLabel      *string  `json:"unit_label"`
		ShelfUnitPrice *float64 `json:"shelf_unit_price"`
		Notes          *string  `json:"notes"`
	}
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		http.Error(w, "JSON inválido", http.StatusBadRequest)
		return
	}

	// COALESCE mantém no banco os campos omitidos (null) no corpo da requisição.
	cmd, err := s.db.Exec(r.Context(), `
		UPDATE kanban_cards
		SET title = COALESCE($1, title),
		    category = COALESCE($2, category),
		    card_color = COALESCE($3, card_color),
		    column_status = COALESCE($4, column_status),
		    planned_qty = COALESCE($5, planned_qty),
		    unit_label = COALESCE($6, unit_label),
		    shelf_unit_price = COALESCE($7, shelf_unit_price),
		    notes = COALESCE($8, notes),
		    updated_at = NOW()
		WHERE id = $9
	`, payload.Title, payload.Category, payload.CardColor, payload.ColumnStatus,
		payload.PlannedQty, payload.UnitLabel, payload.ShelfUnitPrice, payload.Notes, cardID)

	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if cmd.RowsAffected() == 0 {
		http.Error(w, "Card não encontrado", http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "updated"})
}

// deleteKanbanCard remove um post-it do board pelo ID.
func (s *Server) deleteKanbanCard(w http.ResponseWriter, r *http.Request) {
	cardID := chi.URLParam(r, "id")

	cmd, err := s.db.Exec(r.Context(), `
		DELETE FROM kanban_cards
		WHERE id = $1
	`, cardID)

	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if cmd.RowsAffected() == 0 {
		http.Error(w, "Card não encontrado", http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// getMonthlyBudgets consolida limite, gasto e saldo por meio de pagamento no mês.
func (s *Server) getMonthlyBudgets(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.URL.Query().Get("workspace_id")
	yearMonth := r.URL.Query().Get("year_month")

	query := `
		SELECT 
			pm.id, pm.name, pm.type,
			COALESCE(mb.limit_amount, 0) AS limit_amount,
			COALESCE((
				SELECT SUM(rp.amount)
				FROM receipt_payments rp
				JOIN receipts rec ON rec.id = rp.receipt_id
				WHERE rp.payment_method_id = pm.id
				  AND rec.workspace_id = pm.workspace_id
				  AND TO_CHAR(rec.issued_at, 'YYYY-MM') = $2
			), 0) AS spent_amount
		FROM payment_methods pm
		LEFT JOIN monthly_budgets mb 
		       ON mb.payment_method_id = pm.id AND mb.year_month = $2
		WHERE pm.workspace_id = $1 AND pm.active = TRUE
		ORDER BY pm.name
	`

	rows, err := s.db.Query(r.Context(), query, workspaceID, yearMonth)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	type BudgetSummary struct {
		PaymentMethodID string  `json:"payment_method_id"`
		Name            string  `json:"name"`
		Type            string  `json:"type"`
		LimitAmount     float64 `json:"limit_amount"`
		SpentAmount     float64 `json:"spent_amount"`
		RemainingAmount float64 `json:"remaining_amount"`
	}

	list := make([]BudgetSummary, 0)
	for rows.Next() {
		var b BudgetSummary
		if err := rows.Scan(&b.PaymentMethodID, &b.Name, &b.Type, &b.LimitAmount, &b.SpentAmount); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		b.RemainingAmount = b.LimitAmount - b.SpentAmount
		list = append(list, b)
	}
	writeJSON(w, http.StatusOK, list)
}

// getPriceComparison retorna a série histórica de preços normalizados de um produto.
func (s *Server) getPriceComparison(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.URL.Query().Get("workspace_id")
	productID := r.URL.Query().Get("canonical_product_id")

	query := `
		SELECT 
			TO_CHAR(rec.issued_at, 'YYYY-MM') AS month,
			rec.issued_at,
			st.trade_name AS store_name,
			ri.raw_description,
			ri.normalized_unit_price,
			ri.base_unit
		FROM receipt_items ri
		JOIN receipts rec ON rec.id = ri.receipt_id
		JOIN stores st ON st.id = rec.store_id
		WHERE rec.workspace_id = $1 AND ri.canonical_product_id = $2
		ORDER BY rec.issued_at ASC
	`

	rows, err := s.db.Query(r.Context(), query, workspaceID, productID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	type PricePoint struct {
		Month               string    `json:"month"`
		IssuedAt            time.Time `json:"issued_at"`
		StoreName           string    `json:"store_name"`
		RawDescription      string    `json:"raw_description"`
		NormalizedUnitPrice float64   `json:"normalized_unit_price"`
		BaseUnit            string    `json:"base_unit"`
	}

	points := make([]PricePoint, 0)
	for rows.Next() {
		var p PricePoint
		if err := rows.Scan(&p.Month, &p.IssuedAt, &p.StoreName, &p.RawDescription, &p.NormalizedUnitPrice, &p.BaseUnit); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		points = append(points, p)
	}
	writeJSON(w, http.StatusOK, points)
}

// proxyParseDocument encaminha o upload multipart (até 15MB) para o microserviço doc-parser.
func (s *Server) proxyParseDocument(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(15 << 20); err != nil {
		http.Error(w, "Arquivo muito grande (máx 15MB)", http.StatusBadRequest)
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		http.Error(w, "Campo 'file' ausente", http.StatusBadRequest)
		return
	}
	defer file.Close()

	// Reconstrói o multipart body para repassar o arquivo ao FastAPI interno.
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", header.Filename)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if _, err := io.Copy(part, file); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writer.Close()

	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, s.docParserURL+"/parse/document", &body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		http.Error(w, "Falha ao comunicar com doc-parser", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	io.Copy(w, resp.Body)
}


// HistoryItem representa um item salvo dentro de uma compra no histórico.
type HistoryItem struct {
        Title      string  `json:"title"`
        Quantity   float64 `json:"quantity"`
        UnitLabel  string  `json:"unit_label"`
        UnitPrice  float64 `json:"unit_price"`
        TotalPrice float64 `json:"total_price"`
}

// HistoryPurchase representa uma compra finalizada no histórico.
type HistoryPurchase struct {
        ID          string        `json:"id"`
        StoreName   string        `json:"store_name"`
        IssuedAt    time.Time     `json:"issued_at"`
        TotalAmount float64       `json:"total_amount"`
        Items       []HistoryItem `json:"items"`
}

// checkoutBoughtItems salva os itens de BOUGHT no histórico e devolve todos para origin_column.
func (s *Server) checkoutBoughtItems(w http.ResponseWriter, r *http.Request) {
        var req struct {
                WorkspaceID string   `json:"workspace_id"`
                StoreName   string   `json:"store_name"`
                IssuedAt    string   `json:"issued_at"` // "YYYY-MM-DD" opcional
                TotalAmount *float64 `json:"total_amount"`
        }
        if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
                http.Error(w, "JSON inválido", http.StatusBadRequest)
                return
        }
        if req.WorkspaceID == "" || strings.TrimSpace(req.StoreName) == "" {
                http.Error(w, "workspace_id e store_name são obrigatórios", http.StatusBadRequest)
                return
        }

        issuedAt := time.Now()
        if req.IssuedAt != "" {
                if parsed, err := time.Parse("2006-01-02", req.IssuedAt); err == nil {
                        issuedAt = parsed
                }
        }

        ctx := r.Context()
        tx, err := s.db.Begin(ctx)
        if err != nil {
                http.Error(w, err.Error(), http.StatusInternalServerError)
                return
        }
        defer tx.Rollback(ctx)

        // Busca todos os cards atualmente em BOUGHT
        rows, err := tx.Query(ctx, `
                SELECT id, canonical_product_id, title, planned_qty, unit_label, COALESCE(shelf_unit_price, 0), COALESCE(origin_column, 'TO_BUY')
                FROM kanban_cards
                WHERE workspace_id = $1 AND column_status = 'BOUGHT'
                ORDER BY position ASC
        `, req.WorkspaceID)
        if err != nil {
                http.Error(w, err.Error(), http.StatusInternalServerError)
                return
        }
        type boughtRow struct {
                id, title, unitLabel, originCol string
                canonicalID                     *string
                qty, unitPrice                  float64
        }
        var items []boughtRow
        var computedTotal float64
        for rows.Next() {
                var it boughtRow
                if err := rows.Scan(&it.id, &it.canonicalID, &it.title, &it.qty, &it.unitLabel, &it.unitPrice, &it.originCol); err != nil {
                        rows.Close()
                        http.Error(w, err.Error(), http.StatusInternalServerError)
                        return
                }
                computedTotal += it.qty * it.unitPrice
                items = append(items, it)
        }
        rows.Close()

        if len(items) == 0 {
                http.Error(w, "Nenhum item em Comprado", http.StatusBadRequest)
                return
        }

        finalTotal := computedTotal
        if req.TotalAmount != nil && *req.TotalAmount >= 0 {
                finalTotal = *req.TotalAmount
        }

        // Busca ou cria o estabelecimento (store) pelo nome
        var storeID string
        storeName := strings.TrimSpace(req.StoreName)
        err = tx.QueryRow(ctx, `SELECT id FROM stores WHERE LOWER(trade_name) = LOWER($1) LIMIT 1`, storeName).Scan(&storeID)
        if err != nil {
                err = tx.QueryRow(ctx, `INSERT INTO stores (trade_name) VALUES ($1) RETURNING id`, storeName).Scan(&storeID)
                if err != nil {
                        http.Error(w, err.Error(), http.StatusInternalServerError)
                        return
                }
        }

        // Cria o receipt (registro no histórico)
        var receiptID string
        err = tx.QueryRow(ctx, `
                INSERT INTO receipts (workspace_id, store_id, issued_at, total_amount, source_type, status)
                VALUES ($1, $2, $3, $4, 'MANUAL', 'CONFIRMED')
                RETURNING id
        `, req.WorkspaceID, storeID, issuedAt, finalTotal).Scan(&receiptID)
        if err != nil {
                http.Error(w, err.Error(), http.StatusInternalServerError)
                return
        }

        // Grava cada item no receipt_items
        for _, it := range items {
                normQty, baseUnit := NormalizeUnit(it.qty, it.unitLabel)
                totalPrice := it.qty * it.unitPrice
                normPrice := it.unitPrice
                if normQty > 0 {
                        normPrice = totalPrice / normQty
                }
                _, err := tx.Exec(ctx, `
                        INSERT INTO receipt_items (
                                receipt_id, canonical_product_id, raw_description,
                                raw_quantity, raw_unit, normalized_quantity, base_unit,
                                unit_price, normalized_unit_price, total_price
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                `, receiptID, it.canonicalID, it.title, it.qty, it.unitLabel, normQty, baseUnit, it.unitPrice, normPrice, totalPrice)
                if err != nil {
                        http.Error(w, err.Error(), http.StatusInternalServerError)
                        return
                }
        }

        // Devolve os itens de BOUGHT para suas colunas originais
        _, err = tx.Exec(ctx, `
                UPDATE kanban_cards
                SET column_status = CASE WHEN origin_column IS NULL OR origin_column = '' OR origin_column = 'BOUGHT' THEN 'TO_BUY' ELSE origin_column END,
                    updated_at = NOW()
                WHERE workspace_id = $1 AND column_status = 'BOUGHT'
        `, req.WorkspaceID)
        if err != nil {
                http.Error(w, err.Error(), http.StatusInternalServerError)
                return
        }

        if err := tx.Commit(ctx); err != nil {
                http.Error(w, err.Error(), http.StatusInternalServerError)
                return
        }

        writeJSON(w, http.StatusCreated, map[string]any{
                "receipt_id":   receiptID,
                "store_name":   storeName,
                "total_amount": finalTotal,
                "returned":     len(items),
        })
}

// listPurchaseHistory retorna as compras passadas do workspace com seus itens.
func (s *Server) listPurchaseHistory(w http.ResponseWriter, r *http.Request) {
        workspaceID := r.URL.Query().Get("workspace_id")
        if workspaceID == "" {
                http.Error(w, "workspace_id obrigatório", http.StatusBadRequest)
                return
        }

        rows, err := s.db.Query(r.Context(), `
                SELECT r.id, st.trade_name, r.issued_at, r.total_amount
                FROM receipts r
                JOIN stores st ON st.id = r.store_id
                WHERE r.workspace_id = $1
                ORDER BY r.issued_at DESC, r.created_at DESC
        `, workspaceID)
        if err != nil {
                http.Error(w, err.Error(), http.StatusInternalServerError)
                return
        }
        defer rows.Close()

        history := make([]HistoryPurchase, 0)
        for rows.Next() {
                var h HistoryPurchase
                if err := rows.Scan(&h.ID, &h.StoreName, &h.IssuedAt, &h.TotalAmount); err != nil {
                        http.Error(w, err.Error(), http.StatusInternalServerError)
                        return
                }
                h.Items = make([]HistoryItem, 0)
                history = append(history, h)
        }
        rows.Close()

        for i := range history {
                ir, err := s.db.Query(r.Context(), `
                        SELECT raw_description, raw_quantity, raw_unit, unit_price, total_price
                        FROM receipt_items
                        WHERE receipt_id = $1
                        ORDER BY raw_description ASC
                `, history[i].ID)
                if err != nil {
                        continue
                }
                for ir.Next() {
                        var it HistoryItem
                        if err := ir.Scan(&it.Title, &it.Quantity, &it.UnitLabel, &it.UnitPrice, &it.TotalPrice); err == nil {
                                history[i].Items = append(history[i].Items, it)
                        }
                }
                ir.Close()
        }

        writeJSON(w, http.StatusOK, history)
}

// writeJSON serializa a resposta em JSON com status HTTP explícito.
func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}

// main inicializa o pool do PostgreSQL, configura middlewares/CORS e registra as rotas.
func main() {
	dbURL := os.Getenv("DATABASE_URL")
	docParserURL := os.Getenv("DOC_PARSER_URL")
	if docParserURL == "" {
		docParserURL = "http://doc-parser:8001"
	}

	pool, err := pgxpool.New(context.Background(), dbURL)
	if err != nil {
		log.Fatalf("Erro ao conectar no PostgreSQL: %v", err)
	}
	defer pool.Close()

	srv := &Server{db: pool, docParserURL: docParserURL}

	r := chi.NewRouter()
	r.Use(middleware.Logger)
	r.Use(middleware.Recoverer)
	r.Use(cors.Handler(cors.Options{
		AllowedOrigins: []string{"*"},
		AllowedMethods: []string{"GET", "POST", "PATCH", "DELETE", "OPTIONS"},
		AllowedHeaders: []string{"Accept", "Authorization", "Content-Type"},
	}))

	r.Get("/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	r.Route("/api/v1", func(r chi.Router) {
		r.Get("/kanban", srv.listKanbanCards)
		r.Post("/kanban", srv.createKanbanCard)
		r.Patch("/kanban/{id}", srv.updateKanbanCard)
		r.Patch("/kanban/{id}/move", srv.moveKanbanCard)
		r.Delete("/kanban/{id}", srv.deleteKanbanCard)
		r.Get("/budgets", srv.getMonthlyBudgets)
		r.Get("/prices/compare", srv.getPriceComparison)
		r.Post("/receipts/parse-document", srv.proxyParseDocument)
                r.Get("/history", srv.listPurchaseHistory)
                r.Post("/history/checkout", srv.checkoutBoughtItems)
	})

	fmt.Println("SmartCart Go API rodando na porta :8080")
	log.Fatal(http.ListenAndServe(":8080", r))
}