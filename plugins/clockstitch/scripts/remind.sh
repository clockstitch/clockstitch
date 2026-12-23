#!/bin/sh
# Waits for a long timer with the helper that comes with the Clockstitch app. Claude Code
# provides the plugin settings as CLAUDE_PLUGIN_OPTION values. Exit code 2 wakes the session.
case "$(uname -s)" in
  Darwin)
    set -- /Applications/Clockstitch.app/Contents/Resources "$HOME/Applications/Clockstitch.app/Contents/Resources"
    mac=1
    ;;
  MINGW* | MSYS* | CYGWIN*)
    set -- "${LOCALAPPDATA-}/Programs/Clockstitch Time Tracker/App/resources"
    mac=
    ;;
  # Clockstitch runs on Mac and Windows. Stay quiet in cloud sessions and elsewhere.
  *) exit 0 ;;
esac
profile=${CLAUDE_PLUGIN_OPTION_PROFILE-}
for folder in "${CLAUDE_PLUGIN_OPTION_HELPER-}" "$@"; do
  [ -n "$folder" ] && [ -f "$folder/connector.cjs" ] || continue
  [ -z "$mac" ] || exec "$folder/clockstitch" --profile "$profile" remind
  for app in "$folder/../Clockstitch.exe" "$folder/../node_modules/electron/dist/electron.exe"; do
    [ ! -f "$app" ] || ELECTRON_RUN_AS_NODE=1 exec "$app" "$folder/connector.cjs" --profile "$profile" remind
  done
done
echo 'Clockstitch was not found. Copy a fresh plugin command from Settings → Integrations in Clockstitch.' >&2
exit 1
