End screen pictures (tools/endscreen.py puts them into PYracer_chaos.swf; rebuild with `python tools/patch.py`, or just start play.py).

| file | what | size |
|---|---|---|
| `bitmap_157.png` | sky and road background | 760x500 |
| `bitmap_159.png` | the car on the slow-finish screen (transparent around it) | 760x500 |
| `bitmap_190.png` | the driver with the trophy, SUPERB screen (transparent around him) | 760x500 |
| `retry_button.png` | the "retry" button of the slow-finish screen, 2x, background baked in | 320x160 |
| `back_button_render.png` | reference only: the original "back" button, 16x render | |

Edit a file in place and keep its size. A bitmap_N.png is only put into the SWF when it differs from the original export
(`ORIGINAL_BITMAPS` in endscreen.py has the checksums; bitmap_159 is always imported). 8-bit, non-interlaced PNG only.
`retry_button.png` covers stage x 572..732, y 376..456 around where the button sits, so it includes the sky/road behind it:
redo it if bitmap_157 changes. The clickable area is the button's pill, not the whole picture.
