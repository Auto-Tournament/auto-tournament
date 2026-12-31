package main

import (
	"math"
	"strings"
)

// AnalyzerVersion goes up when the numbers change meaning; the platform
// re-queues older analyses. 10: bots' damage, bullets, grenades and blinds on the replay.
// 11: damage to teammates (TeamDamage).
// 12: kills after a round's end are the ended round's (AfterRound), not the next one's.
// 13: the replay has each player's pitch and who did each hit.
const AnalyzerVersion = 13

const (
	// TradeTicks: the killer dies to the victim's team within five seconds.
	TradeTicks = 5 * 64
	// sprayGapTicks: shots from one gun this close together are one spray.
	sprayGapTicks = 16
	// sprayFromBullet: from this bullet of a spray on (0-based), a hit counts as spray control.
	sprayFromBullet = 3
	// hitWindowTicks: a hit belongs to the latest shot up to this many ticks before it.
	hitWindowTicks = 4
	// FrameStep: one 2D replay frame every 16 ticks (4 per second at 64 tick).
	FrameStep = 16
)

// Round is one played round. Number is 1-based.
type Round struct {
	Number    int     `json:"number"`
	StartTick int     `json:"startTick"`
	EndTick   int     `json:"endTick"`
	Winner    *string `json:"winner"`
	Reason    *string `json:"reason"`
	// Each side's equipment value when the freeze time ended (its buy).
	CTEquipment int `json:"ctEquipment"`
	TEquipment  int `json:"tEquipment"`
	// When the freeze time ended and the round clock started. 0 if the demo doesn't show it.
	FreezeEndTick int `json:"freezeEndTick,omitempty"`
	// When the server started the next round: the players play on from EndTick
	// to here. 0 for the last round, or if the demo doesn't show it.
	OfficialEndTick int `json:"officialEndTick,omitempty"`
}

// roundOf is the round a death at tick belongs to, and whether it came after
// that round was decided. over: the last of rounds has ended and the next one
// has not started.
func roundOf(rounds []Round, over bool, tick int) (number int, after bool) {
	if n := len(rounds); over && n > 0 {
		return n, tick > rounds[n-1].EndTick
	}
	return len(rounds) + 1, false
}

// Kill is one death, with who traded it.
type Kill struct {
	Tick  int `json:"tick"`
	Round int `json:"round"`
	// AfterRound: made after Round was decided, before the next one started. It
	// counts as a kill and a death, as on CS2's scoreboard, but not towards
	// what happened in the round: openings, trades, multi-kills, clutches, KAST.
	AfterRound bool    `json:"afterRound,omitempty"`
	Attacker   *string `json:"attacker"`
	Victim     string  `json:"victim"`
	// VictimBot: a bot died (bot-filled matches). Victim is then "bot:<name>"
	// and the kill counts for the human who made it, never as a death.
	VictimBot    bool    `json:"victimBot,omitempty"`
	Assister     *string `json:"assister"`
	Weapon       string  `json:"weapon"`
	Headshot     bool    `json:"headshot"`
	Penetrated   bool    `json:"penetrated"`
	ThroughSmoke bool    `json:"throughSmoke"`
	// CS2's kill feed marks, for the highlights' scoring.
	NoScope       bool        `json:"noScope,omitempty"`
	AttackerBlind bool        `json:"attackerBlind,omitempty"`
	InAir         bool        `json:"inAir,omitempty"`
	OneTap        bool        `json:"oneTap,omitempty"`      // the only bullet he fired then, a headshot (oneTap)
	Flick         bool        `json:"flick,omitempty"`       // his aim swung flickDegree or more just before (swing)
	Snap          bool        `json:"snap,omitempty"`        // the victim was in his view under snapSec
	FlashAssist   bool        `json:"flashAssist,omitempty"` // the victim was flashed by the killer's team
	VictimInAir   bool        `json:"victimInAir,omitempty"`
	Collateral    bool        `json:"collateral,omitempty"` // one bullet, two or more kills (same killer, same tick)
	Moving        bool        `json:"moving,omitempty"`     // the killer was running (over movingSpeed)
	Distance      int         `json:"distance,omitempty"`   // killer to victim, in game units
	VictimWeapon  string      `json:"victimWeapon,omitempty"`
	AttackerSide  *string     `json:"attackerSide"`
	VictimSide    *string     `json:"victimSide"`
	AttackerPos   *[2]float64 `json:"attackerPos"`
	VictimPos     [2]float64  `json:"victimPos"`
	// Opening: the round's first kill.
	Opening bool `json:"opening"`
	// Trade: this kill avenged a teammate who died in the last five seconds.
	Trade bool `json:"trade"`
	// Traded: the victim was avenged within five seconds.
	Traded bool `json:"traded"`
	// The moment as a caster would describe it: where (the map's place
	// names), the killer's health after the kill, seconds left on the round
	// clock (the bomb's once planted).
	AttackerPlace  string `json:"attackerPlace,omitempty"`
	VictimPlace    string `json:"victimPlace,omitempty"`
	AttackerHealth int    `json:"attackerHealth,omitempty"`
	TimeLeft       int    `json:"timeLeft"`
	BombPlanted    bool   `json:"bombPlanted,omitempty"`
	// The fight: the killer's shots with this gun from just before his first hit
	// on the victim to the kill, his hits and damage on him, the victim's health
	// before that first hit, and how long it took (seconds).
	Shots          int     `json:"shots,omitempty"`
	Hits           int     `json:"hits,omitempty"`
	Damage         int     `json:"damage,omitempty"`
	VictimHealth   int     `json:"victimHealth,omitempty"`
	FightSec       float64 `json:"fightSec,omitempty"`
	Walls          int     `json:"walls,omitempty"`      // objects the killing bullet went through
	Crouched       bool    `json:"crouched,omitempty"`   // the killer, at the kill
	QuickScope     bool    `json:"quickScope,omitempty"` // a sniper shot under quickScopeSec after scoping in
	VictimDefusing bool    `json:"victimDefusing,omitempty"`
	VictimPlanting bool    `json:"victimPlanting,omitempty"`
	VictimReload   bool    `json:"victimReload,omitempty"`
}

