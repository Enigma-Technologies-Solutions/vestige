# Video beacon

A page for a phone that sits in the shot while another camera records. About once a second it signs a finalized Monad
testnet block with a P-256 key held on the phone and shows the result as a QR code. Each code is a VestigeV2 statement.

```sh
npm ci
npm run serve:video     # http://localhost:8090
ngrok http 8090         # signing needs HTTPS on the phone
```

- `codec.mjs`: what a code carries, and the statement it signs.
- The key belongs to the page's origin, so a different tunnel URL creates a different key.
- If no fresh block arrives for 4 seconds, the code is covered instead of left on screen.

A code proves the phone signed after that block existed. It does not yet tie the code to the rest of the picture:
someone could copy the codes into another video. That needs a second code, added after editing, that signs a
fingerprint of the frames.

## Checking a video

```sh
npm run verify:video -- clip.mov            # needs ffmpeg; add --codes to list every code
npm run verify:video -- clip.mov --signer 0x…   # require a known public key (x ‖ y)
```

It samples 10 frames a second, reads the codes, fetches each block from Monad testnet and checks: signatures over the
real block hashes; one key and one session; signing soon after each block; the video's clock against the phone's, which
exposes cuts, speed changes, freezes and reordering; and codes from start to end.

- Edits shorter than about 0.75 s can go unnoticed.
- Without `--signer`, a pass means *some* key signed the codes. It doesn't say whose.
- Codes pasted into another video pass. The report says so every time.
- `analyze.mjs` holds the checks, `scripts/verify-video.mjs` the frame reading and RPC.
