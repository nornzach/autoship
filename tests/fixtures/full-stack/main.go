package main

import (
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"time"
)

func main() {
	upstream := &url.URL{Scheme: "http", Host: "127.0.0.1:8001"}
	server := &http.Server{
		Addr:              "127.0.0.1:8000",
		Handler:           httputil.NewSingleHostReverseProxy(upstream),
		ReadHeaderTimeout: 5 * time.Second,
	}
	log.Fatal(server.ListenAndServe())
}
