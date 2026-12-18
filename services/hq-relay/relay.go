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
	"maps"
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
	MaxStoredItems  = 2000
	UpstreamTimeout = 12 * time.Second
	BBTellTimeout   = 15 * time.Second

	pending    = "pending"
	delivered  = "delivered"
	failed     = "failed"
	ambiguous  = "ambiguous"
	partial    = "partial"
	inProgress = "in_progress"
	needsCheck = "ambiguous_needs_check"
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
	Status         string           `json:"status"`
	Target         string           `json:"target"`
	Route          string           `json:"route"`
	Kind           string           `json:"kind"`
	Title          string           `json:"title"`
	Summary        string           `json:"summary"`
	CreatedAt      string           `json:"created_at"`
	DF3Receipt     *DeliveryReceipt `json:"df3_receipt,omitempty"`
	BBReceipt      *DeliveryReceipt `json:"bb_receipt,omitempty"`
	DF3Status      string           `json:"df3_status,omitempty"`
	BBStatus       string           `json:"bb_status,omitempty"`
}

// Only a definite refusal is safe to retry. The same rule applies to legacy receipts.
func destinationStatus(receipt *DeliveryReceipt) string {
	if receipt == nil {
		return ambiguous
	}
	if receipt.OK {
		return delivered
	}
	if receipt.Status >= 400 && receipt.Status < 500 {
		return failed
	}
	if receipt.Status == 0 {
		switch receipt.Error {
		case "df3_bridge_not_configured", "bb_notifier_unconfigured", "invalid_request_url":
			return failed
		}
	}
	return ambiguous
}

func (h StoredHandoff) requiresDF3() bool { return h.Route != "bb" }
func (h StoredHandoff) requiresBB() bool  { return h.Route != "df3" }

func (h StoredHandoff) outcome() string {
	if (h.requiresDF3() && h.DF3Status == ambiguous) || (h.requiresBB() && h.BBStatus == ambiguous) {
		return needsCheck
	}
	if (!h.requiresDF3() || h.DF3Status == delivered) && (!h.requiresBB() || h.BBStatus == delivered) {
		return delivered
	}
	if (h.requiresDF3() && h.DF3Status == delivered) || (h.requiresBB() && h.BBStatus == delivered) {
		return partial
	}
	return failed
}

func (h *StoredHandoff) reconcile() {
	// The original status-less format recorded only successful handoffs.
	restore := func(status string, receipt *DeliveryReceipt) string {
		if status == "" {
			if h.Status == "" && receipt == nil {
				return delivered
			}
			status = destinationStatus(receipt)
		}
		switch status {
		case delivered:
			return delivered
		case pending, failed:
			if h.Status != inProgress {
				return status
			}
		}
		return ambiguous
	}
	if h.requiresDF3() {
		h.DF3Status = restore(h.DF3Status, h.DF3Receipt)
	}
	if h.requiresBB() {
		h.BBStatus = restore(h.BBStatus, h.BBReceipt)
	}
	switch h.Status {
	case inProgress, needsCheck:
		h.Status = needsCheck
	case "", partial, failed, delivered:
		h.Status = h.outcome()
	default:
		h.Status = needsCheck
	}
}

type BBNotifier func(ctx context.Context, threadID, message string) error

type RelayConfig struct {
	Token      string
	ROToken    string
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
	cfg     RelayConfig
	targets map[string]Target
	mu      sync.Mutex
	items   []StoredHandoff
}