// PlayerStats are one player's numbers on the map.
type PlayerStats struct {
	Name              string  `json:"name"`
	RoundsPlayed      int     `json:"roundsPlayed"`
	Kills             int     `json:"kills"`
	Deaths            int     `json:"deaths"`
	Assists           int     `json:"assists"`
	Damage            int     `json:"damage"`
	HeadshotKills     int     `json:"headshotKills"`
	OpeningKills      int     `json:"openingKills"`
	OpeningDeaths     int     `json:"openingDeaths"`
	TradeKills        int     `json:"tradeKills"`
	TradedDeaths      int     `json:"tradedDeaths"`
	ClutchesPlayed    int     `json:"clutchesPlayed"`
	ClutchesWon       int     `json:"clutchesWon"`
	MultiKills        [5]int  `json:"multiKills"` // rounds with 1..5 kills
	CTRounds          int     `json:"ctRounds"`
	CTRoundsWon       int     `json:"ctRoundsWon"`
	TRounds           int     `json:"tRounds"`
	TRoundsWon        int     `json:"tRoundsWon"`
	MoneySpent        int     `json:"moneySpent"`
	Shots             int     `json:"shots"`
	Hits              int     `json:"hits"`
	SprayShots        int     `json:"sprayShots"`
	SprayHits         int     `json:"sprayHits"`
	CrosshairAngleSum float64 `json:"crosshairAngleSum"` // degrees off the head when the enemy came into view, summed
	CrosshairSamples  int     `json:"crosshairSamples"`
	EnemiesFlashed    int     `json:"enemiesFlashed"`
	FriendliesFlashed int     `json:"friendliesFlashed"`
	UtilityDamage     int     `json:"utilityDamage"`
	// TeamDamage: HP taken off teammates, by any weapon (not counted in Damage).
	TeamDamage int `json:"teamDamage"`
	// KastRounds: rounds with a kill, an assist, survival or a traded death.
	KastRounds int `json:"kastRounds"`
	// Time to damage: from first seeing an enemy to first hurting them, in
	// ms, for spots answered within a second.
	TimeToDamageSum     float64 `json:"timeToDamageSum"`
	TimeToDamageSamples int     `json:"timeToDamageSamples"`
}

// Shot is one bullet fired from a gun.
type Shot struct {
	Tick   int
	Weapon string
}

// oneTapSec is how far back a one-tap looks for other shots: one bullet in this
// long, and it killed.
const oneTapSec = 1.0

// oneTap says whether a kill at `tick` was a one-tap: a headshot with a gun that
// isn't a sniper rifle or a shotgun, and the killer's only shot with it in the
// oneTapSec before (shots are his, in tick order). A headshot after a missed
// first bullet is not one.
func oneTap(shots []Shot, tick int, rate float64, weapon string, headshot bool) bool {
	if !headshot || !isTapGun(weapon) {
		return false
	}
	n := 0
	for i := len(shots) - 1; i >= 0 && float64(tick-shots[i].Tick) <= oneTapSec*rate; i-- {
		if shots[i].Tick <= tick && shots[i].Weapon == weapon {
			n++
		}
	}
	return n == 1
}

