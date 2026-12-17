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

type KanbanCard struct {
	ID                 string   `json:"id"`
	WorkspaceID        string   `json:"workspace_id"`
	CanonicalProductID *string  `json:"canonical_product_id"`
	Title              string   `json:"title"`
	Category           string   `json:"category"`
	CardColor          string   `json:"card_color"`
	ColumnStatus       string   `json:"column_status"`
	Position           float64  `json:"position"`
	PlannedQty         float64  `json:"planned_qty"`
	UnitLabel          string   `json:"unit_label"`
	ShelfUnitPrice     *float64 `json:"shelf_unit_price"`
	LastPaidPrice      *float64 `json:"last_paid_price,omitempty"`
	BestStoreName      *string  `json:"best_store_name,omitempty"`
	Notes              *string  `json:"notes"`
}

func (s *Server) listKanbanCards(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.URL.Query().Get("workspace_id")
	if workspaceID == "" {
		http.Error(w, "workspace_id obrigatório", http.StatusBadRequest)
		return
	}

	query := `
		SELECT 
			k.id, k.workspace_id, k.canonical_product_id, k.title, k.category,
			k.card_color, k.column_status, k.position, k.planned_qty, k.unit_label,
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
			&c.CardColor, &c.ColumnStatus, &c.Position, &c.PlannedQty, &c.UnitLabel,
			&c.ShelfUnitPrice, &c.Notes, &c.LastPaidPrice, &c.BestStoreName,
		); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		cards = append(cards, c)
	}

	writeJSON(w, http.StatusOK, cards)
}

func (s *Server) createKanbanCard(w http.ResponseWriter, r *http.Request) {
	var req KanbanCard
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "JSON inválido", http.StatusBadRequest)
		return
	}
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
		req.ColumnStatus, req.PlannedQty, req.UnitLabel, req.Notes,
	).Scan(&req.ID, &req.Position)

	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusCreated, req)
}

func (s *Server) moveKanbanCard(w http.ResponseWriter, r *http.Request) {
	cardID := chi.URLParam(r, "id")
	var payload struct {
		ColumnStatus   string   `json:"column_status"`
		Position       float64  `json:"position"`
		ShelfUnitPrice *float64 `json:"shelf_unit_price"`
	}
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		http.Error(w, "JSON inválido", http.StatusBadRequest)
		return
	}

	_, err := s.db.Exec(r.Context(), `
		UPDATE kanban_cards
		SET column_status = $1,
		    position = $2,
		    shelf_unit_price = COALESCE($3, shelf_unit_price),
		    updated_at = NOW()
		WHERE id = $4
	`, payload.ColumnStatus, payload.Position, payload.ShelfUnitPrice, cardID)

	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "moved"})
}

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

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}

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
		r.Patch("/kanban/{id}/move", srv.moveKanbanCard)
		r.Get("/budgets", srv.getMonthlyBudgets)
		r.Get("/prices/compare", srv.getPriceComparison)
		r.Post("/receipts/parse-document", srv.proxyParseDocument)
	})

	fmt.Println("SmartCart Go API rodando na porta :8080")
	log.Fatal(http.ListenAndServe(":8080", r))
}