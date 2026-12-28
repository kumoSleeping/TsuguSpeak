package fault

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
)

type Kind struct {
	Status  int    `json:"-"`
	Code    string `json:"error"`
	Message string `json:"message"`
}

func (k *Kind) Error() string { return k.Code }

var (
	UpdateBusy       = &Kind{409, "update_busy", "正在更新，请稍后再试"}
	UpToDate         = &Kind{409, "up_to_date", "已是最新版本"}
	NoSource         = &Kind{409, "no_update_source", "未配置更新源"}
	NoEngineRestart  = &Kind{409, "no_engine_restart", "当前没有待切换的语音引擎"}
	UpdateFailed     = &Kind{502, "update_failed", "更新失败，请查看更新状态"}
	BadInput         = &Kind{400, "bad_input", "请求参数有误"}
	Unauthorized     = &Kind{401, "unauthorized", "请先输入昵称"}
	Forbidden        = &Kind{403, "no_permission", "无权执行这项操作"}
	WrongPassword    = &Kind{403, "wrong_password", "频道密码错误"}
	NotFound         = &Kind{404, "not_found", "找不到频道或成员"}
	ChannelFull      = &Kind{409, "channel_full", "频道已满"}
	NotJoined        = &Kind{409, "not_joined", "请先进入频道"}
	RouteUnavailable = &Kind{409, "route_unavailable", "线路不可用"}
	TooManyAttempts  = &Kind{429, "too_many", "尝试过于频繁，请稍后再试"}
	Unavailable      = &Kind{503, "unavailable", "服务暂不可用"}
	Internal         = &Kind{500, "internal", "服务端出错"}
)

func Write(w http.ResponseWriter, err error) {
	var k *Kind
	if !errors.As(err, &k) {
		slog.Error("request failed", "error", err)
		k = Internal
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(k.Status)
	json.NewEncoder(w).Encode(k)
}
