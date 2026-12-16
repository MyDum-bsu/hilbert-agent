package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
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

func testHandoff(route string) HandoffRequest {
	return HandoffRequest{
		Target: "cto", Route: route, Kind: "cto_brief", Title: "Test", Summary: "Summary", Body: "Body",
		OwnerConfirmed: true, IdempotencyKey: "hf_0123456789abcdef0123456789abcdef",
	}
}

func testConfig(t *testing.T) RelayConfig {
	return RelayConfig{Token: "rw", ROToken: "ro", StateFile: filepath.Join(t.TempDir(), "handoffs.json")}
}

func newTestRelay(t *testing.T, cfg RelayConfig) *RelayServer {
	t.Helper()
	s, err := NewRelayServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func writeTestFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func stateOnDisk(t *testing.T, path string) []StoredHandoff {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var items []StoredHandoff
	if err := json.Unmarshal(data, &items); err != nil {
		t.Fatal(err)
	}
	return items
}

type relayResponse struct {
	OK, Duplicate, Partial bool
	Error                  string
	Handoff                StoredHandoff
	Targets                []Target
}

func requestRelay(t *testing.T, s *RelayServer, token, method, path string, payload any, wantCode int) relayResponse {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(method, "/api/hq/"+path, bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	var response relayResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || rec.Code != wantCode {
		t.Fatalf("%s %s: want %d, got %d %s (%v)", method, path, wantCode, rec.Code, rec.Body, err)
	}
	return response
}

func postHandoff(t *testing.T, s *RelayServer, payload HandoffRequest, wantCode int) relayResponse {
	t.Helper()
	return requestRelay(t, s, "rw", http.MethodPost, "handoff", payload, wantCode)
}

func TestRelayStartup(t *testing.T) {
	// Exercise the real CLI, including fatal exit codes, without starting a live relay.
	if os.Getenv("RELAY_TEST_CLI") == "1" {
		os.Args = append([]string{"hq-relay"}, flag.Args()...)
		flag.CommandLine = flag.NewFlagSet("hq-relay", flag.ExitOnError)
		main()
		return
	}
	dir := t.TempDir()
	rw, ro := filepath.Join(dir, "rw"), filepath.Join(dir, "ro")
	registry := filepath.Join(dir, "targets.json")
	writeTestFile(t, rw, []byte("  equal\n"))
	writeTestFile(t, ro, []byte("equal\r\n"))
	writeTestFile(t, registry, []byte(`[{"slug":"cto"},{"slug":"-bad"}]`))
	checkExit := func(want string, env, args []string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], append([]string{
			"-test.run=^TestRelayStartup$", "--", "--addr=127.0.0.1:0", "--state-dir=" + dir, "--df3-token-file=",
		}, args...)...)
		cmd.Env = append([]string{"RELAY_TEST_CLI=1", "HOME=" + dir, "HQ_RELAY_TOKEN=ignored"}, env...)
		out, err := cmd.CombinedOutput()
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 || !strings.Contains(string(out), want) {
			t.Fatalf("want exit 1 with %q, got %v: %s", want, err, out)
		}
	}
	files := []string{"--token-file=" + rw, "--ro-token-file=" + ro}
	checkExit("tokens must differ", nil, files)
	checkExit("tokens must differ", []string{"HQ_RELAY_TOKEN_FILE=" + rw, "HQ_RELAY_RO_TOKEN_FILE=" + ro}, nil)
	writeTestFile(t, ro, []byte("  \n"))
	checkExit("empty read-only token file", nil, files)
	writeTestFile(t, ro, []byte("different"))
	checkExit("invalid target slug", nil, append(files, "--targets-file="+registry))
}

