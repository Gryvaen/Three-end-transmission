package config

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultPort = 8787

	// DefaultMaxUploadMB is the default per-file upload limit, kept generous for
	// LAN transfers.
	DefaultMaxUploadMB = 500
	// MaxUploadCapMB caps what the environment variable may set, so a typo
	// cannot let uploads fill the disk.
	MaxUploadCapMB = 4096
)

// MaxUploadBytes returns the maximum size of a single upload in bytes, from
// LANROOM_MAX_UPLOAD_MB (for example, 1024 means 1 GiB).
func MaxUploadBytes() int64 {
	mb := DefaultMaxUploadMB
	if raw := strings.TrimSpace(os.Getenv("LANROOM_MAX_UPLOAD_MB")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			mb = n
		}
	}
	if mb > MaxUploadCapMB {
		mb = MaxUploadCapMB
	}
	return int64(mb) << 20
}

// MaxUploadMB returns MaxUploadBytes in MiB, for the API and logs.
func MaxUploadMB() int {
	return int(MaxUploadBytes() >> 20)
}

const (
	// DefaultRetention is how long message history and uploaded files are kept
	// by default.
	DefaultRetention = time.Hour
	minRetention     = time.Minute
)

// Retention returns how long messages and files are kept, from
// LANROOM_RETENTION in Go duration syntax (for example, 30m or 24h).
func Retention() time.Duration {
	raw := strings.TrimSpace(os.Getenv("LANROOM_RETENTION"))
	if raw == "" {
		return DefaultRetention
	}
	d, err := time.ParseDuration(raw)
	if err != nil || d <= 0 {
		return DefaultRetention
	}
	if d < minRetention {
		return minRetention
	}
	return d
}

// PIN returns the room PIN (LANROOM_PIN). Empty means no PIN is required.
func PIN() string {
	return strings.TrimSpace(os.Getenv("LANROOM_PIN"))
}

// PublicURL returns the public address (LANROOM_PUBLIC_URL), for example
// https://drop.example.com. Empty means LAN mode; when set, the join URL and
// QR code use it.
func PublicURL() (string, error) {
	return ParsePublicURL(os.Getenv("LANROOM_PUBLIC_URL"))
}

// ParsePublicURL validates a public address: it must be an http or https URL
// with a host and no path (serving under a sub-path is not supported).
func ParsePublicURL(raw string) (string, error) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("LANROOM_PUBLIC_URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("LANROOM_PUBLIC_URL must start with http:// or https://, got %q", raw)
	}
	if u.Host == "" {
		return "", fmt.Errorf("LANROOM_PUBLIC_URL has no host: %q", raw)
	}
	if u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("LANROOM_PUBLIC_URL must not contain a path, query or fragment: %q", raw)
	}
	return u.Scheme + "://" + u.Host, nil
}

// ListenAddr returns the listen address (LANROOM_LISTEN), or port on all
// interfaces when unset. Behind Nginx, set it to 127.0.0.1:8787 so only the
// proxy can connect.
func ListenAddr(port int) string {
	if addr := strings.TrimSpace(os.Getenv("LANROOM_LISTEN")); addr != "" {
		return addr
	}
	return fmt.Sprintf(":%d", port)
}

// TrustedProxies returns the trusted reverse proxies (LANROOM_TRUSTED_PROXIES,
// IPs or CIDRs separated by commas or spaces). X-Forwarded-For, X-Real-IP and
// X-Forwarded-Proto are read only from requests coming from these addresses.
func TrustedProxies() ([]*net.IPNet, error) {
	return ParseTrustedProxies(os.Getenv("LANROOM_TRUSTED_PROXIES"))
}

func ParseTrustedProxies(raw string) ([]*net.IPNet, error) {
	fields := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == ' ' || r == ';'
	})
	nets := make([]*net.IPNet, 0, len(fields))
	for _, f := range fields {
		if !strings.Contains(f, "/") {
			ip := net.ParseIP(f)
			if ip == nil {
				return nil, fmt.Errorf("LANROOM_TRUSTED_PROXIES: invalid IP %q", f)
			}
			bits := 128
			if ip.To4() != nil {
				ip, bits = ip.To4(), 32
			}
			nets = append(nets, &net.IPNet{IP: ip, Mask: net.CIDRMask(bits, bits)})
			continue
		}
		_, n, err := net.ParseCIDR(f)
		if err != nil {
			return nil, fmt.Errorf("LANROOM_TRUSTED_PROXIES: invalid CIDR %q", f)
		}
		nets = append(nets, n)
	}
	return nets, nil
}
