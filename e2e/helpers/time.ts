/** An ISO time `seconds` from now; negative for the past. */
export function inSeconds(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/** An ISO time `minutes` from now; negative for the past. */
export function inMinutes(minutes: number): string {
  return inSeconds(minutes * 60);
}
