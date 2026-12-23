# Gorillas

QBasic Gorillas (Microsoft, 1990), restored for the browser. Two gorillas on a city skyline throw exploding bananas at each other. Play the computer or challenge a friend online.

Play it: https://busflicks.com/gorillas/

https://github.com/user-attachments/assets/f24b371c-23c8-4e91-b6fc-85d40b44384d

Trailer: [media/gorillas-trailer.mp4](media/gorillas-trailer.mp4)

## What's in it

- The original game, rebuilt from GORILLA.BAS: same city generator, wind, gravity, sun, banana bitmaps and pixel hit tests, on a 640x350 EGA screen with the 16 EGA colors.
- Play the computer: Easy, Medium, Hard, Impossible.
- Two players, one screen, like 1990.
- Online: quick match, or make a room with rounds and gravity (Earth, Mars, Moon, Jupiter). Friends join with a 4 letter code or a link. 45 second turns, rematch button.
- Phones work: tap the screen to bring up the keyboard.
- Hotkeys: 1, 2, 3 on the title screen. 1 to 4 picks the computer's level. Esc goes back.

## How it works

- The screen: `index.html` keeps a 640x350 grid of 4 bit color numbers, the way EGA memory did, and paints it to a canvas every frame through the palette. Explosions, the sun and the bananas all draw into that grid, so the game can ask what color any pixel is.
- The throw: same math as the 1990 code, stepped 0.1 at a time:
  `x = x0 + v·cos(a)·t + ½·(wind/5)·t²` and `y = y0 − v·sin(a)·t + ½·g·t²`.
  Wind is random each round and gravity is 9.8 unless a room picks another planet.
- Hits: the banana checks the pixel it is about to land on. A building pixel blows a crater, a gorilla pixel blows up the gorilla, and the sun pixel gives the sun a shocked face.
- The computer: it plays the same game you do. Before each throw it simulates every angle from 1 to 89 at speeds from 10 to 240 on a copy of the real screen, with the same wind and buildings, keeps the ones that hit, then adds error based on the level. Impossible adds none.
- Online: nothing about the banana's flight goes over the network. The server hands both players the same random seed, so both browsers build the same city and wind and play each throw themselves. The server owns rooms, turns, scores and timers, and the thrower's browser reports where the banana landed.
- The server: one file, `server/server.js`, no dependencies: Node's `http` module plus a small hand written WebSocket layer.

## Run your own

Single player and two player only need the one file. Serve the folder and open it:

```
python3 -m http.server 8080
```

Online play also needs the server, behind a proxy that sends `/gorillas/ws` to it with WebSocket upgrade. Serve the page at `/gorillas/` on the same host.

```
cd server
ALLOWED_ORIGINS=https://yourdomain.com node server.js
```

There is a `docker-compose.yml` and an nginx example (`nginx-location.conf`) in `server/`.

## Credits

QBasic Gorillas © Microsoft Corporation 1990. This is a fan restoration, not affiliated with or endorsed by Microsoft. GORILLA.BAS itself is not included here.

Fonts: Press Start 2P and VT323, both SIL Open Font License, inlined in `index.html`.

## Support

If you like this, you can [buy me a coffee](https://buymeacoffee.com/ghostinthebus).
