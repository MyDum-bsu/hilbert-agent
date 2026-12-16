package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRelayAuthAndHandoffDualDispatch(t *testing.T) {
	var df3Called int
	df3Mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer df3-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/api/factory-status" {
			_, _ = w.Write([]byte(`{"ok":true,"counts":{"queued":1,"running":2}}`))
			return
		}
		if r.URL.Path == "/api/hilbert-handoff" {
			df3Called++
			_, _ = w.Write([]byte(`{"ok":true,"request_id":"req_123"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer df3Mock.Close()

	var bbThread, bbMsg string
	stateFile := filepath.Join(t.TempDir(), "handoffs.json")
	relay, err := NewRelayServer(RelayConfig{
		Token:     "hq-token-123",
		DF3URL:    df3Mock.URL,
		DF3Token:  "df3-secret",
		StateFile: stateFile,
		BBNotify: func(_ context.Context, threadID, message string) error {
			bbThread = threadID
			bbMsg = message
			return nil
		},
	})
	if err != nil {
		t.Fatalf("NewRelayServer: %v", err)
	}

	// 1. Unauthorized fails closed
	rec := httptest.NewRecorder()
	relay.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/hq/status", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	// 2. Status proxies live df3 status
	req := httptest.NewRequest(http.MethodGet, "/api/hq/status", nil)
	req.Header.Set("Authorization", "Bearer hq-token-123")
	rec = httptest.NewRecorder()
	relay.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"df3_online":true`) {
		t.Fatalf("unexpected status response (%d): %s", rec.Code, rec.Body.String())
	}

	// 3. Handoff dispatches to BOTH df3 and BB thread idempotently
	payload := HandoffRequest{
		Target:         "optimization",
		Route:          "both",
		Kind:           "cto_brief",
		Title:          "Improve MO grader rubric",
		Summary:        "Owner requested rubric tightening after lecture feedback.",
		Body:           "Details from voice note discussion.",
		OwnerConfirmed: true,
		IdempotencyKey: "hf_0123456789abcdef0123456789abcdef",
	}
	body, _ := json.Marshal(payload)

	hreq := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	hreq.Header.Set("Authorization", "Bearer hq-token-123")
	rec = httptest.NewRecorder()
	relay.ServeHTTP(rec, hreq)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if df3Called != 1 {
		t.Fatalf("expected df3Called=1, got %d", df3Called)
	}
	if bbThread != "thr_rikhpjv6hj" || !strings.Contains(bbMsg, "Improve MO grader rubric") {
		t.Fatalf("unexpected BB notification: thread=%q msg=%q", bbThread, bbMsg)
	}

	// 4. Duplicate replay with same key returns cached receipt without re-dispatching
	hreq2 := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	hreq2.Header.Set("Authorization", "Bearer hq-token-123")
	rec2 := httptest.NewRecorder()
	relay.ServeHTTP(rec2, hreq2)
	if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), `"duplicate":true`) {
		t.Fatalf("expected idempotent duplicate=true, got (%d): %s", rec2.Code, rec2.Body.String())
	}
	if df3Called != 1 {
		t.Fatalf("duplicate must not re-invoke df3; got %d", df3Called)
	}

	// 5. Rejects secret leak in body
	secretPayload := payload
	secretPayload.IdempotencyKey = "hf_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	secretPayload.Body = "leak sk-1234567890123456789012345"
	sBody, _ := json.Marshal(secretPayload)
	sreq := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(sBody))
	sreq.Header.Set("Authorization", "Bearer hq-token-123")
	srec := httptest.NewRecorder()
	relay.ServeHTTP(srec, sreq)
	if srec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on secret payload, got %d", srec.Code)
	}
}

