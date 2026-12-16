package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	MaxBodyBytes    = 64 * 1024
	MaxStoredItems  = 200
	UpstreamTimeout = 12 * time.Second
	BBTellTimeout   = 15 * time.Second
)

var (
	handoffKeyRe = regexp.MustCompile(`^hf_[0-9a-f]{32}$`)
	targetSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,48}$`)
	threadIDRe   = regexp.MustCompile(`^thr_[a-z0-9]{6,24}$`)
	secretRe     = regexp.MustCompile(`(?i)(?:sk-[a-z0-9]{20,}|ghp_[a-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|-----BEGIN [A-Z ]+PRIVATE KEY-----)`)
)

type Target struct {
	Slug       string `json:"slug"`
	Label      string `json:"label"`
	Role       string `json:"role"`
	BBThreadID string `json:"bb_thread_id,omitempty"`
	DF3Topic   string `json:"df3_topic,omitempty"`
}

func DefaultTargets() []Target {
	return []Target{
		{Slug: "cto", Label: "CTO / North Star (Sigma)", Role: "cto", BBThreadID: "thr_4dtdqz6ft8", DF3Topic: "darkfactory"},
		{Slug: "optimization", Label: "Тимлид · Optimization (MO)", Role: "teamlead", BBThreadID: "thr_rikhpjv6hj", DF3Topic: "optimization"},
		{Slug: "autoresearcher", Label: "Тимлид · Autoresearcher", Role: "teamlead", BBThreadID: "thr_ser2hn9zfu", DF3Topic: "autoresearcher"},
		{Slug: "darkfactory", Label: "Тимлид · Darkfactory & Catalog", Role: "teamlead", BBThreadID: "thr_tcdtinqgys", DF3Topic: "darkfactory"},
		{Slug: "hilbert", Label: "Тимлид · Hilbert", Role: "teamlead", BBThreadID: "thr_dgt5jb23y6", DF3Topic: "hilbert-agent"},
		{Slug: "lh-interview-coach", Label: "Тимлид · LH Interview Coach", Role: "teamlead", BBThreadID: "thr_gu549t5gps", DF3Topic: "lh-interview-coach"},
		{Slug: "armwrestling", Label: "Тимлид · Armwrestling", Role: "teamlead", BBThreadID: "thr_3gkcseqdzk", DF3Topic: "armwrestling-world-model"},
	}
}

type HandoffRequest struct {
	Target         string   `json:"target"`
	Route          string   `json:"route,omitempty"` // "both" | "df3" | "bb"
	Kind           string   `json:"kind"`            // "idea" | "spec_draft" | "context_note" | "cto_brief"
	Title          string   `json:"title"`
	Summary        string   `json:"summary"`
	Body           string   `json:"body"`
	SourceRefs     []string `json:"source_refs,omitempty"`
	OwnerConfirmed bool     `json:"owner_confirmed"`
	IdempotencyKey string   `json:"idempotency_key"`
}

type DeliveryReceipt struct {
	OK        bool            `json:"ok"`
	Status    int             `json:"status,omitempty"`
	Error     string          `json:"error,omitempty"`
	ThreadID  string          `json:"thread_id,omitempty"`
	DF3Reply  json.RawMessage `json:"df3_reply,omitempty"`
	Timestamp string          `json:"timestamp"`
}

type StoredHandoff struct {
	IdempotencyKey string           `json:"idempotency_key"`
	PayloadHash    string           `json:"payload_hash"`
	Status         string           `json:"status"` // "delivered" | "partial"
	Target         string           `json:"target"`
	Route          string           `json:"route"`
	Kind           string           `json:"kind"`
	Title          string           `json:"title"`
	Summary        string           `json:"summary"`
	CreatedAt      string           `json:"created_at"`
	DF3Receipt     *DeliveryReceipt `json:"df3_receipt,omitempty"`
	BBReceipt      *DeliveryReceipt `json:"bb_receipt,omitempty"`
	Persisted      bool             `json:"-"`
}

type BBNotifier func(ctx context.Context, threadID, message string) error

type RelayConfig struct {
	Token      string
	DF3URL     string
	DF3Token   string
	BBBinary   string
	StateFile  string
	Targets    []Target
	HTTPClient *http.Client
	BBNotify   BBNotifier
	Now        func() time.Time
}

type RelayServer struct {
	cfg      RelayConfig
	targets  map[string]Target
	mu       sync.Mutex
	inFlight map[string]string
	items    []StoredHandoff
}

func NewRelayServer(cfg RelayConfig) (*RelayServer, error) {
	if len(cfg.Targets) == 0 {
		cfg.Targets = DefaultTargets()
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: UpstreamTimeout}
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.BBNotify == nil && cfg.BBBinary != "" {
		bin := cfg.BBBinary
		cfg.BBNotify = func(ctx context.Context, threadID, message string) error {
			if !threadIDRe.MatchString(threadID) {
				return fmt.Errorf("invalid bb thread id: %s", threadID)
			}
			tctx, cancel := context.WithTimeout(ctx, BBTellTimeout)
			defer cancel()
			cmd := exec.CommandContext(tctx, bin, "thread", "tell", threadID, "--message-file", "-")
			cmd.Stdin = strings.NewReader(message)
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			if err := cmd.Run(); err != nil {
				detail := strings.TrimSpace(stderr.String())
				if detail == "" {
					detail = err.Error()
				}
				return fmt.Errorf("bb thread tell failed: %s", detail)
			}
			return nil
		}
	}

	targetMap := make(map[string]Target, len(cfg.Targets))
	for _, t := range cfg.Targets {
		if targetSlugRe.MatchString(t.Slug) {
			targetMap[t.Slug] = t
		}
	}
	s := &RelayServer{
		cfg:      cfg,
		targets:  targetMap,
		inFlight: make(map[string]string),
	}
	if err := s.loadState(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *RelayServer) loadState() error {
	if s.cfg.StateFile == "" {
		return nil
	}
	raw, err := os.ReadFile(s.cfg.StateFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	var items []StoredHandoff
	if err := json.Unmarshal(raw, &items); err != nil {
		return fmt.Errorf("corrupt state file: %w", err)
	}
	for i := range items {
		items[i].Persisted = true
	}
	s.items = items
	return nil
}

func (s *RelayServer) saveStateLocked() error {
	if s.cfg.StateFile == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(s.cfg.StateFile), 0o700); err != nil {
		return err
	}
	if len(s.items) > MaxStoredItems {
		s.items = s.items[len(s.items)-MaxStoredItems:]
	}
	raw, err := json.MarshalIndent(s.items, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", s.cfg.StateFile, os.Getpid())
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.cfg.StateFile)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *RelayServer) authorize(r *http.Request) bool {
	if s.cfg.Token == "" {
		return false
	}
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		return false
	}
	got := auth[len("Bearer "):]
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1
}

func (s *RelayServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if len(r.Header.Values("Origin")) > 0 || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "origin_forbidden"})
		return
	}
	if r.URL.Path == "/health" && r.Method == http.MethodGet {
		s.mu.Lock()
		count := len(s.items)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":             true,
			"df3_configured": s.cfg.DF3URL != "" && s.cfg.DF3Token != "",
			"bb_enabled":     s.cfg.BBNotify != nil,
			"targets_count":  len(s.targets),
			"handoffs_count": count,
		})
		return
	}
	if !s.authorize(r) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}

	switch r.URL.Path {
	case "/api/hq/targets":
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "targets": s.cfg.Targets})
	case "/api/hq/handoffs":
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		s.mu.Lock()
		copied := slices.Clone(s.items)
		s.mu.Unlock()
		slices.Reverse(copied)
		if len(copied) > 25 {
			copied = copied[:25]
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "handoffs": copied})
	case "/api/hq/status":
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		s.handleStatus(w, r)
	case "/api/hq/handoff":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		s.handleHandoff(w, r)
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not_found"})
	}
}

func (s *RelayServer) handleStatus(w http.ResponseWriter, r *http.Request) {
	project := strings.TrimSpace(r.URL.Query().Get("project"))
	if project != "" && !targetSlugRe.MatchString(project) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid_project"})
		return
	}

	var df3Status json.RawMessage
	var df3Error string
	df3Online := false

	if s.cfg.DF3URL != "" && s.cfg.DF3Token != "" {
		endpoint := strings.TrimRight(s.cfg.DF3URL, "/") + "/api/factory-status"
		if project != "" {
			endpoint += "?project=" + url.QueryEscape(project)
		}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, endpoint, nil)
		if err == nil {
			req.Header.Set("Authorization", "Bearer "+s.cfg.DF3Token)
			resp, err := s.cfg.HTTPClient.Do(req)
			if err != nil {
				df3Error = err.Error()
			} else {
				defer resp.Body.Close()
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
				if resp.StatusCode == http.StatusOK && json.Valid(body) {
					df3Status = body
					df3Online = true
				} else {
					df3Error = fmt.Sprintf("df3 bridge HTTP %d", resp.StatusCode)
				}
			}
		}
	} else {
		df3Error = "df3_bridge_not_configured"
	}

	s.mu.Lock()
	recent := slices.Clone(s.items)
	s.mu.Unlock()
	slices.Reverse(recent)
	if len(recent) > 10 {
		recent = recent[:10]
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"df3_online":      df3Online,
		"df3_error":       df3Error,
		"df3_status":      df3Status,
		"recent_handoffs": recent,
		"targets":         s.cfg.Targets,
	})
}

func validateHandoff(req HandoffRequest) error {
	if !req.OwnerConfirmed {
		return errors.New("owner_confirmation_required")
	}
	if !handoffKeyRe.MatchString(req.IdempotencyKey) {
		return errors.New("invalid_idempotency_key")
	}
	if !targetSlugRe.MatchString(req.Target) {
		return errors.New("invalid_target")
	}
	if !slices.Contains([]string{"", "both", "df3", "bb"}, req.Route) {
		return errors.New("invalid_route")
	}
	if !slices.Contains([]string{"idea", "spec_draft", "context_note", "cto_brief"}, req.Kind) {
		return errors.New("invalid_kind")
	}
	if strings.TrimSpace(req.Title) == "" || len(req.Title) > 256 {
		return errors.New("invalid_title")
	}
	if strings.TrimSpace(req.Summary) == "" || len(req.Summary) > 2048 {
		return errors.New("invalid_summary")
	}
	if strings.TrimSpace(req.Body) == "" || len(req.Body) > 16384 {
		return errors.New("invalid_body")
	}
	if len(req.SourceRefs) > 32 {
		return errors.New("too_many_source_refs")
	}
	combined := req.Title + "\n" + req.Summary + "\n" + req.Body + "\n" + strings.Join(req.SourceRefs, "\n")
	if secretRe.MatchString(combined) {
		return errors.New("secret_detected_in_payload")
	}
	return nil
}

func payloadSHA256(req HandoffRequest) string {
	raw, _ := json.Marshal(req)
	sum := sha256.Sum256(raw)
	return fmt.Sprintf("%x", sum)
}

func formatBBBrief(req HandoffRequest, target Target, df3Receipt *DeliveryReceipt) string {
	var b strings.Builder
	fmt.Fprintf(&b, "[Hilbert HQ Brief · %s · %s]\n", req.Kind, target.Label)
	fmt.Fprintf(&b, "**%s**\n\n", strings.TrimSpace(req.Title))
	fmt.Fprintf(&b, "%s\n\n", strings.TrimSpace(req.Summary))
	if body := strings.TrimSpace(req.Body); body != "" && body != strings.TrimSpace(req.Summary) {
		fmt.Fprintf(&b, "### Детали\n%s\n\n", body)
	}
	if len(req.SourceRefs) > 0 {
		b.WriteString("### Ссылки / источники\n")
		for _, ref := range req.SourceRefs {
			fmt.Fprintf(&b, "- %s\n", strings.TrimSpace(ref))
		}
		b.WriteString("\n")
	}
	if df3Receipt != nil && df3Receipt.OK {
		b.WriteString("`df3` queue: **accepted**\n")
	}
	fmt.Fprintf(&b, "Idempotency key: `%s` (confirmed by owner via Hilbert)", req.IdempotencyKey)
	return b.String()
}

func (s *RelayServer) forwardToDF3(ctx context.Context, req HandoffRequest, topic string) *DeliveryReceipt {
	nowStr := s.cfg.Now().UTC().Format(time.RFC3339)
	if s.cfg.DF3URL == "" || s.cfg.DF3Token == "" {
		return &DeliveryReceipt{OK: false, Error: "df3_bridge_not_configured", Timestamp: nowStr}
	}
	payload := map[string]any{
		"target_topic":    topic,
		"kind":            req.Kind,
		"title":           req.Title,
		"summary":         req.Summary,
		"body":            req.Body,
		"owner_confirmed": true,
		"idempotency_key": req.IdempotencyKey,
	}
	if len(req.SourceRefs) > 0 {
		payload["source_refs"] = req.SourceRefs
	}
	bodyBytes, _ := json.Marshal(payload)
	endpoint := strings.TrimRight(s.cfg.DF3URL, "/") + "/api/hilbert-handoff"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return &DeliveryReceipt{OK: false, Error: err.Error(), Timestamp: nowStr}
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+s.cfg.DF3Token)

	resp, err := s.cfg.HTTPClient.Do(httpReq)
	if err != nil {
		return &DeliveryReceipt{OK: false, Error: err.Error(), Timestamp: nowStr}
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		var raw json.RawMessage
		if json.Valid(respBody) {
			raw = respBody
		}
		return &DeliveryReceipt{OK: true, Status: resp.StatusCode, DF3Reply: raw, Timestamp: nowStr}
	}
	return &DeliveryReceipt{
		OK:        false,
		Status:    resp.StatusCode,
		Error:     fmt.Sprintf("df3 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody))),
		Timestamp: nowStr,
	}
}

func (s *RelayServer) handleHandoff(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, MaxBodyBytes+1))
	if err != nil || len(raw) > MaxBodyBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "body_too_large"})
		return
	}
	var req HandoffRequest
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid_json"})
		return
	}
	if err := validateHandoff(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	target, ok := s.targets[req.Target]
	if !ok {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{"ok": false, "error": "unknown_target"})
		return
	}
	route := req.Route
	if route == "" {
		route = "both"
	}
	hash := payloadSHA256(req)

	s.mu.Lock()
	if inFlightHash, busy := s.inFlight[req.IdempotencyKey]; busy {
		s.mu.Unlock()
		if inFlightHash != hash {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "idempotency_conflict"})
			return
		}
		writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "idempotency_in_progress"})
		return
	}
	var existingRec StoredHandoff
	for i := range s.items {
		existing := &s.items[i]
		if existing.IdempotencyKey == req.IdempotencyKey {
			if existing.PayloadHash != hash {
				s.mu.Unlock()
				writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "idempotency_conflict"})
				return
			}
			if existing.Status == "delivered" || existing.Status == "" {
				// Never report a durable duplicate if a prior saveStateLocked failed;
				// re-attempt persistence now before acknowledging 200 OK.
				if !existing.Persisted {
					if saveErr := s.saveStateLocked(); saveErr != nil {
						snapshot := *existing
						s.mu.Unlock()
						writeJSON(w, http.StatusInternalServerError, map[string]any{
							"ok":      false,
							"error":   "state_persist_failed",
							"handoff": snapshot,
						})
						return
					}
					existing.Persisted = true
				}
				snapshot := *existing
				s.mu.Unlock()
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":        true,
					"duplicate": true,
					"handoff":   snapshot,
				})
				return
			}
			existingRec = *existing
			break
		}
	}
	// Atomically claim the idempotency key BEFORE performing any external side effect.
	s.inFlight[req.IdempotencyKey] = hash
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.inFlight, req.IdempotencyKey)
		s.mu.Unlock()
	}()

	var df3Receipt = existingRec.DF3Receipt
	var bbReceipt = existingRec.BBReceipt

	needDF3 := (route == "df3" || route == "both") && (df3Receipt == nil || !df3Receipt.OK)
	needBB := (route == "bb" || route == "both") && (bbReceipt == nil || !bbReceipt.OK)

	if needDF3 {
		topic := target.DF3Topic
		if topic == "" {
			topic = target.Slug
		}
		df3Receipt = s.forwardToDF3(r.Context(), req, topic)
	}
	if needBB {
		nowStr := s.cfg.Now().UTC().Format(time.RFC3339)
		if s.cfg.BBNotify == nil || target.BBThreadID == "" {
			bbReceipt = &DeliveryReceipt{OK: false, ThreadID: target.BBThreadID, Error: "bb_notifier_unconfigured", Timestamp: nowStr}
		} else {
			msg := formatBBBrief(req, target, df3Receipt)
			if err := s.cfg.BBNotify(r.Context(), target.BBThreadID, msg); err != nil {
				bbReceipt = &DeliveryReceipt{OK: false, ThreadID: target.BBThreadID, Error: err.Error(), Timestamp: nowStr}
			} else {
				bbReceipt = &DeliveryReceipt{OK: true, ThreadID: target.BBThreadID, Timestamp: nowStr}
			}
		}
	}

	df3OK := df3Receipt != nil && df3Receipt.OK
	bbOK := bbReceipt != nil && bbReceipt.OK
	fullSuccess := (route == "df3" && df3OK) || (route == "bb" && bbOK) || (route == "both" && df3OK && bbOK)
	partialSuccess := !fullSuccess && (df3OK || bbOK)

	record := StoredHandoff{
		IdempotencyKey: req.IdempotencyKey,
		PayloadHash:    hash,
		Status:         "delivered",
		Target:         target.Slug,
		Route:          route,
		Kind:           req.Kind,
		Title:          req.Title,
		Summary:        req.Summary,
		CreatedAt:      s.cfg.Now().UTC().Format(time.RFC3339),
		DF3Receipt:     df3Receipt,
		BBReceipt:      bbReceipt,
	}
	if partialSuccess {
		record.Status = "partial"
	} else if !fullSuccess {
		record.Status = "failed"
	}

	if fullSuccess || partialSuccess {
		s.mu.Lock()
		// Re-lookup by idempotency key under lock so concurrent slice trims never shift indices.
		idx := -1
		for i := range s.items {
			if s.items[i].IdempotencyKey == record.IdempotencyKey {
				idx = i
				break
			}
		}
		record.Persisted = false
		if idx >= 0 {
			s.items[idx] = record
		} else {
			s.items = append(s.items, record)
		}
		saveErr := s.saveStateLocked()
		if saveErr == nil {
			for i := range s.items {
				if s.items[i].IdempotencyKey == record.IdempotencyKey {
					s.items[i].Persisted = true
					break
				}
			}
			record.Persisted = true
		}
		s.mu.Unlock()
		if saveErr != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{
				"ok":      false,
				"partial": partialSuccess,
				"error":   "state_persist_failed",
				"handoff": record,
			})
			return
		}
	}

	if fullSuccess {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"handoff": record,
		})
		return
	}
	writeJSON(w, http.StatusBadGateway, map[string]any{
		"ok":      false,
		"partial": partialSuccess,
		"handoff": record,
	})
}
