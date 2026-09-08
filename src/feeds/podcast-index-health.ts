// What the dashboard's Podcast Index tile is built from: whether the last search reached the service,
// and if it didn't, why.
//
// **In memory only, and that is the whole difference from DownlinkYouTubeApiHealth.** Every state
// here is transient by nature — the proxy runs on a free plan with a daily request cap, so it goes
// dark at a predictable cliff and comes back at midnight UTC. YouTube's record persists because its
// states are facts about configuration: a rejected key is still rejected tomorrow. A tile reading
// "Unavailable" on Monday because a search failed on Friday would be telling the user the opposite of
// the truth, so this resets with the plugin and a fresh start reads "Ready".
//
// Nothing here is a fact about the vault, so nothing here goes in data.json — which is also why there
// is no debounce and no flush(): there is no write to schedule.
//
// **No quota figure, ever.** The key behind the proxy is one key shared by every Downlink user, so
// what is left of today's allowance is not a fact about this vault, and Cloudflare reports nothing
// back to the client in any case. The tile answers availability and nothing else; a number here would
// be an invented one.

import { PodcastIndexErrorKind } from './podcast-index';

export interface PodcastIndexFailure {
	kind: PodcastIndexErrorKind;
	/** The sentence the search itself would have shown — see describeSearchError. */
	message: string;
}

export interface PodcastIndexHealthSnapshot {
	/** Whether a search has been made at all this session, which is what separates "Ready" from "Available". */
	searched: boolean;
	lastError?: PodcastIndexFailure;
}

/**
 * In-memory record + an onChange callback, the shape DownlinkActivityLog and the YouTube health store
 * share. `onChange` is what re-renders an open dashboard: a search that fails while it's on screen has
 * to light the tile up, and there is nothing to save.
 */
export class DownlinkPodcastIndexHealth {
	private searched = false;
	private lastError: PodcastIndexFailure | undefined;

	constructor(private readonly onChange: () => void) {}

	snapshot(): PodcastIndexHealthSnapshot {
		return { searched: this.searched, lastError: this.lastError };
	}

	/**
	 * A search that reached the service. Clears whatever the last one failed at, the rule recordCall
	 * follows.
	 *
	 * **Both recorders report only a real change of state, and that gating is not an optimization.**
	 * onChange re-renders the dashboard, which rebuilds the add-feed field along with everything else —
	 * and Apple-style debounced searching means one of these lands every few keystrokes. Notifying on
	 * each would rebuild the field out from under the person typing in it, to say nothing the tile
	 * wasn't already saying.
	 */
	recordSearch(): void {
		const changed = !this.searched || this.lastError !== undefined;
		this.searched = true;
		this.lastError = undefined;
		if (changed) this.onChange();
	}

	recordError(kind: PodcastIndexErrorKind, message: string): void {
		const changed = this.lastError?.kind !== kind || this.lastError.message !== message;
		this.searched = true;
		this.lastError = { kind, message };
		if (changed) this.onChange();
	}
}
