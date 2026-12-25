package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// The 7 hardware chains: a bundled Python node (node/ next to the app) that syncs and checks them.
const (
	nodeAPIPort  = 17871 // read-only, loopback, needs the key
	nodeSyncPort = 17872 // loopback; other computers come in through nodeOpenPort at the shared upload speed
	nodeOpenPort = 17873
	defaultPeer  = "https://genesis-p2p.wattxchange.app"
)

func nodeDir() string {
	if d := os.Getenv("GH0ST_HOST_NODE"); d != "" {
		return d
	}
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if r, err := filepath.EvalSymlinks(exe); err == nil {
		exe = r
	}
	return filepath.Join(filepath.Dir(exe), "node")
}

func nodePython() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(nodeDir(), "python", "python.exe")
	}
	return filepath.Join(nodeDir(), "python", "bin", "python3")
}

func (h *Host) nodeInstalled() bool { _, err := os.Stat(nodePython()); return err == nil }

func chainsDir() string { return filepath.Join(dataDir(), "chains-node") }

func (h *Host) StartNode() error {
	if !h.nodeInstalled() {
		return errors.New("the chain node is missing: keep the node folder next to the app")
	}
	if h.group.running("chain node") {
		return nil
	}
	if h.storageLeft() < 200e6 {
		return errors.New("the storage share is full: raise it, or remove models")
	}
	for _, p := range []int{nodeAPIPort, nodeSyncPort} {
		if portBusy(p) {
			return fmt.Errorf("port %d is used by another program", p)
		}
	}
	if err := os.MkdirAll(chainsDir(), 0o700); err != nil {
		return err
	}
	peers := strings.Join(h.cfg.Node.Peers, ",")
	if peers == "" {
		peers = defaultPeer
	}
	env := []string{
		"PYTHONPATH=" + filepath.Join(nodeDir(), "app"), "PYTHONUNBUFFERED=1", "PYTHONDONTWRITEBYTECODE=1", "PYTHONUTF8=1",
		"GENESIS_HOME=" + chainsDir(), "GENESIS_NODE_KEY=" + h.nodeKey, "GENESIS_NODE_LISTEN=127.0.0.1:" + fmt.Sprint(nodeAPIPort),
		"GENESIS_P2P_LISTEN=127.0.0.1:" + fmt.Sprint(nodeSyncPort), "GENESIS_P2P_OPEN=0",
		// Some records were checked by the network's own mining pool and can't be recomputed, so the first
		// peer (the network's node by default) is believed about those. Everything else is checked here.
		"GENESIS_PEERS=" + peers, "GENESIS_TRUSTED_PEERS=" + strings.Split(peers, ",")[0],
	}
	if _, err := h.group.Start("chain node", h.limits(), nodeDir(), env, filepath.Join(configDir(), "chain-node.log"), nodePython(), "-m", "genesis.light_node"); err != nil {
		return err
	}
	h.logf("ok", "Chain node started")
	return h.openNode()
}

// openNode lets other computers copy the chains from this one, if the owner turned that on.
func (h *Host) openNode() error {
	h.closeNode()
	if !h.cfg.Node.Open {
		return nil
	}
	l, err := net.Listen("tcp", fmt.Sprintf(":%d", nodeOpenPort))
	if err != nil {
		return fmt.Errorf("could not open port %d for other computers: %v", nodeOpenPort, err)
	}
	u, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", nodeSyncPort))
	proxy := httputil.NewSingleHostReverseProxy(u)
	srv := &http.Server{ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/p2p/") {
			http.NotFound(w, r)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1<<16)
		proxy.ServeHTTP(w, r)
	})}
	h.mu.Lock()
	h.openSrv = srv
	h.mu.Unlock()
	go srv.Serve(slowListener{l, h.upload})
	return nil
}

func (h *Host) closeNode() {
	h.mu.Lock()
	srv := h.openSrv
	h.openSrv = nil
	h.mu.Unlock()
	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if srv.Shutdown(ctx) != nil {
			srv.Close()
		}
	}
}

func (h *Host) StopNode() { h.closeNode(); h.group.stop("chain node") }

// readNode refreshes what the dashboard shows about the chains.
func (h *Host) readNode() {
	if !h.group.running("chain node") {
		h.mu.Lock()
		h.nodeInfo = nil
		h.mu.Unlock()
		return
	}
	req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/status", nodeAPIPort), nil)
	req.Header.Set("X-Node-Key", h.nodeKey)
	r, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return
	}
	defer r.Body.Close()
	var v json.RawMessage
	if r.StatusCode == 200 && json.NewDecoder(r.Body).Decode(&v) == nil {
		h.mu.Lock()
		h.nodeInfo = v
		h.mu.Unlock()
	}
}
