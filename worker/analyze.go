package main

import (
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"time"

	dem "github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs"
	"github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs/common"
	"github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs/events"
)

// Analysis is what the platform stores for a map (worker/README.md has the contract).
type Analysis struct {
	AnalyzerVersion int                     `json:"analyzerVersion"`
	Map             string                  `json:"map"`
	LiveTick        int                     `json:"liveTick"`
	LastTick        int                     `json:"lastTick"`
	Rounds          []Round                 `json:"rounds"`
	Kills           []Kill                  `json:"kills"`
	Players         map[string]*PlayerStats `json:"players"`
	// The two teams as they lined up in round one (an imported match is
	// built from them: names, rosters and the map's score).
	Teams []TeamInfo `json:"teams,omitempty"`
}

// TeamInfo is one team of the map: its in-game name (empty when the server
// set none), the side it started on, the rounds it won and its players.
type TeamInfo struct {
	Name      string   `json:"name"`
	StartSide string   `json:"startSide"`
	Score     int      `json:"score"`
	Players   []string `json:"players"`
}

// ReplayPlayer names a column of the replay frames.
type ReplayPlayer struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ReplayKill is a kill on the replay's timeline.
type ReplayKill struct {
	Tick     int     `json:"tick"`
	Attacker *string `json:"attacker"`
	Victim   string  `json:"victim"`
	Weapon   string  `json:"weapon"`
	Headshot bool    `json:"headshot"`
	// Where the victim fell, [x, y].
	Pos [2]float64 `json:"pos"`
	// For the kill feed, as CS2 shows it.
	Assister      *string `json:"assister,omitempty"`
	AssistedFlash bool    `json:"assistedFlash,omitempty"`
	Penetrated    bool    `json:"penetrated,omitempty"`
	ThroughSmoke  bool    `json:"throughSmoke,omitempty"`
	NoScope       bool    `json:"noScope,omitempty"`
	AttackerBlind bool    `json:"attackerBlind,omitempty"`
	InAir         bool    `json:"inAir,omitempty"`
	Flick         bool    `json:"flick,omitempty"` // as on the kill (swing)
	// The exact knife for a knife kill ("knife_karambit"), for the kill feed's icon;
	// Weapon stays "Knife" (stats and highlights group knives together).
	Item string `json:"item,omitempty"`
	// For the highlights' crowd (cheers.go): the victim was in the air, how
	// many seconds the killer had them in view (-1: not in view, through a
	// wall or smoke), and whether the kill ended its round.
	VictimInAir bool    `json:"victimInAir,omitempty"`
	SeenFor     float64 `json:"seenFor,omitempty"`
	RoundEnding bool    `json:"roundEnding,omitempty"`
}

// frameRow is a player in one frame: x, y, yaw, health, side (2|3), z, pitch (down is positive).
type frameRow = [7]float64

// Replay is the 2D replay: each player's frameRow every FrameStep ticks, null while not playing.
type Replay struct {
	Map      string         `json:"map"`
	Tickrate float64        `json:"tickrate"`
	Step     int            `json:"step"`
	Players  []ReplayPlayer `json:"players"`
	Frames   [][2]any       `json:"frames"`
	Rounds   []Round        `json:"rounds"`
	Kills    []ReplayKill   `json:"kills"`
	// Shots: [tick, player index, x, y, yaw, hit x, hit y]; the hit is null
	// for a miss (the tracer then runs along the aim).
	Shots [][7]any `json:"shots"`
	// Grenades in flight: their path from the throw to where they went off.
	Grenades []ReplayGrenade `json:"grenades"`
	// What grenades did where: smoke and fire areas while they last, and the
	// moment a flash, HE or decoy went off.
	Effects []ReplayEffect `json:"effects"`
	// Blinds: [player index, from tick, to tick].
	Blinds [][3]int `json:"blinds"`
	// The bomb: planted, defused, exploded.
	Bomb []ReplayBomb `json:"bomb"`
	// Damage taken: [tick, player index, health lost, 1 for a headshot, who did it (player index, -1 for the world)].
	Damage [][5]int `json:"damage"`
	// Who has which enemy in view: [player index, enemy index, from tick, to tick],
	// on the frames' FrameStep.
	Sees [][4]int `json:"sees,omitempty"`
	// What each player holds and carries, one row each time it changes:
	// [tick, player index, gun, bullets in the magazine, armor, helmet, defuse kit, money, has the bomb, scoped, crouching].
	Gear [][11]any `json:"gear,omitempty"`
	// Takeovers: kills a player made while controlling a bot (they had died
	// and took it over). The recorder's camera follows the bot for them.
	Takeovers []Takeover `json:"-"`
	// Each player's controller name and since when, for the recorder's camera (NameAt).
	names map[string][]nameFrom
}

// Takeover is a kill made through a bot: the killer's SteamID64 and the bot's name in the demo.
type Takeover struct {
	Tick   int
	Player string
	Bot    string
}

// BotFor is the bot the player controlled for a kill in ticks [from, to], or "".
func (r *Replay) BotFor(playerID string, from, to int) string {
	if r == nil {
		return ""
	}
	for _, t := range r.Takeovers {
		if t.Player == playerID && t.Tick >= from && t.Tick <= to {
			return t.Bot
		}
	}
	return ""
}

type rawDamage struct {
	tick, amount int
	victim       string
	attacker     string // empty: the world
	headshot     bool
}

// ReplayGrenade is one thrown grenade's flight.
type ReplayGrenade struct {
	Type    string       `json:"type"` // smoke, flash, he, molotov, decoy
	Thrower int          `json:"thrower"`
	Path    [][3]float64 `json:"path"` // [tick, x, y]
}

