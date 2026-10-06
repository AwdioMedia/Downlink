// A Notice that rewrites itself in place, for the passes in Downlink long enough to need it: a
// channel's library walk, and the note-dates repair over a whole vault.
//
// Everything else here reports when it finishes, because everything else finishes in seconds. Reading
// a channel's whole library does not: it's a few thousand notes, and on the add path the modal has
// already closed and its own five-second notice has already faded by then (see AddFeedModal.submit),
// so the user is left with a silent app for minutes.
//
// `Notice.setMessage` and `hide()` are public API, and a `duration` of 0 keeps a notice up until
// something dismisses it — which is why `done()` has to be called from a `finally`.

import { Notice } from 'obsidian';

export class ProgressNotice {
	private notice: Notice | undefined;

	/**
	 * Shows `message`, replacing whatever this notice last said.
	 *
	 * The notice is created on the first call rather than in the constructor, so a pass that turns out
	 * to have nothing to report draws nothing at all — the rule `renderTabs` follows for a tab bar with
	 * one tab. Callers can therefore hold one of these unconditionally.
	 */
	update(message: string): void {
		if (!this.notice) {
			this.notice = new Notice(message, 0);
			return;
		}
		this.notice.setMessage(message);
	}

	/** Dismisses it, if it was ever shown. Safe to call twice, and safe if `update` never was. */
	done(): void {
		this.notice?.hide();
		this.notice = undefined;
	}
}