func TestRelayPartialRetryWithoutDuplicatingDeliveredChannel(t *testing.T) {
	var df3Calls, bbCalls int
	df3Mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		df3Calls++
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer df3Mock.Close()

	failBB := true
	relay, err := NewRelayServer(RelayConfig{
		Token:     "hq-token-123",
		DF3URL:    df3Mock.URL,
		DF3Token:  "df3-secret",
		StateFile: filepath.Join(t.TempDir(), "handoffs.json"),
		BBNotify: func(_ context.Context, _ string, _ string) error {
			bbCalls++
			if failBB {
				return context.DeadlineExceeded
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("NewRelayServer: %v", err)
	}

	payload := HandoffRequest{
		Target:         "cto",
		Route:          "both",
		Kind:           "cto_brief",
		Title:          "Partial test",
		Summary:        "Verify partial delivery retry",
		Body:           "Details",
		OwnerConfirmed: true,
		IdempotencyKey: "hf_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	}
	body, _ := json.Marshal(payload)

	// 1st attempt: df3 succeeds, BB fails -> 502 partial
	req1 := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	req1.Header.Set("Authorization", "Bearer hq-token-123")
	rec1 := httptest.NewRecorder()
	relay.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusBadGateway || !strings.Contains(rec1.Body.String(), `"partial":true`) {
		t.Fatalf("expected 502 partial, got %d: %s", rec1.Code, rec1.Body.String())
	}
	if df3Calls != 1 || bbCalls != 1 {
		t.Fatalf("expected df3=1 bb=1, got df3=%d bb=%d", df3Calls, bbCalls)
	}

	// 2nd attempt: BB recovers -> ONLY retries BB, does NOT re-call df3!
	failBB = false
	req2 := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	req2.Header.Set("Authorization", "Bearer hq-token-123")
	rec2 := httptest.NewRecorder()
	relay.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), `"status":"delivered"`) {
		t.Fatalf("expected 200 delivered, got %d: %s", rec2.Code, rec2.Body.String())
	}
	if df3Calls != 1 || bbCalls != 2 {
		t.Fatalf("retry must not duplicate df3: expected df3=1 bb=2, got df3=%d bb=%d", df3Calls, bbCalls)
	}
}

func TestRelayPersistFailureDoesNotReturnFakeDuplicate(t *testing.T) {
	var bbCalls int
	blockedDir := filepath.Join(t.TempDir(), "blocked-parent")
	stateFile := filepath.Join(blockedDir, "handoffs.json")
	relay, err := NewRelayServer(RelayConfig{
		Token:     "hq-token-123",
		StateFile: stateFile,
		BBNotify: func(_ context.Context, _ string, _ string) error {
			bbCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("NewRelayServer: %v", err)
	}
	// Create a regular file at blockedDir AFTER startup so saveStateLocked fails on MkdirAll/WriteFile
	if err := os.WriteFile(blockedDir, []byte("not-a-dir"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	payload := HandoffRequest{
		Target:         "cto",
		Route:          "bb",
		Kind:           "cto_brief",
		Title:          "Persist test",
		Summary:        "Ensure unpersisted record retries persistence instead of returning 200 duplicate",
		Body:           "Body",
		OwnerConfirmed: true,
		IdempotencyKey: "hf_cccccccccccccccccccccccccccccccc",
	}
	body, _ := json.Marshal(payload)

	// 1st attempt: BB delivers, disk save fails -> 500 state_persist_failed
	req1 := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	req1.Header.Set("Authorization", "Bearer hq-token-123")
	rec1 := httptest.NewRecorder()
	relay.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on persist failure, got %d: %s", rec1.Code, rec1.Body.String())
	}

	// 2nd attempt while disk STILL blocked -> MUST STILL return 500 (never fake 200 duplicate) and NOT re-call BB!
	req2 := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	req2.Header.Set("Authorization", "Bearer hq-token-123")
	rec2 := httptest.NewRecorder()
	relay.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 while persist still broken, got %d: %s", rec2.Code, rec2.Body.String())
	}
	if bbCalls != 1 {
		t.Fatalf("expected bbCalls=1, got %d", bbCalls)
	}

	// Unblock path -> 3rd attempt persists cleanly and returns 200 duplicate without re-calling BB
	if err := os.Remove(blockedDir); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	req3 := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	req3.Header.Set("Authorization", "Bearer hq-token-123")
	rec3 := httptest.NewRecorder()
	relay.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK || !strings.Contains(rec3.Body.String(), `"duplicate":true`) {
		t.Fatalf("expected 200 duplicate after persist recovery, got %d: %s", rec3.Code, rec3.Body.String())
	}
	if bbCalls != 1 {
		t.Fatalf("expected bbCalls=1 after persist recovery, got %d", bbCalls)
	}
}

func TestRelayZeroDeliveryReturnsFailedNotPartial(t *testing.T) {
	df3Fail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"ok":false}`))
	}))
	defer df3Fail.Close()

	relay, err := NewRelayServer(RelayConfig{
		Token:     "hq-token-123",
		DF3URL:    df3Fail.URL,
		DF3Token:  "df3-secret",
		StateFile: filepath.Join(t.TempDir(), "handoffs.json"),
		BBNotify: func(_ context.Context, _ string, _ string) error {
			return context.DeadlineExceeded
		},
	})
	if err != nil {
		t.Fatalf("NewRelayServer: %v", err)
	}

	payload := HandoffRequest{
		Target:         "cto",
		Route:          "both",
		Kind:           "cto_brief",
		Title:          "Zero delivery test",
		Summary:        "Both channels fail",
		Body:           "Body",
		OwnerConfirmed: true,
		IdempotencyKey: "hf_dddddddddddddddddddddddddddddddd",
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest(http.MethodPost, "/api/hq/handoff", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer hq-token-123")
	rec := httptest.NewRecorder()
	relay.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"partial":false`) || !strings.Contains(rec.Body.String(), `"status":"failed"`) {
		t.Fatalf("expected partial:false and status:failed, got: %s", rec.Body.String())
	}
}
