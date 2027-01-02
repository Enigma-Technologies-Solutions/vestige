# Video beacon

A page for a phone that sits in the shot while another camera records. About once a second it signs a finalized block of
Monad mainnet or testnet, whichever you pick before filming, with a P-256 key held on the phone and shows the result as a QR code. Each code is a VestigeV2 statement.

```sh
npm ci
npm run serve:video     # http://localhost:8090
ngrok http 8090         # signing needs HTTPS on the phone
```

- `codec.mjs`: what a code carries, and the statement it signs.
- `npm run site:build` also puts this page in the public site, at `/video/beacon/`.
- The key belongs to the page's origin: a fixed address keeps it, and a different tunnel URL creates a different key.
- If no fresh block arrives for 4 seconds, the code is covered instead of left on screen.

A filmed code proves the phone signed after that block existed. It doesn't tie the code to the rest of the picture: it
could be copied into another video. The outer code does that.

## In the browser

`/video/` on the public site signs and checks videos without uploading them (`worker.mjs`, built by
`scripts/build-video.mjs`; the page is `web/video/`). The browser's own codecs read and write the frames, and the sound is
copied as it is. It shares every check with the command-line tools below, and takes videos up to 3 minutes.

## Signing a finished video

```sh
npm run sign:video -- edited.mov        # needs ffmpeg; or start it without a file and drop one on the page
```

Opens a page on http://localhost:8091. Connect a wallet over WalletConnect, approve one signature, and a signed copy is
written next to the original (Downloads, for a dropped file) and checked. The video stays on the computer. The wallet
signs a short text holding a hash of all the codes (`wallet.mjs`); the signature and the ENS name travel inside the codes.
Contract wallets aren't supported.

Adds a second code in a corner, changing three times a second. Each signs the video's id, its place (`i of N`), the filmed
codes on show, and for its third of a second:

- the picture outside the code: brightness of about 144 cells, a third of the 9 finer cells inside each (three codes cover
  them all), and one colour channel, plus how much the frames moved;
- the sound from 200 to 3600 Hz: its level, and 84 signs of how energy moves between frequency bands (`sound.mjs`).

The output is SDR H.264 without the original's metadata (location, phone model, dates).

Without a wallet, `npm run stamp:video -- edited.mov signed.mp4` signs with a P-256 key at `~/.config/vestige/video-key.pem`,
created on first use. It isn't encrypted: whoever copies that file can sign as you.

## Checking a video

```sh
npm run verify:video -- signed.mp4 --signer name.eth     # or a wallet address, or the key stamp:video prints
```

VERIFIED means the outer codes are all present, signed by one wallet or key, and match the picture. An ENS name must
point to that wallet today; if it can't be looked up, that is a note. Filmed codes are checked
against the Monad network they name; cuts in them are shown as notes, since the author signed the edit.

A file fails if it holds more than one picture or sound track, sound that can't be read, sound that plays well before or
after the picture, or frames too brief to check: a player could show or play what the check didn't.

A changed volume passes. A file without its sound passes with a note. The limits come from re-encodes of one clip down to
360p, which reached about half of them.

What it doesn't catch:

- Small or brief changes: objects around 60 px wide in a 1080p video, inserts shorter than about half a second, and fine
  patterns that average out, even if they form readable text.
- Sound outside 200 to 3600 Hz, and differences between the left and right channels: only their mix is signed.
- A forgery built on purpose to match the signed thumbnails and sound signs. Both are public, so this is possible in
  principle; it hasn't been tried.
- For videos signed with a local key, whose key it was, unless you pass `--signer`.

Clips, crops and videos embedded in another frame are not verified, even when honest.
