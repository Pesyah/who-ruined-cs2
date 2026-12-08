// Command wrc-demo-evidence reads Source 2 evidence not exposed by the Node adapter.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"slices"
	"strconv"

	demo "github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/events"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/msg"
	st "github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/sendtables"
)

type patch struct {
	Burning  *bool       `json:"burning"`
	Position *[3]float64 `json:"position"`
}

type sample struct {
	Tick       int     `json:"tick"`
	Through    int     `json:"throughTick"`
	Count      *int    `json:"count"`
	Continuous bool    `json:"continuous"`
	Patches    []patch `json:"patches"`
}

type inferno struct {
	ID      int      `json:"entityId"`
	Serial  int      `json:"generation"`
	Start   int      `json:"startTick"`
	Deleted *int     `json:"deletedTick"`
	FireOut *int     `json:"fireOutTick"`
	Samples []sample `json:"samples"`
	pvsGap  bool
}

type connection struct {
	RowIndex   int    `json:"rowIndex"`
	Tick       int    `json:"tick"`
	ServerTick *int32 `json:"serverTick"`
	PlayerID   string `json:"playerId"`
	EventName  string `json:"eventName"`
}

type refund struct {
	Tick     int          `json:"tick"`
	PlayerID string       `json:"playerId"`
	Item     string       `json:"item"`
	EntityID *int         `json:"entityId"`
	Money    *refundMoney `json:"money,omitempty"`
}

type refundMoney struct {
	BalanceBefore int `json:"balanceBefore"`
	BalanceAfter  int `json:"balanceAfter"`
	SpentBefore   int `json:"spentBefore"`
	SpentAfter    int `json:"spentAfter"`
}

type plantedBomb struct {
	EntityID   int         `json:"entityId"`
	Generation int         `json:"generation"`
	Tick       int         `json:"tick"`
	Owner      *string     `json:"ownerId"`
	Position   *[3]float64 `json:"position"`
	Ticking    *bool       `json:"ticking"`
}

type evidence struct {
	Source            string              `json:"source"`
	Infernos          []*inferno          `json:"infernos"`
	Connections       []connection        `json:"connections"`
	Refunds           []refund            `json:"refundObservations"`
	Planted           []plantedBomb       `json:"plantedBombs,omitempty"`
	HostageStates     []hostageState      `json:"hostageStates,omitempty"`
	ItemTransfers     []itemTransfer      `json:"itemTransfers,omitempty"`
	LocalParticipants []*localParticipant `json:"localParticipants,omitempty"`
	ParticipantEvents []participantEvent  `json:"participantEvents,omitempty"`
}

type entityKey struct{ id, serial int }

func position(value any) *[3]float64 {
	var pos [3]float64
	switch v := value.(type) {
	case [3]float32:
		pos = [3]float64{float64(v[0]), float64(v[1]), float64(v[2])}
	case []float32:
		if len(v) != 3 {
			return nil
		}
		pos = [3]float64{float64(v[0]), float64(v[1]), float64(v[2])}
	default:
		return nil
	}
	for _, v := range pos {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return nil
		}
	}
	return &pos
}

func readPatches(entity *st.Entity, tick int) sample {
	point := sample{Tick: tick, Through: tick, Patches: []patch{}}
	value, _ := entity.PropertyValue("m_fireCount")
	n, ok := value.Any.(int32)
	if !ok || n < 0 || n > 256 {
		return point
	}
	count := int(n)
	point.Count = &count
	for i := 0; i < count; i++ {
		suffix := fmt.Sprintf(".%04d", i)
		flag, _ := entity.PropertyValue("m_bFireIsBurning" + suffix)
		pos, _ := entity.PropertyValue("m_firePositions" + suffix)
		p := patch{Position: position(pos.Any)}
		if burning, observed := flag.Any.(bool); observed {
			p.Burning = &burning
		}
		point.Patches = append(point.Patches, p)
	}
	return point
}

