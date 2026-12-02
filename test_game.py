"""Rule tests for game.py. Run with:  py -3 -m pytest  (or  py -3 test_game.py)"""
from game import Game


def setup(*specs, seed=1):
    """specs: (name, (q, r)). Returns (game, ids)."""
    g = Game(seed)
    ids = []
    for name, pos in specs:
        pid = g.add_player(name)
        g.place(pid, *pos)
        ids.append(pid)
    g.start()
    return g, ids


def st(g, pid, **kw):
    g.entities[pid].update(kw)


def atk(g, a, t, pri=True):
    g.add_action(a, {"type": "attack", "target": t, "priority": pri})


def trade(g, a, t, tok, pri=True):
    g.add_action(a, {"type": "trade", "target": t, "token": tok,
                     "priority": pri})


def test_readme_killer_example():
    # C: 2 lives + 1 rebuild = 3 counted hits. A attacks C twice, then B
    # attacks C three times. Counted: A, A, B. A has the most: A is killer.
    g, (a, b, c) = setup(("A", (0, 0)), ("B", (1, 0)), ("C", (0, 1)))
    st(g, c, lives=2, B=2)          # +1 B production -> 3 B for one rebuild
    st(g, a, R=2)
    st(g, b, R=3)
    atk(g, a, c)
    atk(g, a, c)                    # priority: before B's regular attacks
    for _ in range(3):
        atk(g, b, c, pri=False)
    g.add_action(c, {"type": "rebuild"})
    g.resolve_round()
    C = g.entities[c]
    assert C["rogue"] and C["killer"] == a
    assert g.entities[a]["B"] == 2           # own 1 + produced 1 + C's 0
    assert g.entities[a]["points"] == g.entities[b]["points"] == 1


def test_downed_player_cannot_attack_or_trade():
    g, (a, b, c) = setup(("A", (0, 0)), ("B", (1, 0)), ("C", (2, 0)))
    st(g, a, R=4)
    st(g, b, lives=1, R=2, B=5)
    atk(g, a, b)          # A goes first (more R), downs B
    atk(g, b, a)          # cancelled: B downed
    trade(g, b, c, "B")   # cancelled: B downed (no dumping)
    g.resolve_round()
    assert g.entities[a]["lives"] == 3
    assert g.entities[b]["rogue"] and g.entities[b]["killer"] == a
    assert g.entities[c]["B"] == 2           # 1 start + 1 produced, no gift
    assert g.entities[a]["B"] == 2 + 6       # gets B's 5 + 1 produced


def test_priority_attack_before_move_and_regular_after():
    g, (a, b) = setup(("A", (0, 0)), ("B", (2, 0)))
    st(g, a, R=3)
    st(g, b, R=1)
    atk(g, a, b, pri=False)                      # regular, after B moves
    g.add_action(b, {"type": "move", "to": [3, 0]})
    g.resolve_round()
    assert g.entities[b]["lives"] == 3           # out of range after move
    assert g.entities[a]["R"] == 2               # produced B; 1 R spent
    g2, (a2, b2) = setup(("A", (0, 0)), ("B", (2, 0)))
    st(g2, a2, R=3)
    atk(g2, a2, b2, pri=True)
    g2.add_action(b2, {"type": "move", "to": [3, 0]})
    g2.resolve_round()
    assert g2.entities[b2]["lives"] == 2


def test_out_of_range_trade_refunded():
    g, (a, b) = setup(("A", (0, 0)), ("B", (3, 0)))
    trade(g, a, b, "R")
    g.resolve_round()
    assert g.entities[a]["R"] == 1 and g.entities[b]["R"] == 1


