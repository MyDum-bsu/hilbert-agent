package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func readTrimmedFile(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}

func loadTargets(path string) ([]Target, error) {
	if strings.TrimSpace(path) == "" {
		return DefaultTargets(), nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var targets []Target
	if err := json.Unmarshal(raw, &targets); err != nil {
		return nil, err
	}
	return targets, nil
}

func main() {
	home, _ := os.UserHomeDir()
	addr := flag.String("addr", "127.0.0.1:18742", "Listen address (loopback recommended)")
	tokenFile := flag.String("token-file", os.Getenv("HQ_RELAY_TOKEN_FILE"), "Read/write bearer token file (0600)")
	roTokenFile := flag.String("ro-token-file", os.Getenv("HQ_RELAY_RO_TOKEN_FILE"), "Read-only bearer token file (0600)")
	df3URL := flag.String("df3-url", "http://127.0.0.1:18741", "df3-hilbert-bridge base URL")
	df3TokenFile := flag.String("df3-token-file", filepath.Join(home, ".config", "df3", "bridge.token"), "df3 bridge bearer token file")
	stateDir := flag.String("state-dir", filepath.Join(home, ".local", "state", "hilbert-hq"), "State directory for handoff receipts")
	targetsFile := flag.String("targets-file", "", "Optional JSON file overriding CTO/TeamLead target registry")
	bbBin := flag.String("bb-bin", "", "Path to bb CLI binary (defaults to PATH lookup)")
	flag.Parse()

	host, _, err := net.SplitHostPort(*addr)
	if err != nil {
		log.Fatalf("invalid --addr %q: %v", *addr, err)
	}
	if host != "127.0.0.1" && host != "::1" && os.Getenv("HQ_RELAY_ALLOW_NON_LOOPBACK") != "1" {
		log.Fatalf("refusing non-loopback bind %q without HQ_RELAY_ALLOW_NON_LOOPBACK=1", *addr)
	}

	token := strings.TrimSpace(os.Getenv("HQ_RELAY_TOKEN"))
	if *tokenFile != "" {
		token, err = readTrimmedFile(*tokenFile)
		if err != nil {
			log.Fatalf("failed to read --token-file: %v", err)
		}
	}
	if token == "" {
		log.Fatal("a non-empty --token-file, HQ_RELAY_TOKEN_FILE or HQ_RELAY_TOKEN is required")
	}
	roToken, err := readTrimmedFile(*roTokenFile)
	if err != nil {
		log.Fatalf("failed to read --ro-token-file: %v", err)
	}
	if *roTokenFile != "" && roToken == "" {
		log.Fatal("empty read-only token file")
	}

	df3Tok := strings.TrimSpace(os.Getenv("DF3_BRIDGE_TOKEN"))
	if df3Tok == "" && *df3TokenFile != "" {
		if val, readErr := readTrimmedFile(*df3TokenFile); readErr == nil {
			df3Tok = val
		}
	}

	resolvedBB := strings.TrimSpace(*bbBin)
	if resolvedBB == "" {
		if found, lookErr := exec.LookPath("bb"); lookErr == nil {
			resolvedBB = found
		}
	}

	targets, err := loadTargets(*targetsFile)
	if err != nil {
		log.Fatalf("failed to load targets: %v", err)
	}

	relay, err := NewRelayServer(RelayConfig{
		Token:     token,
		ROToken:   roToken,
		DF3URL:    strings.TrimSpace(*df3URL),
		DF3Token:  df3Tok,
		BBBinary:  resolvedBB,
		StateFile: filepath.Join(*stateDir, "handoffs.json"),
		Targets:   targets,
	})
	if err != nil {
		log.Fatalf("failed to initialize hq-relay: %v", err)
	}

	srv := &http.Server{
		Addr:              *addr,
		Handler:           relay,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
	}
	fmt.Printf("hilbert-hq-relay listening on http://%s (df3=%v bb=%v)\n", *addr, df3Tok != "", resolvedBB != "")
	log.Fatal(srv.ListenAndServe())
}