func TestRelayReadOnlyAndValidatedTargets(t *testing.T) {
	cfg := testConfig(t)
	cfg.ROToken = " ro\n"
	cfg.Token = "\trw "
	long := strings.Repeat("a", 49)
	cfg.Targets = []Target{{Slug: "z"}, {Slug: long}, {Slug: "0_x-y"}}
	s := newTestRelay(t, cfg)
	wantTargets := []Target{cfg.Targets[2], cfg.Targets[1], cfg.Targets[0]}
	cfg.Targets[0].Slug = "invalid after construction"
	for _, path := range []string{"status", "targets", "recent", "handoffs"} {
		for _, token := range []string{"ro", "rw"} {
			got := requestRelay(t, s, token, "GET", path, nil, 200)
			if !got.OK || ((path == "targets" || path == "status") && !slices.Equal(got.Targets, wantTargets)) {
				t.Fatalf("%s returned %+v", path, got)
			}
		}
		requestRelay(t, s, "unknown", "GET", path, nil, 401)
	}
	if got := requestRelay(t, s, "ro", "POST", "handoff", testHandoff("both"), 403); got.OK || got.Error != "read_only_token" {
		t.Fatalf("unexpected RO response: %+v", got)
	}
	if _, err := os.Stat(cfg.StateFile); !os.IsNotExist(err) {
		t.Fatalf("RO request touched state: %v", err)
	}
	for _, slug := range []string{long, strings.Repeat("a", 50), strings.Repeat("a", 64), strings.Repeat("a", 65), "Bad", "_bad", "bad.", ""} {
		h := testHandoff("both")
		h.Target = slug
		cfg.Targets = []Target{{Slug: "cto"}, {Slug: slug}}
		_, startupErr := NewRelayServer(cfg)
		valid := slug == long
		if (startupErr == nil) != valid || (validateHandoff(h) == nil) != valid {
			t.Errorf("slug %q: startup=%v validation=%v", slug, startupErr, validateHandoff(h))
		}
	}
}

func TestDestinationStatus(t *testing.T) {
	for _, tc := range []struct {
		r    *DeliveryReceipt
		want string
	}{
		{nil, "ambiguous"},
		{&DeliveryReceipt{OK: true, Status: 500}, "delivered"},
		{&DeliveryReceipt{Status: 399}, "ambiguous"},
		{&DeliveryReceipt{Status: 400}, "failed"},
		{&DeliveryReceipt{Status: 499}, "failed"},
		{&DeliveryReceipt{Status: 500, Error: "invalid_request_url"}, "ambiguous"},
		{&DeliveryReceipt{Error: "df3_bridge_not_configured"}, "failed"},
		{&DeliveryReceipt{Error: "bb_notifier_unconfigured"}, "failed"},
		{&DeliveryReceipt{Error: "invalid_request_url"}, "failed"},
		{&DeliveryReceipt{Error: "bb_notifier_unconfigured: failed"}, "ambiguous"},
		{&DeliveryReceipt{Error: "context deadline exceeded"}, "ambiguous"},
		{&DeliveryReceipt{Error: "unexpected EOF"}, "ambiguous"},
	} {
		if got := destinationStatus(tc.r); got != tc.want {
			t.Errorf("%+v yielded %q, want %q", tc.r, got, tc.want)
		}
	}
}

