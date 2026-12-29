// Command loopback-probe exercises the local audio backend without launching
// TsuguSpeak. It never records to a file unless -out is given.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"os"
	"os/signal"
	"time"

	"tsuguspeak/desktop/internal/loopback"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	err := run(ctx, loopback.New(), os.Args[1:])
	stop()
	if err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, "loopback-probe:", err)
		os.Exit(1)
	}
}

func printJSON(v any) error {
	e := json.NewEncoder(os.Stdout)
	e.SetIndent("", "  ")
	return e.Encode(v)
}

func run(ctx context.Context, source loopback.Source, args []string) error {
	flags := flag.NewFlagSet("loopback-probe", flag.ContinueOnError)
	list := flags.Bool("list", false, "list active playback sessions as JSON")
	ref := flags.Bool("reference", false, "capture system playback excluding this probe's process tree")
	pid := flags.Uint64("pid", 0, "capture only this application PID and its descendants")
	exclude := flags.Uint64("exclude-pid", 0, "with -reference, exclude another client PID and its descendants instead")
	duration := flags.Duration("duration", 5*time.Second, "capture time, e.g. 5s")
	out := flags.String("out", "", "also write a new local PCM WAV file")
	test := flags.Bool("selftest", false, "play a quiet test tone and compare inclusion with exclusion (no file)")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Without arguments, print platform support only.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if len(args) == 0 {
		return printJSON(source.Info())
	}
	modes := 0
	for _, enabled := range []bool{*list, *ref, *pid != 0, *test} {
		if enabled {
			modes++
		}
	}
	if flags.NArg() != 0 || modes != 1 || *pid > math.MaxUint32 || *exclude > math.MaxUint32 || *exclude != 0 && !*ref {
		return errors.New("choose -list, -selftest, -reference [-exclude-pid PID], or -pid PID")
	}
	if *out != "" && (*list || *test) {
		return errors.New("-out requires -pid or -reference")
	}
	if *list {
		apps, err := source.Applications(ctx)
		if err != nil {
			return err
		}
		return printJSON(apps)
	}
	if *test {
		return selfTest(ctx, source)
	}
	if *duration <= 0 || *duration > time.Hour {
		return errors.New("duration must be positive and at most 1h")
	}
	target := loopback.Target{Mode: loopback.Application, PID: uint32(*pid)}
	mode := "application"
	if *ref {
		target = loopback.Target{Mode: loopback.Reference, PID: uint32(*exclude)}
		if target.PID == 0 {
			target.PID = uint32(os.Getpid())
		}
		mode = "reference"
	}
	fmt.Fprintf(os.Stderr, "Measuring %s, PID %d for %s. Ctrl+C stops capture.\n", mode, target.PID, *duration)
	stats, err := measure(ctx, source, target, *duration, *out, nil)
	if err != nil {
		return err
	}
	return printJSON(stats)
}

type stats struct {
	Rate            int     `json:"rate"`
	Channels        int     `json:"channels"`
	Frames          int64   `json:"frames"`
	SilentFrames    int64   `json:"silent_frames"`
	Discontinuities int     `json:"discontinuities"`
	TimeErrors      int     `json:"timestamp_errors"`
	Peak            float64 `json:"peak"`
	RMS             float64 `json:"rms"`
}

func measure(parent context.Context, source loopback.Source, target loopback.Target, duration time.Duration, path string, observe func([]int16)) (stats, error) {
	result := stats{Rate: loopback.Rate, Channels: loopback.Channels}
	var out *wavFile
	if path != "" {
		var err error
		out, err = createWAV(path)
		if err != nil {
			return result, err
		}
		defer out.discard()
	}
	var sum float64
	ctx, cancel := context.WithTimeout(parent, duration)
	defer cancel()
	err := source.Capture(ctx, target, func(p loopback.Packet) error {
		n := int64(len(p.Samples) / loopback.Channels)
		result.Frames += n
		if p.Silent {
			result.SilentFrames += n
		}
		if p.Discontinuity {
			result.Discontinuities++
		}
		if p.TimestampError {
			result.TimeErrors++
		}
		for _, v := range p.Samples {
			x := float64(v) / 32768
			result.Peak = max(result.Peak, math.Abs(x))
			sum += x * x
		}
		if observe != nil {
			observe(p.Samples)
		}
		if out != nil {
			return out.write(p.Samples)
		}
		return nil
	})
	if err != nil && (ctx.Err() == nil || !errors.Is(err, ctx.Err())) {
		return result, err
	}
	if result.Frames == 0 {
		return result, errors.New("no audio packets received")
	}
	result.RMS = math.Sqrt(sum / float64(result.Frames*loopback.Channels))
	if out != nil {
		return result, out.finish()
	}
	return result, nil
}
