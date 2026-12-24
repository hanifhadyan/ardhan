# Ardhan in the Hermes gateway (Telegram buttons)

- Ardhan's phone messages go through `"notify": {"outbox": true}` in `~/.ardhan/config.json`: the run writes
  `~/.ardhan/outbox/*.json`, and the ardhan Hermes plugin (`~/agent-ardhan/hosts/hermes/ardhan/telegram.py`, loaded in
  the gateway) sends them to the Telegram home chat with buttons and runs the taps. The backup of the old
  `hermes send` config is in `~/.ardhan/backups/`.
- After changing the plugin's Python code, the gateway must restart to load it. An agent inside Hermes cannot do this:
  the guard blocks `hermes gateway restart` from inside the gateway, and a `!` command runs inside it too. Do not work
  around the guard. Ask the user to run `hermes gateway restart` in a normal terminal.
- `hermes update` does not reload the plugin: it skips the gateway restart when the Hermes code itself is unchanged
  ("Gateway restart skipped: every running gateway already serves the checkout code").
- Check a reload: `~/.hermes/logs/gateway.log` shows "Wired native handlers from plugin 'ardhan'", the gateway pid
  changed (`systemctl --user show hermes-gateway -p MainPID`), and `~/.ardhan/outbox/` empties (`.failed` files mean
  the send failed).
- While the gateway runs old plugin code, new message fields are ignored, not fatal: messages still go out.
