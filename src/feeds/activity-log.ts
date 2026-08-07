// Bounded, append-only record of what Downlink has done recently (feeds added, items pulled
// in, refresh errors), backing the dashboard's activity stream. Persisted the same way as
// DownlinkManifestStore/DownlinkFeedRegistry: an in-memory array + an onChange callback.

import { DownlinkActivityEvent, DownlinkActivityEventType, DownlinkActivityLogData } from '../types';

const MAX_EVENTS = 50;

export class DownlinkActivityLog {
	constructor(private readonly events: DownlinkActivityLogData, private readonly onChange: () => Promise<void>) {}

	toJSON(): DownlinkActivityLogData {
		return this.events;
	}

	/** Newest first. */
	list(): DownlinkActivityEvent[] {
		return this.events;
	}

	async record(event: {
		feedId: string;
		feedTitle: string;
		type: DownlinkActivityEventType;
		message: string;
	}): Promise<void> {
		this.events.unshift({
			id: crypto.randomUUID(),
			timestamp: new Date().toISOString(),
			...event,
		});
		this.events.length = Math.min(this.events.length, MAX_EVENTS);
		await this.onChange();
	}
}