func TestRelayLegacyMigrationAndInterruptedRecovery(t *testing.T) {
	success := &DeliveryReceipt{OK: true, Status: 200}
	for _, tc := range []struct {
		name, route, status   string
		df3, bb               *DeliveryReceipt
		want, wantDF3, wantBB string
	}{
		{"statusless", "both", "", success, success, "delivered", "delivered", "delivered"},
		{"original", "", "", nil, nil, "delivered", "delivered", "delivered"},
		{"df3 config", "both", "partial", &DeliveryReceipt{Error: "df3_bridge_not_configured"}, success, "partial", "failed", "delivered"},
		{"bb config", "both", "partial", success, &DeliveryReceipt{Error: "bb_notifier_unconfigured"}, "partial", "delivered", "failed"},
		{"url", "df3", "failed", &DeliveryReceipt{Error: "invalid_request_url"}, nil, "failed", "failed", ""},
		{"timeout", "both", "partial", &DeliveryReceipt{Error: "context deadline exceeded"}, success, "ambiguous_needs_check", "ambiguous", "delivered"},
		{"cli failure", "both", "partial", success, &DeliveryReceipt{Error: "bb thread tell failed: exit status 2"}, "ambiguous_needs_check", "delivered", "ambiguous"},
		{"missing bb", "both", "partial", success, nil, "ambiguous_needs_check", "delivered", "ambiguous"},
		{"upstream error", "df3", "failed", &DeliveryReceipt{Status: 503}, nil, "ambiguous_needs_check", "ambiguous", ""},
		{"interrupted", "bb", "in_progress", nil, nil, "ambiguous_needs_check", "", "ambiguous"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig(t)
			h := testHandoff(tc.route)
			old := StoredHandoff{IdempotencyKey: h.IdempotencyKey, PayloadHash: payloadSHA256(h), Route: tc.route, Status: tc.status, DF3Receipt: tc.df3, BBReceipt: tc.bb}
			if tc.status == "in_progress" {
				old.BBStatus = "pending"
			}
			raw, err := json.Marshal([]StoredHandoff{old})
			if err != nil {
				t.Fatal(err)
			}
			writeTestFile(t, cfg.StateFile, raw)
			s := newTestRelay(t, cfg)
			want := old
			want.Status, want.DF3Status, want.BBStatus = tc.want, tc.wantDF3, tc.wantBB
			if disk := stateOnDisk(t, cfg.StateFile); !reflect.DeepEqual(disk, []StoredHandoff{want}) || !reflect.DeepEqual(disk, s.items) {
				t.Fatalf("disk=%+v server=%+v want=%+v", disk, s.items, want)
			}
			switch tc.want {
			case "ambiguous_needs_check":
				if got := postHandoff(t, newTestRelay(t, cfg), h, 409); got.Error != tc.want {
					t.Fatal(got)
				}
			case "delivered":
				if got := postHandoff(t, s, h, 200); !got.OK || !got.Duplicate {
					t.Fatal(got)
				}
			}
		})
	}
}

func checkHashConflict(t *testing.T, s *RelayServer, h HandoffRequest) {
	t.Helper()
	h.Body += " changed"
	if got := postHandoff(t, s, h, 409); got.Error != "idempotency_conflict" {
		t.Fatalf("expected hash conflict, got %+v", got)
	}
}

func TestRelayPersistFailureBeforeDispatch(t *testing.T) {
	cfg := testConfig(t)
	blocked := filepath.Join(filepath.Dir(cfg.StateFile), "blocked")
	cfg.StateFile = filepath.Join(blocked, "handoffs.json")
	var df3Calls, bbCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		df3Calls.Add(1)
		w.WriteHeader(200)
	}))
	defer upstream.Close()
	cfg.DF3URL, cfg.DF3Token = upstream.URL, "df3"
	cfg.BBNotify = func(context.Context, string, string) error { bbCalls.Add(1); return nil }
	s := newTestRelay(t, cfg)
	writeTestFile(t, blocked, []byte("not a directory"))
	h := testHandoff("both")
	for range 2 {
		got := postHandoff(t, s, h, 500)
		if got.OK || got.Error != "state_persist_failed" || bbCalls.Load() != 0 || df3Calls.Load() != 0 || len(s.items) != 0 {
			t.Fatalf("failed claim had side effects: %+v df3=%d bb=%d state=%+v", got, df3Calls.Load(), bbCalls.Load(), s.items)
		}
	}
	if err := os.Remove(blocked); err != nil {
		t.Fatal(err)
	}
	if got := postHandoff(t, s, h, 200); !got.OK || got.Duplicate || df3Calls.Load() != 1 || bbCalls.Load() != 1 {
		t.Fatalf("recovery: %+v df3=%d bb=%d", got, df3Calls.Load(), bbCalls.Load())
	}
}

func TestRelayDurableClaimAndRepeatWhileDispatching(t *testing.T) {
	cfg := testConfig(t)
	h := testHandoff("bb")
	var s *RelayServer
	calls := 0
	cfg.BBNotify = func(context.Context, string, string) error {
		calls++
		items := stateOnDisk(t, cfg.StateFile)
		if len(items) != 1 || items[0].Status != "in_progress" || items[0].BBStatus != "pending" ||
			items[0].IdempotencyKey != h.IdempotencyKey || items[0].PayloadHash != payloadSHA256(h) {
			t.Fatalf("missing pre-send claim: %+v", items)
		}
		checkHashConflict(t, s, h)
		if got := postHandoff(t, s, h, 409); got.Error != "idempotency_in_progress" {
			t.Fatal(got)
		}
		return nil
	}
	s = newTestRelay(t, cfg)
	if got := postHandoff(t, s, h, 200); !got.OK || got.Duplicate {
		t.Fatal(got)
	}
	s = newTestRelay(t, cfg)
	checkHashConflict(t, s, h)
	if got := postHandoff(t, s, h, 200); !got.OK || !got.Duplicate || calls != 1 {
		t.Fatal(got, calls)
	}
}

