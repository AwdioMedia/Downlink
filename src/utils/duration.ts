// Shared runtime formatting. Used both when writing a note's `duration` frontmatter (refresh-feed)
// and when reading it back for the player panel (active-note-sync), so the two can never drift.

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
