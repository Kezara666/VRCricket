# Sweet Spot Cricket VR

An original WebXR cricket batting game (Three.js from a CDN).

- `engine.js`: renderer, VR session, controllers and frame loop. It never reloads.
- `game.js`: everything else. While you play, `engine.js` hot-swaps it whenever the file changes, keeping you in VR along with your score and bat setup.
- `tuning.json`: numbers re-read every 3 s (bat power, ball speed, pauses).
- `squads.json`: teams, players, bowling styles and classic moments. Edit it to change squads; it's re-read when you start a match.
- `serve_https.py`: HTTPS server for the Quest. It also records play to `logs/` and reports code versions.
- `analyze.py`: summarises recorded play (`python analyze.py --last 30`).

## Play on desktop

```powershell
python -m http.server 8080
```

Open http://localhost:8080. Move the mouse up to lift the bat and flick it down to swing.
Keys: Space bowl, M menu (arrows, Enter, Esc), L level, H hand, C view, A auto-bowl.

## Play on Meta Quest

The Quest Browser only allows WebXR on **HTTPS** or on **localhost**. A plain `http://192.168.x.x:8080` address on your Wi-Fi will load the page, but the **Enter VR** button stays off. There are two ways around this.

### Option 0: same Wi-Fi, self-signed HTTPS (no cable, nothing online)
```powershell
python serve_https.py
```
Open `https://<PC IP>:8443` in the Quest Browser, choose **Advanced → Proceed** on the certificate warning, then press **Enter VR**.
The certificate in `certs/` only covers 192.168.1.190. If your PC's IP changes, make a new one with openssl.
If Windows Firewall asks, allow Python on **Private networks**.

### Option A: host it online over HTTPS (easiest)
Deploy the folder to any static host that gives you an `https://` address, such as Vercel, Netlify, GitHub Pages or Cloudflare Pages. Then open that address in the Quest Browser and press **Enter VR**.

### Option B: USB cable, with the Quest seeing your PC as localhost
1. Turn on Developer Mode for the headset in the Meta Horizon phone app.
2. Install the Android platform tools to get `adb`, connect the Quest with a USB cable, and accept the prompt in the headset.
3. Start the server on the PC (`python -m http.server 8080`), then run:
   ```powershell
   adb reverse tcp:8080 tcp:8080
   ```
4. In the Quest Browser, open `http://localhost:8080` and press **Enter VR**.

## VR controls
- Swing the bat controller like a bat. Wear the wrist strap.
- Trigger: bowl / restart
- Grip: no function. Squeeze it freely while you hold the bat.
- A / X: take guard. Stand in your stance with the bat grounded and press it. This lines up the bat, the floor height and your position.
- B / Y or thumbstick click: open the menu (matches, classic moments, nets, level, batting hand, commentary voice, scorecard). In the menu, move with the stick, select with the trigger, go back with B / Y.
- Hold thumbstick click for 1.5 s to swap batting hands.
- Thumbstick up/down: bat angle. Thumbstick left/right: turn the bat face.

If the bat sits at an odd angle in your hand, use the thumbstick to adjust it.

## Commentary voice (Gemini TTS)
`serve_https.py` reads `GEMINI_API_KEY` from `.env` (never served to the network) and turns commentary lines into speech at `POST /tts`.
Each new line takes about 3 s; lines are cached in `tts_cache/`, so repeats play at once. If the key fails, the browser's own voice is used.
Turn the voice, the commentary panel and the controls panel on, off or to Auto in the menu.

## Your own player models
Put a humanoid GLB at `models/player.glb` and the fielders, keeper, bowler and umpire all use it.
- It must be rigged with Mixamo bone names (mixamorigHips, mixamorigRightHand...). Upload a model to mixamo.com, download it as FBX, then export it as GLB from Blender.
- Keep it light for the Quest: about 10-20k triangles and 1-2 textures at 1024 px or less, because 12 copies are on the field.
- Check the licence. Sketchfab models are usually CC-BY (credit the author) or paid, and some don't allow use in other projects.
