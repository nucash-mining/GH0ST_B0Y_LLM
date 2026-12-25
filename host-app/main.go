// GH0ST_B0Y Host: share this computer's GPU/CPU with the GH0ST_B0Y EV-LLM network and see
// what it earns. One binary for Linux and Windows; the dashboard opens as an app window
// (Edge, Chrome, Chromium or Brave in app mode, or the default browser).
package main

import (
	"bufio"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var appLog = log.New(os.Stderr, "", log.LstdFlags)

func main() {
	if len(os.Args) > 3 && os.Args[1] == "--keep" { // see group_linux.go
		os.Exit(keepMain(os.Args[2], os.Args[3:]))
	}
	if len(os.Args) == 2 && os.Args[1] == "--throttle" { // see limits.go
		signal.Ignore(os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		lines := make(chan string)
		go func() {
			for s := bufio.NewScanner(os.Stdin); s.Scan(); {
				lines <- s.Text()
			}
			close(lines)
		}()
		throttleMain(lines)
		return
	}
	background := flag.Bool("background", false, "start without opening the dashboard window (used at login)")
	headless := flag.Bool("headless", false, "no window; log to the terminal (servers). Implies sharing if a token is set")
	token := flag.String("token", "", "agent token from the website's Contribute page (saved for next time)")
	api := flag.String("api", "", "oracle API base URL (default "+defaultAPI+")")
	port := flag.Int("port", 0, fmt.Sprintf("dashboard port on 127.0.0.1 (default %d)", defaultPort))
	version := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *version {
		fmt.Println("gh0st-host", appVersion)
		return
	}

	cfg := loadConfig()
	_ = os.MkdirAll(configDir(), 0o700)
	setupLog(*headless)
	if *token != "" {
		cfg.Token = strings.TrimSpace(*token)
	}
	if *api != "" {
		cfg.API = strings.TrimRight(*api, "/")
	}
	if *port > 0 {
		cfg.Port = *port
	}
	if *token != "" || *api != "" || *port > 0 {
		if err := cfg.save(); err != nil {
			appLog.Printf("could not save settings: %v", err)
		}
	}

	srv := &Server{key: loadOrCreateKey(), port: cfg.Port, quit: make(chan struct{})}
	l, err := srv.Listen()
	if err != nil {
		// Already running? Then just show its window.
		if alreadyRunning(cfg.Port) {
			if !*headless && !*background {
				openApp(srv.dashboardURL())
			}
			return
		}
		appLog.Fatalf("cannot listen on 127.0.0.1:%d: %v", cfg.Port, err)
	}

	host := NewHost(cfg)
	srv.host = host
	host.power.Start()
	host.Refresh()
	go host.Background()
	go func() {
		if err := srv.Serve(l); err != nil && err != http.ErrServerClosed {
			appLog.Printf("dashboard server: %v", err)
		}
	}()
	host.logf("info", "GH0ST_B0Y Host %s on %s/%s. Dashboard: http://127.0.0.1:%d", appVersion, host.hw.OS, host.hw.Arch, cfg.Port)

	if (cfg.Sharing || *headless) && strings.TrimSpace(cfg.Token) != "" {
		go func() {
			if err := host.Start(); err != nil {
				host.logf("error", "Could not start sharing: %v", err)
			}
		}()
	} else if *headless {
		appLog.Fatalf("no agent token: run once with --token YOUR_TOKEN (from %s/contribute)", defaultSite)
	}
	if !*headless && !*background {
		go func() { time.Sleep(400 * time.Millisecond); openApp(srv.dashboardURL()) }()
	}
	go func() {
		for {
			host.RefreshMe(false)
			time.Sleep(2 * time.Minute)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	select {
	case <-sig:
	case <-srv.quit:
	}
	host.logf("info", "Quitting")
	host.Close()
	host.power.Stop()
}

func alreadyRunning(port int) bool {
	c := &http.Client{Timeout: 2 * time.Second}
	r, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d/ping", port))
	if err != nil {
		return false
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(r.Body, 64))
	return string(b) == "gh0st-host"
}

// setupLog writes to host.log in the app folder (a Windows GUI app has no console), and to the
// terminal too when there is one.
func setupLog(headless bool) {
	p := filepath.Join(configDir(), "host.log")
	if st, err := os.Stat(p); err == nil && st.Size() > 5<<20 {
		_ = os.Rename(p, p+".1")
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	if headless || hasConsole() {
		appLog.SetOutput(io.MultiWriter(os.Stderr, f))
	} else {
		appLog.SetOutput(f)
	}
}