func sameOptional[T comparable](a, b *T) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func samePatches(a, b sample) bool {
	return sameOptional(a.Count, b.Count) && slices.EqualFunc(a.Patches, b.Patches, func(a, b patch) bool {
		return sameOptional(a.Burning, b.Burning) && sameOptional(a.Position, b.Position)
	})
}

func completeBurning(point sample) (bool, bool) {
	if point.Count == nil || *point.Count == 0 {
		return false, false
	}
	active := false
	for _, p := range point.Patches {
		if p.Burning == nil {
			return false, false
		}
		active = active || *p.Burning
	}
	return active, true
}

func (track *inferno) observe(point sample) (int, bool) {
	if len(track.Samples) > 0 {
		previous := &track.Samples[len(track.Samples)-1]
		if point.Tick < previous.Through {
			return 0, true
		}
		point.Continuous = !track.pvsGap && point.Tick <= previous.Through+1
		if point.Continuous {
			if samePatches(*previous, point) {
				previous.Through = point.Tick
				return 0, true
			}
			wasBurning, wasKnown := completeBurning(*previous)
			nowBurning, nowKnown := completeBurning(point)
			if track.FireOut == nil && wasKnown && wasBurning && nowKnown && !nowBurning {
				tick := point.Tick
				track.FireOut = &tick
			}
		}
	}
	if len(track.Samples) == 512 {
		return 0, false
	}
	track.pvsGap = false
	track.Samples = append(track.Samples, point)
	return len(point.Patches) + 1, true
}

func validPlayerID(value uint64) string {
	id := strconv.FormatUint(value, 10)
	if len(id) != 17 || id[:7] != "7656119" {
		return ""
	}
	return id
}

func installConnectionRead(p *demo.Parser, out *evidence) {
	descriptors := map[int32]*msg.CMsgSource1LegacyGameEventListDescriptorT{}
	p.RegisterNetMessageHandler(func(rows *msg.CMsgSource1LegacyGameEventList) {
		for _, row := range rows.GetDescriptors() {
			descriptors[row.GetEventid()] = row
		}
	})
	p.RegisterNetMessageHandler(func(row *msg.CMsgSource1LegacyGameEvent) {
		descriptor := descriptors[row.GetEventid()]
		name := descriptor.GetName()
		if name != "player_connect" && name != "player_connect_full" {
			return
		}
		for i, key := range descriptor.GetKeys() {
			if key.GetName() != "xuid" || i >= len(row.GetKeys()) {
				continue
			}
			id := validPlayerID(row.GetKeys()[i].GetValUint64())
			tick := p.GameState().IngameTick()
			if id == "" || tick < 0 || len(out.Connections) > 1024 {
				return
			}
			var serverTick *int32
			if row.ServerTick != nil && *row.ServerTick >= 0 {
				serverTick = row.ServerTick
			}
			out.Connections = append(out.Connections, connection{len(out.Connections), tick, serverTick, id, name})
			return
		}
	})
}