func NewRelayServer(cfg RelayConfig) (*RelayServer, error) {
	cfg.Token = strings.TrimSpace(cfg.Token)
	cfg.ROToken = strings.TrimSpace(cfg.ROToken)
	if cfg.ROToken != "" && subtle.ConstantTimeCompare([]byte(cfg.ROToken), []byte(cfg.Token)) == 1 {
		return nil, errors.New("read-only and read/write tokens must differ")
	}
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
		if !targetSlugRe.MatchString(t.Slug) {
			return nil, fmt.Errorf("invalid target slug %q", t.Slug)
		}
		targetMap[t.Slug] = t
	}
	s := &RelayServer{
		cfg:     cfg,
		targets: targetMap,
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
	changed := false
	for i := range items {
		before := items[i]
		items[i].reconcile()
		changed = changed || before != items[i]
	}
	if changed || len(items) > MaxStoredItems {
		return s.saveStateLocked(items)
	}
	s.items = items
	return nil
}

func (h StoredHandoff) evictable() bool {
	return h.Status == delivered || h.Status == failed
}

// Keep unresolved keys even if they alone exceed the retention limit.
func retainHandoffs(items []StoredHandoff) []StoredHandoff {
	excess := len(items) - MaxStoredItems
	if excess <= 0 {
		return items
	}
	return slices.DeleteFunc(items, func(h StoredHandoff) bool {
		if excess > 0 && h.evictable() {
			excess--
			return true
		}
		return false
	})
}

// Publish the candidate snapshot only once the atomic replacement succeeds.
func (s *RelayServer) saveStateLocked(items []StoredHandoff) error {
	if s.cfg.StateFile == "" {
		return errors.New("missing handoff state file")
	}
	dir := filepath.Dir(s.cfg.StateFile)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	items = retainHandoffs(items)
	tmp, err := os.CreateTemp(dir, ".handoffs-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	encoder := json.NewEncoder(tmp)
	encoder.SetIndent("", "  ")
	if err = encoder.Encode(items); err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := os.Rename(tmp.Name(), s.cfg.StateFile); err != nil {
		return err
	}
	s.items = items
	parent, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer parent.Close()
	return parent.Sync()
}

func (s *RelayServer) storeLocked(record StoredHandoff) error {
	items := slices.Clone(s.items)
	for i := range items {
		if items[i].IdempotencyKey == record.IdempotencyKey {
			items[i] = record
			return s.saveStateLocked(items)
		}
	}
	// Otherwise the only evictable key would be this delivery as soon as it succeeds.
	if len(items) >= MaxStoredItems && !slices.ContainsFunc(items, StoredHandoff.evictable) {
		return errors.New("all handoff slots are unresolved")
	}
	return s.saveStateLocked(append(items, record))
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *RelayServer) authorize(r *http.Request) (authorized, readOnly bool) {
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || got == "" {
		return false, false
	}
	rw := subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token))
	ro := subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.ROToken))
	return rw|ro == 1, ro == 1
}

func (s *RelayServer) sortedTargets() []Target {
	targets := make([]Target, 0, len(s.targets))
	for _, slug := range slices.Sorted(maps.Keys(s.targets)) {
		targets = append(targets, s.targets[slug])
	}
	return targets
}