// ReplayEffect is a grenade going off.
type ReplayEffect struct {
	Type  string  `json:"type"` // smoke, fire, flash, he, decoy
	Start int     `json:"start"`
	End   int     `json:"end"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
}

// ReplayBomb is something that happened to the bomb.
type ReplayBomb struct {
	Tick int     `json:"tick"`
	Kind string  `json:"kind"` // planted, defused, exploded
	Site string  `json:"site"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	// Player: who planted or defused it (Steam ID 64), for the platform's
	// last-second defuse; empty for an explosion.
	Player string `json:"player,omitempty"`
}

type rawGrenade struct {
	kind    string
	thrower string
	path    [][3]float64
}

type rawGear struct {
	tick  int
	key   string
	state [9]any
}

type rawSees struct {
	viewer, enemy string
	from, to      int
}

func gearOf(pl *common.Player) [9]any {
	gun, clip, bomb := "", 0, false
	if w := pl.ActiveWeapon(); w != nil {
		gun, clip = w.String(), w.AmmoInMagazine()
	}
	for _, w := range pl.Weapons() {
		bomb = bomb || w.Type == common.EqBomb
	}
	return [9]any{gun, clip, pl.Armor(), pl.HasHelmet(), pl.HasDefuseKit(), pl.Money(), bomb, pl.IsScoped(), pl.IsDucking()}
}

type rawBlind struct {
	player     string
	start, end int
}

func grenadeKind(t common.EquipmentType) string {
	switch t {
	case common.EqSmoke:
		return "smoke"
	case common.EqFlash:
		return "flash"
	case common.EqHE:
		return "he"
	case common.EqMolotov, common.EqIncendiary:
		return "molotov"
	case common.EqDecoy:
		return "decoy"
	}
	return "other"
}

type rawShot struct {
	tick    int
	shooter string
	x, y    float64
	yaw     float64
}

type rawHit struct {
	tick     int
	attacker string
	x, y     float64
}

const flashMin = 700 * time.Millisecond

// reasonName is how a round ended, in the platform's words.
func reasonName(r events.RoundEndReason) string {
	switch r {
	case events.RoundEndReasonTargetBombed:
		return "bomb_exploded"
	case events.RoundEndReasonBombDefused:
		return "bomb_defused"
	case events.RoundEndReasonCTWin:
		return "t_killed"
	case events.RoundEndReasonTerroristsWin:
		return "ct_killed"
	case events.RoundEndReasonTargetSaved:
		return "time_ran_out"
	case events.RoundEndReasonTerroristsSurrender:
		return "t_surrender"
	case events.RoundEndReasonCTSurrender:
		return "ct_surrender"
	case events.RoundEndReasonDraw:
		return "draw"
	}
	return "other"
}

// standIn gives each bot named as a roster player that player's SteamID64.
func standIn(players []*common.Player, byName map[string]uint64) {
	for _, pl := range players {
		if sid, ok := byName[pl.Name]; ok && pl.IsBot {
			pl.SteamID64 = sid
			pl.IsBot = false
		}
	}
}

func human(p *common.Player) bool { return p != nil && !p.IsBot && p.SteamID64 > 76561197960265728 }

// replayKey is a player's key on the 2D replay: their SteamID64, or
// "bot:<name>" for a bot (bot-filled matches). False: not on the replay.
func replayKey(p *common.Player) (string, bool) {
	if human(p) {
		return id(p), true
	}
	if p != nil && p.IsBot && p.Name != "" {
		return "bot:" + p.Name, true
	}
	return "", false
}
func id(p *common.Player) string { return strconv.FormatUint(p.SteamID64, 10) }

func sideName(t common.Team) *string {
	var s string
	switch t {
	case common.TeamCounterTerrorists:
		s = "CT"
	case common.TeamTerrorists:
		s = "T"
	default:
		return nil
	}
	return &s
}

func isGun(e *common.Equipment) bool {
	if e == nil {
		return false
	}
	switch e.Class() {
	case common.EqClassPistols, common.EqClassSMG, common.EqClassHeavy, common.EqClassRifle:
		return true
	}
	return false
}

// pitch as degrees, up negative (demos store 0..360).
func pitchOf(p *common.Player) float64 {
	v := float64(p.ViewDirectionY())
	if v > 180 {
		v -= 360
	}
	return v
}

func eyes(p *common.Player) [3]float64 {
	if v, ok := p.PositionEyes(); ok {
		return [3]float64{v.X, v.Y, v.Z}
	}
	v := p.Position()
	return [3]float64{v.X, v.Y, v.Z + 64}
}

// Analyze reads a whole demo. mapName is the platform's (the demo's header
// is not always exposed by the parser).
// pair keys what a player knows about an enemy (spotted, since when) by
// their UserIDs: bots all have SteamID64 0, so against bots SteamID pairs
// collided and the stats changed with the order players were walked.
func pair(a, b *common.Player) [2]int { return [2]int{a.UserID, b.UserID} }

