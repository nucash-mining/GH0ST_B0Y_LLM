package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
)

// WATTx encrypted messaging (WATTx Core, src/wallet/messaging.cpp): the key is
// SHA256(SHA256(compressed secp256k1 shared point)), the payload nonce(12) || AES-256-GCM || tag(16).
// Chats arrive encrypted to this app and leave encrypted to the person who asked. The key pair is made
// at every start and only ever lives in memory, and no chat text is written to disk or to the log.
const (
	sealNonce       = 12
	maxSealed       = 400_000
	maxTurns        = 200
	maxRequestChars = 160_000
	maxMemoryChars  = 32_000
	maxRequestAge   = 15 * time.Minute
	memoryHeader    = "GH0ST.MD — the user's persistent instructions and memory:\n\n"
)

type MsgKey struct{ priv *secp256k1.PrivateKey }

func newMsgKey() *MsgKey {
	k, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		panic(err) // no system randomness: nothing can be encrypted
	}
	return &MsgKey{k}
}

func (k *MsgKey) Pub() string { return hex.EncodeToString(k.priv.PubKey().SerializeCompressed()) }

func (k *MsgKey) aead(pub string) (cipher.AEAD, error) {
	b, err := hex.DecodeString(pub)
	if err != nil || len(b) != 33 {
		return nil, errors.New("bad public key")
	}
	p, err := secp256k1.ParsePubKey(b) // checks that the point is on the curve
	if err != nil {
		return nil, errors.New("bad public key")
	}
	var point, shared secp256k1.JacobianPoint
	p.AsJacobian(&point)
	secp256k1.ScalarMultNonConst(&k.priv.Key, &point, &shared)
	shared.ToAffine()
	one := sha256.Sum256(secp256k1.NewPublicKey(&shared.X, &shared.Y).SerializeCompressed())
	key := sha256.Sum256(one[:])
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func (k *MsgKey) seal(pub string, v any) (string, error) {
	g, err := k.aead(pub)
	if err != nil {
		return "", err
	}
	var plain bytes.Buffer
	e := json.NewEncoder(&plain)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return "", err
	}
	nonce := make([]byte, sealNonce)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(g.Seal(nonce, nonce, plain.Bytes(), nil)), nil
}

func (k *MsgKey) open(pub, sealed string, v any) error {
	if len(sealed) > maxSealed {
		return errors.New("sealed message is too long")
	}
	g, err := k.aead(pub)
	if err != nil {
		return err
	}
	b, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(b) <= sealNonce+16 {
		return errors.New("sealed message is not valid")
	}
	plain, err := g.Open(nil, b[:sealNonce], b[sealNonce:], nil)
	if err != nil {
		return errors.New("sealed message can't be opened with this key")
	}
	return json.Unmarshal(plain, v)
}

type Turn struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type SealedReply struct {
	V       int    `json:"v"`
	T       string `json:"t"`
	Rid     string `json:"rid"`
	Model   string `json:"model"`
	Content string `json:"content"`
}

type chatRequest struct {
	Rid      string
	Messages []Turn
	Options  map[string]any
}

var ridForm = regexp.MustCompile(`^[\w-]{8,64}$`)

// cleanTurns lets plain text from the user and the assistant through and refuses everything else a job
// could carry: other roles, images, tool calls, unknown fields.
func cleanTurns(raw json.RawMessage) ([]Turn, error) {
	var in []map[string]any
	if json.Unmarshal(raw, &in) != nil || len(in) == 0 || len(in) > maxTurns {
		return nil, errors.New("messages are not plain text turns")
	}
	out, total := make([]Turn, 0, len(in)), 0
	for _, m := range in {
		role, _ := m["role"].(string)
		text, isText := m["content"].(string)
		total += len(text)
		if len(m) != 2 || !isText || (role != "user" && role != "assistant") || total > 4*maxRequestChars { // bytes, up to 4 a character
			return nil, errors.New("messages are not plain text turns")
		}
		out = append(out, Turn{role, text})
	}
	return out, nil
}

// openRequest decrypts a chat and checks it before anything reaches the model.
func (k *MsgKey) openRequest(clientPub, sealed, model string) (*chatRequest, error) {
	var r struct {
		V        int             `json:"v"`
		T        string          `json:"t"`
		Rid      string          `json:"rid"`
		Model    string          `json:"model"`
		TS       float64         `json:"ts"`
		Messages json.RawMessage `json:"messages"`
		Memory   string          `json:"memory"`
		Options  map[string]any  `json:"options"`
	}
	if err := k.open(clientPub, sealed, &r); err != nil {
		return nil, err
	}
	if r.V != 1 || r.T != "req" || !ridForm.MatchString(r.Rid) {
		return nil, errors.New("not a chat request")
	}
	if r.Model != model {
		return nil, errors.New("model does not match the job")
	}
	if age := time.Since(time.UnixMilli(int64(r.TS))); age > maxRequestAge || age < -maxRequestAge {
		return nil, errors.New("request is too old (is this computer's clock right?)")
	}
	turns, err := cleanTurns(r.Messages)
	if err != nil {
		return nil, err
	}
	if len(r.Memory) > 4*maxMemoryChars {
		return nil, errors.New("memory is too long")
	}
	if m := strings.TrimSpace(r.Memory); m != "" {
		turns = append([]Turn{{"system", memoryHeader + m}}, turns...)
	}
	return &chatRequest{r.Rid, turns, r.Options}, nil
}
