package main

import (
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"time"
)

// DeriveMediaSignKey matches Python's:
// MEDIA_SIGN_KEY = hashlib.sha256(f"media:{BOT_TOKEN or 'secret'}".encode()).hexdigest()
func DeriveMediaSignKey(botToken string) string {
	if botToken == "" {
		botToken = "secret"
	}
	sum := sha256.Sum256([]byte("media:" + botToken))
	return hex.EncodeToString(sum[:])
}

// SignMediaToken matches Python's sign_media_token(item_id, exp).
func SignMediaToken(signKey, itemID string, exp int64) string {
	mac := hmac.New(sha256.New, []byte(signKey))
	mac.Write([]byte(itemID + ":" + strconv.FormatInt(exp, 10)))
	return hex.EncodeToString(mac.Sum(nil))[:32]
}

// VerifyMediaToken checks expiration and constant-time HMAC signature.
func VerifyMediaToken(signKey, itemID, expStr, sig string, nowUnix int64) bool {
	if itemID == "" || expStr == "" || sig == "" {
		return false
	}
	exp, err := strconv.ParseInt(expStr, 10, 64)
	if err != nil || exp < nowUnix {
		return false
	}
	expected := SignMediaToken(signKey, itemID, exp)
	return hmac.Equal([]byte(sig), []byte(expected))
}

func MD5Hex(s string) string {
	sum := md5.Sum([]byte(s))
	return hex.EncodeToString(sum[:])
}

func nowUnix() int64 {
	return time.Now().Unix()
}
