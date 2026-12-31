package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const appVersion = "2.1.0"

// Cloudflare in front of the oracle rejects default library user agents.
var userAgent = "GH0ST_B0Y-host-app/" + appVersion + " (+https://llm.wattxchange.app/docs/hosting)"

// Everything sent to the network goes through the shared upload speed.
var uploads = &Bucket{mbps: 1}
var uploadTransport = &http.Transport{Proxy: http.ProxyFromEnvironment, TLSHandshakeTimeout: 15 * time.Second, ResponseHeaderTimeout: 40 * time.Second, IdleConnTimeout: 90 * time.Second,
	DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := (&net.Dialer{Timeout: 15 * time.Second}).DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return slowConn{c, uploads}, nil
	}}

type Oracle struct {
	Base   string
	Token  string
	client *http.Client
}

func NewOracle(base, token string) *Oracle {
	return &Oracle{Base: strings.TrimRight(base, "/"), Token: token, client: &http.Client{Timeout: 5 * time.Minute, Transport: uploadTransport}}
}

func (o *Oracle) do(method, path string, body any, out any) error {
	return o.doCtx(context.Background(), method, path, body, out)
}

func (o *Oracle) doCtx(ctx context.Context, method, path string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, o.Base+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Content-Type", "application/json")
	if o.Token != "" {
		req.Header.Set("Authorization", "Bearer "+o.Token)
	}
	r, err := o.client.Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(r.Body, 8<<20))
	if r.StatusCode >= 300 {
		msg := strings.TrimSpace(string(b))
		var e struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(b, &e) == nil && e.Error != "" {
			msg = e.Error
		}
		if len(msg) > 200 {
			msg = msg[:200]
		}
		return fmt.Errorf("HTTP %d: %s", r.StatusCode, msg)
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}

type Beat struct {
	OllamaURL    string      `json:"ollamaUrl"`
	Models       []string    `json:"models"`
	MsgPubKey    string      `json:"msgPubKey"` // chats are encrypted to this key
	AgentVersion string      `json:"agentVersion"`
	GPUModel     string      `json:"gpuModel,omitempty"`
	CPUModel     string      `json:"cpuModel,omitempty"`
	VRAMGB       int         `json:"vramGb,omitempty"`
	RAMGB        int         `json:"ramGb,omitempty"`
	StorageGB    int         `json:"storageGb,omitempty"`
	Allocation   *Allocation `json:"allocation,omitempty"`
	HoursPerDay  int         `json:"hoursPerDay,omitempty"`
	Chats        int         `json:"chats"` // how many chats this computer answers at once
}

type BeatResp struct {
	OK                bool       `json:"ok"`
	NodeID            string     `json:"nodeId"`
	Allocation        Allocation `json:"allocation"`
	RecommendedModels []string   `json:"recommendedModels"`
	UpgradeModels     []string   `json:"upgradeModels"` // bigger models this allocation could run once the network can verify them
	HoursPerDay       int        `json:"hoursPerDay"`
	ModelsLoaded      []string   `json:"modelsLoaded"`
}

func (o *Oracle) Heartbeat(b Beat) (BeatResp, error) {
	var r BeatResp
	err := o.do("POST", "/api/nodes/heartbeat", b, &r)
	return r, err
}

type Job struct {
	ID    string `json:"id"`
	Model string `json:"model"`
	// A chat: encrypted to this app by ClientPub.
	Sealed    string `json:"sealed"`
	ClientPub string `json:"clientPub"`
	// Only the network's own model checks may come unencrypted.
	Messages json.RawMessage `json:"messages"`
	Options  map[string]any  `json:"options"`
}

// pollWait is how long the network keeps a request for work open, so a chat arrives the moment it is sent.
const pollWait = 20 * time.Second

// NextJob asks for work. While jobs run it names their model: the network then sends no other one.
func (o *Oracle) NextJob(ctx context.Context, running string) (*Job, error) {
	var r struct {
		Job *Job `json:"job"`
	}
	path := "/api/nodes/jobs"
	if running != "" {
		path += "?running=" + url.QueryEscape(running)
	} else {
		path += fmt.Sprintf("?wait=%d", int(pollWait.Seconds()))
	}
	if err := o.doCtx(ctx, "GET", path, nil, &r); err != nil {
		return nil, err
	}
	return r.Job, nil
}

// Submit hands in an answer. sealed tells whether text is encrypted for the person who asked.
func (o *Oracle) Submit(id, text string, sealed bool, u JobUsage) error {
	field := "result"
	if sealed {
		field = "sealedResult"
	}
	return o.do("POST", "/api/nodes/jobs/"+url.PathEscape(id), map[string]any{field: text, "usage": u}, nil)
}

func (o *Oracle) Fail(id string) error {
	return o.do("POST", "/api/nodes/jobs/"+url.PathEscape(id), map[string]any{"failed": true}, nil)
}

// Live sends a reading, then returns the code in the answer at once: that is how the network times our ping.
func (o *Oracle) Live(s Sample) error {
	var r struct {
		Ping string `json:"ping"`
	}
	if err := o.do("POST", "/api/nodes/live", s, &r); err != nil || r.Ping == "" {
		return err
	}
	return o.do("POST", "/api/nodes/live", map[string]string{"pong": r.Ping}, nil)
}

// Me is the node's own summary: settings, served work, plan payouts, prices (GET /api/nodes/me).
func (o *Oracle) Me() (json.RawMessage, error) {
	var r json.RawMessage
	err := o.do("GET", "/api/nodes/me", nil, &r)
	return r, err
}
