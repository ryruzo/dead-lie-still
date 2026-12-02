"""Game engine for Dead Lie Still. Implements the rules in README.md.

All state is kept in plain dicts/lists so it can be deep-copied (for undo)
and serialised to JSON for the overseer UI.
"""
import copy
import random
from collections import defaultdict

RADIUS = 4          # map is 9 tiles across
RANGE = 2           # actions targeting players reach 2 tiles
START_LIVES = 3
START_R = 1
START_B = 1
MAX_LIVES = 5
REBUILD_COST = 3
DIRECTIONS = [(1, 0), (1, -1), (0, -1), (-1, 0), (-1, 1), (0, 1)]
# Muted but distinct default player colours (most distinct first).
COLORS = [
    "#c96a6a", "#5f8fc9", "#6fae73", "#d4a54e", "#9b7bc4", "#4fa9a6",
    "#cf7fa6", "#d98a5e", "#8a9a4f", "#6c76b8", "#a8875f", "#57b38c",
    "#b85f8c", "#7fa4b8", "#bfae6a", "#9a9aae",
]
MAX_FLAG_CHARS = 600_000   # a PNG data URL; the page shrinks uploads first

# Save files (Game.export / Game.from_export). SAVE_ID is checked first on
# import, so files from anything else are rejected before being read further.
# Bump SAVE_FORMAT when the saved state changes shape; older formats can then
# be upgraded in from_export.
SAVE_ID = "dead-lie-still"
SAVE_FORMAT = 1
STATE_KEYS = ("seed", "phase", "round", "entities", "next_id", "round_logs", "winner")
PHASES = ("setup", "running", "over")


def hex_distance(a, b):
    dq = a[0] - b[0]
    dr = a[1] - b[1]
    return (abs(dq) + abs(dr) + abs(dq + dr)) // 2


def on_map(q, r):
    return hex_distance((q, r), (0, 0)) <= RADIUS


def all_tiles():
    return [(q, r) for q in range(-RADIUS, RADIUS + 1)
            for r in range(-RADIUS, RADIUS + 1) if on_map(q, r)]


class GameError(Exception):
    pass