func (s *RelayServer) recent(limit int) []StoredHandoff {
	s.mu.Lock()
	defer s.mu.Unlock()
	items := slices.Clone(s.items[max(0, len(s.items)-limit):])
	slices.Reverse(items)
	return items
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
	authorized, readOnly := s.authorize(r)
	if !authorized {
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
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "targets": s.sortedTargets()})
	case "/api/hq/recent", "/api/hq/handoffs":
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "handoffs": s.recent(25)})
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
		if readOnly {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "read_only_token"})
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

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"df3_online":      df3Online,
		"df3_error":       df3Error,
		"df3_status":      df3Status,
		"recent_handoffs": s.recent(10),
		"targets":         s.sortedTargets(),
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
	if err != nil || httpReq.URL.Host == "" || (httpReq.URL.Scheme != "http" && httpReq.URL.Scheme != "https") {
		return &DeliveryReceipt{Error: "invalid_request_url", Timestamp: nowStr}
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+s.cfg.DF3Token)

	resp, err := s.cfg.HTTPClient.Do(httpReq)
	if err != nil {
		return &DeliveryReceipt{OK: false, Error: err.Error(), Timestamp: nowStr}
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	if err != nil {
		return &DeliveryReceipt{Error: err.Error(), Timestamp: nowStr}
	}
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
	record, reason := s.beginHandoff(req)
	if reason != "" {
		code := http.StatusConflict
		switch reason {
		case "unknown_target":
			code = http.StatusUnprocessableEntity
		case "state_persist_failed":
			code = http.StatusInternalServerError
		}
		writeJSON(w, code, map[string]any{"ok": false, "error": reason})
		return
	}
	if record.Status == delivered {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "duplicate": true, "handoff": record})
		return
	}

	// Dispatch outside the mutex. The durable claim also excludes concurrent retries.
	target := s.targets[req.Target]
	if record.requiresDF3() && record.DF3Status == pending {
		topic := target.DF3Topic
		if topic == "" {
			topic = target.Slug
		}
		record.DF3Receipt = s.forwardToDF3(r.Context(), req, topic)
		record.DF3Status = destinationStatus(record.DF3Receipt)
	}
	if record.requiresBB() && record.BBStatus == pending {
		bb := &DeliveryReceipt{ThreadID: target.BBThreadID, Timestamp: s.cfg.Now().UTC().Format(time.RFC3339)}
		if s.cfg.BBNotify == nil || target.BBThreadID == "" {
			bb.Error = "bb_notifier_unconfigured"
		} else if err := s.cfg.BBNotify(r.Context(), target.BBThreadID, formatBBBrief(req, target, record.DF3Receipt)); err != nil {
			bb.Error = err.Error()
		} else {
			bb.OK = true
		}
		record.BBReceipt = bb
		record.BBStatus = destinationStatus(bb)
	}
	record.Status = record.outcome()
	s.mu.Lock()
	err = s.storeLocked(record)
	s.mu.Unlock()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "state_persist_failed", "handoff": record})
		return
	}
	if record.Status == delivered {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "handoff": record})
		return
	}
	writeJSON(w, http.StatusBadGateway, map[string]any{
		"ok": false, "partial": record.Status == partial, "handoff": record,
	})
}

func (s *RelayServer) beginHandoff(req HandoffRequest) (StoredHandoff, string) {
	hash := payloadSHA256(req)
	route := req.Route
	if route == "" {
		route = "both"
	}
	record := StoredHandoff{
		IdempotencyKey: req.IdempotencyKey,
		PayloadHash:    hash,
		Target:         req.Target,
		Route:          route,
		Kind:           req.Kind,
		Title:          req.Title,
		Summary:        req.Summary,
		CreatedAt:      s.cfg.Now().UTC().Format(time.RFC3339),
	}
	if record.requiresDF3() {
		record.DF3Status = pending
	}
	if record.requiresBB() {
		record.BBStatus = pending
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, existing := range s.items {
		if existing.IdempotencyKey != req.IdempotencyKey {
			continue
		}
		if existing.PayloadHash != hash {
			return StoredHandoff{}, "idempotency_conflict"
		}
		switch existing.Status {
		case delivered:
			return existing, ""
		case inProgress:
			return StoredHandoff{}, "idempotency_in_progress"
		case partial, failed:
			if existing.outcome() == needsCheck {
				return StoredHandoff{}, needsCheck
			}
			record = existing
		default:
			return StoredHandoff{}, needsCheck
		}
		break
	}
	if _, ok := s.targets[req.Target]; !ok {
		return StoredHandoff{}, "unknown_target"
	}
	record.Status = inProgress
	if record.requiresDF3() && record.DF3Status == failed {
		record.DF3Status = pending
	}
	if record.requiresBB() && record.BBStatus == failed {
		record.BBStatus = pending
	}
	if err := s.storeLocked(record); err != nil {
		return StoredHandoff{}, "state_persist_failed"
	}
	return record, ""
}
