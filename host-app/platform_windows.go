//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func hasConsole() bool { return false } // built as a GUI app: logs go to host.log

// openApp shows the dashboard in an Edge (or Chrome/Brave) app window, else the default browser.
func openApp(url string) {
	pf, pf86, local := os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")
	for _, p := range []string{
		filepath.Join(pf86, `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(pf, `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(pf, `Google\Chrome\Application\chrome.exe`),
		filepath.Join(local, `Google\Chrome\Application\chrome.exe`),
		filepath.Join(pf, `BraveSoftware\Brave-Browser\Application\brave.exe`),
		filepath.Join(local, `BraveSoftware\Brave-Browser\Application\brave.exe`),
	} {
		if _, err := os.Stat(p); err == nil {
			if exec.Command(p, "--app="+url, "--window-size=1180,860").Start() == nil {
				return
			}
		}
	}
	openBrowser(url)
}

func openBrowser(url string) {
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	hideWindow(cmd)
	_ = cmd.Start()
}

const runKey = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`

func autostartEnabled() bool {
	out, err := run("reg", "query", runKey, "/v", "GH0STB0YHost")
	return err == nil && strings.Contains(out, "GH0STB0YHost")
}

// setAutostart adds or removes a per-user Run entry: the app starts in the background at sign-in.
func setAutostart(on bool) error {
	if !on {
		if !autostartEnabled() {
			return nil
		}
		_, err := run("reg", "delete", runKey, "/v", "GH0STB0YHost", "/f")
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	_, err = run("reg", "add", runKey, "/v", "GH0STB0YHost", "/t", "REG_SZ", "/d", `"`+exe+`" --background`, "/f")
	return err
}