def test_no_same_round_rogue_relay_but_rogue_can_fund():
    g, (a, b, r) = setup(("A", (0, 0)), ("B", (4, 0)), ("R", (-4, 0)))
    st(g, r, rogue=True, pos=None)
    st(g, r, R=0)
    trade(g, a, r, "R")             # player -> rogue: step 7
    trade(g, r, b, "R")             # rogue -> player: step 3, rogue has 1 R
    g.resolve_round()
    assert g.entities[b]["R"] == 2  # funded by the rogue's produced R
    assert g.entities[r]["R"] == 1  # A's token arrives after
    # Relay of A's token is impossible same round: rogue starts 0 and spies.
    g2, (a2, b2, r2) = setup(("A", (0, 0)), ("B", (4, 0)), ("R", (-4, 0)))
    st(g2, r2, rogue=True, pos=None, R=0)
    g2.set_production(r2, "spy", b2)
    trade(g2, a2, r2, "R")
    trade(g2, r2, b2, "R")
    g2.resolve_round()
    assert g2.entities[b2]["R"] == 1 and g2.entities[r2]["R"] == 1


def test_affordability_tiebreak_and_spy_notice():
    g, (a, b, c, r) = setup(("A", (0, 0)), ("B", (1, 0)), ("C", (2, 0)),
                            ("Rg", (0, 4)))
    st(g, r, rogue=True, pos=None)
    st(g, a, R=1)        # players produce B: only 1 affordable attack
    st(g, b, R=3)        # 3 affordable attacks
    for _ in range(10):
        atk(g, a, c)     # padding with unaffordable attacks does not help
    for _ in range(3):
        atk(g, b, c)
    g.set_production(r, "spy", c)
    g.resolve_round()
    C = g.entities[c]
    assert C["rogue"] and C["killer"] == b   # B's 3 attacks went first
    assert any("killer: B" in p["text"] for p in g.entities[r]["private_log"])
    assert any("spied on" in p["text"] for p in C["private_log"])


def test_most_targeted_player_is_hit_first():
    # ME has 3 attacks on each of A and B; A and B have 2 each on ME.
    # ME is targeted by 4 affordable attacks, A and B by 3 each, so the
    # attacks on ME go first and ME is downed before striking back.
    g, (a, b, me) = setup(("A", (0, 0)), ("B", (0, 0)), ("ME", (1, 0)))
    st(g, me, R=100)
    for pid in (a, b):
        st(g, pid, R=2)
        for _ in range(2):
            atk(g, pid, me)
    for _ in range(3):
        atk(g, me, a)
        atk(g, me, b)
    g.resolve_round()
    assert g.entities[me]["rogue"]
    assert g.entities[a]["lives"] == 3 and g.entities[b]["lives"] == 3
    assert g.entities[me]["R"] == 100          # all 6 attacks refunded


def test_rebuild_cap_and_points_and_game_over():
    g, (a, b) = setup(("A", (0, 0)), ("B", (1, 0)))
    st(g, a, lives=5, B=5)
    g.add_action(a, {"type": "rebuild"})
    g.resolve_round()
    assert g.entities[a]["lives"] == 5 and g.entities[a]["B"] == 3
    st(g, a, R=5)
    for _ in range(4):
        atk(g, a, b)
    g.resolve_round()
    assert g.phase == "over" and g.winner == a
    assert g.entities[a]["points"] == 1
    assert g.entities[b]["points"] == 0


def test_moves_stay_valid_after_reorder_and_remove():
    g, (a, b) = setup(("A", (0, 0)), ("B", (-3, 0)))
    st(g, a, R=5)
    g.add_action(a, {"type": "move", "to": [1, 0]})    # E
    g.add_action(a, {"type": "move", "to": [2, -1]})   # NE
    g.add_action(a, {"type": "rebuild"})
    g.move_action(a, 1, -1)       # swap the two moves: NE then E
    g.remove_action(a, 0)         # drop NE: only E remains
    assert g.planned_position(a) == [1, 0]
    g.resolve_round()
    assert g.entities[a]["pos"] == [1, 0]
    # A reorder or removal that would leave the map is refused.
    g2, (c, d) = setup(("C", (4, 0)), ("D", (0, 0)))
    g2.add_action(c, {"type": "move", "dir": [-1, 0]})  # W to (3, 0)
    g2.add_action(c, {"type": "move", "dir": [1, -1]})  # NE to (4, -1)
    try:
        g2.remove_action(c, 0)    # NE from (4, 0) is off the map
        assert False, "expected refusal"
    except Exception as err:
        assert "off the map" in str(err)


