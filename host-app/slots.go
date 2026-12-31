package main

// How many chats this computer answers at once. Chats side by side use one copy of the model and a
// piece of memory each, so it depends on the GPU memory left next to the model.

const maxSlots = 8

// chatContext is the length of a chat, in tokens, the engine keeps memory for when it answers several.
func chatContext(a Allocation) int {
	if a.VRAM >= 20 {
		return 8192
	}
	return 4096 // what the engine uses on smaller GPUs anyway
}

// slotsFor says how many chats of a model of this size fit in the shared GPU memory. Without a GPU, one.
func slotsFor(size int64, a Allocation) int {
	gb := float64(size) / 1e9
	left := float64(a.VRAM)*0.9 - gb*1.1 - 0.5
	each := (0.45 + 0.04*gb) * float64(chatContext(a)) / 4096
	return min(maxSlots, max(1, int(left/each)))
}

// wantSlots goes by the biggest shared model that fits in the GPU memory, or by what the owner set.
func (h *Host) wantSlots() int {
	a := h.allocation()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cfg.Chats > 0 {
		return min(maxSlots, h.cfg.Chats)
	}
	var big int64
	for _, m := range h.models {
		if _, cpu := h.noGPU.Load(m.Name); !cpu && !m.isCloud() && float64(m.Size)/1e9*1.1+0.5 <= float64(a.VRAM)*0.9 {
			big = max(big, m.Size)
		}
	}
	if big == 0 {
		return 1
	}
	return slotsFor(big, a)
}

// fitSlots restarts the engine for a new number of chats, after a model was added for example. It waits
// until nothing uses the engine.
func (h *Host) fitSlots() {
	want := h.wantSlots()
	h.mu.Lock()
	idle := len(h.running) == 0 && want != h.slots
	for _, p := range h.pulls {
		idle = idle && !p.Active
	}
	h.mu.Unlock()
	if !idle {
		return
	}
	h.group.stop("model engine")
	if err := h.StartEngine(); err != nil {
		h.logf("error", "%v", err)
		h.mu.Lock()
		h.slots = want // runJob starts the engine again; don't restart it in a loop
		h.mu.Unlock()
		return
	}
	h.logf("info", "Answers up to %d chats at once", want)
}

func (h *Host) runningJobs() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.running)
}

func (h *Host) slotCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.slots
}