func isTapGun(weapon string) bool {
	switch weapon {
	case "AWP", "SSG 08", "G3SG1", "SCAR-20", "Nova", "XM1014", "Sawed-Off", "MAG-7", "world":
		return false
	}
	return !strings.HasPrefix(weapon, "Knife") && !strings.Contains(weapon, "Grenade") && weapon != "Molotov"
}

// A flick: the killer's aim swung at least flickDegree in the flickSec before
// the kill. A snap: the victim was in his view for less than snapSec.
const (
	flickDegree = 20.0 // pros pre-aim: median 2°, 20°+ on 3 of 121 kills in a pro Mirage
	flickSec    = 0.3
	snapSec     = 0.3
	movingSpeed = 150.0 // units a second: walking is 130 or less
)

const (
	quickScopeSec = 0.35
	fightLead     = 1.0 // seconds of shots before the first hit that count to the fight
)

// fight is one attacker's hits on one victim, since the first.
type fight struct {
	first, hits, damage, health int
}

// shotsIn counts the shots with `weapon` from `from` to `to` (ticks; shots in tick order).
func shotsIn(shots []Shot, from, to int, weapon string) int {
	n := 0
	for i := len(shots) - 1; i >= 0 && shots[i].Tick >= from; i-- {
		if shots[i].Tick <= to && shots[i].Weapon == weapon {
			n++
		}
	}
	return n
}

func isSniper(weapon string) bool {
	return weapon == "AWP" || weapon == "SSG 08" || weapon == "G3SG1" || weapon == "SCAR-20"
}

// tickYaw is where a player looked (yaw, degrees) and stood on one tick.
type tickYaw struct {
	tick int
	yaw  float64
	x, y float64
}

// speed is how fast the player moved over the last `within` ticks before `tick`, in units a second.
func speed(aim []tickYaw, tick, within int, rate float64) float64 {
	end := -1
	for i := len(aim) - 1; i >= 0; i-- {
		if aim[i].tick <= tick {
			end = i
			break
		}
	}
	start := end
	for start > 0 && aim[end].tick-aim[start-1].tick <= within {
		start--
	}
	if end < 0 || start == end {
		return 0
	}
	dt := float64(aim[end].tick-aim[start].tick) / rate
	return math.Hypot(aim[end].x-aim[start].x, aim[end].y-aim[start].y) / dt
}

// swing is how far the aim moved, in degrees, from any moment in the `within`
// ticks before `tick` to where it was at `tick` (aim: one player's, in tick order).
func swing(aim []tickYaw, tick, within int) float64 {
	end := -1
	for i := len(aim) - 1; i >= 0; i-- {
		if aim[i].tick <= tick {
			end = i
			break
		}
	}
	if end < 0 {
		return 0
	}
	most := 0.0
	for i := end - 1; i >= 0 && aim[end].tick-aim[i].tick <= within; i-- {
		d := math.Mod(math.Abs(aim[end].yaw-aim[i].yaw), 360)
		if d > 180 {
			d = 360 - d
		}
		most = math.Max(most, d)
	}
	return most
}

// AimError is the angle in degrees between where (pitch, yaw) looks from eye
// and the point target. Source angles: pitch down is positive.
func AimError(eye [3]float64, pitch, yaw float64, target [3]float64) float64 {
	dx, dy, dz := target[0]-eye[0], target[1]-eye[1], target[2]-eye[2]
	l := math.Sqrt(dx*dx + dy*dy + dz*dz)
	if l == 0 {
		return 0
	}
	p := pitch * math.Pi / 180
	y := yaw * math.Pi / 180
	vx, vy, vz := math.Cos(p)*math.Cos(y), math.Cos(p)*math.Sin(y), -math.Sin(p)
	dot := (vx*dx + vy*dy + vz*dz) / l
	return math.Acos(math.Max(-1, math.Min(1, dot))) * 180 / math.Pi
}

// MarkOpeningsAndTrades sets Opening, Trade and Traded on kills in tick order.
func MarkOpeningsAndTrades(kills []Kill) {
	seen := map[int]bool{}
	for i := range kills {
		if !seen[kills[i].Round] && !kills[i].AfterRound {
			kills[i].Opening = true
			seen[kills[i].Round] = true
		}
	}
	for i := range kills {
		k := &kills[i]
		if k.Attacker == nil || k.AfterRound || sameSide(k.AttackerSide, k.VictimSide) {
			continue
		}
		for j := i + 1; j < len(kills); j++ {
			a := &kills[j]
			if a.Round != k.Round || a.AfterRound || a.Tick-k.Tick > TradeTicks {
				break
			}
			if a.Victim == *k.Attacker && a.Attacker != nil && sameSide(a.AttackerSide, k.VictimSide) {
				a.Trade = true
				k.Traded = true
				break
			}
		}
	}
}