def test_undo():
    g, (a, b) = setup(("A", (0, 0)), ("B", (1, 0)))
    atk(g, a, b)
    g.resolve_round()
    g.undo()
    assert g.round == 1 and g.entities[b]["lives"] == 3
    assert g.entities[a]["actions"]


def test_queue_is_kept_in_performing_order():
    g, (a, b, r) = setup(("A", (0, 0)), ("B", (1, 0)), ("R", (-4, 0)))
    st(g, r, rogue=True, pos=None)
    g.add_action(a, {"type": "rebuild"})                      # step 8
    trade(g, a, r, "R")                                       # step 7
    atk(g, a, b, pri=False)                                   # step 6
    g.add_action(a, {"type": "move", "dir": [-1, 0]})         # step 4
    atk(g, a, b, pri=True)                                    # step 2
    trade(g, a, b, "B", pri=False)                            # step 5
    trade(g, a, b, "B", pri=True)                             # step 3
    atk(g, a, b, pri=True)                                    # step 2
    E = g.entities[a]
    assert [g.action_step(E, x) for x in E["actions"]] == [2, 2, 3, 4, 5, 6, 7, 8]
    g.move_action(a, 0, 1)            # two priority attacks: allowed
    try:
        g.move_action(a, 1, 1)        # attack past a trade: refused
        assert False, "expected refusal"
    except Exception as err:
        assert "same step" in str(err)


def test_flag_upload():
    g, (a, b) = setup(("A", (0, 0)), ("B", (1, 0)))
    g.set_flag(a, "data:image/png;base64,AAAA", 2)
    assert g.entities[a]["flag"].startswith("data:image/png")
    assert g.entities[a]["flag_aspect"] == 2
    try:
        g.set_flag(b, "data:image/jpeg;base64,AAAA")
        assert False, "expected refusal"
    except Exception as err:
        assert "PNG" in str(err)
    g.set_flag(a, None)
    assert g.entities[a]["flag"] is None


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)


def test_killer_is_attacker_with_most_counted_hits():
    # X: 2 L + 1 rebuild = 3 counted hits. A lands 2 (priority), then B 1.
    # The old "finishing blow" rule would pick B; now A has the most.
    g, (x, a, b, c) = setup(("X", (0, 0)), ("A", (1, 0)), ("B", (0, 1)),
                            ("C", (-1, 0)))
    st(g, x, lives=2, B=2)                  # +1 produced -> 3 B: one rebuild
    st(g, a, R=2)
    st(g, b, R=1)
    st(g, c, R=1)
    atk(g, a, x)
    atk(g, a, x)
    atk(g, b, x, pri=False)
    atk(g, c, x, pri=False)                 # 4th hit: not counted
    g.add_action(x, {"type": "rebuild"})
    g.resolve_round()
    assert g.entities[x]["rogue"] and g.entities[x]["killer"] == a


def test_killer_tie_goes_to_earliest_counted_hit():
    g, (x, a, b) = setup(("X", (0, 0)), ("A", (1, 0)), ("B", (0, 1)))
    st(g, x, lives=2)
    st(g, a, R=1)
    st(g, b, R=1)
    atk(g, a, x)                            # priority: lands first
    atk(g, b, x, pri=False)                 # regular: lands second
    g.resolve_round()
    assert g.entities[x]["killer"] == a


def test_blue_tokens_chain_through_eliminated_killer():
    # A lands 2 of X's 3 counted hits, so A is X's killer. A is then downed
    # by D the same round, so X's and A's blue tokens both go to D.
    g, (x, a, b, d) = setup(("X", (0, 0)), ("A", (1, 0)), ("B", (0, 1)),
                            ("D", (2, 0)))
    st(g, x, B=5)
    st(g, a, R=2, lives=1, B=4)
    st(g, b, R=1)
    st(g, d, R=1)
    atk(g, a, x)
    atk(g, a, x)
    atk(g, d, a)                            # A is downed after attacking
    atk(g, b, x, pri=False)
    g.resolve_round()
    X, A, D = g.entities[x], g.entities[a], g.entities[d]
    assert X["rogue"] and X["killer"] == a
    assert A["rogue"] and A["killer"] == d
    assert X["B"] == A["B"] == 0
    assert D["B"] == 2 + 6 + 5              # own+produced, X's 6, A's 5
    assert g.entities[b]["B"] == 2


