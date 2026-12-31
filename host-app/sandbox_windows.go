package main

// Windows has no equivalent of Landlock for a program like Ollama; there the engine keeps to its text-only API.
func engineSandbox(bin, models, data string) ([]string, error) { return nil, nil }
