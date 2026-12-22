package client

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	PersonalEndpoint = "https://pages.gabrielmalek.com"
	WhagonsEndpoint  = "https://pageup.whagons.com"
)

// ActiveEndpoint maps only the retired built-in origin. Other custom
// endpoints keep their existing routing and signing boundaries.
func ActiveEndpoint(endpoint string) string {
	if SameEndpoint(endpoint, PersonalEndpoint) {
		return WhagonsEndpoint
	}
	return strings.TrimRight(endpoint, "/")
}

type Profile string

func ParseProfile(name string) (Profile, error) {
	profile := Profile(name)
	if profile.Endpoint() == "" {
		return "", fmt.Errorf("unknown profile %q (choose personal or whagons)", name)
	}
	return profile, nil
}

func (profile Profile) Endpoint() string {
	switch profile {
	case "personal":
		return PersonalEndpoint
	case "whagons":
		return WhagonsEndpoint
	default:
		return ""
	}
}

func SameEndpoint(a, b string) bool {
	return strings.EqualFold(strings.TrimRight(strings.TrimSpace(a), "/"), strings.TrimRight(strings.TrimSpace(b), "/"))
}

func LegacyConfigPath(executable string) (string, error) {
	if path := strings.TrimSpace(os.Getenv("PAGEUP_CONFIG")); path != "" {
		return path, nil
	}
	if !WhagonsExecutable(executable) {
		return DefaultConfigPath()
	}
	return userConfigPath("pageup-whagons", "config.json")
}

func WhagonsExecutable(executable string) bool {
	return strings.TrimSuffix(strings.ToLower(filepath.Base(executable)), ".exe") == "pageup-whagons"
}

func userConfigPath(parts ...string) (string, error) {
	directory, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(append([]string{directory}, parts...)...), nil
}

// ProfileConfig finds an existing credential for the profile, or returns the
// path where a new credential may be created and an os.ErrNotExist error.
// Named profiles use disk credentials exclusively and bind them to one origin.
func (profile Profile) Config() (Config, string, error) {
	path, err := userConfigPath("pageup", "profiles", string(profile)+".json")
	if err != nil {
		return Config{}, "", err
	}
	config, err := loadConfig(path, false)
	if !errors.Is(err, os.ErrNotExist) {
		if err == nil && !SameEndpoint(config.Endpoint, profile.Endpoint()) {
			err = fmt.Errorf("credentials at %s must belong to %s", path, profile.Endpoint())
		}
		return config, path, err
	}

	// The original plain executable may have been configured for either service.
	for _, dir := range profile.legacyDirectories() {
		legacy, err := userConfigPath(dir, "config.json")
		if err != nil {
			return Config{}, "", err
		}
		config, err := loadConfig(legacy, false)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return Config{}, legacy, err
		}
		if err == nil && SameEndpoint(config.Endpoint, profile.Endpoint()) {
			return config, legacy, nil
		}
	}
	return Config{}, path, fmt.Errorf("no %s credentials at %s; run 'pageup --profile %s init': %w", profile, path, profile, os.ErrNotExist)
}

func (profile Profile) legacyDirectories() []string {
	if profile == "whagons" {
		return []string{"pageup-whagons", "pageup"}
	}
	return []string{"pageup"}
}

func DefaultProfile() (Profile, error) {
	path, err := userConfigPath("pageup", "default-profile")
	if err != nil {
		return "", err
	}
	value, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return ParseProfile(strings.TrimSpace(string(value)))
}

func SetDefaultProfile(name string) error {
	path, err := userConfigPath("pageup", "default-profile")
	if err != nil {
		return err
	}
	if name == "auto" {
		if err := os.Remove(path); !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	profile, err := ParseProfile(name)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".default-profile-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, writeErr := fmt.Fprintln(file, profile)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}