// Analyze reads a demo. standIns (a simulated match: SteamID64 -> roster name)
// makes each bot named as a roster player that player: Ready Up names the bot
// it plays them with, and its kills, stats and moments are theirs.
func Analyze(r io.Reader, mapName string, standIns map[string]string) (*Analysis, *Replay, error) {
	p := dem.NewParser(r)
	defer p.Close()
	gs := p.GameState()
	if len(standIns) > 0 {
		byName := map[string]uint64{}
		for sid, name := range standIns {
			if n, err := strconv.ParseUint(sid, 10, 64); err == nil && name != "" {
				byName[name] = n
			}
		}
		// Registered first, so it runs before every other handler of each event.
		p.RegisterEventHandler(func(any) { standIn(gs.Participants().All(), byName) })
	}

	var (
		liveTick  int
		live      bool
		inRound   bool
		over      bool // the last round has ended, the next has not started
		rounds    []Round
		kills     []Kill
		players   = map[string]*PlayerStats{}
		sides     = map[int]map[string]string{} // round -> player -> side
		shots     = map[string][]Shot{}
		hitTicks  = map[string][]int{}
		spotted   = map[[2]int]bool{}
		spotTick  = map[[2]int]int{}
		seenFrom  = map[[2]int]int{} // since when each player has had each enemy in view
		aim       = map[uint64][]tickYaw{}
		fights    = map[[2]int]*fight{}
		scopedAt  = map[uint64]int{}
		rawShots  []rawShot
		rawHits   []rawHit
		grenades  []rawGrenade
		effects   []ReplayEffect
		openFx    = map[int]int{} // grenade entity -> index in effects, for smokes and fires
		seenFx    = map[string]bool{}
		blinds    []rawBlind
		damage    []rawDamage
		killFlags []ReplayKill // per kill, in kills' order: the feed's markers
		bomb      []ReplayBomb
		equipCT   int
		equipT    int
		frames    = map[int]map[string]frameRow{}
		gear      []rawGear
		lastGear  = map[string][9]any{}
		sees      []rawSees
		seeing    = map[[2]string]int{} // viewer, enemy -> since when
		names     = map[string][]nameFrom{}
		botNames  = map[string]string{} // replay ids of bots (bot:<name>) -> name
		takeovers []Takeover
		lastFrame = -FrameStep
		clans     = map[int]map[string]string{} // round -> side -> the team's in-game name
	)
	// The round clock: from which tick, how many seconds; the bomb's after a plant.
	var (
		clockFrom   int
		freezeEnd   int
		clockLen    = 115.0
		bombPlanted bool
	)
	stats := func(sid string) *PlayerStats {
		s, ok := players[sid]
		if !ok {
			s = &PlayerStats{Name: sid}
			players[sid] = s
		}
		return s
	}
	named := func(pl *common.Player) *PlayerStats {
		s := stats(id(pl))
		if pl.Name != "" {
			s.Name = pl.Name
		}
		return s
	}
	reset := func() {
		liveTick = gs.IngameTick()
		over = false
		rounds, kills = nil, nil
		players = map[string]*PlayerStats{}
		sides = map[int]map[string]string{}
		clans = map[int]map[string]string{}
		shots, hitTicks = map[string][]Shot{}, map[string][]int{}
		frames = map[int]map[string]frameRow{}
		gear, lastGear, sees, seeing = nil, map[string][9]any{}, nil, map[[2]string]int{}
		botNames = map[string]string{}
		spotted = map[[2]int]bool{}
		spotTick = map[[2]int]int{}
		seenFrom = map[[2]int]int{}
		aim = map[uint64][]tickYaw{}
		fights, scopedAt = map[[2]int]*fight{}, map[uint64]int{}
		rawShots, rawHits = nil, nil
		grenades, effects, blinds, bomb, damage, killFlags = nil, nil, nil, nil, nil, nil
		openFx = map[int]int{}
	}

	// Live play: from the last match start (a restart starts it again). A demo
	// recorded from the server's TV often starts when the match already has
	// (no match start in it): then from its first round outside warmup.
	p.RegisterEventHandler(func(events.MatchStart) { reset(); live = true })
	// The server restarts the round some seconds after it ended; until then
	// the old one is still played.
	p.RegisterEventHandler(func(events.RoundStart) {
		if over {
			rounds[len(rounds)-1].OfficialEndTick = gs.IngameTick()
			over = false
		}
	})
	p.RegisterEventHandler(func(events.RoundFreezetimeEnd) {
		over = false // a demo without the round's start in it
		if !live && !gs.IsWarmupPeriod() {
			reset()
			live = true
		}
		if live && !gs.IsWarmupPeriod() {
			inRound = true
			clockFrom, clockLen, bombPlanted = gs.IngameTick(), 115, false
			freezeEnd = clockFrom
			if t, err := gs.Rules().RoundTime(); err == nil && t > 0 {
				clockLen = t.Seconds()
			}
			// What each side bought this round (bots too: it is the team's economy).
			equipCT, equipT = 0, 0
			for _, pl := range gs.Participants().Playing() {
				switch pl.Team {
				case common.TeamCounterTerrorists:
					equipCT += pl.EquipmentValueFreezeTimeEnd()
				case common.TeamTerrorists:
					equipT += pl.EquipmentValueFreezeTimeEnd()
				}
			}
		}
	})
	p.RegisterEventHandler(func(e events.RoundEnd) {
		if !live || gs.IsWarmupPeriod() {
			return
		}
		inRound, over = false, true
		start := liveTick
		if len(rounds) > 0 {
			start = rounds[len(rounds)-1].EndTick
		}
		reason := reasonName(e.Reason)
		rd := Round{Number: len(rounds) + 1, StartTick: start, EndTick: gs.IngameTick(), FreezeEndTick: freezeEnd, Winner: sideName(e.Winner), Reason: &reason, CTEquipment: equipCT, TEquipment: equipT}
		rounds = append(rounds, rd)
		roster := map[string]string{}
		for _, pl := range gs.Participants().Playing() {
			side := sideName(pl.Team)
			if !human(pl) || side == nil {
				continue
			}
			roster[id(pl)] = *side
			s := named(pl)
			s.RoundsPlayed++
			if *side == "CT" {
				s.CTRounds++
				if rd.Winner != nil && *rd.Winner == "CT" {
					s.CTRoundsWon++
				}
			} else {
				s.TRounds++
				if rd.Winner != nil && *rd.Winner == "T" {
					s.TRoundsWon++
				}
			}
			if m := pl.MoneySpentTotal(); m > s.MoneySpent {
				s.MoneySpent = m
			}
		}
		sides[rd.Number] = roster
		clans[rd.Number] = map[string]string{"CT": gs.TeamCounterTerrorists().ClanName(), "T": gs.TeamTerrorists().ClanName()}
	})

	p.RegisterEventHandler(func(e events.Kill) {
		if !live || gs.IsWarmupPeriod() || e.Victim == nil {
			return
		}
		// A bot's death counts only as a human's kill (bot-filled matches):
		// without it, the humans' frags on bots made no highlights at all.
		victimBot := !human(e.Victim)
		if victimBot && !human(e.Killer) {
			return
		}
		if e.Killer != nil && e.Killer.IsControllingBot() {
			if b := e.Killer.ControlledBot(); b != nil && b.Name != "" {
				takeovers = append(takeovers, Takeover{Tick: gs.IngameTick(), Player: id(e.Killer), Bot: b.Name})
			}
		}
		victim := "bot:" + e.Victim.Name
		if !victimBot {
			named(e.Victim)
			victim = id(e.Victim)
		}
		round, after := roundOf(rounds, over, gs.IngameTick())
		k := Kill{
			Tick:         gs.IngameTick(),
			Round:        round,
			AfterRound:   after,
			Victim:       victim,
			VictimBot:    victimBot,
			Headshot:     e.IsHeadshot,
			Penetrated:   e.PenetratedObjects > 0,
			ThroughSmoke: e.ThroughSmoke,
			VictimSide:   sideName(e.Victim.Team),
			VictimPos:    [2]float64{e.Victim.Position().X, e.Victim.Position().Y},
			Weapon:       "world",
			VictimPlace:  e.Victim.LastPlaceName(),
			TimeLeft:     max(0, int(clockLen-float64(gs.IngameTick()-clockFrom)/p.TickRate())),
			BombPlanted:  bombPlanted,
		}
		if e.Weapon != nil {
			k.Weapon = e.Weapon.String()
		}
		if w := e.Victim.ActiveWeapon(); w != nil {
			k.VictimWeapon = w.String()
		}
		k.FlashAssist, k.VictimInAir = e.AssistedFlash, e.Victim.IsAirborne()
		k.Walls = e.PenetratedObjects
		k.VictimDefusing, k.VictimPlanting, k.VictimReload = e.Victim.IsDefusing, e.Victim.IsPlanting, e.Victim.IsReloading
		if human(e.Killer) && e.Killer.SteamID64 != e.Victim.SteamID64 {
			a := id(e.Killer)
			k.Attacker = &a
			k.AttackerSide = sideName(e.Killer.Team)
			pos := [2]float64{e.Killer.Position().X, e.Killer.Position().Y}
			k.AttackerPos = &pos
			k.AttackerPlace, k.AttackerHealth = e.Killer.LastPlaceName(), e.Killer.Health()
			if key, ok := replayKey(e.Killer); ok {
				k.OneTap = oneTap(shots[key], gs.IngameTick(), p.TickRate(), k.Weapon, k.Headshot)
			}
			k.Flick = swing(aim[e.Killer.SteamID64], gs.IngameTick(), int(flickSec*p.TickRate())) >= flickDegree
			k.Crouched = e.Killer.IsDucking()
			if t, on := scopedAt[e.Killer.SteamID64]; on && isSniper(k.Weapon) && e.Killer.IsScoped() {
				k.QuickScope = float64(gs.IngameTick()-t)/p.TickRate() < quickScopeSec
			}
			if f := fights[pair(e.Killer, e.Victim)]; f != nil {
				k.Hits, k.Damage, k.VictimHealth = f.hits, f.damage, f.health
				k.FightSec = math.Round(float64(gs.IngameTick()-f.first)/p.TickRate()*100) / 100
				if key, ok := replayKey(e.Killer); ok {
					k.Shots = shotsIn(shots[key], f.first-int(fightLead*p.TickRate()), gs.IngameTick(), k.Weapon)
				}
			}
			k.Moving = speed(aim[e.Killer.SteamID64], gs.IngameTick(), int(0.15*p.TickRate()), p.TickRate()) > movingSpeed
			k.Distance = int(math.Round(e.Killer.Position().Distance(e.Victim.Position())))
			// one bullet, two kills: the killer's kill before this one was on the same tick
			if n := len(kills); n > 0 && kills[n-1].Tick == k.Tick && kills[n-1].Attacker != nil && *kills[n-1].Attacker == a {
				k.Collateral, kills[n-1].Collateral = true, true
			}
			named(e.Killer)
		}
		if human(e.Assister) {
			as := id(e.Assister)
			k.Assister = &as
			named(e.Assister)
		}
		kills = append(kills, k)
		// a dead player's fights are over, both ways
		for key := range fights {
			if key[0] == e.Victim.UserID || key[1] == e.Victim.UserID {
				delete(fights, key)
			}
		}
		flags := ReplayKill{AssistedFlash: e.AssistedFlash, NoScope: e.NoScope, AttackerBlind: e.AttackerBlind,
			InAir: e.Killer != nil && e.Killer.IsAirborne(), VictimInAir: e.Victim.IsAirborne(), SeenFor: -1,
			Item: knifeItem(e.Weapon)}
		// How long the killer had the victim in view: a snap shot is a split second.
		if e.Killer != nil {
			key := pair(e.Killer, e.Victim)
			if t0, ok := seenFrom[key]; ok && spotted[key] {
				flags.SeenFor = math.Round(float64(gs.IngameTick()-t0)/p.TickRate()*100) / 100
			}
		}
		killFlags = append(killFlags, flags)
		last := &kills[len(kills)-1]
		last.NoScope, last.AttackerBlind, last.InAir = flags.NoScope, flags.AttackerBlind, flags.InAir
		last.Snap = flags.SeenFor >= 0 && flags.SeenFor < snapSec && !last.Penetrated && !last.ThroughSmoke
	})

	p.RegisterEventHandler(func(e events.WeaponFire) {
		if !live || !inRound || !isGun(e.Weapon) {
			return
		}
		key, ok := replayKey(e.Shooter)
		if !ok {
			return
		}
		// The stats count humans only; the replay draws everyone's bullets.
		if human(e.Shooter) {
			shots[key] = append(shots[key], Shot{Tick: gs.IngameTick(), Weapon: e.Weapon.String()})
		}
		pos := e.Shooter.Position()
		rawShots = append(rawShots, rawShot{gs.IngameTick(), key, pos.X, pos.Y, float64(e.Shooter.ViewDirectionX())})
	})

	// Every hit taken, for the replay's damage numbers (any attacker, the world too).
	p.RegisterEventHandler(func(e events.PlayerHurt) {
		key, ok := replayKey(e.Player)
		if live && inRound && ok && e.HealthDamageTaken > 0 {
			by, _ := replayKey(e.Attacker)
			damage = append(damage, rawDamage{tick: gs.IngameTick(), amount: e.HealthDamageTaken, victim: key, attacker: by, headshot: e.HitGroup == events.HitGroupHead})
		}
	})

	p.RegisterEventHandler(func(e events.PlayerHurt) {
		if !live || !inRound || !human(e.Attacker) || e.Player == nil || e.Attacker.SteamID64 == e.Player.SteamID64 {
			return
		}
		s := named(e.Attacker)
		if e.Attacker.Team == e.Player.Team {
			s.TeamDamage += e.HealthDamageTaken
			return
		}
		s.Damage += e.HealthDamageTaken
		if e.Weapon != nil && e.Weapon.Class() == common.EqClassGrenade {
			s.UtilityDamage += e.HealthDamageTaken
		} else if isGun(e.Weapon) {
			tick := gs.IngameTick()
			hitTicks[id(e.Attacker)] = append(hitTicks[id(e.Attacker)], tick)
			vp := e.Player.Position()
			rawHits = append(rawHits, rawHit{tick, id(e.Attacker), vp.X, vp.Y})
			// Time to damage: the first hit on an enemy since spotting them.
			key := pair(e.Attacker, e.Player)
			f := fights[key]
			if f == nil {
				f = &fight{first: tick, health: e.Health + e.HealthDamageTaken}
				fights[key] = f
			}
			f.hits++
			f.damage += e.HealthDamageTaken
			if t0, ok := spotTick[key]; ok {
				delete(spotTick, key)
				if ms := float64(tick-t0) * 1000 / p.TickRate(); ms >= 0 && ms < 1000 {
					s.TimeToDamageSum += ms
					s.TimeToDamageSamples++
				}
			}
		}
	})

	p.RegisterEventHandler(func(e events.PlayerFlashed) {
		if !live || !inRound || !human(e.Attacker) || e.Player == nil || e.Attacker.SteamID64 == e.Player.SteamID64 {
			return
		}
		if e.FlashDuration() < flashMin {
			return
		}
		s := named(e.Attacker)
		if e.Attacker.Team == e.Player.Team {
			s.FriendliesFlashed++
		} else {
			s.EnemiesFlashed++
		}
	})

	// Grenades: each flight, and what it did where.
	p.RegisterEventHandler(func(e events.GrenadeProjectileDestroy) {
		if !live || e.Projectile == nil || e.Projectile.WeaponInstance == nil {
			return
		}
		thrower, ok := replayKey(e.Projectile.Thrower)
		if !ok {
			return
		}
		g := rawGrenade{kind: grenadeKind(e.Projectile.WeaponInstance.Type), thrower: thrower}
		last := -100
		for i, pt := range e.Projectile.Trajectory {
			// Every fourth tick is smooth enough on a radar, plus the last point.
			if pt.Tick-last >= 4 || i == len(e.Projectile.Trajectory)-1 {
				g.path = append(g.path, [3]float64{float64(pt.Tick), math.Round(pt.Position.X), math.Round(pt.Position.Y)})
				last = pt.Tick
			}
		}
		if len(g.path) > 1 {
			grenades = append(grenades, g)
		}
	})
	effect := func(kind string, e events.GrenadeEvent, lasts int) {
		if !live {
			return
		}
		tick := gs.IngameTick()
		// The same grenade can report going off twice; once is enough.
		key := fmt.Sprintf("%s:%d:%d", kind, e.GrenadeEntityID, tick)
		if seenFx[key] {
			return
		}
		seenFx[key] = true
		effects = append(effects, ReplayEffect{Type: kind, Start: tick, End: tick + lasts, X: math.Round(e.Position.X), Y: math.Round(e.Position.Y)})
		if kind == "smoke" || kind == "fire" {
			openFx[e.GrenadeEntityID] = len(effects) - 1
		}
	}
	closeFx := func(e events.GrenadeEvent) {
		if i, ok := openFx[e.GrenadeEntityID]; ok {
			effects[i].End = gs.IngameTick()
			delete(openFx, e.GrenadeEntityID)
		}
	}
	tickrate := func() int {
		if r := p.TickRate(); r > 0 {
			return int(r)
		}
		return 64
	}
	p.RegisterEventHandler(func(e events.SmokeStart) { effect("smoke", e.GrenadeEvent, 22*tickrate()) })
	p.RegisterEventHandler(func(e events.SmokeExpired) { closeFx(e.GrenadeEvent) })
	p.RegisterEventHandler(func(e events.FireGrenadeStart) { effect("fire", e.GrenadeEvent, 7*tickrate()) })
	p.RegisterEventHandler(func(e events.FireGrenadeExpired) { closeFx(e.GrenadeEvent) })
	p.RegisterEventHandler(func(e events.FlashExplode) { effect("flash", e.GrenadeEvent, tickrate()/2) })
	p.RegisterEventHandler(func(e events.HeExplode) { effect("he", e.GrenadeEvent, tickrate()/2) })
	p.RegisterEventHandler(func(e events.DecoyStart) { effect("decoy", e.GrenadeEvent, tickrate()) })

	// Who was blind, and until when.
	p.RegisterEventHandler(func(e events.PlayerFlashed) {
		blind, ok := replayKey(e.Player)
		if !live || !ok {
			return
		}
		d := e.Player.FlashDurationTimeRemaining()
		if d <= 0 {
			d = e.FlashDuration()
		}
		if d <= 0 {
			return
		}
		tick := gs.IngameTick()
		blinds = append(blinds, rawBlind{player: blind, start: tick, end: tick + int(d.Seconds()*float64(tickrate()))})
	})

	// The bomb.
	bombEvent := func(kind string, e events.BombEvent) {
		if !live {
			return
		}
		pos := gs.Bomb().Position()
		if e.Player != nil && kind == "planted" {
			pos = e.Player.Position()
		}
		site := string(rune(e.Site))
		if e.Site == 0 {
			site = ""
		}
		player := ""
		if e.Player != nil && human(e.Player) {
			player = id(e.Player)
		}
		bomb = append(bomb, ReplayBomb{Tick: gs.IngameTick(), Kind: kind, Site: site, X: math.Round(pos.X), Y: math.Round(pos.Y), Player: player})
	}
	p.RegisterEventHandler(func(e events.BombPlanted) {
		bombEvent("planted", e.BombEvent)
		clockFrom, clockLen, bombPlanted = gs.IngameTick(), 40, true
		if t, err := gs.Rules().BombTime(); err == nil && t > 0 {
			clockLen = t.Seconds()
		}
	})
	p.RegisterEventHandler(func(e events.BombDefused) { bombEvent("defused", e.BombEvent) })
	p.RegisterEventHandler(func(e events.BombExplode) { bombEvent("exploded", e.BombEvent) })

	p.RegisterEventHandler(func(events.FrameDone) {
		if !live || gs.IsWarmupPeriod() {
			return
		}
		tick := gs.IngameTick()
		playing := gs.Participants().Playing()
		// Each human's aim, tick by tick, for the last moments (flicks).
		for _, pl := range playing {
			if human(pl) && pl.IsAlive() {
				pos := pl.Position()
				h := append(aim[pl.SteamID64], tickYaw{tick, float64(pl.ViewDirectionX()), pos.X, pos.Y})
				if len(h) > 48 {
					h = h[len(h)-48:]
				}
				aim[pl.SteamID64] = h
				if _, on := scopedAt[pl.SteamID64]; pl.IsScoped() && !on {
					scopedAt[pl.SteamID64] = tick
				} else if !pl.IsScoped() {
					delete(scopedAt, pl.SteamID64)
				}
			}
		}
		if inRound {
			// Crosshair placement: when an enemy first comes into view, how
			// far the crosshair was from their head.
			for _, a := range playing {
				if !human(a) || !a.IsAlive() {
					continue
				}
				for _, e := range playing {
					if e == a || e.Team == a.Team || !e.IsAlive() {
						continue
					}
					key := pair(a, e)
					now := a.HasSpotted(e)
					if now && !spotted[key] {
						s := named(a)
						s.CrosshairAngleSum += AimError(eyes(a), pitchOf(a), float64(a.ViewDirectionX()), eyes(e))
						s.CrosshairSamples++
						spotTick[key] = tick
						seenFrom[key] = tick
					}
					spotted[key] = now
				}
			}
		}
		if tick-lastFrame >= FrameStep {
			lastFrame = tick
			f := map[string]frameRow{}
			inFrame := map[string]*common.Player{}
			for _, pl := range playing {
				if human(pl) {
					names[id(pl)] = withName(names[id(pl)], tick, controllerName(pl))
				}
				if pl == nil || !pl.IsAlive() {
					continue
				}
				// Bots are on the replay too (bot-filled matches), as
				// "bot:<name>", never in the stats.
				key := id(pl)
				if !human(pl) {
					if !pl.IsBot || pl.Name == "" {
						continue
					}
					key = "bot:" + pl.Name
					botNames[key] = pl.Name
				}
				pos := pl.Position()
				f[key] = frameRow{math.Round(pos.X), math.Round(pos.Y), math.Round(float64(pl.ViewDirectionX())), float64(pl.Health()), float64(pl.Team), math.Round(pos.Z), math.Round(pitchOf(pl)*10) / 10}
				inFrame[key] = pl
				if g := gearOf(pl); g != lastGear[key] {
					lastGear[key] = g
					gear = append(gear, rawGear{tick, key, g})
				}
			}
			now := map[[2]string]bool{}
			for ka, a := range inFrame {
				for ke, e := range inFrame {
					if a.Team != e.Team && a.HasSpotted(e) {
						now[[2]string{ka, ke}] = true
						if _, on := seeing[[2]string{ka, ke}]; !on {
							seeing[[2]string{ka, ke}] = tick
						}
					}
				}
			}
			for k, from := range seeing {
				if !now[k] {
					sees = append(sees, rawSees{k[0], k[1], from, tick})
					delete(seeing, k)
				}
			}
			frames[tick] = f
		}
	})

	if err := p.ParseToEnd(); err != nil && err != dem.ErrUnexpectedEndOfDemo {
		return nil, nil, err
	}

	lastTick := liveTick
	if len(rounds) > 0 {
		lastTick = rounds[len(rounds)-1].EndTick
	}
	// Kills after the last round's end (the game over screen) don't count.
	var counted []Kill
	var countedFlags []ReplayKill
	for i, k := range kills {
		if k.Round < len(rounds) || (k.Round == len(rounds) && !k.AfterRound) {
			counted = append(counted, k)
			if i < len(killFlags) {
				countedFlags = append(countedFlags, killFlags[i])
			}
		}
	}
	kills, killFlags = counted, countedFlags
	MarkOpeningsAndTrades(kills)
	CountKills(kills, stats)
	for _, rd := range rounds {
		CountClutches(rd, sides[rd.Number], kills, stats)
		CountKast(rd, sides[rd.Number], kills, stats)
	}
	for sid, list := range shots {
		CountShots(stats(sid), list, hitTicks[sid])
	}

	ids := make([]string, 0, len(players))
	for sid := range players {
		ids = append(ids, sid)
	}
	sort.Strings(ids)
	botIDs := make([]string, 0, len(botNames))
	for key := range botNames {
		botIDs = append(botIDs, key)
	}
	sort.Strings(botIDs)
	ids = append(ids, botIDs...)
	replay := &Replay{Map: mapName, Tickrate: p.TickRate(), Step: FrameStep, Rounds: rounds, Takeovers: takeovers, names: names}
	for _, sid := range ids {
		var name string
		if bot, ok := botNames[sid]; ok {
			name = "BOT " + bot
		} else if ps := players[sid]; ps != nil {
			name = ps.Name
		}
		replay.Players = append(replay.Players, ReplayPlayer{ID: sid, Name: name})
	}
	ticks := make([]int, 0, len(frames))
	for t := range frames {
		if t >= liveTick && t <= lastTick {
			ticks = append(ticks, t)
		}
	}
	sort.Ints(ticks)
	for _, t := range ticks {
		row := make([]any, len(ids))
		for i, sid := range ids {
			if v, ok := frames[t][sid]; ok {
				row[i] = v
			}
		}
		replay.Frames = append(replay.Frames, [2]any{t, row})
	}
	index := map[string]int{}
	for i, sid := range ids {
		index[sid] = i
	}
	// Each shot, ending where it hit when a hit by the same player came
	// within a few ticks.
	hitsBy := map[string][]rawHit{}
	for _, h := range rawHits {
		hitsBy[h.attacker] = append(hitsBy[h.attacker], h)
	}
	for _, sh := range rawShots {
		i, ok := index[sh.shooter]
		if !ok || sh.tick < liveTick || sh.tick > lastTick {
			continue
		}
		var hx, hy any
		for _, h := range hitsBy[sh.shooter] {
			if h.tick >= sh.tick && h.tick-sh.tick <= hitWindowTicks {
				hx, hy = math.Round(h.x), math.Round(h.y)
				break
			}
		}
		replay.Shots = append(replay.Shots, [7]any{sh.tick, i, math.Round(sh.x), math.Round(sh.y), math.Round(sh.yaw), hx, hy})
	}
	for _, g := range grenades {
		if i, ok := index[g.thrower]; ok && int(g.path[0][0]) >= liveTick && int(g.path[0][0]) <= lastTick {
			replay.Grenades = append(replay.Grenades, ReplayGrenade{Type: g.kind, Thrower: i, Path: g.path})
		}
	}
	for _, fx := range effects {
		if fx.Start >= liveTick && fx.Start <= lastTick {
			replay.Effects = append(replay.Effects, fx)
		}
	}
	for k, from := range seeing {
		sees = append(sees, rawSees{k[0], k[1], from, lastTick})
	}
	sort.Slice(sees, func(a, b int) bool {
		if sees[a].from != sees[b].from {
			return sees[a].from < sees[b].from
		}
		return sees[a].viewer+sees[a].enemy < sees[b].viewer+sees[b].enemy
	})
	for _, s := range sees {
		i, ok := index[s.viewer]
		j, ok2 := index[s.enemy]
		if ok && ok2 && s.to >= liveTick && s.from <= lastTick {
			replay.Sees = append(replay.Sees, [4]int{i, j, s.from, s.to})
		}
	}
	for _, g := range gear {
		if i, ok := index[g.key]; ok && g.tick >= liveTick && g.tick <= lastTick {
			st := g.state
			replay.Gear = append(replay.Gear, [11]any{g.tick, i, st[0], st[1], st[2], st[3], st[4], st[5], st[6], st[7], st[8]})
		}
	}
	for _, b := range blinds {
		if i, ok := index[b.player]; ok && b.start >= liveTick && b.start <= lastTick {
			replay.Blinds = append(replay.Blinds, [3]int{i, b.start, b.end})
		}
	}
	for _, d := range damage {
		if i, ok := index[d.victim]; ok && d.tick >= liveTick && d.tick <= lastTick {
			hs := 0
			if d.headshot {
				hs = 1
			}
			by, ok := index[d.attacker]
			if !ok {
				by = -1
			}
			replay.Damage = append(replay.Damage, [5]int{d.tick, i, d.amount, hs, by})
		}
	}
	for _, b := range bomb {
		if b.Tick >= liveTick && b.Tick <= lastTick {
			replay.Bomb = append(replay.Bomb, b)
		}
	}
	for i, k := range kills {
		rk := ReplayKill{Tick: k.Tick, Attacker: k.Attacker, Victim: k.Victim, Weapon: k.Weapon, Headshot: k.Headshot, Pos: k.VictimPos,
			Assister: k.Assister, Penetrated: k.Penetrated, ThroughSmoke: k.ThroughSmoke, Flick: k.Flick}
		if i < len(killFlags) {
			f := killFlags[i]
			rk.AssistedFlash, rk.NoScope, rk.AttackerBlind, rk.InAir = f.AssistedFlash, f.NoScope, f.AttackerBlind, f.InAir
			rk.VictimInAir, rk.SeenFor, rk.Item = f.VictimInAir, f.SeenFor, f.Item
		}
		// The kill that ended its round: the round's last kill, won by elimination.
		for _, r := range rounds {
			if k.Tick > r.StartTick && k.Tick <= r.EndTick && r.Reason != nil && (*r.Reason == reasonName(events.RoundEndReasonCTWin) || *r.Reason == reasonName(events.RoundEndReasonTerroristsWin)) {
				last := true
				for _, o := range kills {
					if o.Tick > k.Tick && o.Tick <= r.EndTick {
						last = false
						break
					}
				}
				rk.RoundEnding = last
			}
		}
		replay.Kills = append(replay.Kills, rk)
	}
	if rounds == nil {
		rounds = []Round{}
	}
	if kills == nil {
		kills = []Kill{}
	}
	return &Analysis{
		AnalyzerVersion: AnalyzerVersion,
		Map:             mapName,
		LiveTick:        liveTick,
		LastTick:        lastTick,
		Rounds:          rounds,
		Kills:           kills,
		Players:         players,
		Teams:           teamsOf(rounds, sides, clans),
	}, replay, nil
}

