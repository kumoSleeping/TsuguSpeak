package client

import (
	"runtime"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
)

// Soft morning-sage to warm-apricot left rail with Iridium's macOS 68pt
// native traffic-light spacing, Polaroid photo plate, and 56pt footer alignment.
func railW() float32 {
	if runtime.GOOS == "darwin" {
		return 68
	}
	return 60
}

var (
	plusIcon  = railGlyph("M12 5v14M5 12h14")
	localIcon = railGlyph("M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4")
	micIcon   = railGlyph("M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0z M5 11v1a7 7 0 0 0 14 0v-1 M12 19v3")
	mutedIcon = railGlyph("M3 3l18 18 M9 9v3a3 3 0 0 0 5 2 M9 4a3 3 0 0 1 6 1v5 M5 11v1a7 7 0 0 0 12 5 M19 11v2 M12 19v3")
	white     = ui.Hex("#ffffff")
)

func railGlyph(d string) *ui.SVG {
	return ui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="` + d + `"/></svg>`))
}

type railColors struct {
	top, mid, bottom                       ui.Color
	ink, ink2, ink3, paper                 ui.Color
	plate, idleBg, hoverBg, keyHover       ui.Color
	menu, danger, green, edge, borderRight ui.Color
	dark                                   bool
}

func colors(dark bool) railColors {
	if dark {
		return railColors{
			top:         ui.Hex("#171f1a"),
			mid:         ui.Hex("#1a1c19"),
			bottom:      ui.Hex("#1f1b18"),
			ink:         ui.Hex("#ebebeb"),
			ink2:        ui.Hex("#d4d1cc"),
			ink3:        ui.Hex("#8f8d8a"),
			paper:       ui.Hex("#121212"),
			plate:       ui.Hex("#2c2a29"),
			idleBg:      white.Alpha(.07),
			hoverBg:     white.Alpha(.14),
			keyHover:    white.Alpha(.10),
			menu:        ui.Hex("#1e1e1e"),
			danger:      ui.Hex("#f45a51"),
			green:       ui.Hex("#4fb57a"),
			edge:        white.Alpha(.09),
			borderRight: white.Alpha(.08),
			dark:        true,
		}
	}
	return railColors{
		top:         ui.Hex("#eaf3ee"),
		mid:         ui.Hex("#f1f2ec"),
		bottom:      ui.Hex("#f5eee7"),
		ink:         ui.Hex("#1b1b1b"),
		ink2:        ui.Hex("#454341"),
		ink3:        ui.Hex("#807e7b"),
		paper:       ui.Hex("#fdfdfd"),
		plate:       white,
		idleBg:      white.Alpha(.66),
		hoverBg:     white.Alpha(.92),
		keyHover:    white.Alpha(.58),
		menu:        ui.Hex("#fdfdfd"),
		danger:      ui.Hex("#ea3d38"),
		green:       ui.Hex("#2e8a55"),
		edge:        ui.RGBA(0, 0, 0, .075),
		borderRight: ui.RGBA(0, 0, 0, .065),
	}
}

func applyPlateSurface(el ui.Element, p railColors) {
	if p.dark {
		el.Background(p.plate).
			Shadow(0, 0, 0, .5, white.Alpha(.11)).
			Shadow(0, 1, 2, 0, ui.RGBA(0, 0, 0, .35)).
			Shadow(0, 3, 7, -2, ui.RGBA(0, 0, 0, .28))
		return
	}
	el.Background(p.plate).
		Shadow(0, 0, 0, .5, ui.RGBA(0, 0, 0, .10)).
		Shadow(0, 1, 2, 0, ui.RGBA(0, 0, 0, .06)).
		Shadow(0, 3, 7, -2, ui.RGBA(0, 0, 0, .08))
}

func (p railColors) popup() ui.PopoverMenuOptions {
	near, far := ui.RGBA(0, 0, 0, .06), ui.RGBA(0, 0, 0, .10)
	if p.dark {
		near, far = ui.RGBA(0, 0, 0, .26), ui.RGBA(0, 0, 0, .36)
	}
	return ui.PopoverMenuOptions{
		Panel: func(el ui.Element) {
			el.Padding(6).Radius(8).Background(p.menu).Border(1, p.edge).NoShadow().Shadow(0, 2, 6, 0, near).Shadow(0, 12, 32, 0, far)
		},
		Item: func(el ui.Element) {
			el.Height(32).Padding(0, 10).Radius(6)
			if el.Highlighted() {
				applyPlateSurface(el, p)
			}
		},
	}
}

func (p railColors) tip(c *ui.Context, at ui.Element, text string) {
	at.Label(text).Cursor(ui.CursorPointer)
	ui.TooltipBase(c, at, func(el ui.Element) {
		el.AttachTo(at, ui.AnchorEnd, ui.AnchorStart).MarginStart(4).Padding(5, 9).Radius(7).Background(p.ink).TextColor(p.paper)
		el.Children(func() { ui.Text(c, text).FontSize(12).Bold() })
	})
}

func (d *desktop) railShown() bool {
	return len(d.rail.order) > 0 || d.pending != nil
}

func (d *desktop) draw(c *ui.Context) {
	dark := d.currentDark()
	p := colors(dark)
	theme := ui.LightTheme()
	if dark {
		theme = ui.DarkTheme()
	}
	theme.TooltipDelay = 360 * time.Millisecond
	theme.Background, theme.Text, theme.Border, theme.Danger = p.menu, p.ink, p.edge, p.danger
	theme.Accent, theme.AccentText = p.plate, p.ink
	c.SetTheme(theme)

	shown := d.railShown()
	tb := c.TitleBar()
	var inset float32
	if !shown && runtime.GOOS == "darwin" && tb.Left > 0 {
		inset = tb.Left + 7
	}
	if inset != d.lastInset {
		d.lastInset = inset
		if d.shown != nil && !d.shown.IsDestroyed() {
			p := d.shown.Page()
			d.win.Update(func() { d.syncPageFrame(p) })
		}
	}

	rw := railW()
	ui.Row(c).Fill().AlignItems(ui.Stretch).Children(func() {
		if shown {
			top := float32(10)
			if runtime.GOOS == "darwin" && tb.Bottom > 0 {
				top = tb.Bottom + 10
			}
			// Page sidebar footer (#me) is 56pt high; 4pt centers the 48pt slot with it.
			const foot = float32(4)
			ui.Column(c).Width(rw).Shrink(0).Padding(top, 0, foot, 0).AlignItems(ui.Center).
				LinearGradient(ui.LinearGradient{
					Angle: 180,
					Stops: []ui.GradientStop{
						{Color: p.top, At: 0},
						{Color: p.mid, At: 0.52},
						{Color: p.bottom, At: 1},
					},
				}).DragWindow().Children(func() {
				ui.Scroll(c).Width(rw).Grow(1).MinHeight(0).Gap(4).Children(func() {
					for _, origin := range d.rail.order {
						d.drawServer(c.Key(origin), origin, p, rw)
					}
					onAdd := d.shown == d.home && d.homeView == "add" && d.pending == nil
					d.railButton(c.Key("add"), p, rw, plusIcon, "添加服务器", onAdd, func() {
						d.showHome("add")
						_ = addServer.EmitPage(d.home.Page(), true)
					})
				})
				onLocal := d.shown == d.home && d.homeView == "local" && d.pending == nil
				d.railButton(c.Key("local"), p, rw, localIcon, "本机设置", onLocal, d.toggleLocal)
			})
			ui.Box(c).Width(1).Shrink(0).Background(p.borderRight)
		}
		ui.Box(c).Grow(1).MinWidth(0).Background(p.paper).Children(func() {
			if d.pending != nil {
				d.drawConnecting(c, p, d.pending.origin)
			} else if d.shown != nil {
				ui.WebView(c.Key(d.shown), d.shown).Fill()
				d.dragRegions(c)
			}
		})
	})
}

func (d *desktop) drawConnecting(c *ui.Context, p railColors, origin string) {
	card := d.rail.cards[origin]
	label := origin
	var face ui.ImageSource
	if card != nil {
		label = card.displayName(origin)
		face = card.face
	}
	ui.Column(c).Fill().Background(p.paper).AlignItems(ui.Stretch).Children(func() {
		ui.Box(c).Height(48).Shrink(0).DragWindow()
		ui.Column(c).Grow(1).MinHeight(0).AlignItems(ui.Center).Justify(ui.Center).Gap(10).Padding(0, 24, 40, 24).Children(func() {
			avatar := ui.Column(c).Size(56, 56).Radius(14).Clip().AlignItems(ui.Center).Justify(ui.Center)
			if face != nil {
				avatar.Background(p.plate).Children(func() { ui.Image(c, face).Size(56, 56) })
			} else {
				applyPlateSurface(avatar, p)
				avatar.TextColor(p.ink).Children(func() {
					r, _ := utf8.DecodeRuneInString(label)
					ui.Text(c, string(unicode.ToUpper(r))).FontSize(22).Bold()
				})
			}
			ui.Text(c, label).FontSize(17).Bold().TextColor(p.ink)
			const w, glint = float32(128), float32(44)
			line := ui.Box(c).Size(w, 2).Radius(1).Background(p.ink.Alpha(.09)).Clip().Margin(4, 0, 2, 0)
			at := line.Loop("glint", 1400*time.Millisecond, ui.EaseInOut)
			line.Children(func() {
				ui.Box(c).Absolute().Top(0).Left(-glint + (w+glint)*at).Size(glint, 2).LinearGradient(ui.LinearGradient{
					Angle: 90,
					Stops: []ui.GradientStop{
						{Color: p.ink.Alpha(0), At: 0},
						{Color: p.ink.Alpha(.55), At: 0.5},
						{Color: p.ink.Alpha(0), At: 1},
					},
				})
			})
			ui.Text(c, "连接中").FontSize(12.5).TextColor(p.ink3)
			cancelBtn := ui.Column(c).Height(30).Padding(0, 14).Radius(8).Margin(6, 0, 0, 0).
				AlignItems(ui.Center).Justify(ui.Center).Cursor(ui.CursorPointer)
			if cancelBtn.Hovered() {
				applyPlateSurface(cancelBtn, p)
				cancelBtn.TextColor(p.ink)
			} else {
				cancelBtn.Background(p.ink.Alpha(.05)).TextColor(p.ink2)
			}
			cancelBtn.Children(func() { ui.Text(c, "取消").FontSize(12.5) })
			if cancelBtn.Clicked() {
				d.win.Update(func() { d.chooser("") })
			}
		})
	})
}

func (d *desktop) railButton(c *ui.Context, p railColors, rw float32, glyph *ui.SVG, label string, on bool, fn func()) {
	slot := ui.Box(c).Size(rw, 48).Shrink(0)
	hover := slot.Hovered()
	radius := slot.Animate("r", corner(on || hover, 10, 20), 140*time.Millisecond)
	left := (rw - 40) / 2
	slot.Children(func() {
		key := ui.Column(c).Absolute().Top(4).Left(left).Size(40, 40).Radius(radius).
			AlignItems(ui.Center).Justify(ui.Center).TextColor(p.ink2)
		if on {
			applyPlateSurface(key, p)
			key.TextColor(p.ink)
		} else if hover {
			key.Background(p.keyHover).TextColor(p.ink)
		}
		key.Children(func() { ui.Icon(c, glyph).Size(19, 19) })
		if glyph == localIcon && d.status.Network.RouteIP != "" {
			color := p.green
			if d.status.Network.RouteStale {
				color = p.danger
			}
			dot := ui.Box(c).Absolute().Size(9, 9).Top(5).Left(left + 30).Radius(5).Background(color)
			if p.dark {
				dot.Border(1.5, p.bottom)
			} else {
				dot.Border(1.5, white)
			}
		}
	})
	p.tip(c, slot, label)
	if slot.Clicked() {
		d.win.Update(fn)
	}
}

func corner(square bool, sq, round float32) float32 {
	if square {
		return sq
	}
	return round
}

func (d *desktop) drawServer(c *ui.Context, origin string, p railColors, rw float32) {
	card := d.rail.cards[origin]
	active := (d.current == origin && d.shown != d.home && d.pending == nil) || (d.pending != nil && d.pending.origin == origin)
	name := card.displayName(origin)
	slot := ui.Box(c).Size(rw, 48).Shrink(0)
	if d.rail.reveal == origin {
		slot.ScrollIntoView()
		d.rail.reveal = ""
	}
	hover := slot.Hovered()
	targetR := float32(20)
	targetTilt := float32(0)
	if active {
		targetR = 7
		if card.face != nil {
			targetTilt = 3
		} else {
			targetR = 11
		}
	} else if hover {
		targetR = 12
	}
	radius := slot.Animate("r", targetR, 140*time.Millisecond)
	angle := slot.Animate("tilt", targetTilt, 180*time.Millisecond)
	left := (rw - 40) / 2
	slot.Children(func() {
		size := float32(40)
		if active {
			plate := ui.Box(c).Absolute().Left(left).Top(4).Size(40, 40).Radius(radius).Rotate(angle)
			applyPlateSurface(plate, p)
			if card.face != nil {
				size = 36
			}
		}
		inset := (40 - size) / 2
		icon := ui.Column(c).Absolute().Left(left + inset).Top(4 + inset).Size(size, size).
			Radius(max(5, radius-inset)).Rotate(angle).Clip().AlignItems(ui.Center).Justify(ui.Center)
		if card.face != nil {
			icon.Background(p.paper).Children(func() {
				ui.Image(c, card.face).Size(size, size)
			})
		} else {
			switch {
			case active:
				icon.TextColor(p.ink)
			case hover:
				icon.Background(p.hoverBg).Border(1, p.edge).TextColor(p.ink)
			default:
				icon.Background(p.idleBg).Border(1, p.edge).TextColor(p.ink2)
			}
			icon.Children(func() {
				r, _ := utf8.DecodeRuneInString(name)
				ui.Text(c, string(unicode.ToUpper(r))).FontSize(15.5).Bold()
			})
		}
		if card.page.Call != "" {
			glyph, bg := micIcon, p.green
			if card.page.Call == "muted" {
				glyph, bg = mutedIcon, p.danger
			}
			ring := white
			if p.dark {
				ring = p.mid
			}
			ui.Column(c).Absolute().Left(left + 24).Bottom(1).Size(18, 18).Radius(9).
				Border(1.5, ring).Background(bg).TextColor(white).
				AlignItems(ui.Center).Justify(ui.Center).
				Children(func() { ui.Icon(c, glyph).Size(11, 11) })
		}
	})
	if card.page.Call != "" {
		name += "  " + callLabel(card.page.Call)
	}
	if d.rail.owner == origin && (d.status.Shortcuts.Toggle != "" || d.status.Shortcuts.Hold != "") {
		name += "  快捷键控制"
	}
	p.tip(c, slot, name)
	slot.Drag(origin)
	if from, ok := ui.Drop[string](slot); ok && from != origin {
		d.win.Update(func() { d.reorder(from, origin) })
	}
	if slot.Clicked() {
		d.win.Update(func() { d.open(origin) })
	}
	slot.PopoverMenu(func(menu *ui.Menu) {
		if menu.Item("重新载入").Chosen() {
			d.win.Update(func() { d.reloadServer(origin) })
		}
		menu.Separator()
		if menu.Item("移除").Danger().Disabled(card.page.Call != "").Chosen() {
			d.win.Update(func() { d.removeServer(origin) })
		}
	}, p.popup())
}
