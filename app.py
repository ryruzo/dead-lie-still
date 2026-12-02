"""Flask backend for the Dead Lie Still overseer test tool.

Run with:  py -3 app.py   then open http://127.0.0.1:5050
"""
import os
import threading

from flask import Flask, jsonify, render_template, request, url_for

from game import Game, GameError

app = Flask(__name__)
# Always revalidate static files so an edited app.js is never served stale.
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
lock = threading.Lock()
game = Game()


@app.context_processor
def asset_helper():
    def asset(filename):
        """Static URL with the file's modification time, for cache-busting."""
        path = os.path.join(app.static_folder, filename)
        return url_for("static", filename=filename,
                       v=int(os.path.getmtime(path)))
    return {"asset": asset}


def state():
    return jsonify(game.to_dict())


def body():
    return request.get_json(silent=True) or {}


@app.errorhandler(GameError)
def game_error(err):
    return jsonify({"error": str(err)}), 400


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/state")
def get_state():
    return state()


@app.post("/api/new")
def new_game():
    global game
    seed = body().get("seed")
    with lock:
        game = Game(int(seed) if seed not in (None, "") else None)
    return state()


@app.get("/api/export")
def export_game():
    with lock:
        return jsonify(game.export())


@app.post("/api/import")
def import_game():
    global game
    data = request.get_json(silent=True)
    imported = Game.from_export(data)   # raises GameError if incompatible
    with lock:
        game = imported
    return state()


@app.post("/api/player")
def add_player():
    with lock:
        game.add_player(body().get("name", "").strip())
    return state()


@app.post("/api/player/remove")
def remove_player():
    with lock:
        game.remove_player(body().get("id"))
    return state()


@app.post("/api/place")
def place():
    d = body()
    with lock:
        game.place(d.get("id"), int(d.get("q")), int(d.get("r")))
    return state()


@app.post("/api/start")
def start():
    with lock:
        game.start()
    return state()


@app.post("/api/action")
def add_action():
    d = body()
    with lock:
        game.add_action(d.get("id"), d.get("action") or {})
    return state()


@app.post("/api/action/remove")
def remove_action():
    d = body()
    with lock:
        game.remove_action(d.get("id"), int(d.get("index")))
    return state()


@app.post("/api/action/reorder")
def reorder_action():
    d = body()
    with lock:
        game.move_action(d.get("id"), int(d.get("index")), int(d.get("delta")))
    return state()


@app.post("/api/production")
def production():
    d = body()
    with lock:
        game.set_production(d.get("id"), d.get("choice"), d.get("spy_target"))
    return state()


@app.post("/api/edit")
def edit():
    d = body()
    with lock:
        game.edit(d.get("id"), d.get("values") or {})
    return state()


@app.post("/api/flag")
def flag():
    d = body()
    with lock:
        game.set_flag(d.get("id"), d.get("flag"), d.get("aspect", 1.0))
    return state()


@app.post("/api/resolve")
def resolve():
    with lock:
        game.resolve_round()
    return state()


@app.post("/api/undo")
def undo():
    with lock:
        game.undo()
    return state()


if __name__ == "__main__":
    app.run(debug=True, port=5050)