func TestRelayFinalPersistFailureBlocksReplay(t *testing.T) {
	cfg := testConfig(t)
	h := testHandoff("bb")
	claim := cfg.StateFile + ".claim"
	calls := 0
	cfg.BBNotify = func(context.Context, string, string) error {
		calls++
		// Keep the durable claim but force the final rename to fail.
		if err := os.Rename(cfg.StateFile, claim); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(cfg.StateFile, 0o700); err != nil {
			t.Fatal(err)
		}
		return nil
	}
	s := newTestRelay(t, cfg)
	if got := postHandoff(t, s, h, 500); got.OK || got.Error != "state_persist_failed" {
		t.Fatal(got)
	}
	postHandoff(t, s, h, 409)
	if err := os.Remove(cfg.StateFile); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(claim, cfg.StateFile); err != nil {
		t.Fatal(err)
	}
	got := postHandoff(t, newTestRelay(t, cfg), h, 409)
	if got.Error != "ambiguous_needs_check" || calls != 1 {
		t.Fatal(got, calls)
	}
}

func TestRelayDF3RefusalsAndTruncatedReply(t *testing.T) {
	cfg := testConfig(t)
	cfg.DF3Token = "df3"
	h := testHandoff("df3")
	for _, tc := range []struct{ url, reason string }{
		{"", "df3_bridge_not_configured"},
		{"://invalid", "invalid_request_url"},
	} {
		cfg.DF3URL = tc.url
		got := postHandoff(t, newTestRelay(t, cfg), h, 502)
		if got.Handoff.Status != "failed" || got.Handoff.DF3Receipt.Error != tc.reason {
			t.Fatal(got)
		}
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "99")
		_, _ = w.Write([]byte("{"))
	}))
	defer upstream.Close()
	cfg.DF3URL = upstream.URL
	s := newTestRelay(t, cfg)
	got := postHandoff(t, s, h, 502)
	if got.Handoff.Status != "ambiguous_needs_check" || got.Handoff.DF3Status != "ambiguous" {
		t.Fatal(got)
	}
	postHandoff(t, s, h, 409)
}

func TestRelayDispatchAndRetryMatrix(t *testing.T) {
	for _, tc := range []struct {
		name                        string
		df3Code                     int
		bbConfigured                bool
		bbErr                       error
		wantStatus, wantDF3, wantBB string
		wantDF3Calls, wantBBCalls   int32
	}{
		{"refused df3", 400, true, nil, "partial", "failed", "delivered", 2, 1},
		{"unconfigured bb", 200, false, nil, "partial", "delivered", "failed", 1, 1},
		{"both failed", 429, false, nil, "failed", "failed", "failed", 2, 1},
		{"bb timeout", 200, true, context.DeadlineExceeded, "ambiguous_needs_check", "delivered", "ambiguous", 1, 1},
		{"bb cli", 200, true, errors.New("bb thread tell failed"), "ambiguous_needs_check", "delivered", "ambiguous", 1, 1},
		{"df3 5xx", 502, true, nil, "ambiguous_needs_check", "ambiguous", "delivered", 1, 1},
		{"both uncertain", 503, true, context.DeadlineExceeded, "ambiguous_needs_check", "ambiguous", "ambiguous", 1, 1},
		{"refusal and timeout", 403, true, context.DeadlineExceeded, "ambiguous_needs_check", "failed", "ambiguous", 1, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig(t)
			var df3Calls, bbCalls atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if df3Calls.Add(1) == 1 {
					w.WriteHeader(tc.df3Code)
					return
				}
				w.WriteHeader(200)
			}))
			defer upstream.Close()
			cfg.DF3URL, cfg.DF3Token = upstream.URL, "df3"
			if tc.bbConfigured {
				cfg.BBNotify = func(context.Context, string, string) error { bbCalls.Add(1); return tc.bbErr }
			}
			h := testHandoff("both")
			s := newTestRelay(t, cfg)
			got := postHandoff(t, s, h, 502)
			if got.OK || got.Partial != (tc.wantStatus == "partial") || got.Handoff.Status != tc.wantStatus ||
				got.Handoff.DF3Status != tc.wantDF3 || got.Handoff.BBStatus != tc.wantBB {
				t.Fatalf("unexpected dispatch: %+v", got)
			}
			if disk := stateOnDisk(t, cfg.StateFile); !reflect.DeepEqual(disk, []StoredHandoff{got.Handoff}) {
				t.Fatalf("unexpected persisted dispatch: %+v", disk)
			}
			checkHashConflict(t, s, h)
			cfg.BBNotify = func(context.Context, string, string) error { bbCalls.Add(1); return nil }
			s = newTestRelay(t, cfg)
			if tc.wantStatus == "ambiguous_needs_check" {
				if got := postHandoff(t, s, h, 409); got.Error != tc.wantStatus {
					t.Fatal(got)
				}
			} else {
				if got := postHandoff(t, s, h, 200); !got.OK || got.Duplicate || got.Handoff.Status != "delivered" {
					t.Fatal(got)
				}
				if got := postHandoff(t, s, h, 200); !got.Duplicate {
					t.Fatal(got)
				}
			}
			if df3Calls.Load() != tc.wantDF3Calls || bbCalls.Load() != tc.wantBBCalls {
				t.Fatalf("wrong counts df3=%d bb=%d", df3Calls.Load(), bbCalls.Load())
			}
		})
	}
}

