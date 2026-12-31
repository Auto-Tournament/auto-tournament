package main

import (
	"strings"
	"unicode"

	"github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs/common"
)

// controllerName is the player's name as CS2 shows it and looks them up by
// (spec_player): the controller's m_iszPlayerName. The demo's user info has
// their Steam name, which is another one when the server renames players
// (Ready Up's roster names).
func controllerName(pl *common.Player) string {
	if pl.Entity != nil {
		if v, ok := pl.Entity.PropertyValue("m_iszPlayerName"); ok {
			if name, _ := v.Any.(string); name != "" {
				return name
			}
		}
	}
	return pl.Name
}

// nameFrom is a player's controller name from a tick on.
type nameFrom struct {
	tick int
	name string
}

// withName adds the name a player has at tick, when it is a new one.
func withName(names []nameFrom, tick int, name string) []nameFrom {
	if name == "" || (len(names) > 0 && names[len(names)-1].name == name) {
		return names
	}
	return append(names, nameFrom{tick, name})
}

// NameAt is the player's controller name at tick (their first one, before
// that), or "" when the replay doesn't have them.
func (r *Replay) NameAt(playerID string, tick int) string {
	if r == nil {
		return ""
	}
	name := ""
	for i, n := range r.names[playerID] {
		if i > 0 && n.tick > tick {
			break
		}
		name = n.name
	}
	return name
}

// consoleName is a name as a quoted console argument can hold it. The console
// has no escape for a quote, and a line break would end the command; anything
// else (a semicolon, a space) is safe inside the quotes.
func consoleName(name string) string {
	return strings.Map(func(c rune) rune {
		if c == '"' || unicode.IsControl(c) {
			return -1
		}
		return c
	}, name)
}
