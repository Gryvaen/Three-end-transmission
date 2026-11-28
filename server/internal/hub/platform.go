package hub

import "strings"

// ParsePlatform infers the client platform from an explicit parameter or the
// User-Agent.
func ParsePlatform(explicit, userAgent string) Platform {
	if explicit != "" {
		return Platform(strings.ToLower(explicit))
	}
	ua := strings.ToLower(userAgent)
	switch {
	case strings.Contains(ua, "android"):
		return PlatformAndroid
	case strings.Contains(ua, "iphone"), strings.Contains(ua, "ipad"), strings.Contains(ua, "ipod"):
		return PlatformIOS
	case strings.Contains(ua, "windows"):
		return PlatformWindows
	case strings.Contains(ua, "mac os"), strings.Contains(ua, "macintosh"):
		return PlatformMacOS
	case strings.Contains(ua, "linux"):
		return PlatformLinux
	default:
		return PlatformUnknown
	}
}
