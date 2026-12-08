package main

import (
	"fmt"
	"math"
	"strings"

	demo "github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/common"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/events"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/msg"
)

type localParticipant struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Team     int    `json:"side"`
	Teammate string `json:"teammateSteamId,omitempty"`
	Starts   []int  `json:"liveStarts,omitempty"`
}

type participantEvent struct {
	Kind     string         `json:"eventName"`
	Tick     int            `json:"tick"`
	Actor    string         `json:"actorId,omitempty"`
	Target   string         `json:"targetId,omitempty"`
	Assister string         `json:"assisterId,omitempty"`
	Fields   map[string]any `json:"fields"`
}

func installParticipantRead(p *demo.Parser, out *evidence) {
	descriptors := map[int32]*msg.CMsgSource1LegacyGameEventListDescriptorT{}
	participants := map[string]*localParticipant{}
	id := func(player *common.Player) string {
		if player == nil {
			return ""
		}
		if steam := validPlayerID(player.SteamID64); steam != "" {
			return steam
		}
		if player.Entity == nil || player.Entity.ID() <= 0 ||
			(player.Team != common.TeamTerrorists && player.Team != common.TeamCounterTerrorists) {
			return ""
		}
		key := fmt.Sprintf("local_%d_%d", player.Entity.ID(), player.Entity.SerialNum())
		if participants[key] == nil && len(participants) < 64 {
			name := player.Name
			if name == "" || len(name) > 160 {
				name = "Player " + key
			}
			row := &localParticipant{ID: key, Name: name, Team: int(player.Team)}
			for _, teammate := range p.GameState().Participants().Playing() {
				if teammate.Team == player.Team {
					if steam := validPlayerID(teammate.SteamID64); steam != "" {
						row.Teammate = steam
						break
					}
				}
			}
			participants[key] = row
			out.LocalParticipants = append(out.LocalParticipants, row)
		}
		if participants[key] == nil {
			return ""
		}
		return key
	}
	controlled := func(player *common.Player) string {
		local := id(player)
		if !strings.HasPrefix(local, "local_") || !player.IsBot {
			return local
		}
		var taker string
		for _, candidate := range p.GameState().Participants().Playing() {
			if steam := validPlayerID(candidate.SteamID64); steam != "" && candidate.IsControllingBot() && candidate.ControlledBot() == player {
				if taker != "" {
					return ""
				}
				taker = steam
			}
		}
		if taker != "" {
			return taker
		}
		return local
	}
	p.RegisterEventHandler(func(events.RoundFreezetimeEnd) {
		tick := p.GameState().IngameTick()
		if tick < 0 || p.GameState().IsWarmupPeriod() {
			return
		}
		for _, player := range p.GameState().Participants().Playing() {
			if player.SteamID64 == 0 && player.IsAlive() {
				key := controlled(player)
				if row := participants[key]; row != nil && len(row.Starts) < 128 {
					row.Starts = append(row.Starts, tick)
				}
			}
		}
	})
	p.RegisterNetMessageHandler(func(rows *msg.CMsgSource1LegacyGameEventList) {
		for _, row := range rows.GetDescriptors() {
			descriptors[row.GetEventid()] = row
		}
	})
	p.RegisterNetMessageHandler(func(row *msg.CMsgSource1LegacyGameEvent) {
		descriptor := descriptors[row.GetEventid()]
		name := descriptor.GetName()
		switch name {
		case "player_hurt", "player_death", "player_blind", "player_spawn", "player_team", "player_disconnect",
			"player_connect", "player_connect_full", "bot_takeover", "item_equip", "item_pickup", "item_drop",
			"weapon_fire", "weapon_reload", "bomb_beginplant", "bomb_planted", "bomb_begindefuse", "bomb_defused",
			"hostage_follows", "hostage_stops_following", "hostage_hurt", "hostage_killed", "hostage_rescued",
			"flashbang_detonate", "hegrenade_detonate", "inferno_startburn", "smokegrenade_detonate", "decoy_started":
		default:
			return
		}
		tick := p.GameState().IngameTick()
		if tick < 0 || len(out.ParticipantEvents) >= 12000 || len(descriptor.GetKeys()) != len(row.GetKeys()) {
			return
		}
		values := make(map[string]*msg.CMsgSource1LegacyGameEventKeyT)
		for index, key := range descriptor.GetKeys() {
			values[key.GetName()] = row.GetKeys()[index]
		}
		byUser := p.GameState().Participants().AllByUserID()
		find := func(user, pawn string) *common.Player {
			var viaPawn, viaUser *common.Player
			if v := values[pawn]; v != nil && v.GetValLong() > 0 {
				viaPawn = p.GameState().Participants().FindByPawnHandle(uint64(v.GetValLong()))
			}
			if v := values[user]; v != nil && v.ValShort != nil && v.GetValShort() >= 0 && v.GetValShort()&255 != 255 {
				viaUser = byUser[int(v.GetValShort()&255)]
			}
			if viaPawn != nil && viaUser != nil && viaPawn != viaUser && viaUser.ControlledBot() != viaPawn {
				return nil
			}
			if viaPawn != nil {
				return viaPawn
			}
			return viaUser
		}
		subject := find("userid", "userid_pawn")
		actor, target, assister := subject, (*common.Player)(nil), (*common.Player)(nil)
		if name == "player_hurt" || name == "player_death" || name == "player_blind" {
			actor, target, assister = find("attacker", "attacker_pawn"), subject, find("assister", "assister_pawn")
		}
		if name == "bot_takeover" && actor != nil {
			target = actor.ControlledBot()
		}
		actorID, targetID, assisterID := controlled(actor), controlled(target), controlled(assister)
		if name == "bot_takeover" {
			targetID = id(target)
		}
		local := strings.HasPrefix(id(actor), "local_") || strings.HasPrefix(id(target), "local_") || strings.HasPrefix(id(assister), "local_")
		if !local && (actorID == "" || (name != "item_pickup" && name != "item_drop" && name != "item_equip")) {
			return
		}
		fields := map[string]any{}
		for _, key := range []string{"weapon", "item", "site"} {
			if v := values[key]; v != nil && v.ValString != nil && len(v.GetValString()) <= 64 {
				fields[key] = v.GetValString()
			}
		}
		for _, key := range []string{"defindex", "health", "armor", "dmg_health", "dmg_armor", "hitgroup", "entityid", "team"} {
			if v := values[key]; v != nil {
				switch {
				case v.ValLong != nil:
					fields[key] = v.GetValLong()
				case v.ValShort != nil:
					fields[key] = v.GetValShort()
				case v.ValByte != nil:
					fields[key] = v.GetValByte()
				}
			}
		}
		for _, key := range []string{"x", "y", "z", "blind_duration"} {
			if v := values[key]; v != nil && v.ValFloat != nil && !math.IsNaN(float64(v.GetValFloat())) && !math.IsInf(float64(v.GetValFloat()), 0) {
				fields[key] = v.GetValFloat()
			}
		}
		for _, key := range []string{"headshot", "assistedflash", "haskit"} {
			if v := values[key]; v != nil && v.ValBool != nil {
				fields[key] = v.GetValBool()
			}
		}
		out.ParticipantEvents = append(out.ParticipantEvents, participantEvent{name, tick, actorID, targetID, assisterID, fields})
	})
}
