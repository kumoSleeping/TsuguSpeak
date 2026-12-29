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
	AvatarTooLarge = &Kind{413, "avatar_too_large", "头像不能超过 2 MB"}
	ImageTooLarge  = &Kind{413, "image_too_large", "图片不能超过 5 MB"}
	ImageFormat    = &Kind{422, "image_format", "请选择有效的 PNG、JPEG 或 WebP 图片"}
	AvatarFormat   = &Kind{422, "avatar_format", "请选择有效的 PNG、JPEG 或 WebP 头像"}

	QueueFull          = &Kind{429, "queue_full", "待批准的申请过多"}
	ApplicationExpired = &Kind{410, "expired", "申请已过期"}
	AmbiguousName      = &Kind{409, "ambiguous_name", "有同名申请，请指定申请 ID"}
	AlreadyClaimed     = &Kind{409, "already_claimed", "Master 已认领"}
	LinkExpired        = &Kind{410, "link_expired", "链接已失效"}
	WrongLogin         = &Kind{403, "wrong_login", "名字或密码不对"}
	NameTaken          = &Kind{409, "name_taken", "已有同名成员设了密码，请换个名字"}
	WeakPassword       = &Kind{400, "weak_password", "密码至少 4 位"}

	UpdateBusy       = &Kind{409, "update_busy", "更新中"}
	UpToDate         = &Kind{409, "up_to_date", "已是最新版本"}
	NoSource         = &Kind{409, "no_update_source", "未配置更新源"}
	NoEngineRestart  = &Kind{409, "no_engine_restart", "语音引擎已是最新"}
	UpdateFailed     = &Kind{502, "update_failed", "更新失败"}
	BadInput         = &Kind{400, "bad_input", "请求参数有误"}
	Unauthorized     = &Kind{401, "unauthorized", "请先登录"}
	Forbidden        = &Kind{403, "no_permission", "没有权限"}
	WrongPassword    = &Kind{403, "wrong_password", "密码错误"}
	NotFound         = &Kind{404, "not_found", "找不到频道或成员"}
	ChannelFull      = &Kind{409, "channel_full", "频道已满"}
	NotJoined        = &Kind{409, "not_joined", "请先进入频道"}
	RouteUnavailable = &Kind{409, "route_unavailable", "线路不可用"}
	TooManyAttempts  = &Kind{429, "too_many", "尝试太多次，请稍后再试"}
	Unavailable      = &Kind{503, "unavailable", "服务暂不可用"}
	Internal         = &Kind{500, "internal", "服务器出错"}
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
