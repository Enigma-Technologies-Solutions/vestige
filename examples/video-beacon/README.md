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

A filmed code proves the phone signed after that block existed. It doesn't tie the code to the rest of the picture: it
could be copied into another video. The outer code does that.

## Signing a finished video

```sh
npm run stamp:video -- edited.mov signed.mp4        # needs ffmpeg; --corner br|bl|tr|tl
```

Adds a second code, a new one each second, in a corner. Each signs the video's id, its place (`i of N`), the filmed codes
visible in that second, and a coarse thumbnail of the picture outside the code: about 144 cells of brightness, 2 x 2 blocks
of colour, averaged over the second, plus how much the frames moved. The output is SDR H.264 without the original's
metadata (location, phone model, dates).

The signing key is a P-256 key at `~/.config/vestige/video-key.pem`, created on first use. It isn't encrypted: whoever
copies that file can sign as you.

## Checking a video

```sh
npm run verify:video -- signed.mp4 --signer 0x…     # the author's public key, as stamp:video prints it
```

VERIFIED means the outer codes are all present, signed by one key, and match the picture. Filmed codes are checked
against Monad testnet; cuts in them are shown as notes, since the author signed the edit.

What it doesn't catch:

- Changes that keep each cell's average colour: fine detail, small text, a face altered within a cell or two.
- The sound. It isn't signed.
- Without `--signer`, whose key it was.

Clips, crops and videos embedded in another frame are not verified, even when honest.
