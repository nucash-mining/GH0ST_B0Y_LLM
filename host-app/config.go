package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

// Allocation is what the operator shares, in the oracle's units: GB of VRAM, CPU threads,
// GB of RAM, GB of storage, Mbps of upload.
type Allocation struct {
	VRAM      int `json:"vram"`
	CPU       int `json:"cpu"`
	RAM       int `json:"ram"`
	Storage   int `json:"storage"`
	Bandwidth int `json:"bandwidth"`
}

type Config struct {
	API         string      `json:"api"`
	Token       string      `json:"token"`
	OllamaURL   string      `json:"ollamaUrl,omitempty"`
	Allocation  *Allocation `json:"allocation,omitempty"`
	HoursPerDay int         `json:"hoursPerDay"`
	KwhPrice    float64     `json:"kwhPrice"` // the operator's electricity price, USD per kWh
	Sharing     bool        `json:"sharing"`  // resume sharing when the app starts
	AutoPull    bool        `json:"autoPull"` // download the models the network recommends
	Port        int         `json:"port"`
	ModelsDir   string      `json:"modelsDir,omitempty"` // where shared models are kept
	GPUShare    int         `json:"gpuShare"`            // percent of the time shared work may use the GPU
	Chats       int         `json:"chats,omitempty"`     // chats answered at once; 0 = as many as the GPU memory has room for
	Science     bool        `json:"science"`             // GooseCoin science while no LLM job needs the GPU
	Node        NodeConfig  `json:"node"`                // the 7 hardware chains
	HwSeen      *HwSeen     `json:"hwSeen,omitempty"`    // hardware when the operator last chose what to share
}

type NodeConfig struct {
	On    bool     `json:"on"`
	Open  bool     `json:"open"`            // let other computers copy the chains from this one
	Peers []string `json:"peers,omitempty"` // default: the network's own node
}

// HwSeen is the hardware the operator last saw, so the app can notice an upgrade.
type HwSeen struct {
	GPU     string `json:"gpu"`
	VRAMGB  int    `json:"vramGb"`
	RAMGB   int    `json:"ramGb"`
	Threads int    `json:"threads"`
}

const (
	defaultAPI  = "https://llm-api.wattxchange.app"
	defaultSite = "https://llm.wattxchange.app"
	defaultPort = 17870
)

var cfgMu sync.Mutex

func configDir() string {
	d, err := os.UserConfigDir()
	if err != nil {
		d = "."
	}
	return filepath.Join(d, "gh0st-host")
}

func configPath() string { return filepath.Join(configDir(), "config.json") }

func loadConfig() *Config {
	c := &Config{API: defaultAPI, HoursPerDay: 24, GPUShare: 100, KwhPrice: 0.11, Port: defaultPort}
	if b, err := os.ReadFile(configPath()); err == nil {
		_ = json.Unmarshal(b, c)
	}
	if c.API == "" {
		c.API = defaultAPI
	}
	c.OllamaURL = "" // up to 1.0 the app used the owner's Ollama, where limits can't be enforced
	if c.GPUShare < 10 || c.GPUShare > 100 {
		c.GPUShare = 100
	}
	if c.HoursPerDay < 1 || c.HoursPerDay > 24 {
		c.HoursPerDay = 24
	}
	if c.KwhPrice <= 0 {
		c.KwhPrice = 0.11
	}
	if c.Port <= 0 {
		c.Port = defaultPort
	}
	return c
}

// save writes the config owner-only: it holds the agent token.
func (c *Config) save() error {
	cfgMu.Lock()
	defer cfgMu.Unlock()
	if err := os.MkdirAll(configDir(), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	tmp := configPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, configPath())
}
