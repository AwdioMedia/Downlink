// The YouTube iframe, as one function — so Preview and the video-link review embed a video the same
// way, into the same stage.
//
// **`youtube-nocookie.com`, not `youtube.com`.** Google's own privacy-enhanced embed host — the one
// its share dialog offers as "Enable privacy-enhanced mode" — under which YouTube stores nothing about
// the viewer until they play. The player still loads when a video note is shown, as it does on any
// page that embeds YouTube: a thumbnail-first facade was built and reverted (2026-10-07), because the
// panel is a preview and a video that looks like a video is the point of it. The host switch is the
// proportionate measure, and it costs nothing on screen.
//
// The embed keeps YouTube's own controls (see CLAUDE.md, Media Playback): driving an iframe means
// talking to it over an interface YouTube doesn't guarantee, and the failure mode is a player that
// goes dead the day they change it. So this is the whole of it — a src and the permissions the
// player asks for — and anything a caller wants to know about playback it has to infer from outside
// the frame, the way Preview's lock does off window blur.

export function renderYouTubeEmbed(stageEl: HTMLElement, videoId: string): HTMLIFrameElement {
	return stageEl.createEl('iframe', {
		cls: 'downlink-preview-youtube-embed',
		attr: {
			src: youtubeEmbedUrl(videoId),
			allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share',
			allowfullscreen: 'true',
			frameborder: '0',
		},
	});
}

/**
 * The embed's URL, with the two *documented* embed parameters Preview uses. `start` is how a
 * transcript paragraph seeks a YouTube video: the iframe is reloaded at that second, which is the
 * same thing a timestamp link on youtube.com does, and asks nothing of the iframe API the panel
 * refuses to drive. Whole seconds, because that's what the parameter takes.
 */
export function youtubeEmbedUrl(videoId: string, options: { start?: number; autoplay?: boolean } = {}): string {
	const params = new URLSearchParams();
	if (options.start !== undefined && options.start > 0) params.set('start', String(Math.floor(options.start)));
	if (options.autoplay) params.set('autoplay', '1');
	const query = params.toString();
	return `https://www.youtube-nocookie.com/embed/${videoId}${query ? `?${query}` : ''}`;
}
