// marvis-signer：腾讯 Marvis 设备指纹签名服务
//
// 为什么是独立二进制而不是 Node addon：
//   Beacon SDK 依赖 CFBundleGetMainBundle 判定运行环境。在 Electron 进程里
//   mainBundle 是 Electron 自己伪造的（bundleID=com.test.dmg），Beacon 内部
//   CFArrayGetCount 会异常，qimei 恒为空 —— 官方客户端同样避开这一点，把签名
//   放在独立的 Python 子进程里做。
//   独立二进制没有 bundle（bundleID=nil），Beacon 工作正常。
//
// 通信：stdin/stdout，一行一个 JSON 请求/响应（JSONL）。零 TCP 端口。
//
// 请求：
//   {"id":1,"method":"init","params":{"lib":"<dylib路径>","appKey":"...","appVersion":"..."}}
//   {"id":2,"method":"qimei"}
//   {"id":3,"method":"uskey","params":{"businessId":"marvis_client","busInfo":"..."}}
//   {"id":4,"method":"ping"}
//
// 响应：
//   {"id":1,"ok":true,"result":{"rc":0}}
//   {"id":2,"ok":true,"result":"399ba8a9..."}
//   {"id":3,"ok":true,"result":"CiDVdCER..."}
//   {"id":4,"ok":false,"error":"..."}
package main

/*
#cgo CFLAGS: -I${SRCDIR}
#include <stdlib.h>
#include "dlopen_shim.h"
*/
import "C"

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"sync"
	"unsafe"
)

/* ---------------- JSON 协议 ---------------- */

type request struct {
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type response struct {
	ID     string      `json:"id"`
	OK     bool        `json:"ok"`
	Result interface{} `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
}

type initParams struct {
	Lib        string `json:"lib"`
	AppKey     string `json:"appKey"`
	AppVersion string `json:"appVersion"`
}

type uskeyParams struct {
	BusinessID string `json:"businessId"`
	BusInfo    string `json:"busInfo"`
}

/* ---------------- 全局状态 ---------------- */

var (
	mu       sync.Mutex
	inited   bool
	initDone chan struct{}
)

/* ---------------- 签名调用 ---------------- */

func doInit(p initParams) (int, error) {
	if p.Lib == "" {
		return -1, fmt.Errorf("lib 路径为空")
	}
	cLib := C.CString(p.Lib)
	defer C.free(unsafe.Pointer(cLib))
	cKey := C.CString(p.AppKey)
	defer C.free(unsafe.Pointer(cKey))
	cVer := C.CString(p.AppVersion)
	defer C.free(unsafe.Pointer(cVer))

	rc := int(C.ms_init(cLib, cKey, cVer))
	if rc != 0 {
		msg := C.GoString(C.ms_dlerror())
		if msg != "" {
			return rc, fmt.Errorf("beacon_init rc=%d: %s", rc, msg)
		}
		return rc, fmt.Errorf("beacon_init rc=%d", rc)
	}
	return 0, nil
}

func doQimei() (string, error) {
	buf := make([]byte, 4096)
	n := int(C.ms_qimei((*C.char)(unsafe.Pointer(&buf[0])), C.int(len(buf))))
	if n <= 0 {
		return "", nil
	}
	return string(buf[:n]), nil
}

// waitQimei 轮询到 qimei 非空。Beacon 首次启动要做设备审计，通常 1-2 秒。
// macOS 上实测常常是首次调用即就绪，但仍给足等待窗口。
func waitQimei(timeoutMs int) (string, error) {
	deadline := timeoutMs / 100
	for i := 0; i < deadline; i++ {
		q, err := doQimei()
		if err != nil {
			return "", err
		}
		if q != "" {
			return q, nil
		}
		C.sleepMs(100)
	}
	return "", fmt.Errorf("qimei 在 %dms 内未就绪", timeoutMs)
}

func doUskey(p uskeyParams) (string, error) {
	if p.BusinessID == "" {
		p.BusinessID = "marvis_client"
	}
	cBiz := C.CString(p.BusinessID)
	defer C.free(unsafe.Pointer(cBiz))
	cBus := C.CString(p.BusInfo)
	defer C.free(unsafe.Pointer(cBus))

	buf := make([]byte, 32768)
	n := int(C.ms_uskey(cBiz, cBus, (*C.char)(unsafe.Pointer(&buf[0])), C.int(len(buf))))
	if n <= 0 {
		return "", fmt.Errorf("uskey 为空（Beacon 未就绪或 bus_info 无效）")
	}
	return string(buf[:n]), nil
}

/* ---------------- 主循环 ---------------- */

func main() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1024*1024), 4*1024*1024) // busInfo 可能较长
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()

	send := func(r response) {
		mu.Lock()
		defer mu.Unlock()
		b, _ := json.Marshal(r)
		out.Write(b)
		out.WriteByte('\n')
		out.Flush()
	}

	// 启动即报到，主进程据此判断二进制可用
	send(response{ID: "boot", OK: true, Result: map[string]interface{}{"pid": os.Getpid()}})

	for in.Scan() {
		line := in.Bytes()
		if len(line) == 0 {
			continue
		}
		var req request
		if err := json.Unmarshal(line, &req); err != nil {
			send(response{ID: "?", OK: false, Error: "bad json: " + err.Error()})
			continue
		}

		switch req.Method {
		case "ping":
			send(response{ID: req.ID, OK: true, Result: map[string]interface{}{"pid": os.Getpid(), "inited": inited}})

		case "init":
			var p initParams
			if err := json.Unmarshal(req.Params, &p); err != nil {
				send(response{ID: req.ID, OK: false, Error: err.Error()})
				continue
			}
			rc, err := doInit(p)
			if err != nil {
				send(response{ID: req.ID, OK: false, Error: err.Error()})
				continue
			}
			inited = true
			send(response{ID: req.ID, OK: true, Result: map[string]interface{}{"rc": rc}})

		case "qimei":
			if !inited {
				send(response{ID: req.ID, OK: false, Error: "未 init"})
				continue
			}
			q, err := doQimei()
			if err != nil {
				send(response{ID: req.ID, OK: false, Error: err.Error()})
				continue
			}
			send(response{ID: req.ID, OK: true, Result: q})

		case "waitQimei":
			if !inited {
				send(response{ID: req.ID, OK: false, Error: "未 init"})
				continue
			}
			timeout := 20000
			if len(req.Params) > 0 {
				var p struct {
					TimeoutMs int `json:"timeoutMs"`
				}
				_ = json.Unmarshal(req.Params, &p)
				if p.TimeoutMs > 0 {
					timeout = p.TimeoutMs
				}
			}
			q, err := waitQimei(timeout)
			if err != nil {
				send(response{ID: req.ID, OK: false, Error: err.Error()})
				continue
			}
			send(response{ID: req.ID, OK: true, Result: q})

		case "uskey":
			if !inited {
				send(response{ID: req.ID, OK: false, Error: "未 init"})
				continue
			}
			var p uskeyParams
			if err := json.Unmarshal(req.Params, &p); err != nil {
				send(response{ID: req.ID, OK: false, Error: err.Error()})
				continue
			}
			u, err := doUskey(p)
			if err != nil {
				send(response{ID: req.ID, OK: false, Error: err.Error()})
				continue
			}
			send(response{ID: req.ID, OK: true, Result: u})

		case "shutdown":
			C.ms_shutdown()
			send(response{ID: req.ID, OK: true})
			return

		default:
			send(response{ID: req.ID, OK: false, Error: "unknown method: " + req.Method})
		}
	}
}