func decode(input *os.File) (evidence, error) {
	p := demo.NewParser(input)
	defer p.Close()
	out := evidence{Source: "demoinfocs@6.0.0-rc.2", Infernos: []*inferno{}, Connections: []connection{}, Refunds: []refund{}}
	installConnectionRead(p, &out)
	installParticipantRead(p, &out)
	flushObjects := installObjectHistory(p, &out)
	tracks := map[entityKey]*inferno{}
	active := map[*st.Entity]*inferno{}
	p.RegisterEventHandler(func(events.DataTablesParsed) {
		bombs := p.ServerClasses().FindByName("CPlantedC4")
		if bombs != nil {
			bombs.OnEntityCreated(func(entity *st.Entity) {
				tick := p.GameState().IngameTick()
				if tick < 0 || entity.ID() <= 0 || len(out.Planted) >= 128 {
					return
				}
				row := plantedBomb{EntityID: entity.ID(), Generation: entity.SerialNum(), Tick: tick}
				if value, ok := entity.PropertyValue("m_hOwnerEntity"); ok && value.Any != nil {
					if owner := p.GameState().Participants().FindByPawnHandle(value.Handle()); owner != nil {
						if id := validPlayerID(owner.SteamID64); id != "" {
							row.Owner = &id
						}
					}
				}
				if value, ok := entity.PropertyValue("m_bBombTicking"); ok {
					if ticking, observed := value.Any.(bool); observed {
						row.Ticking = &ticking
					}
				}
				pos := entity.Position()
				if (pos.X != 0 || pos.Y != 0 || pos.Z != 0) && !math.IsNaN(pos.X) && !math.IsNaN(pos.Y) && !math.IsNaN(pos.Z) &&
					!math.IsInf(pos.X, 0) && !math.IsInf(pos.Y, 0) && !math.IsInf(pos.Z, 0) {
					row.Position = &[3]float64{pos.X, pos.Y, pos.Z}
				}
				out.Planted = append(out.Planted, row)
			})
		}
		class := p.ServerClasses().FindByName("CInferno")
		if class == nil {
			return
		}
		class.OnEntityCreated(func(entity *st.Entity) {
			tick := p.GameState().IngameTick()
			if tick < 0 || len(tracks) > 512 {
				return
			}
			key := entityKey{entity.ID(), entity.SerialNum()}
			if tracks[key] != nil {
				return
			}
			track := &inferno{ID: key.id, Serial: key.serial, Start: tick, Samples: []sample{}}
			entity.OnLeavePVS(func() { track.pvsGap = true })
			entity.OnDestroy(func() {
				delete(active, entity)
				if tick := p.GameState().IngameTick(); !entity.Replaced() && tick >= track.Start {
					track.Deleted = &tick
				}
			})
			tracks[key] = track
			active[entity] = track
			out.Infernos = append(out.Infernos, track)
		})
	})
	p.RegisterEventHandler(func(e events.ItemRefund) {
		if e.Player == nil || e.Weapon == nil || len(out.Refunds) > 4096 {
			return
		}
		id := validPlayerID(e.Player.SteamID64)
		tick := p.GameState().IngameTick()
		if id == "" || tick < 0 {
			return
		}
		var entity *int
		if e.Weapon.Entity != nil && e.Weapon.Entity.ID() > 0 {
			value := e.Weapon.Entity.ID()
			entity = &value
		}
		out.Refunds = append(out.Refunds, refund{Tick: tick, PlayerID: id, Item: e.Weapon.String(), EntityID: entity})
	})
	sampleBudget := 72_000
	captureRefunds := refundBalances(p, &out)
	for {
		more, err := p.ParseNextFrame()
		if err != nil {
			return out, err
		}
		flushObjects()
		captureRefunds()
		tick := p.GameState().IngameTick()
		for entity, track := range active {
			if tick < track.Start || !entity.InPVS() {
				continue
			}
			used, ok := track.observe(readPatches(entity, tick))
			sampleBudget -= used
			if !ok || sampleBudget < 0 {
				return out, errors.New("inferno sample limit exceeded")
			}
		}
		if !more {
			break
		}
	}
	if len(out.Infernos) > 512 || len(out.Connections) > 1024 || len(out.Refunds) > 4096 {
		return out, errors.New("wire evidence limit exceeded")
	}
	return out, nil
}

func run(inputPath, outputPath string) error {
	input, err := os.Open(inputPath)
	if err != nil {
		return err
	}
	defer input.Close()
	out, err := decode(input)
	if err != nil {
		return err
	}
	output, err := os.OpenFile(outputPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = json.NewEncoder(output).Encode(out)
	return errors.Join(err, output.Close())
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: wrc-demo-evidence input.dem output.json")
		os.Exit(2)
	}
	if err := run(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
