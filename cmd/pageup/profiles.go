package main

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/Whagons-International/whagons-drive/internal/client"
)

type invocation struct {
	executable string
	profile    client.Profile
}

func parseInvocation(executable string, args []string) (invocation, []string, error) {
	command := invocation{executable: executable}
	if len(args) == 0 {
		return command, args, nil
	}
	var name string
	switch {
	case args[0] == "--profile":
		if len(args) == 1 {
			return command, nil, errors.New("--profile requires personal or whagons")
		}
		name, args = args[1], args[2:]
	case strings.HasPrefix(args[0], "--profile="):
		name, args = strings.TrimPrefix(args[0], "--profile="), args[1:]
	default:
		return command, args, nil
	}
	profile, err := client.ParseProfile(name)
	command.profile = profile
	return command, args, err
}

func (command invocation) selectedProfile() (client.Profile, error) {
	if command.profile != "" {
		return command.profile, nil
	}
	if !client.WhagonsExecutable(command.executable) && !legacyEnvironment() {
		return client.DefaultProfile()
	}
	return "", nil
}

func legacyEnvironment() bool {
	for _, name := range []string{"PAGEUP_CONFIG", "PAGEUP_ENDPOINT", "PAGEUP_PRIVATE_KEY", "PAGEUP_DEVICE_NAME"} {
		if strings.TrimSpace(os.Getenv(name)) != "" {
			return true
		}
	}
	return false
}

func (command invocation) loadConfig(target string) (client.Config, error) {
	profile, err := command.selectedProfile()
	if err != nil {
		return client.Config{}, err
	}
	if profile != "" {
		config, _, err := profile.Config()
		return config, err
	}

	path, err := client.LegacyConfigPath(command.executable)
	if err != nil {
		return client.Config{}, err
	}
	config, configErr := client.LoadConfig(path)
	if target == "" || client.WhagonsExecutable(command.executable) || legacyEnvironment() {
		return config, configErr
	}
	targetURL, err := url.Parse(strings.TrimSpace(target))
	if err != nil || targetURL.User != nil {
		return config, configErr
	}
	// A historical link no longer implies a separate account. Keep the active
	// Whagons credential when it can serve the target.
	origin := targetURL.Scheme + "://" + targetURL.Host
	if configErr == nil && client.SameEndpoint(client.ActiveEndpoint(config.Endpoint), client.ActiveEndpoint(origin)) {
		return config, nil
	}
	if !client.SameEndpoint(client.ActiveEndpoint(origin), client.WhagonsEndpoint) {
		return config, configErr
	}
	for _, candidate := range []client.Profile{"whagons", "personal"} {
		saved, _, err := candidate.Config()
		if !errors.Is(err, os.ErrNotExist) {
			return saved, err
		}
	}
	return config, configErr
}

func (command invocation) setupEndpoint() string {
	if client.WhagonsExecutable(command.executable) {
		return client.WhagonsEndpoint
	}
	return client.DefaultEndpoint
}

func (command invocation) setupConfig(profile client.Profile, endpoint string) (client.Config, string, string, error) {
	if profile == "" {
		if endpoint == "" {
			endpoint = command.setupEndpoint()
		}
		path, err := client.LegacyConfigPath(command.executable)
		return client.Config{}, path, endpoint, err
	}
	if endpoint != "" && !client.SameEndpoint(endpoint, profile.Endpoint()) {
		return client.Config{}, "", "", fmt.Errorf("profile %s requires endpoint %s", profile, profile.Endpoint())
	}
	config, path, err := profile.Config()
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	return config, path, profile.Endpoint(), err
}

func runProfile(args []string) error {
	if len(args) == 0 || args[0] != "default" || len(args) > 2 {
		return errors.New("usage: pageup profile default [personal|whagons|auto]")
	}
	if len(args) == 2 {
		return client.SetDefaultProfile(args[1])
	}
	profile, err := client.DefaultProfile()
	if err != nil {
		return err
	}
	if profile == "" {
		fmt.Println("auto")
	} else {
		fmt.Println(profile)
	}
	return nil
}
