// What else is in a file besides the frames and sound that get compared. Players show and play all of it, so a check that
// skips any must not pass. Pure logic, shared by the browser and the command line.
const RATES = [30, 60, 120, 240];
const EDGE = 1e-5; // seconds
const SPILL = 0.5; // seconds the sound may start before or end after the picture

/**
 * The lowest rate at which every frame is looked at, or null if some are too brief even for the highest.
 * times: when each frame appears, in seconds from the first. duration: when the last one ends.
 */
export function rateFor(times, duration) {
  const sorted = [...times].sort((a, b) => a - b);
  // A look right where one frame gives way to the next could meet either, so it counts for neither.
  const seen = (rate) => sorted.every((from, i) => {
    const until = sorted[i + 1] ?? duration, look = (Math.ceil((from + EDGE) * rate - 0.5) + 0.5) / rate;
    return look < until - EDGE;
  });
  return RATES.find(seen) ?? null;
}

/**
 * Reasons the file can't be fully checked, empty if none. tracks: { video, audio }, how many of each. unreadable: whether
 * some sound can't be read. picture and sound: { from, until } in seconds, sound null if there is none.
 */
export function unchecked({ tracks, unreadable, picture, sound, rate }) {
  const out = [];
  if (tracks.video > 1) out.push(`the file holds ${tracks.video} pictures, and players may show another than the one checked`);
  if (tracks.audio > 1) out.push(`the file holds ${tracks.audio} sound tracks, and players may play another than the one checked`);
  else if (unreadable) out.push("the sound is in a format that can't be read here");
  if (sound && (sound.from < picture.from - SPILL || sound.until > picture.until + SPILL)) out.push("sound plays before or after the picture");
  if (!rate) out.push("some frames are too brief to check");
  return out;
}
