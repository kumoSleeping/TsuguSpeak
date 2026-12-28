package agent

import (
	"context"

	"tsuguspeak/internal/fault"
)

type Agent struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Provider interface {
	List(context.Context) ([]Agent, error)
	Invite(ctx context.Context, agentID, channelID string) error
}

type NullProvider struct{}

func (NullProvider) List(context.Context) ([]Agent, error)        { return []Agent{}, nil }
func (NullProvider) Invite(context.Context, string, string) error { return fault.Unavailable }
