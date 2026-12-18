package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const version = "0.1.0"

type config struct {
	addr           string
	workdir        string
	tokenFile      string
	token          string
	timeout        time.Duration
	maxOutput      int
	allowDangerous bool
}

type executeRequest struct {
	Command        string `json:"command"`
	TimeoutMS      int    `json:"timeout_ms,omitempty"`
	AllowDangerous bool   `json:"allow_dangerous,omitempty"`
}

type executeResponse struct {
	ExitCode   int    `json:"exit_code"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	TimedOut   bool   `json:"timed_out"`
	Canceled   bool   `json:"canceled,omitempty"`
	Truncated  bool   `json:"truncated"`
	DurationMS int64  `json:"duration_ms"`
	Command    string `json:"command,omitempty"`
}

type errorResponse struct {
	Error string `json:"error"`
	Code  string `json:"code,omitempty"`
}

type dangerousRule struct {
	name string
	re   *regexp.Regexp
}

// Best-effort guard rails. Not a sandbox: the real boundary is the dedicated
// work directory plus explicit user confirmation in the browser extension.
var dangerousRules = []dangerousRule{
	{"rm recursive/force", regexp.MustCompile(`(?i)\brm\s+(-[a-z]*[rf][a-z]*\s+)+`)},
	{"privilege escalation", regexp.MustCompile(`(?i)\b(sudo|doas)\b|\bsu\s+(-|\w)`)},
	{"filesystem format", regexp.MustCompile(`(?i)\bmkfs(\.\w+)?\b|\bwipefs\b|\bmkswap\b|\bfdisk\b|\bparted\b`)},
	{"raw disk write", regexp.MustCompile(`(?i)\bdd\s+.*\bof=/dev/|>\s*/dev/(sd|nvme|mmcblk|hd|vd)`)},
	{"shutdown/reboot", regexp.MustCompile(`(?i)\b(shutdown|reboot|poweroff|halt)\b`)},
	{"service manipulation", regexp.MustCompile(`(?i)\bsystemctl\s+(poweroff|reboot|halt|stop|disable|mask)\b`)},
	{"recursive permission/owner change", regexp.MustCompile(`(?i)\b(chmod|chown|chgrp)\s+(-[a-z]*R[a-z]*\s+|-[a-z]*\s+-[a-z]*R)`)},
	{"pipe to shell", regexp.MustCompile(`(?i)\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(\w*sh|python3?|perl|ruby|node)\b`)},
	{"fork bomb", regexp.MustCompile(`:\s*\(\s*\)\s*\{.*\}\s*;\s*:`)},
	{"shred/secure delete", regexp.MustCompile(`(?i)\b(shred|srm)\b`)},
	{"account manipulation", regexp.MustCompile(`(?i)\b(userdel|groupdel|usermod|passwd|chpasswd)\b`)},
	{"kill init", regexp.MustCompile(`(?i)\bkill\s+(-9\s+|-KILL\s+)?1\b|\bkillall5\b`)},
	{"force push", regexp.MustCompile(`(?i)\bgit\s+push\b[^\n]*(\s--force(-with-lease)?\b|\s-f\b)`)},
	{"crontab wipe", regexp.MustCompile(`(?i)\bcrontab\s+-r\b`)},
}

func matchDangerous(command string) string {
	for _, r := range dangerousRules {
		if r.re.MatchString(command) {
			return r.name
		}
	}
	return ""
}

type cappedBuffer struct {
	buf       []byte
	limit     int
	truncated bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if len(c.buf) >= c.limit {
		c.truncated = true
		return len(p), nil
	}
	remain := c.limit - len(c.buf)
	if len(p) > remain {
		c.buf = append(c.buf, p[:remain]...)
		c.truncated = true
		return len(p), nil
	}
	c.buf = append(c.buf, p...)
	return len(p), nil
}

func (c *cappedBuffer) String() string {
	s := string(c.buf)
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "\uFFFD")
	}
	if c.truncated {
		s += "\n...[output truncated]"
	}
	return s
}

func runCommand(ctx context.Context, workdir string, command string, timeout time.Duration, maxOutput int) executeResponse {
	start := time.Now()
	resp := executeResponse{Command: command}

	cmd := exec.Command("bash", "-lc", command)
	cmd.Dir = workdir
	cmd.Env = append(os.Environ(), "FREEDS_BRIDGE=1", "PWD="+workdir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdout := &cappedBuffer{limit: maxOutput}
	stderr := &cappedBuffer{limit: maxOutput}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		resp.ExitCode = 127
		resp.Stderr = "failed to start command: " + err.Error()
		resp.DurationMS = time.Since(start).Milliseconds()
		return resp
	}

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	// timeout <= 0 means no timeout; still cancellable via request context.
	var timerC <-chan time.Time
	if timeout > 0 {
		timer := time.NewTimer(timeout)
		defer timer.Stop()
		timerC = timer.C
	}

	var waitErr error
	killGroup := func() {
		// Kill the whole process group so background children do not linger.
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		select {
		case waitErr = <-done:
		case <-time.After(2 * time.Second):
		}
	}

	select {
	case waitErr = <-done:
	case <-timerC:
		resp.TimedOut = true
		killGroup()
	case <-ctx.Done():
		// Client aborted the request (e.g. extension Stop button) or server is
		// shutting down: terminate the running command instead of leaking it.
		resp.Canceled = true
		killGroup()
	}

	resp.Stdout = stdout.String()
	resp.Stderr = stderr.String()
	resp.Truncated = stdout.truncated || stderr.truncated
	resp.DurationMS = time.Since(start).Milliseconds()

	if resp.TimedOut {
		resp.ExitCode = 124
	} else if resp.Canceled {
		resp.ExitCode = 130
	} else if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			resp.ExitCode = exitErr.ExitCode()
		} else {
			resp.ExitCode = 1
			resp.Stderr = strings.TrimSpace(resp.Stderr + "\n" + waitErr.Error())
			resp.Stderr = strings.TrimSpace(resp.Stderr)
		}
	}
	return resp
}

func resolveToken(cfg *config) error {
	if cfg.token != "" {
		return nil
	}
	if data, err := os.ReadFile(cfg.tokenFile); err == nil {
		if tok := strings.TrimSpace(string(data)); tok != "" {
			cfg.token = tok
			return nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Errorf("generate token: %w", err)
	}
	cfg.token = hex.EncodeToString(buf)
	if err := os.MkdirAll(filepath.Dir(cfg.tokenFile), 0o700); err != nil {
		return fmt.Errorf("create token dir: %w", err)
	}
	if err := os.WriteFile(cfg.tokenFile, []byte(cfg.token+"\n"), 0o600); err != nil {
		return fmt.Errorf("write token file: %w", err)
	}
	return nil
}

func defaultTokenFile() string {
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "freeds-bridge", "token")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "freeds-bridge", "token")
}

func defaultWorkdir() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "freeds-bridge-workspace")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func authorized(r *http.Request, token string) bool {
	got := r.Header.Get("X-Bridge-Token")
	if got == "" {
		if h := r.Header.Get("Authorization"); strings.HasPrefix(strings.ToLower(h), "bearer ") {
			got = strings.TrimSpace(h[7:])
		}
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1
}

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token, Authorization")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	var cfg config
	flag.StringVar(&cfg.addr, "addr", "127.0.0.1:8765", "listen address (keep it on loopback)")
	flag.StringVar(&cfg.workdir, "workdir", defaultWorkdir(), "working directory for executed commands")
	flag.StringVar(&cfg.tokenFile, "token-file", defaultTokenFile(), "file where the auth token is stored")
	flag.StringVar(&cfg.token, "token", os.Getenv("FREEDS_BRIDGE_TOKEN"), "auth token (defaults to token file / generated)")
	flag.DurationVar(&cfg.timeout, "timeout", 10*time.Minute, "default command timeout (0 disables timeout)")
	flag.IntVar(&cfg.maxOutput, "max-output", 64*1024, "max captured bytes per stream")
	flag.BoolVar(&cfg.allowDangerous, "allow-dangerous", false, "disable the dangerous-command confirmation requirement")
	flag.Parse()

	if err := os.MkdirAll(cfg.workdir, 0o755); err != nil {
		log.Fatalf("create workdir: %v", err)
	}
	absWorkdir, err := filepath.Abs(cfg.workdir)
	if err != nil {
		log.Fatalf("resolve workdir: %v", err)
	}
	cfg.workdir = absWorkdir

	if err := resolveToken(&cfg); err != nil {
		log.Fatalf("token: %v", err)
	}

	handler := http.NewServeMux()
	handler.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, errorResponse{Error: "method not allowed"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": version})
	})
	handler.HandleFunc("/execute", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, errorResponse{Error: "method not allowed"})
			return
		}
		if !authorized(r, cfg.token) {
			writeJSON(w, http.StatusUnauthorized, errorResponse{Error: "invalid or missing bridge token", Code: "unauthorized"})
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 64*1024+1))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, errorResponse{Error: "failed to read body"})
			return
		}
		if len(body) > 64*1024 {
			writeJSON(w, http.StatusRequestEntityTooLarge, errorResponse{Error: "request body too large"})
			return
		}
		var req executeRequest
		if err := json.Unmarshal(body, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, errorResponse{Error: "invalid json"})
			return
		}
		req.Command = strings.TrimSpace(req.Command)
		if req.Command == "" {
			writeJSON(w, http.StatusBadRequest, errorResponse{Error: "command is required"})
			return
		}
		if len(req.Command) > 10000 {
			writeJSON(w, http.StatusBadRequest, errorResponse{Error: "command too long"})
			return
		}

		if reason := matchDangerous(req.Command); reason != "" && !req.AllowDangerous && !cfg.allowDangerous {
			log.Printf("[DENY] dangerous command (%s): %.120q", reason, req.Command)
			writeJSON(w, http.StatusForbidden, errorResponse{
				Error: fmt.Sprintf("dangerous command requires explicit confirmation (%s)", reason),
				Code:  "dangerous_command",
			})
			return
		}

		timeout := cfg.timeout
		if req.TimeoutMS > 0 {
			timeout = time.Duration(req.TimeoutMS) * time.Millisecond
			if timeout < time.Second {
				timeout = time.Second
			}
			if timeout > time.Hour {
				timeout = time.Hour
			}
		}

		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		resp := runCommand(ctx, cfg.workdir, req.Command, timeout, cfg.maxOutput)
		resp.Command = ""
		log.Printf("[EXEC] exit=%d %dms timeout=%v canceled=%v cmd=%.120q", resp.ExitCode, resp.DurationMS, resp.TimedOut, resp.Canceled, req.Command)
		writeJSON(w, http.StatusOK, resp)
	})

	srv := &http.Server{
		Addr:              cfg.addr,
		Handler:           withCORS(handler),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		<-sig
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()

	log.Printf("freeds bridge %s listening on http://%s", version, cfg.addr)
	log.Printf("workdir: %s", cfg.workdir)
	log.Printf("token file: %s", cfg.tokenFile)
	if cfg.token != "" && os.Getenv("FREEDS_BRIDGE_TOKEN") == "" {
		log.Printf("token: %s", cfg.token)
	}
	log.Printf("paste the token into the browser extension popup")
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server error: %v", err)
	}
}
