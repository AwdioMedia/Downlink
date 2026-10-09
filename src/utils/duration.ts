// Shared runtime formatting. Used both when writing a note's `duration` frontmatter (refresh-feed,
// hls-duration) and when reading it back for the player panel (active-note-sync), so the two can
// never drift.

/**
 * How far apart two lengths of one episode can be before they're different edits rather than the same
 * file measured twice. `<itunes:duration>` is whole seconds and sometimes estimated; a pre-roll is
 * fifteen or more. Shared by the player's mismatch notice and Preview's `Video` row, so the row is
 * drawn exactly when the notice would fire.
 */
export const EDIT_MISMATCH_TOLERANCE_SECONDS = 5;

/**
 * Writes the sortable seconds and the readable timecode together, so the two can't drift apart.
 * `prefix` names a second runtime on the same note — `video-` for an episode's HLS video, which can be
 * a different edit from the enclosure `duration` describes. Write-if-present: nothing is deleted.
 */
export function writeDuration(fm: Record<string, unknown>, durationSeconds: number | undefined, prefix = ''): void {
	if (durationSeconds === undefined) return;
	fm[`${prefix}duration-seconds`] = durationSeconds;
	const formatted = formatDuration(durationSeconds);
	if (formatted) fm[`${prefix}duration`] = formatted;
}

/**
 * Renders a runtime in seconds the way a player's timecode reads: "4:13", "0:45", "1:02:03". The
 * hours field is dropped entirely below an hour rather than shown as "00:", and the leading unit is
 * never zero-padded — only the units to its right, which have to be to stay unambiguous.
 *
 * Hours are not capped at two digits, so a 100-hour livestream archive widens the field rather than
 * rolling over and reporting a wrong length.
 *
 * This is a *readability* format, not a sortable one: "19:57" and "1:59:04" don't order correctly as
 * strings. Sorting and filtering are what the companion `duration-seconds` number is for, and any
 * Bases view that needs runtime ordering should use that column.
 */
export function formatDuration(seconds: number | undefined): string | undefined {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;

	const total = Math.round(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const secs = total % 60;

	const pad = (part: number): string => String(part).padStart(2, '0');
	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

/**
 * A runtime the way a listing reads it: "57 min", "1 h 12 min", "45 sec". For a row in a list of
 * episodes, where "57:12" is a timecode waiting to be seeked to and a length is what's being asked.
 * Minutes are rounded, so a 56:40 episode reads as 57 min — the precision a list wants. Under a
 * minute it says seconds rather than "0 min", and the same absent cases as formatDuration read as
 * absent.
 */
export function formatRuntime(seconds: number | undefined): string | undefined {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;

	const total = Math.round(seconds);
	if (total < 60) return `${total} sec`;

	const minutes = Math.round(total / 60);
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	if (hours === 0) return `${minutes} min`;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * The same format as a *live* readout: always a string, because a transport bar has to print
 * something at every moment — including 0:00 before playback starts, and a negative remaining time
 * on a stream whose duration the browser hasn't settled yet.
 *
 * Truncates rather than rounds, which is what a playhead does everywhere else: an elapsed readout
 * that reports 0:01 half a second in reads as running fast against the scrubber beside it.
 * formatDuration keeps its rounding for the archival value it writes to frontmatter.
 */
export function formatTimecode(seconds: number): string {
	const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const secs = total % 60;

	const pad = (part: number): string => String(part).padStart(2, '0');
	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

/**
 * The inverse of formatTimecode: "4:13" and "1:02:03" back into seconds.
 *
 * It lives beside the writer for the same reason formatDuration does — a chapter's start time is
 * written into a note's table as a timecode and read back out of it to seek the player, and a reader
 * that disagreed with the writer would silently jump to the wrong place.
 *
 * Strict on purpose. Every cell of a markdown table is fed through this to work out which rows are
 * chapters at all, so anything that isn't a timecode ("Start", "---", a note the user typed) has to
 * come back undefined rather than being coerced to a number. Fractional seconds are accepted because
 * the chapters format stores floats, and a bare "90" is read as 90 seconds.
 *
 * **It is also the Normal Play Time reader** a Podlove `<psc:chapter start>` needs, and a dedicated
 * NPT parser would be a mistake rather than a rigour. NPT's formal grammar makes minutes and seconds
 * exactly two digits — and the Podlove spec's own examples break it, publishing `start="0"`,
 * `start="7:48"` and `start="3:07"`. Podlove's reference parser is lenient in precisely the ways
 * this already is: one to three colon-separated parts, an unbounded leading component, an optional
 * fraction. The single divergence is that it reads that fraction positionally and truncates past
 * three digits ("1.2345" → 1234ms) where this reads it as a decimal (1.2345s); they agree to within
 * half a millisecond, and formatTimecode floors to whole seconds writing the table anyway.
 */
export function parseTimecode(value: string): number | undefined {
	const parts = value.trim().split(':');
	if (parts.length > 3) return undefined;

	let total = 0;
	for (const part of parts) {
		// No sign and no exponent: "1e3" is not a timecode, and a negative one is not a position.
		if (!/^\d+(\.\d+)?$/.test(part)) return undefined;
		total = total * 60 + Number(part);
	}

	return Number.isFinite(total) ? total : undefined;
}