class Game:
    def __init__(self, seed=None):
        self.seed = seed if seed is not None else random.randrange(1_000_000)
        self.rng = random.Random(self.seed)
        self.phase = "setup"      # setup | running | over
        self.round = 1
        self.entities = {}        # id -> entity dict (players and rogues)
        self.next_id = 1
        self.round_logs = []      # [{round, lines}] overseer logs
        self.winner = None
        self.history = []         # snapshots for undo

    # ------------------------------------------------------------------ setup
    def add_player(self, name):
        if self.phase != "setup":
            raise GameError("Players can only be added during setup.")
        pid = str(self.next_id)
        self.next_id += 1
        self.entities[pid] = {
            "id": pid,
            "name": name or f"Player {pid}",
            "color": COLORS[(int(pid) - 1) % len(COLORS)],
            "pos": None,
            "last_pos": None,
            "lives": START_LIVES,
            "R": START_R,
            "B": START_B,
            "rogue": False,
            "points": 0,
            "production": "B",
            "spy_target": None,
            "actions": [],
            "private_log": [],
            "died_round": None,
            "killer": None,
            "flag": None,          # PNG data URL chosen by the player
            "flag_aspect": 1.0,    # width / height of the flag image
        }
        return pid

    def remove_player(self, pid):
        if self.phase != "setup":
            raise GameError("Players can only be removed during setup.")
        self._get(pid)
        del self.entities[pid]

    def place(self, pid, q, r):
        if self.phase != "setup":
            raise GameError("Starting locations are chosen during setup.")
        if not on_map(q, r):
            raise GameError("That tile is not on the map.")
        self._get(pid)["pos"] = [q, r]

    def start(self):
        if self.phase != "setup":
            raise GameError("The game has already started.")
        players = list(self.entities.values())
        if len(players) < 2:
            raise GameError("At least 2 players are needed.")
        unplaced = [p["name"] for p in players if p["pos"] is None]
        if unplaced:
            raise GameError("Not placed yet: " + ", ".join(unplaced))
        self.phase = "running"
        self.round_logs.append({"round": 0, "lines": [
            "Game started. Starting locations revealed:"] + [
            f"  {p['name']} at {tuple(p['pos'])}" for p in players]})

    # ---------------------------------------------------------- queue actions
    def _get(self, pid):
        if pid not in self.entities:
            raise GameError(f"Unknown entity {pid}.")
        return self.entities[pid]

    def _require_running(self):
        if self.phase != "running":
            raise GameError("The game is not running.")

    def add_action(self, pid, action):
        self._require_running()
        e = self._get(pid)
        kind = action.get("type")
        if kind == "attack":
            if e["rogue"]:
                raise GameError("Rogues cannot attack.")
            t = self._get(action.get("target"))
            if t["id"] == pid:
                raise GameError("You cannot target yourself.")
            if t["rogue"]:
                raise GameError("Attacks can only target players.")
            a = {"type": "attack", "target": t["id"],
                 "priority": bool(action.get("priority"))}
        elif kind == "trade":
            t = self._get(action.get("target"))
            if t["id"] == pid:
                raise GameError("You cannot target yourself.")
            token = action.get("token")
            if token not in ("R", "B"):
                raise GameError("Trade token must be R or B.")
            a = {"type": "trade", "token": token, "target": t["id"],
                 "priority": bool(action.get("priority"))}
        elif kind == "move":
            # Moves are stored as a direction (one step), not a destination,
            # so reordering or removing actions always leaves a valid path.
            if e["rogue"]:
                raise GameError("Rogues cannot move.")
            if action.get("dir") is not None:
                d = [int(v) for v in action["dir"]]
            else:
                to = action.get("to")
                if not to or len(to) != 2:
                    raise GameError("Move needs a direction or destination.")
                start = self.planned_position(pid)
                d = [int(to[0]) - start[0], int(to[1]) - start[1]]
            if tuple(d) not in DIRECTIONS:
                raise GameError("Each Move must go to a tile adjacent to the "
                                "previous position.")
            a = {"type": "move", "dir": d}
            self._check_path(e, e["actions"] + [a])
        elif kind == "rebuild":
            if e["rogue"]:
                raise GameError("Rogues cannot rebuild.")
            a = {"type": "rebuild"}
        else:
            raise GameError(f"Unknown action type {kind!r}.")
        # Keep the queue in the order the actions will be performed: insert
        # after every queued action of the same or an earlier step.
        step = self.action_step(e, a)
        i = len(e["actions"])
        while i > 0 and self.action_step(e, e["actions"][i - 1]) > step:
            i -= 1
        e["actions"].insert(i, a)

    def action_step(self, e, a):
        """End-of-round step (see README, Order) in which an action happens."""
        if a["type"] == "attack":
            return 2 if a["priority"] else 6
        if a["type"] == "trade":
            if not e["rogue"] and self.entities[a["target"]]["rogue"]:
                return 7                      # player to rogue
            return 3 if a["priority"] else 5
        if a["type"] == "move":
            return 4
        return 8                              # rebuild

    @staticmethod
    def move_path(start, actions):
        """Tiles visited by the queued Moves, starting at `start`."""
        path = [list(start)]
        for a in actions:
            if a["type"] == "move":
                q, r = path[-1]
                path.append([q + a["dir"][0], r + a["dir"][1]])
        return path

    def _check_path(self, e, actions):
        if any(not on_map(*p) for p in self.move_path(e["pos"], actions)):
            raise GameError("That would move the player off the map.")

    def planned_position(self, pid):
        e = self._get(pid)
        return self.move_path(e["pos"], e["actions"])[-1]

    def remove_action(self, pid, index):
        self._require_running()
        e = self._get(pid)
        if not 0 <= index < len(e["actions"]):
            raise GameError("No such action.")
        new = e["actions"][:index] + e["actions"][index + 1:]
        if not e["rogue"]:
            self._check_path(e, new)
        e["actions"] = new

    def move_action(self, pid, index, delta):
        self._require_running()
        e = self._get(pid)
        j = index + delta
        if not (0 <= index < len(e["actions"]) and 0 <= j < len(e["actions"])):
            raise GameError("Cannot move that action.")
        if self.action_step(e, e["actions"][index]) != self.action_step(e, e["actions"][j]):
            raise GameError("Actions are listed in the order they happen; only "
                            "actions in the same step can be reordered.")
        new = list(e["actions"])
        new[index], new[j] = new[j], new[index]
        if not e["rogue"]:
            self._check_path(e, new)
        e["actions"] = new

    def set_production(self, pid, choice, spy_target=None):
        self._require_running()
        e = self._get(pid)
        if e["rogue"]:
            if choice == "R":
                e["production"], e["spy_target"] = "R", None
            elif choice == "spy":
                t = self._get(spy_target)
                if t["rogue"]:
                    raise GameError("Rogues can only spy on players.")
                e["production"], e["spy_target"] = "spy", t["id"]
            else:
                raise GameError("Rogues produce R or spy.")
        else:
            if choice not in ("R", "B"):
                raise GameError("Players produce R or B.")
            e["production"], e["spy_target"] = choice, None

    def set_flag(self, pid, flag, aspect=1.0):
        """Set (or clear, with None) a player's flag image."""
        e = self._get(pid)
        if flag is None:
            e["flag"], e["flag_aspect"] = None, 1.0
            return
        if not isinstance(flag, str) or not flag.startswith("data:image/png;base64,"):
            raise GameError("The flag must be a PNG image.")
        if len(flag) > MAX_FLAG_CHARS:
            raise GameError("That flag image is too large.")
        try:
            aspect = float(aspect)
        except (TypeError, ValueError):
            aspect = 1.0
        e["flag"], e["flag_aspect"] = flag, min(10.0, max(0.1, aspect))

    def edit(self, pid, values):
        """Overseer override of an entity's numbers (for testing)."""
        e = self._get(pid)
        changes = []
        for key in ("R", "B", "lives", "points"):
            if key in values and values[key] is not None:
                v = int(values[key])
                if key in ("R", "B") and v < 0:
                    raise GameError("Tokens cannot be negative.")
                if v != e[key]:
                    changes.append(f"{key} {e[key]} -> {v}")
                    e[key] = v
        if changes:
            self.round_logs.append({"round": self.round, "lines": [
                f"[Overseer edit] {e['name']}: " + ", ".join(changes)]})

    # ---------------------------------------------------------------- undo
    def snapshot(self):
        return copy.deepcopy({k: v for k, v in self.__dict__.items()
                              if k != "history"})

    def undo(self):
        if not self.history:
            raise GameError("Nothing to undo.")
        state = self.history.pop()
        history = self.history
        self.__dict__.update(state)
        self.history = history

    # ----------------------------------------------------------- save files
    @staticmethod
    def _pack(state):
        """A game state (or undo snapshot) as JSON-safe data."""
        out = {k: copy.deepcopy(state[k]) for k in STATE_KEYS}
        version, internal, gauss = state["rng"].getstate()
        out["rng"] = [version, list(internal), gauss]
        return out

    @staticmethod
    def _unpack(data):
        if not isinstance(data, dict):
            raise GameError("The save file is damaged.")
        missing = [k for k in STATE_KEYS + ("rng",) if k not in data]
        if missing:
            raise GameError("The save file is damaged (missing "
                            + ", ".join(missing) + ").")
        state = {k: copy.deepcopy(data[k]) for k in STATE_KEYS}
        ents = state["entities"]
        if (state["phase"] not in PHASES
                or not isinstance(state["round"], int)
                or not isinstance(state["next_id"], int)
                or not isinstance(ents, dict)
                or not isinstance(state["round_logs"], list)
                or any(not isinstance(e, dict) or e.get("id") != k
                       for k, e in ents.items())
                or (state["winner"] is not None and state["winner"] not in ents)):
            raise GameError("The save file is damaged.")
        try:
            version, internal, gauss = data["rng"]
            rng = random.Random()
            rng.setstate((version, tuple(internal), gauss))
        except (TypeError, ValueError):
            raise GameError("The save file is damaged (random state).")
        state["rng"] = rng
        return state

    def export(self):
        """The whole game, including undo history, as JSON-safe data."""
        return {
            "game": SAVE_ID,
            "format": SAVE_FORMAT,
            "rules": {"radius": RADIUS, "range": RANGE},
            "state": self._pack(self.__dict__),
            "history": [self._pack(h) for h in self.history],
        }

    @classmethod
    def from_export(cls, data):
        """A Game from export() data. Raises GameError if it isn't a
        compatible save."""
        # The identifier comes first: anything else is not a save of ours.
        if not isinstance(data, dict) or data.get("game") != SAVE_ID:
            raise GameError("This file isn't a Dead Lie Still save.")
        fmt = data.get("format")
        if not isinstance(fmt, int) or fmt < 1:
            raise GameError("The save file is damaged (no format version).")
        if fmt > SAVE_FORMAT:
            raise GameError("This save was made by a newer version of the "
                            "game and can't be opened here.")
        if data.get("rules") != {"radius": RADIUS, "range": RANGE}:
            raise GameError("This save uses a different map size or range "
                            "and can't be opened here.")
        history = data.get("history", [])
        if not isinstance(history, list):
            raise GameError("The save file is damaged.")
        g = cls.__new__(cls)
        g.__dict__.update(cls._unpack(data.get("state")))
        g.history = [cls._unpack(h) for h in history]
        return g

    # ------------------------------------------------------------ resolution
    def resolve_round(self):
        """Perform the end of round (EoR) in the order given in README.md."""
        self._require_running()
        self.history.append(self.snapshot())

        rnd = self.round
        ents = self.entities
        rng = self.rng
        lines = []

        def log(text):
            lines.append(text)

        def tell(e, text):
            e["private_log"].append({"round": rnd, "text": text})

        def name(i):
            return ents[i]["name"]

        # Status at the start of the round never changes until step 9.
        player_ids = [i for i, e in ents.items() if not e["rogue"]]
        rogue_ids = [i for i, e in ents.items() if e["rogue"]]
        is_player = {i: i in player_ids for i in ents}

        def downed(i):
            return is_player[i] and ents[i]["lives"] <= 0

        def in_range(a, b):
            return hex_distance(ents[a]["pos"], ents[b]["pos"]) <= RANGE

        # 1. Token generation -------------------------------------------
        log("== 1. Token Generation ==")
        spying = {}
        for i in player_ids:
            e = ents[i]
            tok = "R" if e["production"] == "R" else "B"
            e[tok] += 1
            log(f"{e['name']} produces 1 {tok}.")
        for i in rogue_ids:
            e = ents[i]
            t = e["spy_target"]
            if e["production"] == "spy" and t in ents and is_player[t]:
                spying[i] = t
                log(f"{e['name']} spies on {name(t)} instead of producing.")
            else:
                e["R"] += 1
                log(f"{e['name']} produces 1 R.")

        # Tiebreaker snapshot (immediately after token generation).
        snap = {i: {"R": e["R"], "B": e["B"], "lives": e["lives"]}
                for i, e in ents.items()}

        # Affordability numbering and action records.
        aff_at = defaultdict(int)   # (actor, target) -> affordable attacks
        aff_total = defaultdict(int)
        aff_incoming = defaultdict(int)  # target -> affordable attacks on it
        records = []
        for i, e in ents.items():
            n_att = 0
            n_trade = {"R": 0, "B": 0}
            for idx, a in enumerate(e["actions"]):
                rec = {"actor": i, "action": a, "idx": idx,
                       "rand": rng.random()}
                if a["type"] == "attack":
                    n_att += 1
                    rec["aff"] = snap[i]["R"] >= n_att
                    if rec["aff"]:
                        aff_at[(i, a["target"])] += 1
                        aff_total[i] += 1
                        aff_incoming[a["target"]] += 1
                elif a["type"] == "trade":
                    n_trade[a["token"]] += 1
                    rec["aff"] = snap[i][a["token"]] >= n_trade[a["token"]]
                records.append(rec)

        attacks_on = defaultdict(list)   # target -> attacker ids, in order

        def run_attacks(recs, title):
            log(f"== {title} ==")
            if not recs:
                log("(none)")
            recs.sort(key=lambda x: (
                not x["aff"],
                -aff_incoming[x["action"]["target"]],
                -aff_at[(x["actor"], x["action"]["target"])],
                -aff_total[x["actor"]],
                -snap[x["actor"]]["R"],
                x["rand"]))
            for x in recs:
                a_id, t_id = x["actor"], x["action"]["target"]
                A, T = ents[a_id], ents[t_id]
                tag = "" if x["aff"] else " [unaffordable at snapshot]"
                if downed(a_id):
                    res = "cancelled (attacker is downed), refunded"
                    tell(A, f"Attack on {T['name']}: cancelled (you were "
                            "downed).")
                elif A["R"] < 1:
                    res = "cancelled (not enough R), refunded"
                    tell(A, f"Attack on {T['name']}: cancelled (not enough "
                            "R).")
                elif not in_range(a_id, t_id):
                    A["R"] -= 1
                    res = "out of range, 1 R spent, no damage"
                    tell(A, f"Attack on {T['name']}: unsuccessful.")
                    # The target learns of the miss, not who made it.
                    tell(T, "An attack on you failed: you were out of "
                            "range. The attacker spent 1 R.")
                else:
                    A["R"] -= 1
                    T["lives"] -= 1
                    attacks_on[t_id].append(a_id)
                    res = f"hit, {T['name']} now at {T['lives']} L"
                    tell(A, f"Attack on {T['name']}: successful.")
                    tell(T, "You were attacked: -1 L.")
                log(f"{A['name']} attacks {T['name']}{tag}: {res}.")

        def run_trades(recs, title):
            log(f"== {title} ==")
            if not recs:
                log("(none)")
            recs.sort(key=lambda x: (
                not x["aff"],
                -snap[x["actor"]][x["action"]["token"]],
                snap[x["action"]["target"]][x["action"]["token"]],
                x["rand"]))
            for x in recs:
                a_id, t_id = x["actor"], x["action"]["target"]
                tok = x["action"]["token"]
                A, T = ents[a_id], ents[t_id]
                tag = "" if x["aff"] else " [unaffordable at snapshot]"
                ok = False
                if downed(a_id):
                    res = "cancelled (trader is downed), refunded"
                elif A[tok] < 1:
                    res = f"cancelled (not enough {tok}), refunded"
                elif is_player[a_id] and is_player[t_id] and \
                        not in_range(a_id, t_id):
                    res = "cancelled (out of range), refunded"
                else:
                    A[tok] -= 1
                    T[tok] += 1
                    ok = True
                    res = "done"
                    tell(T, f"Received 1 {tok} from {A['name']}.")
                tell(A, f"Trade 1 {tok} to {T['name']}: "
                        f"{'successful' if ok else 'unsuccessful'}.")
                log(f"{A['name']} trades 1 {tok} to {T['name']}{tag}: {res}.")

        def pick(kind, priority=None, to_rogue=None):
            out = []
            for x in records:
                a = x["action"]
                if a["type"] != kind:
                    continue
                if kind == "attack" and not is_player[x["actor"]]:
                    continue
                if kind == "attack" and not is_player.get(a["target"]):
                    continue
                if kind == "trade":
                    p2r = is_player[x["actor"]] and not is_player[a["target"]]
                    if p2r != to_rogue:
                        continue
                    if to_rogue:
                        out.append(x)
                        continue
                if a.get("priority") == priority:
                    out.append(x)
            return out

        # 2. Priority attacks
        run_attacks(pick("attack", True), "2. Attack (Priority)")
        # 3. Priority trades (not player -> rogue)
        run_trades(pick("trade", True, to_rogue=False), "3. Trade (Priority)")

        # 4. Move
        log("== 4. Move ==")
        any_move = False
        for i in player_ids:
            e = ents[i]
            for a in e["actions"]:
                if a["type"] != "move":
                    continue
                any_move = True
                dest = (e["pos"][0] + a["dir"][0], e["pos"][1] + a["dir"][1])
                if downed(i):
                    log(f"{e['name']} move to {dest}: cancelled (downed).")
                elif e["R"] < 1:
                    log(f"{e['name']} move to {dest}: cancelled (not enough "
                        "R).")
                elif not on_map(*dest):
                    log(f"{e['name']} move to {dest}: cancelled (off the "
                        "map).")
                else:
                    e["R"] -= 1
                    e["pos"] = list(dest)
                    log(f"{e['name']} moves to {dest}.")
        if not any_move:
            log("(none)")

        # 5. Regular trades, 6. Regular attacks, 7. Player -> rogue trades
        run_trades(pick("trade", False, to_rogue=False), "5. Trade (Regular)")
        run_attacks(pick("attack", False), "6. Attack (Regular)")
        run_trades(pick("trade", to_rogue=True), "7. Trade (Player to rogue)")

        # 8. Rebuild
        log("== 8. Rebuild ==")
        rebuilt = defaultdict(int)
        any_rebuild = False
        for i in player_ids:
            e = ents[i]
            for a in e["actions"]:
                if a["type"] != "rebuild":
                    continue
                any_rebuild = True
                if e["B"] >= REBUILD_COST:
                    e["B"] -= REBUILD_COST
                    e["lives"] += 1
                    rebuilt[i] += 1
                    log(f"{e['name']} rebuilds: now at {e['lives']} L.")
                else:
                    log(f"{e['name']} rebuild: cancelled (not enough B).")
        if not any_rebuild:
            log("(none)")

        # 9. Players with <= 0 lives become rogues
        log("== 9. Eliminations ==")
        died = [i for i in player_ids if ents[i]["lives"] <= 0]
        for i in died:
            e = ents[i]
            e["rogue"] = True
            e["died_round"] = rnd
            e["last_pos"] = e["pos"]
            e["pos"] = None
            log(f"{e['name']} is eliminated and becomes a rogue.")
        if not died:
            log("(none)")

        # 10. Blue tokens go to killers
        log("== 10. Blue tokens to killers ==")
        died_set = set(died)
        # Only the first N successful hits took lives, where N is the
        # target's lives at the start of the round plus successful rebuilds.
        # The killer is the attacker with the most of those hits; a tie goes
        # to the tied attacker whose first counted hit came earliest.
        for i in died:
            total = snap[i]["lives"] + rebuilt[i]
            counted = attacks_on[i][:max(total, 0)]
            hits = defaultdict(int)
            first = {}
            for j, a_id in enumerate(counted):
                hits[a_id] += 1
                first.setdefault(a_id, j)
            ents[i]["killer"] = max(
                hits, key=lambda a_id: (hits[a_id], -first[a_id]),
                default=None)

        def recipient(i):
            """Follow killers through players eliminated this round to the
            first one still a player. None if the chain ends without a
            killer or loops back on itself."""
            seen = {i}
            k = ents[i]["killer"]
            while k in died_set:
                if k in seen:
                    return None
                seen.add(k)
                k = ents[k]["killer"]
            return k

        # Work out every destination before moving any tokens, so each
        # eliminated player's own blue tokens are passed on exactly once.
        amounts = {i: ents[i]["B"] for i in died}
        for i in died:
            e = ents[i]
            killer, to = e["killer"], recipient(i)
            amount = amounts[i]
            e["B"] = 0
            if to:
                ents[to]["B"] += amount
            if killer:
                tell(e, f"You were eliminated. Your killer is "
                        f"{name(killer)}.")
            else:
                tell(e, "You were eliminated. No player killed you; your "
                        "blue tokens were removed.")
            if killer and to == killer:
                log(f"{e['name']}'s killer is {name(killer)}, who receives "
                    f"{amount} B.")
            elif killer and to:
                log(f"{e['name']}'s killer is {name(killer)}, who was also "
                    f"eliminated; {amount} B passes along the chain to "
                    f"{name(to)}.")
            elif killer:
                log(f"{e['name']}'s killer is {name(killer)}, but the chain "
                    f"of killers ends with no surviving player; {amount} B "
                    "removed from the game.")
            else:
                log(f"{e['name']} has no killer; {amount} B removed from the "
                    "game.")
        if not died:
            log("(none)")

        # 11. Cap lives
        log("== 11. Cap lives at 5 ==")
        any_cap = False
        for i in player_ids:
            e = ents[i]
            if not e["rogue"] and e["lives"] > MAX_LIVES:
                log(f"{e['name']}: {e['lives']} L -> {MAX_LIVES} L.")
                e["lives"] = MAX_LIVES
                any_cap = True
        if not any_cap:
            log("(none)")

        # 12. Points
        log("== 12. Points ==")
        survivors = [i for i in player_ids if not ents[i]["rogue"]]
        if died:
            for i in survivors:
                ents[i]["points"] += len(died)
            log(f"{len(survivors)} surviving player(s) gain {len(died)} "
                "point(s).")
        else:
            log("(no eliminations, no points)")

        # 13. Spy information
        log("== 13. Spying ==")
        notified = set()
        for r_id, t_id in spying.items():
            T = ents[t_id]
            info = (f"Spy report on {T['name']}: {T['R']} R, {T['B']} B, "
                    f"{T['lives']} L.")
            if t_id in died_set:
                k = T["killer"]
                info += (f" They were eliminated this round; killer: "
                         f"{name(k) if k else 'none'}.")
            tell(ents[r_id], info)
            log(f"{name(r_id)} receives: {info}")
            notified.add(t_id)
        for t_id in notified:
            tell(ents[t_id], "You were spied on this round.")
        if not spying:
            log("(none)")

        # End of game?
        if len(survivors) <= 1:
            self.phase = "over"
            self.winner = survivors[0] if survivors else None
            log("== Game over ==")
            log(f"Winner: {name(self.winner)}" if self.winner
                else "No players remain: no winner.")
            for i, e in ents.items():
                if e["rogue"] and e["B"]:
                    e["points"] += e["B"]
                    log(f"{e['name']} gains {e['B']} point(s) for blue "
                        "tokens.")

        # Reset per-round choices.
        for e in ents.values():
            e["actions"] = []
            e["production"] = "R" if e["rogue"] else "B"
            e["spy_target"] = None

        self.round_logs.append({"round": rnd, "lines": lines})
        if self.phase == "running":
            self.round += 1

    # ----------------------------------------------------------------- JSON
    def to_dict(self):
        return {
            "seed": self.seed,
            "phase": self.phase,
            "round": self.round,
            "radius": RADIUS,
            "range": RANGE,
            "tiles": all_tiles(),
            "entities": list(self.entities.values()),
            "round_logs": self.round_logs,
            "winner": self.winner,
            "can_undo": bool(self.history),
        }