def test_blue_tokens_removed_when_killer_chain_loops():
    # B hits A, A downs B, then C downs A. A's counted hits: B then C (a
    # tie, B first) so B killed A; A killed B. The chain loops with no
    # surviving player, so both players' blue tokens leave the game.
    g, (a, b, c) = setup(("A", (0, 0)), ("B", (1, 0)), ("C", (0, 1)))
    st(g, a, lives=2, R=1, B=3)
    st(g, b, lives=1, R=1, B=7)
    st(g, c, R=1)
    atk(g, b, a)                            # A is most targeted: goes first
    atk(g, a, b)
    atk(g, c, a, pri=False)
    g.resolve_round()
    A, B, C = g.entities[a], g.entities[b], g.entities[c]
    assert A["rogue"] and B["rogue"]
    assert A["killer"] == b and B["killer"] == a
    assert A["B"] == B["B"] == 0 and C["B"] == 2


def test_target_told_of_hits_and_misses_but_not_attacker():
    g, (x, a, b) = setup(("X", (0, 0)), ("A", (1, 0)), ("B", (2, 0)))
    st(g, a, R=1)
    st(g, b, R=1)
    st(g, x, R=1)
    atk(g, a, x)                            # priority, before the move: hit
    g.add_action(x, {"type": "move", "dir": [-1, 0]})
    atk(g, b, x, pri=False)                 # X now 3 tiles from B: miss
    g.resolve_round()
    log = [p["text"] for p in g.entities[x]["private_log"]]
    assert "You were attacked: -1 L." in log
    assert any("failed: you were out of range" in t for t in log)
    assert not any("A" in t.split() or "B" in t.split() for t in log)
    assert g.entities[x]["lives"] == 2


# ---------------------------------------------------------------- save files
import json

import pytest

from game import GameError, SAVE_ID


def play_round(g, a, b):
    atk(g, a, b)
    trade(g, b, a, "R", pri=False)
    g.resolve_round()


def test_export_import_round_trip_continues_identically():
    g, (a, b, c) = setup(("A", (0, 0)), ("B", (1, 0)), ("C", (0, 1)))
    st(g, a, R=4)
    st(g, b, R=4)
    play_round(g, a, b)
    data = json.loads(json.dumps(g.export()))      # through real JSON
    assert data["game"] == SAVE_ID
    h = g.from_export(data)
    assert h.to_dict() == g.to_dict()
    # Same random state and history: both games play on identically,
    # including tiebreak rolls, and both can undo.
    for x in (g, h):
        atk(x, a, b)
        atk(x, c, b)
        x.resolve_round()
    assert h.to_dict() == g.to_dict()
    h.undo()
    g.undo()
    assert h.to_dict() == g.to_dict()


def test_import_checks_game_identifier_first():
    with pytest.raises(GameError, match="isn't a Dead Lie Still save"):
        Game.from_export({"game": "something-else", "format": 1})
    with pytest.raises(GameError, match="isn't a Dead Lie Still save"):
        Game.from_export([1, 2, 3])


def test_import_rejects_newer_format_and_other_rules():
    g, _ = setup(("A", (0, 0)), ("B", (1, 0)))
    data = g.export()
    with pytest.raises(GameError, match="newer version"):
        Game.from_export({**data, "format": data["format"] + 1})
    with pytest.raises(GameError, match="different map"):
        Game.from_export({**data, "rules": {"radius": 9, "range": 2}})


def test_import_rejects_damaged_state():
    g, _ = setup(("A", (0, 0)), ("B", (1, 0)))
    data = g.export()
    broken = {**data, "state": {k: v for k, v in data["state"].items() if k != "entities"}}
    with pytest.raises(GameError, match="damaged"):
        Game.from_export(broken)
    with pytest.raises(GameError, match="damaged"):
        Game.from_export({**data, "state": {**data["state"], "phase": "nope"}})
