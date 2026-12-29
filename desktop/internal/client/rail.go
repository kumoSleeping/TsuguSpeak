package client

import (
	"math"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
)

// Palette, wave timing and menu surfaces follow Iridium's desktop rail.
// Copyright (c) 2026 kumoSleeping, MIT (see ../icons/LICENSE).
const railWidth = 60

var (
	plusIcon     = railGlyph("M12 5v14M5 12h14")
	settingsIcon = railGlyph("M9 4l1-2h4l1 2 2 1 2-.2 2 3-1 2v4l1 2-2 3-2-.2-2 1-1 2h-4l-1-2-2-1-2 .2-2-3 1-2v-4L3 8l2-3 2 .2z M15.5 12a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0")
	micIcon      = railGlyph("M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0z M5 11v1a7 7 0 0 0 14 0v-1 M12 19v3")
	mutedIcon    = railGlyph("M3 3l18 18 M9 9v3a3 3 0 0 0 5 2 M9 4a3 3 0 0 1 6 1v5 M5 11v1a7 7 0 0 0 12 5 M19 11v2 M12 19v3")
	white        = ui.Hex("#ffffff")
)

func railGlyph(d string) *ui.SVG {
	return ui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="` + d + `"/></svg>`))
}

type railColors struct {
	top, bottom, ink, paper, card, menu, danger, green, edge ui.Color
}

func colors(dark bool) railColors {
	// Hold each hue for 16 seconds, then ease toward the next for 7.
	hues := [...]float64{200, 238, 285, 335, 410, 335, 285, 238}
	t := float64(time.Now().UnixMilli()) / 23000
	i, u := math.Modf(t)
	n := int(i) % len(hues)
	k := max(0, min(1, (u*23-16)/7))
	h := float32(hues[n] + (hues[(n+1)%len(hues)]-hues[n])*(0.1*u+0.9*k*k*(3-2*k)))
	if dark {
		return railColors{ui.Oklch(.78, .08, h), ui.Oklch(.58, .1, h), ui.Hex("#ebebeb"), ui.Hex("#121212"), ui.Hex("#2a2a2a"), ui.Hex("#1e1e1e"), ui.Hex("#f45a51"), ui.Hex("#4fb57a"), white.Alpha(.09)}
	}
	return railColors{ui.Oklch(.76, .08, h), ui.Oklch(.56, .1, h), ui.Hex("#1b1b1b"), ui.Hex("#fdfdfd"), white, ui.Hex("#fdfdfd"), ui.Hex("#ea3d38"), ui.Hex("#2e8a55"), ui.RGBA(0, 0, 0, .08)}
}

func (p railColors) popup() ui.PopoverMenuOptions {
	return ui.PopoverMenuOptions{
		Panel: func(el ui.Element) {
			el.Padding(6).Radius(8).Background(p.menu).Border(1, p.edge).NoShadow().Shadow(0, 2, 6, 0, ui.RGBA(0, 0, 0, .08)).Shadow(0, 12, 32, 0, ui.RGBA(0, 0, 0, .12))
		},
		Item: func(el ui.Element) {
			el.Height(32).Padding(0, 10).Radius(6)
			if el.Highlighted() {
				el.Background(p.card).Shadow(0, 1, 3, 0, ui.RGBA(0, 0, 0, .15))
			}
		},
	}
}

func (p railColors) tip(c *ui.Context, at ui.Element, text string) {
	at.Label(text).Cursor(ui.CursorPointer)
	ui.TooltipBase(c, at, func(el ui.Element) {
		el.AttachTo(at, ui.AnchorEnd, ui.AnchorStart).MarginStart(3).Padding(5, 9).Radius(7).Background(p.ink).TextColor(p.paper)
		el.Children(func() { ui.Text(c, text).FontSize(12).Bold() })
	})
}

func (d *desktop) draw(c *ui.Context) {
	dark := d.rail.dark
	if card := d.rail.cards[d.current]; card != nil && d.shown != d.home && card.page.Theme != "" {
		dark = card.page.Theme == "dark"
	}
	p := colors(dark)
	theme := ui.LightTheme()
	if dark {
		theme = ui.DarkTheme()
	}
	theme.TooltipDelay = 360 * time.Millisecond
	theme.Background, theme.Text, theme.Border, theme.Danger = p.menu, p.ink, p.edge, p.danger
	theme.Accent, theme.AccentText = p.card, p.ink
	c.SetTheme(theme)
	ui.Row(c).Fill().AlignItems(ui.Stretch).Children(func() {
		ui.Column(c).Width(railWidth).Shrink(0).Padding(10, 0, 16, 0).AlignItems(ui.Center).Gradient(p.top, p.bottom, 180).DragWindow().Children(func() {
			ui.Scroll(c).Width(railWidth).Grow(1).MinHeight(0).Gap(4).Children(func() {
				for _, origin := range d.rail.order {
					d.drawServer(c.Key(origin), origin, p)
				}
			})
			d.railButton(c.Key("add"), p, plusIcon, "添加服务器", d.shown == d.home && d.pending == nil, func() { d.chooser(""); _ = addServer.EmitPage(d.home.Page(), true) })
			d.railButton(c.Key("prefs"), p, settingsIcon, "桌面设置", d.prefs != nil, d.openSettings)
		})
		if d.shown != nil {
			ui.Box(c).Grow(1).MinWidth(0).Children(func() {
				ui.WebView(c.Key(d.shown), d.shown).Fill()
				d.dragRegions(c)
			})
		}
	})
}

func (d *desktop) railButton(c *ui.Context, p railColors, glyph *ui.SVG, label string, on bool, fn func()) {
	slot := ui.Box(c).Size(48, 48).Shrink(0)
	radius := slot.Animate("r", corner(on || slot.Hovered()), 140*time.Millisecond)
	slot.Children(func() {
		key := ui.Column(c).Absolute().Top(4).Left(4).Size(40, 40).Radius(radius).AlignItems(ui.Center).Justify(ui.Center).TextColor(white)
		if on {
			key.Background(p.card).TextColor(p.ink)
		} else if slot.Hovered() {
			key.Background(white.Alpha(.17))
		}
		key.Children(func() { ui.Icon(c, glyph).Size(20, 20) })
		if glyph == settingsIcon && d.status.Network.RouteIP != "" {
			ui.Box(c).Absolute().Size(8, 8).Top(5).Right(5).Radius(4).Background(p.green).Border(1, white)
		}
	})
	p.tip(c, slot, label)
	if slot.Clicked() {
		d.win.Update(fn)
	}
}

func corner(square bool) float32 {
	if square {
		return 9
	}
	return 20
}

func (d *desktop) drawServer(c *ui.Context, origin string, p railColors) {
	card := d.rail.cards[origin]
	active := d.current == origin && d.shown != d.home || d.pending != nil && d.pending.origin == origin
	name := card.displayName(origin)
	slot := ui.Box(c).Size(railWidth, 48).Shrink(0)
	if d.rail.reveal == origin {
		slot.ScrollIntoView()
		d.rail.reveal = ""
	}
	hover := slot.Hovered()
	radius := slot.Animate("r", corner(active || hover), 140*time.Millisecond)
	slot.Children(func() {
		if active {
			ui.Box(c).Absolute().Top(11).Left(-2).Size(6, 26).Radius(3).Background(white)
		}
		icon := ui.Column(c).Absolute().Left(10).Top(4).Size(40, 40).Radius(radius).Clip().AlignItems(ui.Center).Justify(ui.Center).TextColor(white)
		switch {
		case active:
			icon.Background(p.card).TextColor(p.ink).Border(1.5, white).Shadow(0, 1, 4, 0, ui.RGBA(0, 0, 0, .12))
		case hover:
			icon.Background(white.Alpha(.26))
		default:
			icon.Background(white.Alpha(.15))
		}
		icon.Children(func() {
			if card.face != nil {
				ui.Image(c, card.face).Size(40, 40)
			} else {
				r, _ := utf8.DecodeRuneInString(name)
				ui.Text(c, string(unicode.ToUpper(r))).FontSize(16).Bold()
			}
		})
		if card.page.Call != "" {
			glyph, bg := micIcon, p.green
			if card.page.Call == "muted" {
				glyph, bg = mutedIcon, p.danger
			}
			ui.Column(c).Absolute().Right(5).Bottom(0).Size(19, 19).Radius(10).Border(1.5, p.paper).Background(bg).TextColor(white).AlignItems(ui.Center).Justify(ui.Center).Children(func() { ui.Icon(c, glyph).Size(12, 12) })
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
