//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

func hasConsole() bool {
	fi, err := os.Stderr.Stat()
	return err == nil && fi.Mode()&os.ModeCharDevice != 0
}

// openApp shows the dashboard in an app-mode window of a Chromium browser if there is one,
// else in the default browser.
func openApp(url string) {
	for _, b := range []string{"brave-browser", "brave", "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"} {
		if p, err := exec.LookPath(b); err == nil {
			if exec.Command(p, "--app="+url, "--window-size=1180,860").Start() == nil {
				return
			}
		}
	}
	openBrowser(url)
}

func openBrowser(url string) {
	_ = exec.Command("xdg-open", url).Start()
}

func autostartFile() string {
	d, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	return filepath.Join(d, "autostart", "gh0st-host.desktop")
}

func autostartEnabled() bool {
	_, err := os.Stat(autostartFile())
	return err == nil
}

// setAutostart adds or removes an XDG autostart entry: the app starts in the background at login.
func setAutostart(on bool) error {
	f := autostartFile()
	if f == "" {
		return fmt.Errorf("no config folder")
	}
	if !on {
		if err := os.Remove(f); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		return err
	}
	entry := fmt.Sprintf("[Desktop Entry]\nType=Application\nName=GH0ST_B0Y Host\nComment=Share this computer with the GH0ST_B0Y EV-LLM network\nExec=\"%s\" --background\nTerminal=false\nX-GNOME-Autostart-enabled=true\n", exe)
	return os.WriteFile(f, []byte(entry), 0o644)
}
