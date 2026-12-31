// Obsidian's own `moment`, under a type Downlink writes down itself: src/utils/node.ts's arrangement,
// for the same reason. Obsidian's review lints without the `moment` package installed, so there the
// export has no type and every date Downlink formats is reported as an unsafe call.

import { moment as obsidianMoment } from 'obsidian';

interface FormattableDate {
	format(pattern: string): string;
	fromNow(): string;
}

type MomentFunction = (input?: string | number | Date) => FormattableDate;

export const moment = (obsidianMoment satisfies MomentFunction) as unknown as MomentFunction;
