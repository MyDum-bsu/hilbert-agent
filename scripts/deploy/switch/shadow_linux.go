package main

import (
	"bufio"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

func verifyAPI(port, secret, auth string) error {
	for _, probe := range []struct {
		method, path  string
		want          int
		header, value string
	}{
		{"GET", "/eve/v1/health", 200, "", ""},
		{"GET", "/eve/v1/session", 401, "", ""},
		{"GET", "/eve/v1/session/missing", 404, "Authorization", "Bearer " + auth},
		{"POST", "/iva/v1/broker/tools/list", 401, "Authorization", "Bearer " + auth},
		{"POST", "/eve/v1/telegram", 401, "", ""},
		{"POST", "/eve/v1/telegram", 200, "X-Telegram-Bot-Api-Secret-Token", secret},
	} {
		var body io.Reader
		if probe.method == "POST" {
			body = strings.NewReader("{}")
		}
		req, err := http.NewRequest(probe.method, "http://127.0.0.1:"+port+probe.path, body)
		if err != nil {
			return err
		}
		if probe.header != "" {
			req.Header.Set(probe.header, probe.value)
		}
		res, err := local.Do(req)
		if err != nil {
			return err
		}
		b, err := io.ReadAll(io.LimitReader(res.Body, 513))
		res.Body.Close()
		if err != nil || res.StatusCode != probe.want {
			return fmt.Errorf("unexpected response on %s", probe.path)
		}
		if probe.path == "/eve/v1/health" {
			var health struct {
				OK      bool
				Runtime string
			}
			if json.Unmarshal(b, &health) != nil || !health.OK || health.Runtime != "iva-core" {
				return errors.New("unexpected health response")
			}
		}
	}
	return nil
}

// Run the built entrypoint with no credentials, model, schedules or poller.
// Generate both transport secrets in memory and never copy the caller's env.
func shadow(root string) error {
	if _, err := os.Lstat(filepath.Join(root, ".env")); !errors.Is(err, os.ErrNotExist) {
		return errors.New("use a clean release without dotenv")
	}
	tmp, err := os.MkdirTemp("", "hilbert-shadow-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for _, d := range []string{"data", "vault", "home"} {
		if err := os.Mkdir(filepath.Join(tmp, d), 0700); err != nil {
			return err
		}
	}
	secret, auth := rand.Text()+rand.Text(), rand.Text()+rand.Text()
	child := exec.Command("node", "--import", "./scripts/deploy/shadow-runtime.mjs", ".output/server/index.mjs")
	child.Dir = root
	child.Env = []string{
		"HOME=" + tmp + "/home", "TMPDIR=" + tmp, "PATH=/usr/bin:/usr/local/bin",
		"ASSISTANT_DATA_DIR=" + tmp + "/data", "ASSISTANT_VAULT_DIR=" + tmp + "/vault",
		"IVA_ROOT=" + root, "HOST=127.0.0.1", "PORT=0", "IVA_PORT=0", "IVA_STATS=off",
		"IVA_LANDLOCK_SANDBOX=1", "HILBERT_ENABLED=1", "IVA_HEALTH_PROBE=1",
		"MODEL_PROVIDER=antigravity", "ENABLE_SECOND_BRAIN=1", "OWNER_USER_ID=11",
		"TELEGRAM_ALLOWED_USER_IDS=11", "TELEGRAM_WEBHOOK_SECRET_TOKEN=" + secret, "ASSISTANT_BEARER=" + auth,
	}
	out, err := child.StdoutPipe()
	if err != nil {
		return err
	}
	if err = child.Start(); err != nil {
		return err
	}
	kill := func() { child.Process.Kill() }
	bind := time.AfterFunc(45*time.Second, kill)
	listening := regexp.MustCompile(`^\[iva-core\] listening on http://127\.0\.0\.1:(\d+)$`)
	check := errors.New("shadow failed to bind a private ephemeral listener")
	scanner := bufio.NewScanner(out)
	for scanner.Scan() {
		if m := listening.FindStringSubmatch(scanner.Text()); m != nil {
			bind.Stop()
			check = verifyAPI(m[1], secret, auth)
			break
		}
	}
	bind.Stop()
	child.Process.Signal(syscall.SIGTERM)
	stop := time.AfterFunc(10*time.Second, kill)
	defer stop.Stop()
	if err = child.Wait(); check != nil {
		return check
	}
	if err != nil {
		return fmt.Errorf("unclean shutdown: %w", err)
	}
	fmt.Println("Shadow passed. Persona, tools, index, health, session, broker, webhook and shutdown verified.")
	return nil
}
