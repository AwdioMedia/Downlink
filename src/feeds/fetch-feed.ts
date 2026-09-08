// Fetches raw feed XML. Separated from the parsers (which stay pure/network-free) so that
// add-feed.ts and refresh-feed.ts share one fetch path.

import { requestUrl } from 'obsidian';
import { downlinkUserAgent } from './user-agent';

export async function fetchFeedXml(feedUrl: string): Promise<string> {
	const response = await requestUrl({ url: feedUrl, headers: { 'User-Agent': downlinkUserAgent() } });
	return response.text;
}
