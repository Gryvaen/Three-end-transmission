package main

import (
	"embed"
	"flag"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"three-end-transmission/internal/config"
	"three-end-transmission/internal/discovery"
	"three-end-transmission/internal/server"
)

//go:embed web/*
var webFS embed.FS

func main() {
	port := flag.Int("port", config.DefaultPort, "HTTP listen port")
	addr := flag.String("addr", "", "HTTP listen address, e.g. 127.0.0.1:8787 (overrides -port and LANROOM_LISTEN)")
	flag.Parse()

	listen := config.ListenAddr(*port)
	if *addr != "" {
		listen = *addr
	}
	if _, p, err := net.SplitHostPort(listen); err == nil {
		// The join URL shown in LAN mode needs the actual port
		if n, err := strconv.Atoi(p); err == nil {
			*port = n
		}
	}

	publicURL, err := config.PublicURL()
	if err != nil {
		slog.Error("invalid config", "err", err)
		os.Exit(1)
	}
	trusted, err := config.TrustedProxies()
	if err != nil {
		slog.Error("invalid config", "err", err)
		os.Exit(1)
	}
	pin := config.PIN()
	if publicURL != "" {
		// Without a PIN on the public internet, anyone could join the room and
		// fill the disk with uploads
		if pin == "" {
			slog.Error("LANROOM_PIN is required when LANROOM_PUBLIC_URL is set")
			os.Exit(1)
		}
		if len([]rune(pin)) < 8 {
			slog.Warn("LANROOM_PIN is short; use at least 8 characters on a public server")
		}
		if strings.HasPrefix(publicURL, "http://") {
			slog.Warn("LANROOM_PUBLIC_URL is plain http; PIN and files travel unencrypted")
		}
	}

	static, err := fs.Sub(webFS, "web")
	if err != nil {
		slog.Error("load static files failed", "err", err)
		os.Exit(1)
	}

	uploadDir := os.Getenv("LANROOM_UPLOAD_DIR")

	dataDir := os.Getenv("LANROOM_DATA_DIR")
	if dataDir == "" {
		base, e := os.UserConfigDir()
		if e != nil {
			base = "."
		}
		dataDir = filepath.Join(base, "lanroom")
	}
	serviceID, identityErr := discovery.Identity(dataDir)
	if identityErr != nil {
		slog.Warn("service identity unavailable", "err", identityErr)
	}

	srv := server.New(server.Config{
		ServiceID:      serviceID,
		Port:           *port,
		StaticFS:       http.FS(static),
		UploadDir:      uploadDir,
		PIN:            pin,
		PublicURL:      publicURL,
		TrustedProxies: trusted,
	})
	srv.StartFileCleanup()

	if publicURL == "" && serviceID != "" && os.Getenv("LANROOM_DISCOVERY") != "false" {
		discoveryPort := discovery.DefaultPort
		if value := os.Getenv("LANROOM_DISCOVERY_PORT"); value != "" {
			n, e := strconv.Atoi(value)
			if e != nil || n < 1 || n > 65535 {
				discoveryPort = -1
			} else {
				discoveryPort = n
			}
		}
		if discoveryPort < 0 {
			slog.Warn("invalid LANROOM_DISCOVERY_PORT; discovery disabled")
		} else {
			d, e := discovery.Start(net.JoinHostPort("0.0.0.0", strconv.Itoa(discoveryPort)), *port, serviceID)
			if e != nil {
				slog.Warn("UDP discovery unavailable", "err", e)
			} else {
				defer d.Close()
				slog.Info("UDP discovery started", "addr", d.Addr(), "serviceId", serviceID)
			}
		}
	}

	httpServer := &http.Server{
		Addr:    listen,
		Handler: srv.Handler(),
		// Limit only the headers; large uploads may take as long as they need
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		slog.Info("hub started", "addr", httpServer.Addr, "maxUploadMiB", config.MaxUploadMB(),
			"retention", config.Retention().String(), "pin", pin != "", "publicUrl", publicURL)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			slog.Error("server stopped", "err", err)
			os.Exit(1)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	if os.Getenv("LANROOM_EXIT_ON_STDIN_EOF") == "1" {
		go watchStdin(os.Stdin, stop)
	}
	<-stop

	_ = httpServer.Close()
}

// watchStdin requests shutdown once stdin closes. The desktop app starts the
// server with a pipe, which closes when the app crashes or is killed, so the
// server does not linger and hold the port.
func watchStdin(r io.Reader, stop chan<- os.Signal) {
	_, _ = io.Copy(io.Discard, r)
	select {
	case stop <- syscall.SIGTERM:
	default:
	}
}
