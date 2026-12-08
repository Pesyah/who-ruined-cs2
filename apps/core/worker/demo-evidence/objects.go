package main

import (
	demo "github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/common"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/constants"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/events"
	st "github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/sendtables"
)

type hostageState struct {
	EntityID   int     `json:"entityId"`
	Generation int     `json:"generation"`
	Tick       int     `json:"tick"`
	Before     byte    `json:"before"`
	After      byte    `json:"after"`
	LeaderID   *string `json:"leaderId"`
}

type itemTransfer struct {
	EntityID      int    `json:"entityId"`
	Generation    int    `json:"generation"`
	DefinitionID  int    `json:"definitionId"`
	PreviousOwner string `json:"previousOwnerId"`
	NewOwner      string `json:"newOwnerId"`
	DropTick      int    `json:"dropTick"`
	PickupTick    int    `json:"pickupTick"`
}

func installObjectHistory(p *demo.Parser, out *evidence) func() {
	// Read the leader after the frame, when a newly updated handle can be resolved.
	type pendingHostage struct {
		row     hostageState
		hostage *common.Hostage
	}
	var pending []pendingHostage
	activeHostages := map[*st.Entity]struct{}{}
	hostageStates := map[*st.Entity]common.HostageState{}
	p.RegisterEventHandler(func(e events.HostageStateChanged) {
		if e.Hostage == nil || e.Hostage.Entity == nil || e.Hostage.Entity.ID() <= 0 ||
			e.OldState > common.HostageStateDead || e.NewState > common.HostageStateDead ||
			len(out.HostageStates)+len(pending) >= 512 {
			return
		}
		tick := p.GameState().IngameTick()
		if tick < 0 {
			return
		}
		previous, known := hostageStates[e.Hostage.Entity]
		if !known || previous != e.OldState {
			return
		}
		hostageStates[e.Hostage.Entity] = e.NewState
		pending = append(pending, pendingHostage{hostageState{e.Hostage.Entity.ID(), e.Hostage.Entity.SerialNum(),
			tick, byte(e.OldState), byte(e.NewState), nil}, e.Hostage})
	})
	p.RegisterEventHandler(func(events.DataTablesParsed) {
		if class := p.ServerClasses().FindByName("CHostage"); class != nil {
			class.OnEntityCreated(func(entity *st.Entity) {
				activeHostages[entity] = struct{}{}
				entity.OnLeavePVS(func() { delete(hostageStates, entity) })
				entity.OnDestroy(func() { delete(activeHostages, entity); delete(hostageStates, entity) })
			})
		}
		for _, class := range p.ServerClasses().All() {
			hasItem, hasClip := false, false
			for _, name := range class.PropertyEntries() {
				hasItem = hasItem || name == "m_iItemDefinitionIndex"
				hasClip = hasClip || name == "m_iClip1"
			}
			if hasItem && hasClip {
				class.OnEntityCreated(func(entity *st.Entity) { bindOwnership(p, entity, out) })
			}
		}
	})
	return func() {
		for _, observed := range pending {
			// A later transition of the same hostage on this packet would make
			// resolving the earlier leader from the final packet state ambiguous.
			if observed.hostage.State() == common.HostageState(observed.row.After) {
				if leader := observed.hostage.Leader(); leader != nil {
					if id := validPlayerID(leader.SteamID64); id != "" {
						observed.row.LeaderID = &id
					}
				}
			}
			out.HostageStates = append(out.HostageStates, observed.row)
		}
		pending = pending[:0]
		for entity := range activeHostages {
			if entity.InPVS() {
				value, _ := entity.PropertyValue("m_nHostageState")
				if state, ok := value.Any.(int32); ok && state >= 0 && state <= 7 {
					hostageStates[entity] = common.HostageState(state)
				}
			}
		}
	}
}

func bindOwnership(p *demo.Parser, entity *st.Entity, out *evidence) {
	prop := entity.Property("m_hOwnerEntity")
	if prop == nil || entity.ID() <= 0 {
		return
	}
	previousOwner, droppedBy, dropTick := "", "", 0
	entity.OnLeavePVS(func() { previousOwner, droppedBy = "", "" })
	observe := func(data st.PropertyValue) {
		handle, available := data.Any.(uint64)
		if !available || !entity.InPVS() {
			previousOwner, droppedBy = "", ""
			return
		}
		tick := p.GameState().IngameTick()
		if tick < 0 {
			return
		}
		if handle == constants.InvalidEntityHandleSource2 {
			if previousOwner != "" {
				droppedBy, dropTick = previousOwner, tick
			}
			previousOwner = ""
			return
		}
		player := p.GameState().Participants().FindByPawnHandle(handle)
		if player == nil {
			previousOwner, droppedBy = "", ""
			return
		}
		now := validPlayerID(player.SteamID64)
		if now == "" {
			previousOwner, droppedBy = "", ""
			return
		}
		from, when := droppedBy, dropTick
		if previousOwner != "" {
			from, when = previousOwner, tick
		}
		if from != "" && from != now && len(out.ItemTransfers) < 4096 {
			definition, _ := entity.PropertyValue("m_iItemDefinitionIndex")
			if item, ok := definition.Any.(uint64); ok && item > 0 && item <= 0xffff {
				out.ItemTransfers = append(out.ItemTransfers, itemTransfer{entity.ID(), entity.SerialNum(),
					int(item), from, now, when, tick})
			}
		}
		previousOwner, droppedBy = now, ""
	}
	observe(prop.Value())
	prop.OnUpdate(observe)
}

func refundBalances(p *demo.Parser, out *evidence) func() {
	type balance struct {
		controller    *st.Entity
		amount, spent int
	}
	previous := map[string]balance{}
	lastTick, lastRound, cursor := -2, -1, 0
	return func() {
		state := p.GameState()
		tick, round := state.IngameTick(), state.TotalRoundsPlayed()
		current := make(map[string]balance, 10)
		// Read both wallet and round spend from the controller. On tick gaps or
		// controller changes the observations cannot bind the same transaction.
		for _, player := range state.Participants().Playing() {
			if player.Entity == nil {
				continue
			}
			cash, _ := player.Entity.PropertyValue("m_pInGameMoneyServices.m_iAccount")
			spend, _ := player.Entity.PropertyValue("m_pInGameMoneyServices.m_iCashSpentThisRound")
			amount, amountKnown := cash.Any.(int32)
			spent, spentKnown := spend.Any.(int32)
			if id := validPlayerID(player.SteamID64); id != "" && amountKnown && spentKnown && amount >= 0 && spent >= 0 {
				current[id] = balance{player.Entity, int(amount), int(spent)}
			}
		}
		unique := map[string]int{}
		for _, row := range out.Refunds[cursor:] {
			unique[row.PlayerID]++
		}
		for i := cursor; i < len(out.Refunds); i++ {
			row := &out.Refunds[i]
			before, hasBefore := previous[row.PlayerID]
			after, hasAfter := current[row.PlayerID]
			if row.Tick == tick && tick == lastTick+1 && round == lastRound && row.EntityID != nil &&
				unique[row.PlayerID] == 1 && hasBefore && hasAfter && after.controller == before.controller &&
				after.amount > before.amount && before.spent-after.spent == after.amount-before.amount {
				row.Money = &refundMoney{before.amount, after.amount, before.spent, after.spent}
			}
		}
		cursor, previous, lastTick, lastRound = len(out.Refunds), current, tick, round
	}
}
