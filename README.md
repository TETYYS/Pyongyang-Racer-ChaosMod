vibed chaosmod for *Pyongyang Racer* 

### Play locally

Double-click `Play.bat`, or run `python play.py`

### Stream overlay (votes hidden from the streamer)

With **Show vote options here** off, the game page only shows "Chat is voting…".
Viewers see the options on `overlay.html`, which you can set up in one of two ways:

- **OBS Browser Source:** enable OBS WebSocket (OBS → Tools →
  WebSocket Server Settings). In the game's settings tick **Relay through OBS
  WebSocket**, enter the port and password, then copy the overlay URL into a Browser
  Source. The game page and the overlay both connect to OBS on your machine,
  so it works no matter where the pages are hosted. The URL contains the password,
  so keep it off stream.
- **Window Capture:** click **Open overlay window** and capture that window.
  This needs no setup but must be the same browser. Add `?bg=00ff00` for a chroma-key background.

Overlay URL options: `bg=`, `accent=` (hex colours), `scale=1.25`, `show=votes,timer` (default; add `active` to also list active effects).