// teamsOf groups the players by the side they had in round one, then counts
// each group's round wins by the side it had in that round (the halves and
// overtime swap sides). A group's name is the first in-game name its side had.
func teamsOf(rounds []Round, sides map[int]map[string]string, clans map[int]map[string]string) []TeamInfo {
	first := sides[1]
	if len(first) == 0 {
		return nil
	}
	var out []TeamInfo
	for _, start := range []string{"CT", "T"} {
		t := TeamInfo{StartSide: start, Players: []string{}}
		for sid, side := range first {
			if side == start {
				t.Players = append(t.Players, sid)
			}
		}
		if len(t.Players) == 0 {
			continue
		}
		sort.Strings(t.Players)
		member := map[string]bool{}
		for _, sid := range t.Players {
			member[sid] = true
		}
		// The group's side in a round: the side most of its players had.
		sideIn := func(n int) string {
			ct, tt := 0, 0
			for sid, side := range sides[n] {
				if !member[sid] {
					continue
				}
				if side == "CT" {
					ct++
				} else {
					tt++
				}
			}
			switch {
			case ct > tt:
				return "CT"
			case tt > ct:
				return "T"
			}
			return ""
		}
		for _, r := range rounds {
			side := sideIn(r.Number)
			if side == "" {
				continue
			}
			if r.Winner != nil && *r.Winner == side {
				t.Score++
			}
			if t.Name == "" {
				t.Name = clans[r.Number][side]
			}
		}
		out = append(out, t)
	}
	return out
}

