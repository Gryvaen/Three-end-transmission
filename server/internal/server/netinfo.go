package server

import (
	"net"
	"net/http"
	"strings"

	"three-end-transmission/internal/netutil"
)

// AdvertiseIPv4Addresses returns the LAN IPs to advertise (inside Docker,
// 172.x container networks are filtered out). Sources in priority order:
// LANROOM_ADVERTISE_IP, local interfaces, then the IP in the HTTP Host header.
// The first non-empty source wins; sources are never merged.
func AdvertiseIPv4Addresses(r *http.Request) []string {
	var host string
	if r != nil {
		host = r.Host
	}
	return pickAdvertiseIPs(netutil.EnvAdvertiseIPs(), netutil.CollectLANIPv4(), ipsFromHTTPHost(host))
}

// pickAdvertiseIPs returns the first source that is non-empty after filtering.
// Merging sources would show stale configuration next to live interfaces.
func pickAdvertiseIPs(sources ...[]string) []string {
	for _, src := range sources {
		if ips := netutil.FilterLANIPv4(src); len(ips) > 0 {
			return ips
		}
	}
	return nil
}

func ipsFromHTTPHost(host string) []string {
	host = strings.TrimSpace(host)
	if host == "" {
		return nil
	}
	h, _, err := net.SplitHostPort(host)
	if err != nil {
		h = host
	}
	h = strings.Trim(h, "[]")
	if ip := net.ParseIP(h); ip != nil {
		return []string{h}
	}
	return nil
}

// proxyTrust is the list of trusted reverse proxies (LANROOM_TRUSTED_PROXIES).
// Anyone can forge forwarding headers, so they are read only when the TCP peer
// is on the list.
type proxyTrust []*net.IPNet

func (p proxyTrust) contains(ip net.IP) bool {
	for _, n := range p {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

func peerIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return strings.TrimSpace(r.RemoteAddr)
	}
	return strings.Trim(host, "[]")
}

// fromProxy reports whether r comes directly from a trusted proxy.
func (p proxyTrust) fromProxy(r *http.Request) bool {
	ip := net.ParseIP(peerIP(r))
	return ip != nil && p.contains(ip)
}

// ClientIP returns the client IP to display.
func (p proxyTrust) ClientIP(r *http.Request) string {
	return normalizeClientIP(p.rawClientIP(r))
}

// rawClientIP returns the real client address. Without a trusted proxy it is
// the TCP peer; through a trusted proxy it is the first untrusted address in
// X-Forwarded-For, scanning from the right (the client can forge anything to
// the left of it).
func (p proxyTrust) rawClientIP(r *http.Request) string {
	peer := peerIP(r)
	if !p.fromProxy(r) {
		return peer
	}
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		hops := strings.Split(xff, ",")
		for i := len(hops) - 1; i >= 0; i-- {
			hop := strings.TrimSpace(hops[i])
			ip := net.ParseIP(hop)
			if ip == nil {
				break
			}
			if !p.contains(ip) || i == 0 {
				return hop
			}
		}
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); net.ParseIP(xri) != nil {
		return xri
	}
	return peer
}

// isHTTPS reports whether the browser sees r as HTTPS: either direct TLS, or a
// trusted proxy sending X-Forwarded-Proto: https.
func (p proxyTrust) isHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	return p.fromProxy(r) && strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https")
}

// normalizeClientIP prefers a LAN IPv4 address, so the device list does not
// show public IPv6 addresses.
func normalizeClientIP(raw string) string {
	raw = strings.TrimSpace(strings.Trim(raw, "[]"))
	if raw == "" {
		return "未知"
	}

	ip := net.ParseIP(raw)
	if ip == nil {
		return raw
	}

	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}

	if ip.IsLoopback() || isLocalInterfaceIP(ip) {
		if ips := netutil.CollectLANIPv4(); len(ips) > 0 {
			return ips[0]
		}
		if ip.IsLoopback() {
			return "127.0.0.1"
		}
	}

	return ip.String()
}

func isLocalInterfaceIP(ip net.IP) bool {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}

	for _, iface := range ifaces {
		entries, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, entry := range entries {
			var netIP net.IP
			switch v := entry.(type) {
			case *net.IPNet:
				netIP = v.IP
			case *net.IPAddr:
				netIP = v.IP
			}
			if netIP != nil && netIP.Equal(ip) {
				return true
			}
		}
	}
	return false
}