func TestRelayPartialPendingRetry(t *testing.T) {
	cfg := testConfig(t)
	h := testHandoff("both")
	prev := StoredHandoff{IdempotencyKey: h.IdempotencyKey, PayloadHash: payloadSHA256(h), Route: "both",
		Status: "partial", DF3Status: "delivered", DF3Receipt: &DeliveryReceipt{OK: true, Status: 202}, BBStatus: "pending"}
	raw, err := json.Marshal([]StoredHandoff{prev})
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, cfg.StateFile, raw)
	calls := 0
	cfg.BBNotify = func(context.Context, string, string) error { calls++; return nil }
	got := postHandoff(t, newTestRelay(t, cfg), h, 200)
	if calls != 1 || !got.OK || got.Handoff.DF3Receipt.Status != 202 || got.Handoff.BBStatus != "delivered" {
		t.Fatalf("unexpected pending retry: %+v", got)
	}
}

func TestRelayRetentionProtectsUnresolvedKeys(t *testing.T) {
	cfg := testConfig(t)
	s := newTestRelay(t, cfg)
	protected := []StoredHandoff{
		{IdempotencyKey: "busy", Status: "in_progress"},
		{IdempotencyKey: "uncertain", Status: "ambiguous_needs_check"},
		{IdempotencyKey: "one delivered", Status: "partial"},
	}
	items := slices.Clone(protected)
	for i := range 2000 {
		items = append(items, StoredHandoff{IdempotencyKey: fmt.Sprint(i), Status: []string{"delivered", "failed"}[i%2]})
	}
	if err := s.saveStateLocked(items); err != nil {
		t.Fatal(err)
	}
	disk := stateOnDisk(t, cfg.StateFile)
	if len(disk) != 2000 || !slices.Equal(disk[:3], protected) || disk[3].IdempotencyKey != "3" || disk[1999].IdempotencyKey != "1999" {
		t.Fatalf("retention lost protected or recent keys (len=%d)", len(disk))
	}
	blocked := make([]StoredHandoff, 2001)
	for i := range blocked {
		blocked[i] = StoredHandoff{IdempotencyKey: fmt.Sprint(i), Status: protected[i%3].Status}
	}
	if got := retainHandoffs(blocked); len(got) != 2001 {
		t.Errorf("evicted %d unresolved items", 2001-len(got))
	}
	s.items = blocked[:2000]
	s.cfg.BBNotify = func(context.Context, string, string) error {
		t.Fatal("sent a brief without a retention slot")
		return nil
	}
	if got := postHandoff(t, s, testHandoff("bb"), 500); got.Error != "state_persist_failed" {
		t.Fatal(got)
	}
}