func sameSide(a, b *string) bool { return a != nil && b != nil && *a == *b }

// CountKills adds kills, deaths, openings, trades and multi-kills to stats.
func CountKills(kills []Kill, stats func(id string) *PlayerStats) {
	perRound := map[int]map[string]int{}
	for _, k := range kills {
		if !k.VictimBot {
			v := stats(k.Victim)
			v.Deaths++
			if k.Opening && k.Attacker != nil {
				v.OpeningDeaths++
			}
			if k.Traded {
				v.TradedDeaths++
			}
		}
		if k.Assister != nil && (k.Attacker == nil || *k.Assister != *k.Attacker) {
			stats(*k.Assister).Assists++
		}
		if k.Attacker == nil || sameSide(k.AttackerSide, k.VictimSide) {
			continue
		}
		a := stats(*k.Attacker)
		a.Kills++
		if k.Headshot {
			a.HeadshotKills++
		}
		if k.Opening {
			a.OpeningKills++
		}
		if k.Trade {
			a.TradeKills++
		}
		if k.AfterRound {
			continue
		}
		if perRound[k.Round] == nil {
			perRound[k.Round] = map[string]int{}
		}
		perRound[k.Round][*k.Attacker]++
	}
	for _, players := range perRound {
		for id, n := range players {
			if n > 5 {
				n = 5
			}
			stats(id).MultiKills[n-1]++
		}
	}
}

// CountClutches: the first moment one side is down to one player while the
// other still has someone, that player is in a 1vX; won if the side won.
func CountClutches(round Round, roster map[string]string, kills []Kill, stats func(id string) *PlayerStats) {
	alive := map[string]map[string]bool{"CT": {}, "T": {}}
	for id, side := range roster {
		if alive[side] != nil {
			alive[side][id] = true
		}
	}
	clutcher := map[string]string{}
	for _, k := range kills {
		if k.Round != round.Number || k.AfterRound {
			continue
		}
		delete(alive["CT"], k.Victim)
		delete(alive["T"], k.Victim)
		for _, side := range []string{"CT", "T"} {
			other := "T"
			if side == "T" {
				other = "CT"
			}
			if _, done := clutcher[side]; !done && len(alive[side]) == 1 && len(alive[other]) >= 1 {
				for id := range alive[side] {
					clutcher[side] = id
				}
			}
		}
	}
	for side, id := range clutcher {
		s := stats(id)
		s.ClutchesPlayed++
		if round.Winner != nil && *round.Winner == side {
			s.ClutchesWon++
		}
	}
}

// CountShots adds shots, hits and spray control from one player's shots (in
// tick order) and the ticks they hurt an enemy with a gun.
func CountShots(s *PlayerStats, shots []Shot, hitTicks []int) {
	bullet := make([]int, len(shots))
	for i := range shots {
		if i > 0 && shots[i].Weapon == shots[i-1].Weapon && shots[i].Tick-shots[i-1].Tick <= sprayGapTicks {
			bullet[i] = bullet[i-1] + 1
		}
	}
	s.Shots += len(shots)
	for i := range shots {
		if bullet[i] >= sprayFromBullet {
			s.SprayShots++
		}
	}
	hit := map[int]bool{}
	for _, t := range hitTicks {
		for i := len(shots) - 1; i >= 0; i-- {
			if shots[i].Tick <= t && t-shots[i].Tick <= hitWindowTicks {
				hit[i] = true
				break
			}
			if shots[i].Tick < t-hitWindowTicks {
				break
			}
		}
	}
	s.Hits += len(hit)
	for i := range hit {
		if bullet[i] >= sprayFromBullet {
			s.SprayHits++
		}
	}
}

// CountKast adds a KAST round to each player on the roster who got a kill
// or an assist, survived, or whose death was traded.
func CountKast(round Round, roster map[string]string, kills []Kill, stats func(id string) *PlayerStats) {
	good := map[string]bool{}
	died := map[string]bool{}
	for _, k := range kills {
		if k.Round != round.Number || k.AfterRound {
			continue
		}
		died[k.Victim] = true
		if k.Traded {
			good[k.Victim] = true
		}
		if k.Attacker != nil && !sameSide(k.AttackerSide, k.VictimSide) {
			good[*k.Attacker] = true
		}
		if k.Assister != nil {
			good[*k.Assister] = true
		}
	}
	for id := range roster {
		if good[id] || !died[id] {
			stats(id).KastRounds++
		}
	}
}