// PositionAt is where the player (their replay id) stood at the replay frame
// nearest before `tick`, within two frames; false when the replay has no frame
// with them there (dead, not yet spawned, another tick base).
func (r *Replay) PositionAt(playerID string, tick int) ([3]float64, bool) {
	if r == nil || playerID == "" {
		return [3]float64{}, false
	}
	idx := -1
	for i, p := range r.Players {
		if p.ID == playerID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return [3]float64{}, false
	}
	// Frames are in tick order: the last one at or before `tick`.
	j := sort.Search(len(r.Frames), func(i int) bool { return frameTick(r.Frames[i]) > tick }) - 1
	if j < 0 || tick-frameTick(r.Frames[j]) > 2*r.Step {
		return [3]float64{}, false
	}
	row, ok := r.Frames[j][1].([]any)
	if !ok || idx >= len(row) {
		return [3]float64{}, false
	}
	switch v := row[idx].(type) {
	case frameRow:
		return [3]float64{v[0], v[1], v[5]}, true
	case []any:
		if len(v) >= 6 {
			x, _ := v[0].(float64)
			y, _ := v[1].(float64)
			z, _ := v[5].(float64)
			return [3]float64{x, y, z}, true
		}
	}
	return [3]float64{}, false
}

func frameTick(f [2]any) int {
	switch t := f[0].(type) {
	case int:
		return t
	case float64:
		return int(t)
	}
	return 0
}

// knifeDefs: CS2's knife item definition indexes, by the icon (and class) name.
var knifeDefs = map[uint64]string{
	42: "knife", 59: "knife_t", 500: "bayonet", 503: "knife_css", 505: "knife_flip", 506: "knife_gut",
	507: "knife_karambit", 508: "knife_m9_bayonet", 509: "knife_tactical", 512: "knife_falchion",
	514: "knife_survival_bowie", 515: "knife_butterfly", 516: "knife_push", 517: "knife_cord",
	518: "knife_canis", 519: "knife_ursus", 520: "knife_gypsy_jackknife", 521: "knife_outdoor",
	522: "knife_stiletto", 523: "knife_widowmaker", 525: "knife_skeleton", 526: "knife_kukri",
}

// knifeItem is the exact knife of a knife kill ("knife_karambit"), from the
// weapon entity's item definition index; "" for anything else or unknown.
func knifeItem(w *common.Equipment) string {
	if w == nil || w.Type != common.EqKnife || w.Entity == nil {
		return ""
	}
	v, ok := w.Entity.PropertyValue("m_AttributeManager.m_Item.m_iItemDefinitionIndex")
	if !ok {
		return ""
	}
	return knifeDefs[uint64(v.UInt32())]
}